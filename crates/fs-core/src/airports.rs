//! Parsers for OurAirports `airports.csv` and `runways.csv`.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::io::Read;

/// Airport reference record from OurAirports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AirportRecord {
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
    pub scheduled_service: bool,
    pub icao_code: Option<String>,
    pub iata_code: Option<String>,
    pub gps_code: Option<String>,
    pub local_code: Option<String>,
    pub keywords: Option<String>,
}

/// Runway reference record from OurAirports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunwayRecord {
    pub id: i32,
    pub airport_ref: i32,
    pub airport_ident: String,
    pub length_ft: Option<i32>,
    pub width_ft: Option<i32>,
    pub surface: Option<String>,
    pub lighted: bool,
    pub closed: bool,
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

#[derive(Deserialize)]
struct RawAirportRow {
    id: i32,
    ident: String,
    #[serde(rename = "type")]
    airport_type: String,
    name: String,
    latitude_deg: Option<String>,
    longitude_deg: Option<String>,
    elevation_ft: Option<String>,
    continent: Option<String>,
    iso_country: Option<String>,
    iso_region: Option<String>,
    municipality: Option<String>,
    scheduled_service: Option<String>,
    icao_code: Option<String>,
    iata_code: Option<String>,
    gps_code: Option<String>,
    local_code: Option<String>,
    keywords: Option<String>,
}

#[derive(Deserialize)]
struct RawRunwayRow {
    id: i32,
    airport_ref: i32,
    airport_ident: String,
    length_ft: Option<String>,
    width_ft: Option<String>,
    surface: Option<String>,
    lighted: Option<String>,
    closed: Option<String>,
    le_ident: Option<String>,
    le_latitude_deg: Option<String>,
    le_longitude_deg: Option<String>,
    le_elevation_ft: Option<String>,
    #[serde(rename = "le_heading_degT")]
    le_heading_deg_t: Option<String>,
    he_ident: Option<String>,
    he_latitude_deg: Option<String>,
    he_longitude_deg: Option<String>,
    he_elevation_ft: Option<String>,
    #[serde(rename = "he_heading_degT")]
    he_heading_deg_t: Option<String>,
}

fn opt_str(s: Option<String>) -> Option<String> {
    s.and_then(|v| {
        let t = v.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

fn opt_f64(s: Option<String>) -> Option<f64> {
    opt_str(s)
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

fn opt_f32(s: Option<String>) -> Option<f32> {
    opt_str(s)
        .and_then(|v| v.parse::<f32>().ok())
        .filter(|v| v.is_finite())
}

fn opt_i32(s: Option<String>) -> Option<i32> {
    opt_str(s).and_then(|v| {
        v.parse::<i32>()
            .ok()
            .or_else(|| v.parse::<f64>().ok().map(|f| f.round() as i32))
    })
}

/// Parse OurAirports `airports.csv` from any reader. Returns `(accepted, rejected_count)`.
pub fn parse_airports_csv<R: Read>(reader: R) -> Result<(Vec<AirportRecord>, u64)> {
    let mut rdr = csv::ReaderBuilder::new()
        .flexible(true)
        .from_reader(reader);
    let mut out = Vec::new();
    let mut rejected = 0u64;

    for result in rdr.deserialize::<RawAirportRow>() {
        let Ok(row) = result else {
            rejected += 1;
            continue;
        };
        let lat = opt_f64(row.latitude_deg).filter(|v| (-90.0..=90.0).contains(v));
        let lon = opt_f64(row.longitude_deg).filter(|v| (-180.0..=180.0).contains(v));
        let (latitude_deg, longitude_deg) = match (lat, lon) {
            (Some(la), Some(lo)) => (Some(la), Some(lo)),
            _ => (None, None),
        };
        out.push(AirportRecord {
            id: row.id,
            ident: row.ident.trim().to_string(),
            airport_type: row.airport_type.trim().to_string(),
            name: row.name.trim().to_string(),
            latitude_deg,
            longitude_deg,
            elevation_ft: opt_i32(row.elevation_ft),
            continent: opt_str(row.continent),
            iso_country: opt_str(row.iso_country),
            iso_region: opt_str(row.iso_region),
            municipality: opt_str(row.municipality),
            scheduled_service: row
                .scheduled_service
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case("yes") || s == "1"),
            icao_code: opt_str(row.icao_code),
            iata_code: opt_str(row.iata_code),
            gps_code: opt_str(row.gps_code),
            local_code: opt_str(row.local_code),
            keywords: opt_str(row.keywords),
        });
    }
    Ok((out, rejected))
}

/// Parse OurAirports `runways.csv` from any reader. Returns `(accepted, rejected_count)`.
pub fn parse_runways_csv<R: Read>(reader: R) -> Result<(Vec<RunwayRecord>, u64)> {
    let mut rdr = csv::ReaderBuilder::new()
        .flexible(true)
        .from_reader(reader);
    let mut out = Vec::new();
    let mut rejected = 0u64;

    for result in rdr.deserialize::<RawRunwayRow>() {
        let Ok(row) = result else {
            rejected += 1;
            continue;
        };
        let le_lat = opt_f64(row.le_latitude_deg).filter(|v| (-90.0..=90.0).contains(v));
        let le_lon = opt_f64(row.le_longitude_deg).filter(|v| (-180.0..=180.0).contains(v));
        let he_lat = opt_f64(row.he_latitude_deg).filter(|v| (-90.0..=90.0).contains(v));
        let he_lon = opt_f64(row.he_longitude_deg).filter(|v| (-180.0..=180.0).contains(v));

        out.push(RunwayRecord {
            id: row.id,
            airport_ref: row.airport_ref,
            airport_ident: row.airport_ident.trim().to_string(),
            length_ft: opt_i32(row.length_ft),
            width_ft: opt_i32(row.width_ft),
            surface: opt_str(row.surface),
            lighted: row.lighted.as_deref() == Some("1"),
            closed: row.closed.as_deref() == Some("1"),
            le_ident: opt_str(row.le_ident),
            le_latitude_deg: le_lat,
            le_longitude_deg: le_lon,
            le_elevation_ft: opt_i32(row.le_elevation_ft),
            le_heading_deg_t: opt_f32(row.le_heading_deg_t),
            he_ident: opt_str(row.he_ident),
            he_latitude_deg: he_lat,
            he_longitude_deg: he_lon,
            he_elevation_ft: opt_i32(row.he_elevation_ft),
            he_heading_deg_t: opt_f32(row.he_heading_deg_t),
        });
    }
    Ok((out, rejected))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_epkk_airport_and_runway() {
        let airports_csv = r#""id","ident","type","name","latitude_deg","longitude_deg","elevation_ft","continent","iso_country","iso_region","municipality","scheduled_service","icao_code","iata_code","gps_code","local_code","home_link","wikipedia_link","keywords"
2609,"EPKK","large_airport","Kraków John Paul II International Airport",50.077702,19.7848,791,"EU","PL","PL-MA","Balice","yes","EPKK","KRK","EPKK",,,"","Krakov"
"#;
        let (airports, rejected) = parse_airports_csv(airports_csv.as_bytes()).unwrap();
        assert_eq!(rejected, 0);
        assert_eq!(airports.len(), 1);
        assert_eq!(airports[0].id, 2609);
        assert_eq!(airports[0].icao_code.as_deref(), Some("EPKK"));
        assert_eq!(airports[0].iata_code.as_deref(), Some("KRK"));
        assert!(airports[0].scheduled_service);

        let runways_csv = r#""id","airport_ref","airport_ident","length_ft","width_ft","surface","lighted","closed","le_ident","le_latitude_deg","le_longitude_deg","le_elevation_ft","le_heading_degT","le_displaced_threshold_ft","he_ident","he_latitude_deg","he_longitude_deg","he_elevation_ft","he_heading_degT","he_displaced_threshold_ft"
238291,2609,"EPKK",8366,196,"CON",1,0,"07",50.075401,19.768101,792,78,,"25",50.080200,19.802900,779,258,784
"#;
        let (runways, r_rej) = parse_runways_csv(runways_csv.as_bytes()).unwrap();
        assert_eq!(r_rej, 0);
        assert_eq!(runways.len(), 1);
        assert_eq!(runways[0].airport_ref, 2609);
        assert_eq!(runways[0].le_ident.as_deref(), Some("07"));
        assert_eq!(runways[0].he_ident.as_deref(), Some("25"));
        assert!(runways[0].le_latitude_deg.is_some());
    }
}
