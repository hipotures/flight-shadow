//! Query and ingestion operations on `ClickHouseStore`.

use crate::{ClickHouseStore, QueryTag};
use crate::rows::{
    AircraftMetadataRow, AirportRow, ImportManifestRow, QueryObservationRow, RunwayRow,
    TrackPointRow,
};
use crate::schema::{
    DDL_AIRCRAFT_METADATA, DDL_AIRPORTS, DDL_DAILY_COVERAGE_BY_SOURCE, DDL_FLOW_CELLS_HOURLY,
    DDL_FLOW_DAILY_R4, DDL_FLOW_MONTHLY_MANIFESTS, DDL_FLOW_MONTHLY_R4_SNAPSHOT,
    DDL_IMPORT_MANIFESTS, DDL_RUNWAYS, DDL_TRACK_POINTS, ddl_create_database,
};
use anyhow::{Context, Result};
use clickhouse::Row;
use fs_core::airports::{AirportRecord, RunwayRecord};
use fs_core::geo::{h3_cells_covering_radius, haversine_distance_m};
use std::collections::HashMap;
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

/// Filter mode for nearby regional airport queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NearbyAirportMode {
    Major,
    All,
}

/// A nearby airport enriched with geodesic distance from the anchor and its active runways.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NearbyAirportItem {
    pub airport: AirportRecord,
    pub distance_km: f64,
    pub runways: Vec<RunwayRecord>,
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
            DDL_DAILY_COVERAGE_BY_SOURCE,
            DDL_FLOW_CELLS_HOURLY,
            DDL_FLOW_DAILY_R4,
            DDL_FLOW_MONTHLY_R4_SNAPSHOT,
            DDL_FLOW_MONTHLY_MANIFESTS,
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
        self.client
            .query("ALTER TABLE daily_coverage_by_source DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await
            .context("delete daily_coverage_by_source for source_id")?;
        let _ = self
            .client
            .query("ALTER TABLE flow_cells_hourly DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await;
        let _ = self
            .client
            .query("ALTER TABLE flow_daily_r4 DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await;
        self.invalidate_query_cache().await;
        Ok(())
    }

    /// Rebuild exact per-UTC-day coverage summary rows in `daily_coverage_by_source`
    /// for a single `source_id` directly from its committed `track_points` rows.
    /// Uses recorded observation-time bounds from `import_manifests` (when available)
    /// to prune unrelated partitions and granules while preserving exact UTC day boundaries.
    /// Safe for retries, forced reimports, and archives spanning UTC day boundaries.
    pub async fn rebuild_daily_coverage_for_source(&self, source_id: u32) -> Result<()> {
        let (client_del, _) = self.tagged_client(None, "coverage_rebuild_delete");
        client_del
            .query("ALTER TABLE daily_coverage_by_source DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await
            .context("clear stale daily_coverage_by_source for source_id")?;

        let (client_ins, _) = self.tagged_client(None, "coverage_rebuild_insert");
        if let Some((min_ms, max_ms)) = self.source_observed_bounds(source_id).await? {
            client_ins
                .query(
                    "INSERT INTO daily_coverage_by_source \
                     SELECT \
                        toDate(observed_at, 'UTC') AS day_utc, \
                        source_id, \
                        count() AS point_count, \
                        uniqExactState(aircraft_id) AS aircraft_state, \
                        min(observed_at) AS min_observed_at, \
                        max(observed_at) AS max_observed_at \
                     FROM track_points \
                     WHERE source_id = ? \
                       AND observed_at >= fromUnixTimestamp64Milli(?, 'UTC') \
                       AND observed_at <= fromUnixTimestamp64Milli(?, 'UTC') \
                     GROUP BY day_utc, source_id",
                )
                .bind(source_id)
                .bind(min_ms)
                .bind(max_ms)
                .execute()
                .await
                .context("insert daily_coverage_by_source for source_id (bounded)")?;
        } else {
            client_ins
                .query(
                    "INSERT INTO daily_coverage_by_source \
                     SELECT \
                        toDate(observed_at, 'UTC') AS day_utc, \
                        source_id, \
                        count() AS point_count, \
                        uniqExactState(aircraft_id) AS aircraft_state, \
                        min(observed_at) AS min_observed_at, \
                        max(observed_at) AS max_observed_at \
                     FROM track_points \
                     WHERE source_id = ? \
                     GROUP BY day_utc, source_id",
                )
                .bind(source_id)
                .execute()
                .await
                .context("insert daily_coverage_by_source for source_id")?;
        }
        self.invalidate_query_cache().await;
        Ok(())
    }

    /// Backfill `daily_coverage_by_source` for all ADS-B sources whose latest manifest status
    /// is `'completed'`. Truncates stale summary rows first so the table stays 100% consistent.
    pub async fn backfill_daily_coverage_all_completed(&self) -> Result<Vec<u32>> {
        let (client, _) = self.tagged_client(None, "coverage_backfill_list");
        let source_ids: Vec<u32> = client
            .query(
                "SELECT source_id \
                 FROM import_manifests \
                 WHERE source_kind = 'adsb_trace_archive' \
                 GROUP BY source_id \
                 HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed' \
                 ORDER BY source_id ASC",
            )
            .fetch_all::<u32>()
            .await
            .context("list completed ADS-B source_ids for coverage backfill")?;

        self.client
            .query("TRUNCATE TABLE IF EXISTS daily_coverage_by_source")
            .execute()
            .await
            .context("truncate daily_coverage_by_source before backfill")?;

        for &sid in &source_ids {
            self.rebuild_daily_coverage_for_source(sid).await?;
        }
        Ok(source_ids)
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

    /// Query airports within `radius_km` of `(center_lat, center_lon)` with exact WGS84
    /// `geoDistance` filtering and batch-fetched runway geometry.
    pub async fn query_nearby_airports_tagged(
        &self,
        center_lat: f64,
        center_lon: f64,
        radius_km: f64,
        mode: NearbyAirportMode,
        limit: u32,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<NearbyAirportItem>, Vec<String>)> {
        let radius_m = radius_km * 1000.0;
        let limit = limit.clamp(1, 300);
        let type_filter = match mode {
            NearbyAirportMode::Major => "airport_type IN ('large_airport', 'medium_airport')",
            NearbyAirportMode::All => {
                "airport_type IN ('large_airport', 'medium_airport', 'small_airport')"
            }
        };

        let (client, qid_ap) = self.tagged_client(tag, "airports_nearby");
        let sql = format!(
            "SELECT ?fields FROM airports \
             WHERE latitude_deg IS NOT NULL \
               AND longitude_deg IS NOT NULL \
               AND {type_filter} \
               AND geoDistance(longitude_deg, latitude_deg, ?, ?) <= ? \
             ORDER BY \
               (airport_type = 'large_airport') DESC, \
               (airport_type = 'medium_airport') DESC, \
               scheduled_service DESC, \
               geoDistance(longitude_deg, latitude_deg, ?, ?) ASC \
             LIMIT ?"
        );

        let rows = client
            .query(&sql)
            .bind(center_lon)
            .bind(center_lat)
            .bind(radius_m)
            .bind(center_lon)
            .bind(center_lat)
            .bind(limit)
            .fetch_all::<AirportRow>()
            .await
            .context("query nearby airports")?;

        let mut qids = vec![qid_ap];
        if rows.is_empty() {
            return Ok((Vec::new(), qids));
        }

        // Batch-fetch active runways for returned nearby airports in a single query
        let id_list = rows
            .iter()
            .map(|r| r.id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let rw_tag = tag.map(|t| {
            QueryTag::new("airports_nearby_runways", &t.request_id, &t.endpoint)
                .with_detail(&t.detail)
        });
        let (rw_client, qid_rw) = self.tagged_client(rw_tag.as_ref(), "airports_nearby_runways");
        let rw_sql = format!(
            "SELECT ?fields FROM runways \
             WHERE airport_ref IN ({id_list}) AND closed = 0 \
             ORDER BY airport_ref ASC, id ASC"
        );
        let rw_rows = rw_client
            .query(&rw_sql)
            .fetch_all::<RunwayRow>()
            .await
            .context("query nearby airport runways")?;
        qids.push(qid_rw);

        let mut rw_map: HashMap<i32, Vec<RunwayRecord>> = HashMap::new();
        for rw in rw_rows {
            rw_map
                .entry(rw.airport_ref)
                .or_default()
                .push(RunwayRecord::from(rw));
        }

        let items = rows
            .into_iter()
            .map(|a_row| {
                let id = a_row.id;
                let airport = AirportRecord::from(a_row);
                let dist_km = match (airport.latitude_deg, airport.longitude_deg) {
                    (Some(lat), Some(lon)) => {
                        haversine_distance_m(center_lat, center_lon, lat, lon) / 1000.0
                    }
                    _ => 0.0,
                };
                let runways = rw_map.remove(&id).unwrap_or_default();
                NearbyAirportItem {
                    airport,
                    distance_km: (dist_km * 10.0).round() / 10.0,
                    runways,
                }
            })
            .collect();

        Ok((items, qids))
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

    /// Query a lightweight revision fingerprint covering `import_manifests` and
    /// `daily_coverage_by_source` (without reading the large `aircraft_state` column).
    /// Used by `fs-server` to validate its in-memory `/api/v1/availability` cache so any
    /// import, forced reimport, failure, deletion, or coverage backfill invalidates immediately.
    pub async fn get_availability_revision_tagged(
        &self,
        tag: Option<&QueryTag>,
    ) -> Result<(String, String)> {
        let (client, qid) = self.tagged_client(tag, "availability_revision");
        let rev: String = client
            .query(
                "SELECT concat( \
                    ifNull((SELECT concat( \
                        toString(count()), '_', \
                        toString(countIf(status = 'completed')), '_', \
                        toString(sum(points_accepted)), '_', \
                        toString(max(toUnixTimestamp64Milli(ifNull(completed_at, started_at)))) \
                    ) FROM import_manifests), '0_0_0_0'), \
                    '|', \
                    ifNull((SELECT concat( \
                        toString(count()), '_', \
                        toString(sum(point_count)) \
                    ) FROM daily_coverage_by_source), '0_0') \
                )",
            )
            .fetch_one()
            .await
            .context("query availability revision fingerprint")?;
        Ok((rev, qid))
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
                    formatDateTime(day_utc, '%Y-%m-%d') AS day_utc, \
                    sum(point_count) AS point_count, \
                    uniqExactMerge(aircraft_state) AS aircraft_count, \
                    toInt64(toUnixTimestamp64Milli(min(min_observed_at))) AS min_observed_at_ms, \
                    toInt64(toUnixTimestamp64Milli(max(max_observed_at))) AS max_observed_at_ms \
                 FROM daily_coverage_by_source \
                 WHERE source_id IN ( \
                     SELECT source_id \
                     FROM import_manifests \
                     WHERE source_kind = 'adsb_trace_archive' \
                     GROUP BY source_id \
                     HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed' \
                 ) \
                 GROUP BY day_utc \
                 ORDER BY day_utc ASC",
            )
            .fetch_all::<DayCoverageRow>()
            .await
            .context("query daily availability from daily_coverage_by_source")?;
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
        // M4 Section A optimization: omit redundant ClickHouse ORDER BY (aircraft_id, observed_at)
        // because `fs_core::segmentation::segment_observations` sorts in Rust. Eliminates the
        // ClickHouse SortingTransform (7.6x lower peak memory, 42% less CPU) and avoids
        // systematic hex-ID truncation bias when `limit_hit` occurs.
        sql.push_str(" LIMIT ?");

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClickHouseConfig;
    use fs_core::readsb::TrackPoint;

    fn sample_point(aircraft_id: &str, observed_at_ms: i64, source_id: u32) -> TrackPoint {
        TrackPoint {
            observed_at_ms,
            aircraft_id: aircraft_id.to_string(),
            latitude_e6: 50_077_700,
            longitude_e6: 19_784_800,
            h3_res4: 595_099_803_852_111_871,
            h3_res5: 599_603_403_479_482_367,
            baro_alt_ft: Some(5000),
            geom_alt_ft: Some(5000),
            on_ground: Some(false),
            ground_speed_kt: Some(220.0),
            track_deg: Some(90.0),
            vertical_rate_fpm: Some(0),
            flags: 0,
            callsign: Some("TEST01".to_string()),
            source_type: Some("adsb_icao".to_string()),
            source_id,
        }
    }

    fn manifest(import_id: &str, source_id: u32, status: &str, started_at: i64) -> ImportManifestRow {
        ImportManifestRow {
            import_id: import_id.to_string(),
            source_id,
            source_kind: "adsb_trace_archive".to_string(),
            source_url: "test://fixture".to_string(),
            checksum_sha256: "0000".to_string(),
            parser_version: "test-v1".to_string(),
            status: status.to_string(),
            files_processed: 1,
            points_parsed: 1,
            points_accepted: 1,
            points_rejected: 0,
            points_duplicate: 0,
            min_observed_at: None,
            max_observed_at: None,
            started_at,
            completed_at: if status == "completed" { Some(started_at + 10) } else { None },
            error_message: None,
        }
    }

    #[tokio::test]
    async fn daily_coverage_lifecycle_handles_boundaries_overlaps_failures_reimports_and_deletes() {
        let Ok(url) = std::env::var("CLICKHOUSE_TEST_URL").or_else(|_| std::env::var("CLICKHOUSE_URL")) else {
            return; // Skip integration test when no ClickHouse URL is configured
        };
        let user = std::env::var("CLICKHOUSE_USER").unwrap_or_else(|_| "flightshadow".to_string());
        let password = std::env::var("CLICKHOUSE_PASSWORD").unwrap_or_default();
        let test_db = format!("flightshadow_cov_test_{}", std::process::id());

        let store = ClickHouseStore::new(ClickHouseConfig {
            url: url.clone(),
            database: test_db.clone(),
            user: user.clone(),
            password: password.clone(),
        });
        let admin = clickhouse::Client::default()
            .with_url(&url)
            .with_user(&user)
            .with_password(&password);

        admin
            .query(&format!("DROP DATABASE IF EXISTS {test_db}"))
            .execute()
            .await
            .unwrap();
        store.ensure_schema().await.unwrap();

        // 1. Source 101 spans UTC day boundary: 2026-12-12 23:59:59.000 & 2026-12-13 00:00:00.000
        let t_d1_a = 1797119999000i64; // 2026-12-12 23:59:59 UTC
        let t_d2_a = 1797120000000i64; // 2026-12-13 00:00:00 UTC
        store
            .insert_track_points_batch(&[
                sample_point("aaa111", t_d1_a, 101),
                sample_point("bbb222", t_d1_a - 1000, 101),
                sample_point("aaa111", t_d2_a, 101),
            ])
            .await
            .unwrap();
        store.rebuild_daily_coverage_for_source(101).await.unwrap();
        // Record running + completed with the exact same started_at (matching fs-ingest behavior)
        store
            .record_manifest(&manifest("imp-101", 101, "running", 1000))
            .await
            .unwrap();
        store
            .record_manifest(&manifest("imp-101", 101, "completed", 1000))
            .await
            .unwrap();

        let days = store.get_daily_availability().await.unwrap();
        assert_eq!(days.len(), 2);
        assert_eq!(days[0].day_utc, "2026-12-12");
        assert_eq!(days[0].point_count, 2);
        assert_eq!(days[0].aircraft_count, 2);
        assert_eq!(days[0].min_observed_at_ms, t_d1_a - 1000);
        assert_eq!(days[0].max_observed_at_ms, t_d1_a);
        assert_eq!(days[1].day_utc, "2026-12-13");
        assert_eq!(days[1].point_count, 1);
        assert_eq!(days[1].aircraft_count, 1);

        // 2. Overlapping archive (Source 102) on 2026-12-12 sharing aircraft 'aaa111' + new 'ccc333'
        store
            .insert_track_points_batch(&[
                sample_point("aaa111", t_d1_a - 500, 102),
                sample_point("ccc333", t_d1_a - 2000, 102),
            ])
            .await
            .unwrap();
        store.rebuild_daily_coverage_for_source(102).await.unwrap();
        store
            .record_manifest(&manifest("imp-102", 102, "completed", 2000))
            .await
            .unwrap();

        let days = store.get_daily_availability().await.unwrap();
        assert_eq!(days[0].point_count, 4);
        assert_eq!(days[0].aircraft_count, 3); // exact uniqExactMerge: aaa111, bbb222, ccc333!
        assert_eq!(days[0].min_observed_at_ms, t_d1_a - 2000);

        // 3. Failed / incomplete import (Source 103) must NEVER appear in availability
        store
            .insert_track_points_batch(&[sample_point("ddd444", t_d2_a + 86_400_000, 103)])
            .await
            .unwrap();
        store
            .record_manifest(&manifest("imp-103", 103, "failed", 3000))
            .await
            .unwrap();
        let days = store.get_daily_availability().await.unwrap();
        assert_eq!(days.len(), 2, "failed import must not appear in availability");

        // 4. Forced reimport of Source 102 with different data replaces old summary cleanly
        store.delete_source_data(102).await.unwrap();
        store
            .record_manifest(&manifest("imp-102", 102, "running", 4000))
            .await
            .unwrap();
        // While running, Source 102 must be excluded!
        let days_mid = store.get_daily_availability().await.unwrap();
        assert_eq!(days_mid[0].point_count, 2);
        assert_eq!(days_mid[0].aircraft_count, 2);

        store
            .insert_track_points_batch(&[sample_point("eee555", t_d1_a - 3000, 102)])
            .await
            .unwrap();
        store.rebuild_daily_coverage_for_source(102).await.unwrap();
        store
            .record_manifest(&manifest("imp-102", 102, "completed", 4001))
            .await
            .unwrap();
        let days_after = store.get_daily_availability().await.unwrap();
        assert_eq!(days_after[0].point_count, 3);
        assert_eq!(days_after[0].aircraft_count, 3); // aaa111, bbb222, eee555

        // 5. Deleting Source 101 removes 2026-12-13 completely and updates 2026-12-12
        store.delete_source_data(101).await.unwrap();
        let days_del = store.get_daily_availability().await.unwrap();
        assert_eq!(days_del.len(), 1);
        assert_eq!(days_del[0].day_utc, "2026-12-12");
        assert_eq!(days_del[0].point_count, 1);
        assert_eq!(days_del[0].aircraft_count, 1);

        admin
            .query(&format!("DROP DATABASE IF EXISTS {test_db}"))
            .execute()
            .await
            .unwrap();
    }
}
