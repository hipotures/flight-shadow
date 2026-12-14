// Double-precision WGS84 -> ECEF -> local East-North-Up (ENU) coordinate transforms.
// Mirrors crates/fs-core/src/geo.rs exactly so 3D geometry preserves Earth curvature.

const WGS84_A = 6378137.0;
const WGS84_F = 1.0 / 298.257223563;
const WGS84_E2 = WGS84_F * (2.0 - WGS84_F);
export const FEET_TO_METERS = 0.3048;

const DEG2RAD = Math.PI / 180.0;

/**
 * Convert WGS84 geodetic coordinates (deg, deg, ellipsoidal height m) to ECEF meters.
 */
export function wgs84ToEcef(latDeg, lonDeg, altM) {
  const lat = latDeg * DEG2RAD;
  const lon = lonDeg * DEG2RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + altM) * cosLat * cosLon,
    (n + altM) * cosLat * sinLon,
    (n * (1.0 - WGS84_E2) + altM) * sinLat,
  ];
}

/**
 * Precomputed local ENU tangent frame anchored at an observer / airport origin.
 * Maps geodetic (lat, lon, altM) into Three.js right-handed world units (kilometers):
 *   +X = East (km), +Y = Up (km * verticalScale), -Z = North (km)
 */
export class LocalEnuFrame {
  constructor(originLatDeg, originLonDeg, originAltM = 0) {
    this.originLat = originLatDeg;
    this.originLon = originLonDeg;
    this.originAltM = originAltM;

    const ecef = wgs84ToEcef(originLatDeg, originLonDeg, originAltM);
    this.ox = ecef[0];
    this.oy = ecef[1];
    this.oz = ecef[2];

    const lat0 = originLatDeg * DEG2RAD;
    const lon0 = originLonDeg * DEG2RAD;
    this.sinLat = Math.sin(lat0);
    this.cosLat = Math.cos(lat0);
    this.sinLon = Math.sin(lon0);
    this.cosLon = Math.cos(lon0);
  }

  /**
   * Convert WGS84 (latDeg, lonDeg, altM) to Three.js scene coordinates in kilometers:
   * returns [eastKm, upKm, southKm] where -Z is North.
   */
  toSceneKm(latDeg, lonDeg, altM, out = [0, 0, 0]) {
    const lat = latDeg * DEG2RAD;
    const lon = lonDeg * DEG2RAD;
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);

    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    const x = (n + altM) * cosLat * cosLon - this.ox;
    const y = (n + altM) * cosLat * sinLon - this.oy;
    const z = (n * (1.0 - WGS84_E2) + altM) * sinLat - this.oz;

    const eastM = -this.sinLon * x + this.cosLon * y;
    const northM = -this.sinLat * this.cosLon * x - this.sinLat * this.sinLon * y + this.cosLat * z;
    const upM = this.cosLat * this.cosLon * x + this.cosLat * this.sinLon * y + this.sinLat * z;

    out[0] = eastM * 0.001;
    out[1] = upM * 0.001;
    out[2] = -northM * 0.001; // Three.js -Z is North
    return out;
  }

  /**
   * Convert WGS84 (latDeg, lonDeg, altM) into separated curved-Earth coordinates:
   * returns [eastKm, altAboveSurfaceKm, southKm, surfaceCurvatureYKm].
   * Allows applying vertical exaggeration strictly to aircraft altitude above the
   * curved WGS84 reference surface without amplifying Earth curvature downward.
   */
  toSceneCurvedKm(latDeg, lonDeg, altM, out = [0, 0, 0, 0]) {
    const lat = latDeg * DEG2RAD;
    const lon = lonDeg * DEG2RAD;
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);

    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    // Point at the airport reference elevation on the curved WGS84 ellipsoid
    const sx = (n + this.originAltM) * cosLat * cosLon - this.ox;
    const sy = (n + this.originAltM) * cosLat * sinLon - this.oy;
    const sz = (n * (1.0 - WGS84_E2) + this.originAltM) * sinLat - this.oz;
    const surfUpM = this.cosLat * this.cosLon * sx + this.cosLat * this.sinLon * sy + this.sinLat * sz;

    // Point at actual aircraft altitude
    const x = (n + altM) * cosLat * cosLon - this.ox;
    const y = (n + altM) * cosLat * sinLon - this.oy;
    const z = (n * (1.0 - WGS84_E2) + altM) * sinLat - this.oz;
    const eastM = -this.sinLon * x + this.cosLon * y;
    const northM = -this.sinLat * this.cosLon * x - this.sinLat * this.sinLon * y + this.cosLat * z;
    const upM = this.cosLat * this.cosLon * x + this.cosLat * this.sinLon * y + this.sinLat * z;

    out[0] = eastM * 0.001;
    out[1] = (upM - surfUpM) * 0.001;
    out[2] = -northM * 0.001;
    out[3] = surfUpM * 0.001;
    return out;
  }

  /**
   * Project an ENU offset (eastKm, northKm) onto the curved WGS84 surface at originAltM.
   */
  offsetToCurvedSurfaceKm(eastKm, northKm, out = [0, 0, 0]) {
    const dLat = (northKm / 111.132);
    const dLon = eastKm / (111.320 * Math.max(0.05, this.cosLat));
    return this.toSceneKm(this.originLat + dLat, this.originLon + dLon, this.originAltM, out);
  }
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = 6371.0088;
  const p1 = lat1 * DEG2RAD;
  const p2 = lat2 * DEG2RAD;
  const dp = (lat2 - lat1) * DEG2RAD;
  const dl = (lon2 - lon1) * DEG2RAD;
  const a = Math.sin(dp * 0.5) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl * 0.5) ** 2;
  return 2 * r * Math.asin(Math.min(1.0, Math.sqrt(a)));
}
