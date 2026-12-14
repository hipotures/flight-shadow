# AGENTS.md

## Project intent

FlightShadow is an immersive, abstract visualization of historical air traffic. Preserve the distinction between observed aircraft trajectories and derived statistical flow representations. Read README.md and the relevant documents under docs/ before making architectural changes.

## Current priority

Follow docs/roadmap.md. Start with one UTC day of global ADS-B traces and airport reference data. Measure import correctness, compressed storage and representative ClickHouse queries before scaling to months or years. The selected technology direction is documented in docs/technology.md; physical ClickHouse design must follow the actual imported data and benchmark results.

Do not mistake planned features for implemented functionality. Do not invent benchmark results, available commands, endpoints or tests.

## Technology and reference projects

- Use Rust for ingestion, data processing and server-side functionality. Follow the Laravel Rust, Axum and Tokio integration pattern in [Machina Visualis](https://github.com/hipotures/machina-visualis). Use a dedicated ClickHouse client/data access layer, not a fictional Laravel ORM adapter.
- Use browser-based A-Frame / Three.js / WebXR. Inspect these references in this exact order: [VRiemann](https://github.com/hipotures/vriemann), [Profunda Immersio](https://github.com/hipotures/ProfundaImmersio), [Quaternion Julia Fractal Explorer](https://github.com/hipotures/quaternion-julia-fractal-explorer). VRiemann takes precedence for conflicting VR/rendering patterns.
- Use [The Mechanics](https://github.com/hipotures/the-mechanics) as the interface design system. Read its design guidance, distribution instructions and agent skill before implementing UI. Adapt spatial panels to VR legibility without importing unrelated application features.
- Prefer native browser modules and locally served assets, following VRiemann and Machina Visualis. Do not introduce a mandatory frontend bundler, native VR engine or Rust/WASM renderer without a demonstrated need and documented decision.
- Inspect real archive samples, then create and tune the physical ClickHouse schema autonomously. Document tradeoffs and benchmark changes rather than treating the illustrative logical model as final DDL.
- Consult [Laravel Rust](https://laravel.com/rust) and version-matched documentation. Select and pin compatible dependencies during implementation; reference versions are not automatic requirements.

## Working rules

- Use English for code, comments, identifiers, documentation and commit messages.
- Keep changes small, reproducible and focused on the requested task. Avoid unrelated refactoring and speculative infrastructure.
- Inspect existing files and tooling before adding dependencies or choosing conventions. If no convention exists, document the proposed decision and rationale.
- Keep the data importer, storage/query layer and visualization client separable. Do not couple the database to a particular headset or rendering engine.
- Prefer measured evidence over storage or performance assumptions. Record dataset provenance, versions, hardware and benchmark parameters.
- Do not introduce paid services, mandatory cloud dependencies or large downloads without explicit approval. Use small fixtures for development and CI.
- Never commit credentials, raw archives, local database files or generated bulk datasets. Keep source-data attribution and licensing separate from the repository's CC0 license.
- Do not modify the license, rewrite Git history, force-push, or perform destructive database operations without explicit authorization.
- Commit and push verified changes to the remote repository when completing tasks.
- Update affected documentation when behavior, data contracts or architectural decisions change.

## Data correctness

- Store canonical timestamps in UTC; use half-open time ranges [start, end).
- Use explicit coordinate, altitude and speed units. Preserve the distinction between barometric altitude, geometric altitude and ground state.
- Treat aircraft identifiers and callsigns as attributes, not globally unique flight identifiers.
- Preserve missing values, observation gaps and provenance. Never fabricate takeoffs, landings or missing route segments.
- Make imports retryable and idempotent. Verify row counts and validation outcomes before deleting source archives.
- Handle antimeridian crossings, day boundaries and duplicate observations explicitly.
- Keep raw observations distinct from inferred flight segments and aggregate representations.

## Visualization principles

- Abstract paths, moving particles, fading trails and flow fields take priority over realistic aircraft, terminals or terrain models.
- Time position, exposure duration, playback speed and spatial scale are independent controls.
- Preserve directional structure when aggregating; opposite flows must not cancel into misleading zero vectors.
- Label inferred data and avoid misleading interpolation across missing observations.
- Bound query and rendering workloads; prefer level of detail over unbounded geometry.

## Testing and completion

For ingestion changes, use small deterministic fixtures covering valid and malformed records, missing altitude, duplicate points and gaps. Test reruns and time boundaries. For query changes, validate spatial filtering, ordering and results against known fixtures. For rendering changes, verify time-window semantics, fading and coordinate transformations.

Run the relevant existing tests and formatters when available. If no runnable tests exist yet, state that explicitly and describe the validation performed. Report changes, verification results, assumptions and unresolved issues. Do not claim tests passed if they were not run.

## Documentation map

- README.md: public project overview.
- docs/vision.md: product goals, interaction model and visual behavior.
- docs/architecture.md: proposed data contracts and system design.
- docs/technology.md: selected technology direction and ordered reference projects.
- docs/roadmap.md: implementation sequence, acceptance criteria and benchmark plan.
