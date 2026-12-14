//! Offline global geographic & aviation `FSG1` disk tile builder (`fs-geo-tiles`).
//!
//! Preprocesses:
//! - Natural Earth 1:50m GeoJSON -> `regional/{tx}/{ty}.fsg1` (2.0 deg tiles)
//! - Natural Earth 1:10m GeoJSON + OSM aerodrome boundaries -> `local/{tx}/{ty}.fsg1` (0.5 deg tiles)
//! - Global OpenStreetMap aviation WKT TSVs -> `airport/{tx}/{ty}.fsg1` (0.1 deg tiles)
//!
//! Strictly minimal: coastlines, international boundaries, major rivers, major lakes,
//! simplified urban outlines, and global OSM aviation infrastructure (no general roads,
//! residential streets, ordinary buildings, satellite imagery, or DEM terrain).

use anyhow::Result;
use clap::Parser;
use fs_core::geo_layers::{GeoCategory, GeoLod, GeoTileStore};
use std::path::PathBuf;
use std::time::Instant;

#[derive(Parser, Debug)]
#[command(name = "fs-geo-tiles", about = "Build on-disk FSG1 global geographic & airport tiles")]
struct Cli {
    /// Directory containing Natural Earth 1:50m GeoJSON files.
    #[arg(long, default_value = "/home/user/flightshadow-data/geo/natural_earth")]
    ne50_dir: PathBuf,

    /// Directory containing Natural Earth 1:10m GeoJSON files.
    #[arg(long, default_value = "/home/user/flightshadow-data/geo-raw/ne_10m")]
    ne10_dir: PathBuf,

    /// Directory containing global OSM aviation WKT TSV files (from QLever OSM Planet).
    #[arg(long, default_value = "/home/user/flightshadow-data/geo-raw/osm_global")]
    osm_dir: PathBuf,

    /// Output directory for on-disk FSG1 tiles and manifest.json.
    #[arg(long, default_value = "/home/user/flightshadow-data/geo-tiles")]
    out_dir: PathBuf,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let t0 = Instant::now();
    let mut store = GeoTileStore::new();

    // 1. Regional LOD (2.0 deg): Natural Earth 1:50m (strictly minimal 5 layers)
    let ne50_files: &[(&str, GeoCategory)] = &[
        ("ne_50m_coastline.geojson", GeoCategory::Coastline),
        ("ne_50m_admin_0_boundary_lines_land.geojson", GeoCategory::Border),
        ("ne_50m_rivers_lake_centerlines.geojson", GeoCategory::River),
        ("ne_50m_lakes.geojson", GeoCategory::Lake),
        ("ne_50m_urban_areas.geojson", GeoCategory::Urban),
    ];
    for (fname, cat) in ne50_files {
        let p = cli.ne50_dir.join(fname);
        if p.is_file() {
            let t = Instant::now();
            let count = store.load_geojson_file(&p, *cat, GeoLod::Regional)?;
            store.add_source_note(format!("natural_earth_50m/{fname} ({count})"));
            eprintln!("  [regional] {fname}: {count} features in {:.2}s", t.elapsed().as_secs_f64());
        }
    }

    // 2. Local LOD (0.5 deg): Natural Earth 1:10m (strictly minimal 5 layers)
    let ne10_files: &[(&str, GeoCategory)] = &[
        ("ne_10m_coastline.geojson", GeoCategory::Coastline),
        ("ne_10m_admin_0_boundary_lines_land.geojson", GeoCategory::Border),
        ("ne_10m_rivers_lake_centerlines.geojson", GeoCategory::River),
        ("ne_10m_lakes.geojson", GeoCategory::Lake),
        ("ne_10m_urban_areas.geojson", GeoCategory::Urban),
    ];
    for (fname, cat) in ne10_files {
        let p = cli.ne10_dir.join(fname);
        if p.is_file() {
            let t = Instant::now();
            let count = store.load_geojson_file(&p, *cat, GeoLod::Local)?;
            store.add_source_note(format!("natural_earth_10m/{fname} ({count})"));
            eprintln!("  [local]    {fname}: {count} features in {:.2}s", t.elapsed().as_secs_f64());
        }
    }

    // 3. Global OSM Aviation Infrastructure (Airport LOD 0.1 deg; aerodrome boundaries also in Local LOD)
    let aerodrome_tsv = cli.osm_dir.join("aerodrome.tsv");
    if aerodrome_tsv.is_file() {
        let t = Instant::now();
        let count_loc = store.load_wkt_tsv(&aerodrome_tsv, GeoCategory::AirportBoundary, GeoLod::Local, false)?;
        let count_apt = store.load_wkt_tsv(&aerodrome_tsv, GeoCategory::AirportBoundary, GeoLod::Airport, false)?;
        store.add_source_note(format!("osm_global/aerodrome.tsv (local={count_loc}, airport={count_apt})"));
        eprintln!(
            "  [aerodrome] local={count_loc} airport={count_apt} in {:.2}s",
            t.elapsed().as_secs_f64()
        );
    }

    let osm_airport_files: &[(&str, GeoCategory, bool)] = &[
        ("runway.tsv", GeoCategory::OsmRunway, false),
        ("taxiway.tsv", GeoCategory::Taxiway, false),
        ("taxilane.tsv", GeoCategory::Taxiway, false),
        ("apron.tsv", GeoCategory::Apron, false),
        ("terminal.tsv", GeoCategory::Terminal, false),
        ("hangar.tsv", GeoCategory::Hangar, false),
        ("parking_position.tsv", GeoCategory::ParkingPosition, true),
        ("helipad.tsv", GeoCategory::Helipad, true),
    ];
    for (fname, cat, include_pts) in osm_airport_files {
        let p = cli.osm_dir.join(fname);
        if p.is_file() {
            let t = Instant::now();
            let count = store.load_wkt_tsv(&p, *cat, GeoLod::Airport, *include_pts)?;
            store.add_source_note(format!("osm_global/{fname} ({count})"));
            eprintln!("  [airport]  {fname}: {count} features in {:.2}s", t.elapsed().as_secs_f64());
        }
    }

    eprintln!("Writing on-disk FSG1 tiles to {} ...", cli.out_dir.display());
    if cli.out_dir.exists() {
        std::fs::remove_dir_all(&cli.out_dir)?;
    }
    let tw = Instant::now();
    let summary = store.write_disk_tiles(&cli.out_dir)?;
    eprintln!(
        "Done in {:.2}s (write {:.2}s): total_features={}, tiles(reg={}, loc={}, apt={}), disk={:.2} MB",
        t0.elapsed().as_secs_f64(),
        tw.elapsed().as_secs_f64(),
        summary.total_features,
        summary.regional_tiles,
        summary.local_tiles,
        summary.airport_tiles,
        summary.disk_bytes as f64 / (1024.0 * 1024.0)
    );
    Ok(())
}
