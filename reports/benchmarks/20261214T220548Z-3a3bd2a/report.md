# FlightShadow Benchmark Report — `20261214T220548Z-3a3bd2a`

- **Schema Version:** `1.1`
- **UTC Timestamp:** `2026-12-14T22:05:51.224883+00:00`
- **Server Build Commit:** `3a3bd2a` (`server:/health/ready`)
- **Benchmark Client Commit:** `3a3bd2a`
- **Profile / Family:** `full` (`fixed`) | **Workload ID:** `6bd7b907075cc02d`
- **Dataset ID:** `03bac1963013` (`680,617,968` rows, `7` UTC days)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `4.39 s` | **Cumulative CH Query Time:** `2713.0 ms`
- **Cache Conditions:** `warm_after_warmup` (OS & ClickHouse caches were NOT cleared)
- **Correlated ClickHouse Queries:** `120` (missing: `0`)

## Dataset & Environment

- **ClickHouse Version:** `26.11.19.9` | **Completed ADS-B Sources:** `7` | **Active Merges:** `0` | **Ingestion Active:** `False`
- **CPU:** `4 cores (AMD Ryzen 9 7950X3D 16-Core Processor)` | **RAM:** `15.61 GiB`

| Table | Rows | Disk (MiB) | Parts | Partitions |
|---|---:|---:|---:|---:|
| `track_points` | 680,617,968 | 9371.5 | 12 | 1 |
| `flow_cells_hourly` | 103,238,935 | 4063.7 | 6 | 1 |
| `flow_daily_r4` | 2,733,813 | 205.2 | 2 | 1 |
| `flow_monthly_r4_snapshot` | 650,033 | 83.7 | 1 | 1 |
| `aircraft_metadata` | 476,476 | 14.1 | 4 | 1 |
| `daily_coverage_by_source` | 13 | 7.3 | 2 | 1 |
| `airports` | 86,529 | 5.5 | 1 | 1 |
| `runways` | 49,954 | 2.0 | 1 | 1 |
| `import_manifests` | 15 | 0.0 | 1 | 1 |
| `flow_monthly_manifests` | 1 | 0.0 | 1 | 1 |

## HTTP Latency by Scenario

| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `aircraft_inspection` | 6 * | 0 | 0 | 58.37 | 63.12 | 63.27 | 63.3 |
| `airport_hopping` | 40 | 0 | 0 | 9.4 | 53.64 | 54.11 | 54.16 |
| `geographic_context` | 10 | 0 | 0 | 0.21 | 0.34 | 0.36 | 0.36 |
| `historical_navigation` | 14 | 0 | 0 | 11.91 | 14.07 | 14.37 | 14.45 |
| `m4_flow_analysis` | 14 | 0 | 14 | 43.5 | 104.64 | 119.97 | 123.8 |
| `radius_expansion` | 12 | 0 | 2 | 13.39 | 121.4 | 124.59 | 125.39 |
| `startup` | 10 | 0 | 0 | 11.84 | 35.07 | 35.73 | 35.9 |
| `time_window_expansion` | 8 * | 0 | 2 | 128.16 | 572.86 | 583.34 | 585.96 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.91 | 9.16 | 16,384 |
| `airport_search` | 2 | 33.5 | 34.85 | 33.63 | 8.12 | 98,304 |
| `airports_nearby` | 2 | 4.0 | 4.9 | 4.53 | 7.84 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.4 | 7.73 | 8,192 |
| `availability_days` | 2 | 30.0 | 30.0 | 31.89 | 46.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.29 | 7.7 | 15 |
| `flow_field_bin` | 12 | 21.5 | 94.4 | 67.35 | 40.73 | 341,610 |
| `flow_field_json` | 2 | 62.0 | 62.9 | 62.92 | 15.65 | 155,648 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.38 | 7.73 | 16,384 |
| `segment_manifests` | 6 | 1.0 | 1.0 | 1.93 | 7.73 | 15 |
| `segment_points` | 6 | 48.0 | 53.5 | 156.72 | 21.38 | 3,519,813 |
| `tracks_regional_bin` | 56 | 10.0 | 108.25 | 42.24 | 23.57 | 233,458 |

## Flow Performance by Aggregation Level

| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |
|---|---:|---:|---:|---:|---:|
| `flow_cells_hourly` | 8 | 33.16 | 112.19 | 123.8 | 8 |
| `flow_daily_r4` | 4 | 62.89 | 93.63 | 94.33 | 4 |
| `track_points` | 2 | 90.94 | 92.31 | 92.46 | 2 |

## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)

| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `cached` | 6 | 23.3 | 36.0 | 36.13 |
| `uncached` | 8 | 90.15 | 113.49 | 123.8 |

## Baseline Regression Comparison

- **PASS:** No regressions exceeded configured thresholds.

