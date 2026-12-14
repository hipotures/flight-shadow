// Centralized measurement unit conversion and formatting for FlightShadow.
// Canonical internal/API units are preserved unchanged:
//   - altitude / elevation / runway length: feet (ft)
//   - horizontal distance / radius / trail width: kilometers (km)
//   - ground speed: knots (kt)
//   - vertical rate: feet per minute (ft/min)

export const UNIT_STORAGE_KEY = 'fs.units.profile.v1';
export const UNIT_PROFILES = ['metric', 'aviation', 'imperial'];

export const FT_TO_M = 0.3048;
export const KM_TO_NM = 1.0 / 1.852;
export const KM_TO_MI = 1.0 / 1.609344;
export const KT_TO_KMH = 1.852;
export const KT_TO_MPH = 1.1507794480235425;
export const FPM_TO_MPS = 0.3048 / 60.0; // 0.00508

export const PROFILE_META = {
  metric: {
    id: 'metric',
    label: 'Metric',
    altUnit: 'm',
    distUnit: 'km',
    speedUnit: 'km/h',
    vrateUnit: 'm/s',
    runwayUnit: 'm',
    altStep: 500,
  },
  aviation: {
    id: 'aviation',
    label: 'Aviation',
    altUnit: 'ft',
    distUnit: 'NM',
    speedUnit: 'kt',
    vrateUnit: 'ft/min',
    runwayUnit: 'm',
    altStep: 1000,
  },
  imperial: {
    id: 'imperial',
    label: 'Imperial',
    altUnit: 'ft',
    distUnit: 'mi',
    speedUnit: 'mph',
    vrateUnit: 'ft/min',
    runwayUnit: 'ft',
    altStep: 1000,
  },
};

export function normalizeUnitProfile(profile) {
  return UNIT_PROFILES.includes(profile) ? profile : 'metric';
}

export function getProfileMeta(profile) {
  return PROFILE_META[normalizeUnitProfile(profile)];
}

export function loadUnitProfile() {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(UNIT_STORAGE_KEY);
      if (saved && UNIT_PROFILES.includes(saved)) return saved;
    }
  } catch (_) {}
  return 'metric';
}

export function saveUnitProfile(profile) {
  const p = normalizeUnitProfile(profile);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UNIT_STORAGE_KEY, p);
    }
  } catch (_) {}
  return p;
}

// --- Conversions: canonical -> display ---

export function altFromCanonicalFt(ft, profile) {
  if (ft == null || !Number.isFinite(ft)) return null;
  return normalizeUnitProfile(profile) === 'metric' ? ft * FT_TO_M : ft;
}

export function altToCanonicalFt(val, profile) {
  if (val == null || !Number.isFinite(val)) return null;
  return normalizeUnitProfile(profile) === 'metric' ? val / FT_TO_M : val;
}

export function distFromCanonicalKm(km, profile) {
  if (km == null || !Number.isFinite(km)) return null;
  const p = normalizeUnitProfile(profile);
  if (p === 'aviation') return km * KM_TO_NM;
  if (p === 'imperial') return km * KM_TO_MI;
  return km;
}

export function distToCanonicalKm(val, profile) {
  if (val == null || !Number.isFinite(val)) return null;
  const p = normalizeUnitProfile(profile);
  if (p === 'aviation') return val / KM_TO_NM;
  if (p === 'imperial') return val / KM_TO_MI;
  return val;
}

export function runwayFromCanonicalFt(ft, profile) {
  if (ft == null || !Number.isFinite(ft)) return null;
  const p = normalizeUnitProfile(profile);
  // Metric & Aviation both display runway lengths in meters; Imperial displays feet
  return p === 'imperial' ? ft : ft * FT_TO_M;
}

export function speedFromCanonicalKt(kt, profile) {
  if (kt == null || !Number.isFinite(kt)) return null;
  const p = normalizeUnitProfile(profile);
  if (p === 'metric') return kt * KT_TO_KMH;
  if (p === 'imperial') return kt * KT_TO_MPH;
  return kt;
}

export function vrateFromCanonicalFpm(fpm, profile) {
  if (fpm == null || !Number.isFinite(fpm)) return null;
  return normalizeUnitProfile(profile) === 'metric' ? fpm * FPM_TO_MPS : fpm;
}

// --- Formatting helpers ---

export function formatAltitude(ft, profile) {
  const v = altFromCanonicalFt(ft, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  return `${Math.round(v).toLocaleString('en-US')} ${meta.altUnit}`;
}

export function formatElevation(ft, profile) {
  return formatAltitude(ft, profile);
}

export function formatDistance(km, profile, decimals = 1) {
  const v = distFromCanonicalKm(km, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  return `${v.toFixed(decimals)} ${meta.distUnit}`;
}

export function formatRadius(km, profile) {
  const v = distFromCanonicalKm(km, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  if (meta.id === 'metric') {
    return `${Math.round(v)} ${meta.distUnit}`;
  }
  const rounded = v >= 20 ? Math.round(v) : Number(v.toFixed(1));
  return `${rounded} ${meta.distUnit}`;
}

export function formatTrailWidth(km, profile) {
  if (km == null || !Number.isFinite(km)) return '—';
  const p = normalizeUnitProfile(profile);
  if (p === 'metric') {
    const meters = Math.round(km * 1000);
    return meters >= 1000 ? `${km.toFixed(2)} km` : `${meters} m`;
  }
  const v = distFromCanonicalKm(km, p);
  const meta = getProfileMeta(p);
  return `${v.toFixed(2)} ${meta.distUnit}`;
}

export function formatRunwayLength(ft, profile) {
  const v = runwayFromCanonicalFt(ft, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  return `${Math.round(v).toLocaleString('en-US')} ${meta.runwayUnit}`;
}

export function formatSpeed(kt, profile) {
  const v = speedFromCanonicalKt(kt, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  return `${Math.round(v).toLocaleString('en-US')} ${meta.speedUnit}`;
}

export function formatVerticalRate(fpm, profile) {
  const v = vrateFromCanonicalFpm(fpm, profile);
  if (v == null) return '—';
  const meta = getProfileMeta(profile);
  const sign = v > 0 ? '+' : '';
  if (meta.id === 'metric') {
    return `${sign}${v.toFixed(1)} ${meta.vrateUnit}`;
  }
  return `${sign}${Math.round(v).toLocaleString('en-US')} ${meta.vrateUnit}`;
}
