//! ClickHouse `RowBinary` row representations.

use clickhouse::Row;
use fs_core::airports::{AirportRecord, RunwayRecord};
use fs_core::readsb::{AircraftMetadata, TrackPoint};
use fs_core::segmentation::ObservationPoint;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct TrackPointRow {
    pub observed_at: i64,
    pub aircraft_id: String,
    pub latitude_e6: i32,
    pub longitude_e6: i32,
    pub h3_res4: u64,
    pub h3_res5: u64,
    pub baro_alt_ft: Option<i32>,
    pub geom_alt_ft: Option<i32>,
    pub on_ground: Option<u8>,
    pub ground_speed_kt: Option<f32>,
    pub track_deg: Option<f32>,
    pub vertical_rate_fpm: Option<i32>,
    pub flags: u8,
    pub callsign: Option<String>,
    pub source_type: Option<String>,
    pub source_id: u32,
}

impl From<&TrackPoint> for TrackPointRow {
    fn from(p: &TrackPoint) -> Self {
        Self {
            observed_at: p.observed_at_ms,
            aircraft_id: p.aircraft_id.clone(),
            latitude_e6: p.latitude_e6,
            longitude_e6: p.longitude_e6,
            h3_res4: p.h3_res4,
            h3_res5: p.h3_res5,
            baro_alt_ft: p.baro_alt_ft,
            geom_alt_ft: p.geom_alt_ft,
            on_ground: p.on_ground.map(u8::from),
            ground_speed_kt: p.ground_speed_kt,
            track_deg: p.track_deg,
            vertical_rate_fpm: p.vertical_rate_fpm,
            flags: p.flags,
            callsign: p.callsign.clone(),
            source_type: p.source_type.clone(),
            source_id: p.source_id,
        }
    }
}

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct QueryObservationRow {
    pub observed_at_ms: i64,
    pub aircraft_id: String,
    pub latitude_e6: i32,
    pub longitude_e6: i32,
    pub baro_alt_ft: Option<i32>,
    pub geom_alt_ft: Option<i32>,
    pub on_ground: Option<u8>,
    pub ground_speed_kt: Option<f32>,
    pub track_deg: Option<f32>,
    pub vertical_rate_fpm: Option<i32>,
    pub flags: u8,
    pub callsign: Option<String>,
    pub source_type: Option<String>,
}

impl From<QueryObservationRow> for ObservationPoint {
    fn from(r: QueryObservationRow) -> Self {
        Self {
            observed_at_ms: r.observed_at_ms,
            aircraft_id: r.aircraft_id,
            latitude_e6: r.latitude_e6,
            longitude_e6: r.longitude_e6,
            baro_alt_ft: r.baro_alt_ft,
            geom_alt_ft: r.geom_alt_ft,
            on_ground: r.on_ground.map(|v| v != 0),
            ground_speed_kt: r.ground_speed_kt,
            track_deg: r.track_deg,
            vertical_rate_fpm: r.vertical_rate_fpm,
            flags: r.flags,
            callsign: r.callsign,
            source_type: r.source_type,
        }
    }
}

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct AircraftMetadataRow {
    pub source_id: u32,
    pub aircraft_id: String,
    pub registration: Option<String>,
    pub aircraft_type: Option<String>,
    pub description: Option<String>,
    pub operator: Option<String>,
    pub year: Option<String>,
    pub db_flags: Option<u32>,
    pub point_count: u32,
    pub first_observed_at: i64,
    pub last_observed_at: i64,
}

impl From<&AircraftMetadata> for AircraftMetadataRow {
    fn from(m: &AircraftMetadata) -> Self {
        Self {
            source_id: m.source_id,
            aircraft_id: m.aircraft_id.clone(),
            registration: m.registration.clone(),
            aircraft_type: m.aircraft_type.clone(),
            description: m.description.clone(),
            operator: m.operator.clone(),
            year: m.year.clone(),
            db_flags: m.db_flags,
            point_count: m.point_count,
            first_observed_at: m.first_observed_at_ms,
            last_observed_at: m.last_observed_at_ms,
        }
    }
}

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct AirportRow {
    pub id: i32,
    pub ident: String,
    pub airport_type: String,
    pub name: String,
    pub latitude_deg: Option<f64>,
    pub longitude_deg: Option<f64>,
    pub elevation_ft: Option<i32>,
    pub continent: Option<String>,
    pub iso_country: Option<String>,
    pub iso_region: Option<String>,
    pub municipality: Option<String>,
    pub scheduled_service: u8,
    pub icao_code: Option<String>,
    pub iata_code: Option<String>,
    pub gps_code: Option<String>,
    pub local_code: Option<String>,
    pub keywords: Option<String>,
}

impl From<&AirportRecord> for AirportRow {
    fn from(a: &AirportRecord) -> Self {
        Self {
            id: a.id,
            ident: a.ident.clone(),
            airport_type: a.airport_type.clone(),
            name: a.name.clone(),
            latitude_deg: a.latitude_deg,
            longitude_deg: a.longitude_deg,
            elevation_ft: a.elevation_ft,
            continent: a.continent.clone(),
            iso_country: a.iso_country.clone(),
            iso_region: a.iso_region.clone(),
            municipality: a.municipality.clone(),
            scheduled_service: u8::from(a.scheduled_service),
            icao_code: a.icao_code.clone(),
            iata_code: a.iata_code.clone(),
            gps_code: a.gps_code.clone(),
            local_code: a.local_code.clone(),
            keywords: a.keywords.clone(),
        }
    }
}

impl From<AirportRow> for AirportRecord {
    fn from(a: AirportRow) -> Self {
        Self {
            id: a.id,
            ident: a.ident,
            airport_type: a.airport_type,
            name: a.name,
            latitude_deg: a.latitude_deg,
            longitude_deg: a.longitude_deg,
            elevation_ft: a.elevation_ft,
            continent: a.continent,
            iso_country: a.iso_country,
            iso_region: a.iso_region,
            municipality: a.municipality,
            scheduled_service: a.scheduled_service != 0,
            icao_code: a.icao_code,
            iata_code: a.iata_code,
            gps_code: a.gps_code,
            local_code: a.local_code,
            keywords: a.keywords,
        }
    }
}

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct RunwayRow {
    pub id: i32,
    pub airport_ref: i32,
    pub airport_ident: String,
    pub length_ft: Option<i32>,
    pub width_ft: Option<i32>,
    pub surface: Option<String>,
    pub lighted: u8,
    pub closed: u8,
    pub le_ident: Option<String>,
    pub le_latitude_deg: Option<f64>,
    pub le_longitude_deg: Option<f64>,
    pub le_elevation_ft: Option<i32>,
    pub le_heading_deg_t: Option<f32>,
    pub he_ident: Option<String>,
    pub he_latitude_deg: Option<f64>,
    pub he_longitude_deg: Option<f64>,
    pub he_elevation_ft: Option<i32>,
    pub he_heading_deg_t: Option<f32>,
}

impl From<&RunwayRecord> for RunwayRow {
    fn from(r: &RunwayRecord) -> Self {
        Self {
            id: r.id,
            airport_ref: r.airport_ref,
            airport_ident: r.airport_ident.clone(),
            length_ft: r.length_ft,
            width_ft: r.width_ft,
            surface: r.surface.clone(),
            lighted: u8::from(r.lighted),
            closed: u8::from(r.closed),
            le_ident: r.le_ident.clone(),
            le_latitude_deg: r.le_latitude_deg,
            le_longitude_deg: r.le_longitude_deg,
            le_elevation_ft: r.le_elevation_ft,
            le_heading_deg_t: r.le_heading_deg_t,
            he_ident: r.he_ident.clone(),
            he_latitude_deg: r.he_latitude_deg,
            he_longitude_deg: r.he_longitude_deg,
            he_elevation_ft: r.he_elevation_ft,
            he_heading_deg_t: r.he_heading_deg_t,
        }
    }
}

impl From<RunwayRow> for RunwayRecord {
    fn from(r: RunwayRow) -> Self {
        Self {
            id: r.id,
            airport_ref: r.airport_ref,
            airport_ident: r.airport_ident,
            length_ft: r.length_ft,
            width_ft: r.width_ft,
            surface: r.surface,
            lighted: r.lighted != 0,
            closed: r.closed != 0,
            le_ident: r.le_ident,
            le_latitude_deg: r.le_latitude_deg,
            le_longitude_deg: r.le_longitude_deg,
            le_elevation_ft: r.le_elevation_ft,
            le_heading_deg_t: r.le_heading_deg_t,
            he_ident: r.he_ident,
            he_latitude_deg: r.he_latitude_deg,
            he_longitude_deg: r.he_longitude_deg,
            he_elevation_ft: r.he_elevation_ft,
            he_heading_deg_t: r.he_heading_deg_t,
        }
    }
}

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct ImportManifestRow {
    pub import_id: String,
    pub source_id: u32,
    pub source_kind: String,
    pub source_url: String,
    pub checksum_sha256: String,
    pub parser_version: String,
    pub status: String,
    pub files_processed: u64,
    pub points_parsed: u64,
    pub points_accepted: u64,
    pub points_rejected: u64,
    pub points_duplicate: u64,
    pub min_observed_at: Option<i64>,
    pub max_observed_at: Option<i64>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
    pub error_message: Option<String>,
}
