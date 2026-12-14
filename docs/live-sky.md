# M5 Design — Live Sky & Georeferenced Mixed Reality

**Status:** Implemented in M5 (`3a3bd2a`); physical Meta Quest 3 passthrough (`immersive-ar`) acceptance pending. See [m5-live-sky.md](m5-live-sky.md) for the implemented architecture, API contracts, tests, benchmarks, and screenshots.

## 1. Concept & User Experience

Stand outdoors or at an observation deck wearing **Meta Quest 3** with color passthrough enabled (`immersive-ar`). Look up at the real sky: live aircraft overhead are annotated with geographically aligned 3D markers and fading historical/live trails projected directly into your local sky dome. Aim a Touch Plus controller at any visible aircraft marker, pull Trigger, and inspect its current ADS-B telemetry (callsign, aircraft type, registration, altitude, speed, vertical rate, and data freshness) on a spatial panel floating comfortably in front of you.

Optionally, overlay **historical trajectories and replay** (e.g., the past 60 minutes or a full historical day's departure/arrival fountain from ClickHouse) onto the real sky above your exact location — revealing invisible departure corridors and holding patterns directly above the real horizon.

> **Geographic projection first:** The headset does **not** use camera-based computer vision or optical aircraft recognition. Aircraft positions are projected from geodetic coordinates into the headset's local 3D reference space via WGS84 → ECEF → ENU transformations and user-calibrated true-north alignment.

---

## 2. Proposed System Components

### 2.1 Live ADS-B Provider Abstraction

A pluggable Rust trait (`LiveAdsbProvider`) inside `fs-server` (or a new `fs-live` crate) decouples the browser client from any single upstream feed:

- **Candidate providers**:
  - Local SDR receiver (`readsb` / `tar1090` `aircraft.json` on LAN — lowest latency, ~0.5–1.5 s, zero rate limits).
  - Public community aggregators (e.g., ADSB.lol live API, OpenSky Network) subject to each provider's terms of service and rate limits.
- **Bounded polling & caching**: The backend polls the configured provider for the active observer's bounding region (e.g., 50–150 km radius) at a configurable interval (1–5 s), normalizes units into FlightShadow's canonical `ObservationPoint` contract, and serves bounded snapshots/SSE updates to the headset. Upstream credentials and API keys never leave the server.

### 2.2 Observer Location Profiles

Because Meta Quest 3 does not include an integrated GNSS/GPS receiver, observer coordinates must be supplied explicitly via saved **Observer Location Profiles**:

- Fields: `profile_id`, `name` (e.g., `"EPKK Viewing Terrace"`), `latitude_deg`, `longitude_deg`, `elevation_m` (ellipsoidal or orthometric + geoid note), optional `default_heading_deg`, and optional reference landmarks (`[{ name, lat, lon, alt_m }]`).
- Profiles can be selected from a spatial panel or synced from a companion phone/desktop browser before entering passthrough.

### 2.3 True-North Alignment & Session Calibration

WebXR `local-floor` starts with arbitrary `+Z` / `-Z` orientation relative to magnetic or true north, and Quest 3's SLAM tracking has no magnetometer lock for absolute compass heading.

**Proposed 2-step calibration workflow:**

1. **Horizon & floor leveling**: Inherited from Quest 3's gravity-aligned `local-floor` reference space (`+Y` = local vertical up).
2. **True-north yaw calibration**:
   - **Landmark sightline (primary)**: User aims the right controller laser at a known distant landmark (e.g., an airport control tower, runway centerline, radio mast, or sun/moon azimuth calculated from UTC time + observer lat/lon) and pulls Trigger. The system computes the true geodetic bearing `θ_true` from observer to landmark and applies a constant yaw offset `Δyaw = θ_true - θ_xr` to the `#world` root.
   - **Fine-tune trim**: Left/right controller thumbstick fine-adjusts `±0.5°` yaw trim while watching a live aircraft cross overhead, locking visual alignment against the real sky.
   - **Session recalibration**: Pressing `A` (or a dedicated "Recalibrate North" button) re-enters sightline calibration if SLAM drift occurs.

### 2.4 WGS84 / ECEF / ENU Coordinate Transformations

Reuses FlightShadow's existing double-precision `LocalEnuFrame` (`crates/fs-core/src/geo.rs` and `web/static/geo.js`):

- Anchor `LocalEnuFrame` at the observer's profile `(lat0, lon0, alt0_m)` at **1:1 real-world scale** (`1.0` meter = `1.0` scene unit, or projected onto a fixed-radius sky sphere e.g. `R = 200 m` along the true ENU unit ray so distant aircraft at 40 km do not clip the WebXR far plane or suffer stereo depth-cue discomfort).
- **Important altitude note**: ADS-B predominantly reports **barometric altitude** (pressure altitude relative to 1013.25 hPa), whereas geometric elevation angle in the sky depends on **geometric altitude** above the WGS84 ellipsoid. Where `geom_alt_ft` is available, M5 should prefer `geom_alt_ft`; where only `baro_alt_ft` is present, display an explicit `BARO EST.` indicator and account for potential vertical angular error (typically 0.2°–1.5° depending on QNH and range).

### 2.5 Latency-Aware Aircraft Position Prediction

Live ADS-B feeds incur end-to-end latency (receiver decode + aggregator batching + network + poll interval, typically **1.5–8 seconds**). At 250 m/s (~485 kt), a 5-second delay shifts an aircraft by **1.25 km** (~3.5° angular error at 20 km range).

- **Dead-reckoning predictor**:
  - For recent observations (`age <= max_predict_sec`, e.g., `15 s`) with valid `ground_speed_kt`, `track_deg`, and optional `vertical_rate_fpm`, compute a short-horizon linear kinematic extrapolation in local ENU:
    $$\mathbf{p}_{\text{pred}}(t) = \mathbf{p}_{\text{obs}} + \mathbf{v}_{\text{ENU}} \cdot (t - t_{\text{obs}})$$
  - Smoothly blend toward each newly arriving observation over ~0.5 s to avoid jarring position jumps.
  - **Never extrapolate indefinitely**: Clamp prediction once `age > max_predict_sec` and transition the marker into a clearly labeled **stale** state.

### 2.6 Uncertainty Indicators & Stale-Data Handling

- **Angular uncertainty ring**: Around each predicted aircraft marker, render a subtle ring whose radius grows with observation age and speed (representing position uncertainty from turns, latency, or barometric-only altitude).
- **Freshness tiers**:
  - `LIVE` (`age < 5 s`): crisp cyan/amber marker + solid short leader line.
  - `PREDICTED` (`5 s <= age <= 15 s`): dashed/hollow uncertainty ring, labeled `PRED +Xs`.
  - `STALE` (`age > 15 s` up to `60 s`): dimmed muted marker, frozen at last extrapolated limit, labeled `STALE Xs`.
  - `EXPIRED` (`age > 60 s`): removed from live markers (retained in trail history if enabled).

### 2.7 WebXR `immersive-ar` & Passthrough Capability Detection

- Probe `navigator.xr.isSessionSupported('immersive-ar')` alongside `immersive-vr` at startup.
- When entering `immersive-ar` on Meta Quest 3:
  - Set `<a-scene>` / renderer clear alpha to `0` (`transparent` background) so Quest 3's color passthrough camera feed replaces the dark space backdrop.
  - Disable opaque sky/ground planes; retain only subtle horizon cardinal ticks, luminous live markers, optional fading trails, and spatial inspector panels.
  - Gracefully fall back to `immersive-vr` (dark sky dome) if `immersive-ar` is unsupported by the browser or device.

### 2.8 Live Markers, Historical Overlay & Explicit Data Differentiation

To strictly uphold FlightShadow's data-correctness rules (`AGENTS.md`), **measured**, **predicted**, and **historical** positions must always be visually and textually distinguishable:

| Data Kind | Visual Treatment | Label / Disclosure |
| --- | --- | --- |
| **Measured live observation** | Crisp dot / anchor tick at exact last reported `(lat, lon, alt)` | `MEASURED · Xs ago · adsb_icao` |
| **Predicted live position** | Luminous reticle + growing uncertainty ring connected by a faint dotted vector from the last measured point | `PREDICTED (+Xs)` |
| **Historical / replay overlay** | Translucent additive fountain trails (same M2/M3 shader pipeline, reduced opacity so live sky remains unobstructed) | `HISTORICAL · YYYY-MM-DD HH:MM UTC` |

---

## 3. Physical, Hardware & Operational Limitations

1. **Quest 3 tracking & outdoor sunlight**: Meta Quest 3 uses optical inside-out SLAM tracking. Direct sunlight can saturate tracking cameras or damage lenses if exposed directly; outdoor operation should be limited to shaded/overcast observation areas, indoors through large terminal windows, or balconies with stable visual features.
2. **Passthrough resolution & dynamic range**: Quest 3 color passthrough (~18 PPD) cannot resolve distant aircraft visually at >5–8 km against a bright sky. Markers must remain legible against bright daylight clouds (requiring higher-contrast dark outlines/halos behind markers, unlike pure additive blending on a black VR backdrop).
3. **Geographic alignment accuracy**: Even with careful landmark calibration, 1°–2° of yaw drift or barometric-to-geometric altitude offset produces noticeable offset for low-altitude aircraft within 5 km. Calibration trim must stay one button press away.
4. **ADS-B coverage & latency**: Not all aircraft broadcast ADS-B (some military/light GA use Mode-S/MLAT or no transponder). Absence of a marker never implies clear airspace.
5. **Safety & non-navigation disclaimer**: Live Sky is strictly an **observational and educational visualization instrument**. Never use while walking, near ledges/traffic, or for aviation navigation, collision avoidance, or air traffic control.
