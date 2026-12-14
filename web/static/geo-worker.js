// Off-main-thread Web Worker for FlightShadow M3.5 Geographic Context & Adaptive Map LOD.
// Decodes compact binary FSG1 tiles and transforms WGS84 vertices into curved-Earth ENU
// scene coordinates with strict per-category vertical epsilon offsets (zero z-fighting,
// 100% independent of aircraft vertical exaggeration).

import { LocalEnuFrame } from './geo.js';

// Subtle Radar Shadow / The Mechanics palette & anti-z-fighting vertical offsets (km above curved surface)
const CATEGORY_STYLE = {
  0:  { r: 0.22, g: 0.44, b: 0.64, yOff: 0.012 }, // Coastline (crisp technical slate-cyan)
  1:  { r: 0.24, g: 0.34, b: 0.50, yOff: 0.010 }, // Country border (muted steel)
  2:  { r: 0.14, g: 0.38, b: 0.58, yOff: 0.008 }, // River (deep cyan-blue)
  3:  { r: 0.12, g: 0.32, b: 0.52, yOff: 0.006 }, // Lake outline
  4:  { r: 0.28, g: 0.32, b: 0.40, yOff: 0.007 }, // Urban area outline
  5:  { r: 0.32, g: 0.40, b: 0.52, yOff: 0.015 }, // Major road (motorway/trunk/primary/secondary)
  6:  { r: 0.42, g: 0.52, b: 0.62, yOff: 0.018 }, // Airport boundary
  7:  { r: 0.52, g: 0.64, b: 0.78, yOff: 0.022 }, // Taxiway / taxilane
  8:  { r: 0.38, g: 0.50, b: 0.66, yOff: 0.020 }, // Apron
  9:  { r: 0.72, g: 0.80, b: 0.90, yOff: 0.026 }, // Terminal outline
  10: { r: 0.56, g: 0.64, b: 0.74, yOff: 0.024 }, // Hangar outline
  11: { r: 0.26, g: 0.34, b: 0.44, yOff: 0.017 }, // Airport service road
  12: { r: 0.48, g: 0.66, b: 0.82, yOff: 0.016 }, // City point marker
  13: { r: 0.40, g: 0.58, b: 0.72, yOff: 0.021 }, // Aircraft parking position / stand
  14: { r: 0.74, g: 0.66, b: 0.38, yOff: 0.025 }, // Helipad (subtle warm amber)
  15: { r: 0.50, g: 0.56, b: 0.64, yOff: 0.019 }, // OSM runway outline (sits cleanly beneath OurAirports primary runway slabs)
};

function decodeAndTransformFsg1(buffer, originLat, originLon, originAltM, maxRadiusKm) {
  const dv = new DataView(buffer);
  if (
    dv.byteLength < 16 ||
    dv.getUint8(0) !== 0x46 || // F
    dv.getUint8(1) !== 0x53 || // S
    dv.getUint8(2) !== 0x47 || // G
    dv.getUint8(3) !== 0x31    // 1
  ) {
    throw new Error('Invalid FSG1 geo tile header');
  }

  const lod = dv.getUint8(4);
  const featCount = dv.getUint32(8, true);
  const totalPts = dv.getUint32(12, true);
  if (featCount === 0 || totalPts === 0) {
    return {
      lod,
      featureCount: 0,
      linePositions: new Float32Array(0),
      lineColors: new Float32Array(0),
      pointPositions: new Float32Array(0),
      pointColors: new Float32Array(0),
    };
  }

  const metaOffset = 16;
  const ptBaseOffset = metaOffset + featCount * 8;
  const frame = new LocalEnuFrame(originLat, originLon, originAltM);
  const clipR = maxRadiusKm * 1.15;

  // First pass: count line segments and point features
  let totalLineSegs = 0;
  let totalCityPts = 0;
  for (let f = 0; f < featCount; f++) {
    const fOff = metaOffset + f * 8;
    const kind = dv.getUint8(fOff + 1);
    const nPts = dv.getUint32(fOff + 4, true);
    if (kind === 2) {
      totalCityPts += nPts;
    } else if (nPts >= 2) {
      totalLineSegs += nPts - 1;
      if (kind === 1) totalLineSegs += 1; // close ring
    }
  }

  const linePos = new Float32Array(totalLineSegs * 6);
  const lineCol = new Float32Array(totalLineSegs * 6);
  const ptPos = new Float32Array(totalCityPts * 3);
  const ptCol = new Float32Array(totalCityPts * 3);

  let lp = 0;
  let pp = 0;
  let curPtOff = ptBaseOffset;
  const tmp0 = [0, 0, 0, 0];
  const tmp1 = [0, 0, 0, 0];

  for (let f = 0; f < featCount; f++) {
    const fOff = metaOffset + f * 8;
    const cat = dv.getUint8(fOff);
    const kind = dv.getUint8(fOff + 1);
    const nPts = dv.getUint32(fOff + 4, true);
    const st = CATEGORY_STYLE[cat] || CATEGORY_STYLE[0];

    if (kind === 2) {
      for (let i = 0; i < nPts; i++) {
        const lat = dv.getInt32(curPtOff + i * 8, true) * 1e-6;
        const lon = dv.getInt32(curPtOff + i * 8 + 4, true) * 1e-6;
        frame.toSceneCurvedKm(lat, lon, originAltM, tmp0);
        if (Math.hypot(tmp0[0], tmp0[2]) <= clipR) {
          ptPos[pp] = tmp0[0];
          ptPos[pp + 1] = tmp0[3] + st.yOff;
          ptPos[pp + 2] = tmp0[2];
          ptCol[pp] = st.r;
          ptCol[pp + 1] = st.g;
          ptCol[pp + 2] = st.b;
          pp += 3;
        }
      }
      curPtOff += nPts * 8;
      continue;
    }

    if (nPts < 2) {
      curPtOff += nPts * 8;
      continue;
    }

    let firstX = 0, firstY = 0, firstZ = 0;
    let prevX = 0, prevY = 0, prevZ = 0;
    let prevIn = false;

    for (let i = 0; i < nPts; i++) {
      const lat = dv.getInt32(curPtOff + i * 8, true) * 1e-6;
      const lon = dv.getInt32(curPtOff + i * 8 + 4, true) * 1e-6;
      frame.toSceneCurvedKm(lat, lon, originAltM, tmp1);
      const x = tmp1[0];
      const y = tmp1[3] + st.yOff;
      const z = tmp1[2];
      const inside = Math.hypot(x, z) <= clipR;

      if (i === 0) {
        firstX = x; firstY = y; firstZ = z;
      } else if (inside || prevIn) {
        linePos[lp] = prevX; linePos[lp + 1] = prevY; linePos[lp + 2] = prevZ;
        linePos[lp + 3] = x; linePos[lp + 4] = y; linePos[lp + 5] = z;
        lineCol[lp] = st.r; lineCol[lp + 1] = st.g; lineCol[lp + 2] = st.b;
        lineCol[lp + 3] = st.r; lineCol[lp + 4] = st.g; lineCol[lp + 5] = st.b;
        lp += 6;
      }
      prevX = x; prevY = y; prevZ = z; prevIn = inside;
    }

    if (kind === 1 && nPts >= 3 && (prevIn || Math.hypot(firstX, firstZ) <= clipR)) {
      if (Math.hypot(prevX - firstX, prevZ - firstZ) > 1e-5) {
        linePos[lp] = prevX; linePos[lp + 1] = prevY; linePos[lp + 2] = prevZ;
        linePos[lp + 3] = firstX; linePos[lp + 4] = firstY; linePos[lp + 5] = firstZ;
        lineCol[lp] = st.r; lineCol[lp + 1] = st.g; lineCol[lp + 2] = st.b;
        lineCol[lp + 3] = st.r; lineCol[lp + 4] = st.g; lineCol[lp + 5] = st.b;
        lp += 6;
      }
    }

    curPtOff += nPts * 8;
  }

  return {
    lod,
    featureCount: featCount,
    linePositions: linePos.subarray(0, lp).slice(),
    lineColors: lineCol.subarray(0, lp).slice(),
    pointPositions: ptPos.subarray(0, pp).slice(),
    pointColors: ptCol.subarray(0, pp).slice(),
  };
}

self.onmessage = (ev) => {
  const { reqId, tileKey, buffer, originLat, originLon, originAltM, maxRadiusKm } = ev.data;
  try {
    const t0 = performance.now();
    const out = decodeAndTransformFsg1(buffer, originLat, originLon, originAltM, maxRadiusKm);
    const prepMs = performance.now() - t0;
    const transferables = [
      out.linePositions.buffer,
      out.lineColors.buffer,
      out.pointPositions.buffer,
      out.pointColors.buffer,
    ];
    self.postMessage({ reqId, tileKey, ok: true, out, prepMs }, transferables);
  } catch (err) {
    self.postMessage({ reqId, tileKey, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
