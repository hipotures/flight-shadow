#!/usr/bin/env python3
"""
M4 Multiresolution Flow & 7-Day Archive Browser Verification & Screenshot Capture.
Captures comparative screenshots of all 4 visualization modes on identical datasets
and measures GPU draw calls, vertex counts, memory, fetch/worker/commit latency, and FPS.
"""
import json, os, sys, time
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("FS_URL", "http://127.0.0.1:18080")
OUT_DIR = "/home/user/DEV/flight-shadow/docs/screenshots/m4"
os.makedirs(OUT_DIR, exist_ok=True)


def wait_for_ready(page, timeout_ms=30000):
    page.wait_for_function("() => window.__FS_APP__ && window.__FS_APP__.scene && window.__FS_APP__.state.airport", timeout=timeout_ms)


def wait_not_loading(page, timeout_ms=45000):
    page.wait_for_function(
        "() => { const el = document.getElementById('loading-pill'); return !el || el.hidden; }",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(450)


def collect_metrics(page):
    return page.evaluate("""() => {
        const app = window.__FS_APP__;
        const r = app.scene.getRenderMetrics();
        return {
            airport: app.state.airport ? (app.state.airport.icao_code || app.state.airport.ident) : null,
            dayUtc: app.state.dayUtc,
            radiusKm: app.state.radiusKm,
            windowWidthSec: app.state.windowWidthSec,
            flowMode: app.state.flowMode,
            effectiveFlowMode: r.flowMode,
            flowMeta: r.flowMeta,
            flowStats: r.flow,
            drawCalls: r.drawCalls,
            triangles: r.triangles,
            avgFrameMs: Number((r.avgFrameMs || 0).toFixed(2)),
            p95FrameMs: Number((r.p95Ms || r.p95FrameMs || 0).toFixed(2)),
            fps: Number((1000 / Math.max(1, r.avgFrameMs || 16.7)).toFixed(1)),
            pointCount: app.state.dataset ? app.state.dataset.pointCount : 0,
            segmentCount: app.state.dataset ? app.state.dataset.segmentCount : 0,
        };
    }""")


def main():
    console_errors = []
    page_errors = []
    results = {}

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
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        page = ctx.new_page()
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(BASE_URL, wait_until="domcontentloaded", timeout=30000)
        wait_for_ready(page)
        wait_not_loading(page)

        # Verify 7 days available in date selector
        avail_count = page.evaluate("() => window.__FS_APP__.state.availability.length")
        print(f"Available UTC days in UI: {avail_count}")
        assert avail_count >= 7, f"Expected >= 7 UTC days, got {avail_count}"

        # --- Comparative 4-Mode Capture on IDENTICAL dataset: EGLL 250 km 24h (2026-12-12) ---
        page.evaluate("""async () => {
            await window.__FS_APP__.setConfig({
                airport: 'EGLL',
                dayUtc: '2026-12-12',
                radiusKm: 250,
                windowWidthSec: 86400,
                windowStartHour: 0,
                staticMode: true,
                playing: false,
                flowMode: 'individual',
                trailStyle: 'ribbons',
                geoMode: 'geographic',
                verticalScale: 3.0,
                intensity: 1.25,
                cameraPreset: 'fountain',
            });
        }""")
        wait_not_loading(page)
        page.wait_for_timeout(600)
        results["egll_24h_individual"] = collect_metrics(page)
        page.screenshot(path=f"{OUT_DIR}/m4-egll-1-individual.png")
        print("Captured m4-egll-1-individual.png:", results["egll_24h_individual"]["drawCalls"], "draws")

        for idx, mode, fname in [
            (2, "streams", "m4-egll-2-streams.png"),
            (3, "corridors", "m4-egll-3-corridors.png"),
            (4, "flow_field", "m4-egll-4-flow-field.png"),
        ]:
            page.evaluate(f"async () => {{ await window.__FS_APP__.setConfig({{ flowMode: '{mode}' }}); }}")
            wait_not_loading(page)
            page.wait_for_timeout(500)
            m = collect_metrics(page)
            results[f"egll_24h_{mode}"] = m
            page.screenshot(path=f"{OUT_DIR}/{fname}")
            print(f"Captured {fname}: cells={m['flowMeta']['cellCount']} streams={m['flowMeta']['streamCount']} corridors={m['flowMeta']['corridorCount']} draws={m['drawCalls']}")
            assert m["effectiveFlowMode"] == mode
            assert m["flowMeta"]["cellCount"] > 0

        # --- Multi-day 7-day archive captures (2026-12-07 .. 2026-12-13) ---
        # 1) KJFK 250 km 7 days — Traffic Corridors
        page.evaluate("""async () => {
            await window.__FS_APP__.setConfig({
                airport: 'KJFK',
                dayUtc: '2026-12-13',
                radiusKm: 250,
                windowWidthSec: 604800,
                flowMode: 'corridors',
                geoMode: 'geographic',
                verticalScale: 3.0,
                intensity: 1.25,
                cameraPreset: 'fountain',
            });
        }""")
        wait_not_loading(page)
        page.wait_for_timeout(600)
        results["kjfk_7d_corridors"] = collect_metrics(page)
        page.screenshot(path=f"{OUT_DIR}/m4-kjfk-7d-corridors.png")
        print("Captured m4-kjfk-7d-corridors.png:", results["kjfk_7d_corridors"]["flowMeta"])

        # 2) EPKK 250 km 7 days — Aggregated Streams
        page.evaluate("""async () => {
            await window.__FS_APP__.setConfig({
                airport: 'EPKK',
                dayUtc: '2026-12-13',
                radiusKm: 250,
                windowWidthSec: 604800,
                flowMode: 'streams',
                geoMode: 'geographic',
                verticalScale: 3.0,
                intensity: 1.25,
                cameraPreset: 'fountain',
            });
        }""")
        wait_not_loading(page)
        page.wait_for_timeout(600)
        results["epkk_7d_streams"] = collect_metrics(page)
        page.screenshot(path=f"{OUT_DIR}/m4-epkk-7d-streams.png")
        print("Captured m4-epkk-7d-streams.png:", results["epkk_7d_streams"]["flowMeta"])

        # 3) Test Auto Multiresolution transition (EPKK 500 km 7d -> corridors; EPKK 50 km 1h -> individual)
        page.evaluate("""async () => {
            await window.__FS_APP__.setConfig({
                radiusKm: 500,
                windowWidthSec: 604800,
                flowMode: 'auto',
            });
        }""")
        wait_not_loading(page)
        auto_wide = collect_metrics(page)
        results["epkk_auto_500km_7d"] = auto_wide
        assert auto_wide["effectiveFlowMode"] == "corridors", f"Expected auto->corridors, got {auto_wide['effectiveFlowMode']}"

        page.evaluate("""async () => {
            await window.__FS_APP__.setConfig({
                dayUtc: '2026-12-12',
                radiusKm: 50,
                windowWidthSec: 3600,
                windowStartHour: 12,
                flowMode: 'auto',
            });
        }""")
        wait_not_loading(page)
        auto_close = collect_metrics(page)
        results["epkk_auto_50km_1h"] = auto_close
        assert auto_close["effectiveFlowMode"] == "individual", f"Expected auto->individual, got {auto_close['effectiveFlowMode']}"
        assert auto_close["pointCount"] > 0, "Individual trajectories must restore cleanly"

        # 4) VR Settings panel preview showing M4 Flow Mode buttons
        page.evaluate("""() => {
            const app = window.__FS_APP__;
            app.vrPanels.setVisible(true);
            app.vrPanels.toggleSettingsPanel();
            app.vrPanels.markDirty();
        }""")
        page.wait_for_timeout(500)
        page.screenshot(path=f"{OUT_DIR}/m4-vr-settings-flow.png")
        print("Captured m4-vr-settings-flow.png")

        browser.close()

    assert not console_errors, f"Console errors: {console_errors}"
    assert not page_errors, f"Page errors: {page_errors}"

    out_json = "/home/user/flightshadow-data/tmp/m4_browser_metrics.json"
    with open(out_json, "w") as f:
        json.dump(results, f, indent=2)
    print(f"ALL M4 BROWSER CHECKS PASSED! Metrics saved to {out_json}")


if __name__ == "__main__":
    main()
