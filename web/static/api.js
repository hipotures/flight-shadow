// FlightShadow HTTP API client with AbortController cancellation and FSB1 binary decoder.

const INT32_MIN = -2147483648;
const INT16_MIN = -32768;

/**
 * Parse HTTP `Server-Timing` header (`db;dur=..., process;dur=..., serialize;dur=..., total;dur=...`)
 * to distinguish ClickHouse DB time, backend processing, serialization, and network transfer.
 */
export function parseServerTiming(res, clientFetchMs) {
  const raw = res.headers.get('server-timing') || '';
  const out = { dbMs: null, processMs: null, serializeMs: null, serverTotalMs: null, networkMs: null };
  for (const part of raw.split(',')) {
    const m = part.trim().match(/^([a-z0-9_-]+)\s*;\s*dur=([0-9.]+)/i);
    if (!m) continue;
    const val = Number(m[2]);
    if (m[1] === 'db') out.dbMs = val;
    else if (m[1] === 'process') out.processMs = val;
    else if (m[1] === 'serialize') out.serializeMs = val;
    else if (m[1] === 'total') out.serverTotalMs = val;
  }
  if (out.serverTotalMs != null && Number.isFinite(clientFetchMs)) {
    out.networkMs = Math.max(0, clientFetchMs - out.serverTotalMs);
  }
  out.requestId = res.headers.get('x-request-id') || null;
  out.queryId = res.headers.get('x-clickhouse-query-id') || null;
  return out;
}

export async function fetchAvailability(signal) {
  const res = await fetch('/api/v1/availability', { signal });
  if (!res.ok) throw new Error(`Availability failed: HTTP ${res.status}`);
  return res.json();
}

export async function searchAirports(query, limit = 15, signal) {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const res = await fetch(`/api/v1/airports/search?${params}`, { signal });
  if (!res.ok) throw new Error(`Airport search failed: HTTP ${res.status}`);
  return res.json();
}

export async function fetchAirportDetail(code, signal) {
  const res = await fetch(`/api/v1/airports/${encodeURIComponent(code)}`, { signal });
  if (!res.ok) throw new Error(`Airport detail failed: HTTP ${res.status}`);
  return res.json();
}

export async function fetchNearbyAirports({ lat, lon, radiusKm, mode = 'major', limit = 150 }, signal) {
  const qs = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    radius_km: String(radiusKm),
    mode: String(mode),
    limit: String(limit),
  });
  const res = await fetch(`/api/v1/airports/nearby?${qs}`, { signal });
  if (!res.ok) throw new Error(`Nearby airports failed: HTTP ${res.status}`);
  return res.json();
}

export async function fetchSegmentDetail(segmentId, signal) {
  const t0 = performance.now();
  const res = await fetch(`/api/v1/segments/${encodeURIComponent(segmentId)}`, { signal });
  if (!res.ok) throw new Error(`Segment detail failed: HTTP ${res.status}`);
  const text = await res.text();
  const latencyMs = performance.now() - t0;
  const data = JSON.parse(text);
  return {
    data,
    latencyMs,
    payloadBytes: text.length,
    timing: parseServerTiming(res, latencyMs),
  };
}

/**
 * Fetch raw FSB1 binary ArrayBuffer for zero-copy transfer to track-worker.js.
 */
export async function fetchRegionalTracksRaw(params, signal) {
  const qs = new URLSearchParams({
    lat: String(params.lat),
    lon: String(params.lon),
    radius_km: String(params.radiusKm),
    start: String(params.startMs),
    end: String(params.endMs),
    max_points: String(params.maxPoints ?? 500000),
    max_gap_sec: String(params.maxGapSec ?? 900),
  });
  if (params.minAltFt != null && params.minAltFt !== '') {
    qs.set('min_alt_ft', String(params.minAltFt));
  }
  if (params.maxAltFt != null && params.maxAltFt !== '') {
    qs.set('max_alt_ft', String(params.maxAltFt));
  }

  const t0 = performance.now();
  const res = await fetch(`/api/v1/tracks/regional.bin?${qs}`, { signal });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Regional tracks failed: HTTP ${res.status} ${errText}`);
  }
  const arrayBuf = await res.arrayBuffer();
  const fetchMs = performance.now() - t0;
  const timing = parseServerTiming(res, fetchMs);
  return {
    arrayBuf,
    payloadBytes: arrayBuf.byteLength,
    fetchMs,
    timing,
  };
}

export async function createInvestigation(payload) {
  const t0 = performance.now();
  const res = await fetch('/api/v1/investigations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Save investigation failed: HTTP ${res.status} ${errText}`);
  }
  const data = await res.json();
  return {
    investigation: data.investigation,
    latencyMs: performance.now() - t0,
    timing: parseServerTiming(res, performance.now() - t0),
  };
}

export async function listInvestigations(status = null, limit = 50) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (status) qs.set('status', status);
  const res = await fetch(`/api/v1/investigations?${qs}`);
  if (!res.ok) throw new Error(`List investigations failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Fetch regional tracks using the compact FSB1 binary format (24 bytes/point).
 * Returns decoded typed arrays + segment metadata + network/parse telemetry.
 */
export async function fetchRegionalTracksBin(params, signal) {
  const qs = new URLSearchParams({
    lat: String(params.lat),
    lon: String(params.lon),
    radius_km: String(params.radiusKm),
    start: String(params.startMs),
    end: String(params.endMs),
    max_points: String(params.maxPoints ?? 500000),
    max_gap_sec: String(params.maxGapSec ?? 900),
  });
  if (params.minAltFt != null && params.minAltFt !== '') {
    qs.set('min_alt_ft', String(params.minAltFt));
  }
  if (params.maxAltFt != null && params.maxAltFt !== '') {
    qs.set('max_alt_ft', String(params.maxAltFt));
  }

  const t0 = performance.now();
  const res = await fetch(`/api/v1/tracks/regional.bin?${qs}`, { signal });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Regional tracks failed: HTTP ${res.status} ${errText}`);
  }
  const arrayBuf = await res.arrayBuffer();
  const fetchMs = performance.now() - t0;
  const timing = parseServerTiming(res, fetchMs);

  const tParse0 = performance.now();
  const decoded = decodeFsb1(arrayBuf);
  const parseMs = performance.now() - tParse0;

  return {
    ...decoded,
    payloadBytes: arrayBuf.byteLength,
    fetchMs,
    parseMs,
    timing,
  };
}

/**
 * Decode FSB1 binary payload into compact typed arrays.
 */
export function decodeFsb1(buffer) {
  const dv = new DataView(buffer);
  if (
    dv.byteLength < 8 ||
    dv.getUint8(0) !== 0x46 || // F
    dv.getUint8(1) !== 0x53 || // S
    dv.getUint8(2) !== 0x42 || // B
    dv.getUint8(3) !== 0x31    // 1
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
  const altFt = new Float32Array(n);     // NaN if unknown
  const tOffsetSec = new Float32Array(n);
  const vrateFpm = new Float32Array(n);  // NaN if unknown
  const gsKt = new Float32Array(n);      // NaN if unknown
  const flags = new Uint8Array(n);
  const onGround = new Uint8Array(n);    // 0 = air, 1 = ground, 2 = unknown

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
