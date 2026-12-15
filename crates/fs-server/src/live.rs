//! M5 — Live Sky backend: pluggable ADS-B providers, single shared polling hub,
//! bounded in-memory registry, incremental SSE delta distribution, observability
//! metrics, and persistent Observer Location Profiles.

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use fs_core::live::{
    LiveAircraftRegistry, LiveFreshnessConfig, LiveObservation, ObserverProfile,
    ProjectedLiveAircraft, RegistrySummary, default_observer_profiles, project_and_predict,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{RwLock, broadcast};
use tracing::{info, warn};

/// Active polling region shared across connected Live Sky subscribers.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LiveRegion {
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub alt_m: f64,
    pub radius_km: f64,
}

impl Default for LiveRegion {
    fn default() -> Self {
        Self {
            lat_deg: 50.077702,
            lon_deg: 19.7848,
            alt_m: 249.0,
            radius_km: 100.0,
        }
    }
}

/// Provider health & configuration metadata exposed via `/api/v1/live/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderStatus {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub configured: bool,
    pub healthy: bool,
    pub min_poll_interval_ms: u64,
    pub last_poll_utc: Option<String>,
    pub last_latency_ms: Option<f64>,
    pub last_error: Option<String>,
    pub consecutive_errors: u32,
    pub rate_limit_events: u64,
    pub license_note: String,
}

/// Pluggable Live ADS-B provider trait.
pub trait LiveAdsbProvider: Send + Sync {
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    fn kind(&self) -> &'static str;
    fn min_poll_interval_ms(&self) -> u64;
    fn license_note(&self) -> &'static str;
    fn is_configured(&self) -> bool {
        true
    }
    fn fetch_region<'a>(
        &'a self,
        region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>>;
}

// ---------------------------------------------------------------------------
// 1. Deterministic Simulated Provider (Automated Tests, Demos & Benchmarks)
// ---------------------------------------------------------------------------

pub struct SimulatedProvider;

impl LiveAdsbProvider for SimulatedProvider {
    fn id(&self) -> &'static str {
        "simulated"
    }
    fn label(&self) -> &'static str {
        "Deterministic Simulated Sky"
    }
    fn kind(&self) -> &'static str {
        "simulated"
    }
    fn min_poll_interval_ms(&self) -> u64 {
        500
    }
    fn license_note(&self) -> &'static str {
        "Built-in deterministic kinematic generator (CC0-1.0, offline)"
    }

    fn fetch_region<'a>(
        &'a self,
        region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>> {
        Box::pin(async move { Ok(generate_simulated_aircraft(region, now_ms)) })
    }
}

/// Generate a deterministic fleet of 14 aircraft around `region` covering:
/// - climbs, descents, cruises, ground movement,
/// - geometric altitude, barometric-only altitude, missing altitude,
/// - LIVE (<5s), PREDICTED (~8s), and STALE (~22s) observation ages.
pub fn generate_simulated_aircraft(region: LiveRegion, now_ms: i64) -> Vec<LiveObservation> {
    let cos_lat = region.lat_deg.to_radians().cos().abs().max(0.15);
    let m_per_deg_lat = 111_132.0;
    let m_per_deg_lon = 111_320.0 * cos_lat;

    struct Spec {
        icao: &'static str,
        callsign: &'static str,
        reg: &'static str,
        atype: &'static str,
        az0_deg: f64,
        range_km: f64,
        track_deg: f64,
        gs_kt: f64,
        geom_ft: Option<i32>,
        baro_ft: Option<i32>,
        vrate: i32,
        on_ground: bool,
        delay_ms: i64,
    }

    let specs = [
        Spec { icao: "48ad01", callsign: "LOT3921", reg: "SP-LVA", atype: "B38M", az0_deg: 25.0, range_km: 12.0, track_deg: 72.0, gs_kt: 245.0, geom_ft: Some(8_400), baro_ft: Some(8_250), vrate: 1_850, on_ground: false, delay_ms: 1_200 },
        Spec { icao: "4ca812", callsign: "RYR4102", reg: "EI-HGL", atype: "B38M", az0_deg: 248.0, range_km: 15.0, track_deg: 68.0, gs_kt: 185.0, geom_ft: Some(4_200), baro_ft: Some(4_100), vrate: -950, on_ground: false, delay_ms: 1_400 },
        Spec { icao: "3c6444", callsign: "DLH1364", reg: "D-AIND", atype: "A20N", az0_deg: 310.0, range_km: 24.0, track_deg: 125.0, gs_kt: 310.0, geom_ft: Some(14_600), baro_ft: Some(14_400), vrate: -1_200, on_ground: false, delay_ms: 1_800 },
        Spec { icao: "4071a9", callsign: "BAW872", reg: "G-EUUY", atype: "A320", az0_deg: 345.0, range_km: 38.0, track_deg: 108.0, gs_kt: 435.0, geom_ft: Some(33_200), baro_ft: Some(33_000), vrate: 0, on_ground: false, delay_ms: 2_100 },
        Spec { icao: "4b1801", callsign: "SWR1376", reg: "HB-JDC", atype: "A20N", az0_deg: 195.0, range_km: 28.0, track_deg: 18.0, gs_kt: 390.0, geom_ft: Some(26_400), baro_ft: Some(26_200), vrate: 600, on_ground: false, delay_ms: 1_600 },
        Spec { icao: "4851b2", callsign: "KLM1995", reg: "PH-BXA", atype: "B738", az0_deg: 62.0, range_km: 19.0, track_deg: 285.0, gs_kt: 295.0, geom_ft: Some(11_800), baro_ft: Some(11_650), vrate: -700, on_ground: false, delay_ms: 2_500 },
        Spec { icao: "471f08", callsign: "WZZ5014", reg: "HA-LZN", atype: "A21N", az0_deg: 140.0, range_km: 32.0, track_deg: 325.0, gs_kt: 410.0, geom_ft: Some(29_500), baro_ft: Some(29_200), vrate: 0, on_ground: false, delay_ms: 1_900 },
        Spec { icao: "394a11", callsign: "AFR1146", reg: "F-GKXS", atype: "A320", az0_deg: 280.0, range_km: 48.0, track_deg: 95.0, gs_kt: 455.0, geom_ft: Some(37_100), baro_ft: Some(36_900), vrate: 0, on_ground: false, delay_ms: 2_000 },
        // Barometric-only aircraft (geom_alt_ft = None) to test BARO EST disclosure
        Spec { icao: "4409c3", callsign: "AUA597", reg: "OE-LBM", atype: "A320", az0_deg: 215.0, range_km: 22.0, track_deg: 38.0, gs_kt: 320.0, geom_ft: None, baro_ft: Some(16_500), vrate: 1_100, on_ground: false, delay_ms: 2_200 },
        // PREDICTED tier aircraft (~8.5 s observation age)
        Spec { icao: "4bb144", callsign: "THY1765", reg: "TC-JSM", atype: "A321", az0_deg: 118.0, range_km: 35.0, track_deg: 302.0, gs_kt: 440.0, geom_ft: Some(35_400), baro_ft: Some(35_200), vrate: 0, on_ground: false, delay_ms: 8_500 },
        // STALE tier aircraft (~22 s observation age, freezes prediction at 15 s)
        Spec { icao: "502c88", callsign: "BTI462", reg: "YL-AAX", atype: "BCS3", az0_deg: 12.0, range_km: 42.0, track_deg: 192.0, gs_kt: 415.0, geom_ft: Some(31_000), baro_ft: Some(30_800), vrate: -400, on_ground: false, delay_ms: 22_000 },
        // Missing airborne altitude (geom=None, baro=None) — MUST never fabricate ground elevation
        Spec { icao: "4892ff", callsign: "SPKRA", reg: "SP-KRA", atype: "C172", az0_deg: 88.0, range_km: 9.0, track_deg: 165.0, gs_kt: 105.0, geom_ft: None, baro_ft: None, vrate: 0, on_ground: false, delay_ms: 1_500 },
        // Ground taxiing aircraft
        Spec { icao: "48ad99", callsign: "LOT3902", reg: "SP-LNB", atype: "E195", az0_deg: 255.0, range_km: 0.6, track_deg: 70.0, gs_kt: 14.0, geom_ft: Some(790), baro_ft: Some(790), vrate: 0, on_ground: true, delay_ms: 1_000 },
        // High-altitude wide-body overhead
        Spec { icao: "8963e1", callsign: "UAE180", reg: "A6-EUN", atype: "A388", az0_deg: 330.0, range_km: 18.0, track_deg: 138.0, gs_kt: 495.0, geom_ft: Some(39_200), baro_ft: Some(39_000), vrate: 0, on_ground: false, delay_ms: 1_300 },
    ];

    let max_r_m = region.radius_km.clamp(5.0, 500.0) * 1000.0;
    let mut out = Vec::with_capacity(specs.len());
    for (idx, sp) in specs.iter().enumerate() {
        let obs_ms = now_ms - sp.delay_ms;
        let obs_t_s = (obs_ms as f64 / 1000.0) % 86_400.0;
        // Orbit at the EXACT physical angular velocity corresponding to `sp.gs_kt`
        // so client-side 60/90 Hz kinematic dead-reckoning is 100% continuous between polls!
        let r_m = (sp.range_km * 1000.0).min(max_r_m * 0.85).max(400.0);
        let speed_mps = sp.gs_kt * fs_core::live::KNOTS_TO_MPS;
        let dir_sign = if idx % 2 == 0 { 1.0 } else { -1.0 };
        let omega_rad_s = (speed_mps / r_m) * dir_sign;
        let az = sp.az0_deg.to_radians() + omega_rad_s * obs_t_s;
        let east_m = r_m * az.sin();
        let north_m = r_m * az.cos();
        let lat = region.lat_deg + north_m / m_per_deg_lat;
        let lon = region.lon_deg + east_m / m_per_deg_lon;
        let dyn_track = (az.to_degrees() + if dir_sign > 0.0 { 90.0 } else { 270.0 }).rem_euclid(360.0);

        out.push(LiveObservation {
            icao_hex: sp.icao.to_string(),
            callsign: Some(sp.callsign.to_string()),
            registration: Some(sp.reg.to_string()),
            aircraft_type: Some(sp.atype.to_string()),
            category: Some(if sp.on_ground { "A1" } else { "A3" }.to_string()),
            lat_deg: lat,
            lon_deg: lon,
            geom_alt_ft: sp.geom_ft,
            baro_alt_ft: sp.baro_ft,
            on_ground: sp.on_ground,
            ground_speed_kt: Some(sp.gs_kt),
            track_deg: Some(if sp.on_ground { sp.track_deg } else { dyn_track }),
            vertical_rate_fpm: Some(sp.vrate),
            source_observed_ms: obs_ms,
            server_received_ms: now_ms,
            provider_id: "simulated".to_string(),
            position_valid: true,
            accuracy_m: Some(30.0),
        });
    }
    out
}

// ---------------------------------------------------------------------------
// 2. Recorded Live-Feed Replay Provider (Reproducible Integration Tests)
// ---------------------------------------------------------------------------

pub struct RecordedReplayProvider {
    frames: Vec<Vec<LiveObservation>>,
    cursor: AtomicUsize,
}

impl RecordedReplayProvider {
    pub fn from_path_or_builtin(path: Option<&Path>) -> Self {
        if let Some(p) = path
            && let Ok(text) = std::fs::read_to_string(p)
            && let Ok(frames) = serde_json::from_str::<Vec<Vec<LiveObservation>>>(&text)
            && !frames.is_empty()
        {
            return Self {
                frames,
                cursor: AtomicUsize::new(0),
            };
        }
        // Deterministic built-in 20-frame replay around EPKK (50.0777, 19.7848)
        let base_t = 1_797_280_000_000i64;
        let region = LiveRegion::default();
        let frames = (0..20)
            .map(|i| {
                let mut obs = generate_simulated_aircraft(region, base_t + i * 2_000);
                for o in &mut obs {
                    o.provider_id = "replay".to_string();
                }
                obs
            })
            .collect();
        Self {
            frames,
            cursor: AtomicUsize::new(0),
        }
    }
}

impl LiveAdsbProvider for RecordedReplayProvider {
    fn id(&self) -> &'static str {
        "replay"
    }
    fn label(&self) -> &'static str {
        "Recorded Live-Feed Replay"
    }
    fn kind(&self) -> &'static str {
        "replay"
    }
    fn min_poll_interval_ms(&self) -> u64 {
        500
    }
    fn license_note(&self) -> &'static str {
        "Deterministic recorded ADS-B fixture replay for reproducible tests"
    }

    fn fetch_region<'a>(
        &'a self,
        _region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>> {
        Box::pin(async move {
            let idx = self.cursor.fetch_add(1, Ordering::Relaxed) % self.frames.len();
            let frame = &self.frames[idx];
            // Preserve each record's original latency offset `(server_received_ms - source_observed_ms)`
            let shifted = frame
                .iter()
                .map(|o| {
                    let lag = (o.server_received_ms - o.source_observed_ms).clamp(0, 55_000);
                    let mut c = o.clone();
                    c.source_observed_ms = now_ms - lag;
                    c.server_received_ms = now_ms;
                    c.provider_id = "replay".to_string();
                    c
                })
                .collect();
            Ok(shifted)
        })
    }
}

// ---------------------------------------------------------------------------
// 3. Local readsb / tar1090 Receiver Provider (`aircraft.json`)
// ---------------------------------------------------------------------------

pub struct ReadsbProvider {
    url: Option<String>,
    http: reqwest::Client,
}

impl ReadsbProvider {
    pub fn new(url: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .user_agent("FlightShadow/0.1 (LiveSky)")
            .build()
            .unwrap_or_default();
        Self { url, http }
    }
}

impl LiveAdsbProvider for ReadsbProvider {
    fn id(&self) -> &'static str {
        "readsb"
    }
    fn label(&self) -> &'static str {
        "Local readsb / tar1090 Receiver"
    }
    fn kind(&self) -> &'static str {
        "local_sdr"
    }
    fn min_poll_interval_ms(&self) -> u64 {
        1_000
    }
    fn license_note(&self) -> &'static str {
        "User-operated local SDR receiver (readsb / tar1090 aircraft.json)"
    }
    fn is_configured(&self) -> bool {
        self.url.as_ref().is_some_and(|u| !u.trim().is_empty())
    }

    fn fetch_region<'a>(
        &'a self,
        _region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>> {
        Box::pin(async move {
            let url = self
                .url
                .as_deref()
                .filter(|u| !u.trim().is_empty())
                .ok_or_else(|| anyhow!("FS_READSB_URL is not configured"))?;
            let resp = self
                .http
                .get(url)
                .send()
                .await
                .context("poll readsb aircraft.json")?;
            let status = resp.status();
            if !status.is_success() {
                return Err(anyhow!("readsb HTTP {status}"));
            }
            let json: Value = resp.json().await.context("parse readsb JSON")?;
            Ok(normalize_readsb_payload(&json, "readsb", now_ms))
        })
    }
}

// ---------------------------------------------------------------------------
// 4. Public Community Remote Provider: ADSB.lol v2 REST API
// ---------------------------------------------------------------------------

pub struct AdsbLolProvider {
    base_url: String,
    http: reqwest::Client,
}

impl AdsbLolProvider {
    pub fn new(base_url: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("FlightShadow/0.1 (LiveSky; non-commercial observational)")
            .build()
            .unwrap_or_default();
        Self {
            base_url: base_url
                .filter(|u| !u.trim().is_empty())
                .unwrap_or_else(|| "https://api.adsb.lol/v2".to_string()),
            http,
        }
    }
}

impl LiveAdsbProvider for AdsbLolProvider {
    fn id(&self) -> &'static str {
        "adsblol"
    }
    fn label(&self) -> &'static str {
        "ADSB.lol Community Live Feed"
    }
    fn kind(&self) -> &'static str {
        "remote_api"
    }
    fn min_poll_interval_ms(&self) -> u64 {
        5_000
    }
    fn license_note(&self) -> &'static str {
        "ADSB.lol public community API (ODbL / non-commercial observational use; rate-limited)"
    }

    fn fetch_region<'a>(
        &'a self,
        region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>> {
        Box::pin(async move {
            // ADSB.lol `/v2/point/{lat}/{lon}/{dist_nm}` accepts up to 250 NM (~463 km)
            let dist_nm = (region.radius_km / 1.852).clamp(5.0, 250.0).round() as u32;
            let url = format!(
                "{}/point/{:.4}/{:.4}/{}",
                self.base_url.trim_end_matches('/'),
                region.lat_deg,
                region.lon_deg,
                dist_nm
            );
            let resp = self
                .http
                .get(&url)
                .send()
                .await
                .context("poll ADSB.lol v2 point endpoint")?;
            let status = resp.status();
            if status.as_u16() == 429 {
                // Automatic failover to opendata.adsb.fi when ADSB.lol hits its 500/day IP quota
                let fi_url = format!(
                    "https://opendata.adsb.fi/api/v2/lat/{:.4}/lon/{:.4}/dist/{}",
                    region.lat_deg, region.lon_deg, dist_nm
                );
                let fi_resp = self
                    .http
                    .get(&fi_url)
                    .send()
                    .await
                    .context("failover poll adsb.fi v2 endpoint")?;
                if !fi_resp.status().is_success() {
                    return Err(anyhow!(
                        "RATE_LIMIT: ADSB.lol 429 and adsb.fi failover HTTP {}",
                        fi_resp.status()
                    ));
                }
                let fi_json: Value = fi_resp.json().await.context("parse adsb.fi failover JSON")?;
                return Ok(normalize_readsb_payload(&fi_json, "adsbfi", now_ms));
            }
            if !status.is_success() {
                return Err(anyhow!("ADSB.lol HTTP {status}"));
            }
            let json: Value = resp.json().await.context("parse ADSB.lol JSON")?;
            Ok(normalize_readsb_payload(&json, "adsblol", now_ms))
        })
    }
}

/// Public remote ADS-B provider using adsb.fi OpenData v2 (`https://opendata.adsb.fi/api/v2`).
pub struct AdsbFiProvider {
    base_url: String,
    http: reqwest::Client,
}

impl AdsbFiProvider {
    pub fn new(base_url: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("FlightShadow/0.1 (LiveSky M5; respectful polling)")
            .build()
            .unwrap_or_default();
        Self {
            base_url: base_url.unwrap_or_else(|| "https://opendata.adsb.fi/api/v2".to_string()),
            http,
        }
    }
}

impl LiveAdsbProvider for AdsbFiProvider {
    fn id(&self) -> &'static str {
        "adsbfi"
    }
    fn label(&self) -> &'static str {
        "adsb.fi OpenData v2"
    }
    fn kind(&self) -> &'static str {
        "remote_api"
    }
    fn min_poll_interval_ms(&self) -> u64 {
        3_000
    }
    fn license_note(&self) -> &'static str {
        "adsb.fi OpenData v2 (community open ADS-B; 1 req/s rate limit)"
    }

    fn fetch_region<'a>(
        &'a self,
        region: LiveRegion,
        now_ms: i64,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<LiveObservation>>> + Send + 'a>> {
        Box::pin(async move {
            let dist_nm = (region.radius_km / 1.852).clamp(5.0, 250.0).round() as u32;
            let url = format!(
                "{}/lat/{:.4}/lon/{:.4}/dist/{}",
                self.base_url.trim_end_matches('/'),
                region.lat_deg,
                region.lon_deg,
                dist_nm
            );
            let resp = self
                .http
                .get(&url)
                .send()
                .await
                .context("poll adsb.fi v2 endpoint")?;
            let status = resp.status();
            if status.as_u16() == 429 {
                return Err(anyhow!("RATE_LIMIT: adsb.fi returned HTTP 429"));
            }
            if !status.is_success() {
                return Err(anyhow!("adsb.fi HTTP {status}"));
            }
            let json: Value = resp.json().await.context("parse adsb.fi JSON")?;
            Ok(normalize_readsb_payload(&json, "adsbfi", now_ms))
        })
    }
}

/// Normalize readsb / tar1090 / ADSB.lol JSON (`{ "now": ..., "aircraft": [...] }` or `{ "ac": [...] }`)
/// into FlightShadow's canonical `LiveObservation` records.
pub fn normalize_readsb_payload(
    root: &Value,
    provider_id: &str,
    server_received_ms: i64,
) -> Vec<LiveObservation> {
    let feed_now_ms = root
        .get("now")
        .and_then(|v| v.as_f64())
        .map(|s| {
            // ADSB.lol returns milliseconds (~1.7e12); readsb returns seconds (~1.7e9)
            if s > 1e11 {
                s.round() as i64
            } else {
                (s * 1000.0).round() as i64
            }
        })
        .unwrap_or(server_received_ms);

    let list = root
        .get("aircraft")
        .or_else(|| root.get("ac"))
        .and_then(|v| v.as_array());
    let Some(arr) = list else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(hex) = item.get("hex").and_then(|v| v.as_str()) else {
            continue;
        };
        let icao_hex = hex.trim().trim_start_matches('~').to_ascii_lowercase();
        let (Some(lat), Some(lon)) = (
            item.get("lat").and_then(|v| v.as_f64()),
            item.get("lon").and_then(|v| v.as_f64()),
        ) else {
            continue;
        };

        let mut on_ground = false;
        let baro_alt_ft = match item.get("alt_baro") {
            Some(Value::String(s)) if s.eq_ignore_ascii_case("ground") => {
                on_ground = true;
                None
            }
            Some(Value::Number(n)) => n.as_f64().map(|v| v.round() as i32),
            _ => None,
        };
        let geom_alt_ft = item
            .get("alt_geom")
            .and_then(|v| v.as_f64())
            .map(|v| v.round() as i32);

        let seen_pos_s = item
            .get("seen_pos")
            .or_else(|| item.get("seen"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0)
            .clamp(0.0, 300.0);
        let source_observed_ms = feed_now_ms - (seen_pos_s * 1000.0).round() as i64;

        let callsign = item
            .get("flight")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let registration = item
            .get("r")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let aircraft_type = item
            .get("t")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let category = item
            .get("category")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let ground_speed_kt = item.get("gs").and_then(|v| v.as_f64());
        let track_deg = item.get("track").and_then(|v| v.as_f64());
        let vertical_rate_fpm = item
            .get("geom_rate")
            .or_else(|| item.get("baro_rate"))
            .and_then(|v| v.as_f64())
            .map(|v| v.round() as i32);

        // Approximate horizontal accuracy radius (meters) from ADS-B NACp
        let accuracy_m = item.get("nac_p").and_then(|v| v.as_u64()).map(|n| match n {
            11 => 3.0,
            10 => 10.0,
            9 => 30.0,
            8 => 92.6,
            7 => 185.2,
            6 => 555.6,
            _ => 926.0,
        });

        out.push(LiveObservation {
            icao_hex,
            callsign,
            registration,
            aircraft_type,
            category,
            lat_deg: lat,
            lon_deg: lon,
            geom_alt_ft,
            baro_alt_ft,
            on_ground,
            ground_speed_kt,
            track_deg,
            vertical_rate_fpm,
            source_observed_ms,
            server_received_ms,
            provider_id: provider_id.to_string(),
            position_valid: true,
            accuracy_m,
        });
    }
    out
}

// ---------------------------------------------------------------------------
// Persistent Observer Location Profile Store (JSON on Disk)
// ---------------------------------------------------------------------------

pub struct ObserverProfileStore {
    path: PathBuf,
    profiles: RwLock<Vec<ObserverProfile>>,
}

impl ObserverProfileStore {
    pub fn open(path: PathBuf) -> Self {
        let loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<ObserverProfile>>(&s).ok())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(default_observer_profiles);
        let store = Self {
            path,
            profiles: RwLock::new(loaded),
        };
        store
    }

    pub async fn list(&self) -> Vec<ObserverProfile> {
        self.profiles.read().await.clone()
    }

    pub async fn upsert(&self, mut profile: ObserverProfile) -> Result<ObserverProfile> {
        profile.validate().map_err(|e| anyhow!(e))?;
        profile.updated_utc = Utc::now().to_rfc3339();
        let mut guard = self.profiles.write().await;
        if let Some(existing) = guard.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile.clone();
        } else {
            guard.push(profile.clone());
        }
        self.persist_locked(&guard)?;
        Ok(profile)
    }

    pub async fn delete(&self, id: &str) -> Result<bool> {
        let mut guard = self.profiles.write().await;
        let before = guard.len();
        guard.retain(|p| p.id != id);
        let removed = guard.len() != before;
        if removed {
            self.persist_locked(&guard)?;
        }
        Ok(removed)
    }

    pub async fn import_all(&self, incoming: Vec<ObserverProfile>) -> Result<usize> {
        for p in &incoming {
            p.validate().map_err(|e| anyhow!(e))?;
        }
        let mut guard = self.profiles.write().await;
        let now_s = Utc::now().to_rfc3339();
        let mut count = 0;
        for mut p in incoming {
            p.updated_utc = now_s.clone();
            if let Some(ex) = guard.iter_mut().find(|e| e.id == p.id) {
                *ex = p;
            } else {
                guard.push(p);
            }
            count += 1;
        }
        self.persist_locked(&guard)?;
        Ok(count)
    }

    fn persist_locked(&self, profiles: &[ObserverProfile]) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).context("create observer profiles dir")?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(profiles)?;
        std::fs::write(&tmp, bytes).context("write observer profiles temp file")?;
        std::fs::rename(&tmp, &self.path).context("commit observer profiles file")?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Shared Live Sky Hub (Single Polling Loop + Bounded Registry + SSE Bus)
// ---------------------------------------------------------------------------

/// Incremental SSE event broadcast by `LiveSkyHub`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveDeltaEvent {
    pub seq: u64,
    pub provider_id: String,
    pub server_delivered_ms: i64,
    pub updated_icaos: Vec<String>,
    pub removed_icaos: Vec<String>,
    pub poll_latency_ms: f64,
    pub normalize_latency_ms: f64,
}

/// Complete Live Sky observability metrics snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveSkyMetrics {
    pub active_provider: String,
    pub poll_interval_ms: u64,
    pub connected_sse_clients: usize,
    pub total_polls: u64,
    pub total_upstream_errors: u64,
    pub total_rate_limit_events: u64,
    pub upstream_latency_ms_p50: f64,
    pub upstream_latency_ms_p95: f64,
    pub normalize_latency_ms_avg: f64,
    pub registry: RegistrySummary,
    pub providers: Vec<ProviderStatus>,
    pub region: LiveRegion,
    pub safety_disclaimer: String,
}

struct ProviderState {
    provider: Arc<dyn LiveAdsbProvider>,
    healthy: bool,
    last_poll_utc: Option<String>,
    last_latency_ms: Option<f64>,
    last_error: Option<String>,
    consecutive_errors: u32,
    rate_limit_events: u64,
    backoff_until: Option<Instant>,
}

struct MetricsRing {
    upstream_ms: VecDeque<f64>,
    normalize_ms: VecDeque<f64>,
}

impl MetricsRing {
    fn new() -> Self {
        Self {
            upstream_ms: VecDeque::with_capacity(128),
            normalize_ms: VecDeque::with_capacity(128),
        }
    }
    fn push(q: &mut VecDeque<f64>, val: f64) {
        if q.len() >= 120 {
            q.pop_front();
        }
        q.push_back(val);
    }
    fn pct(q: &VecDeque<f64>, p: f64) -> f64 {
        if q.is_empty() {
            return 0.0;
        }
        let mut s: Vec<f64> = q.iter().copied().collect();
        s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let idx = (((s.len() - 1) as f64) * p).round() as usize;
        (s[idx.min(s.len() - 1)] * 100.0).round() / 100.0
    }
}

/// Cached flight route lookup result (`origin -> destination` + human-readable aircraft type).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveRouteInfo {
    pub callsign: String,
    pub origin_icao: Option<String>,
    pub destination_icao: Option<String>,
    pub route_codes: Option<String>,
    pub aircraft_type_code: Option<String>,
    pub aircraft_type_name: Option<String>,
    pub source: String,
}

/// Map common ICAO aircraft type designators to readable model names.
pub fn lookup_aircraft_type_name(code: Option<&str>) -> Option<String> {
    let c = code?.trim().to_ascii_uppercase();
    let name = match c.as_str() {
        "B38M" => "Boeing 737 MAX 8",
        "B39M" => "Boeing 737 MAX 9",
        "B738" => "Boeing 737-800",
        "B737" => "Boeing 737-700",
        "B739" => "Boeing 737-900",
        "B752" => "Boeing 757-200",
        "B763" => "Boeing 767-300",
        "B77W" => "Boeing 777-300ER",
        "B77L" => "Boeing 777-200LR",
        "B788" => "Boeing 787-8 Dreamliner",
        "B789" => "Boeing 787-9 Dreamliner",
        "B78X" => "Boeing 787-10 Dreamliner",
        "B744" => "Boeing 747-400",
        "B748" => "Boeing 747-8",
        "A319" => "Airbus A319",
        "A320" => "Airbus A320",
        "A20N" => "Airbus A320neo",
        "A321" => "Airbus A321",
        "A21N" => "Airbus A321neo",
        "A332" => "Airbus A330-200",
        "A333" => "Airbus A330-300",
        "A339" => "Airbus A330-900neo",
        "A359" => "Airbus A350-900",
        "A35K" => "Airbus A350-1000",
        "A388" => "Airbus A380-800",
        "BCS1" => "Airbus A220-100",
        "BCS3" => "Airbus A220-300",
        "E170" => "Embraer E170",
        "E75S" | "E75L" => "Embraer E175",
        "E190" => "Embraer E190",
        "E195" => "Embraer E195",
        "E295" => "Embraer E195-E2",
        "CRJ9" => "Bombardier CRJ-900",
        "DH8D" => "De Havilland Dash 8-Q400",
        "AT72" | "AT76" => "ATR 72-600",
        "C172" => "Cessna 172 Skyhawk",
        "C56X" => "Cessna Citation Excel",
        "PC12" => "Pilatus PC-12",
        "GLEX" => "Bombardier Global Express",
        "GLF6" => "Gulfstream G650",
        _ => return None,
    };
    Some(name.to_string())
}

struct CachedRoute {
    info: LiveRouteInfo,
    fetched_at: Instant,
}

pub struct LiveSkyHub {
    providers: RwLock<Vec<ProviderState>>,
    active_provider_id: RwLock<String>,
    region: RwLock<LiveRegion>,
    poll_interval_ms: AtomicU64,
    registry: RwLock<LiveAircraftRegistry>,
    metrics_ring: RwLock<MetricsRing>,
    route_cache: RwLock<std::collections::HashMap<String, CachedRoute>>,
    route_http: reqwest::Client,
    tx: broadcast::Sender<LiveDeltaEvent>,
    seq: AtomicU64,
    pub connected_clients: AtomicUsize,
    total_polls: AtomicU64,
    total_errors: AtomicU64,
    total_rate_limits: AtomicU64,
    pub profiles: Arc<ObserverProfileStore>,
}

impl LiveSkyHub {
    pub fn new(
        default_provider: String,
        poll_interval_ms: u64,
        readsb_url: Option<String>,
        adsblol_url: Option<String>,
        replay_path: Option<PathBuf>,
        profiles_path: PathBuf,
    ) -> Arc<Self> {
        let providers: Vec<ProviderState> = vec![
            Arc::new(SimulatedProvider) as Arc<dyn LiveAdsbProvider>,
            Arc::new(RecordedReplayProvider::from_path_or_builtin(replay_path.as_deref())),
            Arc::new(ReadsbProvider::new(readsb_url)),
            Arc::new(AdsbFiProvider::new(None)),
            Arc::new(AdsbLolProvider::new(adsblol_url)),
        ]
        .into_iter()
        .map(|provider| ProviderState {
            provider,
            healthy: true,
            last_poll_utc: None,
            last_latency_ms: None,
            last_error: None,
            consecutive_errors: 0,
            rate_limit_events: 0,
            backoff_until: None,
        })
        .collect();

        let (tx, _) = broadcast::channel(128);
        let active = if ["simulated", "replay", "readsb", "adsbfi", "adsblol"].contains(&default_provider.as_str()) {
            default_provider
        } else {
            "simulated".to_string()
        };

        let hub = Arc::new(Self {
            providers: RwLock::new(providers),
            active_provider_id: RwLock::new(active),
            region: RwLock::new(LiveRegion::default()),
            poll_interval_ms: AtomicU64::new(poll_interval_ms.clamp(500, 30_000)),
            registry: RwLock::new(LiveAircraftRegistry::new(
                4_000,
                120,
                LiveFreshnessConfig::default(),
            )),
            metrics_ring: RwLock::new(MetricsRing::new()),
            route_cache: RwLock::new(std::collections::HashMap::new()),
            route_http: reqwest::Client::builder()
                .timeout(Duration::from_secs(4))
                .user_agent("FlightShadow/0.1 (LiveSky Route Lookup)")
                .build()
                .unwrap_or_default(),
            tx,
            seq: AtomicU64::new(0),
            connected_clients: AtomicUsize::new(0),
            total_polls: AtomicU64::new(0),
            total_errors: AtomicU64::new(0),
            total_rate_limits: AtomicU64::new(0),
            profiles: Arc::new(ObserverProfileStore::open(profiles_path)),
        });

        // Spawn single shared background polling loop (never per browser!)
        let hub_bg = Arc::clone(&hub);
        tokio::spawn(async move {
            hub_bg.run_polling_loop().await;
        });

        hub
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LiveDeltaEvent> {
        self.tx.subscribe()
    }

    pub async fn set_region(&self, region: LiveRegion) {
        let mut r = self.region.write().await;
        *r = LiveRegion {
            lat_deg: region.lat_deg.clamp(-90.0, 90.0),
            lon_deg: region.lon_deg.clamp(-180.0, 180.0),
            alt_m: region.alt_m.clamp(-500.0, 9000.0),
            radius_km: region.radius_km.clamp(5.0, 450.0),
        };
    }

    pub async fn switch_provider(&self, provider_id: &str, poll_ms: Option<u64>) -> Result<()> {
        let valid = {
            let guard = self.providers.read().await;
            guard.iter().any(|p| p.provider.id() == provider_id)
        };
        if !valid {
            return Err(anyhow!(
                "unknown provider '{provider_id}'; expected one of simulated, replay, readsb, adsbfi, adsblol"
            ));
        }
        {
            let mut active = self.active_provider_id.write().await;
            if *active != provider_id {
                *active = provider_id.to_string();
                self.registry.write().await.clear();
            }
        }
        if let Some(ms) = poll_ms {
            self.poll_interval_ms
                .store(ms.clamp(500, 30_000), Ordering::Relaxed);
        }
        // Trigger an immediate poll so callers see data right away
        let _ = self.poll_once().await;
        Ok(())
    }

    /// Execute one deduplicated upstream poll cycle and broadcast incremental delta.
    pub async fn poll_once(&self) -> Result<LiveDeltaEvent> {
        let active_id = self.active_provider_id.read().await.clone();
        let region = *self.region.read().await;

        let (provider, skip_backoff) = {
            let guard = self.providers.read().await;
            let ps = guard
                .iter()
                .find(|p| p.provider.id() == active_id)
                .ok_or_else(|| anyhow!("active provider missing"))?;
            let in_backoff = ps
                .backoff_until
                .is_some_and(|until| Instant::now() < until);
            (Arc::clone(&ps.provider), in_backoff)
        };

        if skip_backoff {
            return Err(anyhow!("provider '{active_id}' is in retry backoff"));
        }

        let t_fetch = Instant::now();
        let now_ms = Utc::now().timestamp_millis();
        let fetch_res = provider.fetch_region(region, now_ms).await;
        let fetch_ms = t_fetch.elapsed().as_secs_f64() * 1000.0;
        self.total_polls.fetch_add(1, Ordering::Relaxed);

        match fetch_res {
            Ok(obs) => {
                let t_norm = Instant::now();
                let ingest_stats = {
                    let mut reg = self.registry.write().await;
                    reg.ingest_batch(obs, Utc::now().timestamp_millis())
                };
                let norm_ms = t_norm.elapsed().as_secs_f64() * 1000.0;

                {
                    let mut mr = self.metrics_ring.write().await;
                    MetricsRing::push(&mut mr.upstream_ms, fetch_ms);
                    MetricsRing::push(&mut mr.normalize_ms, norm_ms);
                }
                {
                    let mut guard = self.providers.write().await;
                    if let Some(ps) = guard.iter_mut().find(|p| p.provider.id() == active_id) {
                        ps.healthy = true;
                        ps.last_poll_utc = Some(Utc::now().to_rfc3339());
                        ps.last_latency_ms = Some((fetch_ms * 100.0).round() / 100.0);
                        ps.last_error = None;
                        ps.consecutive_errors = 0;
                        ps.backoff_until = None;
                    }
                }

                let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let evt = LiveDeltaEvent {
                    seq,
                    provider_id: active_id,
                    server_delivered_ms: Utc::now().timestamp_millis(),
                    updated_icaos: ingest_stats.updated_icaos,
                    removed_icaos: ingest_stats.removed_icaos,
                    poll_latency_ms: (fetch_ms * 100.0).round() / 100.0,
                    normalize_latency_ms: (norm_ms * 100.0).round() / 100.0,
                };
                let _ = self.tx.send(evt.clone());
                Ok(evt)
            }
            Err(err) => {
                let msg = format!("{err:#}");
                let is_rl = msg.contains("RATE_LIMIT") || msg.contains("429");
                self.total_errors.fetch_add(1, Ordering::Relaxed);
                if is_rl {
                    self.total_rate_limits.fetch_add(1, Ordering::Relaxed);
                }
                let mut guard = self.providers.write().await;
                if let Some(ps) = guard.iter_mut().find(|p| p.provider.id() == active_id) {
                    ps.healthy = false;
                    ps.last_poll_utc = Some(Utc::now().to_rfc3339());
                    ps.last_latency_ms = Some((fetch_ms * 100.0).round() / 100.0);
                    ps.last_error = Some(msg.clone());
                    ps.consecutive_errors = ps.consecutive_errors.saturating_add(1);
                    if is_rl {
                        ps.rate_limit_events += 1;
                    }
                    let backoff_s = (2u64.saturating_pow(ps.consecutive_errors.min(5))).min(30);
                    ps.backoff_until = Some(Instant::now() + Duration::from_secs(backoff_s));
                }
                warn!("live provider '{active_id}' poll failed: {msg}");
                Err(err)
            }
        }
    }

    async fn run_polling_loop(self: Arc<Self>) {
        info!("LiveSkyHub shared polling loop started");
        // Perform one initial seed poll on startup for simulated/replay
        let _ = self.poll_once().await;
        loop {
            let active_id = self.active_provider_id.read().await.clone();
            let min_ms = {
                let guard = self.providers.read().await;
                guard
                    .iter()
                    .find(|p| p.provider.id() == active_id)
                    .map(|p| p.provider.min_poll_interval_ms())
                    .unwrap_or(2_000)
            };
            let configured_ms = self.poll_interval_ms.load(Ordering::Relaxed);
            let sleep_ms = configured_ms.max(min_ms);
            tokio::time::sleep(Duration::from_millis(sleep_ms)).await;

            // Only poll remote upstream providers when at least one SSE client is connected
            // (or keep simulated/replay warm so snapshot requests are always instant)
            let clients = self.connected_clients.load(Ordering::Relaxed);
            if clients > 0 || active_id == "simulated" || active_id == "replay" {
                let _ = self.poll_once().await;
            }
        }
    }

    /// Snapshot all active aircraft for an observer location at current UTC wall clock.
    pub async fn snapshot_for(
        &self,
        lat: f64,
        lon: f64,
        alt_m: f64,
        radius_km: f64,
        include_trails: bool,
    ) -> (Vec<ProjectedLiveAircraft>, String, i64) {
        let now_ms = Utc::now().timestamp_millis();
        let active_id = self.active_provider_id.read().await.clone();
        let reg = self.registry.read().await;
        let items = reg.snapshot_for_observer(lat, lon, alt_m, radius_km, now_ms, include_trails);
        (items, active_id, now_ms)
    }

    /// Build incremental projected updates for a subset of `updated_icaos` (avoids resending full trails).
    pub async fn project_subset(
        &self,
        icaos: &[String],
        obs_lat: f64,
        obs_lon: f64,
        obs_alt_m: f64,
        radius_km: f64,
    ) -> Vec<ProjectedLiveAircraft> {
        let now_ms = Utc::now().timestamp_millis();
        let radius_m = radius_km.clamp(1.0, 500.0) * 1000.0;
        let reg = self.registry.read().await;
        let mut out = Vec::with_capacity(icaos.len());
        for icao in icaos {
            if let Some(rec) = reg.get(icao) {
                let d = fs_core::geo::haversine_distance_m(
                    obs_lat,
                    obs_lon,
                    rec.latest.lat_deg,
                    rec.latest.lon_deg,
                );
                if d <= radius_m {
                    out.push(project_and_predict(
                        rec,
                        obs_lat,
                        obs_lon,
                        obs_alt_m,
                        now_ms,
                        reg.freshness,
                        false, // incremental delta omits full trail; client appends latest point
                    ));
                }
            }
        }
        out
    }

    /// On-demand route lookup (`origin -> destination`) + full aircraft type name.
    /// Cached for 30 minutes per callsign so clicking aircraft never spams upstream APIs.
    pub async fn lookup_route(
        &self,
        callsign: &str,
        aircraft_type: Option<&str>,
        lat: f64,
        lon: f64,
    ) -> LiveRouteInfo {
        let cs = callsign.trim().to_ascii_uppercase();
        let type_name = lookup_aircraft_type_name(aircraft_type);
        if cs.is_empty() {
            return LiveRouteInfo {
                callsign: cs,
                origin_icao: None,
                destination_icao: None,
                route_codes: None,
                aircraft_type_code: aircraft_type.map(|s| s.to_string()),
                aircraft_type_name: type_name,
                source: "none".to_string(),
            };
        }

        // Check 30-min in-memory cache first
        {
            let cache = self.route_cache.read().await;
            if let Some(entry) = cache.get(&cs)
                && entry.fetched_at.elapsed() < Duration::from_secs(1800)
            {
                let mut info = entry.info.clone();
                if info.aircraft_type_name.is_none() {
                    info.aircraft_type_name = type_name;
                }
                return info;
            }
        }

        // Built-in routes for deterministic simulated fleet
        let sim_route = match cs.as_str() {
            "LOT3921" => Some(("EPWA", "EPKK")),
            "RYR4102" => Some(("EGSS", "EPKK")),
            "DLH1364" => Some(("EDDF", "EPKK")),
            "BAW872" => Some(("EGLL", "EPKK")),
            "SWR1376" => Some(("LSZH", "EPKK")),
            "KLM1995" => Some(("EHAM", "EPKK")),
            "WZZ5014" => Some(("EPKK", "EGGW")),
            "AFR1146" => Some(("LFPG", "EPWA")),
            "AUA597" => Some(("LOWW", "EPKK")),
            "THY1765" => Some(("LTFM", "EPWA")),
            "BTI462" => Some(("EVRA", "LOWW")),
            "LOT3902" => Some(("EPKK", "EPWA")),
            "UAE180" => Some(("OMDB", "EGLL")),
            _ => None,
        };
        if let Some((orig, dest)) = sim_route {
            return LiveRouteInfo {
                callsign: cs,
                origin_icao: Some(orig.to_string()),
                destination_icao: Some(dest.to_string()),
                route_codes: Some(format!("{orig} -> {dest}")),
                aircraft_type_code: aircraft_type.map(|s| s.to_string()),
                aircraft_type_name: type_name,
                source: "simulated".to_string(),
            };
        }

        // Query free public hexdb.io ICAO route endpoint first (fast, reliable),
        // then fall back to ADSB.lol routeset if hexdb has no record.
        let mut info = LiveRouteInfo {
            callsign: cs.clone(),
            origin_icao: None,
            destination_icao: None,
            route_codes: None,
            aircraft_type_code: aircraft_type.map(|s| s.to_string()),
            aircraft_type_name: type_name,
            source: "not_found".to_string(),
        };

        let hexdb_url = format!("https://hexdb.io/api/v1/route/icao/{cs}");
        if let Ok(resp) = self.route_http.get(&hexdb_url).send().await
            && resp.status().is_success()
            && let Ok(val) = resp.json::<Value>().await
            && let Some(route_str) = val.get("route").and_then(|v| v.as_str())
        {
            let parts: Vec<&str> = route_str
                .split('-')
                .map(|s| s.trim())
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
                .collect();
            if parts.len() >= 2 {
                info.origin_icao = Some(parts[0].to_string());
                info.destination_icao = Some(parts[parts.len() - 1].to_string());
                info.route_codes = Some(parts.join(" -> "));
                info.source = "hexdb".to_string();
            }
        }

        if info.route_codes.is_none() {
            let body = serde_json::json!({
                "planes": [{ "callsign": cs, "lat": lat, "lng": lon }]
            });
            if let Ok(resp) = self
                .route_http
                .post("https://api.adsb.lol/api/0/routeset")
                .json(&body)
                .send()
                .await
                && resp.status().is_success()
                && let Ok(arr) = resp.json::<Vec<Value>>().await
                && let Some(first) = arr.first()
                && let Some(codes) = first.get("airport_codes").and_then(|v| v.as_str())
            {
                let parts: Vec<&str> = codes
                    .split('-')
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
                    .collect();
                if parts.len() >= 2 {
                    info.origin_icao = Some(parts[0].to_string());
                    info.destination_icao = Some(parts[parts.len() - 1].to_string());
                    info.route_codes = Some(parts.join(" -> "));
                    info.source = "adsblol_routeset".to_string();
                }
            }
        }

        {
            let mut cache = self.route_cache.write().await;
            if cache.len() >= 512 {
                cache.clear();
            }
            cache.insert(
                cs,
                CachedRoute {
                    info: info.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }
        info
    }

    pub async fn metrics(&self) -> LiveSkyMetrics {
        let now_ms = Utc::now().timestamp_millis();
        let active_provider = self.active_provider_id.read().await.clone();
        let region = *self.region.read().await;
        let registry = self.registry.read().await.summary(now_ms);
        let mr = self.metrics_ring.read().await;
        let upstream_p50 = MetricsRing::pct(&mr.upstream_ms, 0.50);
        let upstream_p95 = MetricsRing::pct(&mr.upstream_ms, 0.95);
        let norm_avg = if mr.normalize_ms.is_empty() {
            0.0
        } else {
            ((mr.normalize_ms.iter().sum::<f64>() / mr.normalize_ms.len() as f64) * 100.0).round()
                / 100.0
        };
        let providers = self
            .providers
            .read()
            .await
            .iter()
            .map(|ps| ProviderStatus {
                id: ps.provider.id().to_string(),
                label: ps.provider.label().to_string(),
                kind: ps.provider.kind().to_string(),
                configured: ps.provider.is_configured(),
                healthy: ps.healthy,
                min_poll_interval_ms: ps.provider.min_poll_interval_ms(),
                last_poll_utc: ps.last_poll_utc.clone(),
                last_latency_ms: ps.last_latency_ms,
                last_error: ps.last_error.clone(),
                consecutive_errors: ps.consecutive_errors,
                rate_limit_events: ps.rate_limit_events,
                license_note: ps.provider.license_note().to_string(),
            })
            .collect();

        LiveSkyMetrics {
            active_provider,
            poll_interval_ms: self.poll_interval_ms.load(Ordering::Relaxed),
            connected_sse_clients: self.connected_clients.load(Ordering::Relaxed),
            total_polls: self.total_polls.load(Ordering::Relaxed),
            total_upstream_errors: self.total_errors.load(Ordering::Relaxed),
            total_rate_limit_events: self.total_rate_limits.load(Ordering::Relaxed),
            upstream_latency_ms_p50: upstream_p50,
            upstream_latency_ms_p95: upstream_p95,
            normalize_latency_ms_avg: norm_avg,
            registry,
            providers,
            region,
            safety_disclaimer: "OBSERVATIONAL & EDUCATIONAL ONLY — Not for aviation navigation, collision avoidance, or ATC. ADS-B coverage is incomplete; absence of a marker never indicates clear airspace.".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_readsb_and_adsblol_payloads_faithfully() {
        let now_ms = 1_797_280_000_000i64;
        let payload = json!({
            "now": 1797280000.0,
            "aircraft": [
                {
                    "hex": "48AD01",
                    "flight": "LOT3921 ",
                    "r": "SP-LVA",
                    "t": "B38M",
                    "lat": 50.081,
                    "lon": 19.791,
                    "alt_baro": 8250,
                    "alt_geom": 8400,
                    "gs": 245.5,
                    "track": 72.1,
                    "baro_rate": 1800,
                    "seen_pos": 2.5,
                    "nac_p": 9
                },
                {
                    "hex": "~48ad99",
                    "flight": "GND1",
                    "lat": 50.077,
                    "lon": 19.784,
                    "alt_baro": "ground",
                    "gs": 12.0,
                    "seen_pos": 1.0
                },
                {
                    "hex": "no_pos",
                    "flight": "NOPOS"
                }
            ]
        });

        let obs = normalize_readsb_payload(&payload, "readsb", now_ms);
        assert_eq!(obs.len(), 2);
        assert_eq!(obs[0].icao_hex, "48ad01");
        assert_eq!(obs[0].callsign.as_deref(), Some("LOT3921"));
        assert_eq!(obs[0].geom_alt_ft, Some(8400));
        assert_eq!(obs[0].baro_alt_ft, Some(8250));
        assert_eq!(obs[0].source_observed_ms, now_ms - 2500);
        assert_eq!(obs[0].server_received_ms, now_ms);
        assert_eq!(obs[0].accuracy_m, Some(30.0));

        assert_eq!(obs[1].icao_hex, "48ad99");
        assert!(obs[1].on_ground);
        assert!(obs[1].baro_alt_ft.is_none());
    }

    #[tokio::test]
    async fn observer_profile_store_persists_validates_and_imports() {
        let tmp = std::env::temp_dir().join(format!("fs_profiles_test_{}.json", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let store = ObserverProfileStore::open(tmp.clone());
        let initial = store.list().await;
        assert!(initial.len() >= 3);

        let mut custom = initial[0].clone();
        custom.id = "balcony-krk".to_string();
        custom.name = "Krakow Balcony".to_string();
        custom.source = "phone_gps".to_string();
        store.upsert(custom.clone()).await.unwrap();

        // Reload from disk to verify persistence
        let store2 = ObserverProfileStore::open(tmp.clone());
        let loaded = store2.list().await;
        assert!(loaded.iter().any(|p| p.id == "balcony-krk" && p.source == "phone_gps"));

        // Invalid latitude must be rejected
        let mut bad = custom;
        bad.lat_deg = 99.0;
        assert!(store2.upsert(bad).await.is_err());

        assert!(store2.delete("balcony-krk").await.unwrap());
        let _ = std::fs::remove_file(&tmp);
    }

    #[tokio::test]
    async fn simulated_and_replay_providers_produce_expected_freshness_and_alt_sources() {
        let region = LiveRegion::default();
        let now_ms = Utc::now().timestamp_millis();
        let sim = SimulatedProvider;
        let obs = sim.fetch_region(region, now_ms).await.unwrap();
        assert_eq!(obs.len(), 14);
        assert!(obs.iter().any(|o| o.geom_alt_ft.is_none() && o.baro_alt_ft.is_some()));
        assert!(obs.iter().any(|o| o.geom_alt_ft.is_none() && o.baro_alt_ft.is_none() && !o.on_ground));
        assert!(obs.iter().any(|o| now_ms - o.source_observed_ms >= 20_000));

        let replay = RecordedReplayProvider::from_path_or_builtin(None);
        let r_obs = replay.fetch_region(region, now_ms).await.unwrap();
        assert_eq!(r_obs.len(), 14);
        assert!(r_obs.iter().all(|o| o.provider_id == "replay"));
    }
}
