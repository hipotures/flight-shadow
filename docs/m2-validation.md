# M2 Validation — Desktop Visualization Prototype

This document records the architecture, measured performance, payload benchmarks, visual validation screenshots, and identified bottlenecks for Milestone **M2** (Desktop Visualization Prototype) on the `2026-12-12` global UTC dataset.

## 1. Architecture Summary

- **Browser delivery**: Native HTML, CSS, and ES modules served directly by `fs-server` (`/`, `/static/*`, `/vendor/*`) with zero frontend bundler and zero external CDN requests.
- **3D / WebXR stack**: Locally vendored A-Frame `1.7.0` / Three.js `r173` (`web/vendor/aframe.min.js`) following VRiemann's `<a-scene>` + `#world` (`fs-tick`) + `#rig` (`#cam`, `#lc`, `#rc`) hierarchy for direct M3 WebXR controller compatibility.
- **UI design system**: Locally vendored [The Mechanics](https://github.com/hipotures/the-mechanics) `v0.1.12` (`web/vendor/the-mechanics/`, dark theme, IBM Plex Sans/Mono) for airport search, UTC date calendar, independent window/playhead/exposure controls, spatial/altitude filters, telemetry strip, and selected-flight inspector.
- **Batched GPU rendering**:
  - All regional trajectories are uploaded into a **single** `THREE.LineSegments` `BufferGeometry` with compact attributes (`position`, `aTimeSec`, `aAltFt`, `aVrate`, `aGround`, `aSegIdx`) and custom GLSL shaders (`THREE.AdditiveBlending`, `depthWrite: false`).
  - Segment boundaries and observation gaps are strictly preserved; no synthetic bridging segments are generated.
  - All active moving aircraft head particles are rendered in a **single** `THREE.Points` draw call (`DynamicDrawUsage` buffer updated per frame only for active segments at `playheadSec`).
  - Playback, scrubbing, exposure duration (`1 min .. 24 h`), fade curve `γ`, luminance, vertical lift, and color mapping update GPU shader uniforms locally with **zero backend requests**.

## 2. API Wire Format Benchmark: JSON vs Compact Binary (`FSB1`)

To support dense hubs and full-day windows without browser JSON-parsing stalls, `fs-server` exposes `/api/v1/tracks/regional.bin` (`FSB1`: length-prefixed JSON segment header + 24-byte little-endian aligned point records) alongside the preserved `/api/v1/tracks/regional` JSON endpoint.

| Workload (`2026-12-12` UTC) | Points | Segments | JSON Latency | JSON Payload | FSB1 Latency | FSB1 Payload | Size Reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| EPKK 50 km, 1h (`12:00–13:00`) | 4,235 | 43 | 34.9 ms | 1,240.8 KB | **14.8 ms** | **105.2 KB** | **11.8×** |
| EPKK 50 km, 24h (`00:00–24:00`) | 63,838 | 538 | 269.6 ms | 18,717.6 KB | **81.4 ms** | **1,570.1 KB** | **11.9×** |
| EGLL 50 km, 1h (`12:00–13:00`) | 59,752 | 416 | 243.1 ms | 17,167.4 KB | **70.6 ms** | **1,457.5 KB** | **11.8×** |
| EGLL 50 km, 24h (`00:00–24:00`) | 867,421 | 4,162 | 3,134.0 ms | 248,578.3 KB | **650.5 ms** | **20,906.0 KB** | **11.9×** |

## 3. WebGL Rendering Performance (Headless Chromium / SwiftShader)

Measured in headless Chromium (`1440×900`, software WebGL via ANGLE SwiftShader on 4 vCPUs — hardware GPUs will be substantially faster). Zero console errors across all scenarios.

| Scenario | Points | Vertices | GPU Buffer | JS Build | Draw Calls | Avg Frame (SwiftShader) | JS Heap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| EPKK 50 km, 1h (Replay, 60m exp) | 4,235 | 8,384 | 0.27 MB | 2.6 ms | 5 | 26.6 ms (38 FPS) | 9.5 MB |
| EPKK 50 km, 24h (Accumulated) | 63,838 | 126,600 | 4.05 MB | 23.4 ms | 5 | 17.0 ms (59 FPS) | 9.5 MB |
| EGLL 50 km, 1h (Replay, 60m exp) | 59,752 | 118,672 | 3.80 MB | 19.1 ms | 5 | 16.7 ms (60 FPS) | 9.5 MB |
| EGLL 50 km, 24h (Accumulated) | 867,421 | 1,726,518 | 55.25 MB | 81.1 ms | 5 | 29.7 ms (34 FPS) | 9.5 MB |
| EPKK Selected Route (`WZZ40`) | 4,235 + 1,104 | 10,590 | 0.30 MB | 0.8 ms | 6 | 52.2 ms (software) | 9.5 MB |

## 4. Visual Validation Screenshots

### Krakow Airport (EPKK) — 1h Replay Fountain (60 min exposure)
![EPKK 50km 1h Fountain Replay](screenshots/epkk-fountain-1h.png)

### Krakow Airport (EPKK) — 24h Full-Day Accumulation (Fountain Flow)
![EPKK 50km 24h Accumulated Fountain](screenshots/epkk-accumulated-24h.png)

### London Heathrow (EGLL) — 1h Replay Fountain (89 active particles, 60 min exposure)
![EGLL 50km 1h Fountain Replay](screenshots/egll-fountain-1h.png)

### London Heathrow (EGLL) — 24h Full-Day Accumulation (867,421 points, Altitude Spectrum)
![EGLL 50km 24h Accumulated Altitude](screenshots/egll-accumulated-24h.png)

### Individual Trajectory Selection & Full-Route Exploration (`WZZ40` / `471dba`, 1,886 km extent)
![EPKK Selected Full Route WZZ40](screenshots/epkk-selected-route.png)

## 5. Key Visual & Engineering Findings

1. **Airport fountain effect**: Additive blending with climb/descent color semantics (warm amber-gold departures rising outward vs electric cyan arrivals converging onto the runway) produces a clear, liquid-light fountain structure from raw ADS-B observations without any synthetic routing.
2. **Smooth exposure control**: Adjusting exposure (`1 min .. 24 h`) or fade curve `γ` updates shader uniforms directly (`uExposureSec`, `uGamma`) with zero geometry rebuilds and zero API calls.
3. **Busy hub readability (EGLL)**: Density-adaptive additive alpha (`~3.8 / sqrt(segments)`) keeps Heathrow legible both in 1-hour replay (89 simultaneous glowing aircraft pearls marching down the ILS into dual runways) and in 24-hour accumulation (867k points clearly revealing all four holding stacks and departure fans without saturating into white noise).
4. **Identified bottlenecks for M3/M4**:
   - **Full-day busy hub payload**: 867k raw observations at EGLL 24h take `~650 ms` / `20.9 MB` in `FSB1` and `55.2 MB` in GPU vertex buffers. For multi-day windows or VR headsets with tighter memory/frame budgets, M4 trajectory simplification (RDP retaining turns/altitude/gaps) and optional gzip/zstd HTTP compression on `regional.bin` will cut bandwidth and vertex counts by 3–5×.
   - **WebGL line width**: WebGL `LINES` are fixed at 1 px on most desktop/mobile drivers; if thicker glowing ribbons are desired in VR (M3), instanced camera-facing quads (as in VRiemann's fibre/ribbon renderer) can replace `LineSegments` while keeping the same vertex attributes and temporal shader logic.
   - **Availability query**: `GET /api/v1/availability` (~460 ms on 1 day) should move to a materialized daily summary table before multi-week ingestion (M4).
