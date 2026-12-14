// Off-main-thread Web Worker for FlightShadow M3.4 non-blocking airport teleportation.
// Performs FSB1 binary decoding, WGS84->ECEF->ENU curved-Earth transformation,
// missing-altitude validation, and GPU vertex/index buffer construction using
// zero-copy Transferable ArrayBuffers so Meta Quest 3 WebXR head tracking never stalls.

import { FEET_TO_METERS, LocalEnuFrame } from './geo.js';
import { buildParallelTransportFrames, hasRenderableAltitude } from './track-math.js';

const INT32_MIN = -2147483648;
const INT16_MIN = -32768;

function decodeFsb1InWorker(buffer) {
  const dv = new DataView(buffer);
  if (
    dv.byteLength < 8 ||
    dv.getUint8(0) !== 0x46 ||
    dv.getUint8(1) !== 0x53 ||
    dv.getUint8(2) !== 0x42 ||
    dv.getUint8(3) !== 0x31
  ) {
    throw new Error('Invalid FSB1 binary header');
  }

  const metaLen = dv.getUint32(4, true);
  const metaBytes = new Uint8Array(buffer, 8, metaLen);
  const meta = JSON.parse(new TextDecoder().decode(metaBytes));

  const pad = (8 - ((8 + metaLen) % 8)) % 8;
  const dataOffset = 8 + metaLen + pad;
  const n = meta.point_count;

  const latDeg = new Float64Array(n);
  const lonDeg = new Float64Array(n);
  const altFt = new Float32Array(n);
  const tOffsetSec = new Float32Array(n);
  const vrateFpm = new Float32Array(n);
  const gsKt = new Float32Array(n);
  const flags = new Uint8Array(n);
  const onGround = new Uint8Array(n);

  let off = dataOffset;
  for (let i = 0; i < n; i++, off += 24) {
    latDeg[i] = dv.getInt32(off, true) * 1e-6;
    lonDeg[i] = dv.getInt32(off + 4, true) * 1e-6;
    const rawAlt = dv.getInt32(off + 8, true);
    altFt[i] = rawAlt === INT32_MIN ? NaN : rawAlt;
    tOffsetSec[i] = dv.getUint32(off + 12, true) * 0.001;
    const rawVr = dv.getInt16(off + 16, true);
    vrateFpm[i] = rawVr === INT16_MIN ? NaN : rawVr;
    const rawGs = dv.getUint16(off + 18, true);
    gsKt[i] = rawGs === 0xffff ? NaN : rawGs * 0.1;
    flags[i] = dv.getUint8(off + 20);
    onGround[i] = dv.getUint8(off + 21);
  }

  return {
    startMs: meta.start_ms,
    endMs: meta.end_ms,
    pointCount: n,
    segmentCount: meta.segment_count,
    limitHit: meta.limit_hit,
    segments: meta.segments,
    latDeg,
    lonDeg,
    altFt,
    tOffsetSec,
    vrateFpm,
    gsKt,
    flags,
    onGround,
  };
}

function buildGeometryBuffers(ds, coords, altValid, style, stride, verticalScale, tubeSides) {
  let totalEdges = 0;
  for (let s = 0; s < ds.segments.length; s++) {
    const seg = ds.segments[s];
    const start = seg.offset;
    const end = start + seg.count;
    const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
    for (let i = start; i + 1 < end; i += step) {
      const i0 = i;
      const i1 = Math.min(i + step, end - 1);
      if (altValid[i0] && altValid[i1]) totalEdges++;
    }
  }

  if (style === 'lines') {
    const vCount = totalEdges * 2;
    const pos = new Float32Array(vCount * 3);
    const aSurfY = new Float32Array(vCount);
    const aTime = new Float32Array(vCount);
    const aAlt = new Float32Array(vCount);
    const aVrate = new Float32Array(vCount);
    const aGround = new Float32Array(vCount);
    const aSegIdx = new Float32Array(vCount);

    let v = 0;
    for (let s = 0; s < ds.segments.length; s++) {
      const seg = ds.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
      for (let i = start; i + 1 < end; i += step) {
        const i0 = i;
        const i1 = Math.min(i + step, end - 1);
        if (!altValid[i0] || !altValid[i1]) continue;

        pos[v * 3] = coords[i0 * 4];
        pos[v * 3 + 1] = coords[i0 * 4 + 1];
        pos[v * 3 + 2] = coords[i0 * 4 + 2];
        aSurfY[v] = coords[i0 * 4 + 3];
        aTime[v] = ds.tOffsetSec[i0];
        aAlt[v] = Number.isFinite(ds.altFt[i0]) ? ds.altFt[i0] : 0;
        aVrate[v] = Number.isFinite(ds.vrateFpm[i0]) ? ds.vrateFpm[i0] : 0;
        aGround[v] = ds.onGround[i0];
        aSegIdx[v] = s;
        v++;

        pos[v * 3] = coords[i1 * 4];
        pos[v * 3 + 1] = coords[i1 * 4 + 1];
        pos[v * 3 + 2] = coords[i1 * 4 + 2];
        aSurfY[v] = coords[i1 * 4 + 3];
        aTime[v] = ds.tOffsetSec[i1];
        aAlt[v] = Number.isFinite(ds.altFt[i1]) ? ds.altFt[i1] : 0;
        aVrate[v] = Number.isFinite(ds.vrateFpm[i1]) ? ds.vrateFpm[i1] : 0;
        aGround[v] = ds.onGround[i1];
        aSegIdx[v] = s;
        v++;
      }
    }

    const gpuBytes =
      pos.byteLength + aSurfY.byteLength + aTime.byteLength + aAlt.byteLength +
      aVrate.byteLength + aGround.byteLength + aSegIdx.byteLength;
    return {
      kind: 'lines',
      vertexCount: vCount,
      indexCount: 0,
      gpuBytes,
      buffers: { pos, aSurfY, aTime, aAlt, aVrate, aGround, aSegIdx },
    };
  }

  if (style === 'tubes') {
    const sides = tubeSides || 8;
    const cosA = new Float32Array(sides);
    const sinA = new Float32Array(sides);
    for (let k = 0; k < sides; k++) {
      const ang = (k / sides) * Math.PI * 2;
      cosA[k] = Math.cos(ang);
      sinA[k] = Math.sin(ang);
    }

    const runs = [];
    let totalRings = 0;
    let tubeEdges = 0;
    for (let s = 0; s < ds.segments.length; s++) {
      const seg = ds.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
      let run = [];
      for (let i = start; i < end; i += step) {
        if (altValid[i]) run.push(i);
        else {
          if (run.length >= 2) {
            runs.push({ segIdx: s, indices: run });
            totalRings += run.length;
            tubeEdges += run.length - 1;
          }
          run = [];
        }
      }
      const last = end - 1;
      if (last > start && altValid[last] && (run.length === 0 || run[run.length - 1] !== last)) {
        run.push(last);
      }
      if (run.length >= 2) {
        runs.push({ segIdx: s, indices: run });
        totalRings += run.length;
        tubeEdges += run.length - 1;
      }
    }

    const vCount = totalRings * sides;
    const iCount = tubeEdges * sides * 6;
    const pos = new Float32Array(vCount * 3);
    const aSurfY = new Float32Array(vCount);
    const aRadial = new Float32Array(vCount * 3);
    const aTime = new Float32Array(vCount);
    const aAlt = new Float32Array(vCount);
    const aVrate = new Float32Array(vCount);
    const aGround = new Float32Array(vCount);
    const aSegIdx = new Float32Array(vCount);
    const indices = new Uint32Array(iCount);

    let v = 0;
    let idx = 0;
    for (const run of runs) {
      const rIdx = run.indices;
      const rLen = rIdx.length;
      const runPts = new Float32Array(rLen * 3);
      for (let r = 0; r < rLen; r++) {
        const b = rIdx[r] * 4;
        runPts[r * 3] = coords[b];
        runPts[r * 3 + 1] = coords[b + 3] + coords[b + 1] * verticalScale;
        runPts[r * 3 + 2] = coords[b + 2];
      }
      const frames = buildParallelTransportFrames(runPts, rLen);
      const ringBaseVertex = v;

      for (let r = 0; r < rLen; r++) {
        const pi = rIdx[r];
        const b = pi * 4;
        const ux = frames.u[r * 3], uy = frames.u[r * 3 + 1], uz = frames.u[r * 3 + 2];
        const wx = frames.w[r * 3], wy = frames.w[r * 3 + 1], wz = frames.w[r * 3 + 2];
        const altVal = Number.isFinite(ds.altFt[pi]) ? ds.altFt[pi] : 0;
        const vrVal = Number.isFinite(ds.vrateFpm[pi]) ? ds.vrateFpm[pi] : 0;
        const tVal = ds.tOffsetSec[pi];
        const gVal = ds.onGround[pi];

        for (let k = 0; k < sides; k++) {
          const rx = ux * cosA[k] + wx * sinA[k];
          const ry = uy * cosA[k] + wy * sinA[k];
          const rz = uz * cosA[k] + wz * sinA[k];
          pos[v * 3] = coords[b];
          pos[v * 3 + 1] = coords[b + 1];
          pos[v * 3 + 2] = coords[b + 2];
          aSurfY[v] = coords[b + 3];
          aRadial[v * 3] = rx;
          aRadial[v * 3 + 1] = ry;
          aRadial[v * 3 + 2] = rz;
          aTime[v] = tVal;
          aAlt[v] = altVal;
          aVrate[v] = vrVal;
          aGround[v] = gVal;
          aSegIdx[v] = run.segIdx;
          v++;
        }
      }

      for (let r = 0; r + 1 < rLen; r++) {
        const r0 = ringBaseVertex + r * sides;
        const r1 = ringBaseVertex + (r + 1) * sides;
        for (let k = 0; k < sides; k++) {
          const kNext = (k + 1) % sides;
          const a0 = r0 + k;
          const b0 = r0 + kNext;
          const a1 = r1 + k;
          const b1 = r1 + kNext;
          indices[idx++] = a0;
          indices[idx++] = b0;
          indices[idx++] = a1;
          indices[idx++] = a1;
          indices[idx++] = b0;
          indices[idx++] = b1;
        }
      }
    }

    const gpuBytes =
      pos.byteLength + aSurfY.byteLength + aRadial.byteLength + aTime.byteLength +
      aAlt.byteLength + aVrate.byteLength + aGround.byteLength + aSegIdx.byteLength + indices.byteLength;
    return {
      kind: 'tubes',
      sides,
      vertexCount: vCount,
      indexCount: iCount,
      gpuBytes,
      buffers: { pos, aSurfY, aRadial, aTime, aAlt, aVrate, aGround, aSegIdx, indices },
    };
  }

  // Ribbons / Streams
  const vCount = totalEdges * 4;
  const iCount = totalEdges * 6;
  const pos = new Float32Array(vCount * 3);
  const aSurfY = new Float32Array(vCount);
  const aTangent = new Float32Array(vCount * 3);
  const aSide = new Float32Array(vCount);
  const aTime = new Float32Array(vCount);
  const aAlt = new Float32Array(vCount);
  const aVrate = new Float32Array(vCount);
  const aGround = new Float32Array(vCount);
  const aSegIdx = new Float32Array(vCount);
  const aArcKm = new Float32Array(vCount);
  const indices = new Uint32Array(iCount);

  let v = 0;
  let idx = 0;
  for (let s = 0; s < ds.segments.length; s++) {
    const seg = ds.segments[s];
    const start = seg.offset;
    const end = start + seg.count;
    const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
    let arcKm = 0;
    for (let i = start; i + 1 < end; i += step) {
      const i0 = i;
      const i1 = Math.min(i + step, end - 1);
      if (!altValid[i0] || !altValid[i1]) continue;
      const b0 = i0 * 4;
      const b1 = i1 * 4;
      const dx = coords[b1] - coords[b0];
      const dy = coords[b1 + 1] - coords[b0 + 1];
      const dz = coords[b1 + 2] - coords[b0 + 2];
      const segLen = Math.hypot(dx, dy, dz);
      const invLen = segLen > 1e-6 ? 1 / segLen : 1;
      const tx = dx * invLen;
      const ty = dy * invLen;
      const tz = dz * invLen;
      const arc0 = arcKm;
      arcKm += segLen;
      const arc1 = arcKm;
      const vb = v;
      const alt0 = Number.isFinite(ds.altFt[i0]) ? ds.altFt[i0] : 0;
      const alt1 = Number.isFinite(ds.altFt[i1]) ? ds.altFt[i1] : 0;
      const vr0 = Number.isFinite(ds.vrateFpm[i0]) ? ds.vrateFpm[i0] : 0;
      const vr1 = Number.isFinite(ds.vrateFpm[i1]) ? ds.vrateFpm[i1] : 0;

      const emit = (bi, side, tSec, altF, vrF, gnd, arc) => {
        pos[v * 3] = coords[bi];
        pos[v * 3 + 1] = coords[bi + 1];
        pos[v * 3 + 2] = coords[bi + 2];
        aSurfY[v] = coords[bi + 3];
        aTangent[v * 3] = tx;
        aTangent[v * 3 + 1] = ty;
        aTangent[v * 3 + 2] = tz;
        aSide[v] = side;
        aTime[v] = tSec;
        aAlt[v] = altF;
        aVrate[v] = vrF;
        aGround[v] = gnd;
        aSegIdx[v] = s;
        aArcKm[v] = arc;
        v++;
      };
      emit(b0, -1, ds.tOffsetSec[i0], alt0, vr0, ds.onGround[i0], arc0);
      emit(b0, +1, ds.tOffsetSec[i0], alt0, vr0, ds.onGround[i0], arc0);
      emit(b1, -1, ds.tOffsetSec[i1], alt1, vr1, ds.onGround[i1], arc1);
      emit(b1, +1, ds.tOffsetSec[i1], alt1, vr1, ds.onGround[i1], arc1);

      indices[idx++] = vb;
      indices[idx++] = vb + 1;
      indices[idx++] = vb + 2;
      indices[idx++] = vb + 2;
      indices[idx++] = vb + 1;
      indices[idx++] = vb + 3;
    }
  }

  const gpuBytes =
    pos.byteLength + aSurfY.byteLength + aTangent.byteLength + aSide.byteLength +
    aTime.byteLength + aAlt.byteLength + aVrate.byteLength + aGround.byteLength +
    aSegIdx.byteLength + aArcKm.byteLength + indices.byteLength;
  return {
    kind: 'ribbons',
    isStream: style === 'streams',
    vertexCount: vCount,
    indexCount: iCount,
    gpuBytes,
    buffers: { pos, aSurfY, aTangent, aSide, aTime, aAlt, aVrate, aGround, aSegIdx, aArcKm, indices },
  };
}

self.onmessage = (ev) => {
  const { reqId, arrayBuf, originLat, originLon, originAltM, style, stride, verticalScale, tubeSides } = ev.data;
  try {
    const t0 = performance.now();
    const ds = decodeFsb1InWorker(arrayBuf);
    const decodeMs = performance.now() - t0;

    const t1 = performance.now();
    const frame = new LocalEnuFrame(originLat, originLon, originAltM);
    const n = ds.pointCount;
    const coords = new Float32Array(n * 4);
    const altValid = new Uint8Array(n);
    const tmp = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      const altFt = ds.altFt[i];
      const onGnd = ds.onGround[i];
      const isGround = onGnd === 1;
      altValid[i] = hasRenderableAltitude(altFt, onGnd) ? 1 : 0;
      const altM = isGround
        ? originAltM
        : Number.isFinite(altFt)
          ? altFt * FEET_TO_METERS
          : originAltM;
      frame.toSceneCurvedKm(ds.latDeg[i], ds.lonDeg[i], altM, tmp);
      coords[i * 4] = tmp[0];
      coords[i * 4 + 1] = tmp[1];
      coords[i * 4 + 2] = tmp[2];
      coords[i * 4 + 3] = tmp[3];
    }
    const transformMs = performance.now() - t1;

    const t2 = performance.now();
    const geom = buildGeometryBuffers(ds, coords, altValid, style, stride, verticalScale, tubeSides);
    const buildMs = performance.now() - t2;

    const transferables = [
      ds.latDeg.buffer,
      ds.lonDeg.buffer,
      ds.altFt.buffer,
      ds.tOffsetSec.buffer,
      ds.vrateFpm.buffer,
      ds.gsKt.buffer,
      ds.flags.buffer,
      ds.onGround.buffer,
      coords.buffer,
      altValid.buffer,
      ...Object.values(geom.buffers).map((arr) => arr.buffer),
    ];

    self.postMessage(
      {
        reqId,
        ok: true,
        ds,
        coords,
        altValid,
        geom,
        timings: { decodeMs, transformMs, buildMs },
      },
      transferables
    );
  } catch (err) {
    self.postMessage({ reqId, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
