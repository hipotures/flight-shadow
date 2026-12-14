//! FlightShadow streaming data importer and ClickHouse administration CLI.

mod multi_reader;

use anyhow::{Context, Result};
use chrono::Utc;
use clap::{Parser, Subcommand};
use flate2::read::GzDecoder;
use fs_clickhouse::rows::ImportManifestRow;
use fs_clickhouse::{ClickHouseConfig, ClickHouseStore};
use fs_core::PARSER_VERSION;
use fs_core::airports::{parse_airports_csv, parse_runways_csv};
use fs_core::geo::deterministic_source_id;
use fs_core::readsb::{AircraftMetadata, TrackPoint, parse_trace_json};
use multi_reader::{MultiFileReader, is_valid_trace_entry_path, sha256_files};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tar::Archive;
use tracing::{info, warn};

#[derive(Parser)]
#[command(name = "fs-ingest", about = "FlightShadow ADS-B & airport data importer")]
struct Cli {
    #[arg(long, env = "CLICKHOUSE_URL", default_value = "http://127.0.0.1:8123")]
    clickhouse_url: String,
    #[arg(long, env = "CLICKHOUSE_DB", default_value = "flightshadow")]
    clickhouse_db: String,
    #[arg(long, env = "CLICKHOUSE_USER", default_value = "flightshadow")]
    clickhouse_user: String,
    #[arg(long, env = "CLICKHOUSE_PASSWORD", default_value = "")]
    clickhouse_password: String,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Initialize ClickHouse database and tables.
    InitSchema,
    /// Import OurAirports airports.csv and runways.csv.
    ImportAirports {
        #[arg(long)]
        airports_csv: PathBuf,
        #[arg(long)]
        runways_csv: PathBuf,
        #[arg(long, default_value = "https://ourairports.com/data/")]
        source_url: String,
    },
    /// Stream-import one ADSB.lol split tar archive directly into ClickHouse.
    ImportAdsb {
        #[arg(long)]
        import_id: String,
        #[arg(long, default_value = "")]
        source_url: String,
        #[arg(long, default_value_t = 1_000_000)]
        batch_size: usize,
        #[arg(long, default_value_t = false)]
        force: bool,
        /// Optional limit on number of trace files to process (for small smoke tests).
        #[arg(long)]
        max_files: Option<u64>,
        /// One or more archive part files in order (e.g. .tar.aa .tar.ab).
        #[arg(required = true)]
        parts: Vec<PathBuf>,
    },
    /// Backfill `daily_coverage_by_source` for all completed ADS-B imports without reimporting.
    BackfillCoverage,
    /// Backfill `flow_cells_hourly` and `flow_daily_r4` multiresolution flow aggregates for all completed ADS-B imports.
    BackfillFlow {
        /// Rebuild only `flow_daily_r4` from existing `flow_cells_hourly` without rescanning `track_points`.
        #[arg(long, default_value_t = false)]
        daily_only: bool,
        /// Background aggregation threads (M4.1 validated default: 2).
        #[arg(long, default_value_t = 2)]
        rebuild_threads: u32,
        /// External GROUP BY spill threshold in MiB (M4.1 validated default: 500).
        #[arg(long, default_value_t = 500)]
        spill_mib: u64,
    },
    /// Publish a compacted, approved-source monthly R4 snapshot (e.g. --month 2026-12).
    PublishMonthlyFlow {
        #[arg(long)]
        month: String,
        #[arg(long, default_value_t = 2)]
        rebuild_threads: u32,
        #[arg(long, default_value_t = 500)]
        spill_mib: u64,
    },
    /// Show storage statistics and available UTC dates.
    Stats,
}

fn read_vm_hwm_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            let num = rest.split_whitespace().next()?;
            return num.parse::<u64>().ok();
        }
    }
    None
}

async fn insert_batch_with_retry(
    store: &ClickHouseStore,
    points: &[TrackPoint],
) -> Result<()> {
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        match store.insert_track_points_batch(points).await {
            Ok(()) => return Ok(()),
            Err(e) if attempt < 4 => {
                warn!("track_points batch insert attempt {attempt} failed: {e:#}; retrying...");
                tokio::time::sleep(Duration::from_secs(attempt as u64 * 2)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let store = ClickHouseStore::new(ClickHouseConfig {
        url: cli.clickhouse_url,
        database: cli.clickhouse_db,
        user: cli.clickhouse_user,
        password: cli.clickhouse_password,
    });

    match cli.command {
        Command::InitSchema => {
            store.ensure_schema().await?;
            let ver = store.server_version().await?;
            info!("Initialized ClickHouse schema on server version {ver}");
        }
        Command::ImportAirports {
            airports_csv,
            runways_csv,
            source_url,
        } => {
            store.ensure_schema().await?;
            let started_at = Utc::now().timestamp_millis();
            let t0 = Instant::now();
            let (checksum, total_bytes) =
                sha256_files(&[airports_csv.clone(), runways_csv.clone()])?;

            let (airports, airports_rejected) =
                parse_airports_csv(File::open(&airports_csv).context("open airports.csv")?)?;
            let (runways, runways_rejected) =
                parse_runways_csv(File::open(&runways_csv).context("open runways.csv")?)?;

            store.replace_airports(&airports).await?;
            store.replace_runways(&runways).await?;

            let elapsed = t0.elapsed();
            let import_id = format!("ourairports-{}", &checksum[..12]);
            let manifest = ImportManifestRow {
                import_id: import_id.clone(),
                source_id: deterministic_source_id(&import_id),
                source_kind: "ourairports".to_string(),
                source_url,
                checksum_sha256: checksum.clone(),
                parser_version: "ourairports-csv-v1".to_string(),
                status: "completed".to_string(),
                files_processed: 2,
                points_parsed: (airports.len() + runways.len()) as u64
                    + airports_rejected
                    + runways_rejected,
                points_accepted: (airports.len() + runways.len()) as u64,
                points_rejected: airports_rejected + runways_rejected,
                points_duplicate: 0,
                min_observed_at: None,
                max_observed_at: None,
                started_at,
                completed_at: Some(Utc::now().timestamp_millis()),
                error_message: None,
            };
            store.record_manifest(&manifest).await?;

            let summary = serde_json::json!({
                "import_id": import_id,
                "checksum_sha256": checksum,
                "bytes": total_bytes,
                "airports_accepted": airports.len(),
                "airports_rejected": airports_rejected,
                "runways_accepted": runways.len(),
                "runways_rejected": runways_rejected,
                "elapsed_sec": elapsed.as_secs_f64(),
            });
            println!("{}", serde_json::to_string_pretty(&summary)?);
        }
        Command::ImportAdsb {
            import_id,
            source_url,
            batch_size,
            force,
            max_files,
            parts,
        } => {
            store.ensure_schema().await?;
            let t0 = Instant::now();
            let started_at = Utc::now().timestamp_millis();

            info!("Computing SHA-256 across {} archive part(s)...", parts.len());
            let (checksum_sha256, downloaded_bytes) = sha256_files(&parts)?;
            let source_id = deterministic_source_id(&import_id);
            info!(
                "Archive checksum={checksum_sha256} size={downloaded_bytes}B source_id={source_id}"
            );

            if !force
                && let Some(prev) = store
                    .find_completed_import(&import_id, &checksum_sha256, PARSER_VERSION)
                    .await?
            {
                info!(
                    "Import '{import_id}' already completed (accepted={} rows); skipping idempotently.",
                    prev.points_accepted
                );
                let summary = serde_json::json!({
                    "import_id": import_id,
                    "status": "skipped_idempotent",
                    "source_id": source_id,
                    "checksum_sha256": checksum_sha256,
                    "previous_points_accepted": prev.points_accepted,
                    "previous_points_rejected": prev.points_rejected,
                    "previous_points_duplicate": prev.points_duplicate,
                });
                println!("{}", serde_json::to_string_pretty(&summary)?);
                return Ok(());
            }

            // Clean any prior partial or forced data for this source_id so reruns are idempotent.
            info!("Clearing any prior data for source_id={source_id}...");
            store.delete_source_data(source_id).await?;

            let running_manifest = ImportManifestRow {
                import_id: import_id.clone(),
                source_id,
                source_kind: "adsb_trace_archive".to_string(),
                source_url: source_url.clone(),
                checksum_sha256: checksum_sha256.clone(),
                parser_version: PARSER_VERSION.to_string(),
                status: "running".to_string(),
                files_processed: 0,
                points_parsed: 0,
                points_accepted: 0,
                points_rejected: 0,
                points_duplicate: 0,
                min_observed_at: None,
                max_observed_at: None,
                started_at,
                completed_at: None,
                error_message: None,
            };
            store.record_manifest(&running_manifest).await?;

            let mut files_processed = 0u64;
            let mut files_failed = 0u64;
            let mut points_parsed = 0u64;
            let mut points_accepted = 0u64;
            let mut points_rejected = 0u64;
            let mut points_duplicate = 0u64;
            let mut min_obs: Option<i64> = None;
            let mut max_obs: Option<i64> = None;

            let mut point_batch: Vec<TrackPoint> = Vec::with_capacity(batch_size + 16_384);
            let mut meta_batch: Vec<AircraftMetadata> = Vec::with_capacity(4096);
            let mut raw_buf: Vec<u8> = Vec::with_capacity(256 * 1024);
            let mut dec_buf: Vec<u8> = Vec::with_capacity(1024 * 1024);

            let reader = MultiFileReader::open(parts)?;
            let mut archive = Archive::new(reader);
            let mut last_log = Instant::now();

            let import_res: Result<()> = async {
                let entries = archive.entries().context("read tar entries")?;
                for entry_res in entries {
                    let mut entry = entry_res.context("read tar entry header")?;
                    if !entry.header().entry_type().is_file() {
                        continue;
                    }
                    let path = entry.path().context("read tar entry path")?.into_owned();
                    if !is_valid_trace_entry_path(&path) {
                        continue;
                    }

                    raw_buf.clear();
                    entry
                        .read_to_end(&mut raw_buf)
                        .with_context(|| format!("read tar entry {}", path.display()))?;

                    let json_bytes: &[u8] = if raw_buf.len() >= 2 && raw_buf[0] == 0x1f && raw_buf[1] == 0x8b {
                        dec_buf.clear();
                        let mut gz = GzDecoder::new(&raw_buf[..]);
                        if let Err(e) = gz.read_to_end(&mut dec_buf) {
                            files_failed += 1;
                            warn!("gzip decode failed for {}: {e}", path.display());
                            continue;
                        }
                        &dec_buf
                    } else {
                        &raw_buf
                    };

                    match parse_trace_json(json_bytes, source_id) {
                        Ok(parsed) => {
                            files_processed += 1;
                            points_parsed += parsed.parsed_count;
                            points_accepted += parsed.accepted_count;
                            points_rejected += parsed.rejected_count;
                            points_duplicate += parsed.duplicate_count;

                            if let Some(meta) = parsed.metadata {
                                min_obs = Some(match min_obs {
                                    Some(cur) => cur.min(meta.first_observed_at_ms),
                                    None => meta.first_observed_at_ms,
                                });
                                max_obs = Some(match max_obs {
                                    Some(cur) => cur.max(meta.last_observed_at_ms),
                                    None => meta.last_observed_at_ms,
                                });
                                meta_batch.push(meta);
                            }

                            point_batch.extend(parsed.points);
                        }
                        Err(e) => {
                            files_failed += 1;
                            warn!("parse failed for {}: {e:#}", path.display());
                        }
                    }

                    if point_batch.len() >= batch_size {
                        insert_batch_with_retry(&store, &point_batch).await?;
                        point_batch.clear();
                    }
                    if meta_batch.len() >= 4000 {
                        store.insert_aircraft_metadata_batch(&meta_batch).await?;
                        meta_batch.clear();
                    }

                    if last_log.elapsed() >= Duration::from_secs(10) {
                        let secs = t0.elapsed().as_secs_f64();
                        let rate = (points_accepted as f64) / secs.max(0.001);
                        info!(
                            "Progress: files={files_processed} accepted={points_accepted} dup={points_duplicate} rej={points_rejected} rate={rate:.0} rows/s"
                        );
                        last_log = Instant::now();
                    }

                    if let Some(limit) = max_files
                        && files_processed >= limit
                    {
                        break;
                    }
                }

                if !point_batch.is_empty() {
                    insert_batch_with_retry(&store, &point_batch).await?;
                    point_batch.clear();
                }
                if !meta_batch.is_empty() {
                    store.insert_aircraft_metadata_batch(&meta_batch).await?;
                    meta_batch.clear();
                }
                Ok(())
            }
            .await;

            let elapsed = t0.elapsed();
            let peak_rss_kib = read_vm_hwm_kib();

            match import_res {
                Ok(()) => {
                    info!("Updating daily_coverage_by_source for source_id={source_id}...");
                    store.rebuild_daily_coverage_for_source(source_id).await?;
                    info!("Updating flow_cells_hourly for source_id={source_id}...");
                    store.rebuild_flow_cells_for_source(source_id).await?;

                    let completed_manifest = ImportManifestRow {
                        import_id: import_id.clone(),
                        source_id,
                        source_kind: "adsb_trace_archive".to_string(),
                        source_url,
                        checksum_sha256: checksum_sha256.clone(),
                        parser_version: PARSER_VERSION.to_string(),
                        status: "completed".to_string(),
                        files_processed,
                        points_parsed,
                        points_accepted,
                        points_rejected,
                        points_duplicate,
                        min_observed_at: min_obs,
                        max_observed_at: max_obs,
                        started_at,
                        completed_at: Some(Utc::now().timestamp_millis()),
                        error_message: None,
                    };
                    store.record_manifest(&completed_manifest).await?;

                    let rows_per_sec = (points_accepted as f64) / elapsed.as_secs_f64().max(0.001);
                    let summary = serde_json::json!({
                        "import_id": import_id,
                        "status": "completed",
                        "source_id": source_id,
                        "checksum_sha256": checksum_sha256,
                        "downloaded_bytes": downloaded_bytes,
                        "files_processed": files_processed,
                        "files_failed": files_failed,
                        "points_parsed": points_parsed,
                        "points_accepted": points_accepted,
                        "points_rejected": points_rejected,
                        "points_duplicate": points_duplicate,
                        "min_observed_at_ms": min_obs,
                        "max_observed_at_ms": max_obs,
                        "elapsed_sec": elapsed.as_secs_f64(),
                        "rows_per_sec": rows_per_sec,
                        "peak_rss_mib": peak_rss_kib.map(|k| k as f64 / 1024.0),
                    });
                    println!("{}", serde_json::to_string_pretty(&summary)?);
                }
                Err(e) => {
                    let failed_manifest = ImportManifestRow {
                        import_id: import_id.clone(),
                        source_id,
                        source_kind: "adsb_trace_archive".to_string(),
                        source_url,
                        checksum_sha256,
                        parser_version: PARSER_VERSION.to_string(),
                        status: "failed".to_string(),
                        files_processed,
                        points_parsed,
                        points_accepted,
                        points_rejected,
                        points_duplicate,
                        min_observed_at: min_obs,
                        max_observed_at: max_obs,
                        started_at,
                        completed_at: Some(Utc::now().timestamp_millis()),
                        error_message: Some(format!("{e:#}")),
                    };
                    let _ = store.record_manifest(&failed_manifest).await;
                    return Err(e);
                }
            }
        }
        Command::BackfillCoverage => {
            store.ensure_schema().await?;
            let t0 = Instant::now();
            let source_ids = store.backfill_daily_coverage_all_completed().await?;
            let days = store.get_daily_availability().await?;
            let summary = serde_json::json!({
                "status": "backfilled",
                "completed_source_ids": source_ids,
                "elapsed_sec": t0.elapsed().as_secs_f64(),
                "availability": days,
            });
            println!("{}", serde_json::to_string_pretty(&summary)?);
        }
        Command::BackfillFlow {
            daily_only,
            rebuild_threads,
            spill_mib,
        } => {
            store.ensure_schema().await?;
            let t0 = Instant::now();
            let profile = fs_clickhouse::flow::RebuildProfile {
                max_threads: rebuild_threads.max(1),
                max_bytes_before_external_group_by: spill_mib * 1024 * 1024,
            };
            let per_source = if daily_only {
                store.backfill_flow_daily_r4_all_completed(profile).await?
            } else {
                store
                    .backfill_flow_cells_all_completed_with_profile(profile)
                    .await?
            };
            let hourly_stats = store.table_storage_stats("flow_cells_hourly").await?;
            let daily_stats = store.table_storage_stats("flow_daily_r4").await?;
            let summary = serde_json::json!({
                "status": "backfilled",
                "daily_only": daily_only,
                "rebuild_threads": profile.max_threads,
                "spill_mib": spill_mib,
                "sources_processed": per_source.len(),
                "per_source_sec": per_source,
                "elapsed_sec": t0.elapsed().as_secs_f64(),
                "flow_cells_hourly": hourly_stats,
                "flow_daily_r4": daily_stats,
            });
            println!("{}", serde_json::to_string_pretty(&summary)?);
        }
        Command::PublishMonthlyFlow {
            month,
            rebuild_threads,
            spill_mib,
        } => {
            store.ensure_schema().await?;
            let profile = fs_clickhouse::flow::RebuildProfile {
                max_threads: rebuild_threads.max(1),
                max_bytes_before_external_group_by: spill_mib * 1024 * 1024,
            };
            let report = store.publish_monthly_r4_snapshot(&month, profile).await?;
            let stats = store.table_storage_stats("flow_monthly_r4_snapshot").await?;
            let summary = serde_json::json!({
                "status": "published",
                "snapshot": report,
                "flow_monthly_r4_snapshot": stats,
            });
            println!("{}", serde_json::to_string_pretty(&summary)?);
        }
        Command::Stats => {
            let ver = store.server_version().await?;
            let tp = store.table_storage_stats("track_points").await?;
            let am = store.table_storage_stats("aircraft_metadata").await?;
            let ap = store.table_storage_stats("airports").await?;
            let rw = store.table_storage_stats("runways").await?;
            let days = store.get_daily_availability().await?;
            let summary = serde_json::json!({
                "clickhouse_version": ver,
                "track_points": {
                    "total_rows": tp.total_rows,
                    "bytes_on_disk": tp.bytes_on_disk,
                    "compressed_bytes": tp.compressed_bytes,
                    "uncompressed_bytes": tp.uncompressed_bytes,
                    "active_parts": tp.active_parts,
                    "bytes_per_row": if tp.total_rows > 0 { tp.bytes_on_disk as f64 / tp.total_rows as f64 } else { 0.0 },
                },
                "aircraft_metadata": am,
                "airports": ap,
                "runways": rw,
                "availability": days,
            });
            println!("{}", serde_json::to_string_pretty(&summary)?);
        }
    }

    Ok(())
}
