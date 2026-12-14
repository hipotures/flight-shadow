# FlightShadow Benchmark Report — `20261214T214812Z-0d64e3a`

- **Schema Version:** `1.1`
- **UTC Timestamp:** `2026-12-14T21:48:13.173249+00:00`
- **Server Build Commit:** `0d64e3a` (`server:/health/ready`)
- **Benchmark Client Commit:** `0d64e3a`
- **Profile / Family:** `concurrent-rebuild` (`concurrent-rebuild`) | **Workload ID:** `e07a6e52bdec459a`
- **Dataset ID:** `03bac1963013` (`680,617,968` rows, `7` UTC days)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `4` / `1` / `0`
- **Elapsed Wall Time:** `3.38 s` | **Cumulative CH Query Time:** `3711.0 ms`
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
| `aircraft_inspection` | 3 * | 0 | 0 | 310.42 | 327.07 | 328.55 | 328.92 |
| `airport_hopping` | 20 | 0 | 0 | 24.06 | 90.66 | 120.78 | 128.31 |
| `geographic_context` | 5 * | 0 | 0 | 1.59 | 3.55 | 3.81 | 3.87 |
| `m4_flow_analysis` | 7 * | 0 | 7 | 160.3 | 244.15 | 247.22 | 247.99 |
| `radius_expansion` | 6 * | 0 | 1 | 36.25 | 278.02 | 316.92 | 326.64 |
| `startup` | 5 * | 0 | 0 | 25.96 | 82.46 | 87.36 | 88.58 |
| `time_window_expansion` | 4 * | 0 | 1 | 273.42 | 920.52 | 987.26 | 1003.94 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 11 | 9.0 | 15.0 | 5.68 | 7.81 | 16,384 |
| `airport_search` | 1 | 55.0 | 55.0 | 41.49 | 8.12 | 98,304 |
| `airports_nearby` | 1 | 12.0 | 12.0 | 6.1 | 7.83 | 16,384 |
| `airports_nearby_runways` | 1 | 6.0 | 6.0 | 3.66 | 7.73 | 8,192 |
| `availability_days` | 1 | 73.0 | 73.0 | 41.58 | 46.7 | 28 |
| `availability_manifests` | 1 | 7.0 | 7.0 | 2.06 | 7.7 | 15 |
| `flow_field_bin` | 6 | 86.5 | 222.5 | 70.06 | 27.3 | 341,610 |
| `flow_field_json` | 1 | 112.0 | 112.0 | 72.71 | 15.65 | 155,648 |
| `segment_aircraft_meta` | 3 | 8.0 | 12.5 | 3.91 | 7.7 | 16,384 |
| `segment_manifests` | 3 | 7.0 | 7.9 | 2.56 | 7.73 | 15 |
| `segment_points` | 3 | 284.0 | 297.5 | 157.39 | 28.01 | 3,519,813 |
| `tracks_regional_bin` | 21 | 30.0 | 281.0 | 55.1 | 17.57 | 275,388 |

## Flow Performance by Aggregation Level

| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |
|---|---:|---:|---:|---:|---:|
| `flow_cells_hourly` | 4 | 114.19 | 235.17 | 247.99 | 4 |
| `flow_daily_r4` | 2 | 186.83 | 230.34 | 235.18 | 2 |
| `track_points` | 1 | 160.3 | 160.3 | 160.3 | 1 |

## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)

| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `cached` | 3 | 65.87 | 131.22 | 138.48 |
| `uncached` | 4 | 198.84 | 246.07 | 247.99 |

## Concurrent Background Contention

- **Mode:** `concurrent-rebuild` | **Completed Cycles:** `1` | **Elapsed:** `3.88 s` | **Errors:** `0`

