// M3.5 Locally Hosted Geographic Context & Adaptive Map LOD Manager.
// Fetches compact FSG1 binary tiles from fs-server, decodes & transforms them onto
// the curved WGS84 surface inside geo-worker.js (off the WebXR render thread),
// caches batched tile meshes in a bounded LRU cache, and adapts LOD smoothly by
// observer distance & scene scale without rebuilding static geometry during playback.

import { FEET_TO_METERS } from './geo.js';

const GEO_PREFS_KEY = 'fs.geo.prefs.v1';
const MAX_CACHED_TILES = 64;

export const GEO_MODES = ['off', 'grid', 'geographic', 'detailed', 'auto'];

const LOD_STEP_DEG = {
  regional: 2.0,
  local: 0.5,
  airport: 0.1,
};

/**
 * Pure deterministic Adaptive LOD resolver based on effective observer distance (km)
 * and selected map mode. Exported for automated unit tests.
 */
export function resolveActiveGeoLods(mode, effDistKm) {
  if (mode === 'off' || mode === 'grid') return [];
  if (mode === 'geographic') return ['regional'];
  if (mode === 'detailed') return ['regional', 'local', 'airport'];
  // Auto LOD: adapt detail smoothly by observer distance
  if (effDistKm <= 24) return ['regional', 'local', 'airport'];
  if (effDistKm <= 95) return ['regional', 'local'];
  return ['regional'];
}

/**
 * Compute tile coordinates covering a circle of radius `radiusKm` around `(lat, lon)`.
 */
export function enumerateTilesForRadius(lat, lon, radiusKm, lod) {
  const step = LOD_STEP_DEG[lod] || 2.0;
  const maxSpanKm = lod === 'airport' ? Math.min(radiusKm, 18) : lod === 'local' ? Math.min(radiusKm, 65) : radiusKm;
  const latSpan = maxSpanKm / 111.132;
  const lonSpan = maxSpanKm / (111.32 * Math.max(0.18, Math.cos((lat * Math.PI) / 180)));

  const tx0 = Math.floor((lon - lonSpan + 180.0) / step);
  const tx1 = Math.floor((lon + lonSpan + 180.0) / step);
  const ty0 = Math.floor((lat - latSpan + 90.0) / step);
  const ty1 = Math.floor((lat + latSpan + 90.0) / step);

  const out = [];
  for (let tx = tx0; tx <= tx1; tx++) {
    for (let ty = ty0; ty <= ty1; ty++) {
      out.push({ lod, tx, ty, key: `${lod}:${tx}:${ty}` });
      if (out.length >= 36) return out; // Hard safety cap per LOD
    }
  }
  return out;
}

export class GeoLayerManager {
  constructor(THREE, parentGroup) {
    this.THREE = THREE;
    this.root = new THREE.Group();
    this.root.name = 'geo-vector-layers';
    parentGroup.add(this.root);

    this.lodGroups = {
      regional: new THREE.Group(),
      local: new THREE.Group(),
      airport: new THREE.Group(),
    };
    this.lodGroups.regional.name = 'geo-lod-regional';
    this.lodGroups.local.name = 'geo-lod-local';
    this.lodGroups.airport.name = 'geo-lod-airport';
    this.root.add(this.lodGroups.regional);
    this.root.add(this.lodGroups.local);
    this.root.add(this.lodGroups.airport);

    this.mode = 'auto'; // 'off' | 'grid' | 'geographic' | 'detailed' | 'auto'
    this.brightness = 0.85; // 0.2 .. 2.0, independent of trajectory glow
    this._loadPrefs();

    this.anchor = null; // { code, lat, lon, altM, radiusKm }
    this.anchorEpoch = 0;
    this.activeLods = [];
    this.tileCache = new Map(); // tileKey -> { lod, group, vertices, gpuBytes, lastUsed }
    this.inflight = new Map(); // tileKey -> AbortController
    this.worker = null;
    this.workerSeq = 0;
    this.workerPending = new Map();

    // Independent geographic observability metrics
    this.metrics = {
      cacheHits: 0,
      cacheMisses: 0,
      fetchCount: 0,
      totalFetchMs: 0,
      totalPrepMs: 0,
      lodTransitions: 0,
      lastLodTransitionMs: 0,
    };
  }

  _loadPrefs() {
    try {
      const raw = localStorage.getItem(GEO_PREFS_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (GEO_MODES.includes(p.mode)) this.mode = p.mode;
      if (typeof p.brightness === 'number') this.brightness = Math.max(0.2, Math.min(2.0, p.brightness));
    } catch (_) {}
  }

  _savePrefs() {
    try {
      localStorage.setItem(GEO_PREFS_KEY, JSON.stringify({ mode: this.mode, brightness: this.brightness }));
    } catch (_) {}
  }

  _getWorker() {
    if (this.worker || typeof Worker === 'undefined') return this.worker;
    try {
      this.worker = new Worker('/static/geo-worker.js?v=3.5.1', { type: 'module' });
      this.worker.onmessage = (ev) => {
        const msg = ev.data;
        const entry = this.workerPending.get(msg.reqId);
        if (!entry) return;
        this.workerPending.delete(msg.reqId);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || 'Geo worker error'));
      };
    } catch (_) {
      this.worker = null;
    }
    return this.worker;
  }

  setMode(mode) {
    if (!GEO_MODES.includes(mode)) return;
    this.mode = mode;
    this._savePrefs();
    this.root.visible = mode !== 'off' && mode !== 'grid';
    if (this.anchor) {
      this.updateLodForDistance(this._lastEffDistKm || 50, true);
    }
  }

  cycleMode() {
    const idx = GEO_MODES.indexOf(this.mode);
    const next = GEO_MODES[(idx + 1) % GEO_MODES.length];
    this.setMode(next);
    return next;
  }

  setBrightness(val) {
    this.brightness = Math.max(0.2, Math.min(2.0, Math.round(val * 100) / 100));
    this._savePrefs();
    this._applyBrightness();
    return this.brightness;
  }

  _applyBrightness() {
    const baseOp = Math.min(0.95, 0.56 * this.brightness);
    for (const entry of this.tileCache.values()) {
      for (const child of entry.group.children) {
        if (child.material) {
          child.material.opacity = child.isPoints ? Math.min(0.95, baseOp * 1.15) : baseOp;
        }
      }
    }
  }

  setAnchor(airport, radiusKm) {
    if (!airport) return;
    const code = airport.icao_code || airport.ident;
    const altM = (airport.elevation_ft ?? 0) * FEET_TO_METERS;
    const changed =
      !this.anchor ||
      this.anchor.code !== code ||
      Math.abs(this.anchor.radiusKm - radiusKm) > 0.5;
    if (!changed) return;

    this.anchorEpoch++;
    this._cancelAllInflight();
    this._clearTileCache();
    this.anchor = {
      code,
      lat: airport.latitude_deg,
      lon: airport.longitude_deg,
      altM,
      radiusKm,
    };
    this.root.visible = this.mode !== 'off' && this.mode !== 'grid';
    this.updateLodForDistance(this._lastEffDistKm || Math.max(20, radiusKm * 0.9), true);
  }

  updateLodForDistance(effDistKm, force = false) {
    this._lastEffDistKm = effDistKm;
    if (!this.anchor) return;
    const nextLods = resolveActiveGeoLods(this.mode, effDistKm);
    const same =
      !force &&
      nextLods.length === this.activeLods.length &&
      nextLods.every((v, i) => v === this.activeLods[i]);
    if (same) return;

    const t0 = performance.now();
    this.activeLods = nextLods;
    for (const lod of ['regional', 'local', 'airport']) {
      this.lodGroups[lod].visible = nextLods.includes(lod);
    }

    for (const lod of nextLods) {
      const tiles = enumerateTilesForRadius(this.anchor.lat, this.anchor.lon, this.anchor.radiusKm, lod);
      for (const t of tiles) {
        this._ensureTile(t, this.anchorEpoch);
      }
    }
    this.metrics.lodTransitions++;
    this.metrics.lastLodTransitionMs = performance.now() - t0;
  }

  async _ensureTile(tile, epoch) {
    const existing = this.tileCache.get(tile.key);
    if (existing) {
      existing.lastUsed = performance.now();
      this.metrics.cacheHits++;
      return;
    }
    if (this.inflight.has(tile.key)) return;
    this.metrics.cacheMisses++;

    const ac = new AbortController();
    this.inflight.set(tile.key, ac);

    try {
      const tFetch0 = performance.now();
      const res = await fetch(`/api/v1/geo/tile/${tile.lod}/${tile.tx}/${tile.ty}`, { signal: ac.signal });
      if (!res.ok) return;
      const buffer = await res.arrayBuffer();
      const fetchMs = performance.now() - tFetch0;
      if (epoch !== this.anchorEpoch) return;

      const worker = this._getWorker();
      if (!worker) return;
      const reqId = ++this.workerSeq;
      const workerRes = await new Promise((resolve, reject) => {
        this.workerPending.set(reqId, { resolve, reject });
        worker.postMessage(
          {
            reqId,
            tileKey: tile.key,
            buffer,
            originLat: this.anchor.lat,
            originLon: this.anchor.lon,
            originAltM: this.anchor.altM,
            maxRadiusKm: this.anchor.radiusKm,
          },
          [buffer]
        );
      });
      if (epoch !== this.anchorEpoch) return;

      this.metrics.fetchCount++;
      this.metrics.totalFetchMs += fetchMs;
      this.metrics.totalPrepMs += workerRes.prepMs || 0;

      this._commitTile(tile.key, tile.lod, workerRes.out);
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        // Silent fallback on empty/unavailable tiles
      }
    } finally {
      this.inflight.delete(tile.key);
    }
  }

  _commitTile(tileKey, lod, out) {
    const THREE = this.THREE;
    const grp = new THREE.Group();
    grp.name = `tile-${tileKey}`;
    const baseOp = Math.min(0.95, 0.56 * this.brightness);
    let vertices = 0;
    let gpuBytes = 0;

    if (out.linePositions && out.linePositions.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(out.linePositions, 3));
      g.setAttribute('color', new THREE.BufferAttribute(out.lineColors, 3));
      g.computeBoundingSphere();
      const m = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: baseOp,
        depthWrite: false,
      });
      const lines = new THREE.LineSegments(g, m);
      lines.frustumCulled = true;
      grp.add(lines);
      vertices += out.linePositions.length / 3;
      gpuBytes += out.linePositions.byteLength + out.lineColors.byteLength;
    }

    if (out.pointPositions && out.pointPositions.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(out.pointPositions, 3));
      g.setAttribute('color', new THREE.BufferAttribute(out.pointColors, 3));
      g.computeBoundingSphere();
      const m = new THREE.PointsMaterial({
        vertexColors: true,
        size: 3.5,
        sizeAttenuation: false,
        transparent: true,
        opacity: Math.min(0.95, baseOp * 1.15),
        depthWrite: false,
      });
      const pts = new THREE.Points(g, m);
      pts.frustumCulled = true;
      grp.add(pts);
      vertices += out.pointPositions.length / 3;
      gpuBytes += out.pointPositions.byteLength + out.pointColors.byteLength;
    }

    this.lodGroups[lod].add(grp);
    this.tileCache.set(tileKey, {
      lod,
      group: grp,
      vertices,
      gpuBytes,
      lastUsed: performance.now(),
    });
    this._evictLruIfNeeded();
  }

  _evictLruIfNeeded() {
    while (this.tileCache.size > MAX_CACHED_TILES) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.tileCache.entries()) {
        if (v.lastUsed < oldestTs) {
          oldestTs = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const entry = this.tileCache.get(oldestKey);
      this._disposeTileEntry(entry);
      this.tileCache.delete(oldestKey);
    }
  }

  _disposeTileEntry(entry) {
    if (!entry || !entry.group) return;
    if (entry.group.parent) entry.group.parent.remove(entry.group);
    while (entry.group.children.length > 0) {
      const child = entry.group.children.pop();
      if (child.geometry) child.geometry.dispose();
      if (child.material) child.material.dispose();
    }
  }

  _clearTileCache() {
    for (const entry of this.tileCache.values()) {
      this._disposeTileEntry(entry);
    }
    this.tileCache.clear();
  }

  _cancelAllInflight() {
    for (const ac of this.inflight.values()) {
      try { ac.abort(); } catch (_) {}
    }
    this.inflight.clear();
  }

  getMetrics() {
    let totalVertices = 0;
    let totalGpuBytes = 0;
    let drawCalls = 0;
    let visibleTiles = 0;
    for (const entry of this.tileCache.values()) {
      totalVertices += entry.vertices;
      totalGpuBytes += entry.gpuBytes;
      if (this.activeLods.includes(entry.lod)) {
        visibleTiles++;
        drawCalls += entry.group.children.length;
      }
    }
    const fc = Math.max(1, this.metrics.fetchCount);
    const totalLookups = this.metrics.cacheHits + this.metrics.cacheMisses;
    return {
      mode: this.mode,
      brightness: this.brightness,
      activeLods: [...this.activeLods],
      cachedTiles: this.tileCache.size,
      visibleTiles,
      inflightTiles: this.inflight.size,
      drawCalls,
      vertices: totalVertices,
      gpuMb: totalGpuBytes / (1024 * 1024),
      avgFetchMs: this.metrics.fetchCount > 0 ? this.metrics.totalFetchMs / fc : 0,
      avgPrepMs: this.metrics.fetchCount > 0 ? this.metrics.totalPrepMs / fc : 0,
      cacheHitRate: totalLookups > 0 ? this.metrics.cacheHits / totalLookups : 0,
      lodTransitions: this.metrics.lodTransitions,
      lastLodTransitionMs: this.metrics.lastLodTransitionMs,
    };
  }

  dispose() {
    this._cancelAllInflight();
    this._clearTileCache();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
