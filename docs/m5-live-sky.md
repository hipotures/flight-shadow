# M5 — Live Sky & Georeferenced Mixed Reality (Implementation Report)

## Overview

Milestone **M5** implements FlightShadow's **Live Sky & Georeferenced Mixed Reality** mode (`3a3bd2a`), enabling live aircraft projection into Desktop, VR (`immersive-vr`), and WebXR color passthrough Mixed Reality (`immersive-ar`), alongside pluggable backend ADS-B feeds, persistent Observer Location Profiles, True-North landmark sightline calibration, latency-aware bounded kinematic prediction, and optional historical M2–M4 overlays.

> **Physical Verification Boundary:** Automated unit tests, live HTTPS/SSE integration checks, controlled benchmarks, and headless Chromium Desktop/Simulated-Passthrough/VR screenshots have been executed. **Physical Meta Quest 3 passthrough (`immersive-ar`), optical alignment, and on-device ergonomics have NOT been tested yet** and are tracked in [quest3-acceptance-checklist.md](quest3-acceptance-checklist.md).

---

## 1. Backend Architecture

### 1.1 Pluggable Live ADS-B Providers (`crates/fs-server/src/live.rs`)
- **`LiveAdsbProvider` async trait** decouples connected browsers from upstream feeds.
- **Four implemented providers:**
  1. `simulated` (`SimulatedProvider`): deterministic kinematic fleet (14 aircraft) around any observer location covering climb, descent, cruise, ground traffic, geometric altitude, barometric-only altitude, missing airborne altitude, and `LIVE` / `PREDICTED` / `STALE` observation ages.
  2. `replay` (`RecordedReplayProvider`): deterministic recorded live-feed replay (optional JSON fixture via `FS_LIVE_REPLAY_PATH`, with built-in 20-frame fallback) preserving relative latency offsets for reproducible tests.
  3. `readsb` (`ReadsbProvider`): polls local LAN `readsb` / `tar1090` `aircraft.json` (`FS_READSB_URL`), 1.0 s minimum poll floor, timeout protection, and zero upstream credentials exposed to browsers.
  4. `adsblol` (`AdsbLolProvider`): polls the free public community **ADSB.lol** v2 REST API (`https://api.adsb.lol/v2/point/{lat}/{lon}/{dist_nm}`, ODbL / non-commercial observational use), enforcing a 5.0 s minimum poll floor, HTTP 429 rate-limit detection, and exponential retry backoff (up to 30 s).
- **Single shared polling hub (`LiveSkyHub`):** All connected browsers share one deduplicated region polling loop; upstream credentials never leave the server.

### 1.2 Bounded In-Memory State Engine (`crates/fs-core/src/live.rs`)
- **`LiveAircraftRegistry`**: bounded capacity (`4,000` aircraft, `120` trail points per aircraft), automatically rejects invalid/NaN/null-island observations, ignores duplicate `(icao, source_observed_ms)` and out-of-order observations, preserves static metadata across partial frames, and auto-prunes `EXPIRED` aircraft (`> 60 s`).
- **Altitude datum honesty:** Prefers valid geometric altitude (`AltitudeSource::Geometric`); falls back to valid barometric altitude explicitly tagged `AltitudeSource::BarometricOnly`; **never** substitutes ground elevation for missing airborne altitude (`AltitudeSource::Unknown`).
- **Short-horizon kinematic prediction:** Linear ENU extrapolation strictly bounded to `predict_max_s = 15.0 s`. Transitions cleanly across `LIVE (< 5 s)` → `PREDICTED (5–15 s)` → `STALE (15–60 s, frozen at horizon)` → `EXPIRED (> 60 s)`. Heuristic positional and angular uncertainty estimates are explicitly disclosed as non-calibrated estimates.

### 1.3 HTTP, SSE & Observer Profile APIs (`crates/fs-server/src/web.rs`)
- `GET /api/v1/live/status`: provider health, active provider, poll interval, connected SSE clients, upstream/normalization latency, registry memory & freshness counts, rate-limit events, and safety disclaimer.
- `POST /api/v1/live/provider`: switch active provider (`simulated`, `replay`, `readsb`, `adsblol`) and optional poll interval / region.
- `GET /api/v1/live/snapshot?lat=&lon=&alt_m=&radius_km=&include_trails=`: complete observer-relative projected snapshot with distinct `source_observed_ms`, `server_received_ms`, and `server_delivered_ms`.
- `GET /api/v1/live/stream?lat=&lon=&alt_m=&radius_km=`: **Server-Sent Events (`text/event-stream`)** delivering an initial `snapshot`, incremental `delta` events (omitting full trails so clients append only new points), periodic `heartbeat` metrics, bounded per-client backpressure channel (`32` frames), and automatic full-snapshot `resync` on broadcast lag.
- `POST /api/v1/live/calibrate`: computes true-north yaw offset `Δyaw = θ_true - θ_xr`, pitch residual, and heuristic angular accuracy from an `ObserverProfile`, `LandmarkRef`, and XR sightline ray.
- `GET/POST /api/v1/observer-profiles`, `DELETE /api/v1/observer-profiles/{id}`, `GET /api/v1/observer-profiles/export`, `POST /api/v1/observer-profiles/import`: disk-persisted JSON profiles (`FS_PROFILES_PATH`) supporting manual coordinates, airport-based creation, optional browser/phone Geolocation API capture, and JSON import/export.

---

## 2. Frontend Live Sky, Calibration & Mixed Reality (`web/static/live-sky.js`)

- **Fixed-radius sky-dome projection (`R = 250 m`)** along true WGS84 → ECEF → ENU unit vectors preserves exact azimuth/elevation and stereo comfort without far-plane clipping or arbitrary world scaling.
- **GPU-batched rendering:** `InstancedMesh` dark daylight-contrast backing halos, predicted reticles, last-measured anchor dots, and angular uncertainty rings, plus batched `LineSegments` for extrapolation vectors and recent live trails, and a bounded 24-label callout pool.
- **True-North Landmark Calibration:** Applies `Δyaw + fineYawTrim` and `pitchTrim` strictly to `#live-sky-root` — completely independent of VR locomotion and never modifying tracked headset pose. Listens to `XRReferenceSpace.onreset` to flag calibration for review after Quest 3 recentering.
- **WebXR Capability Detection & Passthrough:** Probes both `immersive-vr` and `immersive-ar` at startup; enters transparent `immersive-ar` (`clearAlpha = 0`, opaque sky/ground disabled) when supported and falls back gracefully to VR / Desktop / Simulated Daylight Passthrough preview (`?mode=live&passthrough=1`).
- **Historical Overlay in Live Sky:** Independent toggle and opacity control to overlay M2–M4 historical trajectories or flow fields aligned to the observer location without presenting historical trails as live aircraft.

---

## 3. Verification & Benchmarks (`3a3bd2a`)

- **Automated tests:**
  - Rust workspace (`cargo test --workspace` with live ClickHouse): **35/35 passed**, `0` warnings (`fs-core`: 27 including M5 azimuth/elevation, true-north calibration, altitude datum, prediction horizon, registry lifecycle, sky-dome projection; `fs-server`: 3 including readsb/ADSB.lol normalization, profile persistence, simulated/replay providers; `fs-clickhouse`: 4; `fs-ingest`: 1).
  - JavaScript (`scripts/test_live_sky.mjs` + `test_flow_layer.mjs` + `test_geo_layer.mjs` + `test_units.mjs`): **all passed**.
  - Python benchmark suite (`scripts/test_benchmark.py`): **7/7 passed**.
- **Controlled Live Sky benchmark (`reports/benchmarks/20261214T220548Z-3a3bd2a`, `live-sky`, `concurrency=4`, `0` errors):**
  - HTTP `p50 = 1.31 ms`, `p95 = 111.96 ms`, throughput **`130.5 req/s`**, `8/8` correlated ClickHouse coexistence queries (`0` missing).
- **Historical non-regression check (`reports/benchmarks/20261214T220554Z-3a3bd2a` vs M4.1 `0d64e3a`):**
  - **PASS (`0` regressions)**, HTTP `p50 = 12.30 ms`, `120/120` ClickHouse queries correlated (`0` missing), `0` errors — confirming Live Sky does not degrade historical query performance.
- **Live HTTPS verification:** Both `https://flightshadow.homestack.app` and `https://fs.homestack.app` verified healthy on clean commit `3a3bd2a` (`build_dirty: false`) with working `/api/v1/live/status`, `/api/v1/live/snapshot`, and `/api/v1/live/stream` (SSE `snapshot`, `heartbeat`, `delta`).

### Representative Screenshots

- Desktop Live Sky: `docs/screenshots/m5-live-sky-desktop.png`
- Simulated Daylight Passthrough MR: `docs/screenshots/m5-live-sky-passthrough-sim.png`
- Simulated VR Live Sky: `docs/screenshots/m5-live-sky-vr-sim.png`

---

## 4. Safety & Operational Boundaries

Live Sky is strictly an **observational and educational visualization instrument** — never for aviation navigation, collision avoidance, or air traffic control. ADS-B coverage is incomplete, feeds incur latency, barometric altitudes have datum offsets, and absence of a marker never indicates clear airspace. Do not operate outdoors in direct sunlight or while walking.
