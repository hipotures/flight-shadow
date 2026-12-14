<p align="left">
  <img src="web/assets/flightshadow.svg" alt="FlightShadow Radar Shadow icon" width="72" height="72">
</p>

# FlightShadow

**Every flight leaves a trace.**

Immersive 3D, VR, and Mixed Reality visualization of live and historical air traffic through space and time.

FlightShadow reveals the otherwise invisible geometry of air traffic. Explore recorded aircraft trajectories from the perspective of an observer at an airport, above a city, or anywhere on Earth. Individual tracks gradually become streams, corridors and volumetric flow structures as the observation scale changes.

FlightShadow is a visual exploration instrument, not a flight simulator, an air traffic control system, or a navigation aid.

## Screenshots

![London Heathrow (EGLL) Airport Fountain — Luminous Ribbons, Taxiways, and Auto LOD Geographic Context](docs/screenshots/showcase-egll-fountain.jpg)
*London Heathrow (EGLL) — Airport Fountain with luminous departure/arrival ribbons, runway & taxiway geometry, and adaptive geographic context.*

| London TMA 24h Fountain Flow (100 km) | London TMA 24h Altitude Spectrum (100 km) |
| --- | --- |
| ![London TMA 24h Fountain Flow](docs/screenshots/showcase-egll-24h-fountain.jpg) | ![London TMA 24h Altitude Spectrum](docs/screenshots/showcase-egll-24h-altitude.jpg) |

| Aggregated Traffic Corridors (H3 r6) | 3D Vector Flow Field (H3 r6) |
| --- | --- |
| ![Aggregated Traffic Corridors](docs/screenshots/showcase-egll-corridors.jpg) | ![3D Vector Flow Field](docs/screenshots/showcase-egll-flow-field.jpg) |

## Project status

**Milestones M0 through M5 implemented.** The Rust (edition 2024) backend, streaming ADS-B and OurAirports importers (`fs-ingest`), tuned ClickHouse physical schema (`fs-clickhouse` with 7 complete UTC days, `680.6M` observations, `flow_cells_hourly`, `flow_daily_r4`, and `flow_monthly_r4_snapshot`), trajectory segmentation & Live Sky math (`fs-core`), Laravel Rust / Axum / Tokio HTTP + SSE API (`fs-server` with `FSB1`, `FSG1`, `FSF1`, and Live Sky SSE), and A-Frame / Three.js / WebXR desktop + Meta Quest 3 VR/MR client (`web/`, styled with The Mechanics `v0.1.12`) are implemented and verified. Consolidated on-device Meta Quest 3 physical acceptance is tracked in [docs/quest3-acceptance-checklist.md](docs/quest3-acceptance-checklist.md).

See [docs/benchmarks.md](docs/benchmarks.md) (M0/M1), [docs/m2-validation.md](docs/m2-validation.md) (M2), [docs/vr-quest3.md](docs/vr-quest3.md) (M3), [docs/m3.1-headset-feedback.md](docs/m3.1-headset-feedback.md) (M3.1), [docs/m4-multiresolution-flow.md](docs/m4-multiresolution-flow.md) (M4), [docs/m4.1-clickhouse-optimizations.md](docs/m4.1-clickhouse-optimizations.md) (M4.1), and [docs/m5-live-sky.md](docs/m5-live-sky.md) (M5 Live Sky & Mixed Reality).

## Workspace layout

- `crates/fs-core`: readsb trace parser, OurAirports CSV parsers, WGS84/ECEF/ENU & H3 helpers, defensible trajectory segmentation.
- `crates/fs-clickhouse`: ClickHouse DDL, RowBinary batch writers, import manifest tracking, spatial/temporal queries.
- `crates/fs-ingest`: streaming CLI importer (`init-schema`, `import-airports`, `import-adsb`, `stats`).
- `crates/fs-server`: Laravel Rust + Axum + Tokio HTTP API (`/health/*`, `/api/v1/airports/*`, `/api/v1/availability`, `/api/v1/tracks/regional`, `/api/v1/tracks/regional.bin`, `/api/v1/segments/{segment_id}`) and static frontend server.
- `web/`: native ES module A-Frame / Three.js / WebXR-ready client (`index.html`, `static/{geo,units,api,shaders,scene,vr-panels,vr-controls,app}.js`, `static/styles.css`, `assets/`) with locally vendored A-Frame `1.7.0` and The Mechanics `v0.1.12`. Supports persisted **Metric** (default), **Aviation**, and **Imperial** measurement unit profiles across desktop and VR interfaces.

## Planned experience

- Search for airports by name, ICAO or IATA code and teleport to their vicinity.
- Choose an available historical date and interactively move, widen or narrow the time window.
- Observe recorded trajectories in an abstract 3D environment, without realistic aircraft or airport models.
- Replay traffic at adjustable speed, with configurable fading trails that form fountains of departures and converging streams of arrivals.
- Select an individual trajectory and zoom out to inspect its available route.
- Transition from individual paths to aggregated directional flows and density fields at longer temporal or larger spatial scales.
- Explore the same data in a desktop prototype and, ultimately, immersive VR with controller interaction.

Global coverage is a goal, not a guarantee of complete observations. Historical ADS-B records may contain gaps or incomplete flights.

## Initial architecture

```text
Historical ADS-B archives     Airport reference data
           |                            |
           v                            v
     Streaming importer          Reference importer
           |                            |
           +----------> ClickHouse <----+
                              |
                       Query / API layer
                              |
                     3D visualization client
                              |
                      Desktop / VR interface
```

The backend and ingestion tooling use Rust (edition 2024), following the Laravel Rust / Axum / Tokio architecture of [Machina Visualis](https://github.com/hipotures/machina-visualis). ClickHouse is the analytical engine. The browser client uses A-Frame, Three.js and WebXR, with [VRiemann](https://github.com/hipotures/vriemann) as its primary reference. [The Mechanics](https://github.com/hipotures/the-mechanics) defines the UI design language. Exact dependency versions, the physical database schema, deployment and data transfer encoding will be established during implementation.

## Documentation

- [Product vision and interaction model](docs/vision.md)
- [Data and system architecture](docs/architecture.md)
- [Technology stack and reference projects](docs/technology.md)
- [Development roadmap and first benchmark](docs/roadmap.md)
- [M0 & M1 benchmarks and schema decisions](docs/benchmarks.md)
- [ClickHouse query observability and profiling baseline](docs/clickhouse-observability.md)
- [M2 desktop visualization validation and screenshots](docs/m2-validation.md)
- [M3 Meta Quest 3 WebXR integration and acceptance checklist](docs/vr-quest3.md)
- [M3.1 physical Quest 3 feedback, root-cause analysis, and visual styles](docs/m3.1-headset-feedback.md)
- [M4 multiresolution flow and 7-day archive benchmarks](docs/m4-multiresolution-flow.md)
- [Automated workload replay and regression benchmarking](docs/performance-benchmarking.md)
- [M5 Live Sky & Georeferenced Mixed Reality design](docs/live-sky.md)
- [Agent contribution instructions](AGENTS.md)

## Performance Benchmarking

Run deterministic API + ClickHouse benchmarks and regression checks without an AI agent or browser:

```bash
CLICKHOUSE_PASSWORD=<password> python3 scripts/benchmark.py run --profile quick --flush-logs
python3 scripts/benchmark.py compare reports/benchmarks/<baseline> reports/benchmarks/<candidate>
python3 scripts/benchmark.py history
```

See [docs/performance-benchmarking.md](docs/performance-benchmarking.md) for all profiles (`quick`, `full`, `concurrent`, `scaling`, `mixed`) and report schemas.

## Candidate data sources

- [ADSB.lol](https://github.com/adsblol) — historical aircraft traces.
- [OurAirports](https://ourairports.com/data/) — airport coordinates, identifiers and optional runway reference data.
- [adsb.exposed](https://adsb.exposed/) — an independent visualization project and useful ClickHouse reference, not a dependency.

Data licenses, coverage and formats must be verified before ingestion and redistribution. External datasets are not covered by this repository's software license.

## License

This repository is released under [CC0 1.0 Universal](LICENSE). Third-party data and assets retain their respective terms.
