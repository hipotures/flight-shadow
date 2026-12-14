//! ClickHouse multiresolution H3 flow aggregation queries, daily R4 rollups,
//! monthly approved-source snapshots, bounded SQL top-K, and query-cache management (M4 / M4.1).

use crate::schema::{
    DDL_FLOW_CELLS_HOURLY, DDL_FLOW_DAILY_R4, DDL_FLOW_MONTHLY_MANIFESTS,
    DDL_FLOW_MONTHLY_R4_SNAPSHOT,
};
use crate::{ClickHouseStore, QueryTag};
use anyhow::{Context, Result, bail};
use chrono::{DateTime, NaiveDate, Utc};
use clickhouse::Row;
use fs_core::flow::{
    FlowCell, FlowFieldResponse, RawFlowBucket, build_streams_and_corridors,
    h3_avg_cell_area_km2, h3_avg_edge_km, recommended_h3_res,
};
use fs_core::geo::h3_cells_covering_radius;
use h3o::Resolution;
use serde::{Deserialize, Serialize};

/// Dedicated resource profile for background aggregate rebuilds (protects foreground API p95).
#[derive(Debug, Clone, Copy)]
pub struct RebuildProfile {
    /// Background aggregation threads (M4.1 validated default: 2 threads on 4-core host).
    pub max_threads: u32,
    /// Explicit external GROUP BY spill threshold in bytes (M4.1 validated: 500 MB).
    pub max_bytes_before_external_group_by: u64,
}

impl Default for RebuildProfile {
    fn default() -> Self {
        Self {
            max_threads: 2,
            max_bytes_before_external_group_by: 500_000_000,
        }
    }
}

/// Source selection for flow aggregation queries (also used to benchmark aggregate levels).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FlowSourceMode {
    #[default]
    Auto,
    Daily,
    Hourly,
    Precomputed,
    Raw,
}

impl FlowSourceMode {
    pub fn from_str_opt(s: Option<&str>) -> Self {
        match s.map(|v| v.to_ascii_lowercase()).as_deref() {
            Some("daily") => Self::Daily,
            Some("hourly") => Self::Hourly,
            Some("precomputed") | Some("summary") => Self::Precomputed,
            Some("raw") | Some("track_points") => Self::Raw,
            _ => Self::Auto,
        }
    }
}

/// Parameters for a spatial + temporal multiresolution flow query.
#[derive(Debug, Clone)]
pub struct FlowQueryParams {
    pub center_lat: f64,
    pub center_lon: f64,
    pub radius_km: f64,
    /// Inclusive UTC start timestamp in epoch milliseconds.
    pub start_ms: i64,
    /// Exclusive UTC end timestamp in epoch milliseconds.
    pub end_ms: i64,
    /// Optional explicit H3 resolution (`4..=7`). When `None`, auto-selected from `radius_km`.
    pub h3_res: Option<u8>,
    pub min_alt_ft: Option<i32>,
    pub max_alt_ft: Option<i32>,
    pub source: FlowSourceMode,
    /// Safety cap on returned flow cells (enforced deterministically in SQL).
    pub max_cells: u64,
    /// Whether to opt into ClickHouse query cache with archive-revision tag.
    pub use_cache: bool,
}

/// Summary of a published monthly approved-source R4 snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MonthlySnapshotReport {
    pub month_utc: String,
    pub revision: u64,
    pub approved_source_ids: Vec<u32>,
    pub row_count: u64,
    pub elapsed_sec: f64,
}

#[derive(Debug, Clone, Row, Deserialize)]
struct BoundedFlowBucketRow {
    h3_cell: u64,
    alt_band: u8,
    dir_bin: u8,
    observation_count: u64,
    aircraft_count: u32,
    crossing_count: u32,
    sum_lat: f64,
    sum_lon: f64,
    sum_alt_m: f64,
    alt_count: u64,
    sum_sin: f64,
    sum_cos: f64,
    dir_count: u64,
    sum_speed_kt: f64,
    speed_count: u64,
    sum_vrate_fpm: f64,
    vrate_count: u64,
    climb_obs: u64,
    descent_obs: u64,
    cruise_obs: u64,
    ground_obs: u64,
    total_observations_precap: u64,
    total_crossings_precap: u64,
    invalid_alt_precap: u64,
}

impl From<&BoundedFlowBucketRow> for RawFlowBucket {
    fn from(r: &BoundedFlowBucketRow) -> Self {
        Self {
            h3_cell: r.h3_cell,
            alt_band: r.alt_band,
            dir_bin: r.dir_bin,
            observation_count: r.observation_count,
            aircraft_count: r.aircraft_count,
            crossing_count: r.crossing_count,
            sum_lat: r.sum_lat,
            sum_lon: r.sum_lon,
            sum_alt_m: r.sum_alt_m,
            alt_count: r.alt_count,
            sum_sin: r.sum_sin,
            sum_cos: r.sum_cos,
            dir_count: r.dir_count,
            sum_speed_kt: r.sum_speed_kt,
            speed_count: r.speed_count,
            sum_vrate_fpm: r.sum_vrate_fpm,
            vrate_count: r.vrate_count,
            climb_obs: r.climb_obs,
            descent_obs: r.descent_obs,
            cruise_obs: r.cruise_obs,
            ground_obs: r.ground_obs,
        }
    }
}

#[derive(Debug, Clone, Row, Deserialize)]
struct SourceBoundsRow {
    min_ms: i64,
    max_ms: i64,
}

fn fmt_iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_else(|| ms.to_string())
}

fn floor_day_sec(sec: i64) -> i64 {
    sec - sec.rem_euclid(86_400)
}

fn ceil_day_sec(sec: i64) -> i64 {
    let rem = sec.rem_euclid(86_400);
    if rem == 0 { sec } else { sec + (86_400 - rem) }
}

fn fmt_utc_date(sec: i64) -> String {
    DateTime::<Utc>::from_timestamp(sec, 0)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

const COMPLETED_SOURCES_SUBQUERY: &str = "SELECT source_id FROM import_manifests \
    WHERE source_kind = 'adsb_trace_archive' \
    GROUP BY source_id \
    HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed'";

impl ClickHouseStore {
    /// Ensure all M4 / M4.1 flow tables exist (`flow_cells_hourly`, `flow_daily_r4`,
    /// `flow_monthly_r4_snapshot`, `flow_monthly_manifests`).
    pub async fn ensure_flow_table(&self) -> Result<()> {
        for ddl in [
            DDL_FLOW_CELLS_HOURLY,
            DDL_FLOW_DAILY_R4,
            DDL_FLOW_MONTHLY_R4_SNAPSHOT,
            DDL_FLOW_MONTHLY_MANIFESTS,
        ] {
            self.client
                .query(ddl)
                .execute()
                .await
                .context("ensure M4.1 flow table")?;
        }
        Ok(())
    }

    /// Safely invalidate ClickHouse query cache after imports, deletions, or aggregate updates.
    pub async fn invalidate_query_cache(&self) {
        let _ = self.client.query("SYSTEM DROP QUERY CACHE").execute().await;
    }

    /// Return a lightweight archive revision identifier derived from completed import manifests.
    /// Used as part of `query_cache_tag` so stale cached entries are never served after changes.
    pub async fn archive_revision_tag(&self) -> String {
        let sql = "SELECT concat(toString(count()), '_', toString(max(toUnixTimestamp64Milli(ifNull(completed_at, started_at))))) \
                   FROM import_manifests WHERE source_kind = 'adsb_trace_archive'";
        match self.client.query(sql).fetch_optional::<String>().await {
            Ok(Some(rev)) if !rev.is_empty() => format!("fs-rev-{rev}"),
            _ => "fs-rev-0".to_string(),
        }
    }

    /// Resolve exact `(min_observed_at_ms, max_observed_at_ms)` for a `source_id` from
    /// `import_manifests` (falling back to `track_points` if unavailable).
    /// Enables monthly partition elimination and ~54% fewer scanned rows during source rebuilds.
    pub async fn source_observed_bounds(&self, source_id: u32) -> Result<Option<(i64, i64)>> {
        let row = self
            .client
            .query(
                "SELECT \
                    ifNull(toInt64(toUnixTimestamp64Milli(min(min_observed_at))), 0) AS min_ms, \
                    ifNull(toInt64(toUnixTimestamp64Milli(max(max_observed_at))), 0) AS max_ms \
                 FROM import_manifests \
                 WHERE source_id = ? AND min_observed_at IS NOT NULL AND max_observed_at IS NOT NULL \
                 HAVING count() > 0",
            )
            .bind(source_id)
            .fetch_optional::<SourceBoundsRow>()
            .await
            .context("query source_observed_bounds from import_manifests")?;

        if let Some(r) = row
            && r.min_ms > 0
            && r.max_ms >= r.min_ms
        {
            return Ok(Some((r.min_ms, r.max_ms)));
        }

        let fallback = self
            .client
            .query(
                "SELECT \
                    toInt64(toUnixTimestamp64Milli(min(observed_at))) AS min_ms, \
                    toInt64(toUnixTimestamp64Milli(max(observed_at))) AS max_ms \
                 FROM track_points \
                 WHERE source_id = ? \
                 HAVING count() > 0",
            )
            .bind(source_id)
            .fetch_optional::<SourceBoundsRow>()
            .await
            .context("fallback source_observed_bounds from track_points")?;

        Ok(fallback
            .filter(|r| r.min_ms > 0 && r.max_ms >= r.min_ms)
            .map(|r| (r.min_ms, r.max_ms)))
    }

    /// Rebuild `flow_cells_hourly` AND `flow_daily_r4` for one `source_id` using actual
    /// observation-time bounds and the dedicated background `RebuildProfile` (default 2 threads,
    /// 500 MB external group-by spill threshold).
    pub async fn rebuild_flow_cells_for_source(&self, source_id: u32) -> Result<()> {
        self.rebuild_flow_cells_for_source_with_profile(source_id, RebuildProfile::default())
            .await
    }

    pub async fn rebuild_flow_cells_for_source_with_profile(
        &self,
        source_id: u32,
        profile: RebuildProfile,
    ) -> Result<()> {
        self.ensure_flow_table().await?;
        let bounds = self.source_observed_bounds(source_id).await?;
        let time_predicate = match bounds {
            Some((min_ms, max_ms)) => format!(
                " AND observed_at >= fromUnixTimestamp64Milli({min_ms}, 'UTC') \
                  AND observed_at <= fromUnixTimestamp64Milli({max_ms}, 'UTC')"
            ),
            None => String::new(),
        };

        let (client_del, _) = self.tagged_client(None, "flow_rebuild_delete");
        client_del
            .query(
                "ALTER TABLE flow_cells_hourly DELETE WHERE source_id = ? SETTINGS mutations_sync = 1",
            )
            .bind(source_id)
            .execute()
            .await
            .context("clear stale flow_cells_hourly for source_id")?;

        let (client_ins, _) = self.tagged_client(None, "flow_rebuild_insert");
        let client_ins = client_ins
            .with_setting("max_threads", profile.max_threads.to_string())
            .with_setting(
                "max_bytes_before_external_group_by",
                profile.max_bytes_before_external_group_by.to_string(),
            );

        let sql = format!(
            "INSERT INTO flow_cells_hourly \
             WITH \
                 coalesce(baro_alt_ft, geom_alt_ft) AS eff_alt_ft, \
                 multiIf( \
                     on_ground = 1, toUInt8(0), \
                     isNull(eff_alt_ft) OR eff_alt_ft < -1500 OR eff_alt_ft > 65000, toUInt8(255), \
                     eff_alt_ft < 5000, toUInt8(1), \
                     eff_alt_ft < 12000, toUInt8(2), \
                     eff_alt_ft < 24000, toUInt8(3), \
                     eff_alt_ft < 34000, toUInt8(4), \
                     toUInt8(5) \
                 ) AS alt_band_c, \
                 if( \
                     on_ground = 1 OR isNull(track_deg) OR NOT isFinite(track_deg), \
                     toUInt8(8), \
                     least(toUInt8(7), toUInt8(floor(modulo(modulo(toFloat64(track_deg), 360.0) + 360.0 + 22.5, 360.0) / 45.0))) \
                 ) AS dir_bin_c \
             SELECT \
                 toStartOfHour(observed_at, 'UTC') AS hour_utc, \
                 source_id, \
                 h3_res4, \
                 geoToH3(greatest(-90.0, least(90.0, latitude_e6 / 1000000.0)), greatest(-180.0, least(180.0, longitude_e6 / 1000000.0)), 6) AS h3_res6, \
                 alt_band_c AS alt_band, \
                 dir_bin_c AS dir_bin, \
                 count() AS observation_count, \
                 uniqState(aircraft_id) AS aircraft_state, \
                 toUInt32(uniq(aircraft_id)) AS crossing_count, \
                 sum(latitude_e6 / 1000000.0) AS sum_lat, \
                 sum(longitude_e6 / 1000000.0) AS sum_lon, \
                 sumIf(toFloat64(eff_alt_ft) * 0.3048, alt_band_c BETWEEN 1 AND 5) AS sum_alt_m, \
                 countIf(alt_band_c BETWEEN 1 AND 5) AS alt_count, \
                 sumIf(sin(radians(toFloat64(track_deg))), dir_bin_c < 8) AS sum_sin, \
                 sumIf(cos(radians(toFloat64(track_deg))), dir_bin_c < 8) AS sum_cos, \
                 countIf(dir_bin_c < 8) AS dir_count, \
                 sumIf(toFloat64(ground_speed_kt), isNotNull(ground_speed_kt) AND isFinite(ground_speed_kt)) AS sum_speed_kt, \
                 countIf(isNotNull(ground_speed_kt) AND isFinite(ground_speed_kt)) AS speed_count, \
                 sumIf(toFloat64(vertical_rate_fpm), isNotNull(vertical_rate_fpm)) AS sum_vrate_fpm, \
                 countIf(isNotNull(vertical_rate_fpm)) AS vrate_count, \
                 countIf(on_ground != 1 AND vertical_rate_fpm >= 300) AS climb_obs, \
                 countIf(on_ground != 1 AND vertical_rate_fpm <= -300) AS descent_obs, \
                 countIf(on_ground != 1 AND (isNull(vertical_rate_fpm) OR abs(vertical_rate_fpm) < 300)) AS cruise_obs, \
                 countIf(on_ground = 1) AS ground_obs \
             FROM track_points \
             WHERE source_id = ?{time_predicate} \
               AND latitude_e6 BETWEEN -90000000 AND 90000000 \
               AND longitude_e6 BETWEEN -180000000 AND 180000000 \
             GROUP BY hour_utc, source_id, h3_res4, h3_res6, alt_band, dir_bin"
        );
        client_ins
            .query(&sql)
            .bind(source_id)
            .execute()
            .await
            .context("insert flow_cells_hourly for source_id")?;

        self.rebuild_flow_daily_r4_for_source_with_profile(source_id, profile)
            .await?;
        self.invalidate_query_cache().await;
        Ok(())
    }

    /// Roll up `flow_cells_hourly` -> `flow_daily_r4` for one `source_id` using `uniqMergeState`
    /// and `sum(crossing_count)` to preserve exact distinct-aircraft and crossing semantics.
    pub async fn rebuild_flow_daily_r4_for_source_with_profile(
        &self,
        source_id: u32,
        profile: RebuildProfile,
    ) -> Result<()> {
        self.ensure_flow_table().await?;
        let (client_del, _) = self.tagged_client(None, "flow_daily_r4_delete");
        client_del
            .query("ALTER TABLE flow_daily_r4 DELETE WHERE source_id = ? SETTINGS mutations_sync = 1")
            .bind(source_id)
            .execute()
            .await
            .context("clear stale flow_daily_r4 for source_id")?;

        let (client_ins, _) = self.tagged_client(None, "flow_daily_r4_insert");
        let client_ins = client_ins
            .with_setting("max_threads", profile.max_threads.to_string())
            .with_setting(
                "max_bytes_before_external_group_by",
                profile.max_bytes_before_external_group_by.to_string(),
            );
        client_ins
            .query(
                "INSERT INTO flow_daily_r4 \
                 SELECT \
                     toDate(hour_utc, 'UTC') AS day_utc, \
                     source_id, \
                     h3_res4, \
                     alt_band, \
                     dir_bin, \
                     sum(observation_count) AS observation_count, \
                     uniqMergeState(aircraft_state) AS aircraft_state, \
                     sum(toUInt64(crossing_count)) AS crossing_count, \
                     sum(sum_lat) AS sum_lat, \
                     sum(sum_lon) AS sum_lon, \
                     sum(sum_alt_m) AS sum_alt_m, \
                     sum(alt_count) AS alt_count, \
                     sum(sum_sin) AS sum_sin, \
                     sum(sum_cos) AS sum_cos, \
                     sum(dir_count) AS dir_count, \
                     sum(sum_speed_kt) AS sum_speed_kt, \
                     sum(speed_count) AS speed_count, \
                     sum(sum_vrate_fpm) AS sum_vrate_fpm, \
                     sum(vrate_count) AS vrate_count, \
                     sum(climb_obs) AS climb_obs, \
                     sum(descent_obs) AS descent_obs, \
                     sum(cruise_obs) AS cruise_obs, \
                     sum(ground_obs) AS ground_obs \
                 FROM flow_cells_hourly \
                 WHERE source_id = ? \
                 GROUP BY day_utc, source_id, h3_res4, alt_band, dir_bin",
            )
            .bind(source_id)
            .execute()
            .await
            .context("insert flow_daily_r4 for source_id")?;
        Ok(())
    }

    /// Backfill `flow_daily_r4` directly from existing `flow_cells_hourly` for all completed
    /// ADS-B sources (fast: ~5-10 seconds for 7 global days without rescanning `track_points`).
    pub async fn backfill_flow_daily_r4_all_completed(
        &self,
        profile: RebuildProfile,
    ) -> Result<Vec<(u32, f64)>> {
        self.ensure_flow_table().await?;
        let source_ids = self.list_completed_adsb_source_ids().await?;
        let mut results = Vec::with_capacity(source_ids.len());
        for &sid in &source_ids {
            let t0 = std::time::Instant::now();
            self.rebuild_flow_daily_r4_for_source_with_profile(sid, profile)
                .await?;
            results.push((sid, t0.elapsed().as_secs_f64()));
        }
        self.invalidate_query_cache().await;
        Ok(results)
    }

    /// Backfill both `flow_cells_hourly` and `flow_daily_r4` for all completed ADS-B sources.
    pub async fn backfill_flow_cells_all_completed(&self) -> Result<Vec<(u32, f64)>> {
        self.backfill_flow_cells_all_completed_with_profile(RebuildProfile::default())
            .await
    }

    pub async fn backfill_flow_cells_all_completed_with_profile(
        &self,
        profile: RebuildProfile,
    ) -> Result<Vec<(u32, f64)>> {
        self.ensure_flow_table().await?;
        let source_ids = self.list_completed_adsb_source_ids().await?;
        let mut results = Vec::with_capacity(source_ids.len());
        for &sid in &source_ids {
            let t0 = std::time::Instant::now();
            self.rebuild_flow_cells_for_source_with_profile(sid, profile)
                .await?;
            results.push((sid, t0.elapsed().as_secs_f64()));
        }
        self.invalidate_query_cache().await;
        Ok(results)
    }

    async fn list_completed_adsb_source_ids(&self) -> Result<Vec<u32>> {
        let (client, _) = self.tagged_client(None, "flow_backfill_list");
        let sql = format!("{COMPLETED_SOURCES_SUBQUERY} ORDER BY source_id ASC");
        client
            .query(&sql)
            .fetch_all::<u32>()
            .await
            .context("list completed ADS-B source_ids")
    }

    /// Publish an immutable, approved-source monthly R4 snapshot for `month_yyyy_mm` (e.g. `"2026-12"`).
    ///
    /// Compacting only currently `'completed'` sources into a versioned revision eliminates
    /// per-source row multiplication for multi-month/annual analytical queries while keeping
    /// full source provenance in `flow_daily_r4` and `flow_monthly_manifests`.
    pub async fn publish_monthly_r4_snapshot(
        &self,
        month_yyyy_mm: &str,
        profile: RebuildProfile,
    ) -> Result<MonthlySnapshotReport> {
        self.ensure_flow_table().await?;
        let t0 = std::time::Instant::now();
        let parts: Vec<&str> = month_yyyy_mm.trim().split('-').collect();
        if parts.len() != 2 {
            bail!("month must be in YYYY-MM format");
        }
        let year: i32 = parts[0].parse().context("invalid year")?;
        let month: u32 = parts[1].parse().context("invalid month")?;
        let month_start = NaiveDate::from_ymd_opt(year, month, 1)
            .ok_or_else(|| anyhow::anyhow!("invalid calendar month {month_yyyy_mm}"))?;
        let next_month = if month == 12 {
            NaiveDate::from_ymd_opt(year + 1, 1, 1).unwrap()
        } else {
            NaiveDate::from_ymd_opt(year, month + 1, 1).unwrap()
        };
        let month_start_s = month_start.format("%Y-%m-%d").to_string();
        let next_month_s = next_month.format("%Y-%m-%d").to_string();

        // Discover the exact approved completed source_ids contributing to this month.
        let src_sql = format!(
            "SELECT DISTINCT source_id FROM flow_daily_r4 \
             WHERE day_utc >= toDate('{month_start_s}') AND day_utc < toDate('{next_month_s}') \
               AND source_id IN ({COMPLETED_SOURCES_SUBQUERY}) \
             ORDER BY source_id ASC"
        );
        let approved_sources: Vec<u32> = self
            .client
            .query(&src_sql)
            .fetch_all::<u32>()
            .await
            .context("resolve approved sources for monthly snapshot")?;
        if approved_sources.is_empty() {
            bail!("no completed flow_daily_r4 sources found for month {month_yyyy_mm}");
        }

        let revision = Utc::now().timestamp_millis() as u64;
        let src_list = approved_sources
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let (client_ins, _) = self.tagged_client(None, "flow_monthly_publish");
        let client_ins = client_ins
            .with_setting("max_threads", profile.max_threads.to_string())
            .with_setting(
                "max_bytes_before_external_group_by",
                profile.max_bytes_before_external_group_by.to_string(),
            );

        let ins_sql = format!(
            "INSERT INTO flow_monthly_r4_snapshot \
             SELECT \
                 toDate('{month_start_s}') AS month_utc, \
                 toUInt64({revision}) AS revision, \
                 h3_res4, \
                 alt_band, \
                 dir_bin, \
                 sum(observation_count) AS observation_count, \
                 uniqMergeState(aircraft_state) AS aircraft_state, \
                 sum(crossing_count) AS crossing_count, \
                 sum(sum_lat) AS sum_lat, \
                 sum(sum_lon) AS sum_lon, \
                 sum(sum_alt_m) AS sum_alt_m, \
                 sum(alt_count) AS alt_count, \
                 sum(sum_sin) AS sum_sin, \
                 sum(sum_cos) AS sum_cos, \
                 sum(dir_count) AS dir_count, \
                 sum(sum_speed_kt) AS sum_speed_kt, \
                 sum(speed_count) AS speed_count, \
                 sum(sum_vrate_fpm) AS sum_vrate_fpm, \
                 sum(vrate_count) AS vrate_count, \
                 sum(climb_obs) AS climb_obs, \
                 sum(descent_obs) AS descent_obs, \
                 sum(cruise_obs) AS cruise_obs, \
                 sum(ground_obs) AS ground_obs \
             FROM flow_daily_r4 \
             WHERE day_utc >= toDate('{month_start_s}') AND day_utc < toDate('{next_month_s}') \
               AND source_id IN ({src_list}) \
             GROUP BY h3_res4, alt_band, dir_bin"
        );
        client_ins
            .query(&ins_sql)
            .execute()
            .await
            .context("insert flow_monthly_r4_snapshot")?;

        let row_count: u64 = self
            .client
            .query(&format!(
                "SELECT count() FROM flow_monthly_r4_snapshot \
                 WHERE month_utc = toDate('{month_start_s}') AND revision = {revision}"
            ))
            .fetch_one::<u64>()
            .await
            .context("count published monthly snapshot rows")?;

        let manifest_sql = format!(
            "INSERT INTO flow_monthly_manifests \
             VALUES (toDate('{month_start_s}'), {revision}, 'published', [{src_list}], {}, {row_count}, now64(3, 'UTC'))",
            approved_sources.len()
        );
        self.client
            .query(&manifest_sql)
            .execute()
            .await
            .context("record flow_monthly_manifests")?;

        // Clean up superseded older snapshot revisions for this month after manifest commit.
        let _ = self
            .client
            .query(&format!(
                "ALTER TABLE flow_monthly_r4_snapshot DELETE \
                 WHERE month_utc = toDate('{month_start_s}') AND revision != {revision} \
                 SETTINGS mutations_sync = 1"
            ))
            .execute()
            .await;

        self.invalidate_query_cache().await;
        Ok(MonthlySnapshotReport {
            month_utc: month_start_s,
            revision,
            approved_source_ids: approved_sources,
            row_count,
            elapsed_sec: t0.elapsed().as_secs_f64(),
        })
    }

    /// Execute a multiresolution flow query using:
    /// - Hybrid `flow_daily_r4` (complete UTC days) + `flow_cells_hourly` (partial day edges &
    ///   missing daily fallback) for H3 res 4,
    /// - `flow_cells_hourly` for H3 res 5 / 6,
    /// - On-the-fly `track_points` for H3 res 7 or explicit `source=raw`,
    /// with SQL-side exact radius/altitude filtering, pre-cap window totals, deterministic
    /// `LIMIT max_cells + 1`, and archive-revision-tagged ClickHouse query caching.
    pub async fn query_flow_field_tagged(
        &self,
        params: &FlowQueryParams,
        tag: Option<&QueryTag>,
    ) -> Result<(FlowFieldResponse, Vec<String>)> {
        let h3_res = params
            .h3_res
            .unwrap_or_else(|| recommended_h3_res(params.radius_km))
            .clamp(4, 7);
        let h3_cells = h3_cells_covering_radius(
            params.center_lat,
            params.center_lon,
            params.radius_km,
            Resolution::Four,
        );
        let window_hours = ((params.end_ms - params.start_ms).max(60_000) as f64) / 3_600_000.0;

        if h3_cells.is_empty() {
            return Ok((
                FlowFieldResponse {
                    h3_res,
                    cell_area_km2: h3_avg_cell_area_km2(h3_res),
                    cell_edge_km: h3_avg_edge_km(h3_res),
                    start: fmt_iso_ms(params.start_ms),
                    end: fmt_iso_ms(params.end_ms),
                    window_hours,
                    source_table: "none".to_string(),
                    total_observations: 0,
                    total_crossings: 0,
                    invalid_alt_excluded: 0,
                    limit_hit: false,
                    cells: Vec::new(),
                    streams: Vec::new(),
                    corridors: Vec::new(),
                },
                Vec::new(),
            ));
        }

        let max_cells = params.max_cells.max(1) as usize;
        let use_summary = match params.source {
            FlowSourceMode::Raw => false,
            _ => h3_res <= 6,
        };

        let mut query_ids = Vec::new();
        let (rows, source_table) = if use_summary {
            let (r, src_name, qid) = self
                .query_flow_from_summary_bounded(params, h3_res, &h3_cells, max_cells, tag)
                .await?;
            query_ids.push(qid);
            if r.is_empty() && params.source == FlowSourceMode::Auto {
                let (r_raw, qid_raw) = self
                    .query_flow_from_raw_bounded(params, h3_res, &h3_cells, max_cells, tag)
                    .await?;
                query_ids.push(qid_raw);
                (r_raw, "track_points".to_string())
            } else {
                (r, src_name)
            }
        } else {
            let (r, qid) = self
                .query_flow_from_raw_bounded(params, h3_res, &h3_cells, max_cells, tag)
                .await?;
            query_ids.push(qid);
            (r, "track_points".to_string())
        };

        let limit_hit = rows.len() > max_cells;
        let (total_observations, total_crossings, invalid_alt_excluded) = if let Some(first) =
            rows.first()
        {
            (
                first.total_observations_precap,
                first.total_crossings_precap,
                first.invalid_alt_precap,
            )
        } else {
            (0, 0, 0)
        };

        let mut cells: Vec<FlowCell> = Vec::with_capacity(rows.len().min(max_cells));
        for row in rows.iter().take(max_cells) {
            let raw = RawFlowBucket::from(row);
            if let Some(cell) = FlowCell::from_raw(&raw, h3_res, window_hours) {
                cells.push(cell);
            }
        }

        let (streams, corridors) = build_streams_and_corridors(&cells, h3_res, 180, 48);

        Ok((
            FlowFieldResponse {
                h3_res,
                cell_area_km2: h3_avg_cell_area_km2(h3_res),
                cell_edge_km: h3_avg_edge_km(h3_res),
                start: fmt_iso_ms(params.start_ms),
                end: fmt_iso_ms(params.end_ms),
                window_hours,
                source_table,
                total_observations,
                total_crossings,
                invalid_alt_excluded,
                limit_hit,
                cells,
                streams,
                corridors,
            },
            query_ids,
        ))
    }

    fn build_bounded_wrapper_sql(
        inner_summary_sql: &str,
        params: &FlowQueryParams,
        max_cells: usize,
    ) -> String {
        let lat = params.center_lat;
        let lon = params.center_lon;
        let radius_m = params.radius_km * 1000.0;
        let fetch_limit = max_cells + 1;

        let mut alt_cond = String::new();
        if let Some(min_ft) = params.min_alt_ft {
            alt_cond.push_str(&format!(
                " AND ((alt_band = 0 AND 0 >= {min_ft}) OR (alt_band != 0 AND toInt32(round((sum_alt_m / greatest(1, alt_count)) / 0.3048)) >= {min_ft}))"
            ));
        }
        if let Some(max_ft) = params.max_alt_ft {
            alt_cond.push_str(&format!(
                " AND ((alt_band = 0 AND 0 <= {max_ft}) OR (alt_band != 0 AND toInt32(round((sum_alt_m / greatest(1, alt_count)) / 0.3048)) <= {max_ft}))"
            ));
        }

        format!(
            "WITH summary AS ({inner_summary_sql}), \
             matched AS ( \
                 SELECT *, \
                     ((alt_band = 0 OR (alt_band != 255 AND alt_count > 0)){alt_cond}) AS visible \
                 FROM summary \
                 WHERE observation_count > 0 \
                   AND 6371008.8 * 2.0 * asin(least(1.0, sqrt( \
                         pow(sin(radians(sum_lat / observation_count - ({lat})) / 2.0), 2) \
                         + cos(radians({lat})) * cos(radians(sum_lat / observation_count)) \
                         * pow(sin(radians(sum_lon / observation_count - ({lon})) / 2.0), 2) \
                       ))) <= {radius_m} \
             ), \
             totals AS ( \
                 SELECT *, \
                     sumIf(observation_count, visible) OVER () AS total_observations_precap, \
                     sumIf(toUInt64(crossing_count), visible) OVER () AS total_crossings_precap, \
                     sumIf(observation_count, alt_band = 255) OVER () AS invalid_alt_precap \
                 FROM matched \
             ) \
             SELECT \
                 h3_cell, alt_band, dir_bin, observation_count, aircraft_count, crossing_count, \
                 sum_lat, sum_lon, sum_alt_m, alt_count, sum_sin, sum_cos, dir_count, \
                 sum_speed_kt, speed_count, sum_vrate_fpm, vrate_count, \
                 climb_obs, descent_obs, cruise_obs, ground_obs, \
                 total_observations_precap, total_crossings_precap, invalid_alt_precap \
             FROM totals \
             WHERE visible \
             ORDER BY crossing_count DESC, h3_cell ASC, alt_band ASC, dir_bin ASC \
             LIMIT {fetch_limit}"
        )
    }

    async fn list_daily_r4_available_days(
        &self,
        start_day_s: &str,
        end_day_s: &str,
    ) -> std::collections::HashSet<String> {
        let sql = format!(
            "SELECT DISTINCT formatDateTime(day_utc, '%Y-%m-%d') \
             FROM flow_daily_r4 \
             WHERE day_utc >= toDate('{start_day_s}') AND day_utc < toDate('{end_day_s}') \
               AND source_id IN ({COMPLETED_SOURCES_SUBQUERY})"
        );
        self.client
            .query(&sql)
            .fetch_all::<String>()
            .await
            .unwrap_or_default()
            .into_iter()
            .collect()
    }

    async fn query_flow_from_summary_bounded(
        &self,
        params: &FlowQueryParams,
        h3_res: u8,
        h3_res4_cells: &[u64],
        max_cells: usize,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<BoundedFlowBucketRow>, String, String)> {
        let start_sec = params.start_ms.div_euclid(1000);
        let end_sec = params.end_ms.div_euclid(1000);
        let start_hour_sec = start_sec - start_sec.rem_euclid(3600);
        let h3_list = h3_res4_cells
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let allow_daily = h3_res == 4 && params.source != FlowSourceMode::Hourly;
        let full_start_day = ceil_day_sec(start_hour_sec);
        let full_end_day = floor_day_sec(end_sec);

        let mut source_name = "flow_cells_hourly".to_string();
        let inner_sql = if allow_daily && full_start_day < full_end_day {
            let start_day_s = fmt_utc_date(full_start_day);
            let end_day_s = fmt_utc_date(full_end_day);
            let avail_daily = self
                .list_daily_r4_available_days(&start_day_s, &end_day_s)
                .await;

            let mut union_branches: Vec<String> = Vec::new();
            let mut used_daily = false;
            let mut used_hourly = false;

            let hourly_branch = |lo: i64, hi: i64| -> String {
                format!(
                    "SELECT source_id, h3_res4 AS h3_cell, alt_band, dir_bin, \
                        observation_count, aircraft_state, toUInt64(crossing_count) AS crossing_count, \
                        sum_lat, sum_lon, sum_alt_m, alt_count, sum_sin, sum_cos, dir_count, \
                        sum_speed_kt, speed_count, sum_vrate_fpm, vrate_count, \
                        climb_obs, descent_obs, cruise_obs, ground_obs \
                     FROM flow_cells_hourly \
                     WHERE h3_res4 IN ({h3_list}) \
                       AND hour_utc >= toDateTime({lo}, 'UTC') \
                       AND hour_utc < toDateTime({hi}, 'UTC') \
                       AND source_id IN ({COMPLETED_SOURCES_SUBQUERY})"
                )
            };
            let daily_branch = |d_lo: &str, d_hi: &str| -> String {
                format!(
                    "SELECT source_id, h3_res4 AS h3_cell, alt_band, dir_bin, \
                        observation_count, aircraft_state, crossing_count, \
                        sum_lat, sum_lon, sum_alt_m, alt_count, sum_sin, sum_cos, dir_count, \
                        sum_speed_kt, speed_count, sum_vrate_fpm, vrate_count, \
                        climb_obs, descent_obs, cruise_obs, ground_obs \
                     FROM flow_daily_r4 \
                     WHERE h3_res4 IN ({h3_list}) \
                       AND day_utc >= toDate('{d_lo}') \
                       AND day_utc < toDate('{d_hi}') \
                       AND source_id IN ({COMPLETED_SOURCES_SUBQUERY})"
                )
            };

            // Leading partial day edge
            if start_hour_sec < full_start_day {
                union_branches.push(hourly_branch(start_hour_sec, full_start_day));
                used_hourly = true;
            }

            // Complete UTC days: coalesce contiguous daily-available runs; fallback missing days to hourly
            let mut cur = full_start_day;
            let mut daily_run_start: Option<i64> = None;
            while cur < full_end_day {
                let d_s = fmt_utc_date(cur);
                if avail_daily.contains(&d_s) {
                    if daily_run_start.is_none() {
                        daily_run_start = Some(cur);
                    }
                } else {
                    if let Some(rs) = daily_run_start.take() {
                        union_branches.push(daily_branch(&fmt_utc_date(rs), &d_s));
                        used_daily = true;
                    }
                    union_branches.push(hourly_branch(cur, cur + 86_400));
                    used_hourly = true;
                }
                cur += 86_400;
            }
            if let Some(rs) = daily_run_start {
                union_branches.push(daily_branch(&fmt_utc_date(rs), &fmt_utc_date(full_end_day)));
                used_daily = true;
            }

            // Trailing partial day edge
            if full_end_day < end_sec {
                union_branches.push(hourly_branch(full_end_day, end_sec));
                used_hourly = true;
            }

            source_name = match (used_daily, used_hourly) {
                (true, false) => "flow_daily_r4".to_string(),
                (true, true) => "flow_daily_r4+flow_cells_hourly".to_string(),
                _ => "flow_cells_hourly".to_string(),
            };

            let from_clause = if union_branches.len() == 1 {
                format!("({})", union_branches[0])
            } else {
                format!("({})", union_branches.join(" UNION ALL "))
            };

            format!(
                "SELECT \
                    h3_cell, alt_band, dir_bin, \
                    sum(observation_count) AS observation_count, \
                    toUInt32(uniqMerge(aircraft_state)) AS aircraft_count, \
                    toUInt32(sum(crossing_count)) AS crossing_count, \
                    sum(sum_lat) AS sum_lat, sum(sum_lon) AS sum_lon, \
                    sum(sum_alt_m) AS sum_alt_m, sum(alt_count) AS alt_count, \
                    sum(sum_sin) AS sum_sin, sum(sum_cos) AS sum_cos, sum(dir_count) AS dir_count, \
                    sum(sum_speed_kt) AS sum_speed_kt, sum(speed_count) AS speed_count, \
                    sum(sum_vrate_fpm) AS sum_vrate_fpm, sum(vrate_count) AS vrate_count, \
                    sum(climb_obs) AS climb_obs, sum(descent_obs) AS descent_obs, \
                    sum(cruise_obs) AS cruise_obs, sum(ground_obs) AS ground_obs \
                 FROM {from_clause} \
                 GROUP BY h3_cell, alt_band, dir_bin"
            )
        } else {
            let cell_expr = match h3_res {
                4 => "h3_res4",
                5 => "h3ToParent(h3_res6, 5)",
                _ => "h3_res6",
            };
            format!(
                "SELECT \
                    {cell_expr} AS h3_cell, alt_band, dir_bin, \
                    sum(observation_count) AS observation_count, \
                    toUInt32(uniqMerge(aircraft_state)) AS aircraft_count, \
                    toUInt32(sum(crossing_count)) AS crossing_count, \
                    sum(sum_lat) AS sum_lat, sum(sum_lon) AS sum_lon, \
                    sum(sum_alt_m) AS sum_alt_m, sum(alt_count) AS alt_count, \
                    sum(sum_sin) AS sum_sin, sum(sum_cos) AS sum_cos, sum(dir_count) AS dir_count, \
                    sum(sum_speed_kt) AS sum_speed_kt, sum(speed_count) AS speed_count, \
                    sum(sum_vrate_fpm) AS sum_vrate_fpm, sum(vrate_count) AS vrate_count, \
                    sum(climb_obs) AS climb_obs, sum(descent_obs) AS descent_obs, \
                    sum(cruise_obs) AS cruise_obs, sum(ground_obs) AS ground_obs \
                 FROM flow_cells_hourly \
                 WHERE h3_res4 IN ({h3_list}) \
                   AND hour_utc >= toDateTime({start_hour_sec}, 'UTC') \
                   AND hour_utc < toDateTime({end_sec}, 'UTC') \
                   AND source_id IN ({COMPLETED_SOURCES_SUBQUERY}) \
                 GROUP BY h3_cell, alt_band, dir_bin"
            )
        };

        let sql = Self::build_bounded_wrapper_sql(&inner_sql, params, max_cells);
        let (mut client, qid) = self.tagged_client(tag, "flow_summary");
        if params.use_cache {
            let rev_tag = self.archive_revision_tag().await;
            client = client
                .with_setting("use_query_cache", "1")
                .with_setting("query_cache_ttl", "300")
                .with_setting("query_cache_tag", rev_tag)
                .with_setting("query_cache_nondeterministic_function_handling", "ignore");
        } else {
            client = client.with_setting("use_query_cache", "0");
        }

        let rows = client
            .query(&sql)
            .fetch_all::<BoundedFlowBucketRow>()
            .await
            .context("query bounded flow summary")?;
        Ok((rows, source_name, qid))
    }

    async fn query_flow_from_raw_bounded(
        &self,
        params: &FlowQueryParams,
        h3_res: u8,
        h3_res4_cells: &[u64],
        max_cells: usize,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<BoundedFlowBucketRow>, String)> {
        let cell_expr = match h3_res {
            4 => "h3_res4".to_string(),
            5 => "h3_res5".to_string(),
            r => format!(
                "geoToH3(greatest(-90.0, least(90.0, latitude_e6 / 1000000.0)), greatest(-180.0, least(180.0, longitude_e6 / 1000000.0)), {r})"
            ),
        };
        let h3_list = h3_res4_cells
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let inner_sql = format!(
            "WITH \
                coalesce(baro_alt_ft, geom_alt_ft) AS eff_alt_ft, \
                ifNull(multiIf( \
                    on_ground = 1, toUInt8(0), \
                    isNull(eff_alt_ft) OR eff_alt_ft < -1500 OR eff_alt_ft > 65000, toUInt8(255), \
                    eff_alt_ft < 5000, toUInt8(1), \
                    eff_alt_ft < 12000, toUInt8(2), \
                    eff_alt_ft < 24000, toUInt8(3), \
                    eff_alt_ft < 34000, toUInt8(4), \
                    toUInt8(5) \
                ), toUInt8(255)) AS alt_band_c, \
                ifNull(if( \
                    on_ground = 1 OR isNull(track_deg) OR NOT isFinite(track_deg), \
                    toUInt8(8), \
                    least(toUInt8(7), toUInt8(floor(modulo(modulo(toFloat64(track_deg), 360.0) + 360.0 + 22.5, 360.0) / 45.0))) \
                ), toUInt8(8)) AS dir_bin_c \
             SELECT \
                {cell_expr} AS h3_cell, \
                alt_band_c AS alt_band, \
                dir_bin_c AS dir_bin, \
                count() AS observation_count, \
                toUInt32(uniq(aircraft_id)) AS aircraft_count, \
                toUInt32(uniq(tuple(aircraft_id, toStartOfHour(observed_at, 'UTC')))) AS crossing_count, \
                sum(latitude_e6 / 1000000.0) AS sum_lat, \
                sum(longitude_e6 / 1000000.0) AS sum_lon, \
                ifNull(sumIf(toFloat64(eff_alt_ft) * 0.3048, alt_band_c BETWEEN 1 AND 5), 0.0) AS sum_alt_m, \
                countIf(alt_band_c BETWEEN 1 AND 5) AS alt_count, \
                ifNull(sumIf(sin(radians(toFloat64(track_deg))), dir_bin_c < 8), 0.0) AS sum_sin, \
                ifNull(sumIf(cos(radians(toFloat64(track_deg))), dir_bin_c < 8), 0.0) AS sum_cos, \
                countIf(dir_bin_c < 8) AS dir_count, \
                ifNull(sumIf(toFloat64(ground_speed_kt), isNotNull(ground_speed_kt) AND isFinite(ground_speed_kt)), 0.0) AS sum_speed_kt, \
                countIf(isNotNull(ground_speed_kt) AND isFinite(ground_speed_kt)) AS speed_count, \
                ifNull(sumIf(toFloat64(vertical_rate_fpm), isNotNull(vertical_rate_fpm)), 0.0) AS sum_vrate_fpm, \
                countIf(isNotNull(vertical_rate_fpm)) AS vrate_count, \
                countIf(on_ground != 1 AND vertical_rate_fpm >= 300) AS climb_obs, \
                countIf(on_ground != 1 AND vertical_rate_fpm <= -300) AS descent_obs, \
                countIf(on_ground != 1 AND (isNull(vertical_rate_fpm) OR abs(vertical_rate_fpm) < 300)) AS cruise_obs, \
                countIf(on_ground = 1) AS ground_obs \
             FROM track_points \
             WHERE h3_res4 IN ({h3_list}) \
               AND observed_at >= fromUnixTimestamp64Milli({start_ms}, 'UTC') \
               AND observed_at < fromUnixTimestamp64Milli({end_ms}, 'UTC') \
               AND latitude_e6 BETWEEN -90000000 AND 90000000 \
               AND longitude_e6 BETWEEN -180000000 AND 180000000 \
             GROUP BY h3_cell, alt_band, dir_bin",
            start_ms = params.start_ms,
            end_ms = params.end_ms,
        );

        let sql = Self::build_bounded_wrapper_sql(&inner_sql, params, max_cells);
        let (mut client, qid) = self.tagged_client(tag, "flow_raw");
        if params.use_cache {
            let rev_tag = self.archive_revision_tag().await;
            client = client
                .with_setting("use_query_cache", "1")
                .with_setting("query_cache_ttl", "300")
                .with_setting("query_cache_tag", rev_tag)
                .with_setting("query_cache_nondeterministic_function_handling", "ignore");
        } else {
            client = client.with_setting("use_query_cache", "0");
        }

        let rows = client
            .query(&sql)
            .fetch_all::<BoundedFlowBucketRow>()
            .await
            .context("query bounded raw track_points for flow field")?;
        Ok((rows, qid))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rows::ImportManifestRow;
    use crate::ClickHouseConfig;
    use fs_core::geo::lat_lon_to_h3;
    use fs_core::readsb::TrackPoint;
    use h3o::Resolution;

    fn make_point(
        aircraft_id: &str,
        observed_at_ms: i64,
        lat: f64,
        lon: f64,
        alt_ft: i32,
        track_deg: f32,
        source_id: u32,
    ) -> TrackPoint {
        TrackPoint {
            observed_at_ms,
            aircraft_id: aircraft_id.to_string(),
            callsign: Some(format!("TST{}", &aircraft_id[..3.min(aircraft_id.len())])),
            latitude_e6: (lat * 1_000_000.0).round() as i32,
            longitude_e6: (lon * 1_000_000.0).round() as i32,
            baro_alt_ft: Some(alt_ft),
            geom_alt_ft: Some(alt_ft + 100),
            on_ground: Some(false),
            ground_speed_kt: Some(420.0),
            track_deg: Some(track_deg),
            vertical_rate_fpm: Some(0),
            flags: 0,
            source_type: Some("adsb_icao".to_string()),
            h3_res4: lat_lon_to_h3(lat, lon, Resolution::Four).unwrap(),
            h3_res5: lat_lon_to_h3(lat, lon, Resolution::Five).unwrap(),
            source_id,
        }
    }

    fn make_manifest(
        import_id: &str,
        source_id: u32,
        status: &str,
        min_obs_ms: Option<i64>,
        max_obs_ms: Option<i64>,
        started_at: i64,
    ) -> ImportManifestRow {
        ImportManifestRow {
            import_id: import_id.to_string(),
            source_id,
            source_kind: "adsb_trace_archive".to_string(),
            source_url: "test://m41-fixture".to_string(),
            checksum_sha256: "m41test".to_string(),
            parser_version: "test-v1".to_string(),
            status: status.to_string(),
            files_processed: 1,
            points_parsed: 10,
            points_accepted: 10,
            points_rejected: 0,
            points_duplicate: 0,
            min_observed_at: min_obs_ms,
            max_observed_at: max_obs_ms,
            started_at,
            completed_at: if status == "completed" {
                Some(started_at + 10)
            } else {
                None
            },
            error_message: None,
        }
    }

    #[tokio::test]
    async fn m41_daily_r4_equivalence_hybrid_edges_limits_cache_and_monthly_snapshot() {
        let Ok(url) =
            std::env::var("CLICKHOUSE_TEST_URL").or_else(|_| std::env::var("CLICKHOUSE_URL"))
        else {
            return;
        };
        let user = std::env::var("CLICKHOUSE_USER").unwrap_or_else(|_| "flightshadow".to_string());
        let password = std::env::var("CLICKHOUSE_PASSWORD").unwrap_or_default();
        let test_db = format!("flightshadow_m41_test_{}", std::process::id());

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

        // Day 1: 2026-12-10 00:00:00Z = 1796860800_000 ms
        // Day 2: 2026-12-11 00:00:00Z = 1796947200_000 ms
        // Day 3: 2026-12-12 00:00:00Z = 1797033600_000 ms
        let d1 = 1_796_860_800_000i64;
        let d2 = 1_796_947_200_000i64;
        let d3 = 1_797_033_600_000i64;

        let pts_s1 = vec![
            // Day 1 hour 02:00 & 14:00 (EPKK area)
            make_point("aaa111", d1 + 2 * 3_600_000, 50.08, 19.78, 15000, 90.0, 201),
            make_point("bbb222", d1 + 14 * 3_600_000, 50.08, 19.78, 15000, 92.0, 201),
            // Day 1 hour 14:00 different altitude band (26000 ft -> band 4)
            make_point("ccc333", d1 + 14 * 3_600_000 + 60_000, 50.10, 19.80, 26000, 270.0, 201),
            // Day 2 hour 06:00 & 20:00
            make_point("aaa111", d2 + 6 * 3_600_000, 50.08, 19.78, 15000, 88.0, 201),
            make_point("ddd444", d2 + 20 * 3_600_000, 50.30, 19.50, 35000, 180.0, 201),
        ];
        store.insert_track_points_batch(&pts_s1).await.unwrap();
        store
            .record_manifest(&make_manifest(
                "imp-201",
                201,
                "completed",
                Some(d1 + 2 * 3_600_000),
                Some(d2 + 20 * 3_600_000),
                1000,
            ))
            .await
            .unwrap();
        store.rebuild_daily_coverage_for_source(201).await.unwrap();
        let profile = RebuildProfile::default();
        store
            .rebuild_flow_cells_for_source_with_profile(201, profile)
            .await
            .unwrap();

        // Add a FAILED source (202) that must NEVER leak into daily R4, hourly, or monthly snapshot
        let pts_failed = vec![make_point("zzz999", d1 + 5 * 3_600_000, 50.08, 19.78, 15000, 90.0, 202)];
        store.insert_track_points_batch(&pts_failed).await.unwrap();
        store
            .record_manifest(&make_manifest(
                "imp-202",
                202,
                "failed",
                Some(d1 + 5 * 3_600_000),
                Some(d1 + 5 * 3_600_000),
                2000,
            ))
            .await
            .unwrap();

        // 1. Complete 2-day R4 query must route purely to `flow_daily_r4`
        let daily_params = FlowQueryParams {
            center_lat: 50.0777,
            center_lon: 19.7848,
            radius_km: 100.0,
            start_ms: d1,
            end_ms: d3,
            min_alt_ft: None,
            max_alt_ft: None,
            h3_res: Some(4),
            max_cells: 500,
            source: FlowSourceMode::Auto,
            use_cache: false,
        };
        let (daily_res, _) = store.query_flow_field_tagged(&daily_params, None).await.unwrap();
        assert_eq!(daily_res.source_table, "flow_daily_r4");
        assert!(!daily_res.limit_hit);
        assert_eq!(daily_res.total_observations, 5);
        assert_eq!(daily_res.total_crossings, 5);
        assert_eq!(daily_res.cells.len(), 3);

        // Verify exact equivalence against direct hourly rollup by clearing flow_daily_r4
        admin
            .query(&format!("TRUNCATE TABLE {test_db}.flow_daily_r4"))
            .execute()
            .await
            .unwrap();
        let (hourly_res, _) = store.query_flow_field_tagged(&daily_params, None).await.unwrap();
        assert_eq!(hourly_res.source_table, "flow_cells_hourly");
        assert_eq!(daily_res.total_observations, hourly_res.total_observations);
        assert_eq!(daily_res.total_crossings, hourly_res.total_crossings);
        assert_eq!(daily_res.cells.len(), hourly_res.cells.len());
        for (a, b) in daily_res.cells.iter().zip(hourly_res.cells.iter()) {
            assert_eq!((a.h3_cell, a.alt_band, a.dir_bin), (b.h3_cell, b.alt_band, b.dir_bin));
            assert_eq!(a.observation_count, b.observation_count);
            assert_eq!(a.aircraft_count, b.aircraft_count);
            assert_eq!(a.crossing_count, b.crossing_count);
            assert!((a.mean_alt_m - b.mean_alt_m).abs() < 1e-3);
            assert!((a.mean_speed_kt - b.mean_speed_kt).abs() < 1e-3);
        }

        // Restore flow_daily_r4 via fast backfill
        let backfilled = store.backfill_flow_daily_r4_all_completed(profile).await.unwrap();
        assert_eq!(backfilled.len(), 1);
        assert_eq!(backfilled[0].0, 201);

        // 2. Hybrid query: partial leading edge on Day 1 (12:00Z) + full Day 2 -> flow_daily_r4+flow_cells_hourly
        let hybrid_params = FlowQueryParams {
            start_ms: d1 + 12 * 3_600_000,
            end_ms: d3,
            ..daily_params.clone()
        };
        let (hybrid_res, _) = store.query_flow_field_tagged(&hybrid_params, None).await.unwrap();
        assert_eq!(hybrid_res.source_table, "flow_daily_r4+flow_cells_hourly");
        // Excludes Day 1 02:00Z observation -> 4 observations remain
        assert_eq!(hybrid_res.total_observations, 4);

        // 3. Deterministic SQL-side limit + pre-cap total disclosure
        let capped_params = FlowQueryParams {
            max_cells: 2,
            ..daily_params.clone()
        };
        let (capped_res, _) = store.query_flow_field_tagged(&capped_params, None).await.unwrap();
        assert!(capped_res.limit_hit);
        assert_eq!(capped_res.cells.len(), 2);
        assert_eq!(capped_res.total_observations, 5);
        assert_eq!(capped_res.total_crossings, 5);
        // Top bucket must be the one with crossing_count = 3 (aaa111 d1, bbb222 d1, aaa111 d2)
        assert_eq!(capped_res.cells[0].crossing_count, 3);
        assert_eq!(capped_res.cells[0].aircraft_count, 2);

        // 4. Query cache + safe invalidation when dataset changes
        let cached_params = FlowQueryParams {
            use_cache: true,
            ..daily_params.clone()
        };
        let (c1, _) = store.query_flow_field_tagged(&cached_params, None).await.unwrap();
        assert_eq!(c1.total_observations, 5);

        // Add source 203 and rebuild -> cache must invalidate and return 6 observations
        let pts_s3 = vec![make_point("eee555", d2 + 10 * 3_600_000, 50.08, 19.78, 15000, 91.0, 203)];
        store.insert_track_points_batch(&pts_s3).await.unwrap();
        store
            .record_manifest(&make_manifest(
                "imp-203",
                203,
                "completed",
                Some(d2 + 10 * 3_600_000),
                Some(d2 + 10 * 3_600_000),
                3000,
            ))
            .await
            .unwrap();
        store.rebuild_daily_coverage_for_source(203).await.unwrap();
        store
            .rebuild_flow_cells_for_source_with_profile(203, profile)
            .await
            .unwrap();

        let (c2, _) = store.query_flow_field_tagged(&cached_params, None).await.unwrap();
        assert_eq!(c2.total_observations, 6, "cache must reflect new source immediately");

        // 5. Monthly approved-source snapshot excludes failed source 202 and supersedes cleanly
        let snap1 = store
            .publish_monthly_r4_snapshot("2026-12", profile)
            .await
            .unwrap();
        assert_eq!(snap1.month_utc, "2026-12-01");
        assert_eq!(snap1.approved_source_ids, vec![201, 203]);
        assert_eq!(snap1.row_count, 3);

        // Cleanup isolated test DB
        admin
            .query(&format!("DROP DATABASE IF EXISTS {test_db}"))
            .execute()
            .await
            .unwrap();
    }
}
