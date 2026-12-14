import json
import os
import sys
import urllib.request
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("FS_TEST_URL", "http://127.0.0.1:18080")


def main():
    errors = []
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
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.on("pageerror", lambda err: errors.append(f"PAGEERROR: {err}"))
        page.on(
            "console",
            lambda msg: errors.append(f"CONSOLE_ERROR: {msg.text}")
            if msg.type == "error"
            else None,
        )

        page.goto(BASE_URL, wait_until="networkidle", timeout=30000)
        page.wait_for_function("() => window.__FS_APP__ && window.__FS_APP__.state.dataset", timeout=25000)

        # 1. P0 XR Stability, Camera Ownership, Frame Pacing Diagnostics, Diagnostic Scene, Left-Grip Conflict, Ray Endpoint, Label Toggle
        p0_p1 = page.evaluate("""() => {
          const { vrPanels, vrControls, scene, state } = window.__FS_APP__;

          // Check renderer attributes (no preserveDrawingBuffer, foveationLevel=1)
          const sceneAttr = document.getElementById('fs-scene').getAttribute('renderer') || {};
          const noPreserveBuf = sceneAttr.preserveDrawingBuffer !== true;
          const foveationOk = Number(sceneAttr.foveationLevel) === 1;

          // Enter VR: camEl must be at identity (no duplicate 1.6m offset on top of local-floor!)
          vrControls.onEnterVr();
          const camPos = document.getElementById('cam').object3D.position;
          const camAtIdentity = camPos.lengthSq() < 1e-6;

          // Frame pacing diagnostics
          scene.frameTimes = [10.0, 11.0, 11.2, 11.5, 12.0, 12.1, 13.0, 14.0, 15.0, 18.0];
          const met = scene.getRenderMetrics();
          const pacingOk = met.p50Ms > 0 && met.p95Ms >= met.p50Ms && met.p99Ms >= met.p95Ms && met.maxFrameMs === 18.0;

          // Minimal XR Diagnostic Scene toggle
          scene.setDiagnosticMode(true);
          const diagOnOk = scene.diagnosticGroup.visible === true && scene.tracksGroup.visible === false;
          scene.setDiagnosticMode(false);
          const diagOffOk = scene.diagnosticGroup.visible === false && scene.tracksGroup.visible === true;

          // P1 Left-Grip + Left-Stick conflict test: holding leftGrip + pushing leftStick MUST NOT move rig!
          const rigObj = document.getElementById('rig').object3D;
          rigObj.position.set(0, 0, 0);
          vrControls._onGripDown('left');
          vrControls.leftStick.x = 1.0;
          vrControls.leftStick.y = -1.0;
          for (let i = 0; i < 10; i++) vrControls.tick(16);
          const leftGripNoRigMove = rigObj.position.lengthSq() < 1e-6 && vrControls.moveVel.lengthSq() < 1e-6;
          vrControls._onGripUp('left');
          vrControls.leftStick.x = 0;
          vrControls.leftStick.y = 0;

          // P1 Controller beam endpoint MUST match hit reticle position (zero panel penetration!)
          vrPanels.root.updateMatrixWorld(true);
          const infoWorld = new THREE.Vector3();
          vrPanels.panels.info.mesh.getWorldPosition(infoWorld);
          const origRay = vrControls.getControllerRay.bind(vrControls);
          vrControls.getControllerRay = (hand) => {
            if (hand === 'right') {
              const o = new THREE.Vector3(0, 1.3, 0);
              const d = infoWorld.clone().sub(o).normalize();
              return { origin: o, dir: d };
            }
            return origRay(hand);
          };
          vrControls.tick(16);
          const rp = vrControls.beams.right.positions;
          const retPos = vrControls.beams.right.reticle.position;
          const beamEndMatchesReticle =
            vrControls.beams.right.reticle.visible &&
            Math.hypot(rp[3] - retPos.x, rp[4] - retPos.y, rp[5] - retPos.z) < 1e-4;
          const beamDist = Math.hypot(rp[3] - rp[0], rp[4] - rp[1], rp[5] - rp[2]);
          const surfaceDist = new THREE.Vector3(0, 1.3, 0).distanceTo(infoWorld);
          const zeroPenetration = beamDist <= surfaceDist + 1e-3;
          vrControls.getControllerRay = origRay;

          // P1 Global label toggling repeated reliability (preserving individual category preferences!)
          scene.setLabelSettings({ global: true, airports: true, aircraft: false, runways: true });
          const lcEl = document.getElementById('lc');
          const states = [];
          for (let i = 0; i < 4; i++) {
            vrControls.lastLabelToggleMs = 0; // allow immediate synthetic press
            lcEl.dispatchEvent(new CustomEvent('thumbstickdown'));
            lcEl.dispatchEvent(new CustomEvent('thumbstickup'));
            states.push(scene.labelSettings.global);
          }
          const repeatedToggleOk = JSON.stringify(states) === JSON.stringify([false, true, false, true]);
          const categoryPreserved = scene.labelSettings.aircraft === false && scene.labelSettings.airports === true && scene.labelSettings.runways === true;
          scene.setLabelSettings({ global: true, airports: true, aircraft: true, runways: true });

          // P1 Label hierarchy: airport label > runway label in VR, adjustable labelSettings.scale
          scene.worldObj.scale.setScalar(0.15);
          scene._updateLabelBillboards();
          const apLbl = scene.contextLabels[1];
          const rwLbl = scene.runwayLabels[0];
          const apW = apLbl ? apLbl.scale.x * 0.15 : 0;
          const rwW = rwLbl ? rwLbl.scale.x * 0.15 : 0;
          const hierarchyOk = apW > rwW && apW >= 0.10 && rwW <= 0.14;
          scene.stepLabelScale(0.2);
          scene._updateLabelBillboards();
          const apWScaled = apLbl ? apLbl.scale.x * 0.15 : 0;
          const labelScaleWorks = apWScaled > apW;
          scene.stepLabelScale(-0.2);

          // P2 0 widget overlaps across all 4 VR panels (including new Label Size & XR Diag Scene & Flag for Investigation)
          vrPanels.toggleSettingsPanel();
          vrPanels.markDirty();
          vrPanels.update();
          const overlaps = [];
          for (const [name, p] of Object.entries(vrPanels.panels)) {
            const ws = p.widgets;
            for (let i = 0; i < ws.length; i++) {
              for (let j = i + 1; j < ws.length; j++) {
                const a = ws[i], b = ws[j];
                const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
                const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
                if (ox > 1 && oy > 1) overlaps.push(`${name}: ${a.id} vs ${b.id}`);
              }
            }
          }
          vrPanels.toggleSettingsPanel();

          // P1 Airport teleportation framing after extreme locomotion & zoom
          rigObj.position.set(15, 6, -12);
          scene.worldObj.scale.setScalar(0.75);
          scene.worldObj.position.set(8, -4, 9);
          vrControls.resetFramingForAirport(100);
          const framingResetOk =
            rigObj.position.lengthSq() < 1e-6 &&
            Math.abs(scene.worldObj.position.z - (-2.1)) < 1e-4 &&
            scene.worldObj.scale.x < 0.05;

          // P2 Refined Radar Shadow airport reticles are slender LineSegments (not thick solid RingGeometry)
          const reticleRefined =
            scene.airportHoverRing && scene.airportHoverRing.isLineSegments &&
            scene.airportSelectRing && scene.airportSelectRing.isLineSegments;

          vrControls.onExitVr();

          return {
            noPreserveBuf,
            foveationOk,
            camAtIdentity,
            pacingOk,
            diagOnOk,
            diagOffOk,
            leftGripNoRigMove,
            beamEndMatchesReticle,
            zeroPenetration,
            repeatedToggleOk,
            categoryPreserved,
            apW: Number(apW.toFixed(3)),
            rwW: Number(rwW.toFixed(3)),
            hierarchyOk,
            labelScaleWorks,
            overlaps,
            framingResetOk,
            reticleRefined,
          };
        }""")
        results["p0_p1"] = p0_p1
        for k, v in p0_p1.items():
            if k in ("apW", "rwW"):
                continue
            if k == "overlaps":
                assert len(v) == 0, f"VR widget overlaps: {v}"
            else:
                assert v is True, f"M3.4 check failed: {k}={v}"

        # 2. P0 Worker Teleportation + P1 Full-Route Style Consistency + P1 Selected Aircraft Label Occlusion + P2 8-sided Volumetric Tubes + P1 Persistent Investigation Lifecycle
        page.evaluate("""async () => {
          const app = window.__FS_APP__;
          await app.setConfig({ airport: 'KJFK', radiusKm: 100, windowStartHour: 12, windowWidthSec: 3600, trailStyle: 'tubes' });
          // Select first trajectory segment to trigger full-route fetch & callout
          await app.handleSelectSegment(0, app.state.dataset.segments[0]);
        }""")
        page.wait_for_function("() => window.__FS_APP__.state.selectedSegmentContext && window.__FS_APP__.scene.routeMesh", timeout=25000)

        p1_route_inv = page.evaluate("""async () => {
          const app = window.__FS_APP__;
          const { scene } = app;
          const mBefore = scene.getRenderMetrics();

          // Selected aircraft callout MUST have depthTest: true and renderOrder < panel renderOrder (20)
          const calloutDepthOk =
            scene.selectionSprite &&
            scene.selectionSprite.material.depthTest === true &&
            scene.selectionSprite.renderOrder < 20;

          // Full selected route must match active 'tubes' style (8 sides in Auto/High)
          const routeMatchesTubes = mBefore.routeStyle === 'tubes' && mBefore.tubeSides === 8;

          // Switch style to 'streams' -> full route must update to 'streams'!
          app.vrActions.setTrailStyle('streams');
          const mAfter = scene.getRenderMetrics();
          const routeUpdatesToStreams = mAfter.routeStyle === 'streams';

          // Pipeline stats from Web Worker non-blocking teleportation
          const pipe = mBefore.pipeline || {};
          const workerUsed = pipe.decodeMs >= 0 && pipe.uploadMs < 50;

          // Flag selected trajectory for persistent server-side investigation!
          const savedRes = await app.flagSelectedForInvestigation('horizontal_jump', 'Automated M3.4 verification');
          const invId = savedRes && savedRes.investigation ? savedRes.investigation.investigation_id : null;
          const invUiConfirmed = app.state.investigationStatus.state === 'saved' && app.state.investigationStatus.id === invId;

          return {
            calloutDepthOk,
            routeMatchesTubes,
            routeUpdatesToStreams,
            workerUsed,
            pipeline: pipe,
            invId,
            invUiConfirmed,
          };
        }""")
        results["p1_route_inv"] = p1_route_inv
        assert p1_route_inv["calloutDepthOk"], f"Callout occlusion failed: {p1_route_inv}"
        assert p1_route_inv["routeMatchesTubes"] and p1_route_inv["routeUpdatesToStreams"], f"Full route consistency failed: {p1_route_inv}"
        assert p1_route_inv["invId"] and p1_route_inv["invUiConfirmed"], f"Investigation persistence failed: {p1_route_inv}"

        # Verify GET and PATCH on persisted investigation via HTTP API, then clean up test row
        inv_id = p1_route_inv["invId"]
        with urllib.request.urlopen(f"{BASE_URL}/api/v1/investigations/{inv_id}") as resp:
            got = json.loads(resp.read().decode())
            assert got["investigation"]["investigation_id"] == inv_id
            assert got["investigation"]["status"] == "pending"

        patch_req = urllib.request.Request(
            f"{BASE_URL}/api/v1/investigations/{inv_id}",
            data=json.dumps({"status": "resolved", "analysis_notes": "Verified by M3.4 test"}).encode(),
            headers={"Content-Type": "application/json"},
            method="PATCH",
        )
        with urllib.request.urlopen(patch_req) as resp:
            patched = json.loads(resp.read().decode())
            assert patched["investigation"]["status"] == "resolved"

        # 3. Benchmark worker pipeline across EPKK & KJFK (small & large, volumetric tubes vs streams)
        benchmarks = []
        for ap, rad, win_s, style in [
            ("EPKK", 100, 3600, "tubes"),
            ("EPKK", 100, 3600, "streams"),
            ("KJFK", 250, 3600, "tubes"),
            ("KJFK", 250, 3600, "streams"),
            ("KJFK", 500, 86400, "streams"),
        ]:
            bm = page.evaluate(
                """async ({ ap, rad, win_s, style }) => {
                  const app = window.__FS_APP__;
                  await app.setConfig({
                    airport: ap,
                    radiusKm: rad,
                    windowStartHour: win_s >= 86400 ? 0 : 12,
                    windowWidthSec: win_s,
                    trailStyle: style,
                  });
                  const m = app.getMetrics();
                  return {
                    airport: ap,
                    radiusKm: rad,
                    windowSec: win_s,
                    style: m.render.effectiveTrailStyle,
                    tubeSides: m.render.tubeSides,
                    points: m.pointCount,
                    limitHit: !!(m.api && m.api.limitHit),
                    fetchMs: m.api ? Number(m.api.fetchMs.toFixed(1)) : null,
                    decodeMs: Number((m.render.pipeline.decodeMs || 0).toFixed(1)),
                    transformMs: Number((m.render.pipeline.transformMs || 0).toFixed(1)),
                    workerBuildMs: Number((m.render.pipeline.buildMs || 0).toFixed(1)),
                    mainUploadMs: Number((m.render.pipeline.uploadMs || 0).toFixed(1)),
                    disposeMs: Number((m.render.pipeline.disposeMs || 0).toFixed(1)),
                    vertices: m.gpu ? m.gpu.vertexCount : 0,
                    gpuMb: m.gpu ? Number((m.gpu.gpuBytes / (1024 * 1024)).toFixed(2)) : 0,
                  };
                }""",
                {"ap": ap, "rad": rad, "win_s": win_s, "style": style},
            )
            benchmarks.append(bm)
        results["benchmarks"] = benchmarks
        results["errors"] = errors
        browser.close()

    print(json.dumps(results, indent=2))
    if errors:
        print("ERRORS:", errors, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
