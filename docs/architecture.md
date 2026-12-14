# Proposed architecture

Status: initial design; schemas and interfaces below are proposals, not implemented contracts. The selected stack and reference project hierarchy are defined in [technology.md](technology.md).

## 1. Source data

Historical aircraft traces are the primary input. Start with one complete UTC day from the ADSB.lol historical archive, discover the actual release assets and inspect representative records before writing the parser.

Candidate archives:

- https://github.com/adsblol/globe_history_2023
- https://github.com/adsblol/globe_history_2024
- https://github.com/adsblol/globe_history_2025
- https://github.com/adsblol/globe_history_2026

Use the source's published format and licensing documentation. Do not assume that daily archive boundaries exactly match observation timestamps or that every flight is fully captured. Track archive date, source URL, checksum where available, parser version and observed timestamp range.

Airport references: https://ourairports.com/data/ (airports.csv and optional runways.csv). Verify dataset version and terms. Airport identifiers may change or be absent; retain the provider's stable record ID.

## 2. Ingestion

Download or stream one archive at a time; safely unpack nested compressed records, validate input, normalize units and insert bounded batches. Reject unsafe archive paths and malformed records. Preserve unknown altitude and ground-state values rather than converting them to zero.

Maintain an import manifest with source identity, checksum where available, status, counts, timestamp range and errors. Establish a reproducible deduplication strategy and test retry behavior; MergeTree does not automatically guarantee uniqueness. Only remove the downloaded archive after successful validation. Keep enough free space for temporary files and background merges.

## 3. Logical data model

### track_points

Canonical aircraft observations. Candidate columns:

| Field | Candidate representation |
| --- | --- |
| observed_at | DateTime64 with explicit UTC timezone |
| aircraft_id | Normalized source identifier, including non-ICAO cases |
| latitude_e6, longitude_e6 | Int32 scaled degrees |
| barometric_altitude_ft | Nullable Int32 |
| geometric_altitude_ft | Nullable Int32 |
| on_ground | Nullable Bool |
| ground_speed_kt | Nullable Float32 |
| track_deg | Nullable Float32 |
| vertical_rate_fpm | Nullable Int32 |
| callsign | Optional string |
| source_id | Reference to source provenance |

Choose actual physical types after inspecting source precision and cardinality. Keep observed and inferred values distinguishable. Aircraft metadata can move to a separate table if this improves compression.

### airports

Provider ID, ICAO, IATA, name, municipality, country, latitude, longitude, elevation and airport type. Retain nulls for unavailable codes and coordinates. Airport records are lookup anchors, not proof of aircraft movements.

### runways (optional)

Airport ID, runway end identifiers and coordinates, length, width, heading and surface if available. Draw simple line segments when coordinates are present; do not fabricate runway geometry from incomplete records.

### flight_segments (derived)

Internal segment ID, aircraft ID, callsign, start/end timestamps, observed extent, optional inferred origin/destination and inference quality. Segmenting a continuous aircraft trace is a separate processing step. Aircraft ID and callsign alone do not identify a unique flight.

Split at validated temporal gaps and incompatible transitions. Handle cross-midnight continuation when adjacent data exists. Preserve partial segments instead of guessing endpoints.

## 4. ClickHouse physical design

The implementation agent owns the initial DDL and subsequent tuning after inspecting real source records. The logical model above is guidance, not a mandated physical schema. Preserve data correctness while choosing and benchmarking types, keys, codecs, partitioning and secondary access paths.

Use MergeTree-family tables initially. Benchmark a time-first sort key against a spatial/time key, such as a derived H3 or Morton cell plus time and aircraft ID. Evaluate a separate projection or derived table for aircraft/segment-ordered lookups only when measurements justify the storage overhead.

Candidate partitioning: monthly observation time partitions. Compare appropriate alternatives with actual import and query workloads. Spatial cell filters should narrow candidate rows, followed by exact geographic filtering. Handle antimeridian and polar cases.

Test ZSTD and suitable Delta/DoubleDelta codecs against baseline compression rather than assuming savings. Compare bytes per observation, query read volume, insert throughput, CPU and peak storage. Preserve enough accuracy for the intended spatial representation.

## 5. Query contracts

The backend should expose these logical operations; HTTP paths and serialization are not fixed:

| Operation | Input | Result |
| --- | --- | --- |
| Airport search | Text, limit | Matching airport references |
| Availability | Date range | Imported observation coverage |
| Regional tracks | Center/radius or bbox, UTC interval, altitude filters, detail level | Ordered, grouped trajectory segments |
| Segment detail | Internal segment ID | Available observations and metadata |
| Flow field | Spatial bounds, time interval, resolution, direction filters | Sparse cells with density and directional statistics |

Use half-open UTC intervals. Bound responses and support cancellation of obsolete requests during rapid controller interaction. Preserve segment boundaries when clipping or simplifying. Fetch adjacent boundary points where needed to interpolate a valid segment; never bridge unsupported gaps.

Initial queries should support 10, 25, 50 and 100 km radii and intervals ranging from minutes to a full day. Global overview queries should use aggregated representations, not return all raw observations.

## 6. Geospatial rendering

Convert WGS84 positions to Earth-centered coordinates (ECEF), then to a local east-north-up (ENU) frame anchored at the observer or airport. Use double precision for geodetic transformations and local/rebased coordinates for GPU rendering. At larger scales, preserve Earth curvature.

Barometric altitude is not the same as geometric height above the ground. Where geometric altitude and reference conversion are unavailable, label the approximation. Do not force observed aircraft onto the airport elevation or runway endpoints.

## 7. Multiresolution data

Begin with raw paths and rendering-side simplification. Later, evaluate derived levels of detail:

- Geometry-preserving trajectory simplification, retaining turns, altitude changes and gap boundaries.
- Sparse spatial cells (H3 or another grid) plus altitude bands and temporal buckets.
- Directional bins with occupancy, passage counts and speed/vector statistics.

Distinguish sample count from aircraft count and traffic flux. Sampling rates vary by source and coverage; normalize statistics appropriately. Opposing directions must remain separate rather than cancel in a mean vector. Validate derived representations against raw observations.

## 8. Deployment and security

Initial development can use a local ClickHouse instance on Linux. Keep database credentials outside version control; the viewer should access a bounded query service rather than expose ClickHouse credentials. Use Rust with Laravel Rust, Axum and Tokio for the service and a dedicated ClickHouse data access layer. Laravel Rust does not list ClickHouse as a supported native model/migration database; do not introduce a second database merely to satisfy the framework. Serve the A-Frame/Three.js/WebXR browser client from the same application where practical, following Machina Visualis and VRiemann. Serve assets locally and use a trusted HTTPS origin for WebXR on headsets. Packaging, exact dependency versions and the wire encoding remain open decisions.

Source archives, databases and bulk generated files are external to Git. Preserve dataset provenance and applicable licensing obligations; do not redistribute source data under CC0 merely because the repository uses that license.
