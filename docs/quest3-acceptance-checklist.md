# Meta Quest 3 — Consolidated Physical Acceptance Checklist

Per the Continuous Implementation Strategy, automated tests and simulated WebXR checks verify logic, layout, and rendering pipelines, **never** physical headset ergonomics or compositor frame pacing. This document accumulates all pending on-device Meta Quest 3 checks across **M3.3**, **M3.4**, and **M3.5** into a single verification session.

**Target Device:** Meta Quest 3 (Meta Quest Browser, WebXR `immersive-vr`)  
**HTTPS Endpoints:** `https://flightshadow.homestack.app` / `https://fs.homestack.app`

---

## 1. P0 — Head Tracking Stability & Frame Pacing (M3.4)

- [ ] **EPKK small dataset (15 min, paused, panels hidden)**: Move head side-to-side and look down at Runway 07/25. Confirm smooth, stable spatial motion with no visible translation or rotation jitter.
- [ ] **XR Diagnostic Scene**: Open `VR SETTINGS & COMFORT` → toggle `XR Diag Scene: ON`. Confirm static reference geometry is rock-solid during physical head translation.
- [ ] **Running playback (Streams / Ribbons / Tubes)**: Confirm stable 72+ Hz feel and inspect `p50 / p95 / p99` frame-time telemetry on the inspector/metrics readout.

## 2. P0 — Non-Blocking Airport Teleportation & Framing (M3.4)

- [ ] **24h window teleport (EPKK → KJFK or EGLL)**: Trigger teleportation while moving your head continuously. Confirm headset tracking does **not** freeze or drop to 15 FPS while the Web Worker prepares buffers.
- [ ] **Predictable arrival framing**: Teleport after extreme zooming, high altitude, and Free Fly movement. Confirm the destination airport arrives centered at a comfortable viewing distance and scale, with Follow Observer panels immediately accessible.

## 3. P1 — Interaction, Rays, Occlusion & Shortcuts (M3.4)

- [ ] **Exact ray termination**: Point either controller at any spatial panel (idle and while dragging). Confirm the visible laser beam terminates **exactly** at the hit reticle and never penetrates through the panel.
- [ ] **Selected aircraft label occlusion**: Select an aircraft physically behind a spatial panel. Confirm the nearer panel occludes the aircraft's world-space label.
- [ ] **Left-Stick press global label toggle**: Press Left Stick repeatedly (`OFF → ON → OFF → ON`). Confirm all previously enabled label categories restore cleanly every time.
- [ ] **Left-Grip + Left-Stick stability**: Hold Left Grip while moving Left Stick. Confirm no severe positional jumps or locomotion conflicts, while Right-Grip + Right-Stick focal scaling remains smooth.

## 4. P1 — Label Hierarchy, Full-Route Style & Investigation Tool (M3.4)

- [ ] **Label readability & hierarchy**: Inspect airport, aircraft, and runway labels from 10 km close-up out to 500 km. Confirm runway designators remain sharp (not blurred/pixelated) and visually subordinate to airport labels; test `LABEL SIZE` stepper in VR Settings.
- [ ] **Full selected route style consistency**: Select a flight in `Streams` or `Tubes` mode and inspect it beyond the regional radius. Confirm the full route renders in the same active style with no abrupt drop to a thin line.
- [ ] **Flag for Investigation**: Select a trajectory in VR, press **Flag for Investigation**, and confirm backend-verified **Saved for Investigation** feedback. Verify the record persists via `GET /api/v1/investigations`.

## 5. P2 — Volumetric Spatial Tubes & Radar Shadow Reticles (M3.4)

- [ ] **Volumetric Spatial Tubes**: Switch to `Tubes` and inspect from multiple angles and close-up. Confirm smooth 3D cylindrical appearance clearly distinct from `Ribbons` without transverse seams.
- [ ] **Slender airport hover/selection reticles**: Hover and click nearby airports (e.g., EPKT from EPKK). Confirm the segmented cyan hover reticle and yellow selection reticle are crisp and do not obscure airport traffic.

## 6. M3.3 Carryover Item

- [ ] **N203DS (`a19d84`) altitude gap**: At KJFK 500 km, verify the `N203DS` trajectory no longer drops into vertical ladder spikes toward zero altitude.

## 7. M3.5 — Geographic Context & Adaptive Map LOD

- [ ] **Five Map Context modes**: Cycle `Map:` on `VR CONTROL DECK` and test all 5 buttons (`Off`, `Grid`, `Geo`, `Detail`, `Auto LOD`) in `VR SETTINGS & COMFORT`. Confirm immediate visibility updates and preference persistence across reload.
- [ ] **Adaptive LOD transitions**: In `Auto LOD`, zoom smoothly from 500 km (Regional coastlines/borders/rivers) → 60 km (Local roads/waterways) → 8 km close-up at EPKK, EGLL, or KJFK (Airport taxiways, aprons, terminals, hangars). Confirm smooth transitions with no head-tracking hitches.
- [ ] **Independent Map Brightness**: Hold `MAP BRIGHT -/+` in `VR SETTINGS & COMFORT`. Confirm the geographic lines brighten/dim cleanly without altering trajectory glow/luminance.
- [ ] **Visual balance & zero z-fighting**: Confirm OurAirports runways sit cleanly on top of OSM taxiways/aprons with no shimmering or z-fighting, and that changing `VERT LIFT` never distorts the ground map.

## 8. M4 — Multiresolution Flow & 7-Day Archive

- [ ] **Four visualization modes in VR**: Open `VR SETTINGS & COMFORT` → test all 5 buttons under `FLOW VISUALIZATION (M4)` (`Trajectories`, `Agg. Streams`, `Corridors`, `3D Vectors`, `Auto Flow`). Confirm smooth non-blocking Web Worker loading with zero head-tracking hitches.
- [ ] **Opposing flow separation & 3D depth**: In `Agg. Streams`, `Corridors`, and `3D Vectors` at EGLL or KJFK (`250 km`, `7 days`), confirm opposing cyan and amber flows remain visually distinct, respect curved Earth geometry and `VERT LIFT`, and maintain comfortable 72+ Hz stereoscopic frame pacing.
- [ ] **Auto Multiresolution & individual inspection**: In `Auto Flow`, confirm smooth transition between `Corridors` (wide/multi-day) and `Trajectories` (close-up `50 km 1h`), and verify selecting an individual trajectory and flagging it for investigation still works cleanly.

## 9. M5 — Live Sky & Georeferenced Mixed Reality (`immersive-ar`)

> **Safety reminder:** Perform stationary in a shaded/overcast area, balcony, or indoors through a large window. Never expose Quest 3 lenses to direct sunlight or walk while using Live Sky.

- [ ] **WebXR `immersive-ar` passthrough entry & transparent background**: Switch to `Live Sky (MR)` and tap `Enter Live MR (AR)` on Meta Quest 3. Confirm color passthrough replaces the dark background, opaque ground/sky planes are hidden, and horizon compass ticks + markers remain legible against daylight clouds.
- [ ] **Observer Profile selection & creation**: Switch between saved profiles (`EPKK`, `EGLL`, `KJFK`), test creating a profile from the current airport or companion-phone GPS, and confirm persistence across reload.
- [ ] **True-North Landmark Sightline Calibration**: Open `VR SETTINGS & COMFORT` → tap `Calibrate True North`, aim the right Touch Plus controller at a known physical landmark (or distant runway threshold), and pull Trigger. Confirm the horizon compass snaps to True North, then test `Yaw -0.5°` / `Yaw +0.5°` fine trim.
- [ ] **XR Recentering resilience**: Trigger Quest 3 system recenter (hold Meta/Oculus button). Confirm the calibration status flags `Recalibrate!` instead of silently drifting.
- [ ] **Live aircraft selection, freshness & datum disclosure**: Aim a Touch Plus controller at a live aircraft reticle and pull Trigger. Confirm haptic feedback, distinct visual cues for `LIVE` vs `PREDICTED` (uncertainty ring + leader) vs `STALE` vs `BARO EST` / `ALT UNK`, and full telemetry readout.
- [ ] **Historical Overlay in Mixed Reality**: Toggle `Hist. Overlay` ON with reduced opacity. Confirm historical M2–M4 trails/flows align cleanly without obscuring live aircraft markers or being confused with live positions.
