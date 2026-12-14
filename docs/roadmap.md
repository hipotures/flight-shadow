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

## M3 — VR interaction (Implemented; pending physical Quest 3 sign-off)

See [vr-quest3.md](vr-quest3.md) for controller mappings, 72 Hz adaptive quality controls, HTTPS setup, automated WebXR simulation results, and the physical Quest 3 acceptance checklist.

- [x] Establish WebXR-compatible A-Frame `1.7.0` / Three.js `r173` scene and canvas-backed spatial panels following VRiemann (`web/static/vr-panels.js`, `web/static/vr-controls.js`).
- [x] Implement headset-only airport search keyboard, teleportation, UTC date selection, free comfort navigation (strafe, `±30°` snap-turn, elevator), 1-hand diorama grab, and 2-hand world scaling.
- [x] Map interval movement, independent exposure resizing, and two-hand time/exposure sculpting to Meta Quest 3 Touch Plus controllers.
- [x] Add 72 Hz (`13.9 ms`) performance instrumentation, adaptive/manual VR quality presets, and documented local HTTPS reverse proxy setup (`scripts/run-https-proxy.sh`).
- [x] Complete initial physical Meta Quest 3 headset test (HTTPS, WebXR, controllers, playback, selection, panels verified; feedback captured in M3.1).

## M3.1 — Physical Headset Feedback, UX Refinement & Visual Improvements (Implemented; pending second Quest 3 test)

See [m3.1-headset-feedback.md](m3.1-headset-feedback.md) for physical-headset observations, P0 root-cause analysis, comparative style benchmarks, and the next on-device Quest 3 checklist.

- [x] **P0 Ray alignment**: Single world-space interaction ray per controller aligned to WebXR `targetRaySpace` (VRiemann `rayOf` pattern) with 3D hit reticle and zero panel penetration.
- [x] **P0 Curved-Earth altitude**: Separate WGS84 surface curvature (`aSurfaceY`) from relative altitude (`position.y`) so vertical lift never amplifies Earth curvature underground; project ground context onto the curved ellipsoid; add Rust + browser regression tests.
- [x] **P1 Spatial panel manipulation & layout**: Independent remote ray-based panel grabbing via header bar, persistent/resettable layout, pitch-aware `A` recentering, and zero-overlap VR Control Deck layout.
- [x] **P1 Comfort navigation**: Smooth velocity damping, deadzone, configurable speed (`0.5× / 1× / 1.8×`), `Snap 30° / Snap 45° / Smooth Turn`, and toggleable `Floor Lock`.
- [x] **P1 Visuals & context**: Four GPU-batched trajectory styles (`Fine Lines`, `Luminous Ribbons`, `Flowing Streams`, `Spatial Tubes`) with configurable width, directional luminous comet aircraft markers, toggleable curved WGS84 geographic context + labeled OurAirports runways, world-space selected-flight callout sprite + haptics, and explicit `Loaded Window` vs. `Exposure` coverage warning + 1-click expansion.
- [x] Complete second physical Meta Quest 3 test (M3.2 baseline `1f24d01`: verified single laser ray, regional airports, 500 km radius, Glow, Floor Lock, Ribbons/Streams; findings captured in M3.3).

## M3.3 — VR Ergonomics, Interaction, Rendering and Data Integrity (Implemented; pending physical Quest 3 acceptance)

See [m3.3-headset-feedback.md](m3.3-headset-feedback.md) for physical-headset observations, confirmed root causes (including `N203DS` missing-altitude investigation), benchmarks, automated verification, and the next on-device Quest 3 checklist.

- [x] **P0 Panel orientation, anchoring & occlusion**: Roll-free observer-facing grab orientation (`computeObserverFacingLocalQuat`), `Follow Observer` (default under `#rig`) vs `World Locked` anchoring, `Lock Panels`, hardware Z-buffer depth occlusion (`depthTest`/`depthWrite`), simultaneous two-controller raycasting, and reliable Recenter / Hold-`A` Reset.
- [x] **P1 Adaptive quality, labels, selection & data integrity**: Separate requested vs effective trajectory style with hysteresis/cooldown & indicator, full preference preservation across airport changes, observer-position billboarding with decoupled bounded airport label scaling, global + per-category label toggles, airport hover/selection/direct-teleport feedback, empty-space/re-click trajectory deselection, and missing-altitude 3D gap handling (`N203DS` / `a19d84`).
- [x] **P2 Ergonomics & visuals**: Dedicated `VR SETTINGS & COMFORT` panel, `R-Grip + R-Stick` continuous pivot scaling, `L/R-Stick` press shortcuts, press-and-hold numeric steppers with min/max indicators, shared-ring parallel-transport `Spatial Tubes`, stabilized ground-ops aircraft headings, high-contrast VR Radar Shadow mark (`/assets/flightshadow-vr.svg`), and application-wide Metric/Aviation/Imperial units.
- [x] Complete third physical Meta Quest 3 test (M3.3 baseline `31bd47d`/`3f6be3a`: verified panel orientation, Follow Observer, depth occlusion, Smooth Turn, focal scaling, deselection, Auto quality stability; findings captured in M3.4).

## M3.4 — VR Stability, Rendering Refinement & Diagnostic Tools (Implemented; physical Quest 3 acceptance consolidated)

See [m3.4-headset-feedback.md](m3.4-headset-feedback.md) for physical-headset observations, confirmed root causes, Web Worker pipeline benchmarks, and the agent investigation workflow. Pending on-device checks are consolidated in [quest3-acceptance-checklist.md](quest3-acceptance-checklist.md).

- [x] **P0 XR stability & diagnostics**: Removed `preserveDrawingBuffer: true`, enabled `foveationLevel: 1`, eliminated duplicate `camEl` `local-floor` offset, throttled VR panel texture redraws to targeted 500 ms updates, added `p50/p95/p99/max/long-frame/XR Hz` frame-pacing telemetry, and added a 1-click **XR Diagnostic Scene** toggle.
- [x] **P0 Non-blocking airport teleportation**: Offloaded FSB1 decode, curved-Earth ENU transform, and GPU buffer construction into `web/static/track-worker.js` using zero-copy Transferable `ArrayBuffer`s (`0.4 ms` main-thread commit on 1M-point 24h KJFK dataset).
- [x] **P1 Interaction & rendering correctness**: Predictable VR airport framing on teleport, `depthTest: true` on selected-aircraft labels, exact `hitPoint` controller ray termination, latched/debounced global label toggle, high-DPI mipmapped label hierarchy with adjustable VR Label Size, full-route rendering style consistency, and Left-Grip + Left-Stick conflict fix.
- [x] **P1 Persistent trajectory investigation tool**: Durable ClickHouse `trajectory_investigations` table + `POST/GET/PATCH /api/v1/investigations` API + desktop & VR **Flag for Investigation** button with backend-confirmed persistence.
- [x] **P2 Visual refinement**: 8-sided (6-sided Balanced/Perf) volumetric cylindrical Spatial Tubes with directional + specular + Fresnel shading, and slender Radar Shadow segmented airport hover/selection reticles.

## M3.5 — Geographic Context & Adaptive Map LOD (Implemented; physical Quest 3 acceptance consolidated)

See [m3.5-geographic-context.md](m3.5-geographic-context.md) for architecture, open dataset attribution (Natural Earth Public Domain, OpenStreetMap ODbL 1.0, OurAirports Public Domain), EPKK/KJFK/EGLL benchmarks up to 500 km, and screenshots.

- [x] **Local open vector store & `FSG1` binary tiles**: Indexed 12,217 Natural Earth 1:50m + OpenStreetMap features into `Regional (2.0°)`, `Local (0.5°)`, and `Airport (0.1°)` tiles in `crates/fs-core/src/geo_layers.rs`, served locally via `GET /api/v1/geo/status` and `GET /api/v1/geo/tile/{lod}/{tx}/{ty}`.
- [x] **Off-main-thread decoding & Adaptive LOD**: `web/static/geo-worker.js` decodes `FSG1` and projects vertices onto the curved WGS84 ellipsoid with per-category anti-z-fighting offsets (`0.06–0.15 ms` worker prep); `web/static/geo-layer.js` manages distance-driven `Auto LOD`, a bounded 64-tile LRU GPU cache (`< 0.40 MB`), `AbortController` request cancellation, and frustum culling.
- [x] **Desktop & VR controls**: Persisted 5-mode selector (`Off`, `Grid`, `Geographic`, `Detailed`, `Auto LOD`) and independent `Map Brightness` (`0.2× – 2.0×`) integrated into both Desktop HUD and VR Control Deck / VR Settings panel.

## M3.5.1 — Global Geographic and Detailed Airport Coverage (Implemented; physical Quest 3 acceptance consolidated)

See [m3.5.1-global-coverage.md](m3.5.1-global-coverage.md) for source evaluation, on-disk `FSG1` architecture, 6-continent verification (`EGLL`, `EPKK`, `KJFK`, `SBGR`, `RJTT`, `FAOR`, `YSSY`), and M3.5 vs M3.5.1 benchmarks.

- [x] **Minimal global geographic layers**: Natural Earth 1:50m (Regional `2.0°`) + Natural Earth 1:10m (Local `0.5°`) covering international boundaries, coastlines, major rivers, major lakes, and simplified urban outlines (zero road clutter, residential streets, ordinary buildings, satellite imagery, or DEM).
- [x] **Worldwide OSM aviation infrastructure**: `804,195` indexed global features across `148,056` on-disk `FSG1` tiles (`139.8 MB`) via QLever OSM Planet (`aerodrome`, `runway`, `taxiway`, `taxilane`, `apron`, `terminal`, `hangar`, `parking_position`, `helipad`) reconciled cleanly beneath OurAirports primary runway slabs.
- [x] **On-demand disk tile delivery**: Offline Rust builder (`fs_geo_tiles`, `5.13 s` full-planet build) + `DiskGeoTileStore` (`0.05 ms` startup, `13.6 MB` startup RSS, bounded 256-tile LRU cache, `0.23 ms` cold / `0.08 ms` warm tile read).
- [ ] Complete consolidated physical Meta Quest 3 acceptance checklist ([quest3-acceptance-checklist.md](quest3-acceptance-checklist.md)) after remaining implementation milestones.

## M4 — Multiresolution flow and larger archives (Implemented; physical Quest 3 acceptance consolidated)

See [m4-multiresolution-flow.md](m4-multiresolution-flow.md), [clickhouse-observability.md](clickhouse-observability.md) (Section 7), and [performance-benchmarking.md](performance-benchmarking.md).

- [x] Expanded global ADS-B archive to 7 complete UTC days (`2026-12-07` .. `2026-12-13`, `680,617,968` observations, `8.37 GiB` base + `802.4 MiB` `prj_aircraft_offset`, all source archives & manifests preserved).
- [x] Implemented hybrid multiresolution H3 flow aggregation (`flow_cells_hourly` at H3 res 6 rolling up to res 5/4 + on-the-fly res 7), preserving opposing directions in 8 octants, sampling-rate-invariant `crossing_count` & `traffic_density`, altitude band isolation, and `FSF1` binary protocol (`/api/v1/flow`, `/api/v1/flow.bin`).
- [x] Implemented four distinct GPU-batched visualization modes (`Individual Trajectories`, `Aggregated Streams`, `Traffic Corridors`, `3D Vector Flow Field`) plus `Auto Multiresolution` and `3d`/`7d` presets in Desktop & VR via off-main-thread `web/static/flow-worker.js` and `web/static/flow-layer.js`.
- [x] Completed M4 ClickHouse performance optimization: eliminated redundant regional `ORDER BY` (`tracks_regional_bin` p95 `112.75 ms`, max peak mem `23.76 MiB` on `680.6M` rows), materialized `prj_aircraft_offset` (`128.4×` fewer rows read on short aircraft lookups), and tuned default ingest batch size to `1,000,000`.
- [x] Delivered standalone automated workload replay & regression CLI (`scripts/benchmark.py` with `run`, `compare`, `history`, unit tests, and initial `fixed`/`scaling` reports under `reports/benchmarks/`).
- [ ] Evaluate 1-month expansion only after reviewing SSD capacity and 7-day operational results.

## M4.1 — Production ClickHouse Optimizations (Implemented; Physical Quest 3 Acceptance Pending)

See [m4.1-clickhouse-optimizations.md](m4.1-clickhouse-optimizations.md), [clickhouse-observability.md](clickhouse-observability.md) (Section 8), and [performance-benchmarking.md](performance-benchmarking.md).

- [x] Deployed `flow_daily_r4` (`205.2 MiB` for 7 days, `31.91 s` backfill) with hybrid `flow_daily_r4+flow_cells_hourly` partial-day routing and `X-Flow-Aggregation-Level` response headers.
- [x] Moved exact Haversine filtering, pre-cap window totals, and deterministic top-K ranking (`crossing_count DESC, h3_cell ASC, alt_band ASC, dir_bin ASC`) into ClickHouse SQL with explicit `limit_hit` disclosure (`m4_flow_analysis` HTTP p95 `-61.8%`, `flow_field_bin` CH p95 `-64.3%`).
- [x] Upgraded `h3_cells_covering_radius` with zero-false-negative circumradius pruning (`-35.6%` candidate cells at 500 km R4) and switched `segment_observations` to aircraft-grouped move-based segmentation.
- [x] Added observation-time bounds (`import_manifests`) and dedicated 2-thread / 500 MiB spill rebuild profiles for background aggregate and coverage rebuilds.
- [x] Integrated archive-revision-tagged ClickHouse query caching (`use_query_cache = 1`, `?cache=0` bypass) with safe `SYSTEM DROP QUERY CACHE` invalidation on dataset mutations.
- [x] Implemented monthly approved-source snapshot architecture (`flow_monthly_r4_snapshot`, `flow_monthly_manifests`, `fs-ingest publish-monthly-flow --month YYYY-MM`).
- [x] Extended `scripts/benchmark.py` (schema `1.1`) with `scaling-7d`/`14d`/`30d`, `concurrent-rebuild`, `concurrent-import`, first-execution vs cached separation, aggregation-level tracking, storage/write-amplification snapshots, and full provenance identities.

## M5 — Live Sky & Georeferenced Mixed Reality (Implemented; Physical Quest 3 MR Acceptance Pending)

See [live-sky.md](live-sky.md) (specification) and [m5-live-sky.md](m5-live-sky.md) (implementation, benchmarks, screenshots).

- [x] Implemented pluggable live ADS-B provider abstraction in Rust (`simulated`, `replay`, local `readsb`/`tar1090`, and public `adsblol` with deduplicated shared polling, retry backoff, and rate-limit protection).
- [x] Added persistent Observer Location Profiles (`GET/POST/DELETE/import/export /api/v1/observer-profiles`) with manual, airport-based, and browser/phone geolocation creation.
- [x] Implemented True-North landmark sightline calibration (`POST /api/v1/live/calibrate`), fine yaw/pitch trim, and `XRReferenceSpace.onreset` drift flagging without modifying tracked headset pose.
- [x] Projected live aircraft onto a fixed-radius sky dome via `WGS84 -> ECEF -> ENU` with bounded short-horizon kinematic prediction (`LIVE` / `PREDICTED` / `STALE` / `EXPIRED`), heuristic angular uncertainty rings, and strict geometric vs. barometric vs. unknown altitude datum disclosure.
- [x] Added WebXR `immersive-ar` runtime capability detection, transparent passthrough rendering, simulated daylight passthrough preview, GPU-batched live markers, controller/desktop selection, telemetry inspection, and optional historical M2–M4 overlay.
- [x] Added deterministic `live-sky` benchmark profile (`130.5 req/s`, `0` errors) and verified zero regression on historical ClickHouse queries.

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
