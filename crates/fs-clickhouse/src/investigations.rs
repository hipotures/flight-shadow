//! Durable server-side store for flagged trajectory investigations (`trajectory_investigations`).
//! Kept strictly separate from raw ADS-B observations in `track_points`.

use crate::{ClickHouseStore, QueryTag, next_id};
use anyhow::{Context, Result, bail};
use clickhouse::Row;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const VALID_STATUSES: &[&str] = &["pending", "reviewed", "resolved", "dismissed"];
pub const VALID_CATEGORIES: &[&str] = &[
    "horizontal_jump",
    "vertical_anomaly",
    "ground_movement",
    "incorrect_connection",
    "missing_observations",
    "other",
];

pub const DDL_TRAJECTORY_INVESTIGATIONS: &str = r#"
CREATE TABLE IF NOT EXISTS trajectory_investigations (
    investigation_id String,
    created_at_ms Int64,
    updated_at_ms Int64,
    status LowCardinality(String),
    category LowCardinality(String),
    note String,
    analysis_notes String,
    aircraft_id String,
    registration Nullable(String),
    callsign Nullable(String),
    aircraft_type Nullable(String),
    segment_id String,
    segment_start_ms Int64,
    segment_end_ms Int64,
    source_ids Array(UInt32),
    dataset_day_utc String,
    playhead_ms Nullable(Int64),
    selected_ts_ms Nullable(Int64),
    selected_lat_deg Nullable(Float64),
    selected_lon_deg Nullable(Float64),
    anchor_icao String,
    radius_km Float64,
    window_start_ms Int64,
    window_end_ms Int64,
    exposure_sec Float64,
    requested_style LowCardinality(String),
    effective_style LowCardinality(String),
    quality_preset LowCardinality(String),
    vertical_scale Float64,
    app_commit String
)
ENGINE = ReplacingMergeTree(updated_at_ms)
ORDER BY (investigation_id)
"#;

#[derive(Debug, Clone, Row, Serialize, Deserialize)]
pub struct InvestigationRecord {
    pub investigation_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub status: String,
    pub category: String,
    pub note: String,
    pub analysis_notes: String,
    pub aircraft_id: String,
    pub registration: Option<String>,
    pub callsign: Option<String>,
    pub aircraft_type: Option<String>,
    pub segment_id: String,
    pub segment_start_ms: i64,
    pub segment_end_ms: i64,
    pub source_ids: Vec<u32>,
    pub dataset_day_utc: String,
    pub playhead_ms: Option<i64>,
    pub selected_ts_ms: Option<i64>,
    pub selected_lat_deg: Option<f64>,
    pub selected_lon_deg: Option<f64>,
    pub anchor_icao: String,
    pub radius_km: f64,
    pub window_start_ms: i64,
    pub window_end_ms: i64,
    pub exposure_sec: f64,
    pub requested_style: String,
    pub effective_style: String,
    pub quality_preset: String,
    pub vertical_scale: f64,
    pub app_commit: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateInvestigationInput {
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    pub aircraft_id: String,
    #[serde(default)]
    pub registration: Option<String>,
    #[serde(default)]
    pub callsign: Option<String>,
    #[serde(default)]
    pub aircraft_type: Option<String>,
    pub segment_id: String,
    pub segment_start_ms: i64,
    pub segment_end_ms: i64,
    #[serde(default)]
    pub source_ids: Vec<u32>,
    pub dataset_day_utc: String,
    #[serde(default)]
    pub playhead_ms: Option<i64>,
    #[serde(default)]
    pub selected_ts_ms: Option<i64>,
    #[serde(default)]
    pub selected_lat_deg: Option<f64>,
    #[serde(default)]
    pub selected_lon_deg: Option<f64>,
    pub anchor_icao: String,
    pub radius_km: f64,
    pub window_start_ms: i64,
    pub window_end_ms: i64,
    pub exposure_sec: f64,
    pub requested_style: String,
    pub effective_style: String,
    pub quality_preset: String,
    pub vertical_scale: f64,
    #[serde(default)]
    pub app_commit: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateInvestigationInput {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub analysis_notes: Option<String>,
}

fn now_utc_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sanitize_bounded(s: &str, max_len: usize) -> String {
    s.trim().chars().take(max_len).collect()
}

impl ClickHouseStore {
    pub async fn ensure_investigations_table(&self) -> Result<()> {
        self.client()
            .query(DDL_TRAJECTORY_INVESTIGATIONS)
            .execute()
            .await
            .context("ensure trajectory_investigations table")?;
        Ok(())
    }

    pub async fn create_investigation_tagged(
        &self,
        input: CreateInvestigationInput,
        tag: Option<&QueryTag>,
    ) -> Result<(InvestigationRecord, String)> {
        let aircraft_id = sanitize_bounded(&input.aircraft_id, 32);
        let segment_id = sanitize_bounded(&input.segment_id, 128);
        if aircraft_id.is_empty() || segment_id.is_empty() {
            bail!("aircraft_id and segment_id are required");
        }
        let category = input
            .category
            .as_deref()
            .unwrap_or("other")
            .trim()
            .to_lowercase();
        if !VALID_CATEGORIES.contains(&category.as_str()) {
            bail!("invalid investigation category '{category}'");
        }
        if input.source_ids.len() > 64 {
            bail!("too many source_ids (max 64)");
        }

        let now = now_utc_ms();
        let rec = InvestigationRecord {
            investigation_id: next_id("inv"),
            created_at_ms: now,
            updated_at_ms: now,
            status: "pending".to_string(),
            category,
            note: sanitize_bounded(input.note.as_deref().unwrap_or(""), 2000),
            analysis_notes: String::new(),
            aircraft_id,
            registration: input.registration.map(|s| sanitize_bounded(&s, 32)),
            callsign: input.callsign.map(|s| sanitize_bounded(&s, 32)),
            aircraft_type: input.aircraft_type.map(|s| sanitize_bounded(&s, 32)),
            segment_id,
            segment_start_ms: input.segment_start_ms,
            segment_end_ms: input.segment_end_ms,
            source_ids: input.source_ids,
            dataset_day_utc: sanitize_bounded(&input.dataset_day_utc, 16),
            playhead_ms: input.playhead_ms,
            selected_ts_ms: input.selected_ts_ms,
            selected_lat_deg: input.selected_lat_deg,
            selected_lon_deg: input.selected_lon_deg,
            anchor_icao: sanitize_bounded(&input.anchor_icao, 16),
            radius_km: input.radius_km.clamp(1.0, 2000.0),
            window_start_ms: input.window_start_ms,
            window_end_ms: input.window_end_ms,
            exposure_sec: input.exposure_sec.clamp(0.0, 86400.0 * 7.0),
            requested_style: sanitize_bounded(&input.requested_style, 32),
            effective_style: sanitize_bounded(&input.effective_style, 32),
            quality_preset: sanitize_bounded(&input.quality_preset, 32),
            vertical_scale: input.vertical_scale.clamp(0.1, 20.0),
            app_commit: sanitize_bounded(
                input.app_commit.as_deref().unwrap_or(env!("CARGO_PKG_VERSION")),
                64,
            ),
        };

        let (client, qid) = self.tagged_client(tag, "investigation_create");
        let mut insert = client
            .insert::<InvestigationRecord>("trajectory_investigations")
            .await
            .context("prepare investigation insert")?;
        insert.write(&rec).await.context("write investigation row")?;
        insert.end().await.context("commit investigation insert")?;
        Ok((rec, qid))
    }

    pub async fn list_investigations_tagged(
        &self,
        status: Option<&str>,
        limit: u32,
        tag: Option<&QueryTag>,
    ) -> Result<(Vec<InvestigationRecord>, String)> {
        let lim = limit.clamp(1, 500);
        let (client, qid) = self.tagged_client(tag, "investigation_list");
        let rows = if let Some(st) = status {
            if !VALID_STATUSES.contains(&st) {
                bail!("invalid status filter '{st}'");
            }
            client
                .query(
                    "SELECT ?fields FROM trajectory_investigations FINAL \
                     WHERE status = ? \
                     ORDER BY created_at_ms DESC \
                     LIMIT ?",
                )
                .bind(st)
                .bind(lim)
                .fetch_all::<InvestigationRecord>()
                .await
                .context("list investigations by status")?
        } else {
            client
                .query(
                    "SELECT ?fields FROM trajectory_investigations FINAL \
                     ORDER BY created_at_ms DESC \
                     LIMIT ?",
                )
                .bind(lim)
                .fetch_all::<InvestigationRecord>()
                .await
                .context("list all investigations")?
        };
        Ok((rows, qid))
    }

    pub async fn get_investigation_tagged(
        &self,
        id: &str,
        tag: Option<&QueryTag>,
    ) -> Result<(Option<InvestigationRecord>, String)> {
        let (client, qid) = self.tagged_client(tag, "investigation_get");
        let row = client
            .query(
                "SELECT ?fields FROM trajectory_investigations FINAL \
                 WHERE investigation_id = ? \
                 LIMIT 1",
            )
            .bind(id)
            .fetch_optional::<InvestigationRecord>()
            .await
            .context("get investigation by id")?;
        Ok((row, qid))
    }

    pub async fn update_investigation_tagged(
        &self,
        id: &str,
        patch: UpdateInvestigationInput,
        tag: Option<&QueryTag>,
    ) -> Result<(Option<InvestigationRecord>, String)> {
        let (existing_opt, _) = self.get_investigation_tagged(id, tag).await?;
        let Some(mut rec) = existing_opt else {
            return Ok((None, String::new()));
        };

        if let Some(st) = patch.status {
            let st_low = st.trim().to_lowercase();
            if !VALID_STATUSES.contains(&st_low.as_str()) {
                bail!("invalid status '{st_low}'");
            }
            rec.status = st_low;
        }
        if let Some(cat) = patch.category {
            let cat_low = cat.trim().to_lowercase();
            if !VALID_CATEGORIES.contains(&cat_low.as_str()) {
                bail!("invalid category '{cat_low}'");
            }
            rec.category = cat_low;
        }
        if let Some(note) = patch.note {
            rec.note = sanitize_bounded(&note, 2000);
        }
        if let Some(analysis) = patch.analysis_notes {
            rec.analysis_notes = sanitize_bounded(&analysis, 4000);
        }
        rec.updated_at_ms = now_utc_ms().max(rec.updated_at_ms + 1);

        let (client, qid) = self.tagged_client(tag, "investigation_update");
        let mut insert = client
            .insert::<InvestigationRecord>("trajectory_investigations")
            .await
            .context("prepare investigation update insert")?;
        insert.write(&rec).await.context("write updated investigation row")?;
        insert.end().await.context("commit investigation update")?;
        Ok((Some(rec), qid))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClickHouseConfig;

    #[tokio::test]
    async fn investigation_record_lifecycle_persists_and_updates() {
        let Ok(url) = std::env::var("CLICKHOUSE_TEST_URL") else {
            return;
        };
        let cfg = ClickHouseConfig {
            url,
            database: std::env::var("CLICKHOUSE_TEST_DB").unwrap_or_else(|_| "flightshadow".into()),
            user: std::env::var("CLICKHOUSE_USER").unwrap_or_else(|_| "flightshadow".into()),
            password: std::env::var("CLICKHOUSE_PASSWORD").unwrap_or_default(),
        };
        let store = ClickHouseStore::new(cfg);
        store.ensure_investigations_table().await.unwrap();

        let (created, _) = store
            .create_investigation_tagged(
                CreateInvestigationInput {
                    category: Some("horizontal_jump".into()),
                    note: Some("Test lateral spike near KJFK".into()),
                    aircraft_id: "a19d84".into(),
                    registration: Some("N203DS".into()),
                    callsign: Some("N203DS".into()),
                    aircraft_type: Some("C172".into()),
                    segment_id: "a19d84-1797078278800-1797088295200".into(),
                    segment_start_ms: 1797078278800,
                    segment_end_ms: 1797088295200,
                    source_ids: vec![1],
                    dataset_day_utc: "2026-12-12".into(),
                    playhead_ms: Some(1797080000000),
                    selected_ts_ms: Some(1797080000000),
                    selected_lat_deg: Some(40.6413),
                    selected_lon_deg: Some(-73.7781),
                    anchor_icao: "KJFK".into(),
                    radius_km: 500.0,
                    window_start_ms: 1797076800000,
                    window_end_ms: 1797080400000,
                    exposure_sec: 3600.0,
                    requested_style: "streams".into(),
                    effective_style: "streams".into(),
                    quality_preset: "auto".into(),
                    vertical_scale: 2.5,
                    app_commit: Some("m3.4-test".into()),
                },
                None,
            )
            .await
            .unwrap();

        assert_eq!(created.status, "pending");
        assert_eq!(created.category, "horizontal_jump");

        let (fetched, _) = store
            .get_investigation_tagged(&created.investigation_id, None)
            .await
            .unwrap();
        assert_eq!(fetched.unwrap().aircraft_id, "a19d84");

        let (updated, _) = store
            .update_investigation_tagged(
                &created.investigation_id,
                UpdateInvestigationInput {
                    status: Some("resolved".into()),
                    category: None,
                    note: None,
                    analysis_notes: Some("Confirmed missing baro altitude in archive".into()),
                },
                None,
            )
            .await
            .unwrap();
        let upd = updated.unwrap();
        assert_eq!(upd.status, "resolved");
        assert!(upd.analysis_notes.contains("Confirmed missing"));

        // Clean up test row so production pending queue stays clean
        let _ = store
            .client()
            .query("DELETE FROM trajectory_investigations WHERE investigation_id = ?")
            .bind(&created.investigation_id)
            .execute()
            .await;
    }
}
