# FlightShadow Benchmark Report — `20261214T195740Z-42b45cf`

- **Schema Version:** `1.0`
- **UTC Timestamp:** `2026-12-14T19:57:44.084160+00:00`
- **Git Commit:** `42b45cf`
- **Profile / Family:** `full` (`fixed`)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `5.29 s` | **Cumulative CH Query Time:** `3374.0 ms`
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
| `trajectory_investigations` | 2 | 0.0 | 2 | 1 |
| `import_manifests` | 15 | 0.0 | 1 | 1 |

## HTTP Latency by Scenario

| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `aircraft_inspection` | 6 * | 0 | 0 | 59.25 | 64.25 | 64.39 | 64.43 |
| `airport_hopping` | 40 | 0 | 0 | 9.59 | 55.38 | 56.19 | 56.4 |
| `geographic_context` | 10 | 0 | 0 | 0.25 | 0.34 | 0.35 | 0.35 |
| `historical_navigation` | 14 | 0 | 0 | 12.04 | 14.43 | 14.55 | 14.58 |
| `m4_flow_analysis` | 8 * | 0 | 8 | 162.59 | 266.06 | 271.41 | 272.75 |
| `radius_expansion` | 12 | 0 | 2 | 14.3 | 138.58 | 143.53 | 144.77 |
| `startup` | 10 | 0 | 0 | 11.48 | 33.03 | 33.13 | 33.16 |
| `time_window_expansion` | 8 * | 0 | 2 | 141.05 | 701.61 | 721.23 | 726.13 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.76 | 8.2 | 16,384 |
| `airport_search` | 2 | 32.0 | 32.0 | 32.3 | 9.38 | 98,304 |
| `airports_nearby` | 2 | 3.5 | 3.95 | 3.88 | 8.05 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.58 | 7.73 | 8,192 |
| `availability_days` | 2 | 19.5 | 19.95 | 21.41 | 46.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.38 | 7.7 | 15 |
| `flow_field_bin` | 6 | 158.0 | 253.25 | 488.1 | 52.35 | 3,159,396 |
| `flow_field_json` | 2 | 121.5 | 121.95 | 213.5 | 54.79 | 327,680 |
| `segment_aircraft_meta` | 6 | 3.0 | 3.0 | 3.92 | 7.78 | 21,845 |
| `segment_manifests` | 6 | 1.0 | 2.0 | 2.05 | 7.73 | 15 |
| `segment_points` | 6 | 48.5 | 52.0 | 151.47 | 20.46 | 3,519,813 |
| `tracks_regional_bin` | 56 | 10.0 | 112.75 | 43.61 | 23.76 | 233,896 |

