#!/usr/bin/env node
/**
 * Deterministic unit tests for M4 Flow binary format (FSF1) & client-side flow logic.
 */
import assert from 'node:assert/strict';

function buildSyntheticFsf1({ h3Res = 6, limitHit = false, precomputed = true }) {
  // 44-byte header + 2 cells (88 bytes) + 1 stream (20 + 2*28 = 76) + 1 corridor (24 + 2*24 = 72)
  const buf = new ArrayBuffer(44 + 88 + 76 + 72);
  const dv = new DataView(buf);
  dv.setUint8(0, 'F'.charCodeAt(0));
  dv.setUint8(1, 'S'.charCodeAt(0));
  dv.setUint8(2, 'F'.charCodeAt(0));
  dv.setUint8(3, '1'.charCodeAt(0));
  dv.setUint16(4, 1, true);
  dv.setUint8(6, h3Res);
  dv.setUint8(7, (limitHit ? 1 : 0) | (precomputed ? 2 : 0));
  dv.setFloat32(8, 168.0, true); // 7 days
  dv.setFloat32(12, 36.13, true);
  dv.setUint32(16, 2, true); // 2 cells
  dv.setUint32(20, 1, true); // 1 stream
  dv.setUint32(24, 1, true); // 1 corridor
  dv.setBigUint64(28, 50000n, true);
  dv.setBigUint64(36, 420n, true);

  let off = 44;
  // Cell 0: Eastbound 90 deg, climb
  dv.setFloat32(off, 50.08, true);
  dv.setFloat32(off + 4, 19.78, true);
  dv.setFloat32(off + 8, 3000.0, true);
  dv.setFloat32(off + 12, 90.0, true);
  dv.setFloat32(off + 16, 0.94, true);
  dv.setFloat32(off + 20, 320.0, true);
  dv.setFloat32(off + 24, 1200.0, true);
  dv.setFloat32(off + 28, 0.04, true);
  dv.setUint32(off + 32, 210, true);
  dv.setUint32(off + 36, 150, true);
  dv.setUint8(off + 40, 2);
  dv.setUint8(off + 41, 2); // East
  dv.setUint8(off + 42, 1); // Climb
  off += 44;

  // Cell 1: Westbound 270 deg, descent (opposing flow)
  dv.setFloat32(off, 50.08, true);
  dv.setFloat32(off + 4, 19.78, true);
  dv.setFloat32(off + 8, 3000.0, true);
  dv.setFloat32(off + 12, 270.0, true);
  dv.setFloat32(off + 16, 0.91, true);
  dv.setFloat32(off + 20, 280.0, true);
  dv.setFloat32(off + 24, -900.0, true);
  dv.setFloat32(off + 28, 0.04, true);
  dv.setUint32(off + 32, 210, true);
  dv.setUint32(off + 36, 145, true);
  dv.setUint8(off + 40, 2);
  dv.setUint8(off + 41, 6); // West
  dv.setUint8(off + 42, 2); // Descent
  off += 44;

  // Stream 0 (2 nodes)
  dv.setUint32(off, 1, true);
  dv.setUint32(off + 4, 420, true);
  dv.setUint32(off + 8, 210, true);
  dv.setFloat32(off + 12, 90.0, true);
  dv.setUint16(off + 16, 2, true);
  dv.setUint8(off + 18, 2);
  dv.setUint8(off + 19, 3);
  off += 20;
  for (let j = 0; j < 2; j++) {
    dv.setFloat32(off, 50.08, true);
    dv.setFloat32(off + 4, 19.78 + j * 0.05, true);
    dv.setFloat32(off + 8, 9500.0, true);
    dv.setFloat32(off + 12, 90.0, true);
    dv.setFloat32(off + 16, 0.93, true);
    dv.setFloat32(off + 20, 0.05, true);
    dv.setUint32(off + 24, 210, true);
    off += 28;
  }

  // Corridor 0 (2 nodes)
  dv.setUint32(off, 1, true);
  dv.setUint32(off + 4, 420, true);
  dv.setFloat32(off + 8, 3.5, true);
  dv.setFloat32(off + 12, 0.9, true);
  dv.setFloat32(off + 16, 90.0, true);
  dv.setUint16(off + 20, 2, true);
  dv.setUint8(off + 22, 2);
  dv.setUint8(off + 23, 3);
  off += 24;
  for (let j = 0; j < 2; j++) {
    dv.setFloat32(off, 50.08, true);
    dv.setFloat32(off + 4, 19.78 + j * 0.05, true);
    dv.setFloat32(off + 8, 9500.0, true);
    dv.setFloat32(off + 12, 90.0, true);
    dv.setFloat32(off + 16, 0.93, true);
    dv.setUint32(off + 20, 210, true);
    off += 24;
  }

  assert.equal(off, buf.byteLength);
  return buf;
}

// Simulate worker message handler via minimal self shim
const posted = [];
globalThis.self = {
  onmessage: null,
  postMessage(data, _transfers) {
    posted.push(data);
  },
};

await import('../web/static/flow-worker.js');
assert.equal(typeof globalThis.self.onmessage, 'function', 'flow-worker registers onmessage');

const buf = buildSyntheticFsf1({ h3Res: 6, limitHit: false, precomputed: true });
globalThis.self.onmessage({
  data: {
    type: 'build',
    jobId: 42,
    buffer: buf,
    originLat: 50.0777,
    originLon: 19.7848,
    originAltM: 241,
  },
});

assert.equal(posted.length, 1);
const res = posted[0];
assert.equal(res.type, 'built', `worker error: ${res.error}`);
assert.equal(res.jobId, 42);
assert.equal(res.meta.h3Res, 6);
assert.equal(res.meta.sourceTable, 'flow_cells_hourly');
assert.equal(res.meta.totalCrossings, 420);
assert.equal(res.meta.cellCount, 2);
assert.ok(res.streamGeom.vertexCount > 0, 'stream geometry built');
assert.ok(res.corridorEnvGeom.vertexCount > 0, 'corridor envelope built');
assert.ok(res.corridorCoreGeom.vertexCount > 0, 'corridor core built');
assert.equal(res.arrows.count, 2, 'both opposing flow arrows preserved');

// Verify opposing arrows point in opposite X directions and have distinct colors
const dx0 = res.arrows.dir[0];
const dx1 = res.arrows.dir[3];
assert.ok(dx0 > 0.7 && dx1 < -0.7, `expected opposing arrows, got dx0=${dx0}, dx1=${dx1}`);
const r0 = res.arrows.color[0];
const b0 = res.arrows.color[2];
const r1 = res.arrows.color[3];
const b1 = res.arrows.color[5];
assert.ok(b0 > r0, 'climb/east arrow should be cool cyan-blue');
assert.ok(r1 > b1, 'descent/west arrow should be warm amber-gold');

console.log('test_flow_layer.mjs: ALL TESTS PASSED');
