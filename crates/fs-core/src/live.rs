//! M5 — Live Sky & Georeferenced Mixed Reality core domain models, geospatial projection,
//! true-north landmark calibration, latency-aware kinematic prediction, bounded live
//! aircraft state registry, and observer location profiles.
//!
//! Strictly preserves the distinction between:
//! - Last measured ADS-B observations (`MEASURED`),
//! - Short-horizon kinematically predicted positions (`PREDICTED`, bounded),
//! - Stale frozen observations (`STALE`), and
//! - Historical archive trajectories (`HISTORICAL`).
//!
//! Never substitutes ground elevation for missing airborne altitude.

use crate::geo::{FEET_TO_METERS, haversine_distance_m, wgs84_to_enu};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

/// Knots to meters per second conversion factor.
pub const KNOTS_TO_MPS: f64 = 0.514_444_444_444_444_5;
/// Feet per minute to meters per second conversion factor.
pub const FPM_TO_MPS: f64 = 0.005_08;
/// Valid airborne altitude bounds in feet (consistent with M4 flow aggregation).
pub const LIVE_MIN_ALT_FT: i32 = -1_500;
pub const LIVE_MAX_ALT_FT: i32 = 65_000;

/// Explicit altitude datum / source indicator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AltitudeSource {
    /// WGS84 geometric altitude (GNSS / HAE) — preferred for sky elevation angle.
    Geometric,
    /// Barometric pressure altitude (1013.25 hPa standard datum) — subject to QNH/temp offset.
    BarometricOnly,
    /// Aircraft explicitly reports on-ground state.
    Ground,
    /// Missing or invalid altitude — never fabricated as zero or ground elevation.
    Unknown,
}

/// Configurable freshness state of a live aircraft observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum FreshnessState {
    Live,
    Predicted,
    Stale,
    Expired,
}

/// Configurable thresholds for freshness classification and prediction horizon.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LiveFreshnessConfig {
    /// Age below this threshold is classified as `LIVE` (seconds).
    pub live_max_s: f64,
    /// Maximum kinematic prediction horizon; beyond this, extrapolation stops and state becomes `STALE` (seconds).
    pub predict_max_s: f64,
    /// Age beyond this threshold is classified as `EXPIRED` and pruned from active registry (seconds).
    pub stale_max_s: f64,
}

impl Default for LiveFreshnessConfig {
    fn default() -> Self {
        Self {
            live_max_s: 5.0,
            predict_max_s: 15.0,
            stale_max_s: 60.0,
        }
    }
}

/// Known geographic landmark used for true-north sightline calibration.
fn default_landmark_visible() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LandmarkRef {
    pub id: String,
    pub name: String,
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub elevation_m: f64,
    #[serde(default)]
    pub notes: String,
    #[serde(default = "default_landmark_visible")]
    pub visible: bool,
}

/// Persistent Observer Location Profile (stored independently from session XR calibration).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ObserverProfile {
    pub id: String,
    pub name: String,
    pub lat_deg: f64,
    pub lon_deg: f64,
    /// Terrain / surface elevation at observer location in meters.
    pub elevation_m: f64,
    /// `"WGS84_ELLIPSOIDAL"` or `"MSL_ORTHOMETRIC"`.
    #[serde(default = "default_elevation_datum")]
    pub elevation_datum: String,
    /// Optional observer eye/deck height above ground in meters (e.g. 1.7 m or 12.0 m balcony).
    #[serde(default = "default_height_agl")]
    pub height_above_ground_m: f64,
    /// Optional reference compass heading in degrees `[0, 360)`.
    #[serde(default)]
    pub default_heading_deg: Option<f64>,
    /// Known geographic landmarks visible from this location.
    #[serde(default)]
    pub landmarks: Vec<LandmarkRef>,
    /// Source of profile coordinates (`"manual"`, `"airport"`, `"phone_gps"`, `"imported"`).
    #[serde(default = "default_profile_source")]
    pub source: String,
    #[serde(default)]
    pub updated_utc: String,
}

fn default_elevation_datum() -> String {
    "MSL_ORTHOMETRIC".to_string()
}
fn default_height_agl() -> f64 {
    1.7
}
fn default_profile_source() -> String {
    "manual".to_string()
}

impl ObserverProfile {
    /// Effective observer altitude above reference surface (terrain + height above ground).
    pub fn effective_alt_m(&self) -> f64 {
        self.elevation_m + self.height_above_ground_m.max(0.0)
    }

    /// Validate profile geographic bounds.
    pub fn validate(&self) -> Result<(), String> {
        if self.id.trim().is_empty() || self.name.trim().is_empty() {
            return Err("profile id and name must not be empty".to_string());
        }
        if !self.lat_deg.is_finite() || !(-90.0..=90.0).contains(&self.lat_deg) {
            return Err("latitude must be within [-90, 90]".to_string());
        }
        if !self.lon_deg.is_finite() || !(-180.0..=180.0).contains(&self.lon_deg) {
            return Err("longitude must be within [-180, 180]".to_string());
        }
        if !self.elevation_m.is_finite() || !(-500.0..=9000.0).contains(&self.elevation_m) {
            return Err("elevation_m must be within [-500, 9000]".to_string());
        }
        if !self.height_above_ground_m.is_finite() || !(0.0..=1000.0).contains(&self.height_above_ground_m) {
            return Err("height_above_ground_m must be within [0, 1000]".to_string());
        }
        for lm in &self.landmarks {
            if !lm.lat_deg.is_finite() || !(-90.0..=90.0).contains(&lm.lat_deg) {
                return Err(format!("landmark '{}' has invalid latitude", lm.name));
            }
            if !lm.lon_deg.is_finite() || !(-180.0..=180.0).contains(&lm.lon_deg) {
                return Err(format!("landmark '{}' has invalid longitude", lm.name));
            }
        }
        Ok(())
    }
}

/// Built-in default observer profiles for immediate testing & airport observation decks.
pub fn default_observer_profiles() -> Vec<ObserverProfile> {
    vec![
        ObserverProfile {
            id: "epkk-terrace".to_string(),
            name: "EPKK Krakow Observation Deck".to_string(),
            lat_deg: 50.077702,
            lon_deg: 19.7848,
            elevation_m: 241.0,
            elevation_datum: "MSL_ORTHOMETRIC".to_string(),
            height_above_ground_m: 8.0,
            default_heading_deg: Some(250.0),
            landmarks: vec![
                LandmarkRef {
                    id: "epkk-rwy07".to_string(),
                    name: "EPKK Runway 07 Threshold".to_string(),
                    lat_deg: 50.0756,
                    lon_deg: 19.7667,
                    elevation_m: 240.0,
                    notes: "West threshold of Runway 07/25 (~1.3 km WSW)".to_string(),
                    visible: true,
                },
                LandmarkRef {
                    id: "epkk-rwy25".to_string(),
                    name: "EPKK Runway 25 Threshold".to_string(),
                    lat_deg: 50.0798,
                    lon_deg: 19.8029,
                    elevation_m: 241.0,
                    notes: "East threshold of Runway 07/25 (~1.3 km ENE)".to_string(),
                    visible: true,
                },
                LandmarkRef {
                    id: "krakow-kosciuszko".to_string(),
                    name: "Kosciuszko Mound (Krakow)".to_string(),
                    lat_deg: 50.0549,
                    lon_deg: 19.8933,
                    elevation_m: 326.0,
                    notes: "Prominent hilltop landmark ~8.2 km ESE".to_string(),
                    visible: true,
                },
                LandmarkRef {
                    id: "krakow-pilsudski".to_string(),
                    name: "Kopiec Pilsudskiego (Krakow)".to_string(),
                    lat_deg: 50.0600,
                    lon_deg: 19.8475,
                    elevation_m: 383.0,
                    notes: "Pilsudski Mound in Wolski Forest (Sowiniec, 383 m MSL)".to_string(),
                    visible: true,
                },
            ],
            source: "airport".to_string(),
            updated_utc: "2026-12-14T00:00:00Z".to_string(),
        },
        ObserverProfile {
            id: "egll-myrtle".to_string(),
            name: "EGLL Heathrow Myrtle Avenue".to_string(),
            lat_deg: 51.4648,
            lon_deg: -0.4228,
            elevation_m: 25.0,
            elevation_datum: "MSL_ORTHOMETRIC".to_string(),
            height_above_ground_m: 1.7,
            default_heading_deg: Some(270.0),
            landmarks: vec![
                LandmarkRef {
                    id: "egll-tower".to_string(),
                    name: "Heathrow Control Tower".to_string(),
                    lat_deg: 51.4718,
                    lon_deg: -0.4619,
                    elevation_m: 112.0,
                    notes: "87 m ATC tower ~2.8 km WNW".to_string(),
                    visible: true,
                },
                LandmarkRef {
                    id: "egll-rwy27l".to_string(),
                    name: "Runway 27L Threshold".to_string(),
                    lat_deg: 51.4649,
                    lon_deg: -0.4341,
                    elevation_m: 24.0,
                    notes: "Southern runway approach threshold ~0.8 km W".to_string(),
                    visible: true,
                },
            ],
            source: "airport".to_string(),
            updated_utc: "2026-12-14T00:00:00Z".to_string(),
        },
        ObserverProfile {
            id: "kjfk-t4".to_string(),
            name: "KJFK Terminal 4 Viewing Area".to_string(),
            lat_deg: 40.6437,
            lon_deg: -73.7820,
            elevation_m: 4.0,
            elevation_datum: "MSL_ORTHOMETRIC".to_string(),
            height_above_ground_m: 12.0,
            default_heading_deg: Some(180.0),
            landmarks: vec![
                LandmarkRef {
                    id: "kjfk-tower".to_string(),
                    name: "JFK ATC Tower".to_string(),
                    lat_deg: 40.6413,
                    lon_deg: -73.7781,
                    elevation_m: 102.0,
                    notes: "Central ATC tower ~0.4 km SE".to_string(),
                    visible: true,
                },
                LandmarkRef {
                    id: "kjfk-rwy13r".to_string(),
                    name: "Runway 13R/31L Midpoint".to_string(),
                    lat_deg: 40.6388,
                    lon_deg: -73.7972,
                    elevation_m: 4.0,
                    notes: "Primary bay runway ~1.4 km WSW".to_string(),
                    visible: true,
                },
            ],
            source: "airport".to_string(),
            updated_utc: "2026-12-14T00:00:00Z".to_string(),
        },
    ]
}

/// Canonical normalized live ADS-B observation (provider-agnostic).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveObservation {
    pub icao_hex: String,
    pub callsign: Option<String>,
    pub registration: Option<String>,
    pub aircraft_type: Option<String>,
    pub category: Option<String>,
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub geom_alt_ft: Option<i32>,
    pub baro_alt_ft: Option<i32>,
    pub on_ground: bool,
    pub ground_speed_kt: Option<f64>,
    pub track_deg: Option<f64>,
    pub vertical_rate_fpm: Option<i32>,
    /// Timestamp when the aircraft position was actually observed/measured (UTC epoch ms).
    pub source_observed_ms: i64,
    /// Timestamp when the FlightShadow backend received the upstream payload (UTC epoch ms).
    pub server_received_ms: i64,
    /// Provider identifier (e.g. `"simulated"`, `"replay"`, `"readsb"`, `"adsblol"`).
    pub provider_id: String,
    /// Position validity flag from upstream receiver.
    pub position_valid: bool,
    /// Optional horizontal accuracy radius estimate in meters (e.g. derived from ADS-B NACp).
    pub accuracy_m: Option<f64>,
}

/// Compact historical trail vertex stored in-memory for an active live aircraft.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LiveTrailPoint {
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub alt_m: Option<f64>,
    pub alt_source: AltitudeSource,
    pub observed_ms: i64,
}

/// Active aircraft record maintained in the bounded in-memory registry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveAircraftRecord {
    pub latest: LiveObservation,
    pub alt_m: Option<f64>,
    pub alt_source: AltitudeSource,
    pub trail: VecDeque<LiveTrailPoint>,
    pub update_count: u64,
}

/// Observer-relative azimuth, elevation, and slant/horizontal range.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AzElRange {
    /// True bearing clockwise from North in degrees `[0, 360)`.
    pub azimuth_deg: f64,
    /// Elevation angle above local horizontal plane in degrees `[-90, 90]`.
    pub elevation_deg: f64,
    /// 3D slant distance in meters.
    pub slant_range_m: f64,
    /// Ground/horizontal ENU distance in meters.
    pub horizontal_range_m: f64,
    /// Local ENU vector `[east, north, up]` in meters.
    pub enu_m: [f64; 3],
}

/// Compute local ENU vector and `(azimuth_deg, elevation_deg, slant_range_m)` from observer to target.
/// Reuses double-precision WGS84 -> ECEF -> ENU transformation (preserves Earth curvature).
pub fn compute_az_el_range(
    obs_lat: f64,
    obs_lon: f64,
    obs_alt_m: f64,
    tgt_lat: f64,
    tgt_lon: f64,
    tgt_alt_m: f64,
) -> AzElRange {
    let enu = wgs84_to_enu(tgt_lat, tgt_lon, tgt_alt_m, obs_lat, obs_lon, obs_alt_m);
    enu_to_az_el_range(enu)
}

/// Convert a local ENU `[east, north, up]` vector in meters to `(azimuth_deg, elevation_deg, range)`.
pub fn enu_to_az_el_range(enu: [f64; 3]) -> AzElRange {
    let [e, n, u] = enu;
    let horiz = (e * e + n * n).sqrt();
    let slant = (horiz * horiz + u * u).sqrt();
    let az = e.atan2(n).to_degrees().rem_euclid(360.0);
    let el = if slant > 1e-6 {
        u.atan2(horiz).to_degrees()
    } else {
        0.0
    };
    AzElRange {
        azimuth_deg: az,
        elevation_deg: el,
        slant_range_m: slant,
        horizontal_range_m: horiz,
        enu_m: enu,
    }
}

/// Project a local ENU vector onto a fixed-radius sky dome (e.g. `dome_radius_m = 250.0`)
/// preserving exact observer-relative azimuth and elevation angles.
/// In A-Frame/Three.js right-handed coordinates (`+X = East`, `+Y = Up`, `-Z = North`),
/// returns `[x, y, z]` on the sky dome.
pub fn enu_to_skydome_xyz(enu: [f64; 3], dome_radius_m: f64) -> [f64; 3] {
    let len = (enu[0] * enu[0] + enu[1] * enu[1] + enu[2] * enu[2]).sqrt();
    if len < 1e-6 {
        return [0.0, dome_radius_m, 0.0];
    }
    let scale = dome_radius_m / len;
    // Map ENU (E, N, U) -> Three.js (X=E, Y=U, Z=-N)
    [enu[0] * scale, enu[2] * scale, -enu[1] * scale]
}

/// Result of a landmark sightline true-north calibration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalibrationResult {
    /// True geodetic bearing from observer to landmark in degrees `[0, 360)`.
    pub landmark_true_azimuth_deg: f64,
    /// Expected geometric elevation angle to landmark in degrees.
    pub landmark_true_elevation_deg: f64,
    /// Horizontal distance to landmark in meters.
    pub landmark_distance_m: f64,
    /// XR heading of the captured sightline ray in degrees `[0, 360)` (0 = -Z, 90 = +X).
    pub xr_ray_azimuth_deg: f64,
    /// Yaw offset `Δyaw = θ_true - θ_xr` in degrees `(-180, 180]` to align XR `-Z` to True North.
    pub yaw_offset_deg: f64,
    /// Optional pitch/elevation residual (`true_el - xr_el`) in degrees.
    pub pitch_residual_deg: f64,
    /// Heuristic angular accuracy indicator in degrees (smaller for more distant landmarks).
    pub estimated_accuracy_deg: f64,
}

/// Compute true-north yaw alignment from a known landmark and an XR controller sightline ray
/// in Three.js/WebXR coordinates (`+X = right`, `+Y = up`, `-Z = forward`).
pub fn compute_landmark_calibration(
    observer: &ObserverProfile,
    landmark: &LandmarkRef,
    xr_ray_dir: [f64; 3],
) -> Result<CalibrationResult, String> {
    let [rx, ry, rz] = xr_ray_dir;
    let horiz = (rx * rx + rz * rz).sqrt();
    if horiz < 1e-5 {
        return Err("sightline ray must not be purely vertical".to_string());
    }
    let true_aer = compute_az_el_range(
        observer.lat_deg,
        observer.lon_deg,
        observer.effective_alt_m(),
        landmark.lat_deg,
        landmark.lon_deg,
        landmark.elevation_m,
    );
    if true_aer.horizontal_range_m < 25.0 {
        return Err("landmark is too close (< 25 m) for accurate azimuth calibration".to_string());
    }
    // In Three.js (-Z = forward/north when yaw=0, +X = east):
    // azimuth clockwise from -Z toward +X is atan2(rx, -rz).
    let xr_az = rx.atan2(-rz).to_degrees().rem_euclid(360.0);
    let xr_el = ry.atan2(horiz).to_degrees();

    let mut delta_yaw = (true_aer.azimuth_deg - xr_az).rem_euclid(360.0);
    if delta_yaw > 180.0 {
        delta_yaw -= 360.0;
    }
    let pitch_res = true_aer.elevation_deg - xr_el;
    // Heuristic accuracy: ~1.0 deg pointing error + lateral observer error (5 m) / distance
    let pos_err_deg = (5.0_f64 / true_aer.horizontal_range_m).atan().to_degrees();
    let est_acc = (1.0_f64.hypot(pos_err_deg) * 100.0).round() / 100.0;

    Ok(CalibrationResult {
        landmark_true_azimuth_deg: true_aer.azimuth_deg,
        landmark_true_elevation_deg: true_aer.elevation_deg,
        landmark_distance_m: true_aer.horizontal_range_m,
        xr_ray_azimuth_deg: xr_az,
        yaw_offset_deg: delta_yaw,
        pitch_residual_deg: pitch_res,
        estimated_accuracy_deg: est_acc,
    })
}

/// Resolve canonical altitude in meters and explicit `AltitudeSource`.
/// Prefers valid geometric altitude; falls back to valid barometric altitude marked `BarometricOnly`;
/// never substitutes ground elevation for missing airborne altitude.
pub fn resolve_altitude(
    geom_alt_ft: Option<i32>,
    baro_alt_ft: Option<i32>,
    on_ground: bool,
) -> (Option<f64>, AltitudeSource) {
    if on_ground {
        let alt = geom_alt_ft
            .or(baro_alt_ft)
            .filter(|&a| (LIVE_MIN_ALT_FT..=LIVE_MAX_ALT_FT).contains(&a))
            .map(|a| a as f64 * FEET_TO_METERS);
        return (alt, AltitudeSource::Ground);
    }
    if let Some(g) = geom_alt_ft
        && (LIVE_MIN_ALT_FT..=LIVE_MAX_ALT_FT).contains(&g)
    {
        return (Some(g as f64 * FEET_TO_METERS), AltitudeSource::Geometric);
    }
    if let Some(b) = baro_alt_ft
        && (LIVE_MIN_ALT_FT..=LIVE_MAX_ALT_FT).contains(&b)
    {
        return (
            Some(b as f64 * FEET_TO_METERS),
            AltitudeSource::BarometricOnly,
        );
    }
    (None, AltitudeSource::Unknown)
}

/// Classify freshness tier from observation age in seconds.
pub fn classify_freshness(age_s: f64, cfg: LiveFreshnessConfig) -> FreshnessState {
    let age = age_s.max(0.0);
    if age < cfg.live_max_s {
        FreshnessState::Live
    } else if age <= cfg.predict_max_s {
        FreshnessState::Predicted
    } else if age <= cfg.stale_max_s {
        FreshnessState::Stale
    } else {
        FreshnessState::Expired
    }
}

/// Observer-relative, latency-aware predicted aircraft state delivered to clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectedLiveAircraft {
    pub icao_hex: String,
    pub callsign: Option<String>,
    pub registration: Option<String>,
    pub aircraft_type: Option<String>,
    pub category: Option<String>,
    pub provider_id: String,
    /// Last measured geodetic position.
    pub measured_lat_deg: f64,
    pub measured_lon_deg: f64,
    pub alt_m: Option<f64>,
    pub alt_source: AltitudeSource,
    pub on_ground: bool,
    pub ground_speed_kt: Option<f64>,
    pub track_deg: Option<f64>,
    pub vertical_rate_fpm: Option<i32>,
    /// Timestamps (UTC epoch ms).
    pub source_observed_ms: i64,
    pub server_received_ms: i64,
    /// Freshness and prediction status.
    pub freshness: FreshnessState,
    pub observation_age_s: f64,
    pub prediction_age_s: f64,
    pub is_predicted: bool,
    /// Observer-relative measured ENU & angles.
    pub measured_enu_m: [f64; 3],
    /// Observer-relative predicted (or frozen-at-horizon) ENU & angles.
    pub predicted_enu_m: [f64; 3],
    pub azimuth_deg: f64,
    pub elevation_deg: f64,
    pub slant_range_m: f64,
    pub horizontal_range_m: f64,
    /// Heuristic uncertainty estimates (explicitly NOT statistically calibrated confidence intervals).
    pub estimated_pos_uncertainty_m: f64,
    pub estimated_ang_uncertainty_deg: f64,
    pub uncertainty_note: String,
    /// Recent bounded trail points (included in snapshots; omitted/trimmed in incremental deltas).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub trail: Vec<LiveTrailPoint>,
}

/// Compute observer-relative measured + bounded kinematically predicted state at `now_ms`.
pub fn project_and_predict(
    rec: &LiveAircraftRecord,
    obs_lat: f64,
    obs_lon: f64,
    obs_alt_m: f64,
    now_ms: i64,
    cfg: LiveFreshnessConfig,
    include_trail: bool,
) -> ProjectedLiveAircraft {
    let obs = &rec.latest;
    let raw_age_s = ((now_ms - obs.source_observed_ms) as f64 / 1000.0).max(0.0);
    let freshness = classify_freshness(raw_age_s, cfg);

    // If altitude is missing for an airborne aircraft, we NEVER fabricate ground elevation;
    // we project horizontally at observer altitude only for azimuth display and mark alt_source=Unknown.
    let proj_alt_m = rec.alt_m.unwrap_or(obs_alt_m);
    let measured_enu = wgs84_to_enu(
        obs.lat_deg,
        obs.lon_deg,
        proj_alt_m,
        obs_lat,
        obs_lon,
        obs_alt_m,
    );

    // Bounded kinematic extrapolation: stop strictly at `cfg.predict_max_s`
    let can_extrapolate = !obs.on_ground
        && obs.ground_speed_kt.is_some_and(|s| s.is_finite() && s >= 0.0 && s <= 1200.0)
        && obs.track_deg.is_some_and(|t| t.is_finite());

    let pred_dt = if can_extrapolate && freshness != FreshnessState::Expired {
        raw_age_s.min(cfg.predict_max_s)
    } else {
        0.0
    };

    let (predicted_enu, is_predicted) = if pred_dt > 0.05 {
        let speed_mps = obs.ground_speed_kt.unwrap_or(0.0) * KNOTS_TO_MPS;
        let trk_rad = obs.track_deg.unwrap_or(0.0).to_radians();
        let ve = speed_mps * trk_rad.sin();
        let vn = speed_mps * trk_rad.cos();
        let vu = if rec.alt_m.is_some() {
            obs.vertical_rate_fpm
                .filter(|&v| (-12_000..=12_000).contains(&v))
                .map(|v| v as f64 * FPM_TO_MPS)
                .unwrap_or(0.0)
        } else {
            0.0
        };
        (
            [
                measured_enu[0] + ve * pred_dt,
                measured_enu[1] + vn * pred_dt,
                measured_enu[2] + vu * pred_dt,
            ],
            true,
        )
    } else {
        (measured_enu, false)
    };

    let aer = enu_to_az_el_range(predicted_enu);

    // Heuristic positional uncertainty (explicitly disclosed as non-calibrated estimate):
    // base ADS-B accuracy + lateral turn/accel growth with prediction age + barometric datum margin.
    let base_acc_m = obs.accuracy_m.unwrap_or(45.0).max(15.0);
    let speed_mps = obs.ground_speed_kt.unwrap_or(0.0).clamp(0.0, 600.0) * KNOTS_TO_MPS;
    let kinematic_drift_m = 0.08 * speed_mps * pred_dt + 0.5 * 1.5 * pred_dt * pred_dt;
    let baro_margin_m = match rec.alt_source {
        AltitudeSource::BarometricOnly => 180.0,
        AltitudeSource::Unknown => 500.0,
        _ => 0.0,
    };
    let est_pos_unc_m = (base_acc_m * base_acc_m
        + kinematic_drift_m * kinematic_drift_m
        + baro_margin_m * baro_margin_m)
        .sqrt();
    let est_ang_unc_deg = if aer.slant_range_m > 100.0 {
        (est_pos_unc_m / aer.slant_range_m).atan().to_degrees().clamp(0.1, 15.0)
    } else {
        5.0
    };

    let uncertainty_note = match rec.alt_source {
        AltitudeSource::BarometricOnly => {
            "Heuristic estimate (non-calibrated); barometric altitude only (QNH offset possible)"
                .to_string()
        }
        AltitudeSource::Unknown => {
            "Heuristic estimate (non-calibrated); airborne altitude unavailable (azimuth-only)"
                .to_string()
        }
        _ => "Heuristic estimate (non-calibrated); short-horizon linear extrapolation".to_string(),
    };

    ProjectedLiveAircraft {
        icao_hex: obs.icao_hex.clone(),
        callsign: obs.callsign.clone(),
        registration: obs.registration.clone(),
        aircraft_type: obs.aircraft_type.clone(),
        category: obs.category.clone(),
        provider_id: obs.provider_id.clone(),
        measured_lat_deg: obs.lat_deg,
        measured_lon_deg: obs.lon_deg,
        alt_m: rec.alt_m,
        alt_source: rec.alt_source,
        on_ground: obs.on_ground,
        ground_speed_kt: obs.ground_speed_kt,
        track_deg: obs.track_deg,
        vertical_rate_fpm: obs.vertical_rate_fpm,
        source_observed_ms: obs.source_observed_ms,
        server_received_ms: obs.server_received_ms,
        freshness,
        observation_age_s: (raw_age_s * 100.0).round() / 100.0,
        prediction_age_s: (pred_dt * 100.0).round() / 100.0,
        is_predicted,
        measured_enu_m: measured_enu,
        predicted_enu_m: predicted_enu,
        azimuth_deg: (aer.azimuth_deg * 100.0).round() / 100.0,
        elevation_deg: (aer.elevation_deg * 100.0).round() / 100.0,
        slant_range_m: aer.slant_range_m.round(),
        horizontal_range_m: aer.horizontal_range_m.round(),
        estimated_pos_uncertainty_m: est_pos_unc_m.round(),
        estimated_ang_uncertainty_deg: (est_ang_unc_deg * 100.0).round() / 100.0,
        uncertainty_note,
        trail: if include_trail {
            rec.trail.iter().copied().collect()
        } else {
            Vec::new()
        },
    }
}

/// Statistics produced by ingesting a batch of observations into `LiveAircraftRegistry`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RegistryIngestStats {
    pub accepted: usize,
    pub duplicate: usize,
    pub out_of_order: usize,
    pub invalid: usize,
    pub evicted_capacity: usize,
    pub expired_removed: usize,
    pub updated_icaos: Vec<String>,
    pub removed_icaos: Vec<String>,
}

/// Summary of registry health and memory footprint.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RegistrySummary {
    pub active_aircraft: usize,
    pub live_count: usize,
    pub predicted_count: usize,
    pub stale_count: usize,
    pub total_trail_points: usize,
    pub approx_memory_bytes: usize,
    pub total_expired_pruned: u64,
    pub total_duplicates_ignored: u64,
    pub total_out_of_order_ignored: u64,
    pub total_invalid_rejected: u64,
}

/// Bounded in-memory registry of live aircraft states and bounded recent trails.
pub struct LiveAircraftRegistry {
    records: HashMap<String, LiveAircraftRecord>,
    pub max_aircraft: usize,
    pub max_trail_points: usize,
    pub freshness: LiveFreshnessConfig,
    pub total_expired_pruned: u64,
    pub total_duplicates_ignored: u64,
    pub total_out_of_order_ignored: u64,
    pub total_invalid_rejected: u64,
}

impl LiveAircraftRegistry {
    pub fn new(max_aircraft: usize, max_trail_points: usize, freshness: LiveFreshnessConfig) -> Self {
        Self {
            records: HashMap::new(),
            max_aircraft: max_aircraft.max(16),
            max_trail_points: max_trail_points.max(4),
            freshness,
            total_expired_pruned: 0,
            total_duplicates_ignored: 0,
            total_out_of_order_ignored: 0,
            total_invalid_rejected: 0,
        }
    }

    /// Ingest a batch of normalized observations, rejecting invalid/duplicate/out-of-order
    /// entries and pruning expired aircraft at `now_ms`.
    pub fn ingest_batch(&mut self, batch: Vec<LiveObservation>, now_ms: i64) -> RegistryIngestStats {
        let mut stats = RegistryIngestStats::default();

        for mut obs in batch {
            obs.icao_hex = obs.icao_hex.trim().to_ascii_lowercase();
            if !Self::is_valid_observation(&obs) {
                stats.invalid += 1;
                self.total_invalid_rejected += 1;
                continue;
            }
            // Ignore observations that are already expired upon arrival
            let age_s = ((now_ms - obs.source_observed_ms) as f64 / 1000.0).max(0.0);
            if age_s > self.freshness.stale_max_s {
                stats.expired_removed += 1;
                self.total_expired_pruned += 1;
                continue;
            }

            let (alt_m, alt_source) =
                resolve_altitude(obs.geom_alt_ft, obs.baro_alt_ft, obs.on_ground);
            let trail_pt = LiveTrailPoint {
                lat_deg: obs.lat_deg,
                lon_deg: obs.lon_deg,
                alt_m,
                alt_source,
                observed_ms: obs.source_observed_ms,
            };

            if let Some(existing) = self.records.get_mut(&obs.icao_hex) {
                if obs.source_observed_ms == existing.latest.source_observed_ms {
                    stats.duplicate += 1;
                    self.total_duplicates_ignored += 1;
                    continue;
                }
                if obs.source_observed_ms < existing.latest.source_observed_ms {
                    stats.out_of_order += 1;
                    self.total_out_of_order_ignored += 1;
                    continue;
                }
                // Preserve static metadata if the new message omitted it
                if obs.callsign.is_none() {
                    obs.callsign = existing.latest.callsign.clone();
                }
                if obs.registration.is_none() {
                    obs.registration = existing.latest.registration.clone();
                }
                if obs.aircraft_type.is_none() {
                    obs.aircraft_type = existing.latest.aircraft_type.clone();
                }
                existing.latest = obs.clone();
                existing.alt_m = alt_m;
                existing.alt_source = alt_source;
                existing.update_count += 1;
                existing.trail.push_back(trail_pt);
                while existing.trail.len() > self.max_trail_points {
                    existing.trail.pop_front();
                }
                stats.accepted += 1;
                stats.updated_icaos.push(obs.icao_hex);
            } else {
                // Enforce bounded capacity by evicting the oldest record if full
                if self.records.len() >= self.max_aircraft
                    && let Some(oldest_key) = self
                        .records
                        .iter()
                        .min_by_key(|(_, r)| r.latest.source_observed_ms)
                        .map(|(k, _)| k.clone())
                {
                    self.records.remove(&oldest_key);
                    stats.evicted_capacity += 1;
                    stats.removed_icaos.push(oldest_key);
                }
                let mut trail = VecDeque::with_capacity(self.max_trail_points.min(32));
                trail.push_back(trail_pt);
                let icao = obs.icao_hex.clone();
                self.records.insert(
                    icao.clone(),
                    LiveAircraftRecord {
                        latest: obs,
                        alt_m,
                        alt_source,
                        trail,
                        update_count: 1,
                    },
                );
                stats.accepted += 1;
                stats.updated_icaos.push(icao);
            }
        }

        // Prune expired aircraft automatically
        let stale_max_ms = (self.freshness.stale_max_s * 1000.0) as i64;
        let expired_keys: Vec<String> = self
            .records
            .iter()
            .filter(|(_, r)| now_ms - r.latest.source_observed_ms > stale_max_ms)
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired_keys {
            self.records.remove(&k);
            stats.expired_removed += 1;
            self.total_expired_pruned += 1;
            stats.removed_icaos.push(k);
        }

        stats
    }

    fn is_valid_observation(obs: &LiveObservation) -> bool {
        if obs.icao_hex.is_empty() || obs.icao_hex.len() > 16 || !obs.position_valid {
            return false;
        }
        if !obs.lat_deg.is_finite()
            || !obs.lon_deg.is_finite()
            || !(-90.0..=90.0).contains(&obs.lat_deg)
            || !(-180.0..=180.0).contains(&obs.lon_deg)
        {
            return false;
        }
        // Reject exact (0, 0) null-island garbage
        if obs.lat_deg.abs() < 1e-6 && obs.lon_deg.abs() < 1e-6 {
            return false;
        }
        obs.source_observed_ms > 0
    }

    /// Query all active aircraft within `radius_km` of an observer, projected & predicted at `now_ms`.
    pub fn snapshot_for_observer(
        &self,
        obs_lat: f64,
        obs_lon: f64,
        obs_alt_m: f64,
        radius_km: f64,
        now_ms: i64,
        include_trails: bool,
    ) -> Vec<ProjectedLiveAircraft> {
        let radius_m = radius_km.clamp(1.0, 500.0) * 1000.0;
        let mut out: Vec<ProjectedLiveAircraft> = self
            .records
            .values()
            .filter(|rec| {
                haversine_distance_m(obs_lat, obs_lon, rec.latest.lat_deg, rec.latest.lon_deg)
                    <= radius_m
            })
            .map(|rec| {
                project_and_predict(
                    rec,
                    obs_lat,
                    obs_lon,
                    obs_alt_m,
                    now_ms,
                    self.freshness,
                    include_trails,
                )
            })
            .filter(|p| p.freshness != FreshnessState::Expired)
            .collect();
        out.sort_by(|a, b| {
            a.slant_range_m
                .partial_cmp(&b.slant_range_m)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.icao_hex.cmp(&b.icao_hex))
        });
        out
    }

    /// Look up a single aircraft by ICAO hex.
    pub fn get(&self, icao_hex: &str) -> Option<&LiveAircraftRecord> {
        self.records.get(&icao_hex.trim().to_ascii_lowercase())
    }

    /// Clear all active records (e.g. when switching providers).
    pub fn clear(&mut self) {
        self.records.clear();
    }

    /// Return current freshness counts and approximate memory consumption.
    pub fn summary(&self, now_ms: i64) -> RegistrySummary {
        let mut live_count = 0;
        let mut predicted_count = 0;
        let mut stale_count = 0;
        let mut total_trail_points = 0;
        for rec in self.records.values() {
            let age_s = ((now_ms - rec.latest.source_observed_ms) as f64 / 1000.0).max(0.0);
            match classify_freshness(age_s, self.freshness) {
                FreshnessState::Live => live_count += 1,
                FreshnessState::Predicted => predicted_count += 1,
                FreshnessState::Stale => stale_count += 1,
                FreshnessState::Expired => {}
            }
            total_trail_points += rec.trail.len();
        }
        let approx_memory_bytes = self.records.len() * std::mem::size_of::<LiveAircraftRecord>()
            + total_trail_points * std::mem::size_of::<LiveTrailPoint>()
            + self.records.len() * 128; // String heap estimate
        RegistrySummary {
            active_aircraft: self.records.len(),
            live_count,
            predicted_count,
            stale_count,
            total_trail_points,
            approx_memory_bytes,
            total_expired_pruned: self.total_expired_pruned,
            total_duplicates_ignored: self.total_duplicates_ignored,
            total_out_of_order_ignored: self.total_out_of_order_ignored,
            total_invalid_rejected: self.total_invalid_rejected,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_obs(icao: &str, lat: f64, lon: f64, ts_ms: i64) -> LiveObservation {
        LiveObservation {
            icao_hex: icao.to_string(),
            callsign: Some("LOT123".to_string()),
            registration: Some("SP-LVA".to_string()),
            aircraft_type: Some("B38M".to_string()),
            category: Some("A3".to_string()),
            lat_deg: lat,
            lon_deg: lon,
            geom_alt_ft: Some(10_000),
            baro_alt_ft: Some(9_900),
            on_ground: false,
            ground_speed_kt: Some(250.0),
            track_deg: Some(90.0),
            vertical_rate_fpm: Some(1_000),
            source_observed_ms: ts_ms,
            server_received_ms: ts_ms + 400,
            provider_id: "simulated".to_string(),
            position_valid: true,
            accuracy_m: Some(30.0),
        }
    }

    #[test]
    fn az_el_range_matches_cardinal_directions_and_curvature() {
        // Point directly North of EPKK (~11.1 km north, +1000 m higher)
        let aer_n = compute_az_el_range(50.0, 20.0, 200.0, 50.1, 20.0, 1200.0);
        assert!(
            aer_n.azimuth_deg < 0.2 || aer_n.azimuth_deg > 359.8,
            "expected ~0 deg North, got {}",
            aer_n.azimuth_deg
        );
        assert!(aer_n.elevation_deg > 4.5 && aer_n.elevation_deg < 5.5);

        // Point directly East of EPKK
        let aer_e = compute_az_el_range(50.0, 20.0, 200.0, 50.0, 20.15, 2200.0);
        assert!(
            (aer_e.azimuth_deg - 90.0).abs() < 0.5,
            "expected ~90 deg East, got {}",
            aer_e.azimuth_deg
        );
    }

    #[test]
    fn true_north_landmark_calibration_computes_exact_yaw_offset() {
        let obs = ObserverProfile {
            id: "test".to_string(),
            name: "Test".to_string(),
            lat_deg: 50.0,
            lon_deg: 20.0,
            elevation_m: 200.0,
            elevation_datum: "MSL_ORTHOMETRIC".to_string(),
            height_above_ground_m: 2.0,
            default_heading_deg: None,
            landmarks: vec![],
            source: "manual".to_string(),
            updated_utc: String::new(),
        };
        // Landmark directly East (~90 deg true bearing)
        let lm = LandmarkRef {
            id: "lm-east".to_string(),
            name: "East Tower".to_string(),
            lat_deg: 50.0,
            lon_deg: 20.05,
            elevation_m: 250.0,
            notes: String::new(),
            visible: true,
        };
        // Suppose user aimed XR controller along -Z (XR azimuth = 0 deg) at the East landmark
        let cal = compute_landmark_calibration(&obs, &lm, [0.0, 0.01, -1.0]).unwrap();
        assert!((cal.landmark_true_azimuth_deg - 90.0).abs() < 0.5);
        assert!((cal.yaw_offset_deg - 90.0).abs() < 0.5);

        // Aiming along -X (XR azimuth = 270 deg) at East landmark -> delta_yaw = +180 deg
        let cal2 = compute_landmark_calibration(&obs, &lm, [-1.0, 0.0, 0.0]).unwrap();
        assert!((cal2.yaw_offset_deg.abs() - 180.0).abs() < 0.5);
    }

    #[test]
    fn altitude_resolution_prefers_geometric_and_never_fabricates_missing() {
        let (a1, s1) = resolve_altitude(Some(10_000), Some(9_800), false);
        assert_eq!(s1, AltitudeSource::Geometric);
        assert!((a1.unwrap() - 3048.0).abs() < 0.1);

        let (a2, s2) = resolve_altitude(None, Some(9_800), false);
        assert_eq!(s2, AltitudeSource::BarometricOnly);
        assert!((a2.unwrap() - 9800.0 * FEET_TO_METERS).abs() < 0.1);

        // Missing/invalid airborne altitude MUST remain None / Unknown
        let (a3, s3) = resolve_altitude(None, None, false);
        assert_eq!(s3, AltitudeSource::Unknown);
        assert!(a3.is_none());

        let (a4, s4) = resolve_altitude(Some(99_999), Some(-5_000), false);
        assert_eq!(s4, AltitudeSource::Unknown);
        assert!(a4.is_none());
    }

    #[test]
    fn prediction_extrapolates_accurately_and_stops_at_max_horizon() {
        let cfg = LiveFreshnessConfig::default();
        let t0 = 1_797_280_000_000i64;
        let obs = sample_obs("48ad01", 50.08, 19.78, t0);
        let (alt_m, alt_source) = resolve_altitude(obs.geom_alt_ft, obs.baro_alt_ft, obs.on_ground);
        let rec = LiveAircraftRecord {
            latest: obs,
            alt_m,
            alt_source,
            trail: VecDeque::new(),
            update_count: 1,
        };

        // At +10 s (PREDICTED): 250 kt East = 128.61 m/s -> +1286.1 m East; +1000 fpm = +50.8 m Up
        let p10 = project_and_predict(&rec, 50.0777, 19.7848, 241.0, t0 + 10_000, cfg, false);
        assert_eq!(p10.freshness, FreshnessState::Predicted);
        assert!(p10.is_predicted);
        assert!((p10.predicted_enu_m[0] - p10.measured_enu_m[0] - 1286.11).abs() < 1.0);
        assert!((p10.predicted_enu_m[2] - p10.measured_enu_m[2] - 50.8).abs() < 0.5);

        // At +40 s (STALE): prediction MUST clamp at predict_max_s (15 s)
        let p40 = project_and_predict(&rec, 50.0777, 19.7848, 241.0, t0 + 40_000, cfg, false);
        assert_eq!(p40.freshness, FreshnessState::Stale);
        assert!((p40.prediction_age_s - 15.0).abs() < 1e-6);
        assert!((p40.predicted_enu_m[0] - p40.measured_enu_m[0] - 128.611 * 15.0).abs() < 1.5);
    }

    #[test]
    fn registry_handles_duplicates_out_of_order_invalid_and_expiration() {
        let cfg = LiveFreshnessConfig::default();
        let mut reg = LiveAircraftRegistry::new(16, 4, cfg);
        let t0 = 1_797_280_000_000i64;

        let mut bad_nan = sample_obs("bad001", f64::NAN, 19.78, t0);
        bad_nan.position_valid = true;
        let bad_null_island = sample_obs("bad002", 0.0, 0.0, t0);

        let st1 = reg.ingest_batch(
            vec![
                sample_obs("48ad01", 50.08, 19.78, t0),
                sample_obs("48ad01", 50.08, 19.78, t0), // duplicate
                sample_obs("48ad01", 50.07, 19.77, t0 - 2000), // out-of-order
                bad_nan,
                bad_null_island,
            ],
            t0 + 1000,
        );
        assert_eq!(st1.accepted, 1);
        assert_eq!(st1.duplicate, 1);
        assert_eq!(st1.out_of_order, 1);
        assert_eq!(st1.invalid, 2);

        // Advance past stale_max_s (60 s) -> automatic expiration
        let st2 = reg.ingest_batch(vec![], t0 + 65_000);
        assert_eq!(st2.expired_removed, 1);
        assert_eq!(reg.summary(t0 + 65_000).active_aircraft, 0);
    }

    #[test]
    fn skydome_projection_preserves_unit_direction_and_radius() {
        let xyz = enu_to_skydome_xyz([3000.0, 4000.0, 5000.0], 250.0);
        let r = (xyz[0] * xyz[0] + xyz[1] * xyz[1] + xyz[2] * xyz[2]).sqrt();
        assert!((r - 250.0).abs() < 1e-6);
        assert!(xyz[0] > 0.0); // East -> +X
        assert!(xyz[1] > 0.0); // Up -> +Y
        assert!(xyz[2] < 0.0); // North -> -Z
    }
}
