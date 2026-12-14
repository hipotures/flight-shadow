import asyncio
import json
import math
import os
from playwright.async_api import async_playwright

URL = "http://127.0.0.1:18080/"
SHOT_DIR = "/home/user/DEV/flight-shadow/docs/screenshots"
os.makedirs(SHOT_DIR, exist_ok=True)


async def wait_for_app(page):
    await page.wait_for_function(
        "() => window.__FS_APP__ && window.__FS_APP__.state && window.__FS_APP__.state.dataset && window.__FS_APP__.state.dataset.pointCount > 0",
        timeout=30000,
    )
    await page.wait_for_timeout(400)


async def sample_fps(page, ms=700):
    await page.wait_for_timeout(ms)
    return await page.evaluate("() => window.__FS_APP__.getMetrics()")


async def main():
    console_errors = []
    page_errors = []

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
                "--ignore-gpu-blocklist",
            ],
        )
        context = await browser.new_context(viewport={"width": 1280, "height": 760})
        page = await context.new_page()
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        await page.goto(URL, wait_until="domcontentloaded")
        await wait_for_app(page)

        report = {"regressions": {}, "benchmarks": []}

        # ------------------------------------------------------------------
        # 1. P0 Regression: Controller Ray Alignment (VRiemann targetRaySpace)
        # ------------------------------------------------------------------
        ray_res = await page.evaluate("""() => {
            const app = window.__FS_APP__;
            const rc = document.getElementById('rc');
            const lc = document.getElementById('lc');
            const rcLineVis = rc.getAttribute('line')?.visible;
            const lcLineVis = lc.getAttribute('line')?.visible;
            const rcShowLine = rc.getAttribute('raycaster')?.showLine;

            app.vrControls.onEnterVr();
            rc.object3D.position.set(0.2, 1.2, -0.3);
            rc.object3D.rotation.set(0, 0, 0);
            rc.object3D.updateWorldMatrix(true, true);

            // Simulate Meta Quest Touch Plus ~45 deg downward targetRaySpace offset
            if (!rc.components.raycaster) {
                rc.setAttribute('raycaster', 'showLine: false; enabled: false');
            }
            const tilt = Math.SQRT1_2;
            rc.components.raycaster.data.origin = { x: 0.0, y: -0.01, z: -0.02 };
            rc.components.raycaster.data.direction = { x: 0.0, y: -tilt, z: -tilt };

            app.vrControls.tick(16);
            const ray = app.vrControls.getControllerRay('right');
            const pos = app.vrControls.beams.right.positions;
            const bx = pos[3] - pos[0];
            const by = pos[4] - pos[1];
            const bz = pos[5] - pos[2];
            const blen = Math.hypot(bx, by, bz);
            const dot = (bx * ray.dir.x + by * ray.dir.y + bz * ray.dir.z) / blen;

            app.vrControls.onExitVr();
            return {
                rcLineVis,
                lcLineVis,
                rcShowLine,
                rayDir: [ray.dir.x, ray.dir.y, ray.dir.z],
                beamDir: [bx / blen, by / blen, bz / blen],
                alignmentDot: dot,
                expectedTilt: -tilt,
            };
        }""")
        assert ray_res["rcLineVis"] is False and ray_res["lcLineVis"] is False, f"Duplicate A-Frame line still visible: {ray_res}"
        assert ray_res["alignmentDot"] > 0.9999, f"Beam and raycaster misaligned: {ray_res}"
        assert abs(ray_res["rayDir"][1] - ray_res["expectedTilt"]) < 1e-4, f"targetRaySpace tilt not applied: {ray_res}"
        report["regressions"]["p0_ray_alignment"] = ray_res

        # ------------------------------------------------------------------
        # 2. P0 Regression: Curved-Earth Altitude Separation (EPKK 100 km)
        # ------------------------------------------------------------------
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 100, windowStartHour: 12, windowWidthSec: 3600, playing: false })")
        await page.wait_for_timeout(400)
        alt_res = await page.evaluate("""() => {
            const sc = window.__FS_APP__.scene;
            const ds = sc.dataset;
            const coords = sc.sceneCoords;
            let minSurfY = 0;
            let airborneBelowSurf = 0;
            let airborneTotal = 0;
            for (let i = 0; i < ds.pointCount; i++) {
                const altAbove = coords[i * 4 + 1];
                const surfY = coords[i * 4 + 3];
                if (surfY < minSurfY) minSurfY = surfY;
                if (ds.onGround[i] === 0 && Number.isFinite(ds.altFt[i]) && ds.altFt[i] >= 900) {
                    airborneTotal++;
                    if (altAbove < -0.05) airborneBelowSurf++;
                }
            }
            return { pointCount: ds.pointCount, minSurfYKm: minSurfY, airborneTotal, airborneBelowSurf };
        }""")
        assert alt_res["minSurfYKm"] < -0.25, f"Expected real WGS84 curvature drop at 100km: {alt_res}"
        assert alt_res["airborneBelowSurf"] == 0, f"Airborne points above EPKK elev descended below curved surface: {alt_res}"
        report["regressions"]["p0_curved_earth_altitude"] = alt_res

        # ------------------------------------------------------------------
        # 3. P1 Regression: Spatial Panel Grabbing, Layout Overlap & Comfort Nav
        # ------------------------------------------------------------------
        vr_res = await page.evaluate("""() => {
            const app = window.__FS_APP__;
            app.vrControls.onEnterVr();
            app.vrPanels.markDirty();
            app.vrPanels.update();

            // Check every panel has a drag_handle widget
            const handles = {};
            for (const [k, p] of Object.entries(app.vrPanels.panels)) {
                handles[k] = p.widgets.some(w => w.type === 'drag_handle');
            }

            // Verify zero overlap between buttons/sliders on ctrl panel
            const ctrlWidgets = app.vrPanels.panels.ctrl.widgets;
            let overlaps = 0;
            for (let i = 0; i < ctrlWidgets.length; i++) {
                for (let j = i + 1; j < ctrlWidgets.length; j++) {
                    const a = ctrlWidgets[i], b = ctrlWidgets[j];
                    if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) {
                        overlaps++;
                    }
                }
            }

            // Simulate remote panel grab + drag on ctrl
            const ctrlMesh = app.vrPanels.panels.ctrl.mesh;
            const beforePos = ctrlMesh.position.toArray();
            ctrlMesh.position.set(0.35, 1.05, -1.5);
            app.vrPanels.saveLayout();
            app.vrPanels.applyDefaultArcLayout();
            app.vrPanels.loadSavedLayout();
            const restoredPos = ctrlMesh.position.toArray();
            app.vrPanels.resetLayout();
            const resetPos = ctrlMesh.position.toArray();

            // Comfort navigation tests: smooth move, snap 45, smooth turn, floor lock
            const rig = document.getElementById('rig').object3D;
            rig.position.set(0, 0, 0);
            rig.rotation.set(0, 0, 0);
            app.vrControls.leftStick = { x: 0, y: -1.0 };
            app.vrControls.tick(50);
            const smoothMovedZ = rig.position.z;
            app.vrControls.leftStick = { x: 0, y: 0 };

            // Floor lock check (try moving downward with rightStick.y = +1)
            app.vrControls.navSettings.floorLock = true;
            app.vrControls.rightStick = { x: 0, y: 1.0 };
            app.vrControls.tick(100);
            const yLocked = rig.position.y;
            app.vrControls.navSettings.floorLock = false;
            app.vrControls.tick(100);
            const yUnlocked = rig.position.y;
            app.vrControls.navSettings.floorLock = true;
            app.vrControls.rightStick = { x: 0, y: 0 };

            // Smooth turn check
            app.vrControls.navSettings.turnMode = 'smooth';
            app.vrControls.rightStick = { x: 1.0, y: 0 };
            app.vrControls.tick(100);
            const smoothYaw = rig.rotation.y;
            app.vrControls.navSettings.turnMode = 'snap30';
            app.vrControls.rightStick = { x: 0, y: 0 };

            app.vrControls.onExitVr();
            return {
                handles,
                ctrlWidgetOverlaps: overlaps,
                savedRestoredMatch: Math.abs(restoredPos[0] - 0.35) < 1e-4,
                resetMatch: Math.abs(resetPos[0] - beforePos[0]) < 1e-4,
                smoothMovedZ,
                yLocked,
                yUnlocked,
                smoothYaw,
            };
        }""")
        assert all(vr_res["handles"].values()), f"Missing panel drag handles: {vr_res}"
        assert vr_res["ctrlWidgetOverlaps"] == 0, f"Widget overlap detected on ctrl panel: {vr_res}"
        assert vr_res["savedRestoredMatch"] and vr_res["resetMatch"], f"Panel layout save/reset failed: {vr_res}"
        assert vr_res["smoothMovedZ"] < -0.01, f"Smooth navigation did not move forward: {vr_res}"
        assert vr_res["yLocked"] >= 0.0 and vr_res["yUnlocked"] < 0.0, f"Floor lock regression: {vr_res}"
        assert abs(vr_res["smoothYaw"]) > 0.05, f"Smooth turn failed: {vr_res}"
        report["regressions"]["p1_panels_and_comfort"] = vr_res

        # ------------------------------------------------------------------
        # 4. P1 Regression: Exposure vs Loaded Window Coverage
        # ------------------------------------------------------------------
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 50, windowStartHour: 12, windowWidthSec: 3600, exposureSec: 21600, playing: false })")
        await page.wait_for_timeout(300)
        cov_before = await page.evaluate("() => ({ cov: window.__FS_APP__.vrActions.getCoverageStatus(), btnHidden: document.getElementById('btn-expand-window').hidden })")
        assert cov_before["cov"]["exceedsLoaded"] is True and cov_before["btnHidden"] is False, f"Expected coverage warning: {cov_before}"

        await page.evaluate("() => window.__FS_APP__.vrActions.expandWindowToExposure()")
        await page.wait_for_timeout(800)
        cov_after = await page.evaluate("() => ({ cov: window.__FS_APP__.vrActions.getCoverageStatus(), widthSec: window.__FS_APP__.state.windowWidthSec })")
        assert cov_after["cov"]["exceedsLoaded"] is False and cov_after["widthSec"] == 21600, f"Window did not expand to 6h: {cov_after}"
        report["regressions"]["p1_exposure_coverage"] = {"before": cov_before, "after": cov_after}

        # ------------------------------------------------------------------
        # 5. Comparative Benchmarks & Screenshots across all 4 styles
        # ------------------------------------------------------------------
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 50, windowStartHour: 12, windowWidthSec: 3600, exposureSec: 3600, playheadSec: 3600, playing: false, staticMode: false, colorMode: 0, verticalScale: 2.5, cameraPreset: 'fountain' })")
        await page.wait_for_timeout(400)

        for style in ["lines", "ribbons", "streams", "tubes"]:
            await page.evaluate(f"() => window.__FS_APP__.setConfig({{ trailStyle: '{style}' }})")
            m = await sample_fps(page, 600)
            report["benchmarks"].append({
                "scenario": f"EPKK 50km 1h ({style})",
                "style": style,
                "points": m["pointCount"],
                "segments": m["segmentCount"],
                "vertices": m["gpu"]["vertexCount"] if m["gpu"] else 0,
                "gpuMb": round((m["gpu"]["gpuBytes"] if m["gpu"] else 0) / (1024 * 1024), 2),
                "buildMs": round(m["gpu"]["buildMs"], 1) if m["gpu"] else 0,
                "drawCalls": m["render"]["drawCalls"],
                "avgFrameMs": round(m["render"]["avgFrameMs"], 1),
            })

            if style == "streams":
                # Also test P1 Selection Callout Sprite in streams screenshot
                sel_ok = await page.evaluate("""async () => {
                    const app = window.__FS_APP__;
                    const ds = app.state.dataset;
                    // Pick a segment with a callsign near active playhead
                    let chosen = 0;
                    for (let i = 0; i < ds.segments.length; i++) {
                        if (ds.segments[i].callsign && ds.segments[i].count > 30) { chosen = i; break; }
                    }
                    await app.handleSelectSegment(chosen, ds.segments[chosen]);
                    return !!app.scene.selectionSprite;
                }""")
                assert sel_ok, "Selection callout sprite was not created!"
                report["regressions"]["p1_selection_callout"] = {"spriteCreated": sel_ok}
                await page.wait_for_timeout(350)
                await page.screenshot(path=f"{SHOT_DIR}/m3.1-epkk-streams.png")
                await page.evaluate("() => window.__FS_APP__.clearSelection()")
            else:
                await page.screenshot(path=f"{SHOT_DIR}/m3.1-epkk-{style}.png")

        # EPKK 24h benchmark
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 50, windowStartHour: 0, windowWidthSec: 86400, exposureSec: 86400, staticMode: true, trailStyle: 'ribbons', playing: false })")
        await page.wait_for_timeout(500)
        for style in ["lines", "ribbons", "tubes"]:
            await page.evaluate(f"() => window.__FS_APP__.setConfig({{ trailStyle: '{style}' }})")
            m = await sample_fps(page, 600)
            report["benchmarks"].append({
                "scenario": f"EPKK 50km 24h ({style})",
                "style": style,
                "points": m["pointCount"],
                "segments": m["segmentCount"],
                "vertices": m["gpu"]["vertexCount"] if m["gpu"] else 0,
                "gpuMb": round((m["gpu"]["gpuBytes"] if m["gpu"] else 0) / (1024 * 1024), 2),
                "buildMs": round(m["gpu"]["buildMs"], 1) if m["gpu"] else 0,
                "drawCalls": m["render"]["drawCalls"],
                "avgFrameMs": round(m["render"]["avgFrameMs"], 1),
            })

        # EGLL 1h & 24h benchmarks + screenshot
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EGLL', radiusKm: 50, windowStartHour: 12, windowWidthSec: 3600, exposureSec: 3600, playheadSec: 3600, staticMode: false, trailStyle: 'ribbons', playing: false, cameraPreset: 'fountain' })")
        await page.wait_for_timeout(500)
        for style in ["lines", "ribbons", "streams", "tubes"]:
            await page.evaluate(f"() => window.__FS_APP__.setConfig({{ trailStyle: '{style}' }})")
            m = await sample_fps(page, 600)
            report["benchmarks"].append({
                "scenario": f"EGLL 50km 1h ({style})",
                "style": style,
                "points": m["pointCount"],
                "segments": m["segmentCount"],
                "vertices": m["gpu"]["vertexCount"] if m["gpu"] else 0,
                "gpuMb": round((m["gpu"]["gpuBytes"] if m["gpu"] else 0) / (1024 * 1024), 2),
                "buildMs": round(m["gpu"]["buildMs"], 1) if m["gpu"] else 0,
                "drawCalls": m["render"]["drawCalls"],
                "avgFrameMs": round(m["render"]["avgFrameMs"], 1),
            })

        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EGLL', radiusKm: 50, windowStartHour: 0, windowWidthSec: 86400, exposureSec: 86400, staticMode: true, trailStyle: 'ribbons', playing: false, cameraPreset: 'fountain' })")
        await page.wait_for_timeout(600)
        for style in ["lines", "ribbons", "tubes"]:
            await page.evaluate(f"() => window.__FS_APP__.setConfig({{ trailStyle: '{style}' }})")
            m = await sample_fps(page, 700)
            report["benchmarks"].append({
                "scenario": f"EGLL 50km 24h ({style})",
                "style": style,
                "points": m["pointCount"],
                "segments": m["segmentCount"],
                "vertices": m["gpu"]["vertexCount"] if m["gpu"] else 0,
                "gpuMb": round((m["gpu"]["gpuBytes"] if m["gpu"] else 0) / (1024 * 1024), 2),
                "buildMs": round(m["gpu"]["buildMs"], 1) if m["gpu"] else 0,
                "drawCalls": m["render"]["drawCalls"],
                "avgFrameMs": round(m["render"]["avgFrameMs"], 1),
            })
            if style == "ribbons":
                await page.screenshot(path=f"{SHOT_DIR}/m3.1-egll-ribbons-24h.png")

        # VR Panels Preview screenshot (verify fixed zero-overlap control deck & drag headers)
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 50, windowStartHour: 12, windowWidthSec: 3600, exposureSec: 10800, staticMode: false, trailStyle: 'ribbons', playing: false })")
        await page.wait_for_timeout(400)
        await page.click("#btn-vr-preview")
        await page.wait_for_timeout(500)
        await page.screenshot(path=f"{SHOT_DIR}/m3.1-vr-panels-fixed.png")

        report["console_errors"] = console_errors
        report["page_errors"] = page_errors
        print(json.dumps(report, indent=2))
        await browser.close()

        assert len(console_errors) == 0, f"Console errors: {console_errors}"
        assert len(page_errors) == 0, f"Page errors: {page_errors}"


if __name__ == "__main__":
    asyncio.run(main())
