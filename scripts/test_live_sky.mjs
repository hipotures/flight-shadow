#!/usr/bin/env node
/**
 * Deterministic unit tests for M5 Live Sky frontend math, true-north calibration,
 * freshness classification, bounded kinematic prediction, sky-dome projection,
 * and WebXR capability detection.
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_FRESHNESS,
  SKY_DOME_RADIUS_M,
  classifyFreshness,
  computeLandmarkErrorDeg,
  computeYawOffsetDeg,
  declutterAngularLabels,
  detectWebXrCapabilities,
  enuToAzElRange,
  skyDomeRadiusForRange,
  enuToSkyDome,
  extrapolateEnu,
} from '../web/static/live-sky.js';

// 1. Sky-dome projection preserves unit direction and fixed radius
{
  const [x, y, z] = enuToSkyDome([3000, 4000, 5000], SKY_DOME_RADIUS_M);
  const r = Math.hypot(x, y, z);
  assert(Math.abs(r - SKY_DOME_RADIUS_M) < 1e-6, `expected radius ${SKY_DOME_RADIUS_M}, got ${r}`);
  assert(x > 0, 'East maps to +X');
  assert(y > 0, 'Up maps to +Y');
  assert(z < 0, 'North maps to -Z');
}

// 2. ENU -> Azimuth/Elevation/Range
{
  const n = enuToAzElRange([0, 10000, 10000]);
  assert(Math.abs(n.azimuthDeg - 0) < 1e-6);
  assert(Math.abs(n.elevationDeg - 45) < 1e-6);
  const e = enuToAzElRange([10000, 0, 0]);
  assert(Math.abs(e.azimuthDeg - 90) < 1e-6);
  assert(Math.abs(e.elevationDeg - 0) < 1e-6);
}

// 3. True-north landmark calibration yaw offset
{
  // Landmark at East (90 deg true), controller aimed along -Z (0 deg XR) -> +90 deg
  const dy1 = computeYawOffsetDeg(90, [0, 0.05, -1]);
  assert(Math.abs(dy1 - 90) < 1e-6);
  // Landmark at North (0 deg true), controller aimed along +X (90 deg XR) -> -90 deg
  const dy2 = computeYawOffsetDeg(0, [1, 0, 0]);
  assert(Math.abs(dy2 - -90) < 1e-6);
  // Purely vertical sightline must throw
  assert.throws(() => computeYawOffsetDeg(90, [0, 1, 0]));
}

// 4. Freshness transitions (LIVE -> PREDICTED -> STALE -> EXPIRED)
{
  assert.equal(classifyFreshness(2.5), 'LIVE');
  assert.equal(classifyFreshness(5.0), 'PREDICTED');
  assert.equal(classifyFreshness(15.0), 'PREDICTED');
  assert.equal(classifyFreshness(15.1), 'STALE');
  assert.equal(classifyFreshness(60.0), 'STALE');
  assert.equal(classifyFreshness(60.5), 'EXPIRED');
}

// 5. Bounded kinematic extrapolation stops at predictMaxS and never fabricates missing altitude
{
  const t0 = 1797280000000;
  const ac = {
    source_observed_ms: t0,
    measured_enu_m: [1000, 2000, 3000],
    alt_m: 3000,
    on_ground: false,
    ground_speed_kt: 200, // 102.8889 m/s
    track_deg: 90, // East
    vertical_rate_fpm: 1000, // 5.08 m/s
  };
  const p10 = extrapolateEnu(ac, t0 + 10000, DEFAULT_FRESHNESS);
  assert.equal(p10.freshness, 'PREDICTED');
  assert.equal(p10.isPredicted, true);
  assert(Math.abs(p10.enu[0] - (1000 + 1028.889)) < 1.0);
  assert(Math.abs(p10.enu[2] - (3000 + 50.8)) < 0.5);

  // At +40 s (STALE), extrapolation MUST stop strictly at 15 s
  const p40 = extrapolateEnu(ac, t0 + 40000, DEFAULT_FRESHNESS);
  assert.equal(p40.freshness, 'STALE');
  assert.equal(p40.predAgeS, 15.0);
  assert(Math.abs(p40.enu[0] - (1000 + 102.8889 * 15)) < 1.0);

  // Missing airborne altitude: vertical rate must NOT be applied
  const acNoAlt = { ...ac, alt_m: null };
  const pNoAlt = extrapolateEnu(acNoAlt, t0 + 10000, DEFAULT_FRESHNESS);
  assert.equal(pNoAlt.enu[2], 3000);
}

// 6. WebXR capability detection handles desktop, VR-only, and Quest 3 AR+VR cleanly
{
  const desk = await detectWebXrCapabilities(null);
  assert.deepEqual(desk, { webxr: false, immersiveVr: false, immersiveAr: false });

  const quest3Mock = {
    xr: {
      isSessionSupported: async (mode) => mode === 'immersive-vr' || mode === 'immersive-ar',
    },
  };
  const q3 = await detectWebXrCapabilities(quest3Mock);
  assert.deepEqual(q3, { webxr: true, immersiveVr: true, immersiveAr: true });

  const vrOnlyMock = {
    xr: {
      isSessionSupported: async (mode) => mode === 'immersive-vr',
    },
  };
  const vrOnly = await detectWebXrCapabilities(vrOnlyMock);
  assert.deepEqual(vrOnly, { webxr: true, immersiveVr: true, immersiveAr: false });
}

// 7. Monotonic radial depth ordering on the sky dome (closer aircraft always have smaller radius)
{
  const rNear = skyDomeRadiusForRange(2000);
  const rMid = skyDomeRadiusForRange(25000);
  const rFar = skyDomeRadiusForRange(120000);
  assert(rNear >= 200 && rFar <= 248);
  assert(rNear < rMid && rMid < rFar);
}

// 8. Angular label decluttering keeps only the closest label in an overlapping direction
{
  const candidates = [
    { icao: 'near', azDeg: 90, elDeg: 15, priority: 3000, isHov: false },
    { icao: 'far_same_dir', azDeg: 91.5, elDeg: 15.8, priority: 45000, isHov: false },
    { icao: 'other_dir', azDeg: 180, elDeg: 20, priority: 60000, isHov: false },
    { icao: 'hovered_far', azDeg: 91.0, elDeg: 15.2, priority: -1e9, isHov: true },
  ].sort((a, b) => a.priority - b.priority);

  // Without hover: near + other_dir kept, far_same_dir suppressed
  const noHov = declutterAngularLabels(
    candidates.filter((c) => !c.isHov),
    [],
    1.0,
    18
  );
  assert.deepEqual(
    noHov.map((c) => c.icao),
    ['near', 'other_dir']
  );

  // With hovered aircraft in same cluster: hovered is always shown
  const withHov = declutterAngularLabels(candidates, [], 1.0, 18);
  assert(withHov.some((c) => c.icao === 'hovered_far'));
}

// 9. Landmark parallax error angle (>= 1 deg for close landmarks, < 1 deg for distant ones)
{
  const err100m = computeLandmarkErrorDeg(100, 10);
  const err3km = computeLandmarkErrorDeg(3000, 10);
  assert(err100m > 5.0 && err100m < 6.5);
  assert(err3km < 0.25);
}

console.log('test_live_sky.mjs: ALL TESTS PASSED');
