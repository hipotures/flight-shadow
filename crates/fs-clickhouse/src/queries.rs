//! Query and ingestion operations on `ClickHouseStore`.

use crate::{ClickHouseStore, QueryTag};
use crate::rows::{
    AircraftMetadataRow, AirportRow, ImportManifestRow, QueryObservationRow, RunwayRow,
    TrackPointRow,
};
use crate::schema::{
    DDL_AIRCRAFT_METADATA, DDL_AIRPORTS, DDL_IMPORT_MANIFESTS, DDL_RUNWAYS, DDL_TRACK_POINTS,
    ddl_create_database,
};
use anyhow::{Context, Result};
use clickhouse::Row;
use fs_core::airports::{AirportRecord, RunwayRecord};
use fs_core::geo::h3_cells_covering_radius;
use fs_core::readsb::{AircraftMetadata, TrackPoint};
use fs_core::segmentation::ObservationPoint;
use h3o::Resolution;
use serde::{Deserialize, Serialize};

/// Per-UTC-day observation coverage summary.
#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct DayCoverageRow {
    pub day_utc: String,
    pub point_count: u64,
    pub aircraft_count: u64,
    pub min_observed_at_ms: i64,
    pub max_observed_at_ms: i64,
}

/// Parameters for a regional spatial + temporal observation query.
#[derive(Debug, Clone)]
pub struct RegionalQueryParams {
    pub center_lat: f64,
    pub center_lon: f64,
    pub radius_km: f64,
    /// Inclusive start timestamp (UTC epoch milliseconds).
    pub start_ms: i64,
    /// Exclusive end timestamp (UTC epoch milliseconds), half-open `[start_ms, end_ms)`.
    pub end_ms: i64,
    pub min_alt_ft: Option<i32>,
    pub max_alt_ft: Option<i32>,
    /// Maximum number of raw points returned (safety bound).
    pub max_points: u64,
}

/// Storage statistics for a ClickHouse table.
#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct TableStorageStats {
    pub total_rows: u64,
    pub bytes_on_disk: u64,
    pub compressed_bytes: u64,
    pub uncompressed_bytes: u64,
    pub active_parts: u64,
}

impl ClickHouseStore {
    /// Ensure database and all required tables exist.
    pub async fn ensure_schema(&self) -> Result<()> {
        let admin = clickhouse::Client::default()
            .with_url(&self.config.url)
            .with_user(&self.config.user)
            .with_password(&self.config.password);
        admin
            .query(&ddl_create_database(&self.config.database))
            .execute()
            .await
            .context("create database")?;

        for ddl in [
            DDL_TRACK_POINTS,
            DDL_AIRCRAFT_METADATA,
            DDL_AIRPORTS,
            DDL_RUNWAYS,
            DDL_IMPORT_MANIFESTS,
        ] {
            self.client
                .query(ddl)
                .execute()
                .await
                .context("execute table DDL")?;
        }
        Ok(())
    }

    /// Ping ClickHouse and return server version.
    pub async fn server_version(&self) -> Result<String> {
        self.server_version_tagged(None).await.map(|(v, _)| v)
    }

    pub async fn server_version_tagged(&self, tag: Option<&QueryTag>) -> Result<(String, String)> {
        let (client, qid) = self.tagged_client(tag, "health_ready");
        let v: String = client
            .query("SELECT version()")
            .fetch_one()
            .await
            .context("query ClickHouse version")?;
        Ok((v, qid))
    }

    /// Check if an import with the exact `(import_id, checksum_sha256, parser_version)` already completed.
    pub async fn find_completed_import(
        &self,
        import_id: &str,
        checksum_sha256: &str,
        parser_version: &str,
    ) -> Result<Option<ImportManifestRow>> {
        let row = self
            .client
            .query(
                "SELECT ?fields FROM import_manifests \
                 WHERE import_id = ? AND checksum_sha256 = ? AND parser_version = ? AND status = 'completed' \
                 ORDER BY started_at DESC LIMIT 1",
            )
            .bind(import_id)
            .bind(checksum_sha256)
            .bind(parser_version)
            .fetch_optional::<ImportManifestRow>()
            .await
            .context("query completed import manifest")?;
        Ok(row)
    }

    /// Remove any previously inserted rows for `source_id` (used for clean retries or `--force` reruns).
    pub async fn delete_source_data(&self, source_id: u32) -> Result<()> {
        self.client
            .query("ALTER TABLE track_points DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await
            .context("delete track_points for source_id")?;
        self.client
            .query("ALTER TABLE aircraft_metadata DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await
            .context("delete aircraft_metadata for source_id")?;
        Ok(())
    }

    /// Append a manifest status entry.
    pub async fn record_manifest(&self, row: &ImportManifestRow) -> Result<()> {
        let mut insert = self
            .client
            .insert::<ImportManifestRow>("import_manifests")
            .await
            .context("prepare import_manifests insert")?;
        insert.write(row).await?;
        insert.end().await.context("commit import_manifests insert")?;
        Ok(())
    }

    /// Insert a batch of track points using native LZ4-compressed RowBinary.
    pub async fn insert_track_points_batch(&self, points: &[TrackPoint]) -> Result<()> {
        if points.is_empty() {
            return Ok(());
        }
        let mut insert = self
            .client
            .insert::<TrackPointRow>("track_points")
            .await
            .context("prepare track_points insert")?;
        for p in points {
            let row = TrackPointRow::from(p);
            insert.write(&row).await?;
        }
        insert.end().await.context("commit track_points batch")?;
        Ok(())
    }

    /// Insert a batch of per-source aircraft metadata records.
    pub async fn insert_aircraft_metadata_batch(&self, meta: &[AircraftMetadata]) -> Result<()> {
        if meta.is_empty() {
            return Ok(());
        }
        let mut insert = self
            .client
            .insert::<AircraftMetadataRow>("aircraft_metadata")
            .await
            .context("prepare aircraft_metadata insert")?;
        for m in meta {
            let row = AircraftMetadataRow::from(m);
            insert.write(&row).await?;
        }
        insert
            .end()
            .await
            .context("commit aircraft_metadata batch")?;
        Ok(())
    }

    /// Replace all airports atomically (truncate + batch insert).
    pub async fn replace_airports(&self, airports: &[AirportRecord]) -> Result<()> {
        self.client
            .query("TRUNCATE TABLE IF EXISTS airports")
            .execute()
            .await
            .context("truncate airports")?;
        if airports.is_empty() {
            return Ok(());
        }
        let mut insert = self
            .client
            .insert::<AirportRow>("airports")
            .await
            .context("prepare airports insert")?;
        for a in airports {
            let row = AirportRow::from(a);
            insert.write(&row).await?;
        }
        insert.end().await.context("commit airports insert")?;
        Ok(())
    }

    /// Replace all runways atomically (truncate + batch insert).
    pub async fn replace_runways(&self, runways: &[RunwayRecord]) -> Result<()> {
        self.client
            .query("TRUNCATE TABLE IF EXISTS runways")
            .execute()
            .await
            .context("truncate runways")?;
        if runways.is_empty() {
            return Ok(());
        }
        let mut insert = self
            .client
            .insert::<RunwayRow>("runways")
            .await
            .context("prepare runways insert")?;
        for r in runways {
            let row = RunwayRow::from(r);
            insert.write(&row).await?;
        }
        insert.end().await.context("commit runways insert")?;
        Ok(())
    }

    /// Search airports by ICAO, IATA, ident, name, municipality, or keywords (diacritic-insensitive).
    pub async fn search_airports(&self, query: &str, limit: u32) -> Result<Vec<AirportRecord>> {
        self.search_airports_tagged(query, limit, None)
            .await
            .map(|(rows, _)| rows)
    }

    pub async fn search_airports_tagged(
        &self,
        query: &str,
        limit: u32,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<AirportRecord>, String)> {
        let q = query.trim();
        if q.is_empty() {
            return Ok((Vec::new(), String::new()));
        }
        let limit = limit.clamp(1, 100);
        let q_upper = q.to_ascii_uppercase();
        let q_folded = format!("%{}%", fold_latin_query(q));
        let (client, qid) = self.tagged_client(tag, "airport_search");

        let rows = client
            .query(
                "SELECT ?fields FROM airports \
                 WHERE upper(ifNull(icao_code, '')) = ? \
                    OR upper(ifNull(iata_code, '')) = ? \
                    OR upper(ident) = ? \
                    OR replaceAll(replaceRegexpAll(normalizeUTF8NFD(lowerUTF8(name)), '\\\\p{Mn}', ''), 'ł', 'l') LIKE ? \
                    OR replaceAll(replaceRegexpAll(normalizeUTF8NFD(lowerUTF8(ifNull(municipality, ''))), '\\\\p{Mn}', ''), 'ł', 'l') LIKE ? \
                    OR replaceAll(replaceRegexpAll(normalizeUTF8NFD(lowerUTF8(ifNull(keywords, ''))), '\\\\p{Mn}', ''), 'ł', 'l') LIKE ? \
                    OR lower(ident) LIKE ? \
                 ORDER BY \
                    (upper(ifNull(icao_code, '')) = ? OR upper(ifNull(iata_code, '')) = ? OR upper(ident) = ?) DESC, \
                    scheduled_service DESC, \
                    (airport_type = 'large_airport') DESC, \
                    (airport_type = 'medium_airport') DESC, \
                    name ASC \
                 LIMIT ?",
            )
            .bind(&q_upper)
            .bind(&q_upper)
            .bind(&q_upper)
            .bind(&q_folded)
            .bind(&q_folded)
            .bind(&q_folded)
            .bind(&q_folded)
            .bind(&q_upper)
            .bind(&q_upper)
            .bind(&q_upper)
            .bind(limit)
            .fetch_all::<AirportRow>()
            .await
            .context("search airports")?;

        Ok((rows.into_iter().map(AirportRecord::from).collect(), qid))
    }

    /// Fetch a single airport by ICAO/IATA/ident and its associated runways.
    pub async fn get_airport_by_code(
        &self,
        code: &str,
    ) -> Result<Option<(AirportRecord, Vec<RunwayRecord>)>> {
        self.get_airport_by_code_tagged(code, None)
            .await
            .map(|(res, _)| res)
    }

    pub async fn get_airport_by_code_tagged(
        &self,
        code: &str,
        tag: Option<&QueryTag>,
    ) -> Result<(Option<(AirportRecord, Vec<RunwayRecord>)>, String)> {
        let c = code.trim().to_ascii_uppercase();
        if c.is_empty() {
            return Ok((None, String::new()));
        }
        let (client, qid) = self.tagged_client(tag, "airport_detail");
        let airport = client
            .query(
                "SELECT ?fields FROM airports \
                 WHERE upper(ifNull(icao_code, '')) = ? \
                    OR upper(ident) = ? \
                    OR upper(ifNull(iata_code, '')) = ? \
                 ORDER BY (upper(ifNull(icao_code, '')) = ?) DESC, scheduled_service DESC \
                 LIMIT 1",
            )
            .bind(&c)
            .bind(&c)
            .bind(&c)
            .bind(&c)
            .fetch_optional::<AirportRow>()
            .await
            .context("fetch airport by code")?;

        let Some(airport_row) = airport else {
            return Ok((None, qid));
        };
        let rw_tag = tag.map(|t| {
            QueryTag::new("airport_runways", &t.request_id, &t.endpoint).with_detail(&t.detail)
        });
        let runways = self
            .get_runways_for_airport_tagged(airport_row.id, rw_tag.as_ref())
            .await?;
        Ok((Some((AirportRecord::from(airport_row), runways)), qid))
    }

    /// Fetch runways for a given OurAirports provider `airport_ref` ID.
    pub async fn get_runways_for_airport(&self, airport_id: i32) -> Result<Vec<RunwayRecord>> {
        self.get_runways_for_airport_tagged(airport_id, None).await
    }

    pub async fn get_runways_for_airport_tagged(
        &self,
        airport_id: i32,
        tag: Option<&QueryTag>,
    ) -> Result<Vec<RunwayRecord>> {
        let (client, _qid) = self.tagged_client(tag, "airport_runways");
        let rows = client
            .query("SELECT ?fields FROM runways WHERE airport_ref = ? ORDER BY id ASC")
            .bind(airport_id)
            .fetch_all::<RunwayRow>()
            .await
            .context("fetch runways for airport")?;
        Ok(rows.into_iter().map(RunwayRecord::from).collect())
    }

    /// Query per-UTC-day imported observation coverage.
    pub async fn get_daily_availability(&self) -> Result<Vec<DayCoverageRow>> {
        self.get_daily_availability_tagged(None)
            .await
            .map(|(rows, _)| rows)
    }

    pub async fn get_daily_availability_tagged(
        &self,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<DayCoverageRow>, String)> {
        let (client, qid) = self.tagged_client(tag, "availability_days");
        let rows = client
            .query(
                "SELECT \
                    formatDateTime(toDate(observed_at, 'UTC'), '%Y-%m-%d') AS day_utc, \
                    count() AS point_count, \
                    uniqExact(aircraft_id) AS aircraft_count, \
                    toInt64(toUnixTimestamp64Milli(min(observed_at))) AS min_observed_at_ms, \
                    toInt64(toUnixTimestamp64Milli(max(observed_at))) AS max_observed_at_ms \
                 FROM track_points \
                 GROUP BY day_utc \
                 ORDER BY day_utc ASC",
            )
            .fetch_all::<DayCoverageRow>()
            .await
            .context("query daily availability")?;
        Ok((rows, qid))
    }

    /// List completed import manifests.
    pub async fn list_completed_manifests(&self) -> Result<Vec<ImportManifestRow>> {
        self.list_completed_manifests_tagged(None)
            .await
            .map(|(rows, _)| rows)
    }

    pub async fn list_completed_manifests_tagged(
        &self,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<ImportManifestRow>, String)> {
        let (client, qid) = self.tagged_client(tag, "import_manifests");
        let rows = client
            .query(
                "SELECT ?fields FROM import_manifests \
                 WHERE status = 'completed' \
                 ORDER BY started_at DESC",
            )
            .fetch_all::<ImportManifestRow>()
            .await
            .context("list completed manifests")?;
        Ok((rows, qid))
    }

    /// Query regional observations within a circle and half-open UTC interval `[start_ms, end_ms)`.
    ///
    /// Uses H3 resolution-4 cell pruning followed by exact WGS84 `geoDistance` filtering.
    /// Returns `(observations, limit_hit)`.
    pub async fn query_regional_points(
        &self,
        params: &RegionalQueryParams,
    ) -> Result<(Vec<ObservationPoint>, bool)> {
        self.query_regional_points_tagged(params, None)
            .await
            .map(|(pts, hit, _)| (pts, hit))
    }

    pub async fn query_regional_points_tagged(
        &self,
        params: &RegionalQueryParams,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<ObservationPoint>, bool, String)> {
        let h3_cells = h3_cells_covering_radius(
            params.center_lat,
            params.center_lon,
            params.radius_km,
            Resolution::Four,
        );
        if h3_cells.is_empty() {
            return Ok((Vec::new(), false, String::new()));
        }

        let radius_m = params.radius_km * 1000.0;
        let fetch_limit = params.max_points.saturating_add(1);
        let h3_in_list = h3_cells
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let mut sql = format!(
            "SELECT \
                toInt64(toUnixTimestamp64Milli(observed_at)) AS observed_at_ms, \
                aircraft_id, latitude_e6, longitude_e6, \
                baro_alt_ft, geom_alt_ft, on_ground, \
                ground_speed_kt, track_deg, vertical_rate_fpm, \
                flags, callsign, source_type \
             FROM track_points \
             WHERE h3_res4 IN ({h3_in_list}) \
               AND observed_at >= fromUnixTimestamp64Milli(?, 'UTC') \
               AND observed_at < fromUnixTimestamp64Milli(?, 'UTC') \
               AND geoDistance(longitude_e6 / 1000000.0, latitude_e6 / 1000000.0, ?, ?) <= ?"
        );

        if params.min_alt_ft.is_some() {
            sql.push_str(" AND coalesce(baro_alt_ft, geom_alt_ft) >= ?");
        }
        if params.max_alt_ft.is_some() {
            sql.push_str(" AND coalesce(baro_alt_ft, geom_alt_ft) <= ?");
        }
        sql.push_str(" ORDER BY aircraft_id ASC, observed_at ASC LIMIT ?");

        let (client, qid) = self.tagged_client(tag, "tracks_regional");
        let mut q = client
            .query(&sql)
            .bind(params.start_ms)
            .bind(params.end_ms)
            .bind(params.center_lon)
            .bind(params.center_lat)
            .bind(radius_m);

        if let Some(min_alt) = params.min_alt_ft {
            q = q.bind(min_alt);
        }
        if let Some(max_alt) = params.max_alt_ft {
            q = q.bind(max_alt);
        }
        q = q.bind(fetch_limit);

        let mut rows = q
            .fetch_all::<QueryObservationRow>()
            .await
            .context("query regional track points")?;

        let limit_hit = rows.len() as u64 > params.max_points;
        if limit_hit {
            rows.truncate(params.max_points as usize);
        }
        Ok((
            rows.into_iter().map(ObservationPoint::from).collect(),
            limit_hit,
            qid,
        ))
    }

    /// Query all observations for a single aircraft within a half-open UTC interval `[start_ms, end_ms)`.
    pub async fn query_aircraft_points(
        &self,
        aircraft_id: &str,
        start_ms: i64,
        end_ms: i64,
        max_points: u64,
    ) -> Result<(Vec<ObservationPoint>, bool)> {
        self.query_aircraft_points_tagged(aircraft_id, start_ms, end_ms, max_points, None)
            .await
            .map(|(pts, hit, _)| (pts, hit))
    }

    pub async fn query_aircraft_points_tagged(
        &self,
        aircraft_id: &str,
        start_ms: i64,
        end_ms: i64,
        max_points: u64,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<ObservationPoint>, bool, String)> {
        let fetch_limit = max_points.saturating_add(1);
        let (client, qid) = self.tagged_client(tag, "segment_points");
        let mut rows = client
            .query(
                "SELECT \
                    toInt64(toUnixTimestamp64Milli(observed_at)) AS observed_at_ms, \
                    aircraft_id, latitude_e6, longitude_e6, \
                    baro_alt_ft, geom_alt_ft, on_ground, \
                    ground_speed_kt, track_deg, vertical_rate_fpm, \
                    flags, callsign, source_type \
                 FROM track_points \
                 WHERE aircraft_id = ? \
                   AND observed_at >= fromUnixTimestamp64Milli(?, 'UTC') \
                   AND observed_at < fromUnixTimestamp64Milli(?, 'UTC') \
                 ORDER BY observed_at ASC \
                 LIMIT ?",
            )
            .bind(aircraft_id.to_ascii_lowercase())
            .bind(start_ms)
            .bind(end_ms)
            .bind(fetch_limit)
            .fetch_all::<QueryObservationRow>()
            .await
            .context("query aircraft track points")?;

        let limit_hit = rows.len() as u64 > max_points;
        if limit_hit {
            rows.truncate(max_points as usize);
        }
        Ok((
            rows.into_iter().map(ObservationPoint::from).collect(),
            limit_hit,
            qid,
        ))
    }

    /// Fetch latest aircraft metadata for an `aircraft_id`, if available.
    pub async fn get_aircraft_metadata(
        &self,
        aircraft_id: &str,
    ) -> Result<Option<AircraftMetadataRow>> {
        self.get_aircraft_metadata_tagged(aircraft_id, None)
            .await
            .map(|(row, _)| row)
    }

    pub async fn get_aircraft_metadata_tagged(
        &self,
        aircraft_id: &str,
        tag: Option<&QueryTag>,
    ) -> Result<(Option<AircraftMetadataRow>, String)> {
        let (client, qid) = self.tagged_client(tag, "segment_aircraft_meta");
        let row = client
            .query(
                "SELECT ?fields FROM aircraft_metadata \
                 WHERE aircraft_id = ? \
                 ORDER BY last_observed_at DESC LIMIT 1",
            )
            .bind(aircraft_id.to_ascii_lowercase())
            .fetch_optional::<AircraftMetadataRow>()
            .await
            .context("fetch aircraft metadata")?;
        Ok((row, qid))
    }

    /// Query storage stats for a given table in the configured database.
    pub async fn table_storage_stats(&self, table: &str) -> Result<TableStorageStats> {
        let stats = self
            .client
            .query(
                "SELECT \
                    sum(rows) AS total_rows, \
                    sum(bytes_on_disk) AS bytes_on_disk, \
                    sum(data_compressed_bytes) AS compressed_bytes, \
                    sum(data_uncompressed_bytes) AS uncompressed_bytes, \
                    count() AS active_parts \
                 FROM system.parts \
                 WHERE database = ? AND table = ? AND active",
            )
            .bind(&self.config.database)
            .bind(table)
            .fetch_one::<TableStorageStats>()
            .await
            .context("query system.parts storage stats")?;
        Ok(stats)
    }
}

/// Lowercase and fold common Latin diacritics for diacritic-insensitive airport search.
fn fold_latin_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.to_lowercase().chars() {
        let mapped = match ch {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'ą' => 'a',
            'ć' | 'č' | 'ç' => 'c',
            'é' | 'è' | 'ê' | 'ë' | 'ę' | 'ě' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ł' => 'l',
            'ń' | 'ñ' | 'ň' => 'n',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ø' => 'o',
            'ř' => 'r',
            'ś' | 'š' | 'ş' => 's',
            'ú' | 'ù' | 'û' | 'ü' | 'ů' => 'u',
            'ý' | 'ÿ' => 'y',
            'ź' | 'ż' | 'ž' => 'z',
            other => other,
        };
        out.push(mapped);
    }
    out
}
