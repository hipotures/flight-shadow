# ClickHouse Query Observability & Performance Profiling

This document describes FlightShadow's ClickHouse observability configuration, application-level request/query correlation, end-to-end stage timing separation, reusable SQL profiling scripts, and baseline measurements on the `2026-12-12` global ADS-B dataset (`91,522,055` observations).

---

## 1. Effective Server & User Configuration

FlightShadow runs a user-owned native ClickHouse `26.11.19.9` instance (`127.0.0.1:18123` HTTP / `127.0.0.1:19000` TCP) storing all data, temporary files, and system logs on a dedicated disk-backed `ext4` filesystem (`/home/user/flightshadow-data/clickhouse-native/data/` on `/dev/sdb`, never RAM-backed `tmpfs`).

Reference configuration templates (without credentials) are version-controlled in:

- [config/clickhouse/observability-config.xml](../config/clickhouse/observability-config.xml)
- [config/clickhouse/users-profile.xml](../config/clickhouse/users-profile.xml)

### Application User Profile (`flightshadow` -> `default` profile)

| Setting | Value | Rationale |
|---|---:|---|
| `log_queries` | `1` | Record all FlightShadow queries in `system.query_log` |
| `log_queries_probability` | `1` | 100% sampling (no missed queries) |
| `log_queries_min_query_duration_ms` | `0` | Capture even sub-millisecond fast queries (`health_ready`, `airport_runways`) |
| `log_queries_min_type` | `QUERY_START` | Record start, finish, and exception events |
| `log_profile_events` | `1` | Capture per-query `ProfileEvents` (CPU, cache hits, parts/marks, OS I/O) |
| `log_query_settings` | `1` | Record non-default per-query settings for reproducibility |
| `log_query_threads` | `0` | Disabled globally to avoid overhead; enable per-query via `SETTINGS log_query_threads = 1` |
| `query_profiler_real_time_period_ns` | `0` | Sampling profiler disabled globally; enable per-query when investigating hotspots |
| `query_profiler_cpu_time_period_ns` | `0` | CPU sampling profiler disabled globally; enable per-query when profiling |
| `memory_profiler_step` | `0` | Memory stack profiler disabled globally; enable per-query when profiling allocations |

### Persistent System Log Tables & TTL Retention

All seven system log tables are configured as persistent disk-backed `MergeTree` tables partitioned by `toYYYYMM(event_date)` with `max_size_rows = 1048576` and strict TTL deletion policies to prevent unbounded disk growth:

| System Table | Active Globally | TTL Retention | Purpose |
|---|:---:|---:|---|
| `system.query_log` | Yes | 30 days | Primary per-query latency, CPU, memory, read volume, and `ProfileEvents` |
| `system.part_log` | Yes | 30 days | Part creation, merges, mutations, and ingestion part health |
| `system.metric_log` | Yes (1 s) | 14 days | Server-level instant metrics and cumulative event deltas |
| `system.asynchronous_metric_log` | Yes | 14 days | Background OS/memory/cache metrics (mark cache, page cache, RSS) |
| `system.query_metric_log` | Yes (1 s) | 14 days | Per-second resource snapshots for long-running queries (>1 s) |
| `system.query_thread_log` | On-demand | 7 days | Thread-level execution breakdown (enable per-query with `SETTINGS log_query_threads = 1`) |
| `system.trace_log` | On-demand | 7 days | Real-time/CPU/memory stack traces (enable per-query with `query_profiler_*_period_ns`) |

---

## 2. Application Correlation & End-to-End Stage Timing

### Structured `query_id` and `log_comment`

In `crates/fs-clickhouse/src/lib.rs`, `ClickHouseStore::tagged_client` attaches both a unique `query_id` and a compact JSON `log_comment` to every query via `with_setting`:

- **`query_id`**: `fs-<category>-q-<epoch_ms_hex>-<pid_hex>-<seq_hex>` (e.g., `fs-tracks_regional_bin-q-1a2753fe90c-c93a-000041`)
- **`log_comment`**:
  ```json
  {
    "app": "flightshadow",
    "category": "tracks_regional_bin",
    "request_id": "req-1a2753fe90c-c93a-000040",
    "endpoint": "/api/v1/tracks/regional.bin",
    "detail": "r=50km,w=86400s,max=1000000"
  }
  ```

### Distinguishing DB, Backend, Serialization, Network, and Frontend Time

Every `fs-server` API response emits standard observability headers (exposed via CORS):

- `X-Request-Id`: Unique HTTP request identifier matching `JSONExtractString(log_comment, 'request_id')` in `system.query_log`.
- `X-ClickHouse-Query-Id`: Comma-separated ClickHouse `query_id`(s) executed by the request.
- `Server-Timing`: `db;dur=<ms>, process;dur=<ms>, serialize;dur=<ms>, total;dur=<ms>`
  - `db`: ClickHouse query execution + HTTP RowBinary read into Rust.
  - `process`: Rust trajectory segmentation and post-processing.
  - `serialize`: JSON or `FSB1` binary payload encoding.
  - `total`: Total backend handler duration.

In `web/static/api.js`, `parseServerTiming()` reads these headers alongside client wall time (`fetchMs`) and binary decode time (`parseMs`), while `FlightShadowScene` records GPU buffer build time (`buildMs`) and frame time (`avgFrameMs`), cleanly isolating:

1. **ClickHouse engine execution** (`system.query_log.query_duration_ms`)
2. **DB-to-backend transfer & decoding** (`Server-Timing.db - query_duration_ms`)
3. **Backend segmentation** (`Server-Timing.process`)
4. **Payload serialization** (`Server-Timing.serialize`)
5. **Network transfer** (`client fetchMs - Server-Timing.total`)
6. **Frontend decode, GPU upload & render** (`parseMs`, `buildMs`, `avgFrameMs`)

---

## 3. Reusable SQL Profiling Scripts

All scripts live under `scripts/sql/` and can be executed via `clickhouse-client` or HTTP `curl`:

- [scripts/sql/01_category_latency_and_volume.sql](../scripts/sql/01_category_latency_and_volume.sql) — Query frequency, `p50`/`p90`/`p95`/`p99`/`max` latency, CPU time, peak memory, rows/bytes read, and result rows grouped by `category`.
- [scripts/sql/02_cache_and_profile_events.sql](../scripts/sql/02_cache_and_profile_events.sql) — Mark cache hit ratio, part/mark pruning, compressed vs. OS disk reads, and user/system CPU microseconds.
- [scripts/sql/03_slowest_and_heaviest_queries.sql](../scripts/sql/03_slowest_and_heaviest_queries.sql) — Top 25 slowest FlightShadow queries with `request_id`, `query_id`, `detail`, CPU, memory, and read volume.
- [scripts/sql/04_request_trace_by_id.sql](../scripts/sql/04_request_trace_by_id.sql) — Correlate a specific HTTP `X-Request-Id` across all ClickHouse queries it triggered.
- [scripts/sql/05_system_log_storage_health.sql](../scripts/sql/05_system_log_storage_health.sql) — Verify disk size, row counts, active parts, and TTL clauses of all 7 system log tables.

### Example Invocation

```bash
curl -sS -u flightshadow:flightshadow_local 'http://127.0.0.1:18123/' \
  --data-binary @scripts/sql/01_category_latency_and_volume.sql
```

### Targeted Per-Query Profiling (When Investigating a Bottleneck)

Because `log_query_threads` and `query_profiler_*_period_ns` are intentionally `0` globally, enable them on a single query when deeper thread or stack-trace profiling is needed:

```sql
SELECT ...
SETTINGS
    log_query_threads = 1,
    query_profiler_real_time_period_ns = 10000000,
    query_profiler_cpu_time_period_ns = 10000000;
```

Then flush and inspect `system.query_thread_log` and `system.trace_log` filtered by `query_id`.

---

## 4. Baseline Measurements (`2026-12-12` Global Dataset, 91.52M Rows)

Recorded on `2026-12-14` over 3 warm runs per endpoint against `fs-server` (`127.0.0.1:18080`) and ClickHouse `26.11.19.9` (`127.0.0.1:18123`, `1` active merged part on `track_points`, `mark_cache_size = 512 MiB`).

### End-to-End Stage Breakdown (`Server-Timing` vs. ClickHouse `query_log`, Median of 3 Warm Runs)

| Workload | Payload | CH Exec (`query_log`) | Backend `db` | Backend `process` | Backend `serialize` | Backend `total` | Client Wall |
|---|---:|---:|---:|---:|---:|---:|---:|
| `health_ready` | 49 B | 0 ms | 0.9 ms | 0.0 ms | 0.0 ms | 0.9 ms | 1.2 ms |
| `availability` | 1.4 KB | 468 ms | 470.7 ms | 0.0 ms | 0.0 ms | 470.7 ms | 471.3 ms |
| `airport_search` (`Krakow`) | 2.2 KB | 36 ms | 37.0 ms | 0.0 ms | 0.01 ms | 37.0 ms | 37.6 ms |
| `airport_detail` (`EPKK`) | 0.8 KB | 5 ms | 7.8 ms | 0.0 ms | 0.0 ms | 7.8 ms | 8.3 ms |
| `EPKK 50 km 1h` (JSON) | 1.21 MiB | 14 ms | 16.6 ms | 0.55 ms | 1.89 ms | 26.6 ms | 29.0 ms |
| `EPKK 50 km 1h` (`FSB1`) | 105.2 KiB | 10 ms | 12.7 ms | 0.52 ms | 0.09 ms | 13.4 ms | 14.1 ms |
| `EPKK 100 km 24h` (`FSB1`) | 2.94 MiB | 69 ms | 90.1 ms | 22.6 ms | 2.56 ms | 115.1 ms | 121.9 ms |
| `EGLL 50 km 1h` (`FSB1`) | 1.42 MiB | 43 ms | 62.2 ms | 7.0 ms | 1.06 ms | 69.8 ms | 72.8 ms |
| `EGLL 50 km 24h` (`FSB1`) | 20.42 MiB | 327 ms | 394.5 ms | 106.7 ms | 23.3 ms | 521.4 ms | 572.6 ms |
| `segment_detail` (`4d0283`) | 291.7 KiB | 21 ms | 27.4 ms | 0.16 ms | 0.22 ms | 28.7 ms | 29.5 ms |

### ClickHouse Resource & Cache Efficiency (`system.query_log` Baseline)

| Category | p50 ms | p95 ms | Avg CPU ms | Peak Mem | Avg Read Rows | Avg Read Bytes | Avg Marks | Mark Cache Hit % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `tracks_regional_bin` | 69 | 335 | 166.2 | 142.45 MiB | 572,757 | 26.58 MiB | 69.9 | 100.0% |
| `tracks_regional_json` | 14 | 21 | 20.2 | 10.60 MiB | 139,264 | 4.60 MiB | 17.0 | 85.5% |
| `segment_points` | 21 | 38 | 52.8 | 19.67 MiB | 1,228,209 | 23.70 MiB | 150.0 | 99.6% |
| `availability_days` | 468 | 483 | 1,808.6 | 17.44 MiB | 91,522,055 | 1.45 GiB | 11,176.0 | 91.7% |
| `airport_search` | 36 | 61 | 44.4 | 8.15 MiB | 110,763 | 7.60 MiB | 7.7 | 77.6% |
| `airport_detail` | 5 | 8 | 5.5 | 8.97 MiB | 42,496 | 1.20 MiB | 4.3 | 100.0% |
| `airport_runways` | 2 | 3 | 2.6 | 7.70 MiB | 8,192 | 846.85 KiB | 1.0 | 91.7% |
| `health_ready` | 0 | 1 | 1.2 | 7.56 MiB | 1 | 1.00 B | 0.0 | — |

### Key Scaling Takeaways for Multi-Month Archives

1. **H3 + time pruning is highly effective**: Even on London Heathrow 24h (`867,413` returned points), ClickHouse reads only `1.29M` rows (`1.4%` of the 91.52M-row day) with `100%` mark cache hit ratio and `327 ms` engine time.
2. **First scaling bottleneck identified & resolved (Section 5)**: `availability_days` (`GET /api/v1/availability`) previously scanned all `91.52M` rows (`468 ms` for 1 day); it is now served from `daily_coverage_by_source` in `3 ms` p50 (`5` rows read).
3. **Backend segmentation dominates non-DB time on 24h dense hubs**: On `EGLL 50 km 24h`, Rust segmentation (`106.7 ms`) accounts for ~20% of backend time while `FSB1` binary serialization takes only `23.3 ms` for `20.4 MiB`.

---

## 5. Availability Query Optimization (`daily_coverage_by_source`)

### Architecture Evaluation

Three candidate approaches were evaluated to eliminate the full scan of `track_points` on `GET /api/v1/availability`:

1. **`import_manifests` alone (rejected)**: Cannot accurately split archives that cross UTC midnight (the `v2026.12.12` archive contains 7 boundary observations on `2026-12-13 00:00:00 UTC`) and cannot compute exact `uniqExact(aircraft_id)` across overlapping archives.
2. **Live `MATERIALIZED VIEW` on `track_points` (rejected)**: Accumulates rows immediately during in-progress or failed imports and does not automatically retract aggregate states when `ALTER TABLE track_points DELETE WHERE source_id = ?` runs during retries or forced reimports.
3. **Dedicated per-`(day_utc, source_id)` `AggregatingMergeTree` summary table (`daily_coverage_by_source`) (selected)**:
   - Stores exact `SimpleAggregateFunction(sum, UInt64)` (`point_count`), exact `AggregateFunction(uniqExact, String)` (`aircraft_state`), and `min`/`max` timestamps per `(day_utc, source_id)`.
   - Rebuilt atomically per `source_id` via `rebuild_daily_coverage_for_source(source_id)` in `fs-ingest` **after** all batches commit and **before** recording the `'completed'` manifest; cleared synchronously in `delete_source_data(source_id)`.
   - Queried with `WHERE source_id IN (SELECT source_id FROM import_manifests WHERE source_kind = 'adsb_trace_archive' GROUP BY source_id HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed')`, guaranteeing failed/in-progress imports never appear and `track_points` is never scanned on availability requests.
   - Backfilled for the existing `2026-12-12` dataset in `0.44 s` via `fs-ingest backfill-coverage` without re-downloading or reimporting the archive (`1.00 MiB` on disk, `2` rows).

### Before vs. After Benchmark (`availability_days`, 20 Warm Runs)

| Metric | Baseline (`track_points` scan) | Optimized (`daily_coverage_by_source`) | Improvement |
|---|---:|---:|---:|
| ClickHouse p50 latency | 468 ms | **3 ms** | **156× faster** |
| ClickHouse p95 / p99 latency | 483 ms | **7 ms / 7 ms** | **69× faster** |
| Rows read | 91,522,055 | **5** (2 summary + 3 manifest) | **18.3M× fewer** |
| Bytes read | 1.45 GiB | **622 B** | **2.5M× less** |
| Avg CPU time | 1,808.6 ms | **4.34 ms** | **416× less** |
| Peak memory | 17.44 MiB | **9.71 MiB** | **44% lower** |
| Selected marks | 11,176 | **2** (`100%` mark cache hit) | **5,588× fewer** |
| HTTP `/api/v1/availability` p50 | 471.3 ms | **6.0 ms** (p95 `9.46 ms`) | **78× faster** |

Verified exact bit-for-bit response match on both `http://127.0.0.1:18080/api/v1/availability` and live HTTPS `https://flightshadow.homestack.app/api/v1/availability` (`HTTP/2 200`, `Server-Timing: db;dur=10.15, total;dur=10.17`).

### Audit of Remaining Application Query Categories

- **`tracks_regional_bin` / `tracks_regional_json`**: Properly pruned by `(h3_res4, toStartOfHour(observed_at), ...)` — reads `0.07%`–`1.4%` of `track_points`. No full scan.
- **`segment_points`**: Properly pruned by `bloom_filter(0.01)` on `aircraft_id` + monthly partition — reads `1.3%` of `track_points` (`21 ms` p50). No full scan.
- **`airport_runways` / `segment_aircraft_meta`**: Properly pruned by primary sort keys (`1–2` marks, `2 ms` p50).
- **`airport_search` / `airport_detail`**: Scan the static 86,529-row `airports` table (`36 ms` / `5 ms` p50) because `airports` is ordered by `(id)` and performs diacritic-folded substring `LIKE`. Because `airports` does not grow with historical ADS-B archives, this is acceptable today and left unoptimized to avoid speculative schema changes.

---

## 6. Wide-Radius (`250 km` / `500 km`) & Regional Airports Benchmarks

Measured against the `2026-12-12` global dataset (`91.52M` rows) with `fs-server` (`FSB1` binary endpoint) and ClickHouse `system.query_log`:

| Workload | Points | Segments | Limit Hit | Payload | CH Exec | CH CPU | CH Peak Mem | Read Rows | Backend Total |
|---|---:|---:|:---:|---:|---:|---:|---:|---:|---:|
| `EPKK 250 km 1h` | 31,567 | 218 | No | 0.75 MB | 36 ms | 71.9 ms | 19.89 MiB | 1.34M | 56.0 ms |
| `EPKK 250 km 6h` | 175,479 | 838 | No | 4.13 MB | 92 ms | 165.2 ms | 49.55 MiB | 1.62M | 158.2 ms |
| `EPKK 250 km 24h` | 542,398 | 2,350 | No | 12.73 MB | 231 ms | 372.2 ms | 83.60 MiB | 2.01M | 390.8 ms |
| `EPKK 500 km 1h` | 141,012 | 696 | No | 3.32 MB | 95 ms | 184.8 ms | 39.67 MiB | 3.33M | 129.3 ms |
| `EPKK 500 km 6h` | 500,000 | 1,559 | **Yes** | 11.65 MB | 230 ms | 416.0 ms | 111.96 MiB | 3.78M | 358.7 ms |
| `EPKK 500 km 24h` | 1,000,000 | 2,705 | **Yes** | 23.25 MB | 420 ms | 747.1 ms | 226.54 MiB | 4.43M | 632.7 ms |
| `EGLL 250 km 1h` | 169,588 | 819 | No | 3.99 MB | 101 ms | 171.3 ms | 51.39 MiB | 2.15M | 138.9 ms |
| `EGLL 250 km 6h` | 500,000 | 1,633 | **Yes** | 11.66 MB | 243 ms | 403.7 ms | 132.83 MiB | 2.85M | 383.8 ms |
| `EGLL 500 km 1h` | 401,540 | 1,803 | No | 9.43 MB | 220 ms | 384.6 ms | 81.51 MiB | 4.21M | 308.8 ms |
| `airports_nearby` (EPKK 100 km, major) | 2 airports | — | No | 2.1 KB | 7 ms | 7.6 ms | 8.67 MiB | 94,721 | 9.5 ms |
| `airports_nearby_runways` (EPKK 100 km) | 2 runways | — | No | — | 2 ms | 2.7 ms | 7.73 MiB | 8,192 | — |

- **Explicit limit disclosure**: When `limit_hit` is `true` (e.g. `EPKK 500 km 6h` at `500,000` pts or `EPKK 500 km 24h` at `1,000,000` pts), both the desktop telemetry panel (`#limit-banner`) and the VR Telemetry panel explicitly warn the user rather than silently truncating trajectories.
- **Chromium GPU footprint**: `EPKK 250 km 1h` (`ribbons`) uses `7.41 MB` GPU memory (`125,396` vertices, `21` nearby major airports); `EPKK 500 km 6h` (`500k` pts) uses `117.89 MB` GPU memory (`1,993,764` vertices, `77` nearby major airports) before adaptive VR quality fallback.
- **Visual captures**: [m3.2-epkk-100km-nearby.png](screenshots/m3.2-epkk-100km-nearby.png), [m3.2-epkk-250km-regional.png](screenshots/m3.2-epkk-250km-regional.png), [m3.2-vr-panels-identity.png](screenshots/m3.2-vr-panels-identity.png).
