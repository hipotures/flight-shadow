//! Axum HTTP routes wrapped in Laravel Rust application bootstrap.

use crate::AppState;
use anyhow::Result;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use fs_clickhouse::queries::RegionalQueryParams;
use fs_core::segmentation::{
    SegmentationConfig, TrajectorySegment, parse_segment_id, segment_observations,
};
use laravel::http::middleware::TrustHosts;
use laravel::prelude::{Application, Router as LaravelRouter};
use serde::Deserialize;
use serde_json::{Value, json};
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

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

type ApiResult = std::result::Result<Json<Value>, ApiError>;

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

async fn health_live() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn health_ready(State(app): State<AppState>) -> ApiResult {
    let ver = app.store.server_version().await.map_err(internal_error)?;
    Ok(Json(json!({
        "status": "ok",
        "clickhouse_version": ver,
    })))
}

#[derive(Deserialize)]
struct AirportSearchQuery {
    q: String,
    limit: Option<u32>,
}

async fn search_airports(
    State(app): State<AppState>,
    Query(params): Query<AirportSearchQuery>,
) -> ApiResult {
    let q = params.q.trim();
    if q.is_empty() {
        return Err(bad_request("query parameter 'q' must not be empty"));
    }
    let limit = params.limit.unwrap_or(20).clamp(1, 100);
    let airports = app
        .store
        .search_airports(q, limit)
        .await
        .map_err(internal_error)?;
    Ok(Json(json!({
        "query": q,
        "count": airports.len(),
        "airports": airports,
    })))
}

async fn get_airport(State(app): State<AppState>, Path(code): Path<String>) -> ApiResult {
    let Some((airport, runways)) = app
        .store
        .get_airport_by_code(&code)
        .await
        .map_err(internal_error)?
    else {
        return Err(not_found(format!("airport '{code}' not found")));
    };
    Ok(Json(json!({
        "airport": airport,
        "runways": runways,
    })))
}

async fn get_availability(State(app): State<AppState>) -> ApiResult {
    let days = app
        .store
        .get_daily_availability()
        .await
        .map_err(internal_error)?;
    let manifests = app
        .store
        .list_completed_manifests()
        .await
        .map_err(internal_error)?;
    Ok(Json(json!({
        "days": days,
        "manifests": manifests,
    })))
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
}

async fn fetch_regional_segments(
    app: &AppState,
    q: &RegionalTracksQuery,
) -> std::result::Result<ResolvedRegionalQuery, ApiError> {
    if !(-90.0..=90.0).contains(&q.lat) || !(-180.0..=180.0).contains(&q.lon) {
        return Err(bad_request("lat must be in [-90, 90] and lon in [-180, 180]"));
    }
    if !(0.1..=250.0).contains(&q.radius_km) {
        return Err(bad_request("radius_km must be in [0.1, 250.0]"));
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

    let (points, limit_hit) = app
        .store
        .query_regional_points(&params)
        .await
        .map_err(internal_error)?;
    let point_count = points.len();

    let seg_cfg = SegmentationConfig {
        max_gap_seconds: max_gap_sec,
        ..SegmentationConfig::default()
    };
    let segments = segment_observations(points, seg_cfg, Some(start_ms), Some(end_ms));

    Ok(ResolvedRegionalQuery {
        start_ms,
        end_ms,
        max_points,
        max_gap_sec,
        point_count,
        limit_hit,
        segments,
    })
}

async fn query_regional_tracks(
    State(app): State<AppState>,
    Query(q): Query<RegionalTracksQuery>,
) -> ApiResult {
    let resolved = fetch_regional_segments(&app, &q).await?;

    Ok(Json(json!({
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
    })))
}

/// Compact binary regional tracks endpoint (`FSB1` little-endian format, 24 bytes/point)
/// designed for fast GPU buffer ingestion on dense hubs and 24-hour windows.
async fn query_regional_tracks_bin(
    State(app): State<AppState>,
    Query(q): Query<RegionalTracksQuery>,
) -> std::result::Result<Response, ApiError> {
    let resolved = fetch_regional_segments(&app, &q).await?;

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

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        buf,
    )
        .into_response())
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
) -> ApiResult {
    let Some((aircraft_id, anchor_ms)) = parse_segment_id(&segment_id) else {
        return Err(bad_request(
            "invalid segment_id format; expected '<aircraft_id>:<start_ms>'",
        ));
    };

    let max_gap_sec = q.max_gap_sec.unwrap_or(900).clamp(30, 7200);
    let max_points = q.max_points.unwrap_or(100_000).clamp(1, 500_000);

    // Query +/- 18 hours around the anchor timestamp to retrieve the full segment beyond any viewport.
    let window_start = anchor_ms.saturating_sub(18 * 3_600_000);
    let window_end = anchor_ms.saturating_add(18 * 3_600_000);

    let (points, limit_hit) = app
        .store
        .query_aircraft_points(&aircraft_id, window_start, window_end, max_points)
        .await
        .map_err(internal_error)?;

    if points.is_empty() {
        return Err(not_found(format!(
            "no observations found for segment '{segment_id}'"
        )));
    }

    let seg_cfg = SegmentationConfig {
        max_gap_seconds: max_gap_sec,
        ..SegmentationConfig::default()
    };
    let segments = segment_observations(points, seg_cfg, Some(window_start), Some(window_end));

    // Match the segment containing anchor_ms (or closest start_ms if re-segmented with a different gap).
    let matched = segments
        .into_iter()
        .find(|s| anchor_ms >= s.start_ms && anchor_ms <= s.end_ms)
        .ok_or_else(|| not_found(format!("segment '{segment_id}' not found")))?;

    let metadata = app
        .store
        .get_aircraft_metadata(&aircraft_id)
        .await
        .map_err(internal_error)?;

    // Check imported dataset boundaries from completed manifests (fast O(manifests) lookup)
    // to disclose partial routes cleanly without scanning track_points.
    let manifests = app
        .store
        .list_completed_manifests()
        .await
        .map_err(internal_error)?;
    let dataset_min_ms = manifests.iter().filter_map(|m| m.min_observed_at).min();
    let dataset_max_ms = manifests.iter().filter_map(|m| m.max_observed_at).max();
    let boundary_margin_ms = max_gap_sec.saturating_mul(1000);
    let touches_dataset_start =
        dataset_min_ms.is_some_and(|min_ms| matched.start_ms - min_ms <= boundary_margin_ms);
    let touches_dataset_end =
        dataset_max_ms.is_some_and(|max_ms| max_ms - matched.end_ms <= boundary_margin_ms);

    Ok(Json(json!({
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
    })))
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
    let api = Router::new()
        .route_service("/", ServeFile::new(web_dir.join("index.html")))
        .nest_service("/static", ServeDir::new(web_dir.join("static")))
        .nest_service("/vendor", ServeDir::new(web_dir.join("vendor")))
        .route("/health/live", get(health_live))
        .route("/health/ready", get(health_ready))
        .route("/api/v1/airports/search", get(search_airports))
        .route("/api/v1/airports/{code}", get(get_airport))
        .route("/api/v1/availability", get(get_availability))
        .route("/api/v1/tracks/regional", get(query_regional_tracks))
        .route("/api/v1/tracks/regional.bin", get(query_regional_tracks_bin))
        .route("/api/v1/segments/{segment_id}", get(get_segment_detail))
        .layer(CorsLayer::new().allow_origin(Any).allow_methods(Any))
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
