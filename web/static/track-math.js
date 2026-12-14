// Pure, deterministic geometry & data-integrity helpers for FlightShadow trajectories.
// Used by scene.js and covered by automated Node regression tests.

/**
 * Determine whether an observation has a valid 3D altitude for trajectory rendering.
 * - Confirmed ground observations (`onGround === 1` or `true`) are valid at local ground elevation.
 * - Airborne or unknown-ground observations with a finite altitude (`baro_alt_ft` or `geom_alt_ft`) are valid.
 * - Observations with BOTH altitudes missing (`NaN` / `null`) and NOT confirmed on ground
 *   MUST NOT be coerced to 0 / airport elevation (prevents artificial vertical ladder spikes
 *   like N203DS / a19d84 while preserving raw ClickHouse records untouched).
 */
export function hasRenderableAltitude(altFt, onGround) {
  if (onGround === 1 || onGround === true) return true;
  return typeof altFt === 'number' && Number.isFinite(altFt);
}

/**
 * Compute continuous, twist-free parallel-transport (Bishop) frames along a sequence of 3D points.
 * `pts` is a flat array/Float32Array of length `count * 3` ([x, y, z, ...]) in scene space
 * (already including verticalScale in y).
 *
 * Returns `{ u: Float32Array(count*3), w: Float32Array(count*3), tangents: Float32Array(count*3) }`
 * where `(u[i], w[i])` is an orthonormal basis perpendicular to `tangents[i]` that evolves
 * smoothly without Frenet-flip discontinuities or per-edge twist jumps.
 */
export function buildParallelTransportFrames(pts, count) {
  const u = new Float32Array(count * 3);
  const w = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 3);
  if (count < 2) return { u, w, tangents };

  // 1. Compute smoothed vertex tangents (central difference for interior vertices)
  for (let i = 0; i < count; i++) {
    const iPrev = i > 0 ? i - 1 : 0;
    const iNext = i + 1 < count ? i + 1 : count - 1;
    let tx = pts[iNext * 3] - pts[iPrev * 3];
    let ty = pts[iNext * 3 + 1] - pts[iPrev * 3 + 1];
    let tz = pts[iNext * 3 + 2] - pts[iPrev * 3 + 2];
    const len = Math.hypot(tx, ty, tz);
    if (len > 1e-6) {
      tx /= len;
      ty /= len;
      tz /= len;
    } else if (i > 0) {
      tx = tangents[(i - 1) * 3];
      ty = tangents[(i - 1) * 3 + 1];
      tz = tangents[(i - 1) * 3 + 2];
    } else {
      tx = 0;
      ty = 0;
      tz = -1;
    }
    tangents[i * 3] = tx;
    tangents[i * 3 + 1] = ty;
    tangents[i * 3 + 2] = tz;
  }

  // 2. Initial orthonormal frame at vertex 0
  const t0x = tangents[0];
  const t0y = tangents[1];
  const t0z = tangents[2];
  const refX = Math.abs(t0y) < 0.9 ? 0 : 1;
  const refY = Math.abs(t0y) < 0.9 ? 1 : 0;
  const refZ = 0;

  let ux = t0y * refZ - t0z * refY;
  let uy = t0z * refX - t0x * refZ;
  let uz = t0x * refY - t0y * refX;
  const u0Len = Math.hypot(ux, uy, uz) || 1;
  ux /= u0Len;
  uy /= u0Len;
  uz /= u0Len;

  let wx = t0y * uz - t0z * uy;
  let wy = t0z * ux - t0x * uz;
  let wz = t0x * uy - t0y * ux;

  u[0] = ux;
  u[1] = uy;
  u[2] = uz;
  w[0] = wx;
  w[1] = wy;
  w[2] = wz;

  // 3. Parallel-transport (u, w) along each step using minimal-rotation quaternion / Rodrigues
  for (let i = 1; i < count; i++) {
    const ptx = tangents[(i - 1) * 3];
    const pty = tangents[(i - 1) * 3 + 1];
    const ptz = tangents[(i - 1) * 3 + 2];
    const ctx = tangents[i * 3];
    const cty = tangents[i * 3 + 1];
    const ctz = tangents[i * 3 + 2];

    // Cross product axis = prevT x curT
    let bx = pty * ctz - ptz * cty;
    let by = ptz * ctx - ptx * ctz;
    let bz = ptx * cty - pty * ctx;
    const bLen = Math.hypot(bx, by, bz);

    if (bLen > 1e-6) {
      bx /= bLen;
      by /= bLen;
      bz /= bLen;
      const dot = Math.max(-1, Math.min(1, ptx * ctx + pty * cty + ptz * ctz));
      const angle = Math.acos(dot);
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const oneMinusCos = 1 - cosA;

      // Rodrigues rotation of (ux, uy, uz) around unit axis b by angle
      const bDotU = bx * ux + by * uy + bz * uz;
      const crossX = by * uz - bz * uy;
      const crossY = bz * ux - bx * uz;
      const crossZ = bx * uy - by * ux;
      const nux = ux * cosA + crossX * sinA + bx * bDotU * oneMinusCos;
      const nuy = uy * cosA + crossY * sinA + by * bDotU * oneMinusCos;
      const nuz = uz * cosA + crossZ * sinA + bz * bDotU * oneMinusCos;
      ux = nux;
      uy = nuy;
      uz = nuz;
    }

    // Re-orthogonalize u against curT to prevent numerical drift
    const uDotT = ux * ctx + uy * cty + uz * ctz;
    ux -= ctx * uDotT;
    uy -= cty * uDotT;
    uz -= ctz * uDotT;
    const uLen = Math.hypot(ux, uy, uz);
    if (uLen > 1e-6) {
      ux /= uLen;
      uy /= uLen;
      uz /= uLen;
    }

    wx = cty * uz - ctz * uy;
    wy = ctz * ux - ctx * uz;
    wz = ctx * uy - cty * ux;
    const wLen = Math.hypot(wx, wy, wz) || 1;
    wx /= wLen;
    wy /= wLen;
    wz /= wLen;

    u[i * 3] = ux;
    u[i * 3 + 1] = uy;
    u[i * 3 + 2] = uz;
    w[i * 3] = wx;
    w[i * 3 + 1] = wy;
    w[i * 3 + 2] = wz;
  }

  return { u, w, tangents };
}

/**
 * Compute a stabilized 3D motion direction vector for an aircraft marker at segment index `[lo, hi]`.
 * During ground operations / taxiing, consecutive ADS-B points are often separated by only
 * a few meters of GPS jitter, which causes erratic 90–180° heading flips at high playback speeds.
 * This widens the look-back/look-ahead window until displacement exceeds a minimum threshold
 * (`0.045 km` on ground, `0.015 km` airborne), without altering any stored observation.
 *
 * `coords` is the Float32Array [eastKm, altAboveSurfKm, southKm, surfY] * N.
 * Writes unit vector into `out` ([dx, dy, dz]).
 */
export function computeStabilizedHeading(coords, iStart, iEnd, lo, hi, isGround, out) {
  const minDistKm = isGround ? 0.045 : 0.015;
  const maxWindow = isGround ? 8 : 3;

  let a = lo;
  let b = hi;
  let dx = coords[b * 4] - coords[a * 4];
  let dy = isGround ? 0 : coords[b * 4 + 1] - coords[a * 4 + 1];
  let dz = coords[b * 4 + 2] - coords[a * 4 + 2];
  let dist = Math.hypot(dx, dy, dz);

  for (let expand = 1; expand <= maxWindow && dist < minDistKm; expand++) {
    a = Math.max(iStart, lo - expand);
    b = Math.min(iEnd, hi + expand);
    dx = coords[b * 4] - coords[a * 4];
    dy = isGround ? 0 : coords[b * 4 + 1] - coords[a * 4 + 1];
    dz = coords[b * 4 + 2] - coords[a * 4 + 2];
    dist = Math.hypot(dx, dy, dz);
  }

  if (dist > 1e-5) {
    out[0] = dx / dist;
    out[1] = dy / dist;
    out[2] = dz / dist;
    return true;
  }

  out[0] = 0;
  out[1] = 0;
  out[2] = -1;
  return false;
}
