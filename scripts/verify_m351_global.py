#!/usr/bin/env python3
"""
M3.5.1 Global Geographic & Detailed Airport Coverage verification,
cross-continent airport audit, disk-tile latency & memory benchmark, and screenshot capture.
"""
import json
import os
import time
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("FS_TEST_URL", "http://127.0.0.1:18080")
SHOT_DIR = "/home/user/DEV/flight-shadow/docs/screenshots/m3.5.1"
os.makedirs(SHOT_DIR, exist_ok=True)

CONTINENT_AIRPORTS = [
    ("Europe", "EGLL", 9.5, "egll_europe.png"),
    ("Europe", "EPKK", 8.5, None),
    ("North America", "KJFK", 11.0, None),
    ("South America", "SBGR", 10.0, "sbgr_south_america.png"),
    ("Asia", "RJTT", 11.5, "rjtt_asia.png"),
    ("Africa", "FAOR", 10.5, "faor_africa.png"),
    ("Oceania", "YSSY", 10.5, "yssy_oceania.png"),
]


def wait_for_geo_settled(page, timeout_s=10.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        m = page.evaluate("() => window.__FS_APP__?.scene?.geoLayer?.getMetrics?.() || null")
        if m and m["inflightTiles"] == 0 and m["cachedTiles"] > 0:
            time.sleep(0.4)
            return m
        time.sleep(0.15)
    return page.evaluate("() => window.__FS_APP__?.scene?.geoLayer?.getMetrics?.() || null")


def wait_for_tracks_settled(page, timeout_s=15.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        loading = page.evaluate("() => window.__FS_APP__?.state?.loading === true")
        if not loading:
            time.sleep(0.4)
            return
        time.sleep(0.15)


def set_camera_orbit(page, dist_km, pitch_deg=46, yaw_deg=20):
    page.evaluate(
        """([dist, pitch, yaw]) => {
            const s = window.__FS_APP__?.scene;
            if (!s) return;
            s.orbitDist = dist;
            s.orbitPitch = (pitch * Math.PI) / 180;
            s.orbitYaw = (yaw * Math.PI) / 180;
            s.orbitTarget.set(0, 0, 0);
            s.applyCamera();
            if (s.geoLayer) s.geoLayer.updateLodForDistance(dist, true);
        }""",
        [dist_km, pitch_deg, yaw_deg],
    )


def main():
    console_errors = []
    page_errors = []
    results = {"geo_status": None, "continents": [], "tile_latency_ms": {}, "screenshots": []}

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=[
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
                "--ignore-gpu-blocklist",
            ],
        )
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(BASE_URL, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "() => window.__FS_APP__?.state?.airport && !window.__FS_APP__?.state?.loading",
            timeout=25000,
        )
        time.sleep(0.6)

        status = page.evaluate("async () => (await fetch('/api/v1/geo/status')).json()")
        assert status["loaded"] is True
        assert status["storage_mode"] == "on-demand-disk", f"Expected on-demand-disk: {status}"
        assert status["total_features"] > 750000
        assert status["regional_tiles"] > 5000
        assert status["local_tiles"] > 50000
        assert status["airport_tiles"] > 80000
        results["geo_status"] = status

        # Measure cold vs warm disk tile retrieval directly for Tokyo Haneda (RJTT: 35.553, 139.781)
        tx = int((139.781 + 180.0) // 0.1)
        ty = int((35.553 + 90.0) // 0.1)
        tile_bench = page.evaluate(
            """async ([tx, ty]) => {
                const url = `/api/v1/geo/tile/airport/${tx}/${ty}`;
                const t0 = performance.now();
                const r1 = await fetch(url, { cache: 'no-store' });
                const b1 = await r1.arrayBuffer();
                const coldMs = performance.now() - t0;

                const t1 = performance.now();
                const r2 = await fetch(url, { cache: 'no-store' });
                const b2 = await r2.arrayBuffer();
                const warmMs = performance.now() - t1;

                const dv = new DataView(b1);
                return {
                    bytes: b1.byteLength,
                    features: dv.getUint32(8, true),
                    points: dv.getUint32(12, true),
                    coldMs: Number(coldMs.toFixed(2)),
                    warmMs: Number(warmMs.toFixed(2)),
                    serverTimingCold: r1.headers.get('server-timing'),
                    serverTimingWarm: r2.headers.get('server-timing'),
                };
            }""",
            [tx, ty],
        )
        assert tile_bench["features"] > 100, f"Expected rich RJTT OSM airport tile: {tile_bench}"
        results["tile_latency_ms"] = tile_bench

        # Verify all 6 inhabited continents
        for continent, code, cam_dist, shot_name in CONTINENT_AIRPORTS:
            page.evaluate(
                """async (code) => {
                    const app = window.__FS_APP__;
                    if (app.state.radiusKm !== 100) await app.setConfig({ radiusKm: 100 });
                    await app.selectAirport(code);
                }""",
                code,
            )
            wait_for_tracks_settled(page)
            set_camera_orbit(page, cam_dist, pitch_deg=46, yaw_deg=20)
            gm = wait_for_geo_settled(page)
            time.sleep(0.45)

            assert gm["vertices"] > 1000, f"Expected detailed geo vertices at {code} ({continent}), got {gm}"
            assert "airport" in gm["activeLods"] and "local" in gm["activeLods"] and "regional" in gm["activeLods"]

            results["continents"].append({
                "continent": continent,
                "airport": code,
                "active_lods": gm["activeLods"],
                "visible_tiles": gm["visibleTiles"],
                "geo_draw_calls": gm["drawCalls"],
                "geo_vertices": gm["vertices"],
                "geo_gpu_mb": round(gm["gpuMb"], 4),
                "avg_fetch_ms": round(gm["avgFetchMs"], 2),
                "avg_prep_ms": round(gm["avgPrepMs"], 2),
            })

            if shot_name:
                shot_path = f"{SHOT_DIR}/{shot_name}"
                page.screenshot(path=shot_path)
                results["screenshots"].append(shot_path)

        status_after = page.evaluate("async () => (await fetch('/api/v1/geo/status')).json()")
        results["server_cache_after"] = {
            "cache_entries": status_after.get("cache_entries"),
            "cache_hits": status_after.get("cache_hits"),
            "cache_misses": status_after.get("cache_misses"),
        }

        browser.close()

    results["console_errors"] = console_errors
    results["page_errors"] = page_errors
    print(json.dumps(results, indent=2))
    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"


if __name__ == "__main__":
    main()
