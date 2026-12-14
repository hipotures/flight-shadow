//! Dedicated ClickHouse data access layer for FlightShadow.

pub mod flow;
pub mod investigations;
pub mod queries;
pub mod rows;
pub mod schema;

use clickhouse::Client;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Optional benchmark correlation context scoped per HTTP request via Tokio task-local storage.
#[derive(Debug, Clone)]
pub struct BenchmarkContext {
    pub run_id: String,
    pub scenario: String,
    pub commit: String,
}

tokio::task_local! {
    static BENCHMARK_CTX: BenchmarkContext;
}

/// Run an async future with a validated benchmark correlation context attached to all
/// ClickHouse queries executed inside that request task.
pub async fn scope_benchmark_context<F, T>(ctx: BenchmarkContext, fut: F) -> T
where
    F: std::future::Future<Output = T>,
{
    BENCHMARK_CTX.scope(ctx, fut).await
}

/// Read the active benchmark context for the current Tokio task, if any.
pub fn current_benchmark_context() -> Option<BenchmarkContext> {
    BENCHMARK_CTX.try_with(|c| c.clone()).ok()
}

/// Generate a collision-free, time-ordered identifier for HTTP requests and ClickHouse queries.
pub fn next_id(prefix: &str) -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("{prefix}-{ms:x}-{pid:x}-{seq:06x}")
}

/// Application-level metadata attached to ClickHouse queries via `query_id` and JSON `log_comment`.
#[derive(Debug, Clone)]
pub struct QueryTag {
    pub category: String,
    pub request_id: String,
    pub endpoint: String,
    pub detail: String,
}

impl QueryTag {
    pub fn new(
        category: impl Into<String>,
        request_id: impl Into<String>,
        endpoint: impl Into<String>,
    ) -> Self {
        Self {
            category: category.into(),
            request_id: request_id.into(),
            endpoint: endpoint.into(),
            detail: String::new(),
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }

    /// Encode this tag as a compact JSON string for ClickHouse `log_comment`.
    /// Automatically attaches `benchmark_run` and `benchmark_scenario` when running inside
    /// an HTTP request carrying validated `X-Benchmark-Run` / `X-Benchmark-Scenario` headers.
    pub fn to_log_comment(&self) -> String {
        let mut obj = json!({
            "app": "flightshadow",
            "category": self.category,
            "request_id": self.request_id,
            "endpoint": self.endpoint,
            "detail": self.detail,
        });
        if let Some(bm) = current_benchmark_context()
            && let Some(map) = obj.as_object_mut()
        {
            if !bm.run_id.is_empty() {
                map.insert("benchmark_run".to_string(), json!(bm.run_id));
            }
            if !bm.scenario.is_empty() {
                map.insert("benchmark_scenario".to_string(), json!(bm.scenario));
            }
            if !bm.commit.is_empty() {
                map.insert("benchmark_commit".to_string(), json!(bm.commit));
            }
        }
        obj.to_string()
    }
}

/// Connection configuration for ClickHouse.
#[derive(Debug, Clone)]
pub struct ClickHouseConfig {
    pub url: String,
    pub database: String,
    pub user: String,
    pub password: String,
}

impl Default for ClickHouseConfig {
    fn default() -> Self {
        Self {
            url: "http://127.0.0.1:8123".to_string(),
            database: "flightshadow".to_string(),
            user: "flightshadow".to_string(),
            password: String::new(),
        }
    }
}

/// High-level ClickHouse repository handle.
#[derive(Clone)]
pub struct ClickHouseStore {
    client: Client,
    config: ClickHouseConfig,
}

impl ClickHouseStore {
    pub fn new(config: ClickHouseConfig) -> Self {
        let mut client = Client::default()
            .with_url(&config.url)
            .with_database(&config.database)
            .with_user(&config.user);
        if !config.password.is_empty() {
            client = client.with_password(&config.password);
        }
        Self { client, config }
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub fn config(&self) -> &ClickHouseConfig {
        &self.config
    }

    /// Clone the underlying ClickHouse client with a unique `query_id` and structured `log_comment`.
    pub fn tagged_client(&self, tag: Option<&QueryTag>, default_category: &str) -> (Client, String) {
        let query_id = match tag {
            Some(t) => format!("fs-{}-{}", t.category, next_id("q")),
            None => format!("fs-{default_category}-{}", next_id("q")),
        };
        let comment = match tag {
            Some(t) => t.to_log_comment(),
            None => QueryTag::new(default_category, "internal", "internal").to_log_comment(),
        };
        let client = self
            .client
            .clone()
            .with_setting("query_id", &query_id)
            .with_setting("log_comment", &comment);
        (client, query_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_tag_serializes_valid_json_and_unique_ids() {
        let id1 = next_id("req");
        let id2 = next_id("req");
        assert_ne!(id1, id2);
        assert!(id1.starts_with("req-"));

        let tag = QueryTag::new("tracks_regional_bin", &id1, "/api/v1/tracks/regional.bin")
            .with_detail("r=50km,w=3600s");
        let parsed: serde_json::Value = serde_json::from_str(&tag.to_log_comment()).unwrap();
        assert_eq!(parsed["app"], "flightshadow");
        assert_eq!(parsed["category"], "tracks_regional_bin");
        assert_eq!(parsed["request_id"], id1);
        assert_eq!(parsed["endpoint"], "/api/v1/tracks/regional.bin");
        assert_eq!(parsed["detail"], "r=50km,w=3600s");
    }
}
