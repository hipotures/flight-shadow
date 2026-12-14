# FlightShadow Benchmark Report — `20261214T214748Z-0d64e3a`

- **Schema Version:** `1.1`
- **UTC Timestamp:** `2026-12-14T21:47:51.026249+00:00`
- **Server Build Commit:** `0d64e3a` (`server:/health/ready`)
- **Benchmark Client Commit:** `0d64e3a`
- **Profile / Family:** `full` (`fixed`) | **Workload ID:** `6bd7b907075cc02d`
- **Dataset ID:** `03bac1963013` (`680,617,968` rows, `7` UTC days)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `4.30 s` | **Cumulative CH Query Time:** `2701.0 ms`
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
| `trajectory_investigations` | 3 | 0.0 | 3 | 1 |
| `import_manifests` | 15 | 0.0 | 1 | 1 |
| `flow_monthly_manifests` | 1 | 0.0 | 1 | 1 |

## HTTP Latency by Scenario

| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `aircraft_inspection` | 6 * | 0 | 0 | 59.48 | 62.23 | 62.6 | 62.69 |
| `airport_hopping` | 40 | 0 | 0 | 9.26 | 51.58 | 53.28 | 53.59 |
| `geographic_context` | 10 | 0 | 0 | 0.2 | 0.32 | 0.32 | 0.32 |
| `historical_navigation` | 14 | 0 | 0 | 12.17 | 15.95 | 16.13 | 16.18 |
| `m4_flow_analysis` | 14 | 0 | 14 | 43.14 | 96.44 | 100.38 | 101.37 |
| `radius_expansion` | 12 | 0 | 2 | 13.61 | 118.5 | 122.77 | 123.84 |
| `startup` | 10 | 0 | 0 | 10.78 | 34.5 | 34.68 | 34.72 |
| `time_window_expansion` | 8 * | 0 | 2 | 122.41 | 549.33 | 553.31 | 554.31 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.77 | 8.02 | 16,384 |
| `airport_search` | 2 | 33.0 | 33.0 | 33.44 | 8.13 | 98,304 |
| `airports_nearby` | 2 | 3.5 | 3.95 | 4.14 | 7.83 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.42 | 7.73 | 8,192 |
| `availability_days` | 2 | 30.5 | 30.95 | 34.35 | 46.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.39 | 7.7 | 15 |
| `flow_field_bin` | 12 | 21.5 | 84.95 | 67.31 | 33.65 | 341,610 |
| `flow_field_json` | 2 | 62.0 | 62.0 | 62.25 | 15.65 | 155,648 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.5 | 7.71 | 16,384 |
| `segment_manifests` | 6 | 1.0 | 1.75 | 1.86 | 7.73 | 15 |
| `segment_points` | 6 | 48.5 | 50.75 | 157.26 | 21.92 | 3,519,813 |
| `tracks_regional_bin` | 56 | 9.5 | 110.75 | 42.77 | 23.9 | 233,458 |

## Flow Performance by Aggregation Level

| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |
|---|---:|---:|---:|---:|---:|
| `flow_cells_hourly` | 8 | 32.76 | 97.5 | 101.37 | 8 |
| `flow_daily_r4` | 4 | 60.8 | 92.79 | 93.78 | 4 |
| `track_points` | 2 | 89.44 | 89.51 | 89.52 | 2 |

## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)

| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `cached` | 6 | 22.28 | 34.3 | 34.39 |
| `uncached` | 8 | 89.44 | 98.71 | 101.37 |

## Baseline Regression Comparison

- **PASS:** No regressions exceeded configured thresholds.

