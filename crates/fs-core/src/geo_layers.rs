//! Locally hosted spatial geographic vector tile index and compact `FSG1` binary encoder.
//!
//! Supports Natural Earth GeoJSON (Public Domain) for global/regional context and
//! OpenStreetMap Overpass JSON extracts (ODbL 1.0) for local roads, rivers, and
//! airport infrastructure (taxiways, aprons, terminals, hangars, service roads).

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum GeoLod {
    Regional = 0,
    Local = 1,
    Airport = 2,
}

impl GeoLod {
    pub fn from_str_name(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "regional" | "0" => Some(Self::Regional),
            "local" | "1" => Some(Self::Local),
            "airport" | "2" => Some(Self::Airport),
            _ => None,
        }
    }

    pub fn dir_name(self) -> &'static str {
        match self {
            Self::Regional => "regional",
            Self::Local => "local",
            Self::Airport => "airport",
        }
    }

    /// Angular tile size in degrees for this LOD.
    pub fn tile_deg(self) -> f64 {
        match self {
            Self::Regional => 2.0,
            Self::Local => 0.5,
            Self::Airport => 0.1,
        }
    }

    /// Douglas-Peucker simplification tolerance in degrees for this LOD.
    pub fn simplify_tol_deg(self) -> f64 {
        match self {
            Self::Regional => 0.006,
            Self::Local => 0.0008,
            Self::Airport => 0.00004,
        }
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GeoCategory {
    Coastline = 0,
    Border = 1,
    River = 2,
    Lake = 3,
    Urban = 4,
    RoadMajor = 5,
    AirportBoundary = 6,
    Taxiway = 7,
    Apron = 8,
    Terminal = 9,
    Hangar = 10,
    ServiceRoad = 11,
    CityPoint = 12,
    ParkingPosition = 13,
    Helipad = 14,
    OsmRunway = 15,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeoGeomKind {
    Polyline = 0,
    ClosedRing = 1,
    Point = 2,
}

#[derive(Debug, Clone)]
pub struct GeoFeature {
    pub category: GeoCategory,
    pub kind: GeoGeomKind,
    /// Sequence of (lat_e6, lon_e6) coordinates.
    pub points: Vec<(i32, i32)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoStoreSummary {
    pub loaded: bool,
    #[serde(default = "default_storage_mode")]
    pub storage_mode: String,
    #[serde(default)]
    pub disk_bytes: u64,
    pub regional_tiles: usize,
    pub local_tiles: usize,
    pub airport_tiles: usize,
    pub total_features: usize,
    pub sources: Vec<String>,
    pub attribution: Vec<String>,
}

fn default_storage_mode() -> String {
    "in-memory".to_string()
}

/// In-memory spatially tiled geographic vector store.
#[derive(Debug, Default)]
pub struct GeoTileStore {
    regional: HashMap<(i32, i32), Vec<GeoFeature>>,
    local: HashMap<(i32, i32), Vec<GeoFeature>>,
    airport: HashMap<(i32, i32), Vec<GeoFeature>>,
    total_features: usize,
    sources: Vec<String>,
}

impl GeoTileStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn summary(&self) -> GeoStoreSummary {
        GeoStoreSummary {
            loaded: self.total_features > 0,
            storage_mode: "in-memory".to_string(),
            disk_bytes: 0,
            regional_tiles: self.regional.len(),
            local_tiles: self.local.len(),
            airport_tiles: self.airport.len(),
            total_features: self.total_features,
            sources: self.sources.clone(),
            attribution: default_attribution(),
        }
    }

    pub fn add_source_note(&mut self, note: String) {
        self.sources.push(note);
    }

    /// Stream a QLever/OSM WKT TSV file (`?wkt` header + one WKT geometry per line)
    /// and insert simplified features into the specified LOD.
    pub fn load_wkt_tsv(
        &mut self,
        path: &Path,
        category: GeoCategory,
        lod: GeoLod,
        include_points: bool,
    ) -> Result<usize> {
        let file = File::open(path).with_context(|| format!("open WKT TSV {}", path.display()))?;
        let reader = BufReader::with_capacity(256 * 1024, file);
        let tol = lod.simplify_tol_deg();
        let mut added = 0usize;

        for (idx, line_res) in reader.lines().enumerate() {
            let line = line_res?;
            if idx == 0 && line.starts_with('?') {
                continue;
            }
            let trimmed = line.trim().trim_matches('"');
            if trimmed.is_empty() {
                continue;
            }
            added += self.ingest_wkt_str(trimmed, category, lod, tol, include_points);
        }
        Ok(added)
    }

    pub fn ingest_wkt_str(
        &mut self,
        wkt: &str,
        category: GeoCategory,
        lod: GeoLod,
        tol: f64,
        include_points: bool,
    ) -> usize {
        let mut s = wkt.trim();
        // Strip optional SRID=4326; or <http://...> prefix
        if let Some(semi) = s.find(';') {
            s = s[semi + 1..].trim();
        }
        if let Some(gt) = s.rfind('>') {
            if s.starts_with('<') {
                s = s[gt + 1..].trim();
            }
        }
        let upper_prefix: String = s.chars().take(18).collect::<String>().to_ascii_uppercase();
        let mut added = 0usize;

        if upper_prefix.starts_with("POINT") {
            if !include_points {
                return 0;
            }
            if let Some(inner) = extract_paren_body(s) {
                let pts = parse_wkt_coord_seq(inner);
                if let Some(&(lat, lon)) = pts.first() {
                    self.insert_feature(
                        lod,
                        GeoFeature {
                            category,
                            kind: GeoGeomKind::Point,
                            points: vec![(to_e6(lat), to_e6(lon))],
                        },
                    );
                    added += 1;
                }
            }
        } else if upper_prefix.starts_with("LINESTRING") {
            if let Some(inner) = extract_paren_body(s) {
                let pts = parse_wkt_coord_seq(inner);
                added += self.insert_simplified_seq(&pts, category, GeoGeomKind::Polyline, lod, tol);
            }
        } else if upper_prefix.starts_with("MULTILINESTRING") {
            if let Some(inner) = extract_paren_body(s) {
                for seg in split_top_level_groups(inner) {
                    let pts = parse_wkt_coord_seq(seg);
                    added += self.insert_simplified_seq(&pts, category, GeoGeomKind::Polyline, lod, tol);
                }
            }
        } else if upper_prefix.starts_with("POLYGON") {
            if let Some(inner) = extract_paren_body(s) {
                // Only outer ring (first group) to keep outlines clean and minimal
                if let Some(outer) = split_top_level_groups(inner).into_iter().next() {
                    let pts = parse_wkt_coord_seq(outer);
                    added += self.insert_simplified_seq(&pts, category, GeoGeomKind::ClosedRing, lod, tol);
                }
            }
        } else if upper_prefix.starts_with("MULTIPOLYGON") {
            if let Some(inner) = extract_paren_body(s) {
                for poly in split_top_level_groups(inner) {
                    if let Some(outer) = split_top_level_groups(poly).into_iter().next() {
                        let pts = parse_wkt_coord_seq(outer);
                        added += self.insert_simplified_seq(&pts, category, GeoGeomKind::ClosedRing, lod, tol);
                    }
                }
            }
        }
        added
    }

    fn insert_simplified_seq(
        &mut self,
        pts: &[(f64, f64)],
        category: GeoCategory,
        kind: GeoGeomKind,
        lod: GeoLod,
        tol: f64,
    ) -> usize {
        if pts.len() < 2 {
            return 0;
        }
        let simp = simplify_dp(pts, tol);
        if simp.len() < 2 {
            return 0;
        }
        let e6_pts: Vec<(i32, i32)> = simp.into_iter().map(|(la, lo)| (to_e6(la), to_e6(lo))).collect();
        self.insert_feature(
            lod,
            GeoFeature {
                category,
                kind,
                points: e6_pts,
            },
        );
        1
    }

    /// Persist all indexed tiles to disk as `{out_dir}/{lod}/{tx}/{ty}.fsg1` + `manifest.json`.
    pub fn write_disk_tiles(&self, out_dir: &Path) -> Result<GeoStoreSummary> {
        fs::create_dir_all(out_dir)
            .with_context(|| format!("create geo tile output dir {}", out_dir.display()))?;
        let mut total_bytes: u64 = 0;

        for (lod, map) in [
            (GeoLod::Regional, &self.regional),
            (GeoLod::Local, &self.local),
            (GeoLod::Airport, &self.airport),
        ] {
            let lod_dir = out_dir.join(lod.dir_name());
            fs::create_dir_all(&lod_dir)?;
            for (&(tx, ty), feats) in map {
                if feats.is_empty() {
                    continue;
                }
                let tx_dir = lod_dir.join(tx.to_string());
                fs::create_dir_all(&tx_dir)?;
                let tile_path = tx_dir.join(format!("{ty}.fsg1"));
                let bin = encode_features_fsg1(lod, feats);
                total_bytes += bin.len() as u64;
                fs::write(&tile_path, &bin)
                    .with_context(|| format!("write tile {}", tile_path.display()))?;
            }
        }

        let summary = GeoStoreSummary {
            loaded: self.total_features > 0,
            storage_mode: "on-demand-disk".to_string(),
            disk_bytes: total_bytes,
            regional_tiles: self.regional.len(),
            local_tiles: self.local.len(),
            airport_tiles: self.airport.len(),
            total_features: self.total_features,
            sources: self.sources.clone(),
            attribution: default_attribution(),
        };
        let manifest_path = out_dir.join("manifest.json");
        fs::write(&manifest_path, serde_json::to_string_pretty(&summary)?)
            .with_context(|| format!("write manifest {}", manifest_path.display()))?;
        Ok(summary)
    }

    pub fn load_directory(&mut self, root: &Path) -> Result<()> {
        let ne_dir = root.join("natural_earth");
        if ne_dir.is_dir() {
            let files: &[(&str, GeoCategory, GeoLod)] = &[
                ("ne_50m_coastline.geojson", GeoCategory::Coastline, GeoLod::Regional),
                ("ne_50m_admin_0_boundary_lines_land.geojson", GeoCategory::Border, GeoLod::Regional),
                ("ne_50m_rivers_lake_centerlines.geojson", GeoCategory::River, GeoLod::Regional),
                ("ne_50m_lakes.geojson", GeoCategory::Lake, GeoLod::Regional),
                ("ne_50m_urban_areas.geojson", GeoCategory::Urban, GeoLod::Regional),
                ("ne_50m_populated_places_simple.geojson", GeoCategory::CityPoint, GeoLod::Regional),
            ];
            for (fname, cat, lod) in files {
                let p = ne_dir.join(fname);
                if p.is_file() {
                    let count = self.load_geojson_file(&p, *cat, *lod)?;
                    self.sources.push(format!("natural_earth/{fname} ({count})"));
                }
            }
        }

        let osm_dir = root.join("osm");
        if osm_dir.is_dir() {
            for entry in fs::read_dir(&osm_dir).context("read osm geo dir")? {
                let entry = entry?;
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) != Some("json") {
                    continue;
                }
                let fname = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("osm.json")
                    .to_string();
                let is_airport = fname.contains("_airport");
                let lod = if is_airport { GeoLod::Airport } else { GeoLod::Local };
                let count = self.load_overpass_json_file(&path, lod)?;
                self.sources.push(format!("osm/{fname} ({count})"));
            }
        }
        Ok(())
    }

    pub fn load_geojson_file(
        &mut self,
        path: &Path,
        category: GeoCategory,
        lod: GeoLod,
    ) -> Result<usize> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("read geojson {}", path.display()))?;
        let val: Value = serde_json::from_str(&raw)
            .with_context(|| format!("parse geojson {}", path.display()))?;
        let features = val
            .get("features")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let tol = lod.simplify_tol_deg();
        let mut added = 0usize;
        for f in &features {
            let Some(geom) = f.get("geometry") else { continue };
            let Some(gtype) = geom.get("type").and_then(|v| v.as_str()) else { continue };
            let Some(coords) = geom.get("coordinates") else { continue };

            match gtype {
                "Point" => {
                    if let Some((lat, lon)) = parse_lon_lat_pair(coords) {
                        self.insert_feature(
                            lod,
                            GeoFeature {
                                category,
                                kind: GeoGeomKind::Point,
                                points: vec![(to_e6(lat), to_e6(lon))],
                            },
                        );
                        added += 1;
                    }
                }
                "LineString" => {
                    added += self.ingest_coord_ring(coords, category, GeoGeomKind::Polyline, lod, tol);
                }
                "MultiLineString" => {
                    if let Some(lines) = coords.as_array() {
                        for line in lines {
                            added += self.ingest_coord_ring(line, category, GeoGeomKind::Polyline, lod, tol);
                        }
                    }
                }
                "Polygon" => {
                    if let Some(rings) = coords.as_array()
                        && let Some(outer) = rings.first()
                    {
                        added += self.ingest_coord_ring(outer, category, GeoGeomKind::ClosedRing, lod, tol);
                    }
                }
                "MultiPolygon" => {
                    if let Some(polys) = coords.as_array() {
                        for poly in polys {
                            if let Some(rings) = poly.as_array()
                                && let Some(outer) = rings.first()
                            {
                                added += self.ingest_coord_ring(outer, category, GeoGeomKind::ClosedRing, lod, tol);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(added)
    }

    pub fn load_overpass_json_file(&mut self, path: &Path, lod: GeoLod) -> Result<usize> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("read overpass json {}", path.display()))?;
        let val: Value = serde_json::from_str(&raw)
            .with_context(|| format!("parse overpass json {}", path.display()))?;
        let elements = val
            .get("elements")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let tol = lod.simplify_tol_deg();
        let mut added = 0usize;
        for el in &elements {
            if el.get("type").and_then(|v| v.as_str()) != Some("way") {
                continue;
            }
            let Some(tags) = el.get("tags").and_then(|v| v.as_object()) else {
                continue;
            };
            let Some(geom) = el.get("geometry").and_then(|v| v.as_array()) else {
                continue;
            };

            let (cat, kind) = match classify_osm_tags(tags) {
                Some(c) => c,
                None => continue,
            };

            let mut pts = Vec::with_capacity(geom.len());
            for node in geom {
                if let (Some(lat), Some(lon)) = (
                    node.get("lat").and_then(|v| v.as_f64()),
                    node.get("lon").and_then(|v| v.as_f64()),
                ) {
                    pts.push((lat, lon));
                }
            }
            if pts.len() < 2 {
                continue;
            }
            let simp = simplify_dp(&pts, tol);
            if simp.len() < 2 {
                continue;
            }
            let e6_pts: Vec<(i32, i32)> = simp.into_iter().map(|(la, lo)| (to_e6(la), to_e6(lo))).collect();
            self.insert_feature(
                lod,
                GeoFeature {
                    category: cat,
                    kind,
                    points: e6_pts,
                },
            );
            added += 1;
        }
        Ok(added)
    }

    fn ingest_coord_ring(
        &mut self,
        arr_val: &Value,
        category: GeoCategory,
        kind: GeoGeomKind,
        lod: GeoLod,
        tol: f64,
    ) -> usize {
        let Some(arr) = arr_val.as_array() else { return 0 };
        let mut pts = Vec::with_capacity(arr.len());
        for item in arr {
            if let Some(p) = parse_lon_lat_pair(item) {
                pts.push(p);
            }
        }
        if pts.len() < 2 {
            return 0;
        }
        let simp = simplify_dp(&pts, tol);
        if simp.len() < 2 {
            return 0;
        }
        let e6_pts: Vec<(i32, i32)> = simp.into_iter().map(|(la, lo)| (to_e6(la), to_e6(lo))).collect();
        self.insert_feature(
            lod,
            GeoFeature {
                category,
                kind,
                points: e6_pts,
            },
        );
        1
    }

    pub fn insert_feature(&mut self, lod: GeoLod, feat: GeoFeature) {
        if feat.points.is_empty() {
            return;
        }
        let mut min_lat = f64::INFINITY;
        let mut max_lat = f64::NEG_INFINITY;
        let mut min_lon = f64::INFINITY;
        let mut max_lon = f64::NEG_INFINITY;
        for &(la, lo) in &feat.points {
            let lat = la as f64 * 1e-6;
            let lon = lo as f64 * 1e-6;
            if lat < min_lat { min_lat = lat; }
            if lat > max_lat { max_lat = lat; }
            if lon < min_lon { min_lon = lon; }
            if lon > max_lon { max_lon = lon; }
        }

        let step = lod.tile_deg();
        let tx0 = ((min_lon + 180.0) / step).floor() as i32;
        let tx1 = ((max_lon + 180.0) / step).floor() as i32;
        let ty0 = ((min_lat + 90.0) / step).floor() as i32;
        let ty1 = ((max_lat + 90.0) / step).floor() as i32;

        // Split long polylines/rings that span many tiles into overlapping 48-point chunks
        // so continental coastlines & rivers stay 100% intact without duplicating full continents into every tile.
        if (tx1 - tx0) > 12 || (ty1 - ty0) > 12 {
            if feat.points.len() > 48 {
                let mut pts = feat.points.clone();
                if feat.kind == GeoGeomKind::ClosedRing && pts.first() != pts.last() {
                    pts.push(pts[0]);
                }
                let mut idx = 0usize;
                while idx + 1 < pts.len() {
                    let end = (idx + 48).min(pts.len());
                    let chunk = pts[idx..end].to_vec();
                    if chunk.len() >= 2 {
                        self.insert_feature_single(
                            lod,
                            GeoFeature {
                                category: feat.category,
                                kind: GeoGeomKind::Polyline,
                                points: chunk,
                            },
                        );
                    }
                    if end == pts.len() {
                        break;
                    }
                    idx = end - 1;
                }
                self.total_features += 1;
                return;
            }
        }

        self.insert_feature_single(lod, feat);
        self.total_features += 1;
    }

    fn insert_feature_single(&mut self, lod: GeoLod, feat: GeoFeature) {
        if feat.points.is_empty() {
            return;
        }
        let mut min_lat = f64::INFINITY;
        let mut max_lat = f64::NEG_INFINITY;
        let mut min_lon = f64::INFINITY;
        let mut max_lon = f64::NEG_INFINITY;
        for &(la, lo) in &feat.points {
            let lat = la as f64 * 1e-6;
            let lon = lo as f64 * 1e-6;
            if lat < min_lat { min_lat = lat; }
            if lat > max_lat { max_lat = lat; }
            if lon < min_lon { min_lon = lon; }
            if lon > max_lon { max_lon = lon; }
        }
        let step = lod.tile_deg();
        let tx0 = ((min_lon + 180.0) / step).floor() as i32;
        let tx1 = ((max_lon + 180.0) / step).floor() as i32;
        let ty0 = ((min_lat + 90.0) / step).floor() as i32;
        let ty1 = ((max_lat + 90.0) / step).floor() as i32;

        // Guard against antimeridian-wrapping edges spanning > 40 tiles
        if (tx1 - tx0) > 40 || (ty1 - ty0) > 40 {
            return;
        }

        let map = match lod {
            GeoLod::Regional => &mut self.regional,
            GeoLod::Local => &mut self.local,
            GeoLod::Airport => &mut self.airport,
        };
        for tx in tx0..=tx1 {
            for ty in ty0..=ty1 {
                map.entry((tx, ty)).or_default().push(feat.clone());
            }
        }
    }

    /// Encode a single spatial tile into compact binary `FSG1` format.
    pub fn encode_tile_fsg1(&self, lod: GeoLod, tx: i32, ty: i32) -> Vec<u8> {
        let map = match lod {
            GeoLod::Regional => &self.regional,
            GeoLod::Local => &self.local,
            GeoLod::Airport => &self.airport,
        };
        match map.get(&(tx, ty)) {
            Some(feats) if !feats.is_empty() => encode_features_fsg1(lod, feats),
            _ => encode_empty_fsg1(lod),
        }
    }
}

pub fn default_attribution() -> Vec<String> {
    vec![
        "Natural Earth (Public Domain) — global 1:50m & 1:10m coastlines, international boundaries, major rivers, major lakes, simplified urban areas".to_string(),
        "OpenStreetMap contributors (ODbL 1.0) — global aerodrome boundaries, runways, taxiways, taxilanes, aprons, terminals, hangars, parking positions, helipads".to_string(),
        "OurAirports (Public Domain) — global airport reference points and primary runway geometry".to_string(),
    ]
}

pub fn encode_empty_fsg1(lod: GeoLod) -> Vec<u8> {
    let mut buf = Vec::with_capacity(16);
    buf.extend_from_slice(b"FSG1");
    buf.push(lod as u8);
    buf.extend_from_slice(&[0u8; 3]);
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf
}

pub fn encode_features_fsg1(lod: GeoLod, feats: &[GeoFeature]) -> Vec<u8> {
    let total_pts: usize = feats.iter().map(|f| f.points.len()).sum();
    let mut buf = Vec::with_capacity(16 + feats.len() * 8 + total_pts * 8);
    buf.extend_from_slice(b"FSG1");
    buf.push(lod as u8);
    buf.extend_from_slice(&[0u8; 3]);
    buf.extend_from_slice(&(feats.len() as u32).to_le_bytes());
    buf.extend_from_slice(&(total_pts as u32).to_le_bytes());

    for f in feats {
        buf.push(f.category as u8);
        buf.push(f.kind as u8);
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&(f.points.len() as u32).to_le_bytes());
    }
    for f in feats {
        for &(lat_e6, lon_e6) in &f.points {
            buf.extend_from_slice(&lat_e6.to_le_bytes());
            buf.extend_from_slice(&lon_e6.to_le_bytes());
        }
    }
    buf
}

/// On-demand disk-backed `FSG1` tile reader with a bounded in-memory LRU cache.
/// Loads ONLY `manifest.json` at server startup (~0 MB RAM, < 1 ms).
pub struct DiskGeoTileStore {
    root: PathBuf,
    summary: GeoStoreSummary,
    max_cache_entries: usize,
    cache: Mutex<DiskTileLru>,
}

#[derive(Default)]
struct DiskTileLru {
    tick: u64,
    map: HashMap<(GeoLod, i32, i32), (u64, Vec<u8>)>,
    hits: u64,
    misses: u64,
}

impl DiskGeoTileStore {
    pub fn open(root: &Path, max_cache_entries: usize) -> Result<Self> {
        let manifest_path = root.join("manifest.json");
        let raw = fs::read_to_string(&manifest_path)
            .with_context(|| format!("read geo tile manifest {}", manifest_path.display()))?;
        let summary: GeoStoreSummary =
            serde_json::from_str(&raw).context("parse geo tile manifest.json")?;
        Ok(Self {
            root: root.to_path_buf(),
            summary,
            max_cache_entries: max_cache_entries.max(16),
            cache: Mutex::new(DiskTileLru::default()),
        })
    }

    pub fn summary(&self) -> GeoStoreSummary {
        self.summary.clone()
    }

    pub fn cache_stats(&self) -> (usize, u64, u64) {
        let guard = self.cache.lock().unwrap();
        (guard.map.len(), guard.hits, guard.misses)
    }

    /// Read a single `FSG1` tile from the bounded LRU cache or on demand from disk.
    pub fn read_tile_fsg1(&self, lod: GeoLod, tx: i32, ty: i32) -> Vec<u8> {
        let key = (lod, tx, ty);
        {
            let mut guard = self.cache.lock().unwrap();
            guard.tick += 1;
            let now = guard.tick;
            if let Some((last_used, bytes)) = guard.map.get_mut(&key) {
                *last_used = now;
                let out = bytes.clone();
                guard.hits += 1;
                return out;
            }
            guard.misses += 1;
        }

        let tile_path = self
            .root
            .join(lod.dir_name())
            .join(tx.to_string())
            .join(format!("{ty}.fsg1"));

        let bytes = match fs::read(&tile_path) {
            Ok(b) if b.len() >= 16 && &b[0..4] == b"FSG1" => b,
            _ => encode_empty_fsg1(lod),
        };

        let mut guard = self.cache.lock().unwrap();
        guard.tick += 1;
        let now = guard.tick;
        if guard.map.len() >= self.max_cache_entries {
            if let Some(oldest_key) = guard
                .map
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| *k)
            {
                guard.map.remove(&oldest_key);
            }
        }
        guard.map.insert(key, (now, bytes.clone()));
        bytes
    }
}

/// Unified tile provider used by `fs-server`: prefers on-demand disk-backed `FSG1` tiles
/// (`manifest.json` only at startup, ~0 MB RAM), with automatic fallback to in-memory loading.
pub enum GeoTileProvider {
    Disk(DiskGeoTileStore),
    Memory(GeoTileStore),
}

impl GeoTileProvider {
    pub fn open_auto(dir: &Path, max_cache_entries: usize) -> Result<Self> {
        if dir.join("manifest.json").is_file() {
            Ok(Self::Disk(DiskGeoTileStore::open(dir, max_cache_entries)?))
        } else {
            let mut mem = GeoTileStore::new();
            if dir.is_dir() {
                mem.load_directory(dir)?;
            }
            Ok(Self::Memory(mem))
        }
    }

    pub fn summary(&self) -> GeoStoreSummary {
        match self {
            Self::Disk(d) => d.summary(),
            Self::Memory(m) => m.summary(),
        }
    }

    pub fn cache_stats(&self) -> (usize, u64, u64) {
        match self {
            Self::Disk(d) => d.cache_stats(),
            Self::Memory(_) => (0, 0, 0),
        }
    }

    pub fn get_tile_fsg1(&self, lod: GeoLod, tx: i32, ty: i32) -> Vec<u8> {
        match self {
            Self::Disk(d) => d.read_tile_fsg1(lod, tx, ty),
            Self::Memory(m) => m.encode_tile_fsg1(lod, tx, ty),
        }
    }
}

fn extract_paren_body(s: &str) -> Option<&str> {
    let start = s.find('(')?;
    let end = s.rfind(')')?;
    if end > start {
        Some(&s[start + 1..end])
    } else {
        None
    }
}

fn split_top_level_groups(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = None;
    for (i, ch) in s.char_indices() {
        match ch {
            '(' => {
                if depth == 0 {
                    start = Some(i + 1);
                }
                depth += 1;
            }
            ')' => {
                depth -= 1;
                if depth == 0 {
                    if let Some(st) = start {
                        out.push(&s[st..i]);
                    }
                    start = None;
                }
            }
            _ => {}
        }
    }
    out
}

fn parse_wkt_coord_seq(s: &str) -> Vec<(f64, f64)> {
    let mut pts = Vec::new();
    for pair in s.split(',') {
        let mut it = pair.split_whitespace();
        let Some(lon_s) = it.next() else { continue };
        let Some(lat_s) = it.next() else { continue };
        let Ok(lon) = lon_s.parse::<f64>() else { continue };
        let Ok(lat) = lat_s.parse::<f64>() else { continue };
        if lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) {
            pts.push((lat, lon));
        }
    }
    pts
}

fn to_e6(deg: f64) -> i32 {
    (deg * 1e6).round() as i32
}

fn parse_lon_lat_pair(val: &Value) -> Option<(f64, f64)> {
    let arr = val.as_array()?;
    if arr.len() < 2 {
        return None;
    }
    let lon = arr[0].as_f64()?;
    let lat = arr[1].as_f64()?;
    if lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) {
        Some((lat, lon))
    } else {
        None
    }
}

fn classify_osm_tags(tags: &serde_json::Map<String, Value>) -> Option<(GeoCategory, GeoGeomKind)> {
    let aeroway = tags.get("aeroway").and_then(|v| v.as_str());
    let building = tags.get("building").and_then(|v| v.as_str());
    let highway = tags.get("highway").and_then(|v| v.as_str());
    let waterway = tags.get("waterway").and_then(|v| v.as_str());

    if let Some(aw) = aeroway {
        return match aw {
            "taxiway" | "taxilane" => Some((GeoCategory::Taxiway, GeoGeomKind::Polyline)),
            "apron" => Some((GeoCategory::Apron, GeoGeomKind::ClosedRing)),
            "terminal" => Some((GeoCategory::Terminal, GeoGeomKind::ClosedRing)),
            "hangar" => Some((GeoCategory::Hangar, GeoGeomKind::ClosedRing)),
            "aerodrome" => Some((GeoCategory::AirportBoundary, GeoGeomKind::ClosedRing)),
            _ => None,
        };
    }
    if let Some(b) = building {
        return match b {
            "terminal" => Some((GeoCategory::Terminal, GeoGeomKind::ClosedRing)),
            "hangar" => Some((GeoCategory::Hangar, GeoGeomKind::ClosedRing)),
            _ => None,
        };
    }
    if let Some(hw) = highway {
        return match hw {
            "motorway" | "trunk" | "primary" | "secondary" => {
                Some((GeoCategory::RoadMajor, GeoGeomKind::Polyline))
            }
            "service" => Some((GeoCategory::ServiceRoad, GeoGeomKind::Polyline)),
            _ => None,
        };
    }
    if waterway == Some("river") {
        return Some((GeoCategory::River, GeoGeomKind::Polyline));
    }
    None
}

/// Iterative Douglas-Peucker polyline simplification in degree space.
pub fn simplify_dp(pts: &[(f64, f64)], tol: f64) -> Vec<(f64, f64)> {
    let n = pts.len();
    if n <= 2 || tol <= 0.0 {
        return pts.to_vec();
    }
    let tol_sq = tol * tol;
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    let mut stack = vec![(0usize, n - 1)];

    while let Some((start, end)) = stack.pop() {
        if end <= start + 1 {
            continue;
        }
        let (ax, ay) = pts[start];
        let (bx, by) = pts[end];
        let dx = bx - ax;
        let dy = by - ay;
        let len_sq = dx * dx + dy * dy;

        let mut max_d_sq = -1.0;
        let mut max_idx = start;
        for (i, &(px, py)) in pts.iter().enumerate().take(end).skip(start + 1) {
            let d_sq = if len_sq < 1e-18 {
                let ex = px - ax;
                let ey = py - ay;
                ex * ex + ey * ey
            } else {
                let t = ((px - ax) * dx + (py - ay) * dy) / len_sq;
                let tc = t.clamp(0.0, 1.0);
                let cx = ax + tc * dx;
                let cy = ay + tc * dy;
                let ex = px - cx;
                let ey = py - cy;
                ex * ex + ey * ey
            };
            if d_sq > max_d_sq {
                max_d_sq = d_sq;
                max_idx = i;
            }
        }

        if max_d_sq > tol_sq {
            keep[max_idx] = true;
            stack.push((start, max_idx));
            stack.push((max_idx, end));
        }
    }

    pts.iter()
        .enumerate()
        .filter_map(|(i, &p)| if keep[i] { Some(p) } else { None })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fsg1_tile_encodes_and_indexes_correctly() {
        let mut store = GeoTileStore::new();
        store.insert_feature(
            GeoLod::Airport,
            GeoFeature {
                category: GeoCategory::Taxiway,
                kind: GeoGeomKind::Polyline,
                points: vec![(50_077_000, 19_784_000), (50_078_000, 19_786_000)],
            },
        );
        let tx = ((19.784_f64 + 180.0) / 0.1).floor() as i32;
        let ty = ((50.077_f64 + 90.0) / 0.1).floor() as i32;
        let bin = store.encode_tile_fsg1(GeoLod::Airport, tx, ty);
        assert_eq!(&bin[0..4], b"FSG1");
        assert_eq!(bin[4], GeoLod::Airport as u8);
        let feat_cnt = u32::from_le_bytes(bin[8..12].try_into().unwrap());
        let pt_cnt = u32::from_le_bytes(bin[12..16].try_into().unwrap());
        assert_eq!(feat_cnt, 1);
        assert_eq!(pt_cnt, 2);
        assert_eq!(bin.len(), 16 + 8 + 16);
    }

    #[test]
    fn douglas_peucker_preserves_corners_and_reduces_collinear() {
        let pts = vec![
            (0.0, 0.0),
            (0.5, 0.0001),
            (1.0, 0.0),
            (1.0, 1.0),
        ];
        let simp = simplify_dp(&pts, 0.01);
        assert_eq!(simp.len(), 3);
        assert_eq!(simp[0], (0.0, 0.0));
        assert_eq!(simp[1], (1.0, 0.0));
        assert_eq!(simp[2], (1.0, 1.0));
    }

    #[test]
    fn wkt_parser_and_disk_tile_store_roundtrip() {
        let mut store = GeoTileStore::new();
        assert_eq!(
            store.ingest_wkt_str(
                "LINESTRING(19.784 50.077, 19.790 50.078)",
                GeoCategory::Taxiway,
                GeoLod::Airport,
                0.00001,
                false
            ),
            1
        );
        assert_eq!(
            store.ingest_wkt_str(
                "POLYGON((19.780 50.075, 19.782 50.075, 19.782 50.076, 19.780 50.075))",
                GeoCategory::Terminal,
                GeoLod::Airport,
                0.00001,
                false
            ),
            1
        );
        assert_eq!(
            store.ingest_wkt_str(
                "POINT(19.785 50.078)",
                GeoCategory::Helipad,
                GeoLod::Airport,
                0.00001,
                true
            ),
            1
        );

        let tmp = std::env::temp_dir().join(format!("fs_geo_disk_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let summary = store.write_disk_tiles(&tmp).expect("write disk tiles");
        assert_eq!(summary.storage_mode, "on-demand-disk");
        assert!(summary.disk_bytes > 40);
        assert_eq!(summary.airport_tiles, 1);

        let disk = DiskGeoTileStore::open(&tmp, 32).expect("open disk store");
        let tx = ((19.784_f64 + 180.0) / 0.1).floor() as i32;
        let ty = ((50.077_f64 + 90.0) / 0.1).floor() as i32;
        let bin = disk.read_tile_fsg1(GeoLod::Airport, tx, ty);
        assert_eq!(&bin[0..4], b"FSG1");
        let feat_cnt = u32::from_le_bytes(bin[8..12].try_into().unwrap());
        assert_eq!(feat_cnt, 3);

        // Missing tile returns valid empty 16-byte FSG1 header
        let empty = disk.read_tile_fsg1(GeoLod::Airport, 0, 0);
        assert_eq!(empty.len(), 16);
        assert_eq!(u32::from_le_bytes(empty[8..12].try_into().unwrap()), 0);

        let _ = fs::remove_dir_all(&tmp);
    }
}
