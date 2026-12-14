#!/usr/bin/env python3
"""
M3.5 Geographic Context & Adaptive Map LOD automated verification,
benchmarking (EPKK, KJFK, EGLL up to 500 km), and screenshot capture.
"""
import json
import os
import time
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("FS_TEST_URL", "http://127.0.0.1:18080")
SHOT_DIR = "/home/user/DEV/flight-shadow/docs/screenshots/m3.5"
os.makedirs(SHOT_DIR, exist_ok=True)


def wait_for_geo_settled(page, timeout_s=8.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        m = page.evaluate("() => window.__FS_APP__?.scene?.geoLayer?.getMetrics?.() || null")
        if m and m["inflightTiles"] == 0 and m["cachedTiles"] > 0:
            time.sleep(0.35)
            return m
        time.sleep(0.15)
    return page.evaluate("() => window.__FS_APP__?.scene?.geoLayer?.getMetrics?.() || null")


def wait_for_tracks_settled(page, timeout_s=15.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        loading = page.evaluate("() => window.__FS_APP__?.state?.loading === true")
        if not loading:
            time.sleep(0.45)
            return
        time.sleep(0.15)


def set_camera_orbit(page, dist_km, pitch_deg=42, yaw_deg=25):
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
    results = {"checks": {}, "benchmarks": [], "screenshots": []}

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
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(BASE_URL, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_function(
            "() => window.__FS_APP__ && window.__FS_APP__.scene && window.__FS_APP__.state && window.__FS_APP__.state.airport && !window.__FS_APP__.state.loading",
            timeout=25000,
        )
        time.sleep(0.8)

        # 1. Verify /api/v1/geo/status
        geo_status = page.evaluate("async () => (await fetch('/api/v1/geo/status')).json()")
        assert geo_status["loaded"] is True, f"Geo store not loaded: {geo_status}"
        assert geo_status["total_features"] > 10000
        results["checks"]["geo_status"] = {
            "total_features": geo_status["total_features"],
            "regional_tiles": geo_status["regional_tiles"],
            "local_tiles": geo_status["local_tiles"],
            "airport_tiles": geo_status["airport_tiles"],
        }

        # 2. Verify all 5 modes & visibility
        mode_states = {}
        for mode in ["off", "grid", "geographic", "detailed", "auto"]:
            page.select_option("#geo-mode-select", mode)
            time.sleep(0.35)
            st = page.evaluate(
                """() => {
                    const s = window.__FS_APP__.scene;
                    return {
                        mode: s.geoLayer.mode,
                        activeLods: s.geoLayer.activeLods,
                        gridVisible: s.contextGroup.visible,
                        geoVisible: s.geoLayer.root.visible,
                    };
                }"""
            )
            mode_states[mode] = st
        assert mode_states["off"]["gridVisible"] is False and mode_states["off"]["geoVisible"] is False
        assert mode_states["grid"]["gridVisible"] is True and mode_states["grid"]["geoVisible"] is False
        assert mode_states["geographic"]["activeLods"] == ["regional"]
        assert mode_states["detailed"]["activeLods"] == ["regional", "local", "airport"]
        results["checks"]["five_modes"] = mode_states

        # 3. Verify independent Map Brightness does not change trajectory glow
        glow_before = page.evaluate("() => window.__FS_APP__.scene.intensity")
        page.evaluate(
            "() => { const el = document.getElementById('geo-bright-slider'); el.value = '1.35'; el.dispatchEvent(new Event('input')); }"
        )
        time.sleep(0.2)
        bright_after = page.evaluate("() => window.__FS_APP__.scene.geoLayer.brightness")
        glow_after = page.evaluate("() => window.__FS_APP__.scene.intensity")
        assert abs(bright_after - 1.35) < 0.01
        assert abs(glow_after - glow_before) < 1e-6
        results["checks"]["independent_brightness"] = {
            "brightness": bright_after,
            "glow_unchanged": glow_after == glow_before,
        }

        # 4. Verify persistence across reload
        page.select_option("#geo-mode-select", "auto")
        page.evaluate(
            "() => { const el = document.getElementById('geo-bright-slider'); el.value = '1.10'; el.dispatchEvent(new Event('input')); }"
        )
        time.sleep(0.2)
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function(
            "() => window.__FS_APP__ && window.__FS_APP__.scene && window.__FS_APP__.state && window.__FS_APP__.state.airport && !window.__FS_APP__.state.loading",
            timeout=25000,
        )
        persisted = page.evaluate(
            "() => ({ mode: window.__FS_APP__.scene.geoLayer.mode, brightness: window.__FS_APP__.scene.geoLayer.brightness })"
        )
        assert persisted["mode"] == "auto" and abs(persisted["brightness"] - 1.10) < 0.01
        results["checks"]["persistence"] = persisted

        # 5. Verify Adaptive LOD transitions & cache hit on revisit
        set_camera_orbit(page, 140)
        m_reg = wait_for_geo_settled(page)
        set_camera_orbit(page, 55)
        m_loc = wait_for_geo_settled(page)
        set_camera_orbit(page, 12)
        m_apt = wait_for_geo_settled(page)
        set_camera_orbit(page, 140)
        time.sleep(0.3)
        m_revisit = page.evaluate("() => window.__FS_APP__.scene.geoLayer.getMetrics()")
        assert m_reg["activeLods"] == ["regional"]
        assert m_loc["activeLods"] == ["regional", "local"]
        assert m_apt["activeLods"] == ["regional", "local", "airport"]
        assert m_revisit["cacheHitRate"] > 0, f"Expected cache hits on revisit: {m_revisit}"
        results["checks"]["adaptive_lod"] = {
            "at_140km": m_reg["activeLods"],
            "at_55km": m_loc["activeLods"],
            "at_12km": m_apt["activeLods"],
            "cacheHitRate": round(m_revisit["cacheHitRate"], 3),
            "lodTransitions": m_revisit["lodTransitions"],
        }

        # 6. Capture EPKK Airport LOD close-up screenshot
        set_camera_orbit(page, 8.5, pitch_deg=48, yaw_deg=18)
        wait_for_geo_settled(page)
        time.sleep(0.5)
        shot_epkk = f"{SHOT_DIR}/epkk_airport_lod.png"
        page.screenshot(path=shot_epkk)
        results["screenshots"].append(shot_epkk)

        # 7. Benchmark EPKK, KJFK, EGLL across radii (100 km, 250 km, 500 km)
        bench_cases = [
            ("EPKK", 100, 12, "airport"),
            ("EPKK", 250, 70, "local"),
            ("EPKK", 500, 260, "regional"),
            ("KJFK", 100, 55, "local"),
            ("KJFK", 250, 140, "regional"),
            ("KJFK", 500, 320, "regional"),
            ("EGLL", 100, 9.5, "airport"),
            ("EGLL", 250, 75, "local"),
            ("EGLL", 500, 290, "regional"),
        ]

        for code, rad_km, cam_dist, label in bench_cases:
            page.evaluate(
                """async ([code, rad]) => {
                    const app = window.__FS_APP__;
                    if (app.state.radiusKm !== rad) {
                        await app.setConfig({ radiusKm: rad });
                    }
                    if (!app.state.airport || app.state.airport.icao !== code) {
                        await app.selectAirport(code);
                    }
                }""",
                [code, rad_km],
            )
            wait_for_tracks_settled(page)
            set_camera_orbit(page, cam_dist, pitch_deg=45 if cam_dist < 40 else 38, yaw_deg=22)
            gm = wait_for_geo_settled(page)
            time.sleep(0.45)
            rm = page.evaluate("() => window.__FS_APP__.scene.getRenderMetrics()")

            results["benchmarks"].append({
                "airport": code,
                "radius_km": rad_km,
                "cam_dist_km": cam_dist,
                "target_lod": label,
                "active_lods": gm["activeLods"],
                "cached_tiles": gm["cachedTiles"],
                "visible_tiles": gm["visibleTiles"],
                "geo_draw_calls": gm["drawCalls"],
                "geo_vertices": gm["vertices"],
                "geo_gpu_mb": round(gm["gpuMb"], 4),
                "avg_fetch_ms": round(gm["avgFetchMs"], 2),
                "avg_prep_ms": round(gm["avgPrepMs"], 2),
                "cache_hit_rate": round(gm["cacheHitRate"], 3),
                "last_lod_ms": round(gm["lastLodTransitionMs"], 3),
                "total_draw_calls": rm["drawCalls"],
                "fps": round(rm["fps"], 1),
                "p50_ms": round(rm["p50Ms"], 2),
                "p95_ms": round(rm["p95Ms"], 2),
            })

            if code == "KJFK" and rad_km == 100:
                shot = f"{SHOT_DIR}/kjfk_local_lod.png"
                page.screenshot(path=shot)
                results["screenshots"].append(shot)
            elif code == "KJFK" and rad_km == 500:
                shot = f"{SHOT_DIR}/kjfk_regional_500km.png"
                page.screenshot(path=shot)
                results["screenshots"].append(shot)
            elif code == "EGLL" and rad_km == 100:
                shot = f"{SHOT_DIR}/egll_airport_lod.png"
                page.screenshot(path=shot)
                results["screenshots"].append(shot)

        # 8. Verify VR panel layout (0 overlaps) & simulated VR view screenshot
        vr_audit = page.evaluate(
            """() => {
                const app = window.__FS_APP__;
                const vr = app.vrPanels;
                if (!vr) return { ok: false, reason: 'no vrPanels' };
                vr.setVisible(true);
                vr.settingsOpen = true;
                if (vr.panels.settings) vr.panels.settings.mesh.visible = true;
                for (const p of Object.values(vr.panels)) {
                    if (p && p.redraw) p.redraw(null);
                }
                const overlaps = [];
                for (const pName of ['control', 'settings', 'inspector', 'search']) {
                    const p = vr.panels[pName];
                    if (!p || !p.widgets) continue;
                    for (let i = 0; i < p.widgets.length; i++) {
                        for (let j = i + 1; j < p.widgets.length; j++) {
                            const a = p.widgets[i], b = p.widgets[j];
                            if (a.id === b.id) continue;
                            const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
                            const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
                            if (ox > 2 && oy > 2) {
                                overlaps.push({ panel: pName, a: a.id, b: b.id, ox, oy });
                            }
                        }
                    }
                }
                // Test VR geo mode & brightness actions
                const modeBefore = app.scene.geoLayer.mode;
                app.vrActions.cycleGeoMode();
                const modeAfter = app.scene.geoLayer.mode;
                app.vrActions.setGeoMode('auto');
                return { ok: overlaps.length === 0, overlaps, modeBefore, modeAfter };
            }"""
        )
        assert vr_audit["ok"], f"VR panel widget overlap detected: {vr_audit}"
        assert vr_audit["modeBefore"] != vr_audit["modeAfter"], f"VR cycleGeoMode failed: {vr_audit}"
        results["checks"]["vr_panels"] = vr_audit

        # Position desktop camera to view simulated VR panels over geographic scene
        page.evaluate(
            """() => {
                const app = window.__FS_APP__;
                const vr = app.vrPanels;
                const s = app.scene;
                if (vr && s) {
                    s.orbitDist = 3.0;
                    s.orbitPitch = 0.05;
                    s.orbitYaw = 0.0;
                    s.orbitTarget.set(0, 1.35, -1.6);
                    s.applyCamera();
                    vr.recenterToCamera(s.camEl.object3D);
                    if (vr.panels.settings) {
                        vr.panels.settings.mesh.visible = true;
                        vr.panels.settings.redraw(null);
                    }
                    if (vr.panels.control) vr.panels.control.redraw(null);
                }
            }"""
        )
        time.sleep(0.5)
        shot_vr = f"{SHOT_DIR}/vr_panels_geo_controls.png"
        page.screenshot(path=shot_vr)
        results["screenshots"].append(shot_vr)

        # Verify clean disposal
        dispose_check = page.evaluate(
            """() => {
                const gl = window.__FS_APP__.scene.geoLayer;
                const before = gl.tileCache.size;
                gl._clearTileCache();
                return { before, after: gl.tileCache.size };
            }"""
        )
        assert dispose_check["before"] > 0 and dispose_check["after"] == 0
        results["checks"]["disposal"] = dispose_check

        browser.close()

    results["console_errors"] = console_errors
    results["page_errors"] = page_errors
    print(json.dumps(results, indent=2))
    assert len(console_errors) == 0, f"Console errors: {console_errors}"
    assert len(page_errors) == 0, f"Page errors: {page_errors}"


if __name__ == "__main__":
    main()
