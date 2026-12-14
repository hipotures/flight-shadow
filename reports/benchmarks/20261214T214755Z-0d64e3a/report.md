# FlightShadow Benchmark Report — `20261214T214755Z-0d64e3a`

- **Schema Version:** `1.1`
- **UTC Timestamp:** `2026-12-14T21:47:58.272083+00:00`
- **Server Build Commit:** `0d64e3a` (`server:/health/ready`)
- **Benchmark Client Commit:** `0d64e3a`
- **Profile / Family:** `scaling-7d` (`scaling-7d`) | **Workload ID:** `2f102ed2e3f69058`
- **Dataset ID:** `03bac1963013` (`680,617,968` rows, `7` UTC days)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `5.23 s` | **Cumulative CH Query Time:** `3405.0 ms`
- **Cache Conditions:** `warm_after_warmup` (OS & ClickHouse caches were NOT cleared)
- **Correlated ClickHouse Queries:** `130` (missing: `0`)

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
| `aircraft_inspection` | 6 * | 0 | 0 | 57.7 | 63.83 | 64.28 | 64.39 |
| `airport_hopping` | 40 | 0 | 0 | 9.4 | 57.41 | 58.22 | 58.72 |
| `geographic_context` | 10 | 0 | 0 | 0.23 | 0.32 | 0.32 | 0.32 |
| `historical_navigation` | 14 | 0 | 0 | 13.46 | 18.1 | 18.94 | 19.15 |
| `m4_flow_analysis` | 14 | 0 | 14 | 42.91 | 95.95 | 96.99 | 97.25 |
| `m4_flow_scaling` | 10 | 0 | 10 | 64.27 | 178.21 | 181.96 | 182.9 |
| `radius_expansion` | 12 | 0 | 2 | 13.9 | 141.67 | 150.09 | 152.19 |
| `startup` | 10 | 0 | 0 | 10.6 | 34.07 | 34.72 | 34.88 |
| `time_window_expansion` | 8 * | 0 | 2 | 128.84 | 537.19 | 547.67 | 550.29 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.87 | 8.02 | 16,384 |
| `airport_search` | 2 | 33.0 | 33.9 | 33.42 | 8.12 | 98,304 |
| `airports_nearby` | 2 | 4.0 | 4.0 | 4.14 | 7.83 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.41 | 7.73 | 8,192 |
| `availability_days` | 2 | 25.0 | 25.0 | 26.8 | 46.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.45 | 7.7 | 15 |
| `flow_field_bin` | 22 | 34.5 | 158.25 | 116.86 | 75.8 | 477,127 |
| `flow_field_json` | 2 | 65.0 | 65.0 | 64.44 | 14.59 | 155,648 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.4 | 7.7 | 16,384 |
| `segment_manifests` | 6 | 1.0 | 1.75 | 1.93 | 7.73 | 15 |
| `segment_points` | 6 | 47.0 | 52.5 | 156.98 | 22.95 | 3,519,813 |
| `tracks_regional_bin` | 56 | 11.0 | 115.25 | 43.56 | 23.63 | 233,458 |

## Flow Performance by Aggregation Level

| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |
|---|---:|---:|---:|---:|---:|
| `flow_cells_hourly` | 14 | 42.91 | 176.13 | 182.9 | 14 |
| `flow_daily_r4` | 8 | 66.09 | 114.24 | 115.77 | 8 |
| `track_points` | 2 | 92.19 | 94.94 | 95.25 | 2 |

## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)

| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `cached` | 10 | 22.36 | 42.51 | 43.53 |
| `uncached` | 14 | 93.66 | 176.13 | 182.9 |

