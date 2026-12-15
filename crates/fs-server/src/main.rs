//! FlightShadow HTTP API server (Laravel Rust + Axum + Tokio + ClickHouse).

mod live;
mod web;

use anyhow::Result;
use clap::Parser;
use fs_clickhouse::{ClickHouseConfig, ClickHouseStore};
use fs_core::geo_layers::GeoTileProvider;
use live::LiveSkyHub;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tracing::info;

#[derive(Parser)]
#[command(name = "fs-server", about = "FlightShadow spatial & temporal query API server")]
struct Settings {
    #[arg(long, env = "FS_BIND", default_value = "127.0.0.1:8080")]
    bind: SocketAddr,
    #[arg(long, env = "FS_WEB_DIR", default_value = "./web")]
    web_dir: PathBuf,
    #[arg(long, env = "FS_GEO_DIR", default_value = "/home/user/flightshadow-data/geo-tiles")]
    geo_dir: PathBuf,
    #[arg(long, env = "CLICKHOUSE_URL", default_value = "http://127.0.0.1:8123")]
    clickhouse_url: String,
    #[arg(long, env = "CLICKHOUSE_DB", default_value = "flightshadow")]
    clickhouse_db: String,
    #[arg(long, env = "CLICKHOUSE_USER", default_value = "flightshadow")]
    clickhouse_user: String,
    #[arg(long, env = "CLICKHOUSE_PASSWORD", default_value = "")]
    clickhouse_password: String,
    #[arg(long, env = "FS_LIVE_PROVIDER", default_value = "simulated")]
    live_provider: String,
    #[arg(long, env = "FS_LIVE_POLL_MS", default_value = "2000")]
    live_poll_ms: u64,
    #[arg(long, env = "FS_READSB_URL")]
    readsb_url: Option<String>,
    #[arg(long, env = "FS_ADSBLOL_URL")]
    adsblol_url: Option<String>,
    #[arg(long, env = "FS_LIVE_REPLAY_PATH")]
    live_replay_path: Option<PathBuf>,
    #[arg(
        long,
        env = "FS_PROFILES_PATH",
        default_value = "/home/user/flightshadow-data/observer-profiles.json"
    )]
    profiles_path: PathBuf,
}

#[derive(Clone)]
pub struct AppState {
    pub store: ClickHouseStore,
    pub web_dir: PathBuf,
    pub geo_store: Arc<GeoTileProvider>,
    pub live_hub: Arc<LiveSkyHub>,
    pub availability_cache: Arc<web::AvailabilityCache>,
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = term.recv() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let s = Settings::parse();
    let store = ClickHouseStore::new(ClickHouseConfig {
        url: s.clickhouse_url,
        database: s.clickhouse_db,
        user: s.clickhouse_user,
        password: s.clickhouse_password,
    });
    if let Err(e) = store.ensure_investigations_table().await {
        tracing::warn!("could not ensure trajectory_investigations table on startup: {e:#}");
    }
    if let Err(e) = store.ensure_flow_table().await {
        tracing::warn!("could not ensure flow_cells_hourly table on startup: {e:#}");
    }

    let t_geo = std::time::Instant::now();
    let geo_store = match GeoTileProvider::open_auto(&s.geo_dir, 256) {
        Ok(prov) => {
            let sum = prov.summary();
            info!(
                "opened geo tile provider ({}) in {:.2}ms: {} features (reg={} loc={} apt={} tiles, {:.1} MB on disk)",
                sum.storage_mode,
                t_geo.elapsed().as_secs_f64() * 1000.0,
                sum.total_features,
                sum.regional_tiles,
                sum.local_tiles,
                sum.airport_tiles,
                sum.disk_bytes as f64 / (1024.0 * 1024.0),
            );
            prov
        }
        Err(e) => {
            tracing::warn!(
                "failed to open geo tile provider from {}: {e:#}; continuing with empty geo layer",
                s.geo_dir.display()
            );
            GeoTileProvider::Memory(fs_core::geo_layers::GeoTileStore::new())
        }
    };

    let live_hub = LiveSkyHub::new(
        s.live_provider,
        s.live_poll_ms,
        s.readsb_url,
        s.adsblol_url,
        s.live_replay_path,
        s.profiles_path,
    );

    let app = AppState {
        store,
        web_dir: s.web_dir,
        geo_store: Arc::new(geo_store),
        live_hub,
        availability_cache: Arc::new(web::AvailabilityCache::new()),
    };
    let router = web::router(app).await?;
    let listener = tokio::net::TcpListener::bind(s.bind).await?;
    let addr = listener.local_addr()?;
    info!("fs-server listening on http://{addr}");

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}
