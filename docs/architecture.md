# Architecture

QuantFish is a single repository with two deployable halves:

```text
frontend (React 19 + Vite)  ──HTTP──▶  backend (FastAPI)
                                          │
                                          ├─ engine: panel → simulator → metrics
                                          ├─ scoring: queue → worker process → report
                                          ├─ data: raw CSVs → release folders (parquet)
                                          └─ storage: SQLite + JSON + run artifacts
```

Everything is shipped from one process in production: FastAPI serves the API
and the compiled frontend from `frontend/dist`.

## Backend package (`backend/src/quantfish`)

| Module | Responsibility |
| --- | --- |
| `web_app` | App factory, settings (env-driven), auth for admin and participant sessions, response models. |
| `platform_config` | `PlatformConfig` dataclass tree parsed from `config/platform.yaml` with validation and round-tripping. |
| `data` | Raw CSV scanning (`scanner`), release materialisation (`releases`), catalog, release jobs and file locking, scoring dataset resolution. |
| `backtest` | The engine: panel building, price adjustment, industry neutralisation, simulator, equity/metrics, graph data, PDF report. |
| `factor_execution` | Sandboxed execution of a submitted `generate_signals.py` to produce scores. |
| `submissions` | Submission lifecycle: storage, repositories, dispatcher/queue, score worker, track config, staleness, participant sessions, REST routes. |
| `leaderboard` | Ranking, score weighting and the summary endpoints consumed by the dashboard. |
| `result_comparison` | Multi-run comparison endpoints. |
| `admin_console` | Admin settings, team management, data-release jobs, settings history. |
| `team_cohorts` | Cohort grouping of teams. |
| `student_exports` | Student data zips, offline runtime packages, export manifests. |

### Request → score flow

1. `POST /api/submissions` validates the uploaded script and stores it under
   `runs/web_platform/submissions/<id>/`.
2. The dispatcher enqueues a job; a background thread spawns
   `score_worker` in a separate process with the configured timeout.
3. The worker executes the strategy through `factor_execution`, builds the
   panel (`backtest/panel.py`, cached in `backtest/panel_cache.py`), runs the
   simulator and writes artifacts into `runs/web_platform/reports/<id>/`
   (`summary.csv`, `graph_data.json`, `report.pdf`).
   The panel carries raw and front-adjusted close, VWAP, open, high and low
   (`front_*` reserved for risk controls; only `front_vwap`/`front_close`
   drive execution and marking).
4. Progress is exposed through the submission status endpoints; the frontend
   polls until the status becomes `completed`, then renders metrics, charts and
   download links.

### Metric bases

`backtest/metrics.py` is the single source for both reported return bases, and they are
deliberately kept apart:

- **Arithmetic** — `all_return`, `annual_return`, `max_drawdown`, `calmar`, the yearly
  table and the `fitness` helper. These feed scoring, ranking and staleness detection, so
  they are frozen: `engine_version` is unchanged and historical submissions stay
  comparable.
- **Geometric** — `compounded_total_return`, `cagr`, `compounded_max_drawdown`,
  `compounded_calmar`, `volatility`, `sortino`, `t_stat`, `t_stat_p_value`. Reported
  alongside the arithmetic block and never used for ordering.

`calculate_backtest_metrics(..., risk_free_daily_return=...)` receives the risk-free rate
resolved once by the runner from `backtest.long_only_risk_free_rate`, so Sortino's MAR is
identical for the raw and the beta-adjusted active series. Undefined statistics are emitted
as `null` rather than clamped to 0 or `inf`. The full formula table, the null rules and the
arithmetic-vs-geometric rationale live in
[docs/metrics-definitions.md](metrics-definitions.md).

### Trading cost and attribution (reporting only)

The simulator already books the two P&L legs (`long_return`, `short_return`), the daily
turnover split (`buy_turnover`, `sell_turnover`) and the total `transaction_cost`. It now
also records the cost components (`commission_cost`, `slippage_cost`, `stamp_duty_cost`)
and the gross return before cost. `transaction_cost` stays the authoritative sum, so the
engine's numbers do not move; the components are reported beside it.

The runner turns those daily columns into two artifacts and one summary block:

- `daily_attribution.parquet` — one row per scored day: both legs, `gross_return`, the
  three cost components, `transaction_cost`, `portfolio_return` and turnover.
- `daily_exposure.parquet` — one row per scored day: long / short / gross / net exposure,
  position count and stale-position exposure.
- `gross_total_return`, `close_to_vwap_total_return`, `vwap_to_close_total_return`,
  `total_commission_cost`, `total_slippage_cost`, `total_stamp_duty_cost`,
  `total_transaction_cost`, `annualized_transaction_cost` in `summary.csv`.

These keys are reporting-only: scoring, ranking and staleness never read them, exactly
like the geometric block. They describe the **raw portfolio**
(`gross − cost = net`), so in long-only HS300 mode they differ from the beta-adjusted
scored series by construction. `SubmissionMetrics` and the response models carry the same
eight fields; legacy reports return `null` and the UI/PDF simply omit the block. The PDF
adds a monthly cost-split chart and a "Costs & Return Attribution" table, both hidden when
`daily_attribution.parquet` is missing. The detail payload's `attribution_available` flag is
computed from the parquet itself: a table with columns but no rows still counts (the CSV is
then header-only), while a file without columns, like the missing file in a legacy report,
hides the download link and answers 404 with a report-specific reason.

Because the fields are additive, `SubmissionMetrics`, the FastAPI response model and the
generated TypeScript contract all gained the same eight keys in one change; older stored
reports simply return `null` for them.

### Data contract

`scan_catalog` auto-detects the layout of a data release, so both the bundled
synthetic demo and the real market release work:

| Table | Columns used by the engine |
| --- | --- |
| `stock.daily_returns` | `stkcd`, `trddt`, `dretwd`, `clsprc`, `dnshrtrd`, `dnvaltrd`, `markettype` |
| `factor_benchmark.adj_factor` | `tradingdate`, `cumulatefwardfactor` |
| `market.index_daily` | `indexcd`, `idxtrd01`, `idxtrd05`, `idxtrd08`, `idxtrd09` |
| `basic.STK_INDUSTRYCLASS` | `ImplementDate`, `Symbol`, `IndustryName` |
| `basic.company_info` | `stkcd`, `listdt`, `statdt` |

`quantfish.data.releases build-from-config` turns raw CSVs into a release
folder with `data_catalog.json`, `distribute/` copies and parquet mirrors.

### Settings and timeouts

`config/platform.yaml` is the single source of truth. The scoring timeout lives
in `execution.submission_timeout_enabled` / `execution.submission_timeout_seconds`
and is surfaced to the UI through the leaderboard summary (`runner_status`).
Runtime paths, secrets and CORS origins come from environment variables
(`QUANTFISH_*`), documented in `.env.example`.

## Frontend (`frontend/src`)

```text
app/            Shell composition (routing outlet)
features/       One folder per screen: api.ts (typed client), model.ts (React Query
                hooks + view model), view.tsx (presentation), view.module.css, tests
shared/         api client + generated OpenAPI types, i18n, layout, charts, UI kit,
                preferences (localStorage), downloads helper
theme/          Design tokens (--qf-*) and global styles
test/           MSW server + render helpers used by the vitest suite
```

Conventions:

- **Feature folders are self-contained.** Data access lives in `api.ts`, all
  transformation in `model.ts`, rendering in `view.tsx`. Tests cover the model
  (pure functions) and the view (Testing Library + MSW).
- **No chart library.** `shared/charts` renders hand-written SVG so the bundle
  stays small and tooltips/axes behave consistently across light and dark.
- **Two languages, one dictionary.** `shared/i18n/translations.ts` holds `en`
  and `zh` trees; components only call `t("namespace.key")`.
- **Demo mode.** `VITE_DEMO_MODE=true` boots a service-worker mock backend
  (`src/mocks` + `src/demo`) so the UI can be hosted on GitHub Pages without a
  server.

## Deployment shapes

| Shape | Entry point | Notes |
| --- | --- | --- |
| Single-process demo | `scripts/start-quantfish.sh --mode prod` | FastAPI + prebuilt frontend on one port. |
| Docker demo | `deploy/docker-compose.yml` | Generates synthetic data, builds releases, runs a real backtest. |
| Static portfolio demo | `.github/workflows/pages.yml` | `VITE_DEMO_MODE=true` build, mock API in the browser. |
| Classroom server | `scripts/start-quantfish-server.sh` | venv-based, host/port and runtime root configurable. |
