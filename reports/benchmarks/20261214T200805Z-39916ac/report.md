# FlightShadow Benchmark Report — `20261214T200805Z-39916ac`

- **Schema Version:** `1.0`
- **UTC Timestamp:** `2026-12-14T20:08:08.933663+00:00`
- **Server Build Commit:** `39916ac` (`server:/health/ready`)
- **Profile / Family:** `scaling` (`scaling`)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `7.51 s` | **Cumulative CH Query Time:** `5471.0 ms`
- **Cache Conditions:** `warm_after_warmup` (OS & ClickHouse caches were NOT cleared)
- **Correlated ClickHouse Queries:** `120` (missing: `0`)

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
| `aircraft_inspection` | 6 * | 0 | 0 | 58.69 | 65.49 | 67.08 | 67.48 |
| `airport_hopping` | 40 | 0 | 0 | 9.23 | 54.82 | 56.6 | 57.01 |
| `geographic_context` | 10 | 0 | 0 | 0.22 | 0.84 | 1.18 | 1.26 |
| `historical_navigation` | 14 | 0 | 0 | 11.63 | 15.91 | 16.76 | 16.97 |
| `m4_flow_analysis` | 8 * | 0 | 8 | 170.69 | 273.97 | 284.08 | 286.61 |
| `m4_flow_scaling` | 6 * | 0 | 6 | 352.7 | 490.07 | 492.62 | 493.26 |
| `radius_expansion` | 12 | 0 | 2 | 14.02 | 125.87 | 128.47 | 129.12 |
| `startup` | 10 | 0 | 0 | 11.37 | 38.95 | 39.24 | 39.31 |
| `time_window_expansion` | 8 * | 0 | 2 | 136.84 | 695.11 | 700.17 | 701.44 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.71 | 8.83 | 16,384 |
| `airport_search` | 2 | 36.0 | 36.0 | 35.03 | 8.12 | 98,304 |
| `airports_nearby` | 2 | 3.5 | 3.95 | 4.2 | 7.83 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.44 | 7.73 | 8,192 |
| `availability_days` | 2 | 30.0 | 32.7 | 29.44 | 46.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.4 | 7.7 | 15 |
| `flow_field_bin` | 12 | 229.0 | 470.4 | 764.52 | 159.28 | 4,046,863 |
| `flow_field_json` | 2 | 131.5 | 140.95 | 215.22 | 53.93 | 327,680 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.37 | 7.73 | 16,384 |
| `segment_manifests` | 6 | 1.0 | 4.0 | 2.01 | 7.73 | 15 |
| `segment_points` | 6 | 49.0 | 50.75 | 156.5 | 22.09 | 3,519,813 |
| `tracks_regional_bin` | 56 | 9.5 | 113.25 | 41.93 | 24.68 | 233,749 |

