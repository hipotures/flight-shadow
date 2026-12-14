# FlightShadow

**Every flight leaves a trace.**

Immersive 3D visualization of historical air traffic through space and time.

FlightShadow reveals the otherwise invisible geometry of air traffic. Explore recorded aircraft trajectories from the perspective of an observer at an airport, above a city, or anywhere on Earth. Individual tracks gradually become streams, corridors and volumetric flow structures as the observation scale changes.

FlightShadow is a visual exploration instrument, not a flight simulator, an air traffic control system, or a navigation aid.

## Project status

**Concept and initial design.** No application, importer, database schema or renderer has been implemented yet.

The first milestone is a reproducible import of one complete UTC day of global historical ADS-B data into ClickHouse, followed by measurements of storage footprint and spatial and temporal query performance.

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
- [Agent contribution instructions](AGENTS.md)

## Candidate data sources

- [ADSB.lol](https://github.com/adsblol) — historical aircraft traces.
- [OurAirports](https://ourairports.com/data/) — airport coordinates, identifiers and optional runway reference data.
- [adsb.exposed](https://adsb.exposed/) — an independent visualization project and useful ClickHouse reference, not a dependency.

Data licenses, coverage and formats must be verified before ingestion and redistribution. External datasets are not covered by this repository's software license.

## License

This repository is released under [CC0 1.0 Universal](LICENSE). Third-party data and assets retain their respective terms.
