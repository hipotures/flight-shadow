# FlightShadow TODO

## Emergency Squawk Tracking (`7700` / `7600` / `7500`)

- **ClickHouse storage (`emergency_squawks`):**
  - Add a compact, dedicated table storing only observations where ADS-B `squawk` is `7700` (General Emergency), `7600` (Radio Failure), or `7500` (Hijack), or where the `emergency` flag is set.
  - Keep `track_points` lean (minimal storage overhead — a few MB per year globally).
  - Store `observed_at`, `aircraft_id`, `callsign`, `squawk`, `emergency_flag`, `latitude_e6`, `longitude_e6`, `baro_alt_ft`, `geom_alt_ft`, `vertical_rate_fpm`, `ground_speed_kt`, `track_deg`, and `source_id`.
- **Importer (`fs-ingest`):**
  - Extract `squawk` and `emergency` from `readsb` trace detail objects during ADS-B archive ingestion and write matching records to `emergency_squawks` (idempotent per `source_id`).
- **API & Historical UI:**
  - Add `GET /api/v1/emergencies` (filterable by date range, squawk code, or region) returning grouped emergency incidents with start/end timestamps, aircraft metadata, and nearest airport.
  - Provide an **Emergencies** browser in Desktop and VR UI allowing one-click teleportation to the airport and UTC time window of any recorded `7700` / `7600` / `7500` event.
- **Live Sky (MR / VR / Desktop):**
  - Parse `squawk` and `emergency` from live `adsb.lol` / `readsb` feeds.
  - Highlight active `7700` / `7600` / `7500` aircraft in high-contrast red with a `⚠ 7700` badge in sky callouts and the Pop-up Flight Card.
- **Verification test case:**
  - Verify detection and trajectory reconstruction using the **Widerøe emergency landing at Bergen Airport (`ENBR`)** — cabin smoke incident where the crew squawked **`7700`** and diverted/landed at `ENBR` (59 people on board including 5 crew). Confirm that the `7700` event is captured in `emergency_squawks` and that jumping to `ENBR` at the event timestamp displays the full emergency descent and landing trajectory.

## Optional Live Sky AR Enhancements

- **Passthrough Dimmer (`0% – 100%`):**
  - Semi-transparent dark sky dome overlay in `immersive-ar` mode to improve daylight label contrast or smoothly transition to a dark sky without leaving the AR session.
- **External Telephoto Spotter Camera (USB UVC / WebRTC / MJPEG):**
  - Optional floating 3D telephoto viewfinder window in AR with digital zoom, night brightness/contrast gain, calibrated ADS-B reticle overlay, and full-resolution photo capture.
