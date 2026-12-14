# FlightShadow Benchmark Report — `20261214T195759Z-42b45cf`

- **Schema Version:** `1.0`
- **UTC Timestamp:** `2026-12-14T19:58:02.879882+00:00`
- **Git Commit:** `42b45cf`
- **Profile / Family:** `scaling` (`scaling`)
- **Base URL:** `http://127.0.0.1:18080`
- **Concurrency / Repetitions / Warm-up:** `1` / `2` / `1`
- **Elapsed Wall Time:** `7.37 s` | **Cumulative CH Query Time:** `5405.0 ms`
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
| `trajectory_investigations` | 2 | 0.0 | 2 | 1 |
| `import_manifests` | 15 | 0.0 | 1 | 1 |

## HTTP Latency by Scenario

| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `aircraft_inspection` | 6 * | 0 | 0 | 66.35 | 79.25 | 80.31 | 80.58 |
| `airport_hopping` | 40 | 0 | 0 | 9.41 | 54.32 | 55.75 | 55.95 |
| `geographic_context` | 10 | 0 | 0 | 0.18 | 0.32 | 0.32 | 0.32 |
| `historical_navigation` | 14 | 0 | 0 | 12.66 | 17.76 | 22.62 | 23.84 |
| `m4_flow_analysis` | 8 * | 0 | 8 | 157.49 | 255.74 | 255.98 | 256.04 |
| `m4_flow_scaling` | 6 * | 0 | 6 | 352.93 | 482.3 | 483.86 | 484.25 |
| `radius_expansion` | 12 | 0 | 2 | 14.44 | 130.08 | 139.02 | 141.26 |
| `startup` | 10 | 0 | 0 | 10.71 | 34.28 | 34.57 | 34.64 |
| `time_window_expansion` | 8 * | 0 | 2 | 142.81 | 680.88 | 709.9 | 717.15 |

_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._

## ClickHouse Performance by Category

| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |
|---|---:|---:|---:|---:|---:|---:|
| `airport_detail` | 22 | 4.0 | 5.0 | 4.63 | 9.47 | 16,384 |
| `airport_search` | 2 | 33.0 | 33.0 | 33.64 | 8.12 | 98,304 |
| `airports_nearby` | 2 | 3.0 | 3.0 | 3.9 | 7.83 | 16,384 |
| `airports_nearby_runways` | 2 | 2.0 | 2.0 | 2.31 | 7.73 | 8,192 |
| `availability_days` | 2 | 20.5 | 20.95 | 22.55 | 47.7 | 28 |
| `availability_manifests` | 2 | 2.0 | 2.0 | 2.33 | 7.73 | 15 |
| `flow_field_bin` | 12 | 234.5 | 465.15 | 765.76 | 154.52 | 4,046,863 |
| `flow_field_json` | 2 | 111.0 | 117.3 | 201.86 | 53.97 | 327,680 |
| `segment_aircraft_meta` | 6 | 3.0 | 4.5 | 3.68 | 7.78 | 20,480 |
| `segment_manifests` | 6 | 1.0 | 2.0 | 1.97 | 7.73 | 15 |
| `segment_points` | 6 | 53.5 | 68.0 | 152.46 | 23.13 | 3,519,813 |
| `tracks_regional_bin` | 56 | 10.0 | 110.0 | 42.32 | 23.98 | 233,749 |

