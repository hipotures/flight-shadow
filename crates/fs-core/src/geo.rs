//! Geospatial primitives: WGS84 <-> ECEF <-> ENU, geodesic distance, and H3 spatial indexing.

use h3o::{LatLng, Resolution};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// WGS84 semi-major axis in meters.
pub const WGS84_A: f64 = 6_378_137.0;
/// WGS84 flattening.
pub const WGS84_F: f64 = 1.0 / 298.257_223_563;
/// WGS84 first eccentricity squared.
pub const WGS84_E2: f64 = WGS84_F * (2.0 - WGS84_F);
/// Mean Earth radius in meters for Haversine calculations.
pub const EARTH_MEAN_RADIUS_M: f64 = 6_371_008.8;
/// Feet to meters conversion factor.
pub const FEET_TO_METERS: f64 = 0.3048;

/// Deterministic 32-bit source identifier derived from an `import_id`.
pub fn deterministic_source_id(import_id: &str) -> u32 {
    let digest = Sha256::digest(import_id.as_bytes());
    u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]])
}

/// Convert WGS84 geodetic coordinates (degrees, ellipsoidal height in meters) to ECEF meters.
pub fn wgs84_to_ecef(lat_deg: f64, lon_deg: f64, alt_m: f64) -> [f64; 3] {
    let lat = lat_deg.to_radians();
    let lon = lon_deg.to_radians();
    let sin_lat = lat.sin();
    let cos_lat = lat.cos();
    let sin_lon = lon.sin();
    let cos_lon = lon.cos();

    let n = WGS84_A / (1.0 - WGS84_E2 * sin_lat * sin_lat).sqrt();
    let x = (n + alt_m) * cos_lat * cos_lon;
    let y = (n + alt_m) * cos_lat * sin_lon;
    let z = (n * (1.0 - WGS84_E2) + alt_m) * sin_lat;
    [x, y, z]
}

/// Convert a target WGS84 position to local East-North-Up (ENU) meters relative to an observer origin.
pub fn wgs84_to_enu(
    lat_deg: f64,
    lon_deg: f64,
    alt_m: f64,
    origin_lat_deg: f64,
    origin_lon_deg: f64,
    origin_alt_m: f64,
) -> [f64; 3] {
    let target = wgs84_to_ecef(lat_deg, lon_deg, alt_m);
    let origin = wgs84_to_ecef(origin_lat_deg, origin_lon_deg, origin_alt_m);
    let dx = target[0] - origin[0];
    let dy = target[1] - origin[1];
    let dz = target[2] - origin[2];

    let lat0 = origin_lat_deg.to_radians();
    let lon0 = origin_lon_deg.to_radians();
    let sin_lat = lat0.sin();
    let cos_lat = lat0.cos();
    let sin_lon = lon0.sin();
    let cos_lon = lon0.cos();

    let east = -sin_lon * dx + cos_lon * dy;
    let north = -sin_lat * cos_lon * dx - sin_lat * sin_lon * dy + cos_lat * dz;
    let up = cos_lat * cos_lon * dx + cos_lat * sin_lon * dy + sin_lat * dz;
    [east, north, up]
}

/// Great-circle distance in meters using the Haversine formula (handles antimeridian and poles).
pub fn haversine_distance_m(lat1_deg: f64, lon1_deg: f64, lat2_deg: f64, lon2_deg: f64) -> f64 {
    let lat1 = lat1_deg.to_radians();
    let lat2 = lat2_deg.to_radians();
    let dlat = (lat2_deg - lat1_deg).to_radians();
    let dlon = (lon2_deg - lon1_deg).to_radians();

    let a = (dlat * 0.5).sin().powi(2) + lat1.cos() * lat2.cos() * (dlon * 0.5).sin().powi(2);
    let c = 2.0 * a.sqrt().min(1.0).asin();
    EARTH_MEAN_RADIUS_M * c
}

/// Compute H3 cell index (as `u64`) for a WGS84 lat/lon at the given resolution.
pub fn lat_lon_to_h3(lat_deg: f64, lon_deg: f64, res: Resolution) -> Option<u64> {
    let ll = LatLng::new(lat_deg, lon_deg).ok()?;
    Some(u64::from(ll.to_cell(res)))
}

/// Compute a conservative, circumradius-pruned set of H3 cells covering a circle of `radius_km`
/// around `(lat_deg, lon_deg)`.
///
/// Generates a conservative k-ring and then retains every cell whose closest possible point
/// (center distance minus exact vertex circumradius, with a 1% + 100 m conservative safety
/// margin for ellipsoidal vs spherical geodesic differences) falls within `radius_km`.
/// Exact great-circle filtering is still applied to candidate rows in ClickHouse.
pub fn h3_cells_covering_radius(
    lat_deg: f64,
    lon_deg: f64,
    radius_km: f64,
    res: Resolution,
) -> Vec<u64> {
    let Ok(center_ll) = LatLng::new(lat_deg, lon_deg) else {
        return Vec::new();
    };
    let center = center_ll.to_cell(res);

    // Approximate average hexagon edge length in km by resolution.
    let avg_edge_km = match res {
        Resolution::Three => 59.81,
        Resolution::Four => 22.61,
        Resolution::Five => 8.54,
        Resolution::Six => 3.23,
        Resolution::Seven => 1.22,
        _ => 22.61,
    };
    let step_km = avg_edge_km * 1.4; // conservative distance per k-ring step
    let k = ((radius_km.max(0.0) / step_km).ceil() as u32).saturating_add(2);
    let radius_m = radius_km.max(0.0) * 1000.0;

    let cells: HashSet<u64> = center
        .grid_disk::<Vec<_>>(k)
        .into_iter()
        .filter(|&cell| {
            let ctr = LatLng::from(cell);
            let outer_radius = cell
                .boundary()
                .iter()
                .map(|&vertex| ctr.distance_m(vertex))
                .fold(0.0_f64, f64::max);
            0.99 * (center_ll.distance_m(ctr) - outer_radius) <= radius_m + 100.0
        })
        .map(u64::from)
        .collect();
    let mut out: Vec<u64> = cells.into_iter().collect();
    out.sort_unstable();
    out
}

/// Scale degrees to `Int32` microdegrees (`1e6`), rounded to nearest integer.
#[inline]
pub fn deg_to_e6(deg: f64) -> i32 {
    (deg * 1_000_000.0).round() as i32
}

/// Convert `Int32` microdegrees back to `f64` degrees.
#[inline]
pub fn e6_to_deg(e6: i32) -> f64 {
    (e6 as f64) / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn haversine_epkk_to_egll() {
        // EPKK (50.077702, 19.7848) to EGLL (51.470748, -0.459909) ~ 1427 km
        let d_km = haversine_distance_m(50.077702, 19.7848, 51.470748, -0.459909) / 1000.0;
        assert!((d_km - 1427.3).abs() < 2.0, "got {d_km} km");
    }

    #[test]
    fn haversine_antimeridian() {
        let d_km = haversine_distance_m(0.0, 179.5, 0.0, -179.5) / 1000.0;
        assert!((d_km - 111.2).abs() < 1.0, "got {d_km} km");
    }

    #[test]
    fn enu_origin_is_zero() {
        let enu = wgs84_to_enu(50.077702, 19.7848, 241.0, 50.077702, 19.7848, 241.0);
        assert!(enu[0].abs() < 1e-6);
        assert!(enu[1].abs() < 1e-6);
        assert!(enu[2].abs() < 1e-6);
    }

    #[test]
    fn h3_matches_clickhouse_epkk() {
        // Verified against ClickHouse 26.11.19.9 geoToH3(50.077702, 19.7848, 5)
        let h5 = lat_lon_to_h3(50.077702, 19.7848, Resolution::Five).unwrap();
        assert_eq!(h5, 599506909011116031);
    }

    #[test]
    fn h3_disk_covers_offset_points() {
        let cells = h3_cells_covering_radius(50.077702, 19.7848, 50.0, Resolution::Four);
        // Point ~45 km north of EPKK (~0.405 deg lat)
        let north = lat_lon_to_h3(50.4827, 19.7848, Resolution::Four).unwrap();
        assert!(cells.contains(&north));
    }

    #[test]
    fn h3_disk_covers_250km_and_500km_radii() {
        // EPKK (50.0777, 19.7848) -> EPKT Katowice (~66 km), EPWA Warsaw (~247 km), LOWW Vienna (~330 km), LKPR Prague (~395 km)
        let cells_250 = h3_cells_covering_radius(50.077702, 19.7848, 250.0, Resolution::Four);
        let epkt = lat_lon_to_h3(50.4743, 19.0800, Resolution::Four).unwrap();
        let epwa = lat_lon_to_h3(52.1657, 20.9671, Resolution::Four).unwrap();
        assert!(cells_250.contains(&epkt), "250 km disk must cover EPKT");
        assert!(cells_250.contains(&epwa), "250 km disk must cover EPWA (~247 km)");

        let cells_500 = h3_cells_covering_radius(50.077702, 19.7848, 500.0, Resolution::Four);
        let loww = lat_lon_to_h3(48.1103, 16.5697, Resolution::Four).unwrap();
        let lkpr = lat_lon_to_h3(50.1008, 14.2600, Resolution::Four).unwrap();
        assert!(cells_500.contains(&loww), "500 km disk must cover LOWW (~330 km)");
        assert!(cells_500.contains(&lkpr), "500 km disk must cover LKPR (~395 km)");
    }

    #[test]
    fn enu_earth_curvature_separates_from_relative_altitude() {
        // EPKK (50.077702, 19.7848, 791 ft = 241.1 m) to Katowice EPKT ~66 km NW (50.4743, 19.0800, 1025 ft = 312.4 m)
        let origin_alt_m = 791.0 * FEET_TO_METERS;
        let target_alt_m = 1025.0 * FEET_TO_METERS;
        let enu_target = wgs84_to_enu(50.4743, 19.0800, target_alt_m, 50.077702, 19.7848, origin_alt_m);
        let enu_surface = wgs84_to_enu(50.4743, 19.0800, origin_alt_m, 50.077702, 19.7848, origin_alt_m);

        // Raw ENU up is negative due to Earth curvature (~ -343 m + 71 m = -272 m)
        assert!(enu_target[2] < -200.0, "expected curvature drop, got {}", enu_target[2]);
        assert!(enu_surface[2] < -300.0, "expected surface drop, got {}", enu_surface[2]);

        // Height above curved reference surface is strictly positive (~ +71.3 m)
        let height_above_surface_m = enu_target[2] - enu_surface[2];
        assert!(
            (height_above_surface_m - (target_alt_m - origin_alt_m)).abs() < 1.0,
            "got {height_above_surface_m}"
        );
    }

    #[test]
    fn h3_circumradius_pruning_has_zero_false_negatives_and_reduces_cells() {
        // Test EPKK, KJFK, and antimeridian NFFN at multiple radii
        let cases = [
            (50.077702, 19.7848, 50.0, Resolution::Four),
            (50.077702, 19.7848, 250.0, Resolution::Four),
            (50.077702, 19.7848, 500.0, Resolution::Four),
            (40.639801, -73.7789, 500.0, Resolution::Four),
            (-17.7554, 177.4434, 500.0, Resolution::Four), // Near antimeridian
        ];
        for (clat, clon, radius_km, res) in cases {
            let cells: std::collections::HashSet<u64> =
                h3_cells_covering_radius(clat, clon, radius_km, res)
                    .into_iter()
                    .collect();
            assert!(!cells.is_empty());

            // Sample 360 azimuths x 5 radial fractions up to exact radius_km
            let radius_m = radius_km * 1000.0;
            for frac in [0.25, 0.5, 0.85, 0.98, 1.0] {
                let d_m = radius_m * frac;
                let ang_rad = d_m / 6_371_008.8;
                let lat1 = clat.to_radians();
                let lon1 = clon.to_radians();
                for az_deg in (0..360).step_by(5) {
                    let brng = (az_deg as f64).to_radians();
                    let lat2 = (lat1.sin() * ang_rad.cos()
                        + lat1.cos() * ang_rad.sin() * brng.cos())
                    .asin();
                    let lon2 = lon1
                        + (brng.sin() * ang_rad.sin() * lat1.cos())
                            .atan2(ang_rad.cos() - lat1.sin() * lat2.sin());
                    let plat = lat2.to_degrees();
                    let mut plon = lon2.to_degrees();
                    if plon > 180.0 {
                        plon -= 360.0;
                    } else if plon < -180.0 {
                        plon += 360.0;
                    }
                    // Only check points whose exact Haversine distance is <= radius_m
                    if haversine_distance_m(clat, clon, plat, plon) <= radius_m {
                        let cell = lat_lon_to_h3(plat, plon, res).unwrap();
                        assert!(
                            cells.contains(&cell),
                            "False negative at ({plat:.4}, {plon:.4}) for center ({clat}, {clon}) r={radius_km}km"
                        );
                    }
                }
            }
        }

        // Verify meaningful cell count reduction vs unpruned k-ring at 500 km R4
        // (old unpruned k=16 ring had 817 cells; circumradius-pruned EPKK 500 km is ~526 cells)
        let pruned_500 = h3_cells_covering_radius(50.077702, 19.7848, 500.0, Resolution::Four);
        assert!(
            pruned_500.len() < 560,
            "expected circumradius pruning to cut 500 km R4 cells below 560, got {}",
            pruned_500.len()
        );
    }
}
