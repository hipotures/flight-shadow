# M4 — Multiresolution Flow & Larger Archives

**Implementation Status:** Implemented & Verified (Automated Rust, JS, ClickHouse, Playwright & HTTPS)  
**Physical Meta Quest 3 Acceptance Status:** Pending consolidated on-device session ([quest3-acceptance-checklist.md](quest3-acceptance-checklist.md))

---

## 1. Phase A — Seven-Day Historical Archive Expansion

The global ADS-B archive was expanded from 1 UTC day (`2026-12-12`) to **7 consecutive UTC days** (`2026-12-07` through `2026-12-13`, `adsblol/globe_history_2026` `planes-readsb-prod-0` releases). All original `.tar.aa`/`.tar.ab` source archives (`23.1 GiB` total) and `import_manifests` are preserved on disk-backed `/dev/sdb`.

### Per-Day Ingestion Telemetry

| UTC Archive | Download (GiB) | DL Time | Accepted Points | Duplicates | Rejected | Import Wall | Throughput | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `v2026.12.07-planes-readsb-prod-0` | 3.25 | 110.9 s | 95,625,232 | 302,402 | 0 | 270.4 s | 354.3k/s | 151.1 MiB |
| `v2026.12.08-planes-readsb-prod-0` | 3.37 | 115.8 s | 100,465,775 | 344,836 | 0 | 291.8 s | 345.7k/s | 139.8 MiB |
| `v2026.12.09-planes-readsb-prod-0` | 3.35 | 111.9 s | 99,568,807 | 330,773 | 0 | 278.4 s | 358.5k/s | 151.0 MiB |
| `v2026.12.10-planes-readsb-prod-0` | 3.42 | 182.1 s | 100,997,835 | 315,765 | 0 | 282.0 s | 359.0k/s | 152.8 MiB |
| `v2026.12.11-planes-readsb-prod-0` | 3.57 | 90.0 s | 105,048,032 | 325,568 | 0 | 295.1 s | 357.0k/s | 147.9 MiB |
| `v2026.12.12-planes-readsb-prod-0` | 3.12 | (M0) | 91,522,055 | 338,130 | 0 | 242.4 s | 377.6k/s | 148.0 MiB |
| `v2026.12.13-planes-readsb-prod-0` | 3.02 | 41.6 s | 87,390,232 | 291,069 | 0 | 246.5 s | 355.4k/s | 154.0 MiB |
| **7-Day Total** | **23.10 GiB** | — | **680,617,968** | **2,248,543** | **0** | — | **~357k/s** | **≤154 MiB** |

### Storage & Capacity Evaluation (ClickHouse `26.11.19.9`)

| Table | Active Rows | Disk Size | Bytes/Row | Active Parts |
|---|---:|---:|---:|---:|
| `track_points` (incl. `prj_aircraft_offset`) | 680,617,968 | 9.15 GiB (`8.37 GiB` base + `802.4 MiB` proj) | 14.44 B (`13.20 B` base) | 12 |
| `flow_cells_hourly` (H3 res 6 hourly) | 103,238,935 | 3.97 GiB | 41.27 B | 6 |
| `aircraft_metadata` | 476,476 | 14.1 MiB | 30.9 B | 4 |
| `daily_coverage_by_source` | 13 | 7.3 MiB | — | 2 |

- **Daily coverage consistency:** `sum(point_count)` across all 7 UTC days in `daily_coverage_by_source` equals **`680,617,968`** (exact 100% match with `track_points`).
- **Availability independence:** `GET /api/v1/availability` executes in **`11–19 ms`** across `680.6M` raw rows (reading `28` summary/manifest rows), confirming O(days) complexity independent of raw observation volume.
- **Annual storage projection:** At `1.31 GiB/day` for `track_points + prj_aircraft_offset` and `0.57 GiB/day` for H3-res6 hourly `flow_cells_hourly`, 1 full year requires ~`480 GiB` raw + ~`210 GiB` H3-res6 hourly (~`690 GiB` total, or ~`850 GiB` with 25% merge headroom). Rolling older months (>30 days) from H3 res 6 hourly to H3 res 5 daily reduces long-term aggregate storage by ~`10×`.

### 7-Day vs. 1-Day Regional Query Scaling (`2026-12-12` Fixed Window)

| Workload | 1-Day Baseline CH Exec | 7-Day (Pre-Opt) CH Exec | 7-Day (Post-Opt) CH Exec | Notes |
|---|---:|---:|---:|---|
| `EPKK 50 km 1h` | 10 ms | 9 ms | **~8 ms** | Identical granule pruning across 7× larger table |
| `EPKK 100 km 24h` | 69 ms | 65 ms | **~45 ms** | No-sort streaming eliminates SortingTransform |
| `EPKK 250 km 24h` | 231 ms | 223 ms | **~150 ms** | Peak memory cut >7× |
| `EGLL 50 km 1h` | 43 ms | 40 ms | **~28 ms** | Flat scaling |
| `EGLL 50 km 24h` | 327 ms | 321 ms | **~113 ms p95** | Peak mem `94.2 MiB → 12.4 MiB` (`542 MiB → 23.8 MiB` across full suite) |

---

## 2. Phase B — Multiresolution Aggregation Design & Mathematics

Implemented in `crates/fs-core/src/flow.rs` and `crates/fs-clickhouse/src/flow.rs`.

### Spatial, Vertical, Directional & Temporal Partitioning

- **Horizontal H3 Resolution:**
  - Precomputed base table `flow_cells_hourly` at **H3 res 6** (`~3.23 km` edge, `36.13 km²` area), ordered by `(h3_res4, hour_utc, h3_res6, alt_band, dir_bin, source_id)`.
  - Rolls up cleanly at query time to **H3 res 5** (`h3ToParent(h3_res6, 5)`, `252.9 km²`) and **H3 res 4** (`h3_res4`, `1,770.3 km²`).
  - Fine airport-scale **H3 res 7** (`5.16 km²`, `≤ 50 km`) executes on-the-fly over `track_points` (`111 ms` for `EPKK 50 km 24h`).
  - *Real-data note:* ClickHouse `geoToH3(lat, lon, res)` takes **latitude first, longitude second**; explicit coordinate clamping and `WHERE` bounds guard against out-of-range ADS-B glitches.
- **Vertical Altitude Bands:** `0` Ground (`on_ground = 1`), `1` Terminal (`< 5,000 ft`), `2` Transition (`5k–12k ft`), `3` Lower Enroute (`12k–24k ft`), `4` Cruise Lower (`24k–34k ft`), `5` Cruise Upper (`≥ 34k ft`), and `255` Invalid/Missing airborne altitude (`NULL` or outside `[-1,500, 65,000] ft`), which is **excluded** from 3D altitude-dependent aggregates and reported in `invalid_alt_excluded`.
- **Opposing Direction Preservation (No Vector Cancellation):** Each cell is partitioned into 8 directional octants (`dir_bin = 0..7`, `45°` sectors centered on N/NE/E/SE/S/SW/W/NW) plus `8` (ground/undirected). Within each sector, circular mean heading $\bar{\theta} = \operatorname{atan2}(\sum \sin\theta, \sum \cos\theta)$, directional coherence $R = \frac{\sqrt{(\sum\sin\theta)^2 + (\sum\cos\theta)^2}}{N} \in [0, 1]$, and circular dispersion $\sigma_\theta = \sqrt{-2\ln R} \cdot \frac{180}{\pi}$ are computed without cancelling opposing routes.
- **Sampling-Rate-Invariant Traffic Metrics:**
  - `observation_count`: raw ADS-B point count (affected by receiver Hz).
  - `aircraft_count`: distinct `aircraft_id` (`uniqMerge(aircraft_state)`).
  - `crossing_count`: distinct hourly `(aircraft_id, hour_utc)` passages per cell/band/direction — invariant to ADS-B sampling frequency.
  - `traffic_density`: $\text{crossing\_count} / (\text{cell\_area\_km}^2 \times \text{window\_hours})$.
- **Stream & Corridor Synthesis (`build_streams_and_corridors`):** Greedily chains only immediate H3 1-ring neighbors (`h3o::CellIndex::grid_disk(1)`) with compatible altitude bands (`Δ ≤ 1`), compatible direction sectors (`±45°`), and heading-to-bearing alignment (`≤ 50°`). Empty cells are never bridged.

### Candidate Architecture Benchmark (`flow_cells_hourly` vs. Raw `track_points`)

| 7-Day Workload | Source | CH Exec | Read Rows | `FSF1` Payload | Speedup |
|---|---|---:|---:|---:|---:|
| `EPKK 100 km 7d` (H3 r6) | `flow_cells_hourly` | **206 ms** | 1.16M | 400.6 KB | **2.31× faster** (3.85× fewer rows) |
| `EPKK 100 km 7d` (H3 r6) | raw `track_points` | 476 ms | 4.48M | 398.9 KB | baseline |
| `EGLL 250 km 7d` (H3 r5) | `flow_cells_hourly` | **334 ms** | 4.51M | 402.9 KB | **3.13× faster** (7.31× fewer rows) |
| `EGLL 250 km 7d` (H3 r5) | raw `track_points` | 1,047 ms | 33.01M | 403.3 KB | baseline |
| `EGLL 500 km 7d` (H3 r4) | `flow_cells_hourly` | **443 ms** | 9.00M | 385.9 KB | Full Western Europe 7-day flow |
| `KJFK 500 km 7d` (H3 r4) | `flow_cells_hourly` | **472 ms** | 9.13M | 393.8 KB | Full US NE Corridor 7-day flow |
| `EPKK 50 km 24h` (H3 r7) | raw `track_points` | **111 ms** | 327.7k | 399.8 KB | Hybrid fine airport-scale detail |

Backfill time for all 7 UTC days (`680.6M` rows): **`255.4 s`** (`31.6–45.0 s/day`).

---

## 3. Phase C & D — Visualization Modes, Web Worker Pipeline & Comparative Screenshots

All three derived M4 modes are decoded from compact binary `FSF1` (`/api/v1/flow.bin`) off-main-thread in `web/static/flow-worker.js` and rendered via GPU-batched meshes in `web/static/flow-layer.js` (1–2 draw calls, zero static geometry rebuilds during playback, full WGS84 curvature and `Vert Lift` support).

| Mode (`EGLL 250 km 24h` identical dataset) | Triangles | Flow Draw Calls | Flow GPU Mem | Worker Prep | Main-Thread Commit |
|---|---:|---:|---:|---:|---:|
| 1. **Individual Trajectories** (`ribbons`, capped 1M pts) | 1,994,150 | — | 235.5 MB | — | — |
| 2. **Aggregated Streams** (`H3 r5`, 2.64M obs / 431.7k crossings) | **31,276** | **1** | **1.48 MB** | 24.3 ms | 12.6 ms |
| 3. **Traffic Corridors** (wide envelope + core spine) | ~26,000 | **2** | ~1.3 MB | 24.3 ms | 12.6 ms |
| 4. **3D Vector Flow Field** (instanced 3D directional arrows) | ~153,468 (`5,684` arrows) | **1** | **0.43 MB** | 24.3 ms | 12.6 ms |

### Comparative Captures

- [m4-egll-1-individual.png](screenshots/m4/m4-egll-1-individual.png) — Individual Trajectories (`EGLL 250 km 24h`)
- [m4-egll-2-streams.png](screenshots/m4/m4-egll-2-streams.png) — Aggregated Streams (`EGLL 250 km 24h`)
- [m4-egll-3-corridors.png](screenshots/m4/m4-egll-3-corridors.png) — Traffic Corridors (`EGLL 250 km 24h`)
- [m4-egll-4-flow-field.png](screenshots/m4/m4-egll-4-flow-field.png) — 3D Vector Flow Field (`EGLL 250 km 24h`)
- [m4-kjfk-7d-corridors.png](screenshots/m4/m4-kjfk-7d-corridors.png) — 7-Day Traffic Corridors (`KJFK 250 km 7d`, `483,994` crossings)
- [m4-epkk-7d-streams.png](screenshots/m4/m4-epkk-7d-streams.png) — 7-Day Aggregated Streams (`EPKK 250 km 7d`, `124,559` crossings)
- [m4-vr-settings-flow.png](screenshots/m4/m4-vr-settings-flow.png) — VR Settings panel with M4 Flow Visualization controls

---

## 4. Verification Summary & Limitations

- **Rust workspace tests:** `24/24` passing (`cargo test --workspace`), including 5 new deterministic `fs-core::flow` tests (altitude band exclusion, opposing direction non-cancellation, sampling-rate invariance, gap-free H3 neighbor chaining, `FSF1` header encoding).
- **JS unit tests:** `test_flow_layer.mjs`, `test_geo_layer.mjs`, and `test_units.mjs` all passing.
- **Playwright verification:** `scripts/verify_m4.py` passed (`0` console errors, `0` page errors) across all 4 modes, `Auto Multiresolution` transitions, and 7-day multi-day windows.
- **Known limitations:** `flow_cells_hourly` currently caps returned cells at `6,000` per request (explicitly disclosed via `limit_hit` / `⚠ cell cap reached`); physical Meta Quest 3 stereoscopic readability and frame pacing for the new M4 modes remain pending on-device verification.
