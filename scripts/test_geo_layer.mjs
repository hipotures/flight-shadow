import assert from 'node:assert/strict';
import {
  GEO_MODES,
  resolveActiveGeoLods,
  enumerateTilesForRadius,
  GeoLayerManager,
} from '../web/static/geo-layer.js';
import { LocalEnuFrame } from '../web/static/geo.js';

// 1. Mode list & Adaptive LOD resolution
assert.deepEqual(GEO_MODES, ['off', 'grid', 'geographic', 'detailed', 'auto']);

assert.deepEqual(resolveActiveGeoLods('off', 5), []);
assert.deepEqual(resolveActiveGeoLods('grid', 5), []);
assert.deepEqual(resolveActiveGeoLods('geographic', 5), ['regional']);
assert.deepEqual(resolveActiveGeoLods('geographic', 400), ['regional']);
assert.deepEqual(resolveActiveGeoLods('detailed', 400), ['regional', 'local', 'airport']);

// Auto LOD thresholds
assert.deepEqual(resolveActiveGeoLods('auto', 10), ['regional', 'local', 'airport']);
assert.deepEqual(resolveActiveGeoLods('auto', 24), ['regional', 'local', 'airport']);
assert.deepEqual(resolveActiveGeoLods('auto', 24.1), ['regional', 'local']);
assert.deepEqual(resolveActiveGeoLods('auto', 95), ['regional', 'local']);
assert.deepEqual(resolveActiveGeoLods('auto', 95.1), ['regional']);
assert.deepEqual(resolveActiveGeoLods('auto', 500), ['regional']);

// 2. Spatial tile enumeration for EPKK, KJFK, EGLL
const airports = [
  { code: 'EPKK', lat: 50.0777, lon: 19.7848 },
  { code: 'KJFK', lat: 40.6398, lon: -73.7789 },
  { code: 'EGLL', lat: 51.4706, lon: -0.4619 },
];

for (const ap of airports) {
  for (const lod of ['regional', 'local', 'airport']) {
    const tiles100 = enumerateTilesForRadius(ap.lat, ap.lon, 100, lod);
    const tiles500 = enumerateTilesForRadius(ap.lat, ap.lon, 500, lod);
    assert.ok(tiles100.length >= 1 && tiles100.length <= 36, `${ap.code} ${lod} 100km count ${tiles100.length}`);
    assert.ok(tiles500.length >= 1 && tiles500.length <= 36, `${ap.code} ${lod} 500km count ${tiles500.length}`);
    const keys = new Set(tiles500.map((t) => t.key));
    assert.equal(keys.size, tiles500.length, 'tile keys must be unique');
  }
}

// 3. Curved WGS84 surface drop & vertical exaggeration independence
const frame = new LocalEnuFrame(50.0777, 19.7848, 241.0);
const atOrigin = frame.toSceneCurvedKm(50.0777, 19.7848, 241.0, [0, 0, 0, 0]);
assert.ok(Math.abs(atOrigin[1]) < 1e-6 && Math.abs(atOrigin[3]) < 1e-6, 'origin at anchor altitude must have relUp ~ 0 and surfUp ~ 0');

const at200km = frame.toSceneCurvedKm(51.8777, 19.7848, 241.0, [0, 0, 0, 0]);
// Earth curvature drop at ~200 km is ~ -(200^2)/(2*6371) ≈ -3.14 km (stored in out[3] = surfUpKm)
assert.ok(at200km[3] < -2.5 && at200km[3] > -4.0, `expected Earth curvature drop ~ -3.14 km, got ${at200km[3]}`);
assert.ok(Math.abs(at200km[1]) < 1e-4, `ground surface relative altitude above curved surface should be ~0, got ${at200km[1]}`);

// 4. GeoLayerManager mode/brightness persistence, LRU eviction, and disposal
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};

class MockGroup {
  constructor() {
    this.children = [];
    this.visible = true;
    this.name = '';
  }
  add(c) { this.children.push(c); }
  remove(c) { this.children = this.children.filter((x) => x !== c); }
  traverse(fn) {
    fn(this);
    for (const c of this.children) {
      if (c.traverse) c.traverse(fn);
      else fn(c);
    }
  }
}
const MockTHREE = { Group: MockGroup };

const root = new MockGroup();
const mgr = new GeoLayerManager(MockTHREE, root);
assert.equal(mgr.mode, 'auto');
assert.equal(mgr.brightness, 0.85);

mgr.setMode('detailed');
mgr.setBrightness(1.4);
assert.equal(mgr.mode, 'detailed');
assert.equal(mgr.brightness, 1.4);

// Re-instantiate to verify localStorage persistence
const mgr2 = new GeoLayerManager(MockTHREE, new MockGroup());
assert.equal(mgr2.mode, 'detailed');
assert.equal(mgr2.brightness, 1.4);

// Verify LRU eviction calls dispose() on oldest tiles when exceeding 64
let disposedGeoms = 0;
let disposedMats = 0;
for (let i = 0; i < 70; i++) {
  const g = new MockGroup();
  g.children.push({
    geometry: { dispose: () => { disposedGeoms++; } },
    material: { dispose: () => { disposedMats++; } },
  });
  mgr2.lodGroups.regional.add(g);
  mgr2.tileCache.set(`regional:${i}:0`, {
    lod: 'regional',
    group: g,
    vertices: 10,
    gpuBytes: 120,
    lastUsed: i,
  });
}
mgr2._evictLruIfNeeded();
assert.equal(mgr2.tileCache.size, 64, 'LRU cache must stay bounded at 64 tiles');
assert.equal(disposedGeoms, 6, '6 evicted tiles must dispose geometry');
assert.equal(disposedMats, 6, '6 evicted tiles must dispose material');

mgr2.dispose();
assert.equal(mgr2.tileCache.size, 0, 'dispose() must clear all cached tiles');
assert.equal(disposedGeoms, 70, 'all 70 geometries must be disposed');
assert.equal(disposedMats, 70, 'all 70 materials must be disposed');

console.log('test_geo_layer.mjs: ALL PASS');
