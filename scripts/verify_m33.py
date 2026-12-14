import json
import os
import sys
import time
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
        page.wait_for_function("() => window.__FS_APP__ && window.__FS_APP__.state.dataset", timeout=20000)

        # 1. Verify P0: Panel depthTest/depthWrite, Follow Observer anchoring, Lock Panels, Recenter & Reset
        p0 = page.evaluate("""() => {
          const { vrPanels, vrControls, scene } = window.__FS_APP__;
          vrControls.onEnterVr();
          vrPanels.update();

          // Depth occlusion material properties
          const depthOk = Object.values(vrPanels.panels).every(
            p => p.mesh.material.depthTest === true && p.mesh.material.depthWrite === true
          );

          // Follow Observer default: panels root is parented under #rig
          const rigObj = document.getElementById('rig').object3D;
          const sceneObj = document.getElementById('fs-scene').object3D;
          const followParentOk = vrPanels.anchorMode === 'follow' && vrPanels.root.parent === rigObj;

          // Move rig -> panels world position follows; rotate cam (head gaze) -> panels world pos stays fixed!
          const pBefore = new THREE.Vector3();
          vrPanels.panels.ctrl.mesh.getWorldPosition(pBefore);
          rigObj.position.set(3.5, 1.2, -2.0);
          rigObj.updateMatrixWorld(true);
          const pAfterRig = new THREE.Vector3();
          vrPanels.panels.ctrl.mesh.getWorldPosition(pAfterRig);
          const followedRig = Math.abs((pAfterRig.x - pBefore.x) - 3.5) < 1e-3 && Math.abs((pAfterRig.y - pBefore.y) - 1.2) < 1e-3;

          const camObj = document.getElementById('cam').object3D;
          camObj.rotation.set(0.3, 0.9, 0.1);
          camObj.updateMatrixWorld(true);
          const pAfterHead = new THREE.Vector3();
          vrPanels.panels.ctrl.mesh.getWorldPosition(pAfterHead);
          const gazeIndependent = pAfterHead.distanceTo(pAfterRig) < 1e-4;

          // Switch to World Locked -> moving rig must NOT move panels
          vrPanels.setAnchorMode('world');
          const worldParentOk = vrPanels.root.parent === sceneObj;
          const pWorldBefore = new THREE.Vector3();
          vrPanels.panels.ctrl.mesh.getWorldPosition(pWorldBefore);
          rigObj.position.set(6.0, 2.0, 1.0);
          rigObj.updateMatrixWorld(true);
          const pWorldAfter = new THREE.Vector3();
          vrPanels.panels.ctrl.mesh.getWorldPosition(pWorldAfter);
          const worldLockedOk = pWorldBefore.distanceTo(pWorldAfter) < 1e-4;

          // Restore Follow mode & reset rig
          vrPanels.setAnchorMode('follow');
          rigObj.position.set(0, 0, 0);
          camObj.rotation.set(0, 0, 0);
          rigObj.updateMatrixWorld(true);

          // Test panel grab orientation continuity (zero jump on grab, roll ~ 0 after drag)
          const nav = vrPanels.panels.nav;
          const qStart = nav.mesh.quaternion.clone();
          vrPanels.root.updateMatrixWorld(true);
          const navWorld = new THREE.Vector3();
          nav.mesh.getWorldPosition(navWorld);
          vrControls.draggingPanel = {
            hand: 'left',
            panel: nav,
            dist: 1.8,
            offsetWorld: new THREE.Vector3(0, 0, 0),
          };
          // Zero instant jump before first tick
          const zeroJumpOnGrab = nav.mesh.quaternion.angleTo(qStart) < 1e-5;

          // Simulate smooth drag ticks
          for (let i = 0; i < 30; i++) vrControls.tick(16);
          const eulerAfter = new THREE.Euler().setFromQuaternion(nav.mesh.quaternion, 'YXZ');
          const rollFreeAfterDrag = Math.abs(eulerAfter.z) < 0.05;

          // Simultaneous two-controller raycasting while left hand drags panel:
          // Aim right controller directly at info panel center (+44 deg right, unoccluded by nav) ->
          // beam must terminate cleanly on info, not pass through!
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
          const rightReticleVis = vrControls.beams.right.reticle.visible;
          const rp = vrControls.beams.right.positions;
          const rightLen = Math.hypot(rp[3] - rp[0], rp[4] - rp[1], rp[5] - rp[2]);
          const expectedDist = new THREE.Vector3(0, 1.3, 0).distanceTo(infoWorld);
          const dualRayHitOk = rightReticleVis && Math.abs(rightLen - expectedDist) < 0.08;
          vrControls.getControllerRay = origRay;
          vrControls.draggingPanel = null;

          // Twist nav panel upside down, then Recenter -> must restore roll=0 facing head!
          nav.mesh.rotation.set(1.4, 2.5, 1.2);
          vrControls.recenterPanels();
          const eulerRecentered = new THREE.Euler().setFromQuaternion(nav.mesh.quaternion, 'YXZ');
          const recenterRestoresOrientation = Math.abs(eulerRecentered.z) < 0.05;

          // Reset Panel Layout
          vrControls.resetPanelLayout();
          const resetOk = Math.abs(nav.mesh.scale.x - 1.0) < 1e-4;

          return {
            depthOk,
            followParentOk,
            followedRig,
            gazeIndependent,
            worldParentOk,
            worldLockedOk,
            zeroJumpOnGrab,
            rollFreeAfterDrag,
            dualRayHitOk,
            recenterRestoresOrientation,
            resetOk,
          };
        }""")
        results["p0"] = p0
        for k, v in p0.items():
            assert v is True, f"P0 check failed: {k}={v}"

        # 2. Verify VR Settings panel + 0 widget overlaps across all 4 panels + Holdable numeric stepper
        p2_ui = page.evaluate("""() => {
          const { vrPanels, vrControls, scene, state } = window.__FS_APP__;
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
                if (ox > 1 && oy > 1) {
                  overlaps.push(`${name}: ${a.id} vs ${b.id}`);
                }
              }
            }
          }

          // Press-and-hold numeric test on ctrl:width:inc (zero geometry rebuilds!)
          const wBefore = state.trailWidthKm;
          const rebuildsBefore = scene.geometryRebuildCount;
          const incWidget = vrPanels.panels.ctrl.widgets.find(w => w.id === 'ctrl:width:inc');
          const origRay = vrControls._raycastPanel.bind(vrControls);
          vrControls._raycastPanel = (hand) => hand === 'right'
            ? { panel: vrPanels.panels.ctrl, widget: incWidget, frac: 0.5, distance: 1.5, point: new THREE.Vector3() }
            : null;
          vrControls._onTriggerDown('right');
          for (let i = 0; i < 12; i++) vrControls.tick(60); // 720ms -> initial + 3 repeats
          vrControls._onTriggerUp('right');
          vrControls._raycastPanel = origRay;
          const wAfter = state.trailWidthKm;
          const rebuildsAfter = scene.geometryRebuildCount;

          // Locomotion settings persistence
          vrControls.navSettings.turnMode = 'snap15';
          vrControls.navSettings.moveSensitivity = 0.5;
          vrControls.saveNavSettings();
          const savedNav = JSON.parse(localStorage.getItem('fs.vr.navSettings.v1') || '{}');
          vrControls.resetNavDefaults();

          vrPanels.toggleSettingsPanel();
          vrControls.onExitVr();

          return {
            overlaps,
            holdIncreasedWidth: wAfter > wBefore + 0.1,
            holdZeroRebuilds: rebuildsAfter === rebuildsBefore,
            navPersisted: savedNav.turnMode === 'snap15' && savedNav.moveSensitivity === 0.5,
            navResetOk: vrControls.navSettings.turnMode === 'snap30',
          };
        }""")
        results["p2_ui"] = p2_ui
        assert len(p2_ui["overlaps"]) == 0, f"VR widget overlaps: {p2_ui['overlaps']}"
        assert p2_ui["holdIncreasedWidth"], "Press-and-hold width did not repeat"
        assert p2_ui["holdZeroRebuilds"], "Press-and-hold triggered geometry rebuild"
        assert p2_ui["navPersisted"] and p2_ui["navResetOk"]

        # 3. Verify P1: Airport switch preference preservation + Adaptive Quality hysteresis & restoration
        # + Label billboarding/scaling/visibility + N203DS missing-altitude gap skipping + Tubes vertex count
        page.evaluate("""async () => {
          const app = window.__FS_APP__;
          app.vrActions.setTrailStyle('streams');
          app.vrActions.setQualityPreset('auto');
          app.state.exposureSec = 7200;
          app.state.intensity = 1.45;
          await app.setConfig({ airport: 'KJFK', radiusKm: 500, windowStartHour: 12, windowWidthSec: 3600 });
        }""")
        page.wait_for_function("() => window.__FS_APP__.state.airport && window.__FS_APP__.state.airport.icao_code === 'KJFK'", timeout=25000)

        p1 = page.evaluate("""() => {
          const { state, scene, vrControls } = window.__FS_APP__;
          const prefsPreserved =
            scene.trailStyle === 'streams' &&
            scene.effectiveTrailStyle === 'streams' &&
            scene.qualityPreset === 'auto' &&
            state.exposureSec === 7200 &&
            Math.abs(state.intensity - 1.45) < 1e-4 &&
            state.radiusKm === 500;

          // Check N203DS (a19d84) in 500km KJFK 12:00-13:00 dataset
          const ds = state.dataset;
          let n203Found = false;
          let n203InvalidAltCount = 0;
          let n203ValidAltCount = 0;
          for (const seg of ds.segments) {
            if (seg.icao === 'a19d84' || (seg.callsign && seg.callsign.includes('N203DS'))) {
              n203Found = true;
              for (let i = seg.offset; i < seg.offset + seg.count; i++) {
                if (scene.pointAltValid[i] === 0) n203InvalidAltCount++;
                else n203ValidAltCount++;
              }
            }
          }

          // Adaptive Quality test: simulate sustained slow frames in VR -> must NOT overwrite trailStyle!
          // Must restore requested style when frame time recovers!
          scene.sceneEl.addState('vr-mode');
          scene.adaptiveCooldownUntilMs = 0;
          scene.frameTimes = new Array(50).fill(19.0);
          for (let i = 0; i < 4; i++) scene.evaluateAdaptiveQuality();
          const strideStep1 = scene.vertexStride;
          const styleStillRequested = scene.trailStyle === 'streams';
          // Push further to stride 3 -> then style step-down (re-seeding frameTimes after each rebuild)
          scene.adaptiveCooldownUntilMs = 0;
          scene.frameTimes = new Array(50).fill(19.0);
          for (let i = 0; i < 4; i++) scene.evaluateAdaptiveQuality();
          scene.adaptiveCooldownUntilMs = 0;
          scene.frameTimes = new Array(50).fill(19.0);
          for (let i = 0; i < 4; i++) scene.evaluateAdaptiveQuality();
          const reducedToLines = scene.effectiveTrailStyle === 'lines' && scene.trailStyle === 'streams' && scene.adaptiveReduced === true;
          // Now simulate fast 9ms frames -> must restore back to streams!
          scene.frameTimes = new Array(50).fill(9.0);
          scene.adaptiveCooldownUntilMs = 0;
          for (let i = 0; i < 6; i++) scene.evaluateAdaptiveQuality();
          const restoredToStreams = scene.effectiveTrailStyle === 'streams';
          scene.sceneEl.removeState('vr-mode');
          scene.setQualityPreset('auto');

          // Label bounded scaling when zoomed close into JFK (worldScale = 0.25)
          scene.worldObj.scale.setScalar(0.25);
          scene._updateLabelBillboards();
          const apLbl = scene.contextLabels[1]; // JFK anchor label
          const apWorldW = apLbl ? apLbl.scale.x * 0.25 : 999;
          const labelBounded = apWorldW >= 0.05 && apWorldW <= 0.35; // physical meters, never huge!

          // Global labels OFF hides labels without hiding runways or nearby airport points
          scene.setLabelSettings({ global: false });
          const labelsHiddenOk = apLbl.visible === false && scene.runwayGroup.visible === true && scene.nearbyGroup.visible === true;
          scene.setLabelSettings({ global: true });
          scene.worldObj.scale.setScalar(1.0);

          // Trajectory selection + empty-space deselection
          scene.setSelectedSegmentIndex(0);
          const selOk = scene.selectedSegIdx === 0;
          window.__FS_APP__.handleSelectSegment(-1, null);
          const deselOk = scene.selectedSegIdx === -1;

          // Spatial Tubes continuity & vertex count vs old 6*edges
          const tubeStats = scene.setTrailStyle('tubes');
          const tubeVerts = tubeStats.vertexCount;
          const tubeIdx = tubeStats.indexCount;

          return {
            prefsPreserved,
            n203Found,
            n203InvalidAltCount,
            n203ValidAltCount,
            strideStep1,
            styleStillRequested,
            reducedToLines,
            restoredToStreams,
            apWorldW: Number(apWorldW.toFixed(3)),
            labelBounded,
            labelsHiddenOk,
            selOk,
            deselOk,
            tubeVerts,
            tubeIdx,
          };
        }""")
        results["p1"] = p1
        assert p1["prefsPreserved"], f"Prefs not preserved: {p1}"
        assert p1["n203Found"] and p1["n203InvalidAltCount"] > 0, f"N203DS missing-alt detection failed: {p1}"
        assert p1["styleStillRequested"] and p1["reducedToLines"] and p1["restoredToStreams"], f"Adaptive quality failed: {p1}"
        assert p1["labelBounded"] and p1["labelsHiddenOk"], f"Label check failed: {p1}"
        assert p1["selOk"] and p1["deselOk"], f"Selection/deselection failed: {p1}"

        # 4. Verify Direct Airport Hover, Selection & Teleportation (EPKK -> EPKT)
        page.evaluate("""async () => {
          await window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 100, windowStartHour: 12, windowWidthSec: 3600, nearbyMode: 'major', trailStyle: 'ribbons' });
        }""")
        page.wait_for_function("() => window.__FS_APP__.state.airport && window.__FS_APP__.state.airport.icao_code === 'EPKK' && window.__FS_APP__.scene.nearbyMarkers.length > 0", timeout=20000)

        ap_test = page.evaluate("""() => {
          const { scene, vrControls, state } = window.__FS_APP__;
          const epkt = scene.nearbyMarkers.find(m => m.code === 'EPKT');
          if (!epkt) return { epktFound: false };
          scene.setHoveredAirport('EPKT');
          const hoverRingVis = scene.airportHoverRing && scene.airportHoverRing.visible;
          window.__FS_APP__.handleSelectNearbyAirport(epkt.item);
          const selectRingVis = scene.airportSelectRing && scene.airportSelectRing.visible;
          return { epktFound: true, hoverRingVis, selectRingVis };
        }""")
        results["airport_ux"] = ap_test
        assert ap_test["epktFound"] and ap_test["hoverRingVis"] and ap_test["selectRingVis"], f"Airport UX failed: {ap_test}"

        # 5. Benchmarks (Section 19): EPKK & KJFK across 100/250/500 km, 15m/1h/6h/24h, 4 styles
        benchmarks = []
        cases = [
            ("EPKK", 100, 900, "ribbons", False),
            ("EPKK", 100, 3600, "ribbons", False),
            ("EPKK", 100, 3600, "streams", False),
            ("EPKK", 100, 3600, "tubes", False),
            ("EPKK", 100, 3600, "lines", False),
            ("EPKK", 250, 21600, "ribbons", True),
            ("KJFK", 100, 3600, "streams", False),
            ("KJFK", 250, 3600, "streams", False),
            ("KJFK", 250, 3600, "tubes", False),
            ("KJFK", 500, 3600, "streams", False),
            ("KJFK", 500, 86400, "streams", True),
        ]
        for ap, rad, win_s, style, static_m in cases:
            m = page.evaluate(
                """async ({ ap, rad, win_s, style, static_m }) => {
                  const app = window.__FS_APP__;
                  await app.setConfig({
                    airport: ap,
                    radiusKm: rad,
                    windowStartHour: win_s >= 86400 ? 0 : 12,
                    windowWidthSec: win_s,
                    trailStyle: style,
                    staticMode: static_m,
                  });
                  const met = app.getMetrics();
                  return {
                    airport: ap,
                    radiusKm: rad,
                    windowSec: win_s,
                    style: met.render.effectiveTrailStyle,
                    mode: static_m ? 'accumulated' : 'replay',
                    points: met.pointCount,
                    segments: met.segmentCount,
                    limitHit: !!(met.api && met.api.limitHit),
                    apiMs: met.api ? Number(met.api.fetchMs.toFixed(1)) : null,
                    dbMs: met.api && met.api.timing ? met.api.timing.dbMs : null,
                    payloadKb: met.api ? Number((met.api.payloadBytes / 1024).toFixed(1)) : null,
                    vertices: met.gpu ? met.gpu.vertexCount : 0,
                    indices: met.gpu ? met.gpu.indexCount : 0,
                    gpuMb: met.gpu ? Number((met.gpu.gpuBytes / (1024 * 1024)).toFixed(2)) : 0,
                    buildMs: met.gpu ? Number(met.gpu.buildMs.toFixed(1)) : 0,
                    drawCalls: met.render.drawCalls,
                  };
                }""",
                {"ap": ap, "rad": rad, "win_s": win_s, "style": style, "static_m": static_m},
            )
            benchmarks.append(m)
        results["benchmarks"] = benchmarks
        results["errors"] = errors

        browser.close()

    print(json.dumps(results, indent=2))
    if errors:
        print("ERRORS DETECTED:", errors, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
