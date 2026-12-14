//! Multiresolution spatial and temporal air traffic flow aggregation (M4).
//!
//! Preserves the strict distinction between raw ADS-B observations and derived
//! statistical flow representations:
//! - Observation counts vs. distinct aircraft counts vs. trajectory crossings vs. traffic density.
//! - Opposing traffic directions are kept in separate 45-degree directional sectors (`0..7`)
//!   so counter-flowing routes never cancel into zero-length vectors.
//! - Invalid or missing airborne altitudes are isolated in `ALT_BAND_UNKNOWN (255)` and
//!   excluded from 3D altitude-dependent aggregates without fabricating zero altitude.
//! - Streamline and corridor synthesis chains only immediate H3 1-ring neighbors with
//!   aligned headings, never bridging observation gaps across empty cells.

use h3o::{CellIndex, Resolution};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Altitude band sentinel for missing or out-of-range airborne altitudes.
pub const ALT_BAND_UNKNOWN: u8 = 255;

/// Direction bin sentinel for stationary or missing-heading observations.
pub const DIR_BIN_UNDIRECTED: u8 = 8;

/// Flight phase constants.
pub const PHASE_GROUND: u8 = 0;
pub const PHASE_CLIMB: u8 = 1;
pub const PHASE_DESCENT: u8 = 2;
pub const PHASE_CRUISE: u8 = 3;

/// Valid physical altitude bounds in feet for airborne ADS-B observations.
pub const MIN_VALID_AIRBORNE_ALT_FT: i32 = -1_500;
pub const MAX_VALID_AIRBORNE_ALT_FT: i32 = 65_000;

/// Average H3 hexagon area in km² by resolution.
pub fn h3_avg_cell_area_km2(res: u8) -> f64 {
    match res {
        3 => 12_393.434_655,
        4 => 1_770.347_654,
        5 => 252.903_858,
        6 => 36.129_062,
        7 => 5.161_293,
        8 => 0.737_328,
        _ => 36.129_062,
    }
}

/// Average H3 hexagon edge length in km by resolution.
pub fn h3_avg_edge_km(res: u8) -> f64 {
    match res {
        3 => 59.810_857,
        4 => 22.606_379,
        5 => 8.544_408,
        6 => 3.229_483,
        7 => 1.220_630,
        8 => 0.461_355,
        _ => 3.229_483,
    }
}

/// Choose recommended H3 resolution for a given observation radius (km).
pub fn recommended_h3_res(radius_km: f64) -> u8 {
    if radius_km <= 50.0 {
        7
    } else if radius_km <= 150.0 {
        6
    } else if radius_km <= 350.0 {
        5
    } else {
        4
    }
}

/// Classify an observation into a vertical altitude band (`0..5`, or `255` for invalid/missing).
///
/// Mirrors the ClickHouse SQL expression used in `flow_cells_hourly` and on-the-fly queries.
pub fn classify_alt_band(
    on_ground: Option<u8>,
    baro_alt_ft: Option<i32>,
    geom_alt_ft: Option<i32>,
) -> u8 {
    if on_ground == Some(1) {
        return 0;
    }
    let alt_ft = match baro_alt_ft.or(geom_alt_ft) {
        Some(v) if (MIN_VALID_AIRBORNE_ALT_FT..=MAX_VALID_AIRBORNE_ALT_FT).contains(&v) => v,
        _ => return ALT_BAND_UNKNOWN,
    };
    if alt_ft < 5_000 {
        1
    } else if alt_ft < 12_000 {
        2
    } else if alt_ft < 24_000 {
        3
    } else if alt_ft < 34_000 {
        4
    } else {
        5
    }
}

/// Classify heading in degrees `[0, 360)` into 8 octants (`0..7`), or `8` if unavailable/ground.
pub fn classify_dir_bin(on_ground: Option<u8>, track_deg: Option<f32>) -> u8 {
    if on_ground == Some(1) {
        return DIR_BIN_UNDIRECTED;
    }
    let Some(deg) = track_deg else {
        return DIR_BIN_UNDIRECTED;
    };
    if !deg.is_finite() {
        return DIR_BIN_UNDIRECTED;
    }
    let norm = ((deg as f64).rem_euclid(360.0) + 22.5).rem_euclid(360.0);
    ((norm / 45.0).floor() as u8).min(7)
}

/// Classify flight phase from `on_ground` and `vertical_rate_fpm`.
pub fn classify_phase(on_ground: Option<u8>, vertical_rate_fpm: Option<i32>) -> u8 {
    if on_ground == Some(1) {
        return PHASE_GROUND;
    }
    match vertical_rate_fpm {
        Some(v) if v >= 300 => PHASE_CLIMB,
        Some(v) if v <= -300 => PHASE_DESCENT,
        _ => PHASE_CRUISE,
    }
}

/// Circular mean heading (degrees in `[0, 360)`), mean resultant length `R in [0, 1]`,
/// and circular standard deviation in degrees.
pub fn circular_stats(sum_sin: f64, sum_cos: f64, count: u64) -> (f32, f32, f32) {
    if count == 0 {
        return (0.0, 0.0, 180.0);
    }
    let n = count as f64;
    let r = ((sum_sin * sum_sin + sum_cos * sum_cos).sqrt() / n).clamp(0.0, 1.0);
    let mean_rad = sum_sin.atan2(sum_cos);
    let mean_deg = mean_rad.to_degrees().rem_euclid(360.0);
    let disp_deg = if r >= 0.999_999 {
        0.0
    } else {
        (-2.0 * r.max(1e-6).ln()).sqrt().to_degrees().min(180.0)
    };
    (mean_deg as f32, r as f32, disp_deg as f32)
}

/// Smallest angular distance between two headings in degrees (`[0, 180]`).
pub fn angular_diff_deg(a: f64, b: f64) -> f64 {
    let d = (a - b).rem_euclid(360.0);
    if d > 180.0 { 360.0 - d } else { d }
}

/// Initial great-circle bearing from `(lat1, lon1)` to `(lat2, lon2)` in degrees `[0, 360)`.
pub fn initial_bearing_deg(lat1_deg: f64, lon1_deg: f64, lat2_deg: f64, lon2_deg: f64) -> f64 {
    let lat1 = lat1_deg.to_radians();
    let lat2 = lat2_deg.to_radians();
    let dlon = (lon2_deg - lon1_deg).to_radians();
    let y = dlon.sin() * lat2.cos();
    let x = lat1.cos() * lat2.sin() - lat1.sin() * lat2.cos() * dlon.cos();
    y.atan2(x).to_degrees().rem_euclid(360.0)
}

/// Raw aggregated bucket returned from ClickHouse before stream/corridor synthesis.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawFlowBucket {
    pub h3_cell: u64,
    pub alt_band: u8,
    pub dir_bin: u8,
    pub observation_count: u64,
    pub aircraft_count: u32,
    pub crossing_count: u32,
    pub sum_lat: f64,
    pub sum_lon: f64,
    pub sum_alt_m: f64,
    pub alt_count: u64,
    pub sum_sin: f64,
    pub sum_cos: f64,
    pub dir_count: u64,
    pub sum_speed_kt: f64,
    pub speed_count: u64,
    pub sum_vrate_fpm: f64,
    pub vrate_count: u64,
    pub climb_obs: u64,
    pub descent_obs: u64,
    pub cruise_obs: u64,
    pub ground_obs: u64,
}

/// Finalized directional flow cell for 3D Vector Flow Fields and inspection.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowCell {
    pub h3_cell: u64,
    pub h3_res: u8,
    pub alt_band: u8,
    pub dir_bin: u8,
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub mean_alt_m: f32,
    pub mean_heading_deg: f32,
    pub coherence: f32,
    pub dispersion_deg: f32,
    pub mean_speed_kt: f32,
    pub mean_vrate_fpm: f32,
    pub observation_count: u64,
    pub aircraft_count: u32,
    pub crossing_count: u32,
    /// Normalized flux: `crossing_count / (cell_area_km2 * window_hours)`.
    pub traffic_density: f32,
    pub dominant_phase: u8,
    pub climb_ratio: f32,
    pub descent_ratio: f32,
    pub cruise_ratio: f32,
    pub ground_ratio: f32,
}

impl FlowCell {
    pub fn from_raw(raw: &RawFlowBucket, h3_res: u8, window_hours: f64) -> Option<Self> {
        if raw.observation_count == 0 || raw.alt_band == ALT_BAND_UNKNOWN {
            return None;
        }
        let obs = raw.observation_count as f64;
        let lat_deg = raw.sum_lat / obs;
        let lon_deg = raw.sum_lon / obs;
        let mean_alt_m = if raw.alt_band == 0 {
            0.0
        } else if raw.alt_count > 0 {
            (raw.sum_alt_m / raw.alt_count as f64) as f32
        } else {
            return None;
        };
        let (mean_heading_deg, coherence, dispersion_deg) =
            circular_stats(raw.sum_sin, raw.sum_cos, raw.dir_count);
        let mean_speed_kt = if raw.speed_count > 0 {
            (raw.sum_speed_kt / raw.speed_count as f64) as f32
        } else {
            0.0
        };
        let mean_vrate_fpm = if raw.vrate_count > 0 {
            (raw.sum_vrate_fpm / raw.vrate_count as f64) as f32
        } else {
            0.0
        };
        let area = h3_avg_cell_area_km2(h3_res).max(0.01);
        let hours = window_hours.max(1.0 / 60.0);
        let traffic_density = (raw.crossing_count as f64 / (area * hours)) as f32;

        let phase_total = (raw.climb_obs + raw.descent_obs + raw.cruise_obs + raw.ground_obs)
            .max(1) as f32;
        let climb_ratio = raw.climb_obs as f32 / phase_total;
        let descent_ratio = raw.descent_obs as f32 / phase_total;
        let cruise_ratio = raw.cruise_obs as f32 / phase_total;
        let ground_ratio = raw.ground_obs as f32 / phase_total;

        let dominant_phase = if raw.alt_band == 0 || raw.ground_obs >= raw.climb_obs + raw.descent_obs + raw.cruise_obs {
            PHASE_GROUND
        } else if raw.climb_obs >= raw.descent_obs && raw.climb_obs >= raw.cruise_obs && raw.climb_obs > 0 {
            PHASE_CLIMB
        } else if raw.descent_obs >= raw.climb_obs && raw.descent_obs >= raw.cruise_obs && raw.descent_obs > 0 {
            PHASE_DESCENT
        } else {
            PHASE_CRUISE
        };

        Some(Self {
            h3_cell: raw.h3_cell,
            h3_res,
            alt_band: raw.alt_band,
            dir_bin: raw.dir_bin,
            lat_deg,
            lon_deg,
            mean_alt_m,
            mean_heading_deg,
            coherence,
            dispersion_deg,
            mean_speed_kt,
            mean_vrate_fpm,
            observation_count: raw.observation_count,
            aircraft_count: raw.aircraft_count,
            crossing_count: raw.crossing_count,
            traffic_density,
            dominant_phase,
            climb_ratio,
            descent_ratio,
            cruise_ratio,
            ground_ratio,
        })
    }
}

/// One node along a synthesized Aggregated Stream or Traffic Corridor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowStreamNode {
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub alt_m: f32,
    pub heading_deg: f32,
    pub speed_kt: f32,
    pub vrate_fpm: f32,
    pub crossing_count: u32,
    pub aircraft_count: u32,
    pub coherence: f32,
    pub traffic_density: f32,
    pub dominant_phase: u8,
}

/// Coherent directional streamline synthesized from adjacent populated H3 flow cells.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowStream {
    pub id: u32,
    pub dir_bin: u8,
    pub alt_band: u8,
    pub dominant_phase: u8,
    pub mean_heading_deg: f32,
    pub mean_coherence: f32,
    pub max_crossings: u32,
    pub total_crossings: u64,
    pub mean_density: f32,
    pub nodes: Vec<FlowStreamNode>,
}

/// Dominant high-traffic directional corridor derived from top coherent streams.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowCorridor {
    pub id: u32,
    pub dir_bin: u8,
    pub alt_band: u8,
    pub dominant_phase: u8,
    pub mean_heading_deg: f32,
    pub mean_coherence: f32,
    pub peak_crossings: u32,
    pub total_crossings: u64,
    pub width_km: f32,
    pub intensity: f32,
    pub nodes: Vec<FlowStreamNode>,
}

/// Complete multiresolution flow response payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowFieldResponse {
    pub h3_res: u8,
    pub cell_area_km2: f64,
    pub cell_edge_km: f64,
    pub start: String,
    pub end: String,
    pub window_hours: f64,
    pub source_table: String,
    pub total_observations: u64,
    pub total_crossings: u64,
    pub invalid_alt_excluded: u64,
    pub limit_hit: bool,
    pub cells: Vec<FlowCell>,
    pub streams: Vec<FlowStream>,
    pub corridors: Vec<FlowCorridor>,
}

/// Check if two directional octants (`0..7`) are equal or adjacent (±45°).
#[inline]
fn dir_bins_compatible(a: u8, b: u8) -> bool {
    if a >= 8 || b >= 8 {
        return false;
    }
    let diff = a.abs_diff(b);
    diff <= 1 || diff == 7
}

/// Synthesize Aggregated Streams and Traffic Corridors strictly by chaining adjacent
/// populated H3 1-ring neighbors with aligned directions (never bridging empty cells).
pub fn build_streams_and_corridors(
    cells: &[FlowCell],
    h3_res: u8,
    max_streams: usize,
    max_corridors: usize,
) -> (Vec<FlowStream>, Vec<FlowCorridor>) {
    // Index airborne directional cells by H3 CellIndex for O(1) 1-ring neighbor lookup.
    let mut by_h3: HashMap<u64, Vec<usize>> = HashMap::new();
    let mut candidate_indices: Vec<usize> = Vec::new();
    for (idx, c) in cells.iter().enumerate() {
        if c.alt_band == 0 || c.alt_band == ALT_BAND_UNKNOWN || c.dir_bin >= 8 {
            continue;
        }
        if c.crossing_count == 0 {
            continue;
        }
        by_h3.entry(c.h3_cell).or_default().push(idx);
        candidate_indices.push(idx);
    }

    // Seed from highest-traffic coherent cells first.
    candidate_indices.sort_by(|&a, &b| {
        cells[b]
            .crossing_count
            .cmp(&cells[a].crossing_count)
            .then_with(|| {
                cells[b]
                    .coherence
                    .partial_cmp(&cells[a].coherence)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| cells[a].h3_cell.cmp(&cells[b].h3_cell))
    });

    // Helper: find best immediate 1-ring neighbor in forward (+1) or backward (-1) direction.
    let find_step = |cur_idx: usize,
                     forward: bool,
                     chain_visited: &HashSet<usize>,
                     global_used: &HashSet<usize>|
     -> Option<usize> {
        let cur = &cells[cur_idx];
        let cell_id = CellIndex::try_from(cur.h3_cell).ok()?;
        let target_heading = if forward {
            cur.mean_heading_deg as f64
        } else {
            (cur.mean_heading_deg as f64 + 180.0).rem_euclid(360.0)
        };

        let mut best: Option<(f64, usize)> = None;
        for nbr in cell_id.grid_disk::<Vec<_>>(1) {
            let nbr_u64 = u64::from(nbr);
            if nbr_u64 == cur.h3_cell {
                continue;
            }
            let Some(bucket_list) = by_h3.get(&nbr_u64) else {
                continue;
            };
            for &cand_idx in bucket_list {
                if chain_visited.contains(&cand_idx) {
                    continue;
                }
                let cand = &cells[cand_idx];
                if cur.alt_band.abs_diff(cand.alt_band) > 1 {
                    continue;
                }
                if !dir_bins_compatible(cur.dir_bin, cand.dir_bin) {
                    continue;
                }
                let heading_diff =
                    angular_diff_deg(cur.mean_heading_deg as f64, cand.mean_heading_deg as f64);
                if heading_diff > 55.0 {
                    continue;
                }
                let bearing = initial_bearing_deg(
                    cur.lat_deg,
                    cur.lon_deg,
                    cand.lat_deg,
                    cand.lon_deg,
                );
                let align_deg = angular_diff_deg(target_heading, bearing);
                if align_deg > 50.0 {
                    continue;
                }
                let cos_align = align_deg.to_radians().cos();
                let alt_penalty = if cur.alt_band == cand.alt_band { 1.0 } else { 0.82 };
                let reuse_penalty = if global_used.contains(&cand_idx) { 0.35 } else { 1.0 };
                let score = cos_align
                    * (cand.crossing_count as f64).ln_1p().max(0.2)
                    * (0.5 + 0.5 * cand.coherence as f64)
                    * alt_penalty
                    * reuse_penalty;
                if best.is_none_or(|(s, _)| score > s) {
                    best = Some((score, cand_idx));
                }
            }
        }
        best.map(|(_, idx)| idx)
    };

    let mut global_used: HashSet<usize> = HashSet::new();
    let mut streams: Vec<FlowStream> = Vec::new();
    let max_chain_len = 28usize;

    for &seed_idx in &candidate_indices {
        if streams.len() >= max_streams {
            break;
        }
        if global_used.contains(&seed_idx) {
            continue;
        }
        let mut chain_visited: HashSet<usize> = HashSet::new();
        chain_visited.insert(seed_idx);

        // Trace forward
        let mut fwd: Vec<usize> = Vec::new();
        let mut cur = seed_idx;
        while fwd.len() < max_chain_len / 2 {
            let Some(next) = find_step(cur, true, &chain_visited, &global_used) else {
                break;
            };
            chain_visited.insert(next);
            fwd.push(next);
            cur = next;
        }

        // Trace backward
        let mut bwd: Vec<usize> = Vec::new();
        cur = seed_idx;
        while bwd.len() < max_chain_len / 2 {
            let Some(prev) = find_step(cur, false, &chain_visited, &global_used) else {
                break;
            };
            chain_visited.insert(prev);
            bwd.push(prev);
            cur = prev;
        }

        bwd.reverse();
        let mut chain = bwd;
        chain.push(seed_idx);
        chain.extend(fwd);

        if chain.len() < 2 {
            continue;
        }

        for &idx in &chain {
            global_used.insert(idx);
        }

        let mut sum_sin = 0.0;
        let mut sum_cos = 0.0;
        let mut sum_coh = 0.0f64;
        let mut sum_dens = 0.0f64;
        let mut max_crossings = 0u32;
        let mut total_crossings = 0u64;
        let mut phase_votes = [0u64; 4];

        let mut nodes: Vec<FlowStreamNode> = Vec::with_capacity(chain.len());
        for &idx in &chain {
            let c = &cells[idx];
            let rad = (c.mean_heading_deg as f64).to_radians();
            let w = c.crossing_count.max(1) as f64;
            sum_sin += rad.sin() * w;
            sum_cos += rad.cos() * w;
            sum_coh += c.coherence as f64;
            sum_dens += c.traffic_density as f64;
            max_crossings = max_crossings.max(c.crossing_count);
            total_crossings += c.crossing_count as u64;
            if (c.dominant_phase as usize) < 4 {
                phase_votes[c.dominant_phase as usize] += c.crossing_count as u64;
            }
            nodes.push(FlowStreamNode {
                lat_deg: c.lat_deg,
                lon_deg: c.lon_deg,
                alt_m: c.mean_alt_m,
                heading_deg: c.mean_heading_deg,
                speed_kt: c.mean_speed_kt,
                vrate_fpm: c.mean_vrate_fpm,
                crossing_count: c.crossing_count,
                aircraft_count: c.aircraft_count,
                coherence: c.coherence,
                traffic_density: c.traffic_density,
                dominant_phase: c.dominant_phase,
            });
        }

        let mean_heading_deg = sum_sin.atan2(sum_cos).to_degrees().rem_euclid(360.0) as f32;
        let mean_coherence = (sum_coh / chain.len() as f64) as f32;
        let mean_density = (sum_dens / chain.len() as f64) as f32;
        let dominant_phase = phase_votes
            .iter()
            .enumerate()
            .max_by_key(|&(_, v)| v)
            .map(|(i, _)| i as u8)
            .unwrap_or(PHASE_CRUISE);
        let seed = &cells[seed_idx];

        streams.push(FlowStream {
            id: streams.len() as u32 + 1,
            dir_bin: seed.dir_bin,
            alt_band: seed.alt_band,
            dominant_phase,
            mean_heading_deg,
            mean_coherence,
            max_crossings,
            total_crossings,
            mean_density,
            nodes,
        });
    }

    // Sort streams by total measured crossings descending.
    streams.sort_by(|a, b| {
        b.total_crossings
            .cmp(&a.total_crossings)
            .then_with(|| b.nodes.len().cmp(&a.nodes.len()))
    });
    for (i, s) in streams.iter_mut().enumerate() {
        s.id = i as u32 + 1;
    }

    // Derive Traffic Corridors from top coherent streams (>= 3 nodes where available, or >= 2).
    let edge_km = h3_avg_edge_km(h3_res);
    let max_stream_crossings = streams
        .iter()
        .map(|s| s.max_crossings)
        .max()
        .unwrap_or(1)
        .max(1) as f64;

    let mut corridors: Vec<FlowCorridor> = Vec::new();
    for s in &streams {
        if corridors.len() >= max_corridors {
            break;
        }
        if s.nodes.len() < 2 {
            continue;
        }
        if s.mean_coherence < 0.45 && corridors.len() >= 6 {
            continue;
        }
        let rel = (s.max_crossings as f64 / max_stream_crossings).clamp(0.05, 1.0);
        let width_km = (edge_km * (0.45 + 1.35 * rel.sqrt())) as f32;
        let intensity = (0.25 + 0.75 * rel.sqrt()) as f32;
        corridors.push(FlowCorridor {
            id: corridors.len() as u32 + 1,
            dir_bin: s.dir_bin,
            alt_band: s.alt_band,
            dominant_phase: s.dominant_phase,
            mean_heading_deg: s.mean_heading_deg,
            mean_coherence: s.mean_coherence,
            peak_crossings: s.max_crossings,
            total_crossings: s.total_crossings,
            width_km,
            intensity,
            nodes: s.nodes.clone(),
        });
    }

    (streams, corridors)
}

/// Encode a `FlowFieldResponse` into compact little-endian `FSF1` binary format for fast
/// Web Worker decoding on desktop and Meta Quest 3.
///
/// Header (44 bytes):
/// - `[0..4]`   magic `"FSF1"`
/// - `[4..6]`   u16 version = 1
/// - `[6]`      u8  h3_res
/// - `[7]`      u8  flags (bit 0 = limit_hit, bit 1 = source_is_precomputed)
/// - `[8..12]`  f32 window_hours
/// - `[12..16]` f32 cell_area_km2
/// - `[16..20]` u32 cell_count
/// - `[20..24]` u32 stream_count
/// - `[24..28]` u32 corridor_count
/// - `[28..36]` u64 total_observations
/// - `[36..44]` u64 total_crossings
///
/// Cell record (44 bytes each):
/// - `lat_deg(f32), lon_deg(f32), mean_alt_m(f32), mean_heading_deg(f32), coherence(f32),
///    mean_speed_kt(f32), mean_vrate_fpm(f32), traffic_density(f32),
///    crossing_count(u32), aircraft_count(u32),
///    alt_band(u8), dir_bin(u8), dominant_phase(u8), reserved(u8)`
///
/// Stream record:
/// - Header (20 bytes): `id(u32), total_crossings(u32), max_crossings(u32), mean_heading_deg(f32),
///   node_count(u16), dir_bin(u8), dominant_phase(u8)`
/// - Nodes (`node_count` × 28 bytes): `lat(f32), lon(f32), alt_m(f32), heading_deg(f32),
///   coherence(f32), traffic_density(f32), crossing_count(u32)`
///
/// Corridor record:
/// - Header (24 bytes): `id(u32), total_crossings(u32), width_km(f32), intensity(f32),
///   mean_heading_deg(f32), node_count(u16), dir_bin(u8), dominant_phase(u8)`
/// - Nodes (`node_count` × 24 bytes): `lat(f32), lon(f32), alt_m(f32), heading_deg(f32),
///   coherence(f32), crossing_count(u32)`
pub fn encode_fsf1(resp: &FlowFieldResponse) -> Vec<u8> {
    let est_size = 44
        + resp.cells.len() * 44
        + resp.streams.iter().map(|s| 20 + s.nodes.len() * 28).sum::<usize>()
        + resp.corridors.iter().map(|c| 24 + c.nodes.len() * 24).sum::<usize>();
    let mut buf = Vec::with_capacity(est_size);

    let mut flags = 0u8;
    if resp.limit_hit {
        flags |= 1;
    }
    if resp.source_table == "flow_cells_hourly" {
        flags |= 2;
    }

    buf.extend_from_slice(b"FSF1");
    buf.extend_from_slice(&1u16.to_le_bytes());
    buf.push(resp.h3_res);
    buf.push(flags);
    buf.extend_from_slice(&(resp.window_hours as f32).to_le_bytes());
    buf.extend_from_slice(&(resp.cell_area_km2 as f32).to_le_bytes());
    buf.extend_from_slice(&(resp.cells.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(resp.streams.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(resp.corridors.len() as u32).to_le_bytes());
    buf.extend_from_slice(&resp.total_observations.to_le_bytes());
    buf.extend_from_slice(&resp.total_crossings.to_le_bytes());

    for c in &resp.cells {
        buf.extend_from_slice(&(c.lat_deg as f32).to_le_bytes());
        buf.extend_from_slice(&(c.lon_deg as f32).to_le_bytes());
        buf.extend_from_slice(&c.mean_alt_m.to_le_bytes());
        buf.extend_from_slice(&c.mean_heading_deg.to_le_bytes());
        buf.extend_from_slice(&c.coherence.to_le_bytes());
        buf.extend_from_slice(&c.mean_speed_kt.to_le_bytes());
        buf.extend_from_slice(&c.mean_vrate_fpm.to_le_bytes());
        buf.extend_from_slice(&c.traffic_density.to_le_bytes());
        buf.extend_from_slice(&c.crossing_count.to_le_bytes());
        buf.extend_from_slice(&c.aircraft_count.to_le_bytes());
        buf.push(c.alt_band);
        buf.push(c.dir_bin);
        buf.push(c.dominant_phase);
        buf.push(0);
    }

    for s in &resp.streams {
        let n = s.nodes.len().min(u16::MAX as usize) as u16;
        buf.extend_from_slice(&s.id.to_le_bytes());
        buf.extend_from_slice(&(s.total_crossings.min(u32::MAX as u64) as u32).to_le_bytes());
        buf.extend_from_slice(&s.max_crossings.to_le_bytes());
        buf.extend_from_slice(&s.mean_heading_deg.to_le_bytes());
        buf.extend_from_slice(&n.to_le_bytes());
        buf.push(s.dir_bin);
        buf.push(s.dominant_phase);
        for node in s.nodes.iter().take(n as usize) {
            buf.extend_from_slice(&(node.lat_deg as f32).to_le_bytes());
            buf.extend_from_slice(&(node.lon_deg as f32).to_le_bytes());
            buf.extend_from_slice(&node.alt_m.to_le_bytes());
            buf.extend_from_slice(&node.heading_deg.to_le_bytes());
            buf.extend_from_slice(&node.coherence.to_le_bytes());
            buf.extend_from_slice(&node.traffic_density.to_le_bytes());
            buf.extend_from_slice(&node.crossing_count.to_le_bytes());
        }
    }

    for c in &resp.corridors {
        let n = c.nodes.len().min(u16::MAX as usize) as u16;
        buf.extend_from_slice(&c.id.to_le_bytes());
        buf.extend_from_slice(&(c.total_crossings.min(u32::MAX as u64) as u32).to_le_bytes());
        buf.extend_from_slice(&c.width_km.to_le_bytes());
        buf.extend_from_slice(&c.intensity.to_le_bytes());
        buf.extend_from_slice(&c.mean_heading_deg.to_le_bytes());
        buf.extend_from_slice(&n.to_le_bytes());
        buf.push(c.dir_bin);
        buf.push(c.dominant_phase);
        for node in c.nodes.iter().take(n as usize) {
            buf.extend_from_slice(&(node.lat_deg as f32).to_le_bytes());
            buf.extend_from_slice(&(node.lon_deg as f32).to_le_bytes());
            buf.extend_from_slice(&node.alt_m.to_le_bytes());
            buf.extend_from_slice(&node.heading_deg.to_le_bytes());
            buf.extend_from_slice(&node.coherence.to_le_bytes());
            buf.extend_from_slice(&node.crossing_count.to_le_bytes());
        }
    }

    buf
}

/// Convert `u8` H3 resolution into `h3o::Resolution`.
pub fn parse_h3_resolution(res: u8) -> Resolution {
    match res {
        3 => Resolution::Three,
        4 => Resolution::Four,
        5 => Resolution::Five,
        6 => Resolution::Six,
        7 => Resolution::Seven,
        _ => Resolution::Six,
    }
}

/// Compute great-circle step endpoint `(lat, lon)` from `(lat, lon)` moving `dist_km` along `bearing_deg`.
#[cfg(test)]
fn step_point(lat_deg: f64, lon_deg: f64, bearing_deg: f64, dist_km: f64) -> (f64, f64) {
    let r = 6371.0088;
    let d = dist_km / r;
    let b = bearing_deg.to_radians();
    let lat1 = lat_deg.to_radians();
    let lon1 = lon_deg.to_radians();
    let lat2 = (lat1.sin() * d.cos() + lat1.cos() * d.sin() * b.cos()).asin();
    let lon2 = lon1
        + (b.sin() * d.sin() * lat1.cos()).atan2(d.cos() - lat1.sin() * lat2.sin());
    (lat2.to_degrees(), ((lon2.to_degrees() + 540.0) % 360.0) - 180.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geo::lat_lon_to_h3;

    #[test]
    fn alt_band_excludes_missing_and_invalid_airborne_altitudes() {
        assert_eq!(classify_alt_band(Some(1), None, None), 0);
        assert_eq!(classify_alt_band(Some(0), None, None), ALT_BAND_UNKNOWN);
        assert_eq!(classify_alt_band(Some(0), Some(-5_000), None), ALT_BAND_UNKNOWN);
        assert_eq!(classify_alt_band(Some(0), Some(80_000), None), ALT_BAND_UNKNOWN);
        assert_eq!(classify_alt_band(Some(0), Some(3_000), None), 1);
        assert_eq!(classify_alt_band(Some(0), Some(10_000), None), 2);
        assert_eq!(classify_alt_band(Some(0), Some(20_000), None), 3);
        assert_eq!(classify_alt_band(Some(0), Some(30_000), None), 4);
        assert_eq!(classify_alt_band(Some(0), Some(38_000), None), 5);
        // Falls back to geometric altitude when barometric is missing
        assert_eq!(classify_alt_band(Some(0), None, Some(35_000)), 5);
    }

    #[test]
    fn opposing_directions_do_not_cancel() {
        let east_bin = classify_dir_bin(Some(0), Some(90.0));
        let west_bin = classify_dir_bin(Some(0), Some(270.0));
        assert_eq!(east_bin, 2);
        assert_eq!(west_bin, 6);
        assert_ne!(east_bin, west_bin);
        assert!(!dir_bins_compatible(east_bin, west_bin));

        // Wraparound across North (355 deg and 5 deg both map to bin 0)
        assert_eq!(classify_dir_bin(Some(0), Some(355.0)), 0);
        assert_eq!(classify_dir_bin(Some(0), Some(5.0)), 0);

        let sum_sin = 355.0_f64.to_radians().sin() + 5.0_f64.to_radians().sin();
        let sum_cos = 355.0_f64.to_radians().cos() + 5.0_f64.to_radians().cos();
        let (mean, r, disp) = circular_stats(sum_sin, sum_cos, 2);
        assert!(mean < 0.5 || mean > 359.5, "mean={mean}");
        assert!(r > 0.99, "coherence={r}");
        assert!(disp < 10.0, "disp={disp}");
    }

    #[test]
    fn traffic_density_is_invariant_to_sampling_frequency() {
        let b_low_hz = RawFlowBucket {
            h3_cell: lat_lon_to_h3(50.0777, 19.7848, Resolution::Six).unwrap(),
            alt_band: 4,
            dir_bin: 2,
            observation_count: 100,
            aircraft_count: 10,
            crossing_count: 12,
            sum_lat: 50.0777 * 100.0,
            sum_lon: 19.7848 * 100.0,
            sum_alt_m: 10_000.0 * 100.0,
            alt_count: 100,
            sum_sin: 100.0,
            sum_cos: 0.0,
            dir_count: 100,
            sum_speed_kt: 450.0 * 100.0,
            speed_count: 100,
            sum_vrate_fpm: 0.0,
            vrate_count: 100,
            climb_obs: 0,
            descent_obs: 0,
            cruise_obs: 100,
            ground_obs: 0,
        };
        let mut b_high_hz = b_low_hz.clone();
        b_high_hz.observation_count = 1_000;
        b_high_hz.sum_lat = 50.0777 * 1_000.0;
        b_high_hz.sum_lon = 19.7848 * 1_000.0;
        b_high_hz.sum_alt_m = 10_000.0 * 1_000.0;
        b_high_hz.alt_count = 1_000;
        b_high_hz.sum_sin = 1_000.0;
        b_high_hz.dir_count = 1_000;
        b_high_hz.sum_speed_kt = 450.0 * 1_000.0;
        b_high_hz.speed_count = 1_000;
        b_high_hz.cruise_obs = 1_000;

        let c1 = FlowCell::from_raw(&b_low_hz, 6, 24.0).unwrap();
        let c2 = FlowCell::from_raw(&b_high_hz, 6, 24.0).unwrap();
        assert_eq!(c1.crossing_count, c2.crossing_count);
        assert!((c1.traffic_density - c2.traffic_density).abs() < 1e-6);
    }

    #[test]
    fn stream_chaining_connects_neighbors_and_never_bridges_gaps() {
        // Build 4 contiguous eastbound H3 res-6 cells, then leave a 40 km gap, then 3 more.
        let mut cells = Vec::new();
        let mut seen = HashSet::new();
        for step in [0.0, 5.5, 11.0, 16.5, 60.0, 65.5, 71.0] {
            let (lat, lon) = step_point(50.0777, 19.7848, 90.0, step);
            let h3 = lat_lon_to_h3(lat, lon, Resolution::Six).unwrap();
            if !seen.insert(h3) {
                continue;
            }
            cells.push(FlowCell {
                h3_cell: h3,
                h3_res: 6,
                alt_band: 4,
                dir_bin: 2,
                lat_deg: lat,
                lon_deg: lon,
                mean_alt_m: 10_000.0,
                mean_heading_deg: 90.0,
                coherence: 0.95,
                dispersion_deg: 18.0,
                mean_speed_kt: 450.0,
                mean_vrate_fpm: 0.0,
                observation_count: 500,
                aircraft_count: 40,
                crossing_count: 50,
                traffic_density: 0.05,
                dominant_phase: PHASE_CRUISE,
                climb_ratio: 0.0,
                descent_ratio: 0.0,
                cruise_ratio: 1.0,
                ground_ratio: 0.0,
            });
        }

        let (streams, corridors) = build_streams_and_corridors(&cells, 6, 64, 16);
        // Must produce 2 separate streams (never bridging the 40 km empty gap!)
        assert_eq!(streams.len(), 2, "expected 2 disconnected streams, got {}", streams.len());
        assert!(!corridors.is_empty());
        for s in &streams {
            for w in s.nodes.windows(2) {
                let d_km = crate::geo::haversine_distance_m(
                    w[0].lat_deg,
                    w[0].lon_deg,
                    w[1].lat_deg,
                    w[1].lon_deg,
                ) / 1000.0;
                assert!(d_km < 12.0, "stream bridged a gap of {d_km:.1} km");
            }
        }
    }

    #[test]
    fn fsf1_binary_encoding_header_is_valid() {
        let resp = FlowFieldResponse {
            h3_res: 6,
            cell_area_km2: h3_avg_cell_area_km2(6),
            cell_edge_km: h3_avg_edge_km(6),
            start: "2026-12-12T00:00:00Z".to_string(),
            end: "2026-12-13T00:00:00Z".to_string(),
            window_hours: 24.0,
            source_table: "flow_cells_hourly".to_string(),
            total_observations: 12345,
            total_crossings: 678,
            invalid_alt_excluded: 9,
            limit_hit: false,
            cells: Vec::new(),
            streams: Vec::new(),
            corridors: Vec::new(),
        };
        let bytes = encode_fsf1(&resp);
        assert_eq!(&bytes[0..4], b"FSF1");
        assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), 1);
        assert_eq!(bytes[6], 6);
        assert_eq!(bytes[7], 2); // source_is_precomputed
        assert_eq!(bytes.len(), 44);
    }
}
