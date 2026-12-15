//! Axum HTTP routes wrapped in Laravel Rust application bootstrap.

use crate::AppState;
use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use fs_clickhouse::flow::{FlowQueryParams, FlowSourceMode};
use fs_clickhouse::investigations::{CreateInvestigationInput, UpdateInvestigationInput};
use fs_clickhouse::queries::{NearbyAirportMode, RegionalQueryParams};
use fs_clickhouse::{BenchmarkContext, QueryTag, next_id, scope_benchmark_context};
use fs_core::flow::encode_fsf1;
use fs_core::geo_layers::GeoLod;
use fs_core::live::{LandmarkRef, ObserverProfile, compute_landmark_calibration};
use fs_core::segmentation::{
    SegmentationConfig, TrajectorySegment, parse_segment_id, segment_observations,
};
use futures_core::Stream;
use laravel::http::middleware::TrustHosts;
use laravel::prelude::{Application, Router as LaravelRouter};
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::sync::{RwLock, mpsc};
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

const HEADER_REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const HEADER_CH_QUERY_ID: HeaderName = HeaderName::from_static("x-clickhouse-query-id");
const HEADER_SERVER_TIMING: HeaderName = HeaderName::from_static("server-timing");
const HEADER_BENCHMARK_RUN: HeaderName = HeaderName::from_static("x-benchmark-run");
const HEADER_BENCHMARK_SCENARIO: HeaderName = HeaderName::from_static("x-benchmark-scenario");
const HEADER_BENCHMARK_COMMIT: HeaderName = HeaderName::from_static("x-benchmark-commit");
const HEADER_FLOW_AGG_LEVEL: HeaderName = HeaderName::from_static("x-flow-aggregation-level");
const HEADER_CACHE_STATUS: HeaderName = HeaderName::from_static("x-cache");

struct CachedAvailability {
    revision: String,
    body: Bytes,
}

/// Revision-validated in-memory cache for `/api/v1/availability`.
/// Avoids repeating the heavy `uniqExactMerge` scan over `daily_coverage_by_source`
/// while guaranteeing immediate invalidation on any import, reimport, deletion, or backfill.
pub struct AvailabilityCache {
    entry: RwLock<Option<CachedAvailability>>,
}

impl AvailabilityCache {
    pub fn new() -> Self {
        Self {
            entry: RwLock::new(None),
        }
    }

    pub async fn get_if_matching(&self, revision: &str) -> Option<Bytes> {
        let guard = self.entry.read().await;
        guard
            .as_ref()
            .filter(|c| c.revision == revision)
            .map(|c| c.body.clone())
    }

    pub async fn store(&self, revision: String, body: Bytes) {
        let mut guard = self.entry.write().await;
        *guard = Some(CachedAvailability { revision, body });
    }
}

fn sanitize_benchmark_tag(raw: Option<&HeaderValue>) -> String {
    let Some(val) = raw.and_then(|v| v.to_str().ok()) else {
        return String::new();
    };
    let s = val.trim();
    if s.is_empty() || s.len() > 64 {
        return String::new();
    }
    if s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        s.to_string()
    } else {
        String::new()
    }
}

async fn propagate_benchmark_headers(req: Request, next: Next) -> Response {
    let run_id = sanitize_benchmark_tag(req.headers().get(&HEADER_BENCHMARK_RUN));
    let scenario = sanitize_benchmark_tag(req.headers().get(&HEADER_BENCHMARK_SCENARIO));
    let commit = sanitize_benchmark_tag(req.headers().get(&HEADER_BENCHMARK_COMMIT));
    if run_id.is_empty() && scenario.is_empty() && commit.is_empty() {
        return next.run(req).await;
    }
    scope_benchmark_context(
        BenchmarkContext {
            run_id,
            scenario,
            commit,
        },
        next.run(req),
    )
    .await
}

pub struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

fn bad_request(msg: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, msg.into())
}

fn not_found(msg: impl Into<String>) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, msg.into())
}

fn internal_error(e: anyhow::Error) -> ApiError {
    tracing::error!("internal API error: {e:#}");
    ApiError(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal query error".to_string(),
    )
}

type ApiResponse = std::result::Result<Response, ApiError>;

struct StageTimings {
    db_ms: f64,
    process_ms: f64,
    serialize_ms: f64,
    total_ms: f64,
}

impl StageTimings {
    fn to_header_value(&self) -> HeaderValue {
        let s = format!(
            "db;dur={:.2}, process;dur={:.2}, serialize;dur={:.2}, total;dur={:.2}",
            self.db_ms, self.process_ms, self.serialize_ms, self.total_ms
        );
        HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static("total;dur=0"))
    }
}

fn json_with_observability(
    payload: Value,
    request_id: &str,
    query_ids: &[String],
    t_start: Instant,
    db_ms: f64,
    process_ms: f64,
) -> ApiResponse {
    let t_ser = Instant::now();
    let body = serde_json::to_vec(&payload).map_err(|e| internal_error(e.into()))?;
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;
    let total_ms = t_start.elapsed().as_secs_f64() * 1000.0;

    let timings = StageTimings {
        db_ms,
        process_ms,
        serialize_ms,
        total_ms,
    };

    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response();
    attach_observability_headers(&mut resp, request_id, query_ids, &timings);
    Ok(resp)
}

fn attach_observability_headers(
    resp: &mut Response,
    request_id: &str,
    query_ids: &[String],
    timings: &StageTimings,
) {
    let headers = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(request_id) {
        headers.insert(HEADER_REQUEST_ID, v);
    }
    let joined_qids = query_ids
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    if !joined_qids.is_empty()
        && let Ok(v) = HeaderValue::from_str(&joined_qids)
    {
        headers.insert(HEADER_CH_QUERY_ID, v);
    }
    headers.insert(HEADER_SERVER_TIMING, timings.to_header_value());
}

/// Parse an RFC3339 UTC timestamp string or integer epoch milliseconds.
fn parse_utc_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if let Ok(ms) = trimmed.parse::<i64>() {
        return Some(ms);
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.with_timezone(&Utc).timestamp_millis())
}

const BUILD_COMMIT: &str = env!("FS_BUILD_COMMIT");
const BUILD_DIRTY_STR: &str = env!("FS_BUILD_DIRTY");

async fn health_live() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "build_commit": BUILD_COMMIT,
        "build_dirty": BUILD_DIRTY_STR == "true",
    }))
}

async fn health_ready(State(app): State<AppState>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("health_ready", &req_id, "/health/ready");
    let t_db = Instant::now();
    let (ver, qid) = app
        .store
        .server_version_tagged(Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    json_with_observability(
        json!({
            "status": "ok",
            "build_commit": BUILD_COMMIT,
            "build_dirty": BUILD_DIRTY_STR == "true",
            "clickhouse_version": ver,
        }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

#[derive(Deserialize)]
struct AirportSearchQuery {
    q: String,
    limit: Option<u32>,
}

async fn search_airports(
    State(app): State<AppState>,
    Query(params): Query<AirportSearchQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let q = params.q.trim();
    if q.is_empty() {
        return Err(bad_request("query parameter 'q' must not be empty"));
    }
    let limit = params.limit.unwrap_or(20).clamp(1, 100);
    let tag = QueryTag::new("airport_search", &req_id, "/api/v1/airports/search")
        .with_detail(format!("limit={limit}"));

    let t_db = Instant::now();
    let (airports, qid) = app
        .store
        .search_airports_tagged(q, limit, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    json_with_observability(
        json!({
            "query": q,
            "count": airports.len(),
            "airports": airports,
        }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

async fn get_airport(State(app): State<AppState>, Path(code): Path<String>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("airport_detail", &req_id, "/api/v1/airports/{code}")
        .with_detail(format!("code={}", code.trim().to_ascii_uppercase()));

    let t_db = Instant::now();
    let (found, qid) = app
        .store
        .get_airport_by_code_tagged(&code, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    let Some((airport, runways)) = found else {
        return Err(not_found(format!("airport '{code}' not found")));
    };
    json_with_observability(
        json!({
            "airport": airport,
            "runways": runways,
        }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

#[derive(Deserialize)]
struct NearbyAirportsQuery {
    lat: f64,
    lon: f64,
    radius_km: f64,
    mode: Option<String>,
    limit: Option<u32>,
}

async fn get_nearby_airports(
    State(app): State<AppState>,
    Query(q): Query<NearbyAirportsQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");

    if !(-90.0..=90.0).contains(&q.lat) || !(-180.0..=180.0).contains(&q.lon) {
        return Err(bad_request("lat must be in [-90, 90] and lon in [-180, 180]"));
    }
    if !(1.0..=500.0).contains(&q.radius_km) {
        return Err(bad_request("radius_km must be in [1.0, 500.0]"));
    }
    let mode_str = q.mode.as_deref().unwrap_or("major").trim().to_ascii_lowercase();
    let mode = match mode_str.as_str() {
        "major" => NearbyAirportMode::Major,
        "all" => NearbyAirportMode::All,
        _ => return Err(bad_request("mode must be 'major' or 'all'")),
    };
    let limit = q.limit.unwrap_or(150).clamp(1, 300);

    let tag = QueryTag::new("airports_nearby", &req_id, "/api/v1/airports/nearby")
        .with_detail(format!("r={:.0}km,mode={mode_str},limit={limit}", q.radius_km));

    let t_db = Instant::now();
    let (airports, qids) = app
        .store
        .query_nearby_airports_tagged(q.lat, q.lon, q.radius_km, mode, limit, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    json_with_observability(
        json!({
            "query": {
                "lat": q.lat,
                "lon": q.lon,
                "radius_km": q.radius_km,
                "mode": mode_str,
                "limit": limit,
            },
            "count": airports.len(),
            "airports": airports,
        }),
        &req_id,
        &qids,
        t0,
        db_ms,
        0.0,
    )
}

#[derive(Deserialize, Default)]
struct AvailabilityQuery {
    cache: Option<u8>,
}

async fn get_availability(
    State(app): State<AppState>,
    Query(q): Query<AvailabilityQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let use_cache = q.cache.map(|v| v != 0).unwrap_or(true);

    let t_db = Instant::now();
    let mut query_ids = Vec::with_capacity(3);
    let mut revision: Option<String> = None;

    if use_cache {
        let tag_rev = QueryTag::new("availability_revision", &req_id, "/api/v1/availability");
        let (rev, qid_rev) = app
            .store
            .get_availability_revision_tagged(Some(&tag_rev))
            .await
            .map_err(internal_error)?;
        query_ids.push(qid_rev);

        if let Some(cached_body) = app.availability_cache.get_if_matching(&rev).await {
            let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;
            let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let timings = StageTimings {
                db_ms,
                process_ms: 0.0,
                serialize_ms: 0.0,
                total_ms,
            };
            let mut resp = (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json")],
                cached_body,
            )
                .into_response();
            attach_observability_headers(&mut resp, &req_id, &query_ids, &timings);
            resp.headers_mut()
                .insert(HEADER_CACHE_STATUS, HeaderValue::from_static("HIT"));
            return Ok(resp);
        }
        revision = Some(rev);
    }

    let tag_days = QueryTag::new("availability_days", &req_id, "/api/v1/availability");
    let tag_man = QueryTag::new("availability_manifests", &req_id, "/api/v1/availability");
    let (days, qid1) = app
        .store
        .get_daily_availability_tagged(Some(&tag_days))
        .await
        .map_err(internal_error)?;
    let (manifests, qid2) = app
        .store
        .list_completed_manifests_tagged(Some(&tag_man))
        .await
        .map_err(internal_error)?;
    query_ids.push(qid1);
    query_ids.push(qid2);
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    let t_ser = Instant::now();
    let payload = json!({
        "days": days,
        "manifests": manifests,
    });
    let body = Bytes::from(serde_json::to_vec(&payload).map_err(|e| internal_error(e.into()))?);
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;

    if let Some(rev) = revision {
        app.availability_cache.store(rev, body.clone()).await;
    }

    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let timings = StageTimings {
        db_ms,
        process_ms: 0.0,
        serialize_ms,
        total_ms,
    };
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response();
    attach_observability_headers(&mut resp, &req_id, &query_ids, &timings);
    resp.headers_mut().insert(
        HEADER_CACHE_STATUS,
        HeaderValue::from_static(if use_cache { "MISS" } else { "BYPASS" }),
    );
    Ok(resp)
}

#[derive(Deserialize)]
struct RegionalTracksQuery {
    lat: f64,
    lon: f64,
    radius_km: f64,
    start: String,
    end: String,
    min_alt_ft: Option<i32>,
    max_alt_ft: Option<i32>,
    max_points: Option<u64>,
    max_gap_sec: Option<i64>,
}

struct ResolvedRegionalQuery {
    start_ms: i64,
    end_ms: i64,
    max_points: u64,
    max_gap_sec: i64,
    point_count: usize,
    limit_hit: bool,
    segments: Vec<TrajectorySegment>,
    query_id: String,
    db_ms: f64,
    process_ms: f64,
}

async fn fetch_regional_segments(
    app: &AppState,
    q: &RegionalTracksQuery,
    req_id: &str,
    category: &str,
    endpoint: &str,
) -> std::result::Result<ResolvedRegionalQuery, ApiError> {
    if !(-90.0..=90.0).contains(&q.lat) || !(-180.0..=180.0).contains(&q.lon) {
        return Err(bad_request("lat must be in [-90, 90] and lon in [-180, 180]"));
    }
    if !(0.1..=500.0).contains(&q.radius_km) {
        return Err(bad_request("radius_km must be in [0.1, 500.0]"));
    }
    let start_ms = parse_utc_ms(&q.start)
        .ok_or_else(|| bad_request("invalid 'start' timestamp (use RFC3339 UTC or epoch ms)"))?;
    let end_ms = parse_utc_ms(&q.end)
        .ok_or_else(|| bad_request("invalid 'end' timestamp (use RFC3339 UTC or epoch ms)"))?;
    if end_ms <= start_ms {
        return Err(bad_request("half-open interval requires end > start"));
    }
    if end_ms - start_ms > 86_400_000 {
        return Err(bad_request(
            "raw regional track queries are bounded to at most 24 hours",
        ));
    }
    if let (Some(lo), Some(hi)) = (q.min_alt_ft, q.max_alt_ft)
        && lo > hi
    {
        return Err(bad_request("min_alt_ft must be <= max_alt_ft"));
    }

    let max_points = q.max_points.unwrap_or(250_000).clamp(1, 1_000_000);
    let max_gap_sec = q.max_gap_sec.unwrap_or(900).clamp(30, 7200);
    let window_sec = (end_ms - start_ms) / 1000;

    let params = RegionalQueryParams {
        center_lat: q.lat,
        center_lon: q.lon,
        radius_km: q.radius_km,
        start_ms,
        end_ms,
        min_alt_ft: q.min_alt_ft,
        max_alt_ft: q.max_alt_ft,
        max_points,
    };

    let tag = QueryTag::new(category, req_id, endpoint)
        .with_detail(format!("r={:.0}km,w={}s,max={max_points}", q.radius_km, window_sec));

    let t_db = Instant::now();
    let (points, limit_hit, query_id) = app
        .store
        .query_regional_points_tagged(&params, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;
    let point_count = points.len();

    let t_proc = Instant::now();
    let seg_cfg = SegmentationConfig {
        max_gap_seconds: max_gap_sec,
        ..SegmentationConfig::default()
    };
    let segments = segment_observations(points, seg_cfg, Some(start_ms), Some(end_ms));
    let process_ms = t_proc.elapsed().as_secs_f64() * 1000.0;

    Ok(ResolvedRegionalQuery {
        start_ms,
        end_ms,
        max_points,
        max_gap_sec,
        point_count,
        limit_hit,
        segments,
        query_id,
        db_ms,
        process_ms,
    })
}

async fn query_regional_tracks(
    State(app): State<AppState>,
    Query(q): Query<RegionalTracksQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let resolved = fetch_regional_segments(
        &app,
        &q,
        &req_id,
        "tracks_regional_json",
        "/api/v1/tracks/regional",
    )
    .await?;

    json_with_observability(
        json!({
            "query": {
                "lat": q.lat,
                "lon": q.lon,
                "radius_km": q.radius_km,
                "start_ms": resolved.start_ms,
                "end_ms": resolved.end_ms,
                "min_alt_ft": q.min_alt_ft,
                "max_alt_ft": q.max_alt_ft,
                "max_points": resolved.max_points,
                "max_gap_sec": resolved.max_gap_sec,
            },
            "point_count": resolved.point_count,
            "segment_count": resolved.segments.len(),
            "limit_hit": resolved.limit_hit,
            "segments": resolved.segments,
        }),
        &req_id,
        &[resolved.query_id],
        t0,
        resolved.db_ms,
        resolved.process_ms,
    )
}

/// Compact binary regional tracks endpoint (`FSB1` little-endian format, 24 bytes/point)
/// designed for fast GPU buffer ingestion on dense hubs and 24-hour windows.
async fn query_regional_tracks_bin(
    State(app): State<AppState>,
    Query(q): Query<RegionalTracksQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let resolved = fetch_regional_segments(
        &app,
        &q,
        &req_id,
        "tracks_regional_bin",
        "/api/v1/tracks/regional.bin",
    )
    .await?;

    let t_ser = Instant::now();
    let mut seg_meta = Vec::with_capacity(resolved.segments.len());
    let mut offset: u32 = 0;
    for seg in &resolved.segments {
        let count = seg.points.len() as u32;
        seg_meta.push(json!({
            "id": seg.segment_id,
            "icao": seg.aircraft_id,
            "callsign": seg.callsigns.first(),
            "start_ms": seg.start_ms,
            "end_ms": seg.end_ms,
            "offset": offset,
            "count": count,
        }));
        offset = offset.saturating_add(count);
    }

    let header_json = serde_json::to_vec(&json!({
        "start_ms": resolved.start_ms,
        "end_ms": resolved.end_ms,
        "point_count": offset,
        "segment_count": resolved.segments.len(),
        "limit_hit": resolved.limit_hit,
        "segments": seg_meta,
    }))
    .map_err(|e| internal_error(e.into()))?;

    let meta_len = header_json.len() as u32;
    let pad = (8 - ((8 + header_json.len()) % 8)) % 8;
    let point_bytes = (offset as usize) * 24;
    let mut buf = Vec::with_capacity(8 + header_json.len() + pad + point_bytes);

    buf.extend_from_slice(b"FSB1");
    buf.extend_from_slice(&meta_len.to_le_bytes());
    buf.extend_from_slice(&header_json);
    buf.resize(buf.len() + pad, 0);

    for seg in &resolved.segments {
        for p in &seg.points {
            let alt_ft = p.baro_alt_ft.or(p.geom_alt_ft).unwrap_or(i32::MIN);
            let t_off_ms = p.observed_at_ms.saturating_sub(resolved.start_ms).max(0) as u32;
            let vrate_i16 = match p.vertical_rate_fpm {
                Some(v) => v.clamp(i16::MIN as i32 + 1, i16::MAX as i32) as i16,
                None => i16::MIN,
            };
            let gs_x10 = match p.ground_speed_kt {
                Some(g) if g.is_finite() && g >= 0.0 => (g * 10.0).round().min(65534.0) as u16,
                _ => u16::MAX,
            };
            let on_ground_code: u8 = match p.on_ground {
                Some(false) => 0,
                Some(true) => 1,
                None => 2,
            };

            buf.extend_from_slice(&p.latitude_e6.to_le_bytes());
            buf.extend_from_slice(&p.longitude_e6.to_le_bytes());
            buf.extend_from_slice(&alt_ft.to_le_bytes());
            buf.extend_from_slice(&t_off_ms.to_le_bytes());
            buf.extend_from_slice(&vrate_i16.to_le_bytes());
            buf.extend_from_slice(&gs_x10.to_le_bytes());
            buf.push(p.flags);
            buf.push(on_ground_code);
            buf.extend_from_slice(&0u16.to_le_bytes());
        }
    }
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;
    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let timings = StageTimings {
        db_ms: resolved.db_ms,
        process_ms: resolved.process_ms,
        serialize_ms,
        total_ms,
    };

    let mut resp = (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        buf,
    )
        .into_response();
    attach_observability_headers(&mut resp, &req_id, &[resolved.query_id], &timings);
    Ok(resp)
}

#[derive(Deserialize)]
struct SegmentDetailQuery {
    max_gap_sec: Option<i64>,
    max_points: Option<u64>,
}

async fn get_segment_detail(
    State(app): State<AppState>,
    Path(segment_id): Path<String>,
    Query(q): Query<SegmentDetailQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");

    let Some((aircraft_id, anchor_ms)) = parse_segment_id(&segment_id) else {
        return Err(bad_request(
            "invalid segment_id format; expected '<aircraft_id>:<start_ms>'",
        ));
    };

    let max_gap_sec = q.max_gap_sec.unwrap_or(900).clamp(30, 7200);
    let max_points = q.max_points.unwrap_or(100_000).clamp(1, 500_000);

    let window_start = anchor_ms.saturating_sub(18 * 3_600_000);
    let window_end = anchor_ms.saturating_add(18 * 3_600_000);

    let tag_pts = QueryTag::new("segment_points", &req_id, "/api/v1/segments/{segment_id}")
        .with_detail(format!("icao={aircraft_id}"));
    let t_db1 = Instant::now();
    let (points, limit_hit, qid1) = app
        .store
        .query_aircraft_points_tagged(&aircraft_id, window_start, window_end, max_points, Some(&tag_pts))
        .await
        .map_err(internal_error)?;
    let mut db_ms = t_db1.elapsed().as_secs_f64() * 1000.0;

    if points.is_empty() {
        return Err(not_found(format!(
            "no observations found for segment '{segment_id}'"
        )));
    }

    let t_proc = Instant::now();
    let seg_cfg = SegmentationConfig {
        max_gap_seconds: max_gap_sec,
        ..SegmentationConfig::default()
    };
    let segments = segment_observations(points, seg_cfg, Some(window_start), Some(window_end));

    let matched = segments
        .into_iter()
        .find(|s| anchor_ms >= s.start_ms && anchor_ms <= s.end_ms)
        .ok_or_else(|| not_found(format!("segment '{segment_id}' not found")))?;
    let process_ms = t_proc.elapsed().as_secs_f64() * 1000.0;

    let tag_meta = QueryTag::new("segment_aircraft_meta", &req_id, "/api/v1/segments/{segment_id}")
        .with_detail(format!("icao={aircraft_id}"));
    let tag_man = QueryTag::new("segment_manifests", &req_id, "/api/v1/segments/{segment_id}");

    let t_db2 = Instant::now();
    let (metadata, qid2) = app
        .store
        .get_aircraft_metadata_tagged(&aircraft_id, Some(&tag_meta))
        .await
        .map_err(internal_error)?;
    let (manifests, qid3) = app
        .store
        .list_completed_manifests_tagged(Some(&tag_man))
        .await
        .map_err(internal_error)?;
    db_ms += t_db2.elapsed().as_secs_f64() * 1000.0;

    let dataset_min_ms = manifests.iter().filter_map(|m| m.min_observed_at).min();
    let dataset_max_ms = manifests.iter().filter_map(|m| m.max_observed_at).max();
    let boundary_margin_ms = max_gap_sec.saturating_mul(1000);
    let touches_dataset_start =
        dataset_min_ms.is_some_and(|min_ms| matched.start_ms - min_ms <= boundary_margin_ms);
    let touches_dataset_end =
        dataset_max_ms.is_some_and(|max_ms| max_ms - matched.end_ms <= boundary_margin_ms);

    json_with_observability(
        json!({
            "requested_segment_id": segment_id,
            "segment": matched,
            "aircraft": metadata,
            "coverage_disclosure": {
                "touches_dataset_start": touches_dataset_start,
                "touches_dataset_end": touches_dataset_end,
                "dataset_min_observed_at_ms": dataset_min_ms,
                "dataset_max_observed_at_ms": dataset_max_ms,
                "limit_hit": limit_hit,
            }
        }),
        &req_id,
        &[qid1, qid2, qid3],
        t0,
        db_ms,
        process_ms,
    )
}

#[derive(Debug, Deserialize)]
struct ListInvestigationsQuery {
    status: Option<String>,
    #[serde(default = "default_inv_limit")]
    limit: u32,
}

fn default_inv_limit() -> u32 {
    100
}

async fn create_investigation(
    State(app): State<AppState>,
    Json(input): Json<CreateInvestigationInput>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("investigation_create", &req_id, "/api/v1/investigations")
        .with_detail(format!("icao={}", input.aircraft_id));

    let t_db = Instant::now();
    let (rec, qid) = app
        .store
        .create_investigation_tagged(input, Some(&tag))
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("required") || msg.contains("invalid") || msg.contains("too many") {
                bad_request(msg)
            } else {
                internal_error(e)
            }
        })?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    let t_ser = Instant::now();
    let body = serde_json::to_vec(&json!({ "investigation": rec }))
        .map_err(|e| internal_error(e.into()))?;
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;
    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let timings = StageTimings {
        db_ms,
        process_ms: 0.0,
        serialize_ms,
        total_ms,
    };
    let mut resp = (
        StatusCode::CREATED,
        [(header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response();
    attach_observability_headers(&mut resp, &req_id, &[qid], &timings);
    Ok(resp)
}

async fn list_investigations(
    State(app): State<AppState>,
    Query(q): Query<ListInvestigationsQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("investigation_list", &req_id, "/api/v1/investigations");

    let t_db = Instant::now();
    let (rows, qid) = app
        .store
        .list_investigations_tagged(q.status.as_deref(), q.limit, Some(&tag))
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("invalid") {
                bad_request(msg)
            } else {
                internal_error(e)
            }
        })?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    json_with_observability(
        json!({ "count": rows.len(), "investigations": rows }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

async fn get_investigation(
    State(app): State<AppState>,
    Path(id): Path<String>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("investigation_get", &req_id, "/api/v1/investigations/{id}")
        .with_detail(format!("id={id}"));

    let t_db = Instant::now();
    let (rec_opt, qid) = app
        .store
        .get_investigation_tagged(&id, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;
    let rec = rec_opt.ok_or_else(|| not_found(format!("investigation '{id}' not found")))?;

    json_with_observability(
        json!({ "investigation": rec }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

async fn update_investigation(
    State(app): State<AppState>,
    Path(id): Path<String>,
    Json(patch_input): Json<UpdateInvestigationInput>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let tag = QueryTag::new("investigation_update", &req_id, "/api/v1/investigations/{id}")
        .with_detail(format!("id={id}"));

    let t_db = Instant::now();
    let (rec_opt, qid) = app
        .store
        .update_investigation_tagged(&id, patch_input, Some(&tag))
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("invalid") {
                bad_request(msg)
            } else {
                internal_error(e)
            }
        })?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;
    let rec = rec_opt.ok_or_else(|| not_found(format!("investigation '{id}' not found")))?;

    json_with_observability(
        json!({ "investigation": rec }),
        &req_id,
        &[qid],
        t0,
        db_ms,
        0.0,
    )
}

async fn get_geo_status(State(app): State<AppState>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let sum = app.geo_store.summary();
    let (cache_entries, cache_hits, cache_misses) = app.geo_store.cache_stats();
    let mut val = json!(sum);
    if let Some(obj) = val.as_object_mut() {
        obj.insert("cache_entries".to_string(), json!(cache_entries));
        obj.insert("cache_hits".to_string(), json!(cache_hits));
        obj.insert("cache_misses".to_string(), json!(cache_misses));
    }
    json_with_observability(val, &req_id, &[], t0, 0.0, 0.0)
}

async fn get_geo_tile(
    State(app): State<AppState>,
    Path((lod_str, tx, ty)): Path<(String, i32, i32)>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let lod = GeoLod::from_str_name(&lod_str)
        .ok_or_else(|| bad_request("lod must be one of: regional, local, airport"))?;
    if !(-4000..=4000).contains(&tx) || !(-2000..=2000).contains(&ty) {
        return Err(bad_request("tile coordinates out of range"));
    }

    let t_ser = Instant::now();
    let geo_store = app.geo_store.clone();
    let bytes = tokio::task::spawn_blocking(move || geo_store.get_tile_fsg1(lod, tx, ty))
        .await
        .map_err(|e| internal_error(anyhow::anyhow!("geo tile task join error: {e}")))?;
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;
    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let timings = StageTimings {
        db_ms: 0.0,
        process_ms: 0.0,
        serialize_ms,
        total_ms,
    };
    let mut resp = (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        bytes,
    )
        .into_response();
    attach_observability_headers(&mut resp, &req_id, &[], &timings);
    Ok(resp)
}

#[derive(Deserialize)]
struct FlowQuery {
    lat: f64,
    lon: f64,
    #[serde(default = "default_flow_radius")]
    radius_km: f64,
    start: String,
    end: String,
    h3_res: Option<u8>,
    min_alt_ft: Option<i32>,
    max_alt_ft: Option<i32>,
    source: Option<String>,
    max_cells: Option<u64>,
    cache: Option<u8>,
}

fn default_flow_radius() -> f64 {
    100.0
}

fn parse_flow_params(q: &FlowQuery) -> std::result::Result<FlowQueryParams, ApiError> {
    if !(-90.0..=90.0).contains(&q.lat) || !(-180.0..=180.0).contains(&q.lon) {
        return Err(bad_request("lat/lon out of range"));
    }
    if !(5.0..=1000.0).contains(&q.radius_km) {
        return Err(bad_request("radius_km must be between 5 and 1000"));
    }
    let start_ms = parse_utc_ms(&q.start).ok_or_else(|| bad_request("invalid start timestamp"))?;
    let end_ms = parse_utc_ms(&q.end).ok_or_else(|| bad_request("invalid end timestamp"))?;
    if end_ms <= start_ms {
        return Err(bad_request("end must be strictly greater than start"));
    }
    // Allow up to 31 days for multiresolution flow aggregation.
    if end_ms - start_ms > 31 * 86_400_000 {
        return Err(bad_request("flow window must not exceed 31 days"));
    }
    if let Some(res) = q.h3_res
        && !(4..=7).contains(&res)
    {
        return Err(bad_request("h3_res must be between 4 and 7"));
    }
    Ok(FlowQueryParams {
        center_lat: q.lat,
        center_lon: q.lon,
        radius_km: q.radius_km,
        start_ms,
        end_ms,
        h3_res: q.h3_res,
        min_alt_ft: q.min_alt_ft,
        max_alt_ft: q.max_alt_ft,
        source: FlowSourceMode::from_str_opt(q.source.as_deref()),
        max_cells: q.max_cells.unwrap_or(6_000).clamp(100, 20_000),
        use_cache: q.cache.map(|v| v != 0).unwrap_or(true),
    })
}

async fn query_flow_json(
    State(app): State<AppState>,
    Query(q): Query<FlowQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let params = parse_flow_params(&q)?;
    let win_h = (params.end_ms - params.start_ms) as f64 / 3_600_000.0;
    let tag = QueryTag::new("flow_field_json", &req_id, "/api/v1/flow").with_detail(format!(
        "r={:.0}km,w={:.1}h,res={:?},src={:?}",
        params.radius_km, win_h, params.h3_res, params.source
    ));

    let t_db = Instant::now();
    let (resp, qids) = app
        .store
        .query_flow_field_tagged(&params, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    let agg_level = resp.source_table.clone();
    let payload = serde_json::to_value(&resp).map_err(|e| internal_error(e.into()))?;
    let mut http_resp = json_with_observability(payload, &req_id, &qids, t0, db_ms, 0.0)?;
    if let Ok(v) = HeaderValue::from_str(&agg_level) {
        http_resp.headers_mut().insert(HEADER_FLOW_AGG_LEVEL, v);
    }
    Ok(http_resp)
}

async fn query_flow_bin(
    State(app): State<AppState>,
    Query(q): Query<FlowQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let params = parse_flow_params(&q)?;
    let win_h = (params.end_ms - params.start_ms) as f64 / 3_600_000.0;
    let tag = QueryTag::new("flow_field_bin", &req_id, "/api/v1/flow.bin").with_detail(format!(
        "r={:.0}km,w={:.1}h,res={:?},src={:?}",
        params.radius_km, win_h, params.h3_res, params.source
    ));

    let t_db = Instant::now();
    let (flow_resp, qids) = app
        .store
        .query_flow_field_tagged(&params, Some(&tag))
        .await
        .map_err(internal_error)?;
    let db_ms = t_db.elapsed().as_secs_f64() * 1000.0;

    let agg_level = flow_resp.source_table.clone();
    let t_ser = Instant::now();
    let bytes = encode_fsf1(&flow_resp);
    let serialize_ms = t_ser.elapsed().as_secs_f64() * 1000.0;
    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let timings = StageTimings {
        db_ms,
        process_ms: 0.0,
        serialize_ms,
        total_ms,
    };
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        bytes,
    )
        .into_response();
    attach_observability_headers(&mut resp, &req_id, &qids, &timings);
    if let Ok(v) = HeaderValue::from_str(&agg_level) {
        resp.headers_mut().insert(HEADER_FLOW_AGG_LEVEL, v);
    }
    Ok(resp)
}

// ---------------------------------------------------------------------------
// M5 — Live Sky, SSE Streaming, Observer Profiles & Calibration Endpoints
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct LiveQuery {
    lat: Option<f64>,
    lon: Option<f64>,
    alt_m: Option<f64>,
    radius_km: Option<f64>,
    include_trails: Option<bool>,
}

#[derive(Deserialize)]
struct SwitchProviderBody {
    provider_id: String,
    poll_interval_ms: Option<u64>,
    lat: Option<f64>,
    lon: Option<f64>,
    alt_m: Option<f64>,
    radius_km: Option<f64>,
}

#[derive(Deserialize)]
struct CalibrateBody {
    observer: ObserverProfile,
    landmark: LandmarkRef,
    xr_ray_dir: [f64; 3],
}

async fn get_live_status(State(app): State<AppState>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let metrics = app.live_hub.metrics().await;
    json_with_observability(serde_json::to_value(metrics).unwrap_or_default(), &req_id, &[], t0, 0.0, 0.0)
}

async fn post_live_provider(
    State(app): State<AppState>,
    Json(body): Json<SwitchProviderBody>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    if let (Some(lat), Some(lon)) = (body.lat, body.lon) {
        app.live_hub
            .set_region(crate::live::LiveRegion {
                lat_deg: lat,
                lon_deg: lon,
                alt_m: body.alt_m.unwrap_or(241.0),
                radius_km: body.radius_km.unwrap_or(100.0),
            })
            .await;
    }
    app.live_hub
        .switch_provider(body.provider_id.trim(), body.poll_interval_ms)
        .await
        .map_err(|e| bad_request(format!("{e:#}")))?;
    let metrics = app.live_hub.metrics().await;
    json_with_observability(serde_json::to_value(metrics).unwrap_or_default(), &req_id, &[], t0, 0.0, 0.0)
}

async fn get_live_snapshot(
    State(app): State<AppState>,
    Query(q): Query<LiveQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let lat = q.lat.unwrap_or(50.077702);
    let lon = q.lon.unwrap_or(19.7848);
    let alt_m = q.alt_m.unwrap_or(249.0);
    let radius_km = q.radius_km.unwrap_or(100.0).clamp(5.0, 450.0);
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err(bad_request("invalid observer lat/lon"));
    }
    app.live_hub
        .set_region(crate::live::LiveRegion {
            lat_deg: lat,
            lon_deg: lon,
            alt_m,
            radius_km,
        })
        .await;
    let include_trails = q.include_trails.unwrap_or(true);
    let t_proc = Instant::now();
    let (aircraft, provider_id, server_delivered_ms) = app
        .live_hub
        .snapshot_for(lat, lon, alt_m, radius_km, include_trails)
        .await;
    let process_ms = t_proc.elapsed().as_secs_f64() * 1000.0;
    let metrics = app.live_hub.metrics().await;

    json_with_observability(
        json!({
            "kind": "snapshot",
            "provider_id": provider_id,
            "server_delivered_ms": server_delivered_ms,
            "observer": {
                "lat_deg": lat,
                "lon_deg": lon,
                "alt_m": alt_m,
                "radius_km": radius_km,
            },
            "count": aircraft.len(),
            "aircraft": aircraft,
            "metrics": {
                "poll_interval_ms": metrics.poll_interval_ms,
                "connected_sse_clients": metrics.connected_sse_clients,
                "registry": metrics.registry,
            },
            "safety_disclaimer": metrics.safety_disclaimer,
        }),
        &req_id,
        &[],
        t0,
        0.0,
        process_ms,
    )
}

struct MpscSseStream {
    rx: mpsc::Receiver<std::result::Result<SseEvent, Infallible>>,
    hub: Arc<crate::live::LiveSkyHub>,
}

impl Drop for MpscSseStream {
    fn drop(&mut self) {
        self.hub.connected_clients.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Stream for MpscSseStream {
    type Item = std::result::Result<SseEvent, Infallible>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx)
    }
}

async fn get_live_stream(
    State(app): State<AppState>,
    Query(q): Query<LiveQuery>,
) -> ApiResponse {
    let lat = q.lat.unwrap_or(50.077702);
    let lon = q.lon.unwrap_or(19.7848);
    let alt_m = q.alt_m.unwrap_or(249.0);
    let radius_km = q.radius_km.unwrap_or(100.0).clamp(5.0, 450.0);
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err(bad_request("invalid observer lat/lon"));
    }

    let hub = Arc::clone(&app.live_hub);
    hub.set_region(crate::live::LiveRegion {
        lat_deg: lat,
        lon_deg: lon,
        alt_m,
        radius_km,
    })
    .await;

    let (tx, rx) = mpsc::channel::<std::result::Result<SseEvent, Infallible>>(32);
    hub.connected_clients.fetch_add(1, Ordering::Relaxed);
    let hub_task = Arc::clone(&hub);

    tokio::spawn(async move {
        let mut bcast = hub_task.subscribe();

        let (aircraft, provider_id, delivered_ms) = hub_task
            .snapshot_for(lat, lon, alt_m, radius_km, true)
            .await;
        let snap_payload = json!({
            "kind": "snapshot",
            "provider_id": provider_id,
            "server_delivered_ms": delivered_ms,
            "observer": { "lat_deg": lat, "lon_deg": lon, "alt_m": alt_m, "radius_km": radius_km },
            "aircraft": aircraft,
        });
        if tx
            .send(Ok(SseEvent::default()
                .event("snapshot")
                .data(snap_payload.to_string())))
            .await
            .is_err()
        {
            return;
        }

        let mut hb = tokio::time::interval(Duration::from_secs(10));
        loop {
            tokio::select! {
                msg = bcast.recv() => {
                    match msg {
                        Ok(delta) => {
                            let updated = hub_task
                                .project_subset(&delta.updated_icaos, lat, lon, alt_m, radius_km)
                                .await;
                            let payload = json!({
                                "kind": "delta",
                                "seq": delta.seq,
                                "provider_id": delta.provider_id,
                                "server_delivered_ms": Utc::now().timestamp_millis(),
                                "poll_latency_ms": delta.poll_latency_ms,
                                "normalize_latency_ms": delta.normalize_latency_ms,
                                "updated": updated,
                                "removed": delta.removed_icaos,
                            });
                            if tx.try_send(Ok(SseEvent::default().event("delta").data(payload.to_string()))).is_err()
                                && tx.is_closed()
                            {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            let (ac, pid, dms) = hub_task
                                .snapshot_for(lat, lon, alt_m, radius_km, true)
                                .await;
                            let resync = json!({
                                "kind": "resync",
                                "skipped_events": skipped,
                                "provider_id": pid,
                                "server_delivered_ms": dms,
                                "aircraft": ac,
                            });
                            if tx.send(Ok(SseEvent::default().event("snapshot").data(resync.to_string()))).await.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = hb.tick() => {
                    let metrics = hub_task.metrics().await;
                    let hb_payload = json!({
                        "kind": "heartbeat",
                        "server_delivered_ms": Utc::now().timestamp_millis(),
                        "active_provider": metrics.active_provider,
                        "connected_sse_clients": metrics.connected_sse_clients,
                        "registry": metrics.registry,
                    });
                    if tx.try_send(Ok(SseEvent::default().event("heartbeat").data(hb_payload.to_string()))).is_err()
                        && tx.is_closed()
                    {
                        break;
                    }
                }
            }
        }
    });

    Ok(Sse::new(MpscSseStream { rx, hub })
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

#[derive(Deserialize)]
struct LiveRouteQuery {
    callsign: String,
    aircraft_type: Option<String>,
    lat: Option<f64>,
    lon: Option<f64>,
}

async fn get_live_route(
    State(app): State<AppState>,
    Query(q): Query<LiveRouteQuery>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let info = app
        .live_hub
        .lookup_route(
            &q.callsign,
            q.aircraft_type.as_deref(),
            q.lat.unwrap_or(50.0777),
            q.lon.unwrap_or(19.7848),
        )
        .await;
    json_with_observability(
        serde_json::to_value(info).unwrap_or_default(),
        &req_id,
        &[],
        t0,
        0.0,
        0.0,
    )
}

async fn post_live_calibrate(Json(body): Json<CalibrateBody>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let res = compute_landmark_calibration(&body.observer, &body.landmark, body.xr_ray_dir)
        .map_err(bad_request)?;
    json_with_observability(serde_json::to_value(res).unwrap_or_default(), &req_id, &[], t0, 0.0, 0.0)
}

async fn list_observer_profiles(State(app): State<AppState>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let profiles = app.live_hub.profiles.list().await;
    json_with_observability(json!({ "profiles": profiles }), &req_id, &[], t0, 0.0, 0.0)
}

async fn upsert_observer_profile(
    State(app): State<AppState>,
    Json(profile): Json<ObserverProfile>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let saved = app
        .live_hub
        .profiles
        .upsert(profile)
        .await
        .map_err(|e| bad_request(format!("{e:#}")))?;
    json_with_observability(json!({ "profile": saved }), &req_id, &[], t0, 0.0, 0.0)
}

async fn delete_observer_profile(
    State(app): State<AppState>,
    Path(id): Path<String>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let removed = app
        .live_hub
        .profiles
        .delete(&id)
        .await
        .map_err(internal_error)?;
    if !removed {
        return Err(not_found(format!("observer profile '{id}' not found")));
    }
    json_with_observability(json!({ "deleted": id }), &req_id, &[], t0, 0.0, 0.0)
}

async fn export_observer_profiles(State(app): State<AppState>) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let profiles = app.live_hub.profiles.list().await;
    json_with_observability(
        json!({
            "schema": "flightshadow.observer_profiles.v1",
            "exported_utc": Utc::now().to_rfc3339(),
            "profiles": profiles,
        }),
        &req_id,
        &[],
        t0,
        0.0,
        0.0,
    )
}

#[derive(Deserialize)]
struct ImportProfilesBody {
    profiles: Vec<ObserverProfile>,
}

async fn import_observer_profiles(
    State(app): State<AppState>,
    Json(body): Json<ImportProfilesBody>,
) -> ApiResponse {
    let t0 = Instant::now();
    let req_id = next_id("req");
    let count = app
        .live_hub
        .profiles
        .import_all(body.profiles)
        .await
        .map_err(|e| bad_request(format!("{e:#}")))?;
    let profiles = app.live_hub.profiles.list().await;
    json_with_observability(
        json!({ "imported": count, "profiles": profiles }),
        &req_id,
        &[],
        t0,
        0.0,
        0.0,
    )
}

#[derive(Debug, Deserialize)]
struct CaptureQuery {
    label: Option<String>,
    name: Option<String>,
    sha256: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CaptureIndexEntry {
    filename: String,
    original_name: Option<String>,
    sha256: Option<String>,
    bytes: usize,
    uploaded_at_utc: String,
}

fn captures_dir_path() -> std::path::PathBuf {
    let dir_str = std::env::var("FS_CAPTURES_DIR")
        .unwrap_or_else(|_| "/home/user/flightshadow-data/captures".to_string());
    std::path::PathBuf::from(dir_str)
}

async fn load_captures_index(dir: &std::path::Path) -> Vec<CaptureIndexEntry> {
    let idx_path = dir.join("captures-index.json");
    match tokio::fs::read(&idx_path).await {
        Ok(raw) => serde_json::from_slice(&raw).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

async fn save_captures_index(dir: &std::path::Path, entries: &[CaptureIndexEntry]) -> std::io::Result<()> {
    let idx_path = dir.join("captures-index.json");
    let raw = serde_json::to_vec_pretty(entries).unwrap_or_else(|_| b"[]".to_vec());
    tokio::fs::write(idx_path, raw).await
}

fn detect_media_ext(body: &[u8]) -> Option<&'static str> {
    if body.len() >= 8 && &body[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("png");
    }
    if body.len() >= 3 && body[0] == 0xFF && body[1] == 0xD8 && body[2] == 0xFF {
        return Some("jpg");
    }
    if body.len() >= 12 && &body[..4] == b"RIFF" && &body[8..12] == b"WEBP" {
        return Some("webp");
    }
    if body.len() >= 12 && &body[4..8] == b"ftyp" {
        return Some("mp4");
    }
    None
}

async fn list_vr_captures() -> Response {
    let dir = captures_dir_path();
    let entries = load_captures_index(&dir).await;
    let hashes: Vec<&str> = entries
        .iter()
        .filter_map(|e| e.sha256.as_deref())
        .collect();
    let names: Vec<Value> = entries
        .iter()
        .filter_map(|e| {
            e.original_name
                .as_deref()
                .map(|n| json!({ "name": n, "bytes": e.bytes }))
        })
        .collect();
    (
        StatusCode::OK,
        Json(json!({
            "count": entries.len(),
            "files": entries,
            "hashes": hashes,
            "names": names,
        })),
    )
        .into_response()
}

async fn post_vr_capture(
    Query(q): Query<CaptureQuery>,
    body: Bytes,
) -> Response {
    let Some(ext) = detect_media_ext(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "expected valid PNG, JPEG, WebP, or MP4 media body" })),
        )
            .into_response();
    };
    let dir = captures_dir_path();
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("failed to create captures dir: {err}") })),
        )
            .into_response();
    }

    let clean_orig = q.name.as_deref().map(|n| {
        std::path::Path::new(n)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(n)
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
            .take(120)
            .collect::<String>()
    });
    let clean_sha = q.sha256.as_deref().and_then(|h| {
        let hex: String = h.chars().filter(|c| c.is_ascii_hexdigit()).collect();
        if hex.len() == 64 { Some(hex.to_lowercase()) } else { None }
    });

    // Deduplicate against captures-index.json (by exact SHA-256 or by original_name + exact byte size)
    let mut index = load_captures_index(&dir).await;
    if let Some(existing) = index.iter().find(|e| {
        (clean_sha.is_some() && e.sha256 == clean_sha)
            || (clean_orig.is_some() && e.original_name == clean_orig && e.bytes == body.len())
    }) {
        return (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "skipped": true,
                "reason": "duplicate",
                "filename": existing.filename,
                "bytes": existing.bytes,
            })),
        )
            .into_response();
    }

    let safe_label: String = q
        .label
        .unwrap_or_else(|| "vr".to_string())
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    let tag = if safe_label.is_empty() {
        "vr".to_string()
    } else {
        safe_label.to_lowercase()
    };
    let ts = Utc::now().format("%Y%m%d-%H%M%SZ");
    let filename = if let Some(ref orig) = clean_orig {
        let stem = orig.trim_end_matches(&format!(".{ext}")).replace(' ', "_");
        let safe_stem: String = stem
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(64)
            .collect();
        if safe_stem.is_empty() {
            format!("fs-{ts}-{tag}.{ext}")
        } else {
            format!("{safe_stem}.{ext}")
        }
    } else {
        format!("fs-{ts}-{tag}.{ext}")
    };
    let mut full_path = dir.join(&filename);
    let mut final_name = filename;
    if full_path.exists() {
        final_name = format!("fs-{ts}-{final_name}");
        full_path = dir.join(&final_name);
    }

    if let Err(err) = tokio::fs::write(&full_path, &body).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("failed to write capture: {err}") })),
        )
            .into_response();
    }

    index.push(CaptureIndexEntry {
        filename: final_name.clone(),
        original_name: clean_orig,
        sha256: clean_sha,
        bytes: body.len(),
        uploaded_at_utc: Utc::now().to_rfc3339(),
    });
    let _ = save_captures_index(&dir, &index).await;

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "skipped": false,
            "filename": final_name,
            "path": full_path.to_string_lossy(),
            "bytes": body.len(),
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct ResolveLinkBody {
    input: String,
}

fn parse_lat_lon_pair(s: &str) -> Option<(f64, f64)> {
    // Try OpenStreetMap query parameters ?lat=<lat>&lon=<lon>
    if let Ok(url) = reqwest::Url::parse(s) {
        let mut q_lat = None;
        let mut q_lon = None;
        for (k, v) in url.query_pairs() {
            if k.eq_ignore_ascii_case("lat") || k.eq_ignore_ascii_case("mlat") {
                q_lat = v.parse::<f64>().ok();
            } else if k.eq_ignore_ascii_case("lon") || k.eq_ignore_ascii_case("mlon") {
                q_lon = v.parse::<f64>().ok();
            }
        }
        if let (Some(lat), Some(lon)) = (q_lat, q_lon)
            && (-90.0..=90.0).contains(&lat)
            && (-180.0..=180.0).contains(&lon)
        {
            return Some((lat, lon));
        }
        // Try OpenStreetMap fragment #map=<zoom>/<lat>/<lon>
        if let Some(frag) = url.fragment()
            && let Some(rest) = frag.strip_prefix("map=")
        {
            let mut parts = rest.split('/');
            let _zoom = parts.next();
            if let (Some(a), Some(b)) = (parts.next(), parts.next())
                && let (Ok(lat), Ok(lon)) = (a.parse::<f64>(), b.parse::<f64>())
                && (-90.0..=90.0).contains(&lat)
                && (-180.0..=180.0).contains(&lon)
            {
                return Some((lat, lon));
            }
        }
    }
    // Try !3d<lat>!4d<lon> (Google Maps exact pin coordinates)
    if let Some(i3) = s.find("!3d") {
        let rest = &s[i3 + 3..];
        if let Some(i4) = rest.find("!4d") {
            let lat_s = &rest[..i4];
            let lon_rest = &rest[i4 + 3..];
            let lon_end = lon_rest
                .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
                .unwrap_or(lon_rest.len());
            if let (Ok(lat), Ok(lon)) = (lat_s.parse::<f64>(), lon_rest[..lon_end].parse::<f64>())
                && (-90.0..=90.0).contains(&lat)
                && (-180.0..=180.0).contains(&lon)
            {
                return Some((lat, lon));
            }
        }
    }
    // Try /@<lat>,<lon>
    if let Some(at) = s.find("/@") {
        let rest = &s[at + 2..];
        let mut parts = rest.split(',');
        if let (Some(a), Some(b)) = (parts.next(), parts.next())
            && let (Ok(lat), Ok(lon)) = (a.parse::<f64>(), b.parse::<f64>())
            && (-90.0..=90.0).contains(&lat)
            && (-180.0..=180.0).contains(&lon)
        {
            return Some((lat, lon));
        }
    }
    // Try /search/<lat>,+<lon> or /place/<lat>,<lon> or ?q=<lat>,<lon> or plain "lat, lon"
    let cleaned = s.replace("%2C", ",").replace("%2c", ",").replace('+', " ");
    let bytes = cleaned.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i] as char;
        if c == '-' || c.is_ascii_digit() {
            let start = i;
            let mut j = i + 1;
            while j < bytes.len() && ((bytes[j] as char).is_ascii_digit() || bytes[j] == b'.') {
                j += 1;
            }
            let lat_str = &cleaned[start..j];
            if lat_str.contains('.') {
                let mut k = j;
                while k < bytes.len() && matches!(bytes[k], b' ' | b',' | b';') {
                    k += 1;
                }
                if k > j && k < bytes.len() {
                    let c2 = bytes[k] as char;
                    if c2 == '-' || c2.is_ascii_digit() {
                        let lon_start = k;
                        let mut m = k + 1;
                        while m < bytes.len() && ((bytes[m] as char).is_ascii_digit() || bytes[m] == b'.') {
                            m += 1;
                        }
                        let lon_str = &cleaned[lon_start..m];
                        if lon_str.contains('.')
                            && let (Ok(lat), Ok(lon)) = (lat_str.parse::<f64>(), lon_str.parse::<f64>())
                            && (-90.0..=90.0).contains(&lat)
                            && (-180.0..=180.0).contains(&lon)
                        {
                            return Some((lat, lon));
                        }
                    }
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    None
}

fn is_allowed_map_url(url_str: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url_str) else {
        return false;
    };
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    matches!(
        h.as_str(),
        "maps.app.goo.gl"
            | "goo.gl"
            | "maps.google.com"
            | "www.google.com"
            | "google.com"
            | "www.openstreetmap.org"
            | "openstreetmap.org"
            | "osm.org"
    ) || h.ends_with(".google.com")
}

async fn post_resolve_map_link(Json(body): Json<ResolveLinkBody>) -> Response {
    let raw = body.input.trim();
    if let Some((lat, lon)) = parse_lat_lon_pair(raw) {
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "lat_deg": lat, "lon_deg": lon, "resolved_url": raw })),
        )
            .into_response();
    }

    if !is_allowed_map_url(raw) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Unsupported URL or coordinates format. Paste lat, lon or a Google Maps / OpenStreetMap link." })),
        )
            .into_response();
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .user_agent("FlightShadow/0.1 (Landmark Resolver)")
        .build()
        .unwrap_or_default();

    let mut cur_url = raw.to_string();
    for _ in 0..4 {
        let Ok(resp) = client.head(&cur_url).send().await else {
            break;
        };
        if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
            let next_url = if loc.starts_with("http://") || loc.starts_with("https://") {
                loc.to_string()
            } else if let Ok(base) = reqwest::Url::parse(&cur_url)
                && let Ok(joined) = base.join(loc)
            {
                joined.to_string()
            } else {
                break;
            };
            if let Some((lat, lon)) = parse_lat_lon_pair(&next_url) {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "lat_deg": lat, "lon_deg": lon, "resolved_url": next_url })),
                )
                    .into_response();
            }
            if !is_allowed_map_url(&next_url) {
                break;
            }
            cur_url = next_url;
        } else {
            break;
        }
    }

    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(json!({ "error": "Could not extract coordinates from that map link." })),
    )
        .into_response()
}

pub async fn router(app: AppState) -> Result<Router> {
    let application = Application::configure()
        .with_routing(|routing, _| {
            routing.routes(|_r: &mut LaravelRouter| {});
        })
        .with_middleware(|middleware, _| {
            middleware.remove::<TrustHosts>();
        })
        .try_create()
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    application
        .boot()
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;

    let web_dir = app.web_dir.clone();
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .expose_headers([
            HEADER_REQUEST_ID,
            HEADER_CH_QUERY_ID,
            HEADER_SERVER_TIMING,
            HEADER_FLOW_AGG_LEVEL,
        ]);

    let api = Router::new()
        .route_service("/", ServeFile::new(web_dir.join("index.html")))
        .route_service("/favicon.ico", ServeFile::new(web_dir.join("assets/favicon.ico")))
        .nest_service("/assets", ServeDir::new(web_dir.join("assets")))
        .nest_service("/static", ServeDir::new(web_dir.join("static")))
        .nest_service("/vendor", ServeDir::new(web_dir.join("vendor")))
        .route("/health/live", get(health_live))
        .route("/health/ready", get(health_ready))
        .route("/api/v1/airports/search", get(search_airports))
        .route("/api/v1/airports/nearby", get(get_nearby_airports))
        .route("/api/v1/airports/{code}", get(get_airport))
        .route("/api/v1/availability", get(get_availability))
        .route("/api/v1/tracks/regional", get(query_regional_tracks))
        .route("/api/v1/tracks/regional.bin", get(query_regional_tracks_bin))
        .route("/api/v1/segments/{segment_id}", get(get_segment_detail))
        .route(
            "/api/v1/investigations",
            get(list_investigations).post(create_investigation),
        )
        .route(
            "/api/v1/investigations/{id}",
            get(get_investigation).patch(update_investigation),
        )
        .route("/api/v1/geo/status", get(get_geo_status))
        .route("/api/v1/geo/tile/{lod}/{tx}/{ty}", get(get_geo_tile))
        .route("/api/v1/flow", get(query_flow_json))
        .route("/api/v1/flow.bin", get(query_flow_bin))
        .route(
            "/api/v1/captures",
            get(list_vr_captures)
                .post(post_vr_capture)
                .layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/api/v1/live/status", get(get_live_status))
        .route("/api/v1/live/provider", post(post_live_provider))
        .route("/api/v1/live/snapshot", get(get_live_snapshot))
        .route("/api/v1/live/stream", get(get_live_stream))
        .route("/api/v1/live/route", get(get_live_route))
        .route("/api/v1/live/resolve-link", post(post_resolve_map_link))
        .route("/api/v1/live/calibrate", post(post_live_calibrate))
        .route(
            "/api/v1/observer-profiles",
            get(list_observer_profiles).post(upsert_observer_profile),
        )
        .route(
            "/api/v1/observer-profiles/export",
            get(export_observer_profiles),
        )
        .route(
            "/api/v1/observer-profiles/import",
            post(import_observer_profiles),
        )
        .route(
            "/api/v1/observer-profiles/{id}",
            delete(delete_observer_profile),
        )
        .layer(middleware::from_fn(propagate_benchmark_headers))
        .layer(cors)
        .layer(axum::middleware::map_response(|mut response: Response| async move {
            let headers = response.headers_mut();
            headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                header::HeaderValue::from_static("nosniff"),
            );
            response
        }))
        .with_state(app);

    Ok(application.into_router().merge(api))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn availability_cache_hits_on_same_revision_and_invalidates_on_change() {
        let cache = AvailabilityCache::new();
        assert!(cache.get_if_matching("151_76_100_1000|147_100").await.is_none());

        let body_v1 = Bytes::from_static(br#"{"days":[],"manifests":[]}"#);
        cache
            .store("151_76_100_1000|147_100".to_string(), body_v1.clone())
            .await;

        assert_eq!(
            cache.get_if_matching("151_76_100_1000|147_100").await,
            Some(body_v1)
        );
        // Any change in manifest count, completed count, accepted points, timestamp, or coverage rows invalidates.
        assert!(cache.get_if_matching("152_77_200_2000|149_200").await.is_none());
        assert!(cache.get_if_matching("151_76_100_1000|147_101").await.is_none());

        let body_v2 = Bytes::from_static(br#"{"days":[{"day_utc":"2026-12-12"}],"manifests":[]}"#);
        cache
            .store("152_77_200_2000|149_200".to_string(), body_v2.clone())
            .await;
        assert_eq!(
            cache.get_if_matching("152_77_200_2000|149_200").await,
            Some(body_v2)
        );
        assert!(cache.get_if_matching("151_76_100_1000|147_100").await.is_none());
    }
}
