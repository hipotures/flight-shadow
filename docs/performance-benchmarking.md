# FlightShadow — Automated Performance Benchmarking & Regression Suite

FlightShadow includes a standalone, deterministic workload replay and ClickHouse regression analysis tool at [scripts/benchmark.py](../scripts/benchmark.py) (Python 3 standard library only — no external packages, no AI agent, no browser automation, and no embedded credentials).

---

## 1. Quick Usage

Set ClickHouse credentials via environment variables (never hardcode passwords):

```bash
export CLICKHOUSE_URL="http://127.0.0.1:18123"
export CLICKHOUSE_USER="flightshadow"
export CLICKHOUSE_PASSWORD="<password>"
```

### Run a Benchmark Profile

```bash
# Lightweight post-import / post-change check (~2-3 seconds)
python3 scripts/benchmark.py run --profile quick --flush-logs

# Complete fixed-workload benchmark (all 8 global airports, radii 10-500 km, 15m-24h, M4 flow)
python3 scripts/benchmark.py run --profile full --repetitions 2 --warmup 1 --flush-logs

# Separate 7-day / 14-day / 30-day scaling workloads
python3 scripts/benchmark.py run --profile scaling-7d --repetitions 2 --warmup 1 --flush-logs --require-clean
python3 scripts/benchmark.py run --profile scaling-14d --repetitions 2 --warmup 1 --flush-logs --require-clean
python3 scripts/benchmark.py run --profile scaling-30d --repetitions 2 --warmup 1 --flush-logs --require-clean

# Concurrent API + background rebuild or batch import contention (isolated scratch tables)
python3 scripts/benchmark.py run --profile concurrent-rebuild --concurrency 4 --repetitions 1 --warmup 0 --flush-logs --require-clean
python3 scripts/benchmark.py run --profile concurrent-import --concurrency 4 --repetitions 1 --warmup 0 --flush-logs --require-clean

# Concurrent mixed user replay (4 simulated users)
python3 scripts/benchmark.py run --profile mixed --concurrency 4 --repetitions 2 --flush-logs

# Against local HTTPS reverse proxy
python3 scripts/benchmark.py run --base-url https://flightshadow.homestack.app --profile quick --flush-logs
```

### Compare Against a Reference Baseline

```bash
python3 scripts/benchmark.py compare \
  reports/benchmarks/20261214T200756Z-39916ac \
  reports/benchmarks/<new-run-id> \
  --max-p95-regression-pct 25 \
  --max-mem-regression-pct 30
```

Exit codes:
- `0`: Pass (compatible workloads, no regressions exceeded thresholds).
- `1`: Regression detected (latency, peak memory, or error rate exceeded threshold).
- `2`: Incompatible workload comparison (e.g. comparing `fixed` vs `scaling`) or invalid arguments.

### Longitudinal History

```bash
python3 scripts/benchmark.py history
```

---

## 2. Workload Families & Scenarios

The suite maintains two strictly separated workload families so fixed-dataset regressions are never conflated with growing-window scaling tests:

- **`fixed`** (`quick`, `full`, `concurrent`, `mixed`): Replays identical dates (`--date 2026-12-12`), windows, airports (`EPKK, EPKT, EGLL, KJFK, RJTT, SBGR, FAOR, YSSY`), deterministic aircraft segments, geographic tiles (`FSG1`), and M4 flow queries (`FSF1`). Answers: *"Does adding another week of historical data slow down identical queries?"*
- **`scaling`** (`scaling`): Automatically widens multi-day M4 flow queries to span all available UTC days from `/api/v1/availability`. Answers: *"How does FlightShadow perform when users query the full growing archive?"*

### Deterministic Scenarios Included

1. **`startup`**: Availability, airport search, airport detail, nearby airports, initial `EPKK 50 km 1h` `FSB1`.
2. **`airport_hopping`**: Sequential visits across all 8 global airports with return visits to measure warm cache behavior.
3. **`radius_expansion`**: `10, 25, 50, 100, 250, 500 km` at `EPKK`.
4. **`time_window_expansion`**: `15m, 1h, 6h, 24h` raw `FSB1` at `EGLL`.
5. **`aircraft_inspection`**: Deterministically selected segments from returned regional tracks (`GET /api/v1/segments/{id}`, read-only).
6. **`historical_navigation`**: Identical `EPKK 50 km 1h` queries across multiple imported UTC days.
7. **`geographic_context`**: `/api/v1/geo/status` + Regional/Local/Airport `FSG1` tiles (first & warm repeat).
8. **`m4_flow_analysis` / `m4_flow_scaling`**: `/api/v1/flow.bin` (`FSF1`) and `/api/v1/flow` (JSON) across H3 resolutions 4, 5, 6, 7.

---

## 3. ClickHouse Correlation & Report Bundle

Every HTTP request captures `X-Request-Id`, `X-ClickHouse-Query-Id`, `Server-Timing` (`db`, `process`, `serialize`, `total`), TTFB, total wall time, HTTP compression, and binary header metadata (`FSB1`, `FSG1`, `FSF1`). After execution, the tool correlates exact `query_id`s against `system.query_log` (without broad timestamp contamination) and writes a self-contained, schema-versioned (`1.0`) bundle under `reports/benchmarks/<UTC-timestamp>-<git-commit>/`:

- `report.md` — Executive summary, dataset inventory, scenario/category tables, and regression verdict.
- `summary.json` — Complete structured metrics and top-25 bottleneck rankings.
- `environment.json` — Pre/post CPU, RAM, disk, ClickHouse version/settings, table/projection sizes, and merge activity.
- `workload.json` — Exact executed operations and seed for reproducibility.
- `http_requests.csv` & `clickhouse_queries.csv` — Raw per-request and per-query telemetry.
- `regressions.json` & `errors.json` — Threshold comparison results and any failures/incomplete correlation warnings.

---

## 4. Historical Reference vs. Controlled Benchmarks

### Observational Reference (Manual Query-Log Analysis, Dec 14, 2026 — ~505M Rows, Pre-Optimization)

Preserved strictly as a historical observational snapshot (not directly comparable to controlled `fixed` replay):
- `track_points`: ~`505M` rows (`6.2 GiB`), `1,645` created parts, `348` merges (`17.3 GiB` merged).
- Regional trajectory queries: `p50 68 ms`, `p95 607 ms`, max `1,011 ms`, peak memory up to `542 MiB`.
- Individual aircraft lookups: `p50 36 ms`, `p95 73 ms`, `~1.77M` rows read per `~3,500` returned rows.
- Daily availability: `p50 6 ms`, `p95 12 ms`.

### First Official Controlled Benchmark Reports (Dec 14, 2026 — 680.6M Rows, Clean Build `39916ac`)

- **Fixed Full (`reports/benchmarks/20261214T200756Z-39916ac`)**: `108` HTTP requests (`0` errors), `114/114` ClickHouse queries correlated (`0` missing). HTTP `p50 = 12.06 ms`, `p95 = 223.95 ms`. Server build verified via `/health/ready`: `build_commit = 39916ac`, `build_dirty = false`.
- **Scaling (`reports/benchmarks/20261214T200805Z-39916ac`)**: `114` HTTP requests (`0` errors), `120/120` ClickHouse queries correlated (`0` missing). HTTP `p50 = 12.13 ms`, `p95 = 308.67 ms` including full 7-day `EPKK/EGLL/KJFK` M4 flow queries.
- **Direct ClickHouse filtering:** Every benchmark request propagates `X-Benchmark-Run` and `X-Benchmark-Scenario` into `system.query_log.log_comment` (`benchmark_run` and `benchmark_scenario`), queryable directly via [scripts/sql/06_benchmark_run_queries.sql](../scripts/sql/06_benchmark_run_queries.sql).

- **M4.1 Controlled Reports (Dec 14, 2026 — 680.6M Rows, Clean Build `0d64e3a`, Schema `1.1`):**
  - **Fixed Full (`reports/benchmarks/20261214T214748Z-0d64e3a`):** `114` requests (`0` errors), `120/120` ClickHouse queries correlated (`0` missing). HTTP `p50 = 12.36 ms`, `p95 = 105.84 ms` (`m4_flow_analysis` p95 `-61.8%` vs `39916ac`).
  - **Scaling 7d (`reports/benchmarks/20261214T214755Z-0d64e3a`):** `124` requests (`0` errors), `130/130` CH queries correlated. Uncached flow `p50 = 93.66 ms` vs cached `p50 = 22.36 ms`; `X-Flow-Aggregation-Level` recorded per request (`flow_daily_r4`, `flow_cells_hourly`, `track_points`).
  - **Concurrent Rebuild (`reports/benchmarks/20261214T214812Z-0d64e3a`):** `4` concurrent clients + 2-thread `flow_daily_r4` rebuild, `0` errors, HTTP `p50 = 29.13 ms`, `p95 = 327.89 ms`.
  - **Concurrent Import (`reports/benchmarks/20261214T214816Z-0d64e3a`):** `4` concurrent clients + 500k-row batch inserts, `0` errors, HTTP `p50 = 35.58 ms`, `p95 = 359.99 ms`.
- **M5 Live Sky & Coexistence Reports (Dec 14, 2026 — Clean Build `3a3bd2a`):**
  - **Live Sky (`reports/benchmarks/20261214T220548Z-3a3bd2a`, `live-sky`, `concurrency=4`):** `20` requests (`0` errors), HTTP `p50 = 1.31 ms`, `p95 = 111.96 ms`, `130.5 req/s`, `8/8` ClickHouse coexistence queries correlated.
  - **Historical Regression Check (`reports/benchmarks/20261214T220554Z-3a3bd2a` vs `0d64e3a`):** **PASS (`0` regressions)**, HTTP `p50 = 12.30 ms`, `120/120` ClickHouse queries correlated (`0` missing).
- **Identity & Provenance:** Every schema `1.1` bundle records `server_build_commit`, `benchmark_client_commit`, `workload_identity`, `dataset_identity`, `aggregate_storage`, `write_amplification_24h`, `by_aggregation_level`, and `by_cache_mode`.

Unit tests: `PYTHONPATH=scripts python3 -m unittest scripts/test_benchmark.py -v` (`7/7` passing).
