# Technology direction and reference projects

Status: selected project direction; no implementation or performance validation yet.

## Selected stack

| Layer | Direction |
| --- | --- |
| Ingestion and data processing | Rust, edition 2024 |
| Backend | Laravel Rust with Axum and Tokio |
| Analytical database | ClickHouse, accessed through a dedicated Rust data access layer |
| Desktop and VR client | Browser-based A-Frame, Three.js, WebGL and WebXR |
| UI | The Mechanics design system |
| Browser delivery | Native HTML, CSS and JavaScript modules; locally served assets preferred |
| Transport | Bounded HTTP queries; encoding and streaming decisions deferred to benchmarks |

Use [Machina Visualis](https://github.com/hipotures/machina-visualis) as the architectural precedent for the Rust runtime: Cargo workspace, Laravel Rust application bootstrap, Axum routes, Tokio, embedded browser renderer and shared frontend assets. Its current mv-server manifest declares Laravel Rust 0.2 and Axum 0.8; these are reference versions, not fixed FlightShadow dependencies.

Read the [official Laravel Rust documentation](https://laravel.com/rust) and the version-matched documentation for selected dependencies. Laravel Rust lists PostgreSQL, MySQL and SQLite as native database integrations. ClickHouse remains the primary store for FlightShadow, accessed independently of the Laravel model and migration API. Do not copy Machina Visualis's SQLite storage, telemetry protocol, authentication or deployment architecture merely because it is a reference.

Keep ingestion, query logic and rendering separable. Prefer a small Cargo workspace if justified by implementation boundaries; exact crate layout is for the implementation agent to establish.

## VR and rendering references — priority order

1. **[VRiemann](https://github.com/hipotures/vriemann)** — primary reference. Inspect README.md, static/index.html, static/app.js and static/lib.js. Uses a locally vendored A-Frame 1.7.0 / Three.js r173 combination, WebXR, left/right laser controllers, GPU buffer geometry, point clouds, instanced meshes, custom shaders and canvas-backed spatial panels. Study its navigation, scale changes, selection and rendering techniques. Adapt the patterns to dynamic time-stamped trajectories rather than copying proof-specific content. Where references conflict, prefer VRiemann.
2. **[Profunda Immersio](https://github.com/hipotures/ProfundaImmersio)** — secondary reference. Study A-Frame/WebXR interaction patterns, controller roles, HUD and configurable controls. Its documented game features include planned behavior; verify actual implementation before reuse. Its TypeScript/Vite tooling is not a requirement for FlightShadow.
3. **[Quaternion Julia Fractal Explorer](https://github.com/hipotures/quaternion-julia-fractal-explorer)** — tertiary reference. Study Three.js/WebGL shader design, camera navigation, rendering quality controls, performance monitoring and tour/playback interaction. Do not assume it implements VR or that fractal ray marching is required for trajectory rendering.

Start with batched GPU geometry, compact vertex attributes and shader-driven age-based opacity for fading trails. Avoid a DOM entity or draw call per observation. Treat these as candidate implementation techniques, then measure frame time, draw calls, memory and headset comfort on representative datasets. Preserve recorded gaps and route boundaries.

Prefer a single browser viewer that works in desktop mode and can enter immersive WebXR. Serve headset access over a trusted HTTPS origin. Confirm device/browser capabilities, controller mapping and performance before declaring VR support. No native OpenXR renderer, Unity, Unreal or Rust/WASM port is required for the initial architecture.

## UI design system

**[The Mechanics](https://github.com/hipotures/the-mechanics)** is the interface styling reference. Follow its README.md, DESIGN.md, distribution documentation and available agent skill. Use the portable CSS/fonts/behavior distribution where suitable rather than recreating the design system or importing its playground build pipeline.

The selected visual direction is Sharp Retro-Tech / Structured Technical Minimalism: precise geometry, strong hierarchy, legible technical typography, semantic use of color, restrained decoration and minimal visual noise. Apply this to airport search, timeline, exposure, playback controls, filters and inspector panels. For VR, adapt the same design grammar to spatial readability and controller targets; browser CSS need not directly render every 3D panel.

Keep UI styling separate from trajectory visualization aesthetics. Trail colors, emissive intensity, flow density and age fading should convey data rather than decoration.

## Database design delegation

The physical ClickHouse schema is intentionally not finalized. The implementation agent should inspect representative archive records, decide types and precision, write the initial DDL, import a reproducible day, then tune codecs, partitioning, sort keys, spatial indexing and projections against the workload defined in roadmap.md. Compare correctness and measured performance before adopting changes.

The example logical fields in architecture.md are not a mandatory schema. Retain provenance, timestamps, units, missing-value semantics and defensible trajectory boundaries. Do not assume a compression ratio or annual storage capacity in advance.

## Remaining decisions

- Exact compatible library versions and dependency pinning.
- Physical schema, segmentation, simplification and spatial aggregation.
- HTTP response format (JSON baseline or a measured compact binary alternative), buffering and caching.
- Target headset/browser, final controller bindings and VR performance budget.
- Deployment and trajectory-specific visual refinements.

No code or dependencies have been installed by this documentation decision. Inspect the reference repositories and their licenses before reusing code or assets; external dependencies are not relicensed under FlightShadow's CC0.
