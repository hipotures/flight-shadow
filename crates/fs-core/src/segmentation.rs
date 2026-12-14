//! Defensible trajectory segmentation from raw aircraft observations.
//!
//! Raw observations are never fabricated or bridged across gaps. This module groups
//! time-ordered observations per aircraft into continuous trajectory segments, splitting
//! on temporal gaps, readsb leg boundaries, or physically implausible spatial jumps.

use crate::geo::{e6_to_deg, haversine_distance_m};
use crate::readsb::FLAG_NEW_LEG;
use serde::{Deserialize, Serialize};

/// Configuration for trajectory segmentation.
#[derive(Debug, Clone, Copy)]
pub struct SegmentationConfig {
    /// Maximum allowed temporal gap (in seconds) between consecutive observations in a segment.
    pub max_gap_seconds: i64,
    /// Maximum plausible implied ground speed (m/s) before treating a jump as a discontinuity.
    /// Default 1200 m/s (~Mach 3.5) catches CPR decode glitches without splitting real aircraft.
    pub max_implied_speed_mps: f64,
    /// Minimum jump distance (meters) before applying the speed check (avoids splitting noisy stationary GPS jitter).
    pub min_jump_distance_m: f64,
}

impl Default for SegmentationConfig {
    fn default() -> Self {
        Self {
            max_gap_seconds: 900, // 15 minutes
            max_implied_speed_mps: 1200.0,
            min_jump_distance_m: 10_000.0, // 10 km
        }
    }
}

/// Lightweight observation point used for API responses and segmentation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ObservationPoint {
    pub observed_at_ms: i64,
    pub aircraft_id: String,
    pub latitude_e6: i32,
    pub longitude_e6: i32,
    pub baro_alt_ft: Option<i32>,
    pub geom_alt_ft: Option<i32>,
    pub on_ground: Option<bool>,
    pub ground_speed_kt: Option<f32>,
    pub track_deg: Option<f32>,
    pub vertical_rate_fpm: Option<i32>,
    pub flags: u8,
    pub callsign: Option<String>,
    pub source_type: Option<String>,
}

/// A continuous, time-ordered trajectory segment for a single aircraft.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrajectorySegment {
    /// Deterministic segment identifier: `<aircraft_id>:<start_ms>`.
    pub segment_id: String,
    pub aircraft_id: String,
    /// Distinct non-null callsigns observed within this segment (in order of first appearance).
    pub callsigns: Vec<String>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub point_count: usize,
    pub points: Vec<ObservationPoint>,
    /// True if the segment's start is close to the queried or available data lower bound.
    pub truncated_start: bool,
    /// True if the segment's end is close to the queried or available data upper bound.
    pub truncated_end: bool,
}

/// Format a deterministic segment ID.
pub fn format_segment_id(aircraft_id: &str, start_ms: i64) -> String {
    format!("{aircraft_id}:{start_ms}")
}

/// Parse a deterministic segment ID into `(aircraft_id, start_ms)`.
pub fn parse_segment_id(segment_id: &str) -> Option<(String, i64)> {
    let (aircraft_id, ms_str) = segment_id.rsplit_once(':')?;
    if aircraft_id.is_empty() {
        return None;
    }
    let start_ms = ms_str.parse::<i64>().ok()?;
    Some((aircraft_id.to_ascii_lowercase(), start_ms))
}

/// Group observations (potentially from multiple aircraft) into defensible trajectory segments.
///
/// Input points need not be pre-sorted; this function groups by `aircraft_id`, sorts each
/// aircraft's points by `observed_at_ms`, deduplicates identical timestamps, and splits on
/// validated gaps, `FLAG_NEW_LEG`, or implausible spatial jumps.
pub fn segment_observations(
    mut points: Vec<ObservationPoint>,
    config: SegmentationConfig,
    window_start_ms: Option<i64>,
    window_end_ms: Option<i64>,
) -> Vec<TrajectorySegment> {
    if points.is_empty() {
        return Vec::new();
    }

    points.sort_by(|a, b| {
        a.aircraft_id
            .cmp(&b.aircraft_id)
            .then_with(|| a.observed_at_ms.cmp(&b.observed_at_ms))
    });

    let max_gap_ms = config.max_gap_seconds.saturating_mul(1000);
    let mut segments = Vec::new();

    let mut idx = 0;
    while idx < points.len() {
        let mut end_aircraft = idx + 1;
        while end_aircraft < points.len()
            && points[end_aircraft].aircraft_id == points[idx].aircraft_id
        {
            end_aircraft += 1;
        }

        let slice = &points[idx..end_aircraft];
        let mut current: Vec<ObservationPoint> = Vec::new();

        for pt in slice {
            if let Some(prev) = current.last() {
                if pt.observed_at_ms == prev.observed_at_ms {
                    continue;
                }
                let dt_ms = pt.observed_at_ms - prev.observed_at_ms;
                let mut should_split = dt_ms > max_gap_ms;

                if !should_split && (pt.flags & FLAG_NEW_LEG) != 0 && dt_ms > 60_000 {
                    should_split = true;
                }

                if !should_split && dt_ms > 0 {
                    let dist_m = haversine_distance_m(
                        e6_to_deg(prev.latitude_e6),
                        e6_to_deg(prev.longitude_e6),
                        e6_to_deg(pt.latitude_e6),
                        e6_to_deg(pt.longitude_e6),
                    );
                    if dist_m >= config.min_jump_distance_m {
                        let speed_mps = dist_m / (dt_ms as f64 / 1000.0);
                        if speed_mps > config.max_implied_speed_mps {
                            should_split = true;
                        }
                    }
                }

                if should_split {
                    segments.push(build_segment(
                        std::mem::take(&mut current),
                        window_start_ms,
                        window_end_ms,
                        max_gap_ms,
                    ));
                }
            }
            current.push(pt.clone());
        }

        if !current.is_empty() {
            segments.push(build_segment(
                current,
                window_start_ms,
                window_end_ms,
                max_gap_ms,
            ));
        }

        idx = end_aircraft;
    }

    segments.sort_by(|a, b| {
        a.start_ms
            .cmp(&b.start_ms)
            .then_with(|| a.aircraft_id.cmp(&b.aircraft_id))
    });
    segments
}

fn build_segment(
    points: Vec<ObservationPoint>,
    window_start_ms: Option<i64>,
    window_end_ms: Option<i64>,
    boundary_margin_ms: i64,
) -> TrajectorySegment {
    let aircraft_id = points[0].aircraft_id.clone();
    let start_ms = points[0].observed_at_ms;
    let end_ms = points[points.len() - 1].observed_at_ms;
    let mut callsigns: Vec<String> = Vec::new();
    for p in &points {
        if let Some(cs) = &p.callsign
            && !callsigns.contains(cs)
        {
            callsigns.push(cs.clone());
        }
    }
    let truncated_start = window_start_ms.is_some_and(|ws| start_ms - ws <= boundary_margin_ms);
    let truncated_end = window_end_ms.is_some_and(|we| we - end_ms <= boundary_margin_ms);

    TrajectorySegment {
        segment_id: format_segment_id(&aircraft_id, start_ms),
        aircraft_id,
        callsigns,
        start_ms,
        end_ms,
        point_count: points.len(),
        points,
        truncated_start,
        truncated_end,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_pt(icao: &str, ms: i64, lat: f64, lon: f64, flags: u8, cs: Option<&str>) -> ObservationPoint {
        ObservationPoint {
            observed_at_ms: ms,
            aircraft_id: icao.to_string(),
            latitude_e6: (lat * 1e6) as i32,
            longitude_e6: (lon * 1e6) as i32,
            baro_alt_ft: Some(10_000),
            geom_alt_ft: None,
            on_ground: Some(false),
            ground_speed_kt: Some(250.0),
            track_deg: Some(90.0),
            vertical_rate_fpm: Some(0),
            flags,
            callsign: cs.map(|s| s.to_string()),
            source_type: Some("adsb_icao".to_string()),
        }
    }

    #[test]
    fn splits_on_temporal_gap_and_new_leg() {
        let base = 1_797_033_600_000i64;
        let pts = vec![
            mk_pt("3c66b0", base, 50.0, 19.7, 0, Some("DLH1")),
            mk_pt("3c66b0", base + 30_000, 50.01, 19.72, 0, None),
            // 20 minute gap -> split
            mk_pt("3c66b0", base + 1_230_000, 50.05, 19.75, 0, Some("DLH2")),
            // new leg flag after 2 minutes -> split
            mk_pt("3c66b0", base + 1_350_000, 50.06, 19.76, FLAG_NEW_LEG, Some("DLH3")),
        ];
        let segs = segment_observations(pts, SegmentationConfig::default(), None, None);
        assert_eq!(segs.len(), 3);
        assert_eq!(segs[0].point_count, 2);
        assert_eq!(segs[0].callsigns, vec!["DLH1"]);
        assert_eq!(segs[1].point_count, 1);
        assert_eq!(segs[1].callsigns, vec!["DLH2"]);
        assert_eq!(segs[2].point_count, 1);
        assert_eq!(segs[2].callsigns, vec!["DLH3"]);
    }

    #[test]
    fn splits_on_impossible_spatial_jump() {
        let base = 1_797_033_600_000i64;
        let pts = vec![
            mk_pt("abc123", base, 50.0, 19.7, 0, None),
            // Jump ~1400 km in 10 seconds
            mk_pt("abc123", base + 10_000, 51.47, -0.46, 0, None),
        ];
        let segs = segment_observations(pts, SegmentationConfig::default(), None, None);
        assert_eq!(segs.len(), 2);
    }

    #[test]
    fn segment_id_roundtrip() {
        let id = format_segment_id("~2a3b4c", 1_797_033_600_123);
        assert_eq!(parse_segment_id(&id), Some(("~2a3b4c".to_string(), 1_797_033_600_123)));
    }
}
