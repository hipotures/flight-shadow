# Development roadmap

All milestones are planned. Complete them in order where practical; do not treat this list as a release commitment.

## M0 — One-day global data experiment (Completed)

- [x] Select one complete available UTC day of ADSB.lol historical data (`v2026.12.12-planes-readsb-prod-0`).
- [x] Inspect archive layout, compression, trace format, timestamp semantics, units and licensing.
- [x] Set up a local ClickHouse instance (`26.11.19.9`) with a recorded version and disk-backed storage configuration.
- [x] Implement a streaming or bounded-memory importer (`fs-ingest`) with small deterministic test fixtures.
- [x] Import the selected global dataset; report accepted (`91,522,055`), rejected (`0`) and duplicate (`338,130`) observations.
- [x] Rerun the same input and verify idempotency.
- [x] Record compressed storage (`1,207.6 MB`, `13.19 B/row`), elapsed time (`242.4 s`), throughput (`377.6k rows/s`) and peak temporary disk usage (`0 B`).
- [x] Import airport reference data (`86,529` airports, `49,954` runways) and test lookup by code and name.

Acceptance: a reproducible, validated import with known data coverage and measured storage usage. No multi-year download yet. See [benchmarks.md](benchmarks.md).

## M1 — Spatial and temporal query layer (Completed)

- [x] Evaluate candidate sort keys and codecs on the same dataset (6 layouts benchmarked; selected H3 res4 + hourly time + `ZSTD(3)` + `bloom_filter` on `aircraft_id`).
- [x] Implement available-date lookup and diacritic-insensitive airport search (`fs-server`).
- [x] Query regional observations by time, radius and optional altitude.
- [x] Group observations into defensible trajectory segments (`fs-core::segmentation`).
- [x] Retrieve one segment beyond the current viewport (`GET /api/v1/segments/{segment_id}`).
- [x] Document query limits, ordering, gap semantics and benchmark results in [benchmarks.md](benchmarks.md).

Acceptance: representative queries return correctly grouped and time-ordered observations with measured latency and read volume (validated on EPKK and EGLL).

## M2 — Desktop visualization prototype (Completed)

- [x] Establish the Rust service (`fs-server` static serving + compact `FSB1` binary endpoint) and browser client (`web/`) using the references in [technology.md](technology.md).
- [x] Integrate The Mechanics `v0.1.12` distribution for browser UI and adapt its visual grammar for spatial controls.
- [x] Convert geographic coordinates to a local 3D ENU frame (`web/static/geo.js`).
- [x] Render airport anchors, available runway geometry, range rings, and abstract aircraft paths (`web/static/scene.js`, `web/static/shaders.js`).
- [x] Select a date and move, widen or narrow a time interval.
- [x] Support replay, pause, independent playback speed and fading exposure (`1 min .. 24 h`, default `60 min`).
- [x] Select a trajectory and change spatial scale / zoom out to full recorded route.
- [x] Compare a regional airport (EPKK) and a busy international hub (EGLL) at 1h and 24h windows; see [m2-validation.md](m2-validation.md).

Acceptance: a recognizable airport fountain effect, with readable geometry at different exposure durations. No realistic aircraft models required.

## M3 — VR interaction

- [ ] Confirm the target headset and browser compatibility with the selected A-Frame / Three.js / WebXR stack; inspect VRiemann first.
- [ ] Implement airport teleportation, free observation and scale controls.
- [ ] Map interval movement and resizing to controllers.
- [ ] Verify selection, replay and comfortable performance on the chosen headset.

## M4 — Multiresolution flow and larger archives

- [ ] Compare simplified trajectories, directional flow cells and density volumes.
- [ ] Implement adaptive detail levels and transitions.
- [ ] Benchmark one week, then one month, before committing to a year or more.
- [ ] Evaluate storage and ingestion capacity against available SSD space.
- [ ] Consider additional data sources or live traffic only after historical workflow is stable.

## First benchmark protocol

Use the same imported UTC day and document source release, checksums if available, ClickHouse version, CPU, RAM, SSD, configuration, compression codecs, sort keys and whether query caches are warm.

Record:

- Downloaded bytes, parsed observations, accepted/rejected/duplicate counts and timestamp coverage.
- Import wall time, rows per second, peak memory and peak temporary disk usage.
- Compressed and uncompressed bytes, bytes per row and active part count after normal merges settle.
- Query wall time, rows/bytes read, returned rows and peak memory.
- Several repeated runs per query; report median and range, distinguishing cold and warm runs.

Suggested workload:

| Case | Location / scope | Window |
| --- | --- | --- |
| Regional short | EPKK, 25 km radius | 15 min |
| Regional replay | EPKK, 50 km radius | 1 hour |
| Regional overview | EPKK, 100 km radius | 24 hours |
| Busy hub | EGLL or another well-covered major airport, 50 km radius | 1 hour and 24 hours |
| Segment lookup | One known aircraft segment | All available points |

Use the same chosen time ranges for schema comparisons. Include a correctness check for each query, not only timing.

A basic storage inspection query once the proposed table exists:

```sql
SELECT
    sum(rows) AS total_rows,
    sum(bytes_on_disk) AS bytes_on_disk,
    sum(data_compressed_bytes) AS compressed_bytes,
    sum(data_uncompressed_bytes) AS uncompressed_bytes,
    round(sum(bytes_on_disk) / nullIf(sum(rows), 0), 2) AS bytes_per_row
FROM system.parts
WHERE database = 'flightshadow'
  AND table = 'track_points'
  AND active;
```

The proposed database and table names are illustrative until the first schema is implemented. Estimate annual storage from measured daily values, accounting for seasonal variation, indexes, projections and merge headroom. Do not assume that a 2 TB SSD can hold a full year or multiple years before these measurements.

## Open decisions

The language, backend framework direction, browser rendering/VR stack and UI design system are selected; see [technology.md](technology.md). Importer format contract, physical schema, flight segmentation heuristics, geographic indexing, API serialization, exact dependency versions, headset/browser compatibility, deployment, time-zone presentation and trajectory-specific visual choices remain open. The implementation agent should design and tune the ClickHouse schema after inspecting the data and measuring the workload. Document decisions as evidence becomes available.
