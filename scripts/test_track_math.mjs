import assert from 'node:assert/strict';
import {
  buildParallelTransportFrames,
  computeStabilizedHeading,
  hasRenderableAltitude,
} from '../web/static/track-math.js';

// 1. N203DS / missing-altitude regression tests
assert.equal(hasRenderableAltitude(28325, 0), true, 'Airborne valid altitude');
assert.equal(hasRenderableAltitude(0, 0), true, 'Airborne explicit 0 ft');
assert.equal(hasRenderableAltitude(NaN, 1), true, 'Confirmed on_ground with null altitude is valid');
assert.equal(hasRenderableAltitude(null, true), true, 'Confirmed boolean on_ground with null altitude is valid');
assert.equal(hasRenderableAltitude(NaN, 0), false, 'Airborne NaN altitude must NOT render at 0');
assert.equal(hasRenderableAltitude(NaN, 2), false, 'Unknown ground + NaN altitude (N203DS pattern) must NOT render at 0');
assert.equal(hasRenderableAltitude(null, null), false, 'Null alt + null on_ground must NOT render at 0');
assert.equal(hasRenderableAltitude(undefined, 2), false, 'Undefined alt + unknown ground must NOT render at 0');

// 2. Parallel transport continuity test (curved 3D helix — zero abrupt twists!)
const nPts = 24;
const helix = new Float32Array(nPts * 3);
for (let i = 0; i < nPts; i++) {
  const t = (i / (nPts - 1)) * Math.PI * 1.5;
  helix[i * 3] = Math.cos(t) * 10;
  helix[i * 3 + 1] = i * 0.6;
  helix[i * 3 + 2] = Math.sin(t) * 10;
}
const frames = buildParallelTransportFrames(helix, nPts);
for (let i = 0; i < nPts; i++) {
  const ux = frames.u[i * 3], uy = frames.u[i * 3 + 1], uz = frames.u[i * 3 + 2];
  const wx = frames.w[i * 3], wy = frames.w[i * 3 + 1], wz = frames.w[i * 3 + 2];
  const tx = frames.tangents[i * 3], ty = frames.tangents[i * 3 + 1], tz = frames.tangents[i * 3 + 2];

  // Orthonormality check
  assert.ok(Math.abs(Math.hypot(ux, uy, uz) - 1) < 1e-4, `u[${i}] unit length`);
  assert.ok(Math.abs(Math.hypot(wx, wy, wz) - 1) < 1e-4, `w[${i}] unit length`);
  assert.ok(Math.abs(ux * tx + uy * ty + uz * tz) < 1e-4, `u[${i}] perpendicular to tangent`);
  assert.ok(Math.abs(ux * wx + uy * wy + uz * wz) < 1e-4, `u[${i}] perpendicular to w[${i}]`);

  // Continuity check: consecutive u vectors must have high positive dot product (no flip!)
  if (i > 0) {
    const pux = frames.u[(i - 1) * 3], puy = frames.u[(i - 1) * 3 + 1], puz = frames.u[(i - 1) * 3 + 2];
    const dot = ux * pux + uy * puy + uz * puz;
    assert.ok(dot > 0.92, `Frame twist continuity at ${i}: dot=${dot}`);
  }
}

// 3. Stabilized ground-ops heading test (ADS-B taxi jitter must not flip heading 180 deg)
// Aircraft taxiing east (+x) with 5m backwards jitter on step 3->4
const taxi = new Float32Array([
  0.000, 0, 0.000, 0,
  0.015, 0, 0.002, 0,
  0.030, 0, -0.001, 0,
  0.045, 0, 0.001, 0,
  0.040, 0, -0.002, 0, // 5m backward GPS jitter!
  0.060, 0, 0.000, 0,
  0.080, 0, 0.001, 0,
]);
const dirOut = [0, 0, 0];
computeStabilizedHeading(taxi, 0, 6, 3, 4, true, dirOut);
assert.ok(dirOut[0] > 0.95, `Stabilized taxi heading should remain east (+x), got dx=${dirOut[0]}`);
assert.equal(dirOut[1], 0, 'Ground heading should keep vertical component 0');

console.log('ALL track-math.js regression tests passed!');
