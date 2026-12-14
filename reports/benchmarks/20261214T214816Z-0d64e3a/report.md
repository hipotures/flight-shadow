# FlightShadow Benchmark Report — `20261214T214816Z-0d64e3a`

- **Schema Version:** `1.1`
- **UTC Timestamp:** `2026-12-14T21:48:17.394311+00:00`
- **Server Build Commit:** `0d64e3a` (`server:/health/ready`)
- **Benchmark Client Commit:** `0d64e3a`
- **Profile / Family:** `concurrent-import` (`concurrent-import`) | **Workload ID:** `f381ed0417d24302`
- **Dataset ID:** `03bac1963013` (`680,617,968` rows, `7` UTC days)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `4` / `1` / `0`
- **Elapsed Wall Time:** `1.37 s` | **Cumulative CH Query Time:** `3564.0 ms`
- **Cache Conditions:** `uncontrolled_live_cache` (OS & ClickHouse caches were NOT cleared)
- **Correlated ClickHouse Queries:** `53` (missing: `0`)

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
| `aircraft_inspection` | 3 * | 0 | 0 | 330.7 | 357.31 | 359.68 | 360.27 |
| `airport_hopping` | 20 | 0 | 0 | 27.07 | 98.39 | 111.88 | 115.25 |
| `geographic_context` | 5 * | 0 | 0 | 0.45 | 0.55 | 0.56 | 0.56 |
| `m4_flow_analysis` | 7 * | 0 | 7 | 125.57 | 273.63 | 284.96 | 287.79 |
| `radius_expansion` | 6 * | 0 | 1 | 38.11 | 302.38 | 348.2 | 359.65 |
| `startup` | 5 * | 0 | 0 | 28.81 | 51.98 | 53.19 | 53.49 |
| `time_window_expansion` | 4 * | 0 | 1 | 265.94 | 806.08 | 863.55 | 877.92 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 11 | 12.0 | 22.0 | 5.55 | 10.53 | 16,384 |
| `airport_search` | 1 | 52.0 | 52.0 | 42.12 | 9.02 | 98,304 |
| `airports_nearby` | 1 | 13.0 | 13.0 | 5.73 | 7.83 | 16,384 |
| `airports_nearby_runways` | 1 | 6.0 | 6.0 | 3.67 | 7.73 | 8,192 |
| `availability_days` | 1 | 36.0 | 36.0 | 24.73 | 46.69 | 28 |
| `availability_manifests` | 1 | 5.0 | 5.0 | 2.43 | 7.7 | 15 |
| `flow_field_bin` | 6 | 69.5 | 244.75 | 74.48 | 28.47 | 341,610 |
| `flow_field_json` | 1 | 127.0 | 127.0 | 75.2 | 15.64 | 155,648 |
| `segment_aircraft_meta` | 3 | 4.0 | 7.6 | 4.11 | 7.7 | 16,384 |
| `segment_manifests` | 3 | 6.0 | 6.0 | 2.59 | 7.7 | 15 |
| `segment_points` | 3 | 314.0 | 333.8 | 152.1 | 28.03 | 3,519,813 |
| `tracks_regional_bin` | 21 | 38.0 | 258.0 | 53.7 | 13.92 | 275,388 |

## Flow Performance by Aggregation Level

| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |
|---|---:|---:|---:|---:|---:|
| `flow_cells_hourly` | 4 | 82.86 | 263.46 | 287.79 | 4 |
| `flow_daily_r4` | 2 | 175.64 | 234.09 | 240.58 | 2 |
| `track_points` | 1 | 159.45 | 159.45 | 159.45 | 1 |

## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)

| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `cached` | 3 | 40.15 | 103.65 | 110.7 |
| `uncached` | 4 | 200.01 | 280.71 | 287.79 |

## Concurrent Background Contention

- **Mode:** `concurrent-import` | **Completed Cycles:** `8` | **Elapsed:** `1.87 s` | **Errors:** `0`

