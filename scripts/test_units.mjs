// Deterministic unit conversion & round-trip regression tests for web/static/units.js
// Run with: node scripts/test_units.mjs

import assert from 'node:assert/strict';
import {
  UNIT_PROFILES,
  altFromCanonicalFt,
  altToCanonicalFt,
  distFromCanonicalKm,
  distToCanonicalKm,
  formatAltitude,
  formatDistance,
  formatRadius,
  formatRunwayLength,
  formatSpeed,
  formatTrailWidth,
  formatVerticalRate,
  normalizeUnitProfile,
  runwayFromCanonicalFt,
  speedFromCanonicalKt,
  vrateFromCanonicalFpm,
} from '../web/static/units.js';

const approx = (a, b, tol = 1e-6) => {
  assert.ok(Math.abs(a - b) <= tol, `Expected ${a} ≈ ${b} (tol ${tol})`);
};

// 1. Default & normalization
assert.equal(normalizeUnitProfile(undefined), 'metric');
assert.equal(normalizeUnitProfile('unknown'), 'metric');
assert.deepEqual(UNIT_PROFILES, ['metric', 'aviation', 'imperial']);

// 2. Altitude round-trip across all profiles (35,000 ft = 10,668 m)
for (const profile of UNIT_PROFILES) {
  for (const ft of [0, 791, 10000, 35000, -100]) {
    const disp = altFromCanonicalFt(ft, profile);
    const back = altToCanonicalFt(disp, profile);
    approx(back, ft, 1e-9);
  }
}
approx(altFromCanonicalFt(10000, 'metric'), 3048.0, 1e-6);
approx(altFromCanonicalFt(10000, 'aviation'), 10000.0, 1e-6);
approx(altFromCanonicalFt(10000, 'imperial'), 10000.0, 1e-6);

// 3. Distance round-trip across all profiles
for (const profile of UNIT_PROFILES) {
  for (const km of [0.34, 10, 50, 100, 250, 500]) {
    const disp = distFromCanonicalKm(km, profile);
    const back = distToCanonicalKm(disp, profile);
    approx(back, km, 1e-9);
  }
}
approx(distFromCanonicalKm(185.2, 'aviation'), 100.0, 1e-6);
approx(distFromCanonicalKm(160.9344, 'imperial'), 100.0, 1e-6);

// 4. Runway lengths: Metric -> m, Aviation -> m, Imperial -> ft
approx(runwayFromCanonicalFt(8366, 'metric'), 2549.9568, 1e-4);
approx(runwayFromCanonicalFt(8366, 'aviation'), 2549.9568, 1e-4);
approx(runwayFromCanonicalFt(8366, 'imperial'), 8366.0, 1e-6);
assert.equal(formatRunwayLength(8366, 'metric'), '2,550 m');
assert.equal(formatRunwayLength(8366, 'aviation'), '2,550 m');
assert.equal(formatRunwayLength(8366, 'imperial'), '8,366 ft');

// 5. Speed & vertical rate conversions
approx(speedFromCanonicalKt(100, 'metric'), 185.2, 1e-6);
approx(speedFromCanonicalKt(100, 'aviation'), 100.0, 1e-6);
approx(speedFromCanonicalKt(100, 'imperial'), 115.0779448, 1e-5);
approx(vrateFromCanonicalFpm(1000, 'metric'), 5.08, 1e-6);
approx(vrateFromCanonicalFpm(1000, 'aviation'), 1000.0, 1e-6);
approx(vrateFromCanonicalFpm(1000, 'imperial'), 1000.0, 1e-6);

// 6. Formatting checks
assert.equal(formatAltitude(791, 'metric'), '241 m');
assert.equal(formatAltitude(791, 'aviation'), '791 ft');
assert.equal(formatAltitude(791, 'imperial'), '791 ft');
assert.equal(formatDistance(66.8, 'metric'), '66.8 km');
assert.equal(formatDistance(66.8, 'aviation'), '36.1 NM');
assert.equal(formatDistance(66.8, 'imperial'), '41.5 mi');
assert.equal(formatRadius(50, 'metric'), '50 km');
assert.equal(formatRadius(50, 'aviation'), '27 NM');
assert.equal(formatRadius(50, 'imperial'), '31 mi');
assert.equal(formatTrailWidth(0.34, 'metric'), '340 m');
assert.equal(formatTrailWidth(0.34, 'aviation'), '0.18 NM');
assert.equal(formatTrailWidth(0.34, 'imperial'), '0.21 mi');
assert.equal(formatSpeed(250, 'metric'), '463 km/h');
assert.equal(formatSpeed(250, 'aviation'), '250 kt');
assert.equal(formatSpeed(250, 'imperial'), '288 mph');
assert.equal(formatVerticalRate(1000, 'metric'), '+5.1 m/s');
assert.equal(formatVerticalRate(1000, 'aviation'), '+1,000 ft/min');
assert.equal(formatVerticalRate(-1500, 'imperial'), '-1,500 ft/min');

// 7. Null / NaN safety
assert.equal(formatAltitude(null, 'metric'), '—');
assert.equal(formatDistance(NaN, 'aviation'), '—');
assert.equal(formatSpeed(undefined, 'imperial'), '—');

console.log('ALL UNIT CONVERSION & ROUND-TRIP TESTS PASSED');
