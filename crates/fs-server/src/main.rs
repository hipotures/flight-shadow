//! FlightShadow HTTP API server (Laravel Rust + Axum + Tokio + ClickHouse).

mod web;

use anyhow::Result;
use clap::Parser;
use fs_clickhouse::{ClickHouseConfig, ClickHouseStore};
use std::net::SocketAddr;
use std::path::PathBuf;
use tracing::info;

#[derive(Parser)]
#[command(name = "fs-server", about = "FlightShadow spatial & temporal query API server")]
struct Settings {
    #[arg(long, env = "FS_BIND", default_value = "127.0.0.1:8080")]
    bind: SocketAddr,
    #[arg(long, env = "FS_WEB_DIR", default_value = "./web")]
    web_dir: PathBuf,
    #[arg(long, env = "CLICKHOUSE_URL", default_value = "http://127.0.0.1:8123")]
    clickhouse_url: String,
    #[arg(long, env = "CLICKHOUSE_DB", default_value = "flightshadow")]
    clickhouse_db: String,
    #[arg(long, env = "CLICKHOUSE_USER", default_value = "flightshadow")]
    clickhouse_user: String,
    #[arg(long, env = "CLICKHOUSE_PASSWORD", default_value = "")]
    clickhouse_password: String,
}

#[derive(Clone)]
pub struct AppState {
    pub store: ClickHouseStore,
    pub web_dir: PathBuf,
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

    let app = AppState {
        store,
        web_dir: s.web_dir,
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
