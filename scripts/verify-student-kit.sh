#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLATFORM="${1:-macos-arm64}"
TMP_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

cd "$TMP_DIR"
unzip -q "$PROJECT_ROOT/runs/web_platform/exports/student/learning-data.zip"
unzip -q "$PROJECT_ROOT/runs/web_platform/exports/student/environment-$PLATFORM.zip"
chmod +x setup_mac.command
./setup_mac.command
"runtime/bin/python" run_learning_backtest.py --strategy generate_signals.py --output output/local_run

# The kit must ship the cost/attribution reporting surface too: summary keys plus the
# per-day parquet a student can reconcile against them.
"runtime/bin/python" - <<'PY'
from pathlib import Path

import pandas as pd

report = Path("output/local_run")
summary = pd.read_csv(report / "summary.csv").iloc[0]
attribution_path = report / "daily_attribution.parquet"
if not attribution_path.exists():
    raise SystemExit(f"missing cost attribution artifact: {attribution_path}")

for column in (
    "gross_total_return",
    "total_commission_cost",
    "total_slippage_cost",
    "total_stamp_duty_cost",
    "total_transaction_cost",
    "annualized_transaction_cost",
):
    if column not in summary:
        raise SystemExit(f"summary.csv is missing the cost key: {column}")

attribution = pd.read_parquet(attribution_path)
if attribution.empty:
    print("daily_attribution.parquet is empty: nothing to reconcile")
else:
    gross = float(attribution["gross_return"].sum())
    cost = float(attribution["transaction_cost"].sum())
    net = float(attribution["portfolio_return"].sum())
    if abs((gross - cost) - net) > 1e-9:
        raise SystemExit(f"gross - cost != net: {gross} - {cost} != {net}")
    if abs(cost - float(summary["total_transaction_cost"])) > 1e-9:
        raise SystemExit("daily transaction_cost does not match summary.csv")
    print(f"cost reconciliation: gross {gross:.4%} - cost {cost:.4%} = net {net:.4%}")
PY

echo "SUCCESS: student kit runs on $PLATFORM"
