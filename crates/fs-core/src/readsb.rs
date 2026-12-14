//! Parser for readsb / ADSB.lol historical `trace_full_*.json` files.

use crate::geo::{deg_to_e6, lat_lon_to_h3};
use anyhow::{Context, Result, ensure};
use h3o::Resolution;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// Bitmask flags from readsb trace entry index 6.
pub const FLAG_STALE: u8 = 1;
pub const FLAG_NEW_LEG: u8 = 2;
pub const FLAG_GEOM_VERT_RATE: u8 = 4;
pub const FLAG_GEOM_ALTITUDE: u8 = 8;

/// Canonical parsed aircraft observation ready for storage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrackPoint {
    /// UTC timestamp in milliseconds since UNIX epoch.
    pub observed_at_ms: i64,
    /// Normalized aircraft identifier (lowercase, preserves `~` non-ICAO prefix).
    pub aircraft_id: String,
    /// Latitude in microdegrees (`deg * 1e6`).
    pub latitude_e6: i32,
    /// Longitude in microdegrees (`deg * 1e6`).
    pub longitude_e6: i32,
    /// H3 cell at resolution 4 (coarse regional index, ~22.6 km edge).
    pub h3_res4: u64,
    /// H3 cell at resolution 5 (medium regional index, ~8.5 km edge).
    pub h3_res5: u64,
    /// Barometric altitude in feet, if reported and not on ground.
    pub baro_alt_ft: Option<i32>,
    /// Geometric altitude in feet, if reported.
    pub geom_alt_ft: Option<i32>,
    /// Explicit ground state: `Some(true)` for `"ground"`, `Some(false)` for airborne numeric altitude, `None` when unknown.
    pub on_ground: Option<bool>,
    /// Ground speed in knots.
    pub ground_speed_kt: Option<f32>,
    /// Ground track (or true heading when on ground) in degrees `[0, 360)`.
    pub track_deg: Option<f32>,
    /// Vertical rate in feet per minute (barometric unless `FLAG_GEOM_VERT_RATE` is set).
    pub vertical_rate_fpm: Option<i32>,
    /// Raw readsb bitfield flags.
    pub flags: u8,
    /// Observed callsign (trimmed), present only when reported in the observation's metadata object.
    pub callsign: Option<String>,
    /// Position source type (e.g., `adsb_icao`, `mlat`, `adsr_icao`).
    pub source_type: Option<String>,
    /// Deterministic provenance ID for the imported archive.
    pub source_id: u32,
}

impl TrackPoint {
    /// Count non-null optional telemetry fields (used to deterministically prefer richer duplicates).
    fn richness(&self) -> u8 {
        self.baro_alt_ft.is_some() as u8
            + self.geom_alt_ft.is_some() as u8
            + self.on_ground.is_some() as u8
            + self.ground_speed_kt.is_some() as u8
            + self.track_deg.is_some() as u8
            + self.vertical_rate_fpm.is_some() as u8
            + self.callsign.is_some() as u8
            + self.source_type.is_some() as u8
    }
}

/// Per-source aircraft metadata extracted from trace file header.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AircraftMetadata {
    pub source_id: u32,
    pub aircraft_id: String,
    pub registration: Option<String>,
    pub aircraft_type: Option<String>,
    pub description: Option<String>,
    pub operator: Option<String>,
    pub year: Option<String>,
    pub db_flags: Option<u32>,
    pub point_count: u32,
    pub first_observed_at_ms: i64,
    pub last_observed_at_ms: i64,
}

/// Result of parsing one readsb trace JSON file.
#[derive(Debug, Default)]
pub struct ParsedTraceFile {
    pub points: Vec<TrackPoint>,
    pub metadata: Option<AircraftMetadata>,
    pub parsed_count: u64,
    pub accepted_count: u64,
    pub rejected_count: u64,
    pub duplicate_count: u64,
}

#[derive(Deserialize)]
struct RawTraceFile {
    icao: Option<String>,
    #[serde(rename = "r")]
    registration: Option<String>,
    #[serde(rename = "t")]
    aircraft_type: Option<String>,
    #[serde(rename = "dbFlags")]
    db_flags: Option<u32>,
    #[serde(rename = "desc")]
    description: Option<String>,
    #[serde(rename = "ownOp")]
    operator: Option<String>,
    year: Option<Value>,
    timestamp: Option<f64>,
    #[serde(default)]
    trace: Vec<Value>,
}

fn clean_opt_string(s: Option<String>) -> Option<String> {
    s.and_then(|v| {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn value_as_f64(v: Option<&Value>) -> Option<f64> {
    v.and_then(|x| x.as_f64()).filter(|x| x.is_finite())
}

fn value_as_i32(v: Option<&Value>) -> Option<i32> {
    let x = v?;
    if let Some(i) = x.as_i64() {
        i32::try_from(i).ok()
    } else if let Some(f) = x.as_f64() {
        if f.is_finite() && f >= (i32::MIN as f64) && f <= (i32::MAX as f64) {
            Some(f.round() as i32)
        } else {
            None
        }
    } else {
        None
    }
}

/// Parse a single decompressed readsb trace JSON payload.
pub fn parse_trace_json(bytes: &[u8], source_id: u32) -> Result<ParsedTraceFile> {
    let raw: RawTraceFile =
        serde_json::from_slice(bytes).context("deserialize readsb trace JSON")?;

    let aircraft_id = raw
        .icao
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .context("missing or empty icao field")?;

    let base_ts = raw
        .timestamp
        .filter(|t| t.is_finite() && *t > 0.0)
        .context("missing or invalid base timestamp")?;

    let mut out = ParsedTraceFile::default();
    // Map observed_at_ms -> index in out.points for deterministic intra-file deduplication.
    let mut seen_ts: HashMap<i64, usize> = HashMap::with_capacity(raw.trace.len());

    for entry in &raw.trace {
        out.parsed_count += 1;
        let Some(arr) = entry.as_array() else {
            out.rejected_count += 1;
            continue;
        };
        if arr.len() < 4 {
            out.rejected_count += 1;
            continue;
        }

        let Some(dt_sec) = value_as_f64(arr.first()) else {
            out.rejected_count += 1;
            continue;
        };
        let Some(lat) = value_as_f64(arr.get(1)) else {
            out.rejected_count += 1;
            continue;
        };
        let Some(lon) = value_as_f64(arr.get(2)) else {
            out.rejected_count += 1;
            continue;
        };

        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
            out.rejected_count += 1;
            continue;
        }

        let ts_sec = base_ts + dt_sec;
        if !ts_sec.is_finite() || ts_sec < 0.0 {
            out.rejected_count += 1;
            continue;
        }
        let observed_at_ms = (ts_sec * 1000.0).round() as i64;

        let flags = arr
            .get(6)
            .and_then(|v| v.as_u64())
            .map(|v| (v & 0xFF) as u8)
            .unwrap_or(0);

        let mut baro_alt_ft: Option<i32> = None;
        let mut geom_alt_ft: Option<i32> = value_as_i32(arr.get(10));
        let mut on_ground: Option<bool> = None;

        if let Some(alt_val) = arr.get(3) {
            if let Some(s) = alt_val.as_str() {
                if s.eq_ignore_ascii_case("ground") {
                    on_ground = Some(true);
                }
            } else if let Some(alt_ft) = value_as_i32(Some(alt_val)) {
                on_ground = Some(false);
                if (flags & FLAG_GEOM_ALTITUDE) != 0 {
                    if geom_alt_ft.is_none() {
                        geom_alt_ft = Some(alt_ft);
                    }
                } else {
                    baro_alt_ft = Some(alt_ft);
                }
            }
        }

        let ground_speed_kt = value_as_f64(arr.get(4)).map(|v| v as f32);
        let track_deg = value_as_f64(arr.get(5)).map(|v| v as f32);
        let vertical_rate_fpm = value_as_i32(arr.get(7));

        let mut callsign: Option<String> = None;
        if let Some(obj) = arr.get(8).and_then(|v| v.as_object()) {
            if let Some(f) = obj.get("flight").and_then(|v| v.as_str()) {
                let trimmed = f.trim();
                if !trimmed.is_empty() {
                    callsign = Some(trimmed.to_string());
                }
            }
            if geom_alt_ft.is_none() {
                geom_alt_ft = value_as_i32(obj.get("alt_geom"));
            }
        }

        let source_type = arr
            .get(9)
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        let Some(h3_res4) = lat_lon_to_h3(lat, lon, Resolution::Four) else {
            out.rejected_count += 1;
            continue;
        };
        let Some(h3_res5) = lat_lon_to_h3(lat, lon, Resolution::Five) else {
            out.rejected_count += 1;
            continue;
        };

        let pt = TrackPoint {
            observed_at_ms,
            aircraft_id: aircraft_id.clone(),
            latitude_e6: deg_to_e6(lat),
            longitude_e6: deg_to_e6(lon),
            h3_res4,
            h3_res5,
            baro_alt_ft,
            geom_alt_ft,
            on_ground,
            ground_speed_kt,
            track_deg,
            vertical_rate_fpm,
            flags,
            callsign,
            source_type,
            source_id,
        };

        if let Some(&existing_idx) = seen_ts.get(&observed_at_ms) {
            out.duplicate_count += 1;
            if pt.richness() > out.points[existing_idx].richness() {
                out.points[existing_idx] = pt;
            }
        } else {
            let idx = out.points.len();
            seen_ts.insert(observed_at_ms, idx);
            out.points.push(pt);
        }
    }

    out.accepted_count = out.points.len() as u64;

    if !out.points.is_empty() {
        let mut first_ms = i64::MAX;
        let mut last_ms = i64::MIN;
        for p in &out.points {
            if p.observed_at_ms < first_ms {
                first_ms = p.observed_at_ms;
            }
            if p.observed_at_ms > last_ms {
                last_ms = p.observed_at_ms;
            }
        }
        let year = raw.year.and_then(|v| match v {
            Value::String(s) => clean_opt_string(Some(s)),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
        out.metadata = Some(AircraftMetadata {
            source_id,
            aircraft_id,
            registration: clean_opt_string(raw.registration),
            aircraft_type: clean_opt_string(raw.aircraft_type),
            description: clean_opt_string(raw.description),
            operator: clean_opt_string(raw.operator),
            year,
            db_flags: raw.db_flags,
            point_count: out.points.len() as u32,
            first_observed_at_ms: first_ms,
            last_observed_at_ms: last_ms,
        });
    }

    ensure!(
        out.parsed_count == out.accepted_count + out.rejected_count + out.duplicate_count,
        "accounting invariant violated"
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_ground_null_duplicate_and_malformed_records() {
        let sample = r#"{
            "icao": "~2A3b4C",
            "r": " SP-ABC ",
            "t": "B738",
            "dbFlags": 0,
            "desc": "BOEING 737-800",
            "timestamp": 1797033600.0,
            "trace": [
                [10.25, 50.077702, 19.784800, "ground", 12.5, 255.0, 1, null, {"flight": "LOT123  "}, "adsb_icao", null, null, null, null],
                [10.25, 50.077702, 19.784800, "ground", null, null, 0, null, null, "adsb_icao", null, null, null, null],
                [25.50, 50.080000, 19.790000, 1500, 145.0, 255.2, 0, 1800, null, "adsb_icao", 1625, 1850, 140, 1.2],
                [40.00, 50.085000, 19.800000, null, 180.0, 256.0, 0, null, null, "mlat", null, null, null, null],
                [55.00, 50.090000, 19.810000, 3200, 200.0, 256.5, 8, 1200, null, "adsr_icao", null, null, null, null],
                [60.00, 95.0, 19.81, 3200, 200.0, 256.5, 0, 0, null, "adsb_icao", null, null, null, null],
                [70.00, null, 19.81, 3200]
            ]
        }"#;

        let parsed = parse_trace_json(sample.as_bytes(), 42).unwrap();
        assert_eq!(parsed.parsed_count, 7);
        assert_eq!(parsed.accepted_count, 4);
        assert_eq!(parsed.duplicate_count, 1);
        assert_eq!(parsed.rejected_count, 2);

        // Point 0: ground with richer duplicate kept
        let p0 = &parsed.points[0];
        assert_eq!(p0.aircraft_id, "~2a3b4c");
        assert_eq!(p0.observed_at_ms, 1_797_033_610_250);
        assert_eq!(p0.on_ground, Some(true));
        assert_eq!(p0.baro_alt_ft, None);
        assert_eq!(p0.callsign.as_deref(), Some("LOT123"));

        // Point 1: airborne baro + geom
        let p1 = &parsed.points[1];
        assert_eq!(p1.on_ground, Some(false));
        assert_eq!(p1.baro_alt_ft, Some(1500));
        assert_eq!(p1.geom_alt_ft, Some(1625));

        // Point 2: null altitude -> on_ground None, baro_alt_ft None
        let p2 = &parsed.points[2];
        assert_eq!(p2.on_ground, None);
        assert_eq!(p2.baro_alt_ft, None);
        assert_eq!(p2.source_type.as_deref(), Some("mlat"));

        // Point 3: flags & 8 -> slot 3 is geometric altitude, NOT barometric
        let p3 = &parsed.points[3];
        assert_eq!(p3.on_ground, Some(false));
        assert_eq!(p3.baro_alt_ft, None);
        assert_eq!(p3.geom_alt_ft, Some(3200));

        let meta = parsed.metadata.unwrap();
        assert_eq!(meta.registration.as_deref(), Some("SP-ABC"));
        assert_eq!(meta.point_count, 4);
    }
}
