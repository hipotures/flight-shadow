# M0 & M1 Experiments, Benchmarks, and Architectural Decisions

This document records the empirical findings, benchmark measurements, rejected designs, and architectural decisions established during Milestones **M0** (one-day global data experiment) and **M1** (spatial and temporal query layer).

## 1. Test Environment

| Parameter | Measured Value |
| --- | --- |
| CPU | 4 vCPUs (AMD Ryzen 9 7950X3D, KVM) |
| RAM | 15 GiB total (14 GiB available, 0 swap) |
| Storage | `/dev/sdb` mounted at `/home/user` (98 GiB ext4, ~95 GiB free) |
| Temp / DB isolation | All archives, ClickHouse `data/` and `tmp_path` stored under `/home/user/flightshadow-data/` (never RAM-backed `/tmp` or small `/` root) |
| ClickHouse | `26.11.19.9` (official native build, UTC timezone, `max_server_memory_usage_to_ram_ratio = 0.6`, `mark_cache_size = 512 MiB`) |
| Rust toolchain | `rustc 1.100.1`, `cargo 1.100.1`, Rust edition `2024` |
| Key dependencies | `laravel-rust 0.3`, `axum 0.8`, `tokio 1`, `clickhouse 0.15` (LZ4 RowBinary), `h3o 0.11`, `flate2 1.1`, `tar 0.4`, `csv 1.4` |

## 2. Dataset Provenance & Source Format Inspection

### ADS-B Historical Traces (ADSB.lol)

- **Release**: [`v2026.12.12-planes-readsb-prod-0`](https://github.com/adsblol/globe_history_2026/releases/tag/v2026.12.12-planes-readsb-prod-0)
- **License**: Open Database License (ODbL 1.0) — external dataset, not covered by this repository's CC0 software license.
- **Assets**:
  - `v2026.12.12-planes-readsb-prod-0.tar.aa`: `2,000,000,000` bytes, SHA-256 `a7b2371fb281c4bbeb0ce41f39e924bce8c5bd41f2a78802ed6d21e570edc492`
  - `v2026.12.12-planes-readsb-prod-0.tar.ab`: `1,352,398,848` bytes, SHA-256 `fc731f77518b0a10cf2a1862f255b6997c730c43652c53e5b034e8a1575065f4`
  - **Total downloaded**: `3,352,398,848` bytes (~3.12 GiB), combined stream SHA-256 `da780f4afeda5de3a53cd3e5c02c93dcd3a800f05ca49a464077ec9640eda929`.

**Empirical format observations (from real archive inspection before DDL design):**

1. The archive is a split uncompressed tar containing `./heatmap/*.bin.ttf` (48 half-hour replay blobs, skipped by the trace importer) and `./traces/<2-hex-shard>/trace_full_<icao>.json`.
2. Each `trace_full_*.json` entry is **gzip-compressed (`0x1f 0x8b`) despite its `.json` filename**.
3. ~9.4% of aircraft identifiers are 7-character non-ICAO addresses prefixed with `~` (e.g., `~2a3b4c`), while standard ICAO addresses are 6 hex characters. `aircraft_id` is stored as lowercase `String`.
4. Each trace observation is a 14-element tuple with timestamps accurate to 10 ms (`DateTime64(3, 'UTC')`).
5. Altitude slot `[3]` contains integer feet (`-1012..69100`), the string `"ground"` (~11.2%), or `null` (~0.05%). Bit 3 of `flags` (`flags & 8`) indicates slot `[3]` holds geometric rather than barometric altitude; bit 2 (`flags & 4`) indicates vertical rate is geometric. Both distinctions are preserved explicitly in `baro_alt_ft`, `geom_alt_ft`, `on_ground`, and `flags`.
6. Intra-file duplicate timestamps occur in ~0.37% of observations (`338,130` of `91,860,185`). The parser deduplicates exact `(aircraft_id, observed_at_ms)` pairs deterministically, keeping the record with more non-null telemetry fields.
7. Daily archive boundaries are not strictly half-open: `7` observations in the `2026-12-12` archive fall at `2026-12-13T00:00:00.000Z`.

### Airport & Runway Reference Data (OurAirports)

- **Source**: `https://davidmegginson.github.io/ourairports-data/` (`airports.csv`, `runways.csv`, Public Domain).
- **Checksums**:
  - `airports.csv`: `accb930f25d580781f53ab931265ffbe532966599849dbf74aab7a80cdd89476` (86,529 rows, 0 rejected)
  - `runways.csv`: `550048b56a508e1cfde34a9dbd06ed09f7f1b62b60afb2b4a7ada269b076a5ce` (49,954 rows, 0 rejected)
- **Import wall time**: `0.45 s` total.

## 3. M0 Full-Day Streaming Ingestion Results

The importer (`fs-ingest import-adsb`) streams directly across `.tar.aa` + `.tar.ab` via `MultiFileReader` without extracting files to disk or using `/tmp`, inserting 250,000-row batches over LZ4-compressed ClickHouse `RowBinary`.

| Metric | Measured Value |
| --- | --- |
| Trace files processed | `65,212` (`0` failed) |
| Points parsed | `91,860,185` |
| Points accepted | `91,522,055` |
| Points duplicate (intra-file) | `338,130` |
| Points rejected | `0` |
| Observed UTC range | `2026-12-12T00:00:00.000Z` .. `2026-12-13T00:00:00.000Z` |
| Import wall time | `242.39 s` (4m 02s) |
| Sustained throughput | `377,578 rows/s` |
| Peak importer RSS (`VmHWM`) | `151.74 MiB` |
| Peak temporary disk usage | `0 bytes` (pure streaming) |
| Idempotent rerun check | Verified (`status = skipped_idempotent` in `1.6 s`, `0` rows added) |

## 4. M1 Schema & Query Benchmark Comparison

All six physical layouts were evaluated on the exact same `91,522,055`-row dataset (`OPTIMIZE TABLE ... FINAL`, 1 active part per table). Each query was executed 5 times: 1 cold run (`SYSTEM DROP MARK CACHE; SYSTEM DROP UNCOMPRESSED CACHE;`) followed by 4 warm runs. Exact result row counts were asserted identical across all six tables.

### Candidate Layouts

- `bench_lz4`: Time-first `ORDER BY (toStartOfHour(observed_at), aircraft_id, observed_at)`, default `LZ4` codec.
- `track_points` (M0 baseline): Time-first `ORDER BY (toStartOfHour(observed_at), aircraft_id, observed_at)`, `DoubleDelta`/`Delta` + `ZSTD(1)`.
- `bench_h3r4_zstd1`: Spatial-first `ORDER BY (h3_res4, toStartOfHour(observed_at), aircraft_id, observed_at)`, `DoubleDelta`/`Delta` + `ZSTD(1)`.
- `bench_h3r5_zstd1`: Spatial-first `ORDER BY (h3_res5, toStartOfHour(observed_at), aircraft_id, observed_at)`, `DoubleDelta`/`Delta` + `ZSTD(1)`.
- **`bench_h3r4_zstd3_bf` (Selected)**: Spatial-first `ORDER BY (h3_res4, toStartOfHour(observed_at), aircraft_id, observed_at)`, `DoubleDelta`/`Delta` + `ZSTD(3)`, plus `INDEX idx_aircraft aircraft_id TYPE bloom_filter(0.01) GRANULARITY 1`.
- `bench_h3r4_zstd3_proj`: Same as above, but with full `PROJECTION prj_by_aircraft (SELECT * ORDER BY aircraft_id, observed_at)` instead of a bloom filter.

### Storage Results (91,522,055 rows)

| Layout | Total Disk (MB) | Bytes / Row | Secondary Index (MB) | Projection (MB) | Compression vs Uncompressed (7.41 GB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `bench_lz4` | 1,457.7 | 15.93 | 0.0 | 0.0 | 5.09× |
| `track_points` (M0 baseline) | 1,257.5 | 13.74 | 0.0 | 0.0 | 5.90× |
| `bench_h3r4_zstd1` | 1,259.6 | 13.76 | 0.0 | 0.0 | 5.89× |
| `bench_h3r5_zstd1` | 1,302.6 | 14.23 | 0.0 | 0.0 | 5.69× |
| **`bench_h3r4_zstd3_bf` (Selected)** | **1,207.6** | **13.19** | **2.6** | **0.0** | **6.14×** |
| `bench_h3r4_zstd3_proj` | 2,611.2 | 28.53 | 0.0 | 1,406.2 | 2.84× |

### Query Latency & Read Volume (Cold / Warm Median ms, Read Rows)

Workload windows on `2026-12-12` UTC:
- **EPKK 25km 15m** (`12:00–12:15`): `900` result rows
- **EPKK 50km 1h** (`12:00–13:00`): `4,235` result rows
- **EPKK 100km 24h** (`00:00–24:00`): `123,785` result rows
- **EGLL 50km 1h** (`12:00–13:00`): `59,752` result rows
- **EGLL 50km 24h** (`00:00–24:00`): `867,421` result rows
- **Segment lookup** (`aircraft_id = '471dba'`, full day): `5,367` result rows

| Layout | EPKK 25km 15m | EPKK 50km 1h | EPKK 100km 24h | EGLL 50km 1h | EGLL 50km 24h | Segment Lookup |
| --- | --- | --- | --- | --- | --- | --- |
| `bench_lz4` | 22.3 / 8.0 ms (82k) | 25.4 / 9.5 ms (221k) | 308.9 / 81.6 ms (4.98M) | 59.2 / 28.6 ms (1.12M) | 392.1 / 220.3 ms (15.13M) | 11.7 / 14.9 ms (156k) |
| `track_points` (baseline) | 13.8 / 9.7 ms (82k) | 19.3 / 11.2 ms (221k) | 226.1 / 94.1 ms (4.98M) | 38.2 / 22.7 ms (1.12M) | 360.2 / 246.3 ms (15.12M) | 13.0 / 17.2 ms (156k) |
| `bench_h3r4_zstd1` | 22.9 / 5.5 ms (33k) | 10.9 / 7.6 ms (66k) | 20.6 / 16.1 ms (213k) | 26.8 / 16.7 ms (180k) | 54.8 / 45.8 ms (1.29M) | 289.6 / 27.8 ms (1.31M) |
| `bench_h3r5_zstd1` | 24.9 / 7.2 ms (66k) | 10.5 / 9.0 ms (106k) | 20.4 / 15.9 ms (205k) | 33.4 / 15.8 ms (401k) | 52.4 / 48.8 ms (1.07M) | 330.6 / 37.2 ms (1.81M) |
| **`bench_h3r4_zstd3_bf`** | **12.2 / 5.2 ms (33k)** | **9.3 / 7.0 ms (66k)** | **17.2 / 15.4 ms (213k)** | **14.9 / 14.8 ms (180k)** | **48.6 / 47.1 ms (1.29M)** | **37.0 / 34.6 ms (1.98M)** |
| `bench_h3r4_zstd3_proj` | 37.0 / 5.6 ms (33k) | 10.2 / 7.9 ms (66k) | 21.4 / 15.5 ms (213k) | 24.6 / 15.7 ms (180k) | 60.4 / 45.6 ms (1.29M) | 34.4 / 10.0 ms (16k) |

## 5. Decisions & Rejected Approaches

1. **Selected `h3_res4` spatial-first key over time-first and `h3_res5`**:
   - Switching from time-first to `ORDER BY (h3_res4, toStartOfHour(observed_at), aircraft_id, observed_at)` reduced EPKK 100 km / 24h read rows by **23.4×** (4.98M → 213k) and latency by **6.1×** (94.1 ms → 15.4 ms), and reduced EGLL 50 km / 24h read rows by **11.8×** (15.1M → 1.29M) and latency by **5.2×** (246.3 ms → 47.1 ms).
   - **Rejected `h3_res5`**: Finer cells increased disk usage (+3.4%) and caused more non-contiguous granule reads on 15m/1h windows (e.g., 401k vs 180k read rows for EGLL 50km 1h).
2. **Selected `bloom_filter(0.01)` skipping index on `aircraft_id` over full `SELECT *` projection**:
   - **Rejected `prj_by_aircraft` (`SELECT *`)**: Duplicated all columns, adding **1,406 MB/day (+117% storage)** (~513 GB/year).
   - `bloom_filter(0.01)` adds only **2.6 MB/day (0.2% overhead)** while cutting cold segment lookup latency by **7.8×** (289.6 ms → 37.0 ms).
3. **Selected `ZSTD(3)` with `DoubleDelta` on `observed_at` and `Delta` on `latitude_e6`/`longitude_e6`**:
   - Achieved **13.19 bytes/row** (1,207.6 MB/day), 17.2% smaller than `LZ4` and 4.1% smaller than `ZSTD(1)` with equal or faster query times.
4. **ClickHouse H3 & SQL dialect notes discovered during testing**:
   - ClickHouse `geoToH3(lat, lon, res)` uses `(lat, lon)` argument order (matching `h3o`), whereas `geoDistance(lon1, lat1, lon2, lat2)` uses `(lon, lat)`.
   - ClickHouse `SELECT ... AS observed_at` shadows the table column `observed_at` inside `WHERE`; query projections must use distinct aliases (`AS observed_at_ms`).
   - Diacritic-insensitive airport search uses `replaceAll(replaceRegexpAll(normalizeUTF8NFD(lowerUTF8(...)), '\\p{Mn}', ''), 'ł', 'l')` so ASCII queries like `"Krakow"` match `"Kraków John Paul II International Airport"`.
5. **Annual storage estimate (extrapolated from 1 winter UTC day)**:
   - Baseline: `1.21 GB/day × 365 ≈ 441 GB/year`.
   - Accounting for seasonal summer traffic (+25–35%), indexes, and ClickHouse background merge headroom, 1 full year of global raw observations is estimated at **~0.6–0.7 TB** net + merge headroom. This must be re-validated on a 1-week and 1-month import (M4) before committing to multi-year storage.

## 6. End-to-End API Validation (EPKK & EGLL)

Verified live against `fs-server` (Laravel Rust 0.3 + Axum 0.8 + Tokio) backed by the promoted `track_points` table:

- `GET /health/ready`: `1.7 ms` (`ClickHouse 26.11.19.9`)
- `GET /api/v1/airports/search?q=EPKK|KRK|Krakow|Kraków|LHR|Heathrow`: `16–36 ms`, exact top matches
- `GET /api/v1/airports/EPKK` & `/EGLL`: `7 ms`, full runway geometry returned
- `GET /api/v1/tracks/regional` EPKK 25 km / 15m: `14.7 ms` (`900` points, `11` segments)
- `GET /api/v1/tracks/regional` EPKK 50 km / 1h: `23.8 ms` (`4,235` points, `43` segments, monotonic timestamp ordering verified)
- `GET /api/v1/tracks/regional` EGLL 50 km / 1h: `221.2 ms` (`59,752` points, `416` segments, JSON serialized)
- `GET /api/v1/segments/471dba:1797077975490`: `51.0 ms` (warm), expands regional EPKK track (`304` points) to full `1,104`-point segment (`WZZ40`, `A21N`) extending `1,886.0 km` from EPKK with coverage boundary disclosure.

## 7. Known Limitations & Next Optimization Targets

- `GET /api/v1/availability` currently runs `GROUP BY day_utc` with `uniqExact(aircraft_id)` over `track_points` (~460 ms on 1 day). Once multi-week data is imported (M4), replace this with a lightweight `daily_coverage` `AggregatingMergeTree` materialized view.
- Raw JSON responses for very busy hubs (e.g., EGLL 50 km / 1h = 59.7k points) spend most of their ~220 ms wall time in JSON serialization; compact binary encoding (or column-oriented typed arrays) should be evaluated in M2 when wiring the WebXR client.
