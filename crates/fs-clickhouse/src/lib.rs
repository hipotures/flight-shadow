//! Dedicated ClickHouse data access layer for FlightShadow.

pub mod queries;
pub mod rows;
pub mod schema;

use clickhouse::Client;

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
}
