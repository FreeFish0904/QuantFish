import { useQuery, type QueryClient } from "@tanstack/react-query";

import { StudentApiError } from "../../shared/api/errors";
import {
  buildPerformanceAvailability,
  buildGroupSeriesFromGraphData,
  buildPerformancePointsFromArtifacts,
  type PerformanceAvailability,
  type PerformanceGroupSeries,
  type PerformancePoint
} from "../../shared/charts/performanceGraphData";
import { normalizeDataTrack, type DataTrack } from "../../shared/submissions/dataTrack";
import type { SubmissionExecutionParameters } from "../../shared/submissions/executionParameters";
import type { BackendSubmissionDetail } from "./api";
import { fetchSubmissionDetail } from "./api";

export type KpiCard = {
  id: string;
  label: string;
  value: string;
  tone: "positive" | "warning" | "danger" | "neutral";
};

export type MetricRow = {
  helpKey?: "alpha" | "beta";
  metric: string;
  value: string;
  note: string;
};

export type BenchmarkRelativeRow = {
  field: string;
  labelKey: string;
  value: string;
  note: string;
};

export type TradeSummaryRow = {
  label: string;
  value: string;
};

export type PerformanceRow = {
  period: string;
  long: string;
  short: string;
  longCount: string;
  shortCount: string;
  sharpe: string;
  totalReturn: string;
  annualizedReturn: string;
  turnover: string;
  drawdown: string;
  fitness: string;
  calmar: string;
};

export type SubmissionDetailModel = {
  submissionId: string;
  submissionNumber: number;
  submissionLabel: string;
  teamId: string;
  teamName: string;
  originalFilename: string;
  status: string;
  dataTrack: DataTrack;
  isStale: boolean;
  rank?: number;
  submittedAt: string;
  scoredAt?: string | null;
  executionParameters: SubmissionExecutionParameters | null;
  kpis: KpiCard[];
  equityCurve: PerformancePoint[];
  performanceAvailability: PerformanceAvailability;
  groupSeries: PerformanceGroupSeries[];
  bestGroupId: string | null;
  metricRows: MetricRow[];
  benchmarkRelativeRows: BenchmarkRelativeRow[];
  performanceRows: PerformanceRow[];
  tradeSummaryRows: TradeSummaryRow[];
  pdfReportAvailable: boolean;
  attributionAvailable: boolean;
};

export type SubmissionDetailDisplay = {
  kpis: KpiCard[];
  metricRows: MetricRow[];
  benchmarkRelativeRows: BenchmarkRelativeRow[];
  tradeSummaryRows: TradeSummaryRow[];
};

const SUBMISSION_DETAIL_QUERY_KEY = "submission-detail" as const;
const SUBMISSION_DETAIL_STALE_MS = 5 * 60 * 1000;

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return `${(value * 100).toFixed(2)}%`;
}

function formatDrawdownPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return formatPercent(Math.abs(value));
}

function formatNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return value.toFixed(digits);
}

function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return String(Math.trunc(value));
}

function toTone(value: number | null | undefined, mode: "higher-better" | "lower-better"): KpiCard["tone"] {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "neutral";
  }
  if (mode === "higher-better") {
    return value > 0 ? "positive" : value < 0 ? "danger" : "neutral";
  }
  return value < 0 ? "positive" : value > 0 ? "danger" : "neutral";
}

function buildKpiCards(metrics: Record<string, number>): KpiCard[] {
  const totalReturn = metrics.total_return ?? metrics.all_return ?? 0;
  const cagr = metrics.cagr ?? metrics.annual_return ?? 0;
  const sharpe = metrics.sharpe ?? 0;
  const maxDrawdown = metrics.max_drawdown ?? 0;
  const maxDrawdownMagnitude = Number.isFinite(maxDrawdown) ? Math.abs(maxDrawdown) : maxDrawdown;

  return [
    {
      id: "total-return",
      label: "Total return",
      value: formatPercent(totalReturn),
      tone: toTone(totalReturn, "higher-better")
    },
    {
      id: "cagr",
      label: "CAGR",
      value: formatPercent(cagr),
      tone: toTone(cagr, "higher-better")
    },
    {
      id: "sharpe",
      label: "Sharpe",
      value: formatNumber(sharpe),
      tone: toTone(sharpe, "higher-better")
    },
    {
      id: "max-drawdown",
      label: "Max drawdown",
      value: formatDrawdownPercent(maxDrawdown),
      tone: toTone(maxDrawdownMagnitude, "lower-better")
    }
  ];
}

const PERCENT_METRICS = new Set([
  "cagr",
  "compounded_total_return",
  "volatility",
  "gross_total_return",
  "close_to_vwap_total_return",
  "vwap_to_close_total_return",
  "total_commission_cost",
  "total_slippage_cost",
  "total_stamp_duty_cost",
  "total_transaction_cost",
  "annualized_transaction_cost"
]);

function formatMetricRowValue(metric: string, value: number | null | undefined): string {
  if (metric === "max_drawdown" || metric === "compounded_max_drawdown") {
    return formatDrawdownPercent(value);
  }
  if (PERCENT_METRICS.has(metric)) {
    return formatPercent(value);
  }
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(4) : String(value ?? "—");
}

function formatMetricRowName(metric: string): string {
  const displayNames: Record<string, string> = {
    active_total_return: "Alpha",
    beta: "Beta",
    cagr: "CAGR",
    t_stat: "t-stat",
    t_stat_p_value: "t-stat p-value",
    gross_total_return: "Gross Return (before cost)",
    close_to_vwap_total_return: "Close → VWAP Return",
    vwap_to_close_total_return: "VWAP → Close Return"
  };
  return displayNames[metric] ?? metric.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function metricHelpKey(metric: string): MetricRow["helpKey"] {
  if (metric === "active_total_return") {
    return "alpha";
  }
  if (metric === "beta") {
    return "beta";
  }
  return undefined;
}

// The cost & attribution block is appended at the end of summary.csv, which pushes it
// far away from the turnover that produces it. Keep the eight keys together, in a fixed
// reading order, and move the block next to average_turnover; every other metric keeps
// the order the report emitted.
const COST_BLOCK_KEYS = [
  "gross_total_return",
  "close_to_vwap_total_return",
  "vwap_to_close_total_return",
  "total_commission_cost",
  "total_slippage_cost",
  "total_stamp_duty_cost",
  "total_transaction_cost",
  "annualized_transaction_cost"
] as const;

const COST_BLOCK_ORDER = new Map<string, number>(
  COST_BLOCK_KEYS.map((metric, index) => [metric, index])
);

const COST_BLOCK_ANCHOR = "average_turnover";

function orderCostBlockEntries(source: Record<string, number>): Array<[string, number]> {
  const entries = Object.entries(source);
  const costEntries = entries
    .filter(([metric]) => COST_BLOCK_ORDER.has(metric))
    .sort(([a], [b]) => (COST_BLOCK_ORDER.get(a) ?? 0) - (COST_BLOCK_ORDER.get(b) ?? 0));
  if (costEntries.length === 0) {
    return entries;
  }
  const rest = entries.filter(([metric]) => !COST_BLOCK_ORDER.has(metric));
  const anchorIndex = rest.findIndex(([metric]) => metric === COST_BLOCK_ANCHOR);
  const insertAt = anchorIndex === -1 ? rest.length : anchorIndex + 1;
  return [...rest.slice(0, insertAt), ...costEntries, ...rest.slice(insertAt)];
}

function buildMetricRows(metrics: Record<string, number>, summary: Record<string, number>): MetricRow[] {
  const source = Object.keys(summary).length > 0 ? summary : metrics;
  const orderedEntries = orderCostBlockEntries(source);
  const noteMap: Record<string, string> = {
    total_return: "Cumulative",
    all_return: "Cumulative",
    annual_return: "Annualized",
    average_year_return: "Calendar average",
    worst_year_return: "Worst calendar year",
    sharpe: "Risk-adjusted",
    max_drawdown: "Worst peak-to-trough",
    average_turnover: "Daily average",
    win_rate: "Profitable days",
    average_long_exposure: "Long exposure",
    average_short_exposure: "Short exposure",
    long_total_return: "Long total return",
    short_total_return: "Short total return",
    annualized_short_profit: "Annualized short profit",
    average_gross_exposure: "Long + short",
    average_net_exposure: "Long - short",
    trading_days: "Observations",
    average_position_count: "Daily positions",
    calmar: "Return / drawdown",
    fitness: "Sharpe × return / turnover",
    raw_total_return: "Raw portfolio",
    raw_sharpe: "Raw portfolio",
    raw_max_drawdown: "Raw portfolio",
    raw_calmar: "Raw portfolio",
    risk_free_rate: "Annual risk-free rate",
    risk_free_daily_return: "Daily risk-free rate",
    beta: "Benchmark beta",
    tracking_error: "Active risk",
    information_ratio: "Active Sharpe",
    active_total_return: "Cumulative active return",
    active_annual_return: "Beta-adjusted",
    active_max_drawdown: "Beta-adjusted",
    active_calmar: "Beta-adjusted",
    cagr: "Geometric annualized",
    compounded_total_return: "Compounded",
    compounded_max_drawdown: "Compounded equity",
    compounded_calmar: "CAGR / compounded drawdown",
    volatility: "Annualized stdev",
    sortino: "Downside risk-adjusted",
    t_stat: "Mean / standard error",
    t_stat_p_value: "Normal approx.",
    gross_total_return: "Before cost",
    close_to_vwap_total_return: "Overnight + opening",
    vwap_to_close_total_return: "Intraday leg",
    total_commission_cost: "Both directions",
    total_slippage_cost: "Both directions",
    total_stamp_duty_cost: "Sell side only",
    total_transaction_cost: "All three components",
    annualized_transaction_cost: "Per year"
  };

  return orderedEntries
    .filter(([metric, value]) => !isBenchmarkRelativeField(metric) && isReportableMetric(value))
    .map(([metric, value]) => ({
      helpKey: metricHelpKey(metric),
      metric: formatMetricRowName(metric),
      value: formatMetricRowValue(metric, value),
      note: noteMap[metric] ?? ""
    }));
}

const BENCHMARK_RELATIVE_PREFIXES = ["benchmark_", "excess_", "strategy_"] as const;

function isBenchmarkRelativeField(field: string): boolean {
  return BENCHMARK_RELATIVE_PREFIXES.some((prefix) => field.startsWith(prefix));
}

function isReportableMetric(value: number | null | undefined): boolean {
  return typeof value !== "number" || Number.isFinite(value);
}

type BenchmarkRelativeRowDefinition = {
  field: string;
  labelKey: string;
  note: string;
  format: (value: number) => string;
  order: number;
};

/**
 * Reporting-only "strategy vs CSI 300" block. Order follows cumulative ->
 * annualized -> geometric -> risk -> sample size so the table reads top-down.
 */
const BENCHMARK_RELATIVE_ROW_DEFINITIONS: BenchmarkRelativeRowDefinition[] = [
  {
    field: "strategy_total_return",
    labelKey: "submissionDetail.strategyTotalReturnRaw",
    note: "Raw portfolio",
    format: formatPercent,
    order: 10
  },
  {
    field: "benchmark_total_return",
    labelKey: "submissionDetail.benchmarkTotalReturn",
    note: "Arithmetic",
    format: formatPercent,
    order: 20
  },
  {
    field: "excess_total_return",
    labelKey: "submissionDetail.excessTotalReturn",
    note: "Strategy − CSI 300",
    format: formatPercent,
    order: 30
  },
  {
    field: "strategy_annual_return",
    labelKey: "submissionDetail.strategyAnnualReturnRaw",
    note: "Raw portfolio",
    format: formatPercent,
    order: 40
  },
  {
    field: "benchmark_annual_return",
    labelKey: "submissionDetail.benchmarkAnnualReturn",
    note: "Arithmetic",
    format: formatPercent,
    order: 50
  },
  {
    field: "excess_annual_return",
    labelKey: "submissionDetail.excessAnnualReturn",
    note: "Annualized",
    format: formatPercent,
    order: 60
  },
  {
    field: "benchmark_cagr",
    labelKey: "submissionDetail.benchmarkCagr",
    note: "Geometric",
    format: formatPercent,
    order: 70
  },
  {
    field: "excess_compounded_return",
    labelKey: "submissionDetail.excessCompoundedReturn",
    note: "Geometric",
    format: formatPercent,
    order: 80
  },
  {
    field: "excess_cagr",
    labelKey: "submissionDetail.excessCagr",
    note: "Annualized",
    format: formatPercent,
    order: 90
  },
  {
    field: "excess_volatility",
    labelKey: "submissionDetail.excessTrackingError",
    note: "Annualized excess stdev",
    format: formatPercent,
    order: 100
  },
  {
    field: "excess_information_ratio",
    labelKey: "submissionDetail.excessInformationRatio",
    note: "Excess / tracking error",
    format: (value) => formatNumber(value, 2),
    order: 110
  },
  {
    field: "excess_beta",
    labelKey: "submissionDetail.excessBeta",
    note: "Regression slope",
    format: (value) => formatNumber(value, 3),
    order: 120
  },
  {
    field: "excess_max_drawdown",
    labelKey: "submissionDetail.excessMaxDrawdown",
    note: "Excess equity",
    format: formatDrawdownPercent,
    order: 130
  },
  {
    field: "excess_win_rate",
    labelKey: "submissionDetail.excessWinRate",
    note: "Days beating CSI 300",
    format: formatPercent,
    order: 140
  },
  {
    field: "excess_observations",
    labelKey: "submissionDetail.excessObservations",
    note: "Aligned observations",
    format: formatCount,
    order: 150
  }
];

function buildBenchmarkRelativeRows(
  metrics: Record<string, number>,
  summary: Record<string, number>
): BenchmarkRelativeRow[] {
  const source = Object.keys(summary).length > 0 ? summary : metrics;

  return BENCHMARK_RELATIVE_ROW_DEFINITIONS.filter((definition) => {
    const value = source[definition.field];
    return typeof value === "number" && Number.isFinite(value);
  })
    .sort((left, right) => left.order - right.order)
    .map((definition) => ({
      field: definition.field,
      labelKey: definition.labelKey,
      value: definition.format(source[definition.field]),
      note: definition.note
    }));
}

function buildTradeSummaryRows(summary: Record<string, number>): TradeSummaryRow[] {
  const keys = ["win_rate", "average_turnover", "trading_days", "average_position_count"];
  const rows: TradeSummaryRow[] = [];

  for (const key of keys) {
    const value = summary[key];
    if (value !== undefined && Number.isFinite(value)) {
      const display = key === "win_rate" || key === "average_turnover" ? formatPercent(value) : String(value);
      rows.push({
        label: key.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase()),
        value: display
      });
    }
  }

  if (rows.length === 0) {
    rows.push(
      { label: "Winning trades", value: "—" },
      { label: "Average turnover", value: "—" },
      { label: "Trading days", value: "—" }
    );
  }

  return rows;
}

function buildPerformanceRows(rows: BackendSubmissionDetail["performance_table"] = []): PerformanceRow[] {
  return rows.map((row) => ({
    period: String(row.period),
    long: formatNumber(row.long, 3),
    short: formatNumber(row.short, 3),
    longCount: formatCount(row.long_count),
    shortCount: formatCount(row.short_count),
    sharpe: formatNumber(row.sharpe, 6),
    totalReturn: formatNumber(row.total_return, 6),
    annualizedReturn: formatNumber(row.annualized_return, 6),
    turnover: formatNumber(row.turnover, 3),
    drawdown: formatNumber(row.drawdown, 3),
    fitness: formatNumber(row.fitness, 6),
    calmar: formatNumber(row.calmar, 6)
  }));
}

export function toSubmissionDetailModel(backendDetail: BackendSubmissionDetail): SubmissionDetailModel {
  const metrics = (backendDetail.metrics ?? {}) as Record<string, number>;
  const artifacts = (backendDetail.artifacts ?? {}) as Record<string, unknown>;
  const summary = (artifacts.summary as Record<string, number>) ?? {};
  const equityCurve = buildPerformancePointsFromArtifacts(artifacts);
  const groupSeries = buildGroupSeriesFromGraphData(artifacts.graph_data);
  const bestGroupId = groupSeries.find((group) => group.isBest)?.id ?? null;

  return {
    submissionId: backendDetail.submission_id,
    submissionNumber: backendDetail.submission_number,
    submissionLabel: backendDetail.submission_label,
    teamId: backendDetail.team_id,
    teamName: backendDetail.team_name,
    originalFilename: backendDetail.original_filename,
    status: backendDetail.status,
    dataTrack: normalizeDataTrack(backendDetail.data_track),
    isStale: backendDetail.stale,
    submittedAt: backendDetail.submitted_at,
    scoredAt: backendDetail.scored_at,
    executionParameters: backendDetail.execution_parameters ?? null,
    kpis: buildKpiCards(metrics),
    equityCurve,
    performanceAvailability: buildPerformanceAvailability(equityCurve),
    groupSeries,
    bestGroupId,
    metricRows: buildMetricRows(metrics, summary),
    benchmarkRelativeRows: buildBenchmarkRelativeRows(metrics, summary),
    performanceRows: buildPerformanceRows(backendDetail.performance_table),
    tradeSummaryRows: buildTradeSummaryRows(summary),
    pdfReportAvailable: backendDetail.pdf_report_available ?? false,
    attributionAvailable: backendDetail.attribution_available ?? false
  };
}

export function toSubmissionDetailDisplay(model: SubmissionDetailModel): SubmissionDetailDisplay {
  return {
    kpis: model.kpis,
    metricRows: model.metricRows,
    benchmarkRelativeRows: model.benchmarkRelativeRows,
    tradeSummaryRows: model.tradeSummaryRows
  };
}

async function fetchSubmissionDetailModel(submissionId: string): Promise<SubmissionDetailModel> {
  const backendDetail = await fetchSubmissionDetail(submissionId);
  return toSubmissionDetailModel(backendDetail);
}

export function prefetchSubmissionDetail(queryClient: QueryClient, submissionId: string): Promise<void> {
  if (!submissionId) {
    return Promise.resolve();
  }
  return queryClient.prefetchQuery<SubmissionDetailModel, StudentApiError>({
    queryKey: [SUBMISSION_DETAIL_QUERY_KEY, submissionId],
    queryFn: () => fetchSubmissionDetailModel(submissionId),
    staleTime: SUBMISSION_DETAIL_STALE_MS
  });
}

export function useSubmissionDetail(submissionId: string) {
  return useQuery<SubmissionDetailModel, StudentApiError>({
    queryKey: [SUBMISSION_DETAIL_QUERY_KEY, submissionId],
    queryFn: () => fetchSubmissionDetailModel(submissionId),
    enabled: Boolean(submissionId),
    retry: false,
    staleTime: SUBMISSION_DETAIL_STALE_MS
  });
}
