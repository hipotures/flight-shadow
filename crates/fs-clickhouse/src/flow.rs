//! ClickHouse multiresolution H3 flow aggregation queries and maintenance (M4).

use crate::schema::DDL_FLOW_CELLS_HOURLY;
use crate::{ClickHouseStore, QueryTag};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use clickhouse::Row;
use fs_core::flow::{
    ALT_BAND_UNKNOWN, FlowCell, FlowFieldResponse, RawFlowBucket, build_streams_and_corridors,
    h3_avg_cell_area_km2, h3_avg_edge_km, recommended_h3_res,
};
use fs_core::geo::{h3_cells_covering_radius, haversine_distance_m};
use h3o::Resolution;
use serde::Deserialize;

/// Source selection for flow aggregation queries (also used to benchmark raw vs precomputed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FlowSourceMode {
    #[default]
    Auto,
    Precomputed,
    Raw,
}

impl FlowSourceMode {
    pub fn from_str_opt(s: Option<&str>) -> Self {
        match s.map(|v| v.to_ascii_lowercase()).as_deref() {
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
    /// Safety cap on returned flow cells.
    pub max_cells: u64,
}

#[derive(Debug, Clone, Row, Deserialize)]
struct FlowBucketRow {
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
}

impl From<FlowBucketRow> for RawFlowBucket {
    fn from(r: FlowBucketRow) -> Self {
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

fn fmt_iso_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_else(|| ms.to_string())
}

impl ClickHouseStore {
    /// Ensure `flow_cells_hourly` exists (safe on already-initialized databases).
    pub async fn ensure_flow_table(&self) -> Result<()> {
        self.client
            .query(DDL_FLOW_CELLS_HOURLY)
            .execute()
            .await
            .context("ensure flow_cells_hourly table")?;
        Ok(())
    }

    /// Rebuild `flow_cells_hourly` rows for one `source_id` directly from `track_points`.
    pub async fn rebuild_flow_cells_for_source(&self, source_id: u32) -> Result<()> {
        self.ensure_flow_table().await?;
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
        client_ins
            .query(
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
                 WHERE source_id = ? \
                   AND latitude_e6 BETWEEN -90000000 AND 90000000 \
                   AND longitude_e6 BETWEEN -180000000 AND 180000000 \
                 GROUP BY hour_utc, source_id, h3_res4, h3_res6, alt_band, dir_bin",
            )
            .bind(source_id)
            .execute()
            .await
            .context("insert flow_cells_hourly for source_id")?;
        Ok(())
    }

    /// Backfill `flow_cells_hourly` for all completed ADS-B archives, one `source_id` at a time.
    pub async fn backfill_flow_cells_all_completed(&self) -> Result<Vec<(u32, f64)>> {
        self.ensure_flow_table().await?;
        let (client, _) = self.tagged_client(None, "flow_backfill_list");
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
            .context("list completed ADS-B source_ids for flow backfill")?;

        self.client
            .query("TRUNCATE TABLE IF EXISTS flow_cells_hourly")
            .execute()
            .await
            .context("truncate flow_cells_hourly before backfill")?;

        let mut results = Vec::with_capacity(source_ids.len());
        for &sid in &source_ids {
            let t0 = std::time::Instant::now();
            self.rebuild_flow_cells_for_source(sid).await?;
            results.push((sid, t0.elapsed().as_secs_f64()));
        }
        Ok(results)
    }

    /// Execute a multiresolution flow query using either `flow_cells_hourly` (res 4/5/6)
    /// or on-the-fly SQL H3 aggregation over `track_points` (res 7 or explicit raw mode).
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

        let use_precomputed = match params.source {
            FlowSourceMode::Raw => false,
            FlowSourceMode::Precomputed => h3_res <= 6,
            FlowSourceMode::Auto => h3_res <= 6,
        };

        let mut query_ids = Vec::new();
        let (rows, source_table) = if use_precomputed {
            let (r, qid) = self
                .query_flow_from_summary(params, h3_res, &h3_cells, tag)
                .await?;
            query_ids.push(qid);
            if r.is_empty() && params.source == FlowSourceMode::Auto {
                // Fallback to raw if summary table has not been populated yet.
                let (r_raw, qid_raw) = self
                    .query_flow_from_raw(params, h3_res, &h3_cells, tag)
                    .await?;
                query_ids.push(qid_raw);
                (r_raw, "track_points".to_string())
            } else {
                (r, "flow_cells_hourly".to_string())
            }
        } else {
            let (r, qid) = self
                .query_flow_from_raw(params, h3_res, &h3_cells, tag)
                .await?;
            query_ids.push(qid);
            (r, "track_points".to_string())
        };

        let radius_m = params.radius_km * 1000.0;
        let max_cells = params.max_cells.max(100) as usize;
        let mut total_observations = 0u64;
        let mut total_crossings = 0u64;
        let mut invalid_alt_excluded = 0u64;
        let mut cells: Vec<FlowCell> = Vec::with_capacity(rows.len().min(max_cells));

        for row in rows {
            let raw = RawFlowBucket::from(row);
            if raw.observation_count == 0 {
                continue;
            }
            let mean_lat = raw.sum_lat / raw.observation_count as f64;
            let mean_lon = raw.sum_lon / raw.observation_count as f64;
            if haversine_distance_m(params.center_lat, params.center_lon, mean_lat, mean_lon)
                > radius_m
            {
                continue;
            }
            if raw.alt_band == ALT_BAND_UNKNOWN {
                invalid_alt_excluded += raw.observation_count;
                continue;
            }
            // Optional altitude range filter in feet
            if let Some(cell) = FlowCell::from_raw(&raw, h3_res, window_hours) {
                let alt_ft = (cell.mean_alt_m as f64 / 0.3048).round() as i32;
                if let Some(min_ft) = params.min_alt_ft
                    && alt_ft < min_ft
                {
                    continue;
                }
                if let Some(max_ft) = params.max_alt_ft
                    && alt_ft > max_ft
                {
                    continue;
                }
                total_observations += cell.observation_count;
                total_crossings += cell.crossing_count as u64;
                cells.push(cell);
            }
        }

        // Keep highest-traffic cells if over safety cap.
        let limit_hit = cells.len() > max_cells;
        if limit_hit {
            cells.sort_by(|a, b| b.crossing_count.cmp(&a.crossing_count));
            cells.truncate(max_cells);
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

    async fn query_flow_from_summary(
        &self,
        params: &FlowQueryParams,
        h3_res: u8,
        h3_res4_cells: &[u64],
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<FlowBucketRow>, String)> {
        let cell_expr = match h3_res {
            4 => "h3_res4",
            5 => "h3ToParent(h3_res6, 5)",
            _ => "h3_res6",
        };
        let start_sec = params.start_ms.div_euclid(1000);
        let end_sec = params.end_ms.div_euclid(1000);
        // Round start down to hour boundary for half-open overlap with hourly buckets
        let start_hour_sec = start_sec - start_sec.rem_euclid(3600);
        let h3_list = h3_res4_cells
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let sql = format!(
            "SELECT \
                {cell_expr} AS h3_cell, \
                alt_band, \
                dir_bin, \
                sum(observation_count) AS observation_count, \
                toUInt32(uniqMerge(aircraft_state)) AS aircraft_count, \
                toUInt32(sum(crossing_count)) AS crossing_count, \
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
             WHERE h3_res4 IN ({h3_list}) \
               AND hour_utc >= toDateTime({start_hour_sec}, 'UTC') \
               AND hour_utc < toDateTime({end_sec}, 'UTC') \
               AND source_id IN ( \
                   SELECT source_id FROM import_manifests \
                   WHERE source_kind = 'adsb_trace_archive' \
                   GROUP BY source_id \
                   HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed' \
               ) \
             GROUP BY h3_cell, alt_band, dir_bin \
             ORDER BY crossing_count DESC"
        );

        let (client, qid) = self.tagged_client(tag, "flow_summary");
        let rows = client
            .query(&sql)
            .fetch_all::<FlowBucketRow>()
            .await
            .context("query flow_cells_hourly")?;
        Ok((rows, qid))
    }

    async fn query_flow_from_raw(
        &self,
        params: &FlowQueryParams,
        h3_res: u8,
        h3_res4_cells: &[u64],
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<FlowBucketRow>, String)> {
        let cell_expr = match h3_res {
            4 => "h3_res4".to_string(),
            5 => "h3_res5".to_string(),
            r => format!("geoToH3(greatest(-90.0, least(90.0, latitude_e6 / 1000000.0)), greatest(-180.0, least(180.0, longitude_e6 / 1000000.0)), {r})"),
        };
        let h3_list = h3_res4_cells
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let sql = format!(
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
             GROUP BY h3_cell, alt_band, dir_bin \
             ORDER BY crossing_count DESC",
            start_ms = params.start_ms,
            end_ms = params.end_ms,
        );

        let (client, qid) = self.tagged_client(tag, "flow_raw");
        let rows = client
            .query(&sql)
            .fetch_all::<FlowBucketRow>()
            .await
            .context("query raw track_points for flow field")?;
        Ok((rows, qid))
    }
}
