//! ClickHouse physical DDL definitions.
//!
//! The initial `track_points` table uses a baseline time-first sort key with standard
//! Delta/DoubleDelta + ZSTD(1) codecs so M0 establishes a clean measurement baseline.
//! M1 benchmarks alternative sort keys (H3 res4 / res5 spatial-first), codecs, and
//! projections against this dataset before adopting the optimized physical layout.

/// Create the `flightshadow` database if it does not exist.
pub fn ddl_create_database(database: &str) -> String {
    format!("CREATE DATABASE IF NOT EXISTS {database}")
}

/// Optimized M1 `track_points` DDL selected via empirical benchmarks on 91.5M global observations:
/// - Spatial-first H3 resolution-4 + hourly time + aircraft sort key
/// - DoubleDelta/Delta + ZSTD(3) compression (13.19 bytes/row on disk)
/// - `bloom_filter(0.01)` skipping index on `aircraft_id` (0.2% overhead, 7.8x faster cold segment lookup)
pub const DDL_TRACK_POINTS: &str = r#"
CREATE TABLE IF NOT EXISTS track_points (
    observed_at DateTime64(3, 'UTC') CODEC(DoubleDelta, ZSTD(3)),
    aircraft_id String CODEC(ZSTD(3)),
    latitude_e6 Int32 CODEC(Delta, ZSTD(3)),
    longitude_e6 Int32 CODEC(Delta, ZSTD(3)),
    h3_res4 UInt64 CODEC(ZSTD(3)),
    h3_res5 UInt64 CODEC(ZSTD(3)),
    baro_alt_ft Nullable(Int32) CODEC(ZSTD(3)),
    geom_alt_ft Nullable(Int32) CODEC(ZSTD(3)),
    on_ground Nullable(UInt8) CODEC(ZSTD(3)),
    ground_speed_kt Nullable(Float32) CODEC(ZSTD(3)),
    track_deg Nullable(Float32) CODEC(ZSTD(3)),
    vertical_rate_fpm Nullable(Int32) CODEC(ZSTD(3)),
    flags UInt8 CODEC(ZSTD(3)),
    callsign LowCardinality(Nullable(String)) CODEC(ZSTD(3)),
    source_type LowCardinality(Nullable(String)) CODEC(ZSTD(3)),
    source_id UInt32 CODEC(ZSTD(3)),
    INDEX idx_aircraft aircraft_id TYPE bloom_filter(0.01) GRANULARITY 1,
    PROJECTION prj_aircraft_offset (SELECT _part_offset ORDER BY aircraft_id)
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(observed_at)
ORDER BY (h3_res4, toStartOfHour(observed_at), aircraft_id, observed_at)
SETTINGS index_granularity = 8192
"#;

pub const DDL_AIRCRAFT_METADATA: &str = r#"
CREATE TABLE IF NOT EXISTS aircraft_metadata (
    source_id UInt32,
    aircraft_id String,
    registration Nullable(String),
    aircraft_type LowCardinality(Nullable(String)),
    description Nullable(String),
    operator Nullable(String),
    year Nullable(String),
    db_flags Nullable(UInt32),
    point_count UInt32,
    first_observed_at DateTime64(3, 'UTC'),
    last_observed_at DateTime64(3, 'UTC')
)
ENGINE = MergeTree()
ORDER BY (aircraft_id, source_id)
"#;

pub const DDL_AIRPORTS: &str = r#"
CREATE TABLE IF NOT EXISTS airports (
    id Int32,
    ident String,
    airport_type LowCardinality(String),
    name String,
    latitude_deg Nullable(Float64),
    longitude_deg Nullable(Float64),
    elevation_ft Nullable(Int32),
    continent LowCardinality(Nullable(String)),
    iso_country LowCardinality(Nullable(String)),
    iso_region LowCardinality(Nullable(String)),
    municipality Nullable(String),
    scheduled_service UInt8,
    icao_code Nullable(String),
    iata_code Nullable(String),
    gps_code Nullable(String),
    local_code Nullable(String),
    keywords Nullable(String)
)
ENGINE = MergeTree()
ORDER BY (id)
"#;

pub const DDL_RUNWAYS: &str = r#"
CREATE TABLE IF NOT EXISTS runways (
    id Int32,
    airport_ref Int32,
    airport_ident String,
    length_ft Nullable(Int32),
    width_ft Nullable(Int32),
    surface LowCardinality(Nullable(String)),
    lighted UInt8,
    closed UInt8,
    le_ident Nullable(String),
    le_latitude_deg Nullable(Float64),
    le_longitude_deg Nullable(Float64),
    le_elevation_ft Nullable(Int32),
    le_heading_deg_t Nullable(Float32),
    he_ident Nullable(String),
    he_latitude_deg Nullable(Float64),
    he_longitude_deg Nullable(Float64),
    he_elevation_ft Nullable(Int32),
    he_heading_deg_t Nullable(Float32)
)
ENGINE = MergeTree()
ORDER BY (airport_ref, id)
"#;

pub const DDL_IMPORT_MANIFESTS: &str = r#"
CREATE TABLE IF NOT EXISTS import_manifests (
    import_id String,
    source_id UInt32,
    source_kind LowCardinality(String),
    source_url String,
    checksum_sha256 String,
    parser_version String,
    status LowCardinality(String),
    files_processed UInt64,
    points_parsed UInt64,
    points_accepted UInt64,
    points_rejected UInt64,
    points_duplicate UInt64,
    min_observed_at Nullable(DateTime64(3, 'UTC')),
    max_observed_at Nullable(DateTime64(3, 'UTC')),
    started_at DateTime64(3, 'UTC'),
    completed_at Nullable(DateTime64(3, 'UTC')),
    error_message Nullable(String)
)
ENGINE = MergeTree()
ORDER BY (import_id, started_at)
"#;

/// Compact per-(UTC day, source_id) aggregate-state coverage summary.
/// Replaces full-table scans of `track_points` on `/api/v1/availability` while preserving
/// exact observation counts, exact distinct aircraft counts across overlapping archives
/// (`uniqExactState` / `uniqExactMerge`), exact min/max timestamps, and clean per-source
/// deletion/reimport semantics.
pub const DDL_DAILY_COVERAGE_BY_SOURCE: &str = r#"
CREATE TABLE IF NOT EXISTS daily_coverage_by_source (
    day_utc Date,
    source_id UInt32,
    point_count SimpleAggregateFunction(sum, UInt64),
    aircraft_state AggregateFunction(uniqExact, String),
    min_observed_at SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    max_observed_at SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree()
ORDER BY (day_utc, source_id)
"#;

/// Multiresolution directional H3 flow summary table (M4).
///
/// Base resolution is H3 res 6 (~3.23 km edge, ~36.1 km^2 area) per UTC hour,
/// altitude band (`0..5`, `255` = invalid/missing airborne altitude), and 45-degree
/// directional octant (`0..7`, `8` = undirected/ground).
///
/// - Rolls up cleanly to H3 res 5 (`h3ToParent(h3_res6, 5)`) and H3 res 4 (`h3_res4`).
/// - Preserves opposing traffic directions in separate `dir_bin` rows (no vector cancellation).
/// - Distinguishes raw `observation_count`, distinct `aircraft_state` (`uniqState`), and
///   hourly `crossing_count` (`toUInt32(uniq(aircraft_id))` per hour+cell+band+direction)
///   so unequal ADS-B sampling rates never inflate measured traffic density.
/// - Rebuilt per `source_id` atomically on import/backfill for exact retry/delete semantics.
pub const DDL_FLOW_CELLS_HOURLY: &str = r#"
CREATE TABLE IF NOT EXISTS flow_cells_hourly (
    hour_utc DateTime('UTC') CODEC(DoubleDelta, ZSTD(3)),
    source_id UInt32 CODEC(ZSTD(3)),
    h3_res4 UInt64 CODEC(ZSTD(3)),
    h3_res6 UInt64 CODEC(ZSTD(3)),
    alt_band UInt8 CODEC(ZSTD(3)),
    dir_bin UInt8 CODEC(ZSTD(3)),
    observation_count UInt64 CODEC(ZSTD(3)),
    aircraft_state AggregateFunction(uniq, String) CODEC(ZSTD(3)),
    crossing_count UInt32 CODEC(ZSTD(3)),
    sum_lat Float64 CODEC(ZSTD(3)),
    sum_lon Float64 CODEC(ZSTD(3)),
    sum_alt_m Float64 CODEC(ZSTD(3)),
    alt_count UInt64 CODEC(ZSTD(3)),
    sum_sin Float64 CODEC(ZSTD(3)),
    sum_cos Float64 CODEC(ZSTD(3)),
    dir_count UInt64 CODEC(ZSTD(3)),
    sum_speed_kt Float64 CODEC(ZSTD(3)),
    speed_count UInt64 CODEC(ZSTD(3)),
    sum_vrate_fpm Float64 CODEC(ZSTD(3)),
    vrate_count UInt64 CODEC(ZSTD(3)),
    climb_obs UInt64 CODEC(ZSTD(3)),
    descent_obs UInt64 CODEC(ZSTD(3)),
    cruise_obs UInt64 CODEC(ZSTD(3)),
    ground_obs UInt64 CODEC(ZSTD(3))
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(hour_utc)
ORDER BY (h3_res4, hour_utc, h3_res6, alt_band, dir_bin, source_id)
SETTINGS index_granularity = 8192
"#;

/// Daily H3 resolution-4 directional flow aggregate table (M4.1).
///
/// Aggregates `flow_cells_hourly` to UTC day granularity per `source_id`, reducing 7-day
/// 500 km R4 scans from ~441 ms to ~94 ms (~206 MiB worldwide for 7 days, ~10.7 GiB/year).
/// Preserves `source_id`, `uniqMergeState(aircraft_state)` for exact multi-day distinct
/// aircraft rollups, and `sum(crossing_count)` for hourly passage counts.
pub const DDL_FLOW_DAILY_R4: &str = r#"
CREATE TABLE IF NOT EXISTS flow_daily_r4 (
    day_utc Date CODEC(DoubleDelta, ZSTD(3)),
    source_id UInt32 CODEC(ZSTD(3)),
    h3_res4 UInt64 CODEC(ZSTD(3)),
    alt_band UInt8 CODEC(ZSTD(3)),
    dir_bin UInt8 CODEC(ZSTD(3)),
    observation_count UInt64 CODEC(ZSTD(3)),
    aircraft_state AggregateFunction(uniq, String) CODEC(ZSTD(3)),
    crossing_count UInt64 CODEC(ZSTD(3)),
    sum_lat Float64 CODEC(ZSTD(3)),
    sum_lon Float64 CODEC(ZSTD(3)),
    sum_alt_m Float64 CODEC(ZSTD(3)),
    alt_count UInt64 CODEC(ZSTD(3)),
    sum_sin Float64 CODEC(ZSTD(3)),
    sum_cos Float64 CODEC(ZSTD(3)),
    dir_count UInt64 CODEC(ZSTD(3)),
    sum_speed_kt Float64 CODEC(ZSTD(3)),
    speed_count UInt64 CODEC(ZSTD(3)),
    sum_vrate_fpm Float64 CODEC(ZSTD(3)),
    vrate_count UInt64 CODEC(ZSTD(3)),
    climb_obs UInt64 CODEC(ZSTD(3)),
    descent_obs UInt64 CODEC(ZSTD(3)),
    cruise_obs UInt64 CODEC(ZSTD(3)),
    ground_obs UInt64 CODEC(ZSTD(3))
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(day_utc)
ORDER BY (h3_res4, day_utc, alt_band, dir_bin, source_id)
SETTINGS index_granularity = 8192
"#;

/// Published monthly approved-source H3 R4 snapshot table (M4.1).
///
/// Eliminates per-source row multiplication for multi-month/annual analytical queries by
/// compacting an immutable, manifest-approved set of `source_id`s per calendar month
/// under an explicit `revision`. Never used for arbitrary partial-month interactive windows;
/// source-level provenance remains in `flow_daily_r4` and `import_manifests`.
pub const DDL_FLOW_MONTHLY_R4_SNAPSHOT: &str = r#"
CREATE TABLE IF NOT EXISTS flow_monthly_r4_snapshot (
    month_utc Date CODEC(DoubleDelta, ZSTD(3)),
    revision UInt64 CODEC(ZSTD(3)),
    h3_res4 UInt64 CODEC(ZSTD(3)),
    alt_band UInt8 CODEC(ZSTD(3)),
    dir_bin UInt8 CODEC(ZSTD(3)),
    observation_count UInt64 CODEC(ZSTD(3)),
    aircraft_state AggregateFunction(uniq, String) CODEC(ZSTD(3)),
    crossing_count UInt64 CODEC(ZSTD(3)),
    sum_lat Float64 CODEC(ZSTD(3)),
    sum_lon Float64 CODEC(ZSTD(3)),
    sum_alt_m Float64 CODEC(ZSTD(3)),
    alt_count UInt64 CODEC(ZSTD(3)),
    sum_sin Float64 CODEC(ZSTD(3)),
    sum_cos Float64 CODEC(ZSTD(3)),
    dir_count UInt64 CODEC(ZSTD(3)),
    sum_speed_kt Float64 CODEC(ZSTD(3)),
    speed_count UInt64 CODEC(ZSTD(3)),
    sum_vrate_fpm Float64 CODEC(ZSTD(3)),
    vrate_count UInt64 CODEC(ZSTD(3)),
    climb_obs UInt64 CODEC(ZSTD(3)),
    descent_obs UInt64 CODEC(ZSTD(3)),
    cruise_obs UInt64 CODEC(ZSTD(3)),
    ground_obs UInt64 CODEC(ZSTD(3))
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(month_utc)
ORDER BY (h3_res4, month_utc, revision, alt_band, dir_bin)
SETTINGS index_granularity = 8192
"#;

/// Immutable manifest for published monthly R4 snapshots (M4.1).
/// Tracks the exact approved `source_id` set so late-arriving data, reimports, or source
/// deletions immediately invalidate a stale monthly snapshot revision until republished.
pub const DDL_FLOW_MONTHLY_MANIFESTS: &str = r#"
CREATE TABLE IF NOT EXISTS flow_monthly_manifests (
    month_utc Date,
    revision UInt64,
    status LowCardinality(String),
    approved_source_ids Array(UInt32),
    source_count UInt32,
    row_count UInt64,
    published_at DateTime64(3, 'UTC')
)
ENGINE = MergeTree()
ORDER BY (month_utc, revision)
"#;
