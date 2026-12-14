# M3 — Immersive VR Integration (Meta Quest 3 / WebXR)

This document covers the WebXR spatial interface, Touch Plus controller mappings, 72 Hz adaptive quality controls, local HTTPS deployment, automated simulation verification, and the physical headset acceptance checklist for **Meta Quest 3** (Meta Quest Browser).

## 1. Spatial Interface & Architecture

Following **VRiemann** as the primary rendering and interaction reference and **The Mechanics** dark-theme grammar:

- **Three curved canvas-backed spatial panels** (`web/static/vr-panels.js`, `THREE.CanvasTexture` on `PlaneGeometry` with `depthTest: false, renderOrder: 100`) arranged at ~1.65–1.85 m around the user:
  1. **Left — Airport & Dataset (`nav`)**: Quick teleport presets (`EPKK`, `EGLL`, `KJFK`, `EDDF`, `KORD`, `RJTT`), an **on-panel A–Z VR search keyboard** querying all 86,529 global airports via `/api/v1/airports/search`, available UTC dates from `/api/v1/availability`, spatial radius (`10/25/50/100 km`), window width (`15m..24h`), and window start hour steppers.
  2. **Center-Bottom — VR Control Deck (`ctrl`)**: Historical UTC clock, Play/Pause, playback speed (`1×..1200×`), draggable playhead scrubber, **independent draggable trail exposure slider** (`1m..24h`) + presets (`15m/60m/3h/24h`), Replay vs Accumulated mode, color palette (`Fountain Flow`, `Altitude`, `Trail Age`), world scale / vertical lift / luminance steppers, VR quality presets (`Auto 72Hz`, `High`, `Balanced`, `Perf`), `Recenter`, and `Exit VR`.
  3. **Right — Telemetry & Inspector (`info`)**: Live 72 Hz (`13.9 ms`) frame budget bar, FPS / frame time, points/segments/active aircraft, draw calls, GPU buffer MB, active vertex stride & DPR, and the **Selected Trajectory Inspector** (callsign, ICAO, aircraft type, registration, regional → full-route point count, extent in km, UTC timestamps, coverage disclosure, `Zoom Full Route`, and `Clear Selection`).
- **Seamless Desktop ↔ VR transition**: Entering VR hides `#ui-layer`, shows `#panels` recentered to the user's gaze, scales `#world` to a comfortable room-scale sculpture (`0.035`, where 50 km = 1.75 m radius floating at `y = 0.95 m, z = -2.1 m`), and activates left/right laser beams. Exiting VR restores the desktop UI and orbit camera cleanly.

## 2. Meta Quest 3 Touch Plus Controller Mappings

Designed to avoid conflicts between comfort navigation, UI/flight selection, world scaling, and temporal sculpting:

| Controller Input | Action |
| --- | --- |
| **Right Trigger** | Click spatial UI button / drag spatial slider; in open space, 3D laser-pick nearest aircraft particle or trail |
| **Left Trigger** | Click/drag spatial UI; combined with Right Trigger in open space starts two-hand time/exposure gesture |
| **Left Thumbstick (X / Y)** | Smooth head-relative horizontal movement (strafe / forward-back) |
| **Right Thumbstick (X)** | **Comfort Snap Turn** (`±30°` discrete yaw increments with deadzone latch) |
| **Right Thumbstick (Y)** | **Elevator** (vertical up/down movement) |
| **Left Grip (hold)** | 1-hand grab & reposition the 3D airspace diorama |
| **Both Grips (hold & spread/pinch)** | **Two-hand World Spatial Scale** (expand/contract distance between hands) |
| **Both Triggers (hold & spread/pinch in open space)** | **Two-hand Time & Exposure Sculpting** (spread/pinch adjusts trail exposure; horizontal midpoint shift scrubs historical playhead) |
| **Right `A` Button** | Recenter spatial panels in front of viewer |
| **Right `B` Button** | Play / Pause historical replay |
| **Left `X` Button** | Cycle color palette (`Fountain Flow` → `Altitude` → `Trail Age`) |
| **Left `Y` Button** | Cycle VR UI visibility (`Panels shown` → `Panels hidden / beams only` → `Clean view`) |

## 3. Performance Target (72 Hz) & Adaptive Quality

- **Baseline target**: **72 Hz** (`13.9 ms` stereoscopic frame budget) on Meta Quest 3.
- **Batched GPU pipeline preserved**: All regional trajectories remain a single `THREE.LineSegments` draw call and all active aircraft heads a single `THREE.Points` draw call (total 13–14 draw calls including spatial panels, laser beams, runway lines, and range rings).
- **Configurable Quality Presets** (`web/static/scene.js`):
  - `Auto (72 Hz)`: monitors rolling 45-frame average; steps `vertexStride` up (`1 → 2 → 3`) if avg frame time exceeds `15.5 ms` for 3 consecutive windows, and steps back down when below `10.5 ms`.
  - `High`: full vertex stride (`1`), native pixel ratio.
  - `Balanced`: DPR capped at `1.0`, vertex stride `2` above 400k points.
  - `Performance`: DPR `0.85`, vertex stride `2` above 100k points — measured on EGLL 50 km / 24h (`867,421` pts), reducing GPU vertices from `1,726,518` (`52.69 MB`) to `865,442` (`26.41 MB`, **1.99× reduction** in vertex load and stereo overdraw while preserving segment endpoints and gap boundaries).

## 4. Secure Local HTTPS Deployment for Meta Quest 3

Meta Quest Browser requires a **trusted HTTPS origin** for WebXR (`navigator.xr`). Never expose ClickHouse (`127.0.0.1:18123` / `19000`) to the LAN or public Internet.

1. Run ClickHouse bound strictly to `127.0.0.1`.
2. Run `fs-server` bound to `127.0.0.1:18080`:
   ```sh
   FS_BIND=127.0.0.1:18080 FS_WEB_DIR=./web \
   CLICKHOUSE_URL=http://127.0.0.1:18123 CLICKHOUSE_DB=flightshadow \
   CLICKHOUSE_USER=flightshadow CLICKHOUSE_PASSWORD=<password> \
   ./target/release/fs-server
   ```
3. Terminate TLS in front of `fs-server` using `scripts/run-https-proxy.sh` (Caddy with `mkcert` LAN certificate or local CA), or an existing TLS reverse proxy / Tailscale HTTPS:
   ```sh
   FS_TLS_CERT=<lan-ip>.pem FS_TLS_KEY=<lan-ip>-key.pem ./scripts/run-https-proxy.sh
   ```
4. Open `https://<lan-ip>:8443/` in **Meta Quest Browser** and click the bottom-right **VR** button.

## 5. Automated Verification vs Physical Quest 3 Testing

### Automated Browser Simulation (Verified — Zero Console Errors)

Verified in headless Chromium (`1440×900`, ANGLE SwiftShader) against the live `2026-12-12` ClickHouse dataset (`fs-server` on `127.0.0.1:18080`):

- [x] VR entry/exit lifecycle (`onEnterVr` hides desktop UI, shows 3 spatial panels, activates laser beams, scales `#world` to `0.035`; `onExitVr` restores desktop UI cleanly).
- [x] On-panel VR keyboard airport search (`L`, `H`, `R` → returns `EGLL` London Heathrow from 86,529 airports).
- [x] Touch Plus button events: `B` (Play/Pause), `X` (Color cycle), `Y` (UI visibility cycle `0→1→2→0`), Right Stick snap-turn (`-30°`) and elevator (`+0.144 m`).
- [x] Two-hand gestures: dual-grip world scaling (`2.00×` verified) and dual-trigger exposure sculpting (`60 min → 120 min` verified).
- [x] Adaptive/Performance quality preset on EGLL 24h (`867,421` pts): verified `1.99×` vertex & GPU memory reduction (`52.69 MB → 26.41 MB`).

### VR Spatial Cockpit Screenshots (Simulated Desktop Preview)

![VR Spatial Panels over EPKK 24h Fountain](screenshots/vr-panels-epkk.png)
![VR Spatial Panels over EGLL 1h with Selected Flight Inspector](screenshots/vr-panels-egll-inspector.png)

### Physical Meta Quest 3 Acceptance Checklist (Requires Actual Headset)

Physical stereo frame timing and optical comfort cannot be claimed from headless software WebGL and must be confirmed on the owner's Meta Quest 3:

- [ ] Open `https://<lan-ip>:8443/` in Meta Quest Browser and confirm `Enter VR` enters stereoscopic WebXR cleanly.
- [ ] Verify laser pointers on both Touch Plus controllers accurately highlight and click buttons and drag the Playhead and Exposure sliders on all 3 spatial panels.
- [ ] Search and teleport to `EPKK` and `EGLL` using only the on-panel VR keyboard (zero desktop keyboard/mouse).
- [ ] Confirm comfortable navigation (left stick move, right stick `±30°` snap-turn and elevator) without visual discomfort or unintended camera drift.
- [ ] Confirm 1-hand left-grip diorama grab, 2-hand grip world scaling, and 2-hand trigger exposure/time sculpting feel responsive and conflict-free.
- [ ] Aim right laser at a visible trajectory over EPKK/EGLL, pull Trigger, verify the Right Inspector displays flight metadata, and test `Zoom Full Route`.
- [ ] Inspect the Telemetry panel's 72 Hz (`13.9 ms`) frame budget bar on EPKK 1h, EPKK 24h, EGLL 1h, and EGLL 24h, switching between `Auto 72Hz` and `Perf` if EGLL 24h exceeds `13.9 ms`.
- [ ] Verify `A` (recenter panels), `B` (play/pause), `X` (color modes), and `Y` (hide/show VR UI).
