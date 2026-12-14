/**
 * FlightShadow M4 Flow Web Worker (`FSF1` binary decoder & GPU buffer builder).
 *
 * Moves all FSF1 binary parsing, curved-WGS84 ENU projection, Catmull-Rom
 * streamline smoothing, ribbon/corridor extrusion, and 3D vector field matrix
 * preparation off the main XR rendering thread. Returns zero-copy Transferables.
 */

import { LocalEnuFrame } from './geo.js';

/**
 * Compute directional/phase RGB color consistent with FlightShadow Radar Shadow palette:
 * - Opposing horizontal sectors (East/North-ish vs West/South-ish) and climb vs descent
 *   are clearly separated in cool cyan/blue vs warm amber/gold, avoiding cancellation.
 */
function flowColorRgb(headingDeg, phase, coherence, isCorridorCore = false) {
  const rad = (headingDeg * Math.PI) / 180;
  // Project heading onto NE-SW axis to separate opposing flows cleanly
  const dirFactor = 0.5 + 0.5 * Math.sin(rad + Math.PI * 0.25); // 0..1
  let r, g, b;
  if (phase === 1) {
    // Climb: bright electric cyan
    r = 0.14; g = 0.78; b = 0.98;
  } else if (phase === 2) {
    // Descent: warm amber-gold
    r = 0.96; g = 0.64; b = 0.22;
  } else if (dirFactor >= 0.5) {
    // Primary cool ocean-cyan flow
    const t = (dirFactor - 0.5) * 2.0;
    r = 0.12 + 0.14 * (1.0 - t);
    g = 0.62 + 0.22 * t;
    b = 0.88 + 0.10 * t;
  } else {
    // Opposing warm amber-gold flow
    const t = dirFactor * 2.0;
    r = 0.88 - 0.16 * t;
    g = 0.56 + 0.12 * t;
    b = 0.20 + 0.14 * t;
  }
  const boost = isCorridorCore ? 1.28 : (0.72 + 0.28 * Math.max(0.2, Math.min(1.0, coherence)));
  return [
    Math.min(1.0, r * boost),
    Math.min(1.0, g * boost),
    Math.min(1.0, b * boost),
  ];
}

/**
 * Decode an FSF1 binary payload into structured JS arrays.
 */
function decodeFsf1(buffer) {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 44) {
    throw new Error('FSF1 payload too short');
  }
  const magic =
    String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'FSF1') {
    throw new Error(`Invalid FSF1 magic: ${magic}`);
  }
  const version = dv.getUint16(4, true);
  const h3Res = dv.getUint8(6);
  const flags = dv.getUint8(7);
  const limitHit = (flags & 1) !== 0;
  const sourcePrecomputed = (flags & 2) !== 0;
  const windowHours = dv.getFloat32(8, true);
  const cellAreaKm2 = dv.getFloat32(12, true);
  const cellCount = dv.getUint32(16, true);
  const streamCount = dv.getUint32(20, true);
  const corridorCount = dv.getUint32(24, true);
  const totalObservations = Number(dv.getBigUint64(28, true));
  const totalCrossings = Number(dv.getBigUint64(36, true));

  let off = 44;
  const cells = new Array(cellCount);
  for (let i = 0; i < cellCount; i++) {
    cells[i] = {
      lat: dv.getFloat32(off, true),
      lon: dv.getFloat32(off + 4, true),
      altM: dv.getFloat32(off + 8, true),
      headingDeg: dv.getFloat32(off + 12, true),
      coherence: dv.getFloat32(off + 16, true),
      speedKt: dv.getFloat32(off + 20, true),
      vrateFpm: dv.getFloat32(off + 24, true),
      trafficDensity: dv.getFloat32(off + 28, true),
      crossingCount: dv.getUint32(off + 32, true),
      aircraftCount: dv.getUint32(off + 36, true),
      altBand: dv.getUint8(off + 40),
      dirBin: dv.getUint8(off + 41),
      phase: dv.getUint8(off + 42),
    };
    off += 44;
  }

  const streams = new Array(streamCount);
  for (let i = 0; i < streamCount; i++) {
    const id = dv.getUint32(off, true);
    const sTotalCrossings = dv.getUint32(off + 4, true);
    const maxCrossings = dv.getUint32(off + 8, true);
    const meanHeadingDeg = dv.getFloat32(off + 12, true);
    const nodeCount = dv.getUint16(off + 16, true);
    const dirBin = dv.getUint8(off + 18);
    const phase = dv.getUint8(off + 19);
    off += 20;
    const nodes = new Array(nodeCount);
    for (let j = 0; j < nodeCount; j++) {
      nodes[j] = {
        lat: dv.getFloat32(off, true),
        lon: dv.getFloat32(off + 4, true),
        altM: dv.getFloat32(off + 8, true),
        headingDeg: dv.getFloat32(off + 12, true),
        coherence: dv.getFloat32(off + 16, true),
        trafficDensity: dv.getFloat32(off + 20, true),
        crossingCount: dv.getUint32(off + 24, true),
      };
      off += 28;
    }
    streams[i] = { id, totalCrossings: sTotalCrossings, maxCrossings, meanHeadingDeg, dirBin, phase, nodes };
  }

  const corridors = new Array(corridorCount);
  for (let i = 0; i < corridorCount; i++) {
    const id = dv.getUint32(off, true);
    const cTotalCrossings = dv.getUint32(off + 4, true);
    const widthKm = dv.getFloat32(off + 8, true);
    const intensity = dv.getFloat32(off + 12, true);
    const meanHeadingDeg = dv.getFloat32(off + 16, true);
    const nodeCount = dv.getUint16(off + 20, true);
    const dirBin = dv.getUint8(off + 22);
    const phase = dv.getUint8(off + 23);
    off += 24;
    const nodes = new Array(nodeCount);
    for (let j = 0; j < nodeCount; j++) {
      nodes[j] = {
        lat: dv.getFloat32(off, true),
        lon: dv.getFloat32(off + 4, true),
        altM: dv.getFloat32(off + 8, true),
        headingDeg: dv.getFloat32(off + 12, true),
        coherence: dv.getFloat32(off + 16, true),
        crossingCount: dv.getUint32(off + 20, true),
      };
      off += 24;
    }
    corridors[i] = { id, totalCrossings: cTotalCrossings, widthKm, intensity, meanHeadingDeg, dirBin, phase, nodes };
  }

  return {
    meta: {
      version,
      h3Res,
      limitHit,
      sourceTable: sourcePrecomputed ? 'flow_cells_hourly' : 'track_points',
      windowHours,
      cellAreaKm2,
      cellCount,
      streamCount,
      corridorCount,
      totalObservations,
      totalCrossings,
    },
    cells,
    streams,
    corridors,
  };
}

/**
 * Catmull-Rom spline subdivision strictly between adjacent populated H3 nodes.
 */
function subdivideChain(points, subdivisions = 4) {
  if (points.length < 2) return points;
  const out = [];
  const n = points.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];
    const steps = i === n - 2 ? subdivisions + 1 : subdivisions;
    for (let s = 0; s < steps; s++) {
      const t = s / subdivisions;
      const t2 = t * t;
      const t3 = t2 * t;
      const interp = (a, b, c, d) =>
        0.5 *
        (2 * b +
          (-a + c) * t +
          (2 * a - 5 * b + 4 * c - d) * t2 +
          (-a + 3 * b - 3 * c + d) * t3);
      out.push({
        x: interp(p0.x, p1.x, p2.x, p3.x),
        y: interp(p0.y, p1.y, p2.y, p3.y),
        z: interp(p0.z, p1.z, p2.z, p3.z),
        surfY: interp(p0.surfY, p1.surfY, p2.surfY, p3.surfY),
        weight: p1.weight + (p2.weight - p1.weight) * t,
        coherence: p1.coherence + (p2.coherence - p1.coherence) * t,
        u: (i + t) / (n - 1),
      });
    }
  }
  return out;
}

/**
 * Build a batched ribbon mesh from a list of smooth polylines.
 * Attributes: position(3), aSurfaceY(1), aColor(3), aUv(2), aAlpha(1) + index(Uint32).
 */
function buildBatchedRibbons(chains, widthScaleKm, isCore) {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const ch of chains) {
    if (ch.pts.length < 2) continue;
    totalVerts += ch.pts.length * 2;
    totalIndices += (ch.pts.length - 1) * 6;
  }
  const positions = new Float32Array(totalVerts * 3);
  const surfaceY = new Float32Array(totalVerts);
  const colors = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const alphas = new Float32Array(totalVerts);
  const indices = new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const ch of chains) {
    const pts = ch.pts;
    if (pts.length < 2) continue;
    const baseVert = vOff;
    const [cr, cg, cb] = ch.rgb;
    for (let j = 0; j < pts.length; j++) {
      const p = pts[j];
      const prev = pts[Math.max(0, j - 1)];
      const next = pts[Math.min(pts.length - 1, j + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const len = Math.hypot(tx, tz) || 1.0;
      tx /= len;
      tz /= len;
      // Horizontal perpendicular vector in local XZ plane
      const px = -tz;
      const pz = tx;
      // Taper gently at chain ends
      const endFade = Math.sin(Math.min(1.0, Math.max(0.0, p.u)) * Math.PI);
      const halfW = ch.baseWidthKm * widthScaleKm * (0.55 + 0.45 * p.weight) * (0.45 + 0.55 * Math.pow(endFade, 0.35));
      const alpha = ch.baseAlpha * (0.35 + 0.65 * p.coherence) * (0.25 + 0.75 * Math.pow(endFade, 0.4));

      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1.0 : 1.0;
        const vi = vOff;
        positions[vi * 3] = p.x + px * halfW * sgn;
        positions[vi * 3 + 1] = p.y + (isCore ? 0.04 : 0.0);
        positions[vi * 3 + 2] = p.z + pz * halfW * sgn;
        surfaceY[vi] = p.surfY;
        colors[vi * 3] = cr;
        colors[vi * 3 + 1] = cg;
        colors[vi * 3 + 2] = cb;
        uvs[vi * 2] = p.u;
        uvs[vi * 2 + 1] = side === 0 ? 0.0 : 1.0;
        alphas[vi] = alpha;
        vOff++;
      }
      if (j < pts.length - 1) {
        const a = baseVert + j * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices[iOff++] = a;
        indices[iOff++] = b;
        indices[iOff++] = c;
        indices[iOff++] = b;
        indices[iOff++] = d;
        indices[iOff++] = c;
      }
    }
  }
  return { positions, surfaceY, colors, uvs, alphas, indices, vertexCount: vOff, indexCount: iOff };
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'build') return;
  const t0 = performance.now();
  try {
    const decoded = decodeFsf1(msg.buffer);
    const { originLat, originLon, originAltM } = msg;
    const enu = new LocalEnuFrame(originLat, originLon, originAltM || 0);
    const tmp = [0, 0, 0, 0];

    // 1. Aggregated Streams chains
    const maxStreamCross = decoded.streams.reduce((m, s) => Math.max(m, s.maxCrossings), 1);
    const edgeKm = Math.sqrt(Math.max(1.0, decoded.meta.cellAreaKm2)) * 0.62;
    const streamChains = [];
    for (const s of decoded.streams) {
      if (s.nodes.length < 2) continue;
      const rawPts = s.nodes.map((nd) => {
        enu.toSceneCurvedKm(nd.lat, nd.lon, nd.altM, tmp);
        return {
          x: tmp[0],
          y: tmp[1],
          z: tmp[2],
          surfY: tmp[3],
          weight: Math.sqrt(Math.max(0.05, nd.crossingCount / maxStreamCross)),
          coherence: nd.coherence,
        };
      });
      const smoothPts = subdivideChain(rawPts, 4);
      const rgb = flowColorRgb(s.meanHeadingDeg, s.phase, 0.9, false);
      streamChains.push({
        pts: smoothPts,
        rgb,
        baseWidthKm: Math.max(0.45, edgeKm * 0.28),
        baseAlpha: 0.72,
      });
    }
    const streamGeom = buildBatchedRibbons(streamChains, 1.0, false);

    // 2. Traffic Corridors (wide translucent envelope + crisp luminous core)
    const corridorEnvChains = [];
    const corridorCoreChains = [];
    for (const c of decoded.corridors) {
      if (c.nodes.length < 2) continue;
      const maxC = Math.max(1, c.nodes.reduce((m, nd) => Math.max(m, nd.crossingCount), 1));
      const rawPts = c.nodes.map((nd) => {
        enu.toSceneCurvedKm(nd.lat, nd.lon, nd.altM, tmp);
        return {
          x: tmp[0],
          y: tmp[1],
          z: tmp[2],
          surfY: tmp[3],
          weight: Math.sqrt(Math.max(0.15, nd.crossingCount / maxC)),
          coherence: nd.coherence,
        };
      });
      const smoothPts = subdivideChain(rawPts, 5);
      const envRgb = flowColorRgb(c.meanHeadingDeg, c.phase, 0.85, false);
      const coreRgb = flowColorRgb(c.meanHeadingDeg, c.phase, 1.0, true);
      corridorEnvChains.push({
        pts: smoothPts,
        rgb: envRgb,
        baseWidthKm: Math.max(1.0, c.widthKm * 0.85),
        baseAlpha: 0.42 * c.intensity,
      });
      corridorCoreChains.push({
        pts: smoothPts,
        rgb: coreRgb,
        baseWidthKm: Math.max(0.28, c.widthKm * 0.16),
        baseAlpha: 0.95 * c.intensity,
      });
    }
    const corridorEnvGeom = buildBatchedRibbons(corridorEnvChains, 1.0, false);
    const corridorCoreGeom = buildBatchedRibbons(corridorCoreChains, 1.0, true);

    // 3. 3D Vector Flow Field instanced arrow descriptors (packed Float32Arrays)
    const maxCellCross = decoded.cells.reduce((m, c) => Math.max(m, c.crossingCount), 1);
    const validCells = decoded.cells.filter((c) => c.altBand > 0 && c.dirBin < 8 && c.crossingCount > 0);
    const arrowCount = validCells.length;
    const arrowPos = new Float32Array(arrowCount * 3);
    const arrowSurfY = new Float32Array(arrowCount);
    const arrowDir = new Float32Array(arrowCount * 3); // unit direction in local ENU (east, upSlope, -north)
    const arrowScale = new Float32Array(arrowCount);
    const arrowColor = new Float32Array(arrowCount * 3);
    const arrowAlpha = new Float32Array(arrowCount);

    for (let i = 0; i < arrowCount; i++) {
      const c = validCells[i];
      enu.toSceneCurvedKm(c.lat, c.lon, c.altM, tmp);
      arrowPos[i * 3] = tmp[0];
      arrowPos[i * 3 + 1] = tmp[1];
      arrowPos[i * 3 + 2] = tmp[2];
      arrowSurfY[i] = tmp[3];

      const hRad = (c.headingDeg * Math.PI) / 180;
      const dx = Math.sin(hRad);
      const dz = -Math.cos(hRad);
      // Vertical slope from vrate_fpm vs speed_kt (exaggerated subtly for readability)
      const speedMs = Math.max(40.0, c.speedKt * 0.514444);
      const vrateMs = c.vrateFpm * 0.00508;
      const dy = Math.max(-0.55, Math.min(0.55, (vrateMs / speedMs) * 4.0));
      const invLen = 1.0 / (Math.hypot(dx, dy, dz) || 1.0);
      arrowDir[i * 3] = dx * invLen;
      arrowDir[i * 3 + 1] = dy * invLen;
      arrowDir[i * 3 + 2] = dz * invLen;

      const rel = Math.log1p(c.crossingCount) / Math.log1p(maxCellCross);
      arrowScale[i] = Math.max(0.8, edgeKm * (0.42 + 0.72 * rel));
      const [r, g, b] = flowColorRgb(c.headingDeg, c.phase, c.coherence, false);
      arrowColor[i * 3] = r;
      arrowColor[i * 3 + 1] = g;
      arrowColor[i * 3 + 2] = b;
      arrowAlpha[i] = 0.35 + 0.60 * Math.max(0.15, c.coherence);
    }

    const prepMs = performance.now() - t0;
    const transfers = [
      streamGeom.positions.buffer,
      streamGeom.surfaceY.buffer,
      streamGeom.colors.buffer,
      streamGeom.uvs.buffer,
      streamGeom.alphas.buffer,
      streamGeom.indices.buffer,
      corridorEnvGeom.positions.buffer,
      corridorEnvGeom.surfaceY.buffer,
      corridorEnvGeom.colors.buffer,
      corridorEnvGeom.uvs.buffer,
      corridorEnvGeom.alphas.buffer,
      corridorEnvGeom.indices.buffer,
      corridorCoreGeom.positions.buffer,
      corridorCoreGeom.surfaceY.buffer,
      corridorCoreGeom.colors.buffer,
      corridorCoreGeom.uvs.buffer,
      corridorCoreGeom.alphas.buffer,
      corridorCoreGeom.indices.buffer,
      arrowPos.buffer,
      arrowSurfY.buffer,
      arrowDir.buffer,
      arrowScale.buffer,
      arrowColor.buffer,
      arrowAlpha.buffer,
    ];

    self.postMessage(
      {
        type: 'built',
        jobId: msg.jobId,
        prepMs,
        meta: decoded.meta,
        streamGeom,
        corridorEnvGeom,
        corridorCoreGeom,
        arrows: {
          count: arrowCount,
          pos: arrowPos,
          surfY: arrowSurfY,
          dir: arrowDir,
          scale: arrowScale,
          color: arrowColor,
          alpha: arrowAlpha,
        },
      },
      transfers
    );
  } catch (err) {
    self.postMessage({
      type: 'error',
      jobId: msg.jobId,
      error: String(err && err.message ? err.message : err),
    });
  }
};
