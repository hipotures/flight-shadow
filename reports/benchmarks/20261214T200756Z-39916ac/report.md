# FlightShadow Benchmark Report — `20261214T200756Z-39916ac`

- **Schema Version:** `1.0`
- **UTC Timestamp:** `2026-12-14T20:07:59.653008+00:00`
- **Server Build Commit:** `39916ac` (`server:/health/ready`)
- **Profile / Family:** `full` (`fixed`)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `5.33 s` | **Cumulative CH Query Time:** `3409.0 ms`
- **Cache Conditions:** `warm_after_warmup` (OS & ClickHouse caches were NOT cleared)
- **Correlated ClickHouse Queries:** `114` (missing: `0`)

## Dataset & Environment

- **ClickHouse Version:** `26.11.19.9` | **Completed ADS-B Sources:** `7` | **Active Merges:** `0` | **Ingestion Active:** `False`
- **CPU:** `4 cores (AMD Ryzen 9 7950X3D 16-Core Processor)` | **RAM:** `15.61 GiB`

| Table | Rows | Disk (MiB) | Parts | Partitions |
|---|---:|---:|---:|---:|
| `track_points` | 680,617,968 | 9371.5 | 12 | 1 |
| `flow_cells_hourly` | 103,238,935 | 4063.7 | 6 | 1 |
| `aircraft_metadata` | 476,476 | 14.1 | 4 | 1 |
| `daily_coverage_by_source` | 13 | 7.3 | 2 | 1 |
| `airports` | 86,529 | 5.5 | 1 | 1 |
| `runways` | 49,954 | 2.0 | 1 | 1 |
| `trajectory_investigations` | 4 | 0.0 | 4 | 1 |
| `import_manifests` | 15 | 0.0 | 1 | 1 |

## HTTP Latency by Scenario

| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `aircraft_inspection` | 6 * | 0 | 0 | 58.44 | 74.52 | 77.18 | 77.85 |
| `airport_hopping` | 40 | 0 | 0 | 9.61 | 58.2 | 59.66 | 60.14 |
| `geographic_context` | 10 | 0 | 0 | 0.23 | 2.74 | 4.29 | 4.68 |
| `historical_navigation` | 14 | 0 | 0 | 12.94 | 15.01 | 15.22 | 15.27 |
| `m4_flow_analysis` | 8 * | 0 | 8 | 163.1 | 252.25 | 253.95 | 254.37 |
| `radius_expansion` | 12 | 0 | 2 | 14.4 | 134.59 | 135.69 | 135.96 |
| `startup` | 10 | 0 | 0 | 10.51 | 33.97 | 34.31 | 34.39 |
| `time_window_expansion` | 8 * | 0 | 2 | 153.19 | 671.8 | 683.1 | 685.93 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.69 | 9.54 | 16,384 |
| `airport_search` | 2 | 32.5 | 32.95 | 33.2 | 8.9 | 98,304 |
| `airports_nearby` | 2 | 3.5 | 3.95 | 3.92 | 7.83 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.32 | 7.73 | 8,192 |
| `availability_days` | 2 | 27.5 | 27.95 | 29.89 | 47.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.28 | 7.7 | 15 |
| `flow_field_bin` | 6 | 164.0 | 237.75 | 489.73 | 53.31 | 3,159,396 |
| `flow_field_json` | 2 | 119.5 | 119.95 | 212.14 | 53.93 | 327,680 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.27 | 7.7 | 16,384 |
| `segment_manifests` | 6 | 1.0 | 2.5 | 1.91 | 7.7 | 15 |
| `segment_points` | 6 | 49.0 | 63.0 | 157.44 | 23.76 | 3,519,813 |
| `tracks_regional_bin` | 56 | 11.0 | 118.5 | 43.85 | 25.07 | 233,749 |

