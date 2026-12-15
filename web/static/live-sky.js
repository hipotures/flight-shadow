/**
 * FlightShadow M5 — Live Sky & Georeferenced Mixed Reality Renderer & Controller.
 *
 * Strictly separates:
 *  - Measured live ADS-B observations (anchor dot),
 *  - Bounded kinematically predicted positions (reticle + uncertainty ring + leader),
 *  - Stale frozen observations (muted marker, extrapolation stopped at horizon),
 *  - Optional historical M2–M4 overlays (translucent, explicitly labeled HISTORICAL).
 *
 * Uses fixed-radius sky-dome projection (R = 250 m) along true WGS84->ECEF->ENU
 * unit rays so distant aircraft preserve exact azimuth/elevation without far-plane
 * clipping or stereo depth discomfort. Never modifies XR camera tracking.
 */

import { formatAltitude, formatDistance, formatSpeed } from './units.js';

export const SKY_DOME_RADIUS_M = 480.0;
export const KNOTS_TO_MPS = 0.5144444444444445;
export const FPM_TO_MPS = 0.00508;
export const DEFAULT_FRESHNESS = Object.freeze({
  liveMaxS: 5.0,
  predictMaxS: 15.0,
  staleMaxS: 60.0,
});

// ---------------------------------------------------------------------------
// Pure Mathematical & Capability Helpers (Deterministic, Node-testable)
// ---------------------------------------------------------------------------

/**
 * Convert local ENU [east, north, up] (meters) to Three.js right-handed
 * sky-dome coordinates (+X = East, +Y = Up, -Z = North) at `radiusM`.
 */
export function enuToSkyDome(enu, radiusM = SKY_DOME_RADIUS_M) {
  const [e, n, u] = enu;
  const len = Math.hypot(e, n, u);
  if (!Number.isFinite(len) || len < 1e-6) {
    return [0, radiusM, 0];
  }
  const s = radiusM / len;
  return [e * s, u * s, -n * s];
}

/**
 * Monotonic log-mapped sky-dome radius (400 m .. 475 m) from true slant range.
 * Closer aircraft sit physically closer in the WebGL depth buffer so hardware Z-testing
 * naturally occludes distant markers behind closer ones without stereo discomfort.
 */
export function skyDomeRadiusForRange(slantRangeM) {
  const km = Math.max(0.5, Math.min(200.0, (Number.isFinite(slantRangeM) ? slantRangeM : 50000) / 1000.0));
  const t = Math.log10(km / 0.5) / Math.log10(200.0 / 0.5);
  return 400.0 + t * 75.0;
}

/**
 * Estimate angular parallax uncertainty (degrees) for a calibration landmark at horizontal
 * distance `horizDistM` assuming `posUncertaintyM` (default 10 m) observer GPS/standing offset.
 */
export function computeLandmarkErrorDeg(horizDistM, posUncertaintyM = 10.0) {
  if (!Number.isFinite(horizDistM) || horizDistM <= 0.5) return 90.0;
  return (Math.atan2(posUncertaintyM, horizDistM) * 180.0) / Math.PI;
}

/**
 * Angular decluttering for sky-dome callout labels.
 * Candidates must already be sorted in priority order (hovered first, then closest slant_range_m).
 * Keeps a candidate only if its angular footprint does not overlap any already-accepted label
 * (including `reservedBoxes`, e.g. the currently selected aircraft callout).
 */
export function declutterAngularLabels(candidates, reservedBoxes = [], markerScale = 1.0, maxLabels = 18) {
  const minAzDeg = 7.6 * Math.max(0.7, markerScale);
  const minElDeg = 3.0 * Math.max(0.7, markerScale);
  const occupied = [...reservedBoxes];
  const accepted = [];

  for (const c of candidates) {
    if (accepted.length >= maxLabels) break;
    const az = c.azDeg;
    const el = c.elDeg;
    const cosEl = Math.max(0.18, Math.cos((el * Math.PI) / 180));
    let overlaps = false;
    if (!c.isHov) {
      for (const box of occupied) {
        let dAz = Math.abs(az - box.azDeg);
        if (dAz > 180) dAz = 360 - dAz;
        const dAzEff = dAz * cosEl;
        const dEl = Math.abs(el - box.elDeg);
        if (dAzEff < (box.halfW || minAzDeg) && dEl < (box.halfH || minElDeg)) {
          overlaps = true;
          break;
        }
      }
    }
    if (!overlaps) {
      accepted.push(c);
      occupied.push({ azDeg: az, elDeg: el, halfW: minAzDeg, halfH: minElDeg });
    }
  }
  return accepted;
}

/**
 * Convert ENU [e, n, u] to { azimuthDeg, elevationDeg, slantRangeM, horizontalRangeM }.
 */
export function enuToAzElRange(enu) {
  const [e, n, u] = enu;
  const horiz = Math.hypot(e, n);
  const slant = Math.hypot(horiz, u);
  const az = ((Math.atan2(e, n) * 180) / Math.PI + 360) % 360;
  const el = slant > 1e-6 ? (Math.atan2(u, horiz) * 180) / Math.PI : 0;
  return {
    azimuthDeg: az,
    elevationDeg: el,
    slantRangeM: slant,
    horizontalRangeM: horiz,
  };
}

/**
 * Compute True-North yaw offset (degrees in (-180, 180]) given a landmark's true
 * geodetic azimuth and the user's XR sightline ray direction [rx, ry, rz].
 */
export function computeYawOffsetDeg(landmarkTrueAzDeg, xrRayDir) {
  const [rx, _ry, rz] = xrRayDir;
  if (Math.hypot(rx, rz) < 1e-5) {
    throw new Error('Sightline ray must not be purely vertical');
  }
  const xrAz = ((Math.atan2(rx, -rz) * 180) / Math.PI + 360) % 360;
  let delta = ((landmarkTrueAzDeg - xrAz) % 360 + 360) % 360;
  if (delta > 180) delta -= 360;
  return delta;
}

/**
 * Classify observation freshness state from age in seconds.
 */
export function classifyFreshness(ageS, cfg = DEFAULT_FRESHNESS) {
  const a = Math.max(0, ageS);
  if (a < cfg.liveMaxS) return 'LIVE';
  if (a <= cfg.predictMaxS) return 'PREDICTED';
  if (a <= cfg.staleMaxS) return 'STALE';
  return 'EXPIRED';
}

/**
 * Client-side bounded short-horizon ENU extrapolation between SSE updates.
 * Strictly stops extrapolating past `cfg.predictMaxS`.
 */
export function extrapolateEnu(ac, nowMs, cfg = DEFAULT_FRESHNESS) {
  const rawAgeS = Math.max(0, (nowMs - ac.source_observed_ms) / 1000);
  const freshness = classifyFreshness(rawAgeS, cfg);
  const base = ac.measured_enu_m || [0, 0, 0];
  const minSpd = ac.on_ground ? 1.0 : 0.0;
  if (
    ac.ground_speed_kt == null ||
    ac.track_deg == null ||
    !Number.isFinite(ac.ground_speed_kt) ||
    !Number.isFinite(ac.track_deg) ||
    ac.ground_speed_kt < minSpd ||
    freshness === 'EXPIRED'
  ) {
    return { enu: base.slice(), freshness, ageS: rawAgeS, predAgeS: 0, isPredicted: false };
  }
  const dt = Math.min(rawAgeS, cfg.predictMaxS);
  if (dt <= 0.05) {
    return { enu: base.slice(), freshness, ageS: rawAgeS, predAgeS: 0, isPredicted: false };
  }
  const spd = ac.ground_speed_kt * KNOTS_TO_MPS;
  const rad = (ac.track_deg * Math.PI) / 180;
  const ve = spd * Math.sin(rad);
  const vn = spd * Math.cos(rad);
  const vu =
    !ac.on_ground && ac.alt_m != null && ac.vertical_rate_fpm != null && Math.abs(ac.vertical_rate_fpm) <= 12000
      ? ac.vertical_rate_fpm * FPM_TO_MPS
      : 0;
  return {
    enu: [base[0] + ve * dt, base[1] + vn * dt, base[2] + vu * dt],
    freshness,
    ageS: rawAgeS,
    predAgeS: dt,
    isPredicted: true,
  };
}

/**
 * Detect actual runtime WebXR capabilities (`immersive-vr` and `immersive-ar`).
 */
export async function detectWebXrCapabilities(nav = typeof navigator !== 'undefined' ? navigator : null) {
  const out = { webxr: false, immersiveVr: false, immersiveAr: false };
  if (!nav || !nav.xr || typeof nav.xr.isSessionSupported !== 'function') {
    return out;
  }
  out.webxr = true;
  try {
    out.immersiveVr = Boolean(await nav.xr.isSessionSupported('immersive-vr'));
  } catch {
    out.immersiveVr = false;
  }
  try {
    out.immersiveAr = Boolean(await nav.xr.isSessionSupported('immersive-ar'));
  } catch {
    out.immersiveAr = false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live Sky 3D / VR / Mixed Reality Layer
// ---------------------------------------------------------------------------

const MAX_LIVE_INSTANCES = 512;
const MAX_TRAIL_VERTICES = 24000;

export class LiveSkyLayer {
  /**
   * @param {THREE.Scene} threeScene
   * @param {{ onSelectAircraft?: (ac: any) => void, onStatusChange?: (st: any) => void }} callbacks
   */
  constructor(threeScene, callbacks = {}) {
    this.THREE = window.THREE;
    this.scene = threeScene;
    this.callbacks = callbacks;

    this.active = false;
    this.passthroughMode = false; // true in immersive-ar or simulated passthrough
    this.simulatedPassthrough = false;

    // Independent geographic alignment root (never coupled to #world scale or VR locomotion)
    this.root = new this.THREE.Group();
    this.root.name = 'live-sky-root';
    this.root.visible = false;
    this.scene.add(this.root);

    // Calibration state (session-specific, persisted separately from Observer Profiles)
    this.calibration = {
      calibrated: false,
      yawOffsetDeg: 0,
      fineYawTrimDeg: 0,
      pitchTrimDeg: 0,
      landmarkName: null,
      estimatedAccuracyDeg: null,
      needsRecalibration: false,
    };

    // Visual preferences
    this.prefs = {
      markerScale: 1.0,
      showLabels: true,
      showTrails: true,
      showNearestAirport: true,
      brightness: 1.0,
      nightDim: false,
      approachOnly: false,
      radiusKm: 100,
      historicalOverlay: false,
      historicalOpacity: 0.35,
    };

    // Nearest major airport for "Approaching nearest airport" filter
    this.nearestAirport = null;
    this.routeCache = new Map();
    this.routeInFlight = new Set();
    this.renderedSkyPositions = []; // [{ icao, localPos: [x,y,z] }]
    this._pickWp = new this.THREE.Vector3();
    this._pickToTarget = new this.THREE.Vector3();
    this._pickVisLabels = [];

    // Active aircraft state map: icao_hex -> { data, blendFromEnu, blendStartMs, trail: [] }
    this.aircraftMap = new Map();
    this.orderedIcaos = [];
    this.selectedIcao = null;
    this.hoveredIcao = null;
    this.activeProfile = null;
    this.sse = null;
    this.sseReconnectTimer = null;
    this.sseState = 'disconnected';
    this.lastEventMs = 0;
    this.lastSseLatencyMs = 0;
    this.providerId = 'simulated';
    this.lastPredMs = 0;
    this.lastGeomUpdateMs = 0;
    this.drawCalls = 0;

    this._buildGeometry();
  }

  _buildGeometry() {
    const THREE = this.THREE;

    // 1. Horizon compass ring & cardinal ticks (daylight-compatible dark backing + cyan ticks)
    this.horizonGroup = new THREE.Group();
    const ringPts = [];
    const segs = 144;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      ringPts.push(
        Math.sin(a0) * SKY_DOME_RADIUS_M, 0, -Math.cos(a0) * SKY_DOME_RADIUS_M,
        Math.sin(a1) * SKY_DOME_RADIUS_M, 0, -Math.cos(a1) * SKY_DOME_RADIUS_M,
      );
    }
    // 15-degree azimuth ticks + 15/30/60 elevation arcs at N/E/S/W
    for (let deg = 0; deg < 360; deg += 15) {
      const rad = (deg * Math.PI) / 180;
      const h = deg % 90 === 0 ? 22.0 : deg % 45 === 0 ? 13.0 : 6.5;
      ringPts.push(
        Math.sin(rad) * SKY_DOME_RADIUS_M, 0, -Math.cos(rad) * SKY_DOME_RADIUS_M,
        Math.sin(rad) * SKY_DOME_RADIUS_M, h, -Math.cos(rad) * SKY_DOME_RADIUS_M,
      );
    }
    const ringGeo = new THREE.BufferGeometry();
    ringGeo.setAttribute('position', new THREE.Float32BufferAttribute(ringPts, 3));
    const ringMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    this.horizonLine = new THREE.LineSegments(ringGeo, ringMat);
    this.horizonGroup.add(this.horizonLine);

    // Cardinal sprites (N / E / S / W)
    const cardinals = [
      ['N', 0, '#fbbf24'],
      ['E', 90, '#7dd3fc'],
      ['S', 180, '#7dd3fc'],
      ['W', 270, '#7dd3fc'],
    ];
    for (const [txt, deg, col] of cardinals) {
      const sp = this._makeTextSprite(txt, col, 40, true);
      const rad = (deg * Math.PI) / 180;
      sp.position.set(Math.sin(rad) * (SKY_DOME_RADIUS_M - 8), 34, -Math.cos(rad) * (SKY_DOME_RADIUS_M - 8));
      sp.scale.set(26, 26, 1);
      this.horizonGroup.add(sp);
    }
    this.root.add(this.horizonGroup);

    // 2. Batched GPU InstancedMesh for HOLLOW dark daylight-contrast backing ring
    // (inner radius 0.70 keeps the center of the reticle 100% transparent so the real aircraft is never covered!)
    const haloGeo = new THREE.RingGeometry(0.70, 1.14, 4);
    const haloMat = new THREE.MeshBasicMaterial({
      color: 0x020617,
      transparent: true,
      opacity: 0.82,
      alphaTest: 0.1,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    this.haloMesh = new THREE.InstancedMesh(haloGeo, haloMat, MAX_LIVE_INSTANCES);
    this.haloMesh.count = 0;
    this.haloMesh.frustumCulled = false;
    this.haloMesh.renderOrder = 4;
    this.root.add(this.haloMesh);

    // 3. Batched GPU InstancedMesh for predicted aircraft reticles (open hollow diamond, depth-occluded)
    const reticleGeo = new THREE.RingGeometry(0.78, 1.05, 4);
    const reticleMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: false,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    });
    this.reticleMesh = new THREE.InstancedMesh(reticleGeo, reticleMat, MAX_LIVE_INSTANCES);
    this.reticleMesh.count = 0;
    this.reticleMesh.frustumCulled = false;
    this.reticleMesh.renderOrder = 5;
    this.reticleMesh.name = 'live-aircraft-reticles';
    this.root.add(this.reticleMesh);

    // 4. Batched GPU InstancedMesh for last-measured anchor dots (depth-occluded)
    const dotGeo = new THREE.CircleGeometry(0.38, 12);
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: false,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    });
    this.measuredDotMesh = new THREE.InstancedMesh(dotGeo, dotMat, MAX_LIVE_INSTANCES);
    this.measuredDotMesh.count = 0;
    this.measuredDotMesh.frustumCulled = false;
    this.measuredDotMesh.renderOrder = 4;
    this.root.add(this.measuredDotMesh);

    // 5. Batched GPU InstancedMesh for angular uncertainty rings
    const uncGeo = new THREE.RingGeometry(0.92, 1.0, 24);
    const uncMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
    });
    this.uncertaintyMesh = new THREE.InstancedMesh(uncGeo, uncMat, MAX_LIVE_INSTANCES);
    this.uncertaintyMesh.count = 0;
    this.uncertaintyMesh.frustumCulled = false;
    this.uncertaintyMesh.renderOrder = 3;
    this.root.add(this.uncertaintyMesh);

    // 6. Extrapolation leader vectors (last measured -> predicted)
    const vecPos = new Float32Array(MAX_LIVE_INSTANCES * 6);
    const vecGeo = new THREE.BufferGeometry();
    vecGeo.setAttribute('position', new THREE.BufferAttribute(vecPos, 3));
    vecGeo.setDrawRange(0, 0);
    const vecMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.75,
      depthWrite: false,
    });
    this.extrapLines = new THREE.LineSegments(vecGeo, vecMat);
    this.extrapLines.frustumCulled = false;
    this.root.add(this.extrapLines);

    // 7. Recent bounded live trails on the sky dome
    const trailPos = new Float32Array(MAX_TRAIL_VERTICES * 3);
    const trailCol = new Float32Array(MAX_TRAIL_VERTICES * 3);
    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3));
    trailGeo.setAttribute('color', new THREE.BufferAttribute(trailCol, 3));
    trailGeo.setDrawRange(0, 0);
    const trailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    this.trailLines = new THREE.LineSegments(trailGeo, trailMat);
    this.trailLines.frustumCulled = false;
    this.root.add(this.trailLines);

    // 8. Landmark beacons, nearest-airport horizon beacon & compact callsign label pool
    this.landmarkGroup = new THREE.Group();
    this.root.add(this.landmarkGroup);
    this.nearestAirportGroup = new THREE.Group();
    this.root.add(this.nearestAirportGroup);

    this.labelPool = [];
    for (let i = 0; i < 24; i++) {
      const sp = this._makeCalloutSprite();
      sp.visible = false;
      this.root.add(sp);
      this.labelPool.push(sp);
    }

    // Dedicated rich 4-line telemetry card for the currently selected aircraft
    // (always visible next to the aircraft in the sky, even when general Labels are OFF).
    this.selectedCalloutSprite = this._makeSelectedCalloutSprite();
    this.selectedCalloutSprite.visible = false;
    this.root.add(this.selectedCalloutSprite);

    this._tmpMat = new THREE.Matrix4();
    this._tmpPos = new THREE.Vector3();
    this._tmpQuat = new THREE.Quaternion();
    this._tmpScale = new THREE.Vector3();
    this._tmpColor = new THREE.Color();
    this._tmpUp = new THREE.Vector3(0, 1, 0);
    this._origin = new THREE.Vector3(0, 0, 0);
  }

  _makeTextSprite(text, color = '#e2e8f0', fontPx = 36, darkOutline = true) {
    const THREE = this.THREE;
    const c = document.createElement('canvas');
    const fontStr = `700 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const mctx = c.getContext('2d');
    mctx.font = fontStr;
    const measuredW = Math.ceil(mctx.measureText(text).width);
    const padX = Math.max(24, Math.ceil(fontPx * 0.8));
    const padY = Math.max(16, Math.ceil(fontPx * 0.5));
    c.width = Math.max(128, measuredW + padX * 2);
    c.height = Math.max(96, fontPx + padY * 2);
    const ctx = c.getContext('2d');
    ctx.font = fontStr;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (darkOutline) {
      ctx.lineWidth = Math.max(5, Math.round(fontPx * 0.22));
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(2, 6, 23, 0.92)';
      ctx.strokeText(text, c.width / 2, c.height / 2);
    }
    ctx.fillStyle = color;
    ctx.fillText(text, c.width / 2, c.height / 2);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
    const sp = new THREE.Sprite(mat);
    sp.userData.aspect = c.width / c.height;
    return sp;
  }

  _makeCalloutSprite() {
    const THREE = this.THREE;
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 96;
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 8;
    const mat = new THREE.SpriteMaterial({
      map: tex,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    const sp = new THREE.Sprite(mat);
    sp.renderOrder = 10;
    sp.userData = { canvas: c, ctx: c.getContext('2d'), tex, lastKey: '' };
    return sp;
  }

  _updateCalloutSprite(sp, ac, freshness, isSelected) {
    const label = ac.callsign || (ac.icao_hex || 'UNKNOWN').toUpperCase();
    const altTxt =
      ac.alt_m != null && Number.isFinite(ac.alt_m)
        ? `${formatAltitude(ac.alt_m / 0.3048)}${ac.alt_source === 'barometric_only' ? ' BARO' : ''}`
        : ac.on_ground
          ? 'GND'
          : 'ALT UNK';
    const distTxt = Number.isFinite(ac.slant_range_m) ? formatDistance(ac.slant_range_m / 1000) : '—';
    const badge =
      freshness === 'LIVE'
        ? 'LIVE'
        : freshness === 'PREDICTED'
          ? `PRED +${Math.round(ac.predAgeS || 0)}s`
          : `STALE ${Math.round(ac.ageS || 0)}s`;
    const key = `${label}|${altTxt}|${distTxt}|${badge}|${isSelected ? 1 : 0}`;
    if (sp.userData.lastKey === key) return;
    sp.userData.lastKey = key;

    const { ctx, canvas, tex } = sp.userData;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Daylight & AR passthrough-legible 100% opaque dark backing (prevents alpha shimmer in AR)
    ctx.fillStyle = isSelected ? '#0b1d33' : '#06101e';
    ctx.strokeStyle = isSelected
      ? '#fbbf24'
      : freshness === 'LIVE'
        ? '#22d3ee'
        : freshness === 'PREDICTED'
          ? '#38bdf8'
          : '#94a3b8';
    ctx.lineWidth = isSelected ? 5 : 3;
    ctx.fillRect(4, 4, canvas.width - 8, canvas.height - 8);
    ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);

    ctx.font = '700 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = isSelected ? '#fef08a' : '#f8fafc';
    ctx.fillText(label, 14, 12);

    ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillStyle =
      freshness === 'LIVE' ? '#34d399' : freshness === 'PREDICTED' ? '#38bdf8' : '#f59e0b';
    ctx.fillText(badge, canvas.width - 14, 16);

    ctx.font = '500 21px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${altTxt} · ${distTxt}`, 14, 52);

    tex.needsUpdate = true;
  }

  _makeSelectedCalloutSprite() {
    const THREE = this.THREE;
    const c = document.createElement('canvas');
    c.width = 520;
    c.height = 172;
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 8;
    // Hardware depthTest: true + renderOrder 15 (< panel renderOrder 20 & flightCard 40)
    // so closer spatial panels and the Pop-up Flight Card properly occlude distant sky labels.
    const mat = new THREE.SpriteMaterial({
      map: tex,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    const sp = new THREE.Sprite(mat);
    sp.renderOrder = 15;
    sp.userData = { canvas: c, ctx: c.getContext('2d'), tex, lastKey: '' };
    return sp;
  }

  _updateSelectedCalloutSprite(sp, ac, freshness, isApproaching) {
    const label = ac.callsign || (ac.icao_hex || 'UNKNOWN').toUpperCase();
    const reg = ac.registration ? ` · ${ac.registration}` : '';
    const route = ac.callsign ? this.routeCache.get(ac.callsign) || null : null;
    const routeTxt = route
      ? route.route_codes || 'Route: N/A'
      : ac.callsign
        ? 'Route: lookup…'
        : 'Route: —';
    const aptTag = isApproaching && this.nearestAirport ? ` [→ ${this.nearestAirport.code}]` : '';
    const typeName =
      route && route.aircraft_type_name
        ? `${route.aircraft_type_name}${ac.aircraft_type ? ` (${ac.aircraft_type})` : ''}`
        : ac.aircraft_type || 'Type unknown';
    const altTxt =
      ac.alt_m != null && Number.isFinite(ac.alt_m)
        ? `${formatAltitude(ac.alt_m / 0.3048)}${ac.alt_source === 'barometric_only' ? ' BARO' : ''}`
        : ac.on_ground
          ? 'GND'
          : 'ALT UNK';
    const spdTxt = ac.ground_speed_kt != null && Number.isFinite(ac.ground_speed_kt) ? formatSpeed(ac.ground_speed_kt) : '—';
    const distTxt = Number.isFinite(ac.slant_range_m) ? formatDistance(ac.slant_range_m / 1000) : '—';
    const badge =
      freshness === 'LIVE'
        ? 'LIVE'
        : freshness === 'PREDICTED'
          ? `PRED +${Math.round(ac.predAgeS || 0)}s`
          : `STALE ${Math.round(ac.ageS || 0)}s`;

    const key = `${label}|${reg}|${routeTxt}|${aptTag}|${typeName}|${altTxt}|${spdTxt}|${distTxt}|${badge}`;
    if (sp.userData.lastKey === key) return;
    sp.userData.lastKey = key;

    const { ctx, canvas, tex } = sp.userData;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = '#061222';
    ctx.strokeStyle = isApproaching ? '#fbbf24' : '#38bdf8';
    ctx.lineWidth = 4;
    ctx.fillRect(4, 4, canvas.width - 8, canvas.height - 8);
    ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);

    // Line 1: Callsign + Reg + Freshness badge
    ctx.font = '700 30px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#fef08a';
    ctx.fillText(`${label}${reg}`, 16, 12);

    ctx.font = '700 20px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillStyle = freshness === 'LIVE' ? '#34d399' : freshness === 'PREDICTED' ? '#38bdf8' : '#f59e0b';
    ctx.fillText(badge, canvas.width - 16, 16);

    // Line 2: Origin -> Destination route + approach tag
    ctx.font = '700 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = isApproaching ? '#fbbf24' : '#38bdf8';
    ctx.fillText(`${routeTxt}${aptTag}`, 16, 52);

    // Line 3: Full Aircraft Model Name
    ctx.font = '600 21px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#e2e8f0';
    ctx.fillText(typeName.slice(0, 36), 16, 88);

    // Line 4: Altitude · Speed · Distance
    ctx.font = '500 21px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(`${altTxt} · ${spdTxt} · ${distTxt}`, 16, 124);

    tex.needsUpdate = true;
  }

  /**
   * Apply current yaw + fine yaw calibration strictly around world +Y (gravity-plumb).
   * Never tilts the sky dome around X/Z (which would roll the horizon when looking sideways)
   * and never modifies XR camera tracking.
   */
  applyCalibrationTransform() {
    const totalYawRad =
      ((this.calibration.yawOffsetDeg + this.calibration.fineYawTrimDeg) * Math.PI) / 180;
    this.root.rotation.set(0, totalYawRad, 0, 'YXZ');
  }

  _calStorageKey(profileId) {
    return `flightshadow_live_cal_v1_${profileId || 'default'}`;
  }

  _saveCalibration(throttled = false) {
    if (typeof localStorage === 'undefined' || !this.activeProfile) return;
    const doSave = () => {
      try {
        const payload = {
          yawOffsetDeg: this.calibration.yawOffsetDeg,
          fineYawTrimDeg: this.calibration.fineYawTrimDeg,
          pitchTrimDeg: this.calibration.pitchTrimDeg,
          calibrated: this.calibration.calibrated,
          landmarkName: this.calibration.landmarkName,
          estimatedAccuracyDeg: this.calibration.estimatedAccuracyDeg,
          savedAtMs: Date.now(),
        };
        localStorage.setItem(this._calStorageKey(this.activeProfile.id), JSON.stringify(payload));
      } catch {}
    };
    if (throttled) {
      if (this._calSaveTimer) clearTimeout(this._calSaveTimer);
      this._calSaveTimer = setTimeout(doSave, 250);
    } else {
      if (this._calSaveTimer) {
        clearTimeout(this._calSaveTimer);
        this._calSaveTimer = null;
      }
      doSave();
    }
  }

  _loadCalibration(profileId) {
    if (typeof localStorage === 'undefined' || !profileId) return false;
    try {
      const raw = localStorage.getItem(this._calStorageKey(profileId));
      if (!raw) return false;
      const saved = JSON.parse(raw);
      if (typeof saved.yawOffsetDeg !== 'number' || typeof saved.fineYawTrimDeg !== 'number') {
        return false;
      }
      this.calibration.yawOffsetDeg = saved.yawOffsetDeg;
      this.calibration.fineYawTrimDeg = saved.fineYawTrimDeg;
      this.calibration.pitchTrimDeg = typeof saved.pitchTrimDeg === 'number' ? saved.pitchTrimDeg : 0;
      this.calibration.calibrated = Boolean(saved.calibrated);
      this.calibration.needsRecalibration = false;
      this.calibration.landmarkName = saved.landmarkName || null;
      this.calibration.estimatedAccuracyDeg =
        typeof saved.estimatedAccuracyDeg === 'number' ? saved.estimatedAccuracyDeg : null;
      this.applyCalibrationTransform();
      this._emitStatus();
      return true;
    } catch {
      return false;
    }
  }

  setCalibration(yawOffsetDeg, meta = {}) {
    this.calibration.yawOffsetDeg = yawOffsetDeg;
    this.calibration.calibrated = true;
    this.calibration.needsRecalibration = false;
    if (meta.landmarkName !== undefined) this.calibration.landmarkName = meta.landmarkName;
    if (meta.estimatedAccuracyDeg !== undefined)
      this.calibration.estimatedAccuracyDeg = meta.estimatedAccuracyDeg;
    this.applyCalibrationTransform();
    this._saveCalibration(false);
    this._emitStatus();
  }

  adjustFineYaw(deltaDeg) {
    this.calibration.fineYawTrimDeg = Math.round((this.calibration.fineYawTrimDeg + deltaDeg) * 10) / 10;
    this.calibration.calibrated = true;
    this.applyCalibrationTransform();
    this._saveCalibration(true);
    this._emitStatus();
  }

  adjustPitchTrim(deltaDeg) {
    this.calibration.pitchTrimDeg = Math.max(
      -15,
      Math.min(15, Math.round((this.calibration.pitchTrimDeg + deltaDeg) * 10) / 10),
    );
    this.applyCalibrationTransform();
    this._saveCalibration(false);
    this._emitStatus();
  }

  flagReferenceSpaceReset() {
    if (this.active && this.calibration.calibrated) {
      this.calibration.needsRecalibration = true;
      this._emitStatus();
    }
  }

  /**
   * Auto-compensate a WebXR system recenter when XRReferenceSpaceEvent.transform
   * provides the exact yaw rotation delta between old and new reference spaces.
   */
  compensateReferenceSpaceReset(deltaYawDeg) {
    if (!Number.isFinite(deltaYawDeg)) {
      this.flagReferenceSpaceReset();
      return false;
    }
    this.calibration.yawOffsetDeg =
      ((((this.calibration.yawOffsetDeg - deltaYawDeg) % 360) + 540) % 360) - 180;
    this.calibration.needsRecalibration = false;
    this.applyCalibrationTransform();
    this._saveCalibration(false);
    this._emitStatus();
    return true;
  }

  setObserverProfile(profile) {
    this.activeProfile = profile;
    if (profile && profile.id) {
      this._loadCalibration(profile.id);
    }
    this._rebuildLandmarkBeacons();
    this._refreshNearestAirport();
    if (this.active) {
      this.connectStream();
    }
  }

  async _refreshNearestAirport() {
    if (!this.activeProfile) return;
    try {
      const r = await fetch(
        `/api/v1/airports/nearby?lat=${this.activeProfile.lat_deg.toFixed(5)}&lon=${this.activeProfile.lon_deg.toFixed(5)}&radius_km=60&mode=major`,
      );
      if (!r.ok) return;
      const j = await r.json();
      const first = (j.airports || [])[0];
      if (first && first.airport) {
        const ap = first.airport;
        this.nearestAirport = {
          code: ap.icao_code || ap.ident,
          name: ap.name,
          lat_deg: ap.latitude_deg,
          lon_deg: ap.longitude_deg,
          elevation_m: ap.elevation_ft != null ? ap.elevation_ft * 0.3048 : 0,
          distance_km: first.distance_km,
        };
        this._rebuildNearestAirportBeacon();
        this._emitStatus();
      }
    } catch {}
  }

  /**
   * Heuristic check: is `ac` likely approaching `this.nearestAirport`?
   * True when within 55 km, below 5000 m (or descending <= -150 fpm), and heading
   * within +-65 degrees of the bearing from aircraft to the airport.
   */
  isApproachingNearestAirport(ac) {
    const ap = this.nearestAirport;
    if (!ap || ac.on_ground) return false;
    const dLat = (ap.lat_deg - ac.measured_lat_deg) * 111.132;
    const dLon = (ap.lon_deg - ac.measured_lon_deg) * 111.32 * Math.cos((ap.lat_deg * Math.PI) / 180);
    const distKm = Math.hypot(dLat, dLon);
    if (distKm > 55 || distKm < 0.8) return false;
    const lowOrDesc =
      (ac.alt_m != null && ac.alt_m < 5000) ||
      (ac.vertical_rate_fpm != null && ac.vertical_rate_fpm <= -150);
    if (!lowOrDesc) return false;
    if (ac.track_deg == null || !Number.isFinite(ac.track_deg)) return true;
    const bearingToAp = ((Math.atan2(dLon, dLat) * 180) / Math.PI + 360) % 360;
    let diff = Math.abs(((ac.track_deg - bearingToAp + 540) % 360) - 180);
    return diff <= 65;
  }

  selectNearestApproaching() {
    let best = null;
    let bestDist = Infinity;
    for (const [icao, entry] of this.aircraftMap.entries()) {
      const ac = entry.data;
      if (!this.isApproachingNearestAirport(ac)) continue;
      const d = ac.slant_range_m || 1e9;
      if (d < bestDist) {
        bestDist = d;
        best = icao;
      }
    }
    if (best) {
      this.selectAircraft(best);
      return best;
    }
    return null;
  }

  _rebuildNearestAirportBeacon() {
    while (this.nearestAirportGroup.children.length > 0) {
      const ch = this.nearestAirportGroup.children.pop();
      if (ch.material?.map) ch.material.map.dispose();
      if (ch.material) ch.material.dispose();
      if (ch.geometry) ch.geometry.dispose();
    }
    if (!this.activeProfile || !this.nearestAirport) return;

    const THREE = this.THREE;
    const ap = this.nearestAirport;
    const obsLat = this.activeProfile.lat_deg;
    const obsLon = this.activeProfile.lon_deg;
    const obsAlt = (this.activeProfile.elevation_m || 0) + (this.activeProfile.height_above_ground_m || 1.7);
    const cosLat = Math.cos((obsLat * Math.PI) / 180);

    const dn = (ap.lat_deg - obsLat) * 111132.0;
    const de = (ap.lon_deg - obsLon) * 111320.0 * cosLat;
    const du = (ap.elevation_m || 0) - obsAlt;
    const [x, y, z] = enuToSkyDome([de, dn, du], SKY_DOME_RADIUS_M - 5);

    const distTxt = formatDistance(ap.distance_km || 0);
    const sp = this._makeTextSprite(`✈ ${ap.code} · ${distTxt}`, '#38bdf8', 30, true);
    const domeScale = SKY_DOME_RADIUS_M / 250.0;
    const h = 12.5 * domeScale;
    const labelY = Math.max(y, 6 * domeScale) + 14 * domeScale;
    sp.position.set(x, labelY, z);
    sp.scale.set(h * (sp.userData.aspect || 2.8), h, 1);
    this.nearestAirportGroup.add(sp);

    const pinGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x, 0, z),
      new THREE.Vector3(x, labelY - 5 * domeScale, z),
    ]);
    const pinMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9 });
    this.nearestAirportGroup.add(new THREE.Line(pinGeo, pinMat));
  }

  _rebuildLandmarkBeacons() {
    while (this.landmarkGroup.children.length > 0) {
      const ch = this.landmarkGroup.children.pop();
      if (ch.material?.map) ch.material.map.dispose();
      if (ch.material) ch.material.dispose();
      if (ch.geometry) ch.geometry.dispose();
    }
    if (!this.activeProfile || !Array.isArray(this.activeProfile.landmarks)) return;

    const THREE = this.THREE;
    const obsLat = this.activeProfile.lat_deg;
    const obsLon = this.activeProfile.lon_deg;
    const obsAlt = (this.activeProfile.elevation_m || 0) + (this.activeProfile.height_above_ground_m || 1.7);
    const cosLat = Math.cos((obsLat * Math.PI) / 180);

    for (const lm of this.activeProfile.landmarks) {
      if (lm.visible === false) continue;
      const dn = (lm.lat_deg - obsLat) * 111132.0;
      const de = (lm.lon_deg - obsLon) * 111320.0 * cosLat;
      const du = (lm.elevation_m || 0) - obsAlt;
      const horizDistM = Math.hypot(de, dn);
      const errDeg = computeLandmarkErrorDeg(horizDistM, 10.0);
      const [x, y, z] = enuToSkyDome([de, dn, du], SKY_DOME_RADIUS_M - 3);

      const errSuffix = errDeg >= 1.0 ? ` (±${errDeg.toFixed(1)}°)` : '';
      const sp = this._makeTextSprite(`▲ ${lm.name}${errSuffix}`, '#fbbf24', 28, true);
      const domeScale = SKY_DOME_RADIUS_M / 250.0;
      const h = 11 * domeScale;
      sp.position.set(x, Math.max(y, 4 * domeScale) + 7 * domeScale, z);
      sp.scale.set(h * (sp.userData.aspect || 2.5), h, 1);
      this.landmarkGroup.add(sp);

      const pinTopY = Math.max(y, 4 * domeScale) + 3 * domeScale;
      const pinGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, 0, z),
        new THREE.Vector3(x, pinTopY, z),
      ]);
      const pinMat = new THREE.LineBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.85 });
      this.landmarkGroup.add(new THREE.Line(pinGeo, pinMat));

      // Show < and > angular parallax error brackets ONLY when error >= 1.0 deg
      if (errDeg >= 1.0) {
        const clampedErrRad = (Math.min(30.0, errDeg) * Math.PI) / 180.0;
        const baseAzRad = Math.atan2(de, dn);
        const rBracket = SKY_DOME_RADIUS_M - 6;
        const bracketY = Math.max(y, 4 * domeScale) + 1.5 * domeScale;

        for (const [sign, glyph] of [
          [-1, '<'],
          [1, '>'],
        ]) {
          const az = baseAzRad + sign * clampedErrRad;
          const bx = Math.sin(az) * rBracket;
          const bz = -Math.cos(az) * rBracket;
          const bSp = this._makeTextSprite(glyph, '#f59e0b', 32, true);
          bSp.position.set(bx, bracketY, bz);
          bSp.scale.set(7.5 * domeScale, 7.5 * domeScale, 1);
          this.landmarkGroup.add(bSp);

          const tickGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(bx, 0, bz),
            new THREE.Vector3(bx, bracketY - 2.0 * domeScale, bz),
          ]);
          const tickMat = new THREE.LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.55 });
          this.landmarkGroup.add(new THREE.Line(tickGeo, tickMat));
        }
      }
    }
  }

  setActive(enabled) {
    this.active = Boolean(enabled);
    this.root.visible = this.active;
    if (this.active) {
      this.applyCalibrationTransform();
      this.connectStream();
    } else {
      this.disconnectStream();
      this.selectedIcao = null;
    }
    this._emitStatus();
  }

  setPassthroughVisuals(enabled, simulated = false) {
    this.passthroughMode = Boolean(enabled);
    this.simulatedPassthrough = Boolean(simulated);
    this.horizonLine.material.opacity = this.passthroughMode ? 0.55 : 0.42;
    this._emitStatus();
  }

  async fetchInitialSnapshot() {
    if (!this.activeProfile) return;
    const obsLat = this.activeProfile.lat_deg;
    const obsLon = this.activeProfile.lon_deg;
    const obsAlt = (this.activeProfile.elevation_m || 0) + (this.activeProfile.height_above_ground_m || 1.7);
    const r = this.prefs.radiusKm || 100;
    try {
      const resp = await fetch(
        `/api/v1/live/snapshot?lat=${obsLat.toFixed(6)}&lon=${obsLon.toFixed(6)}&alt_m=${obsAlt.toFixed(1)}&radius_km=${r}`,
      );
      if (!resp.ok) return;
      const msg = await resp.json();
      this.providerId = msg.provider_id || this.providerId;
      this.lastEventMs = Date.now();
      this._applySnapshot(msg.aircraft || []);
      if (msg.aircraft && msg.aircraft.length > 0 && !this.selectedIcao) {
        this.selectAircraft(msg.aircraft[0].icao_hex);
      }
      this._emitStatus();
    } catch {}
  }

  connectStream() {
    this.disconnectStream();
    if (!this.activeProfile) return;
    const obsLat = this.activeProfile.lat_deg;
    const obsLon = this.activeProfile.lon_deg;
    const obsAlt = (this.activeProfile.elevation_m || 0) + (this.activeProfile.height_above_ground_m || 1.7);
    const r = this.prefs.radiusKm || 100;
    const url = `/api/v1/live/stream?lat=${obsLat.toFixed(6)}&lon=${obsLon.toFixed(6)}&alt_m=${obsAlt.toFixed(1)}&radius_km=${r}`;

    this.sseState = 'connecting';
    this._emitStatus();

    const es = new EventSource(url);
    this.sse = es;

    es.addEventListener('snapshot', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.sseState = 'connected';
        this.providerId = msg.provider_id || this.providerId;
        this.lastEventMs = Date.now();
        this.lastSseLatencyMs = Math.max(0, this.lastEventMs - (msg.server_delivered_ms || this.lastEventMs));
        this._applySnapshot(msg.aircraft || []);
        this._emitStatus();
      } catch (e) {
        console.warn('LiveSky snapshot parse failed:', e);
      }
    });

    es.addEventListener('delta', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.sseState = 'connected';
        this.providerId = msg.provider_id || this.providerId;
        this.lastEventMs = Date.now();
        this.lastSseLatencyMs = Math.max(0, this.lastEventMs - (msg.server_delivered_ms || this.lastEventMs));
        this._applyDelta(msg.updated || [], msg.removed || []);
        this._emitStatus();
      } catch (e) {
        console.warn('LiveSky delta parse failed:', e);
      }
    });

    es.addEventListener('heartbeat', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.providerId = msg.active_provider || this.providerId;
        this.lastEventMs = Date.now();
        this._emitStatus();
      } catch {}
    });

    es.onerror = () => {
      this.sseState = 'reconnecting';
      this._emitStatus();
    };
  }

  disconnectStream() {
    if (this.sse) {
      this.sse.close();
      this.sse = null;
    }
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    this.sseState = 'disconnected';
  }

  _applySnapshot(list) {
    this.aircraftMap.clear();
    for (const ac of list) {
      this.aircraftMap.set(ac.icao_hex, {
        data: ac,
        residualEnu: [0, 0, 0],
        lastTickPerfMs: performance.now(),
        trailEnu: (ac.trail || []).map((pt) => this._trailPtToEnu(pt)).filter(Boolean),
      });
    }
  }

  _applyDelta(updated, removed) {
    const nowUtcMs = Date.now();
    const nowPerf = performance.now();
    for (const icao of removed) {
      this.aircraftMap.delete(icao);
      if (this.selectedIcao === icao) this.selectedIcao = null;
    }
    for (const ac of updated) {
      const prev = this.aircraftMap.get(ac.icao_hex);
      const trailEnu = prev ? prev.trailEnu : [];
      if (ac.measured_enu_m) {
        trailEnu.push(ac.measured_enu_m);
        if (trailEnu.length > 90) trailEnu.shift();
      }
      // Compute residual between previous rendered position and new continuous prediction
      // so exponential decay eliminates any step without halting motion!
      let residualEnu = [0, 0, 0];
      if (prev && prev.lastRenderedEnu) {
        const newPred = extrapolateEnu(ac, nowUtcMs).enu;
        residualEnu = [
          prev.lastRenderedEnu[0] - newPred[0],
          prev.lastRenderedEnu[1] - newPred[1],
          prev.lastRenderedEnu[2] - newPred[2],
        ];
      }
      this.aircraftMap.set(ac.icao_hex, {
        data: ac,
        residualEnu,
        lastTickPerfMs: nowPerf,
        lastRenderedEnu: prev?.lastRenderedEnu || null,
        trailEnu,
      });
    }
  }

  _trailPtToEnu(pt) {
    if (!this.activeProfile) return null;
    const obsLat = this.activeProfile.lat_deg;
    const obsLon = this.activeProfile.lon_deg;
    const obsAlt = (this.activeProfile.elevation_m || 0) + (this.activeProfile.height_above_ground_m || 1.7);
    const cosLat = Math.cos((obsLat * Math.PI) / 180);
    const dn = (pt.lat_deg - obsLat) * 111132.0;
    const de = (pt.lon_deg - obsLon) * 111320.0 * cosLat;
    const du = (pt.alt_m != null ? pt.alt_m : obsAlt) - obsAlt;
    return [de, dn, du];
  }

  /**
   * Frame tick: update bounded kinematic predictions, smooth 0.5 s blending,
   * instanced GPU buffers, trails, and top-N uncluttered callsign callouts.
   */
  tick(cameraWorldPos) {
    if (!this.active) return;

    // Keep the sky dome strictly centered on the observer's real eye/head position
    // (translation ONLY — never rotation!) so walking to the balcony or leaning sideways
    // introduces ZERO translational parallax and the horizon stays at exact eye level.
    if (cameraWorldPos) {
      this.root.position.copy(cameraWorldPos);
    }

    const t0 = performance.now();
    const nowUtcMs = Date.now();
    const nowPerf = t0;
    const markerScale = this.prefs.markerScale || 1.0;
    const domeScale = SKY_DOME_RADIUS_M / 250.0;
    const brightness = (this.prefs.brightness || 1.0) * (this.prefs.nightDim ? 0.45 : 1.0);
    this.horizonLine.material.opacity = this.prefs.nightDim ? 0.2 : this.passthroughMode ? 0.55 : 0.42;
    if (this.nearestAirportGroup) {
      this.nearestAirportGroup.visible = Boolean(this.prefs.showNearestAirport || this.prefs.approachOnly);
    }

    let idx = 0;
    let vecOffset = 0;
    let trailVerts = 0;
    const vecArr = this.extrapLines.geometry.attributes.position.array;
    const trailPosArr = this.trailLines.geometry.attributes.position.array;
    const trailColArr = this.trailLines.geometry.attributes.color.array;

    const labelCandidates = [];
    let selectedCandidate = null;
    this.orderedIcaos.length = 0;
    this.renderedSkyPositions.length = 0;

    for (const [icao, entry] of this.aircraftMap.entries()) {
      if (idx >= MAX_LIVE_INSTANCES) break;
      const ac = entry.data;
      const pred = extrapolateEnu(ac, nowUtcMs);
      if (pred.freshness === 'EXPIRED') continue;

      const isApproaching = this.isApproachingNearestAirport(ac);
      if (this.prefs.approachOnly && !isApproaching && icao !== this.selectedIcao) {
        continue;
      }

      // Exponentially decay residual correction while continuously extrapolating every frame
      const dtSec = Math.min(0.25, Math.max(0.0, (nowPerf - (entry.lastTickPerfMs || nowPerf)) / 1000));
      entry.lastTickPerfMs = nowPerf;
      const decay = Math.exp(-dtSec / 0.45);
      if (entry.residualEnu) {
        entry.residualEnu[0] *= decay;
        entry.residualEnu[1] *= decay;
        entry.residualEnu[2] *= decay;
      }
      const res = entry.residualEnu || [0, 0, 0];
      const smoothEnu = [
        pred.enu[0] + res[0],
        pred.enu[1] + res[1],
        pred.enu[2] + res[2],
      ];
      entry.lastRenderedEnu = smoothEnu;

      const slantM = Math.hypot(smoothEnu[0], smoothEnu[1], smoothEnu[2]);
      const domeR = skyDomeRadiusForRange(slantM);
      const radialScale = domeR / SKY_DOME_RADIUS_M;
      const [px, py, pz] = enuToSkyDome(smoothEnu, domeR);
      const [hx, hy, hz] = enuToSkyDome(smoothEnu, domeR + 1.2);
      const [mx, my, mz] = enuToSkyDome(ac.measured_enu_m || smoothEnu, domeR + 2.4);
      const [ux, uy, uz] = enuToSkyDome(smoothEnu, domeR + 3.6);
      const azEl = enuToAzElRange(smoothEnu);

      // Orient billboards cleanly toward the observer at the sky dome center
      this._tmpPos.set(px, py, pz);
      this._tmpMat.lookAt(this._tmpPos, this._origin, this._tmpUp);
      this._tmpQuat.setFromRotationMatrix(this._tmpMat);

      const isSel = icao === this.selectedIcao;
      const isHov = icao === this.hoveredIcao;
      const baseSz = (isSel ? 5.8 : isHov ? 4.8 : 3.6) * markerScale * domeScale * radialScale;

      // Color by freshness, approach highlight & altitude state (daylight-legible)
      if (isSel) {
        this._tmpColor.setHex(0xfef08a);
      } else if (isApproaching) {
        this._tmpColor.setHex(0xfbbf24);
      } else if (pred.freshness === 'LIVE') {
        this._tmpColor.setHex(ac.alt_source === 'unknown' ? 0xe879f9 : 0x22d3ee);
      } else if (pred.freshness === 'PREDICTED') {
        this._tmpColor.setHex(0x38bdf8);
      } else {
        this._tmpColor.setHex(0x94a3b8);
      }
      this._tmpColor.multiplyScalar(brightness);

      // Predicted reticle (frontmost for this aircraft)
      this._tmpScale.set(baseSz, baseSz, 1);
      this._tmpMat.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
      this.reticleMesh.setMatrixAt(idx, this._tmpMat);
      this.reticleMesh.setColorAt(idx, this._tmpColor);

      // Backing halo (+0.14 m behind reticle so it never z-fights with its own reticle)
      this._tmpPos.set(hx, hy, hz);
      this._tmpMat.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
      this.haloMesh.setMatrixAt(idx, this._tmpMat);

      // Uncertainty ring (+0.42 m behind reticle)
      const angUncRad = ((ac.estimated_ang_uncertainty_deg || 0.5) * Math.PI) / 180;
      const uncRadius = Math.max(baseSz * 1.15, Math.min(28 * radialScale, domeR * Math.tan(angUncRad)));
      this._tmpPos.set(ux, uy, uz);
      this._tmpScale.set(uncRadius, uncRadius, 1);
      this._tmpMat.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
      this.uncertaintyMesh.setMatrixAt(idx, this._tmpMat);
      this.uncertaintyMesh.setColorAt(idx, this._tmpColor);

      // Measured anchor dot (+0.28 m behind reticle)
      this._tmpPos.set(mx, my, mz);
      this._tmpMat.lookAt(this._tmpPos, this._origin, this._tmpUp);
      this._tmpQuat.setFromRotationMatrix(this._tmpMat);
      this._tmpScale.set(baseSz * 0.85, baseSz * 0.85, 1);
      this._tmpMat.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
      this.measuredDotMesh.setMatrixAt(idx, this._tmpMat);
      this.measuredDotMesh.setColorAt(idx, this._tmpColor);

      // Extrapolation leader line
      vecArr[vecOffset++] = mx;
      vecArr[vecOffset++] = my;
      vecArr[vecOffset++] = mz;
      vecArr[vecOffset++] = px;
      vecArr[vecOffset++] = py;
      vecArr[vecOffset++] = pz;

      // Recent bounded live trail
      if (this.prefs.showTrails && entry.trailEnu.length >= 2) {
        const nPts = entry.trailEnu.length;
        for (let t = 0; t < nPts - 1 && trailVerts + 2 <= MAX_TRAIL_VERTICES; t++) {
          const a = enuToSkyDome(entry.trailEnu[t], SKY_DOME_RADIUS_M + 1.5);
          const b = enuToSkyDome(entry.trailEnu[t + 1], SKY_DOME_RADIUS_M + 1.5);
          const fade = (t + 1) / nPts;
          const baseV = trailVerts * 3;
          trailPosArr[baseV] = a[0];
          trailPosArr[baseV + 1] = a[1];
          trailPosArr[baseV + 2] = a[2];
          trailPosArr[baseV + 3] = b[0];
          trailPosArr[baseV + 4] = b[1];
          trailPosArr[baseV + 5] = b[2];

          const cr = this._tmpColor.r * fade;
          const cg = this._tmpColor.g * fade;
          const cb = this._tmpColor.b * fade;
          trailColArr[baseV] = cr;
          trailColArr[baseV + 1] = cg;
          trailColArr[baseV + 2] = cb;
          trailColArr[baseV + 3] = cr;
          trailColArr[baseV + 4] = cg;
          trailColArr[baseV + 5] = cb;
          trailVerts += 2;
        }
      }

      this.orderedIcaos.push(icao);
      this.renderedSkyPositions.push({ icao, localPos: [px, py, pz] });
      if (isSel) {
        selectedCandidate = {
          icao,
          ac: { ...ac, ageS: pred.ageS, predAgeS: pred.predAgeS },
          freshness: pred.freshness,
          pos: [px, py, pz],
          radialScale,
          azDeg: azEl.azimuthDeg,
          elDeg: azEl.elevationDeg,
          isApproaching,
        };
      } else if (this.prefs.showLabels || isHov) {
        labelCandidates.push({
          icao,
          ac: { ...ac, ageS: pred.ageS, predAgeS: pred.predAgeS },
          freshness: pred.freshness,
          pos: [px, py, pz],
          radialScale,
          azDeg: azEl.azimuthDeg,
          elDeg: azEl.elevationDeg,
          // Hovered first, then strictly closest aircraft so overlapping directions show the nearest flight
          priority: (isHov ? -1e9 : 0) + (slantM || 1e7),
          isSel: false,
          isHov,
        });
      }
      idx++;
    }

    this.lastPredMs = performance.now() - t0;

    // Commit GPU buffers
    const tGeom = performance.now();
    this.haloMesh.count = idx;
    this.reticleMesh.count = idx;
    this.measuredDotMesh.count = idx;
    this.uncertaintyMesh.count = idx;
    this.haloMesh.instanceMatrix.needsUpdate = true;
    this.reticleMesh.instanceMatrix.needsUpdate = true;
    if (this.reticleMesh.instanceColor) this.reticleMesh.instanceColor.needsUpdate = true;
    this.measuredDotMesh.instanceMatrix.needsUpdate = true;
    if (this.measuredDotMesh.instanceColor) this.measuredDotMesh.instanceColor.needsUpdate = true;
    this.uncertaintyMesh.instanceMatrix.needsUpdate = true;
    if (this.uncertaintyMesh.instanceColor) this.uncertaintyMesh.instanceColor.needsUpdate = true;

    this.extrapLines.geometry.setDrawRange(0, idx * 2);
    this.extrapLines.geometry.attributes.position.needsUpdate = true;

    this.trailLines.visible = this.prefs.showTrails;
    this.trailLines.geometry.setDrawRange(0, trailVerts);
    this.trailLines.geometry.attributes.position.needsUpdate = true;
    this.trailLines.geometry.attributes.color.needsUpdate = true;

    // Dedicated rich callout card for selected aircraft (visible even when Labels are OFF)
    const reservedBoxes = [];
    if (selectedCandidate) {
      this._updateSelectedCalloutSprite(
        this.selectedCalloutSprite,
        selectedCandidate.ac,
        selectedCandidate.freshness,
        selectedCandidate.isApproaching,
      );
      const rs = (selectedCandidate.radialScale || 1.0) * domeScale;
      this.selectedCalloutSprite.userData.icao = selectedCandidate.icao;
      this.selectedCalloutSprite.position.set(
        selectedCandidate.pos[0],
        selectedCandidate.pos[1] + 13.5 * markerScale * rs,
        selectedCandidate.pos[2],
      );
      this.selectedCalloutSprite.scale.set(44 * markerScale * rs, 14.5 * markerScale * rs, 1);
      this.selectedCalloutSprite.visible = true;
      reservedBoxes.push({
        azDeg: selectedCandidate.azDeg,
        elDeg: selectedCandidate.elDeg,
        halfW: 11.0 * Math.max(0.7, markerScale),
        halfH: 4.5 * Math.max(0.7, markerScale),
      });
    } else {
      this.selectedCalloutSprite.userData.icao = null;
      this.selectedCalloutSprite.visible = false;
    }

    // Angularly decluttered callout sprites: when multiple aircraft share the same sky direction,
    // show ONLY the closest aircraft's label (position markers stay visible & depth-occluded).
    labelCandidates.sort((a, b) => a.priority - b.priority);
    const maxLabels = Math.min(this.labelPool.length, 18);
    const visibleCandidates = declutterAngularLabels(labelCandidates, reservedBoxes, markerScale, maxLabels);
    for (let i = 0; i < this.labelPool.length; i++) {
      const sp = this.labelPool[i];
      if (i < visibleCandidates.length) {
        const c = visibleCandidates[i];
        const rs = (c.radialScale || 1.0) * domeScale;
        this._updateCalloutSprite(sp, c.ac, c.freshness, c.isSel || c.isHov);
        sp.userData.icao = c.icao;
        const hovBoost = c.isHov ? 1.38 : 1.0;
        sp.position.set(c.pos[0], c.pos[1] + (c.isHov ? 11.5 : 9.5) * markerScale * rs, c.pos[2]);
        sp.scale.set(28 * markerScale * rs * hovBoost, 8.4 * markerScale * rs * hovBoost, 1);
        sp.visible = true;
      } else {
        sp.userData.icao = null;
        sp.visible = false;
      }
    }

    this.lastGeomUpdateMs = performance.now() - tGeom;
    this.drawCalls = 7 + visibleCandidates.length;
  }

  setHoveredAircraft(icao) {
    this.hoveredIcao = icao || null;
  }

  /**
   * Raycast a world-space ray against:
   *  1) Visible aircraft callout label sprites (`labelPool` + `selectedCalloutSprite`),
   *  2) Batched live aircraft reticles (`reticleMesh`),
   *  3) Angular cone snap (<= 5.0 degrees) so pointing at distant aircraft in VR/AR is effortless!
   */
  pickWithRay(raycaster) {
    if (!this.active) return null;
    this.root.updateMatrixWorld(true);

    // 1. Direct hit on any visible callout label sprite (requires raycaster.camera in Three.js)
    if (raycaster.camera) {
      const visLabels = this._pickVisLabels;
      visLabels.length = 0;
      for (let i = 0; i < this.labelPool.length; i++) {
        const sp = this.labelPool[i];
        if (sp.visible && sp.userData.icao) visLabels.push(sp);
      }
      if (this.selectedCalloutSprite && this.selectedCalloutSprite.visible && this.selectedCalloutSprite.userData.icao) {
        visLabels.push(this.selectedCalloutSprite);
      }
      if (visLabels.length > 0) {
        const lHits = raycaster.intersectObjects(visLabels, false);
        if (lHits.length > 0) {
          const icao = lHits[0].object.userData.icao;
          const entry = this.aircraftMap.get(icao);
          if (entry) {
            return { icao, data: entry.data, point: lHits[0].point, distance: lHits[0].distance };
          }
        }
      }
    }

    // 2. Direct hit on instanced aircraft reticle
    if (this.reticleMesh.count > 0) {
      const hits = raycaster.intersectObject(this.reticleMesh, false);
      if (hits.length && hits[0].instanceId != null) {
        const icao = this.orderedIcaos[hits[0].instanceId];
        const entry = icao ? this.aircraftMap.get(icao) : null;
        if (entry) {
          return { icao, data: entry.data, point: hits[0].point, distance: hits[0].distance };
        }
      }
    }

    // 3. Forgiving angular snap (<= 5.0 deg) for comfortable VR/AR controller pointing
    const rayOrigin = raycaster.ray.origin;
    const rayDir = raycaster.ray.direction;
    const cosThresh = Math.cos((5.0 * Math.PI) / 180);
    let bestIcao = null;
    let bestCos = cosThresh;
    let bestPt = null;
    const wp = this._pickWp;
    const toTarget = this._pickToTarget;
    for (const item of this.renderedSkyPositions) {
      wp.set(item.localPos[0], item.localPos[1], item.localPos[2]).applyMatrix4(this.root.matrixWorld);
      toTarget.copy(wp).sub(rayOrigin);
      const dist = toTarget.length();
      if (dist < 1) continue;
      toTarget.divideScalar(dist);
      const c = toTarget.dot(rayDir);
      if (c > bestCos) {
        bestCos = c;
        bestIcao = item.icao;
        bestPt = wp.clone();
      }
    }
    if (bestIcao) {
      const entry = this.aircraftMap.get(bestIcao);
      if (entry) {
        return { icao: bestIcao, data: entry.data, point: bestPt, distance: bestPt.distanceTo(rayOrigin) };
      }
    }
    return null;
  }

  selectAircraft(icao) {
    this.selectedIcao = icao || null;
    const entry = icao ? this.aircraftMap.get(icao) : null;
    if (entry && entry.data.callsign) {
      const cs = entry.data.callsign;
      if (!this.routeCache.has(cs) && !this.routeInFlight.has(cs)) {
        this.routeInFlight.add(cs);
        const ac = entry.data;
        const qs = new URLSearchParams({
          callsign: cs,
          aircraft_type: ac.aircraft_type || '',
          lat: String(ac.measured_lat_deg || 0),
          lon: String(ac.measured_lon_deg || 0),
        });
        fetch(`/api/v1/live/route?${qs.toString()}`)
          .then((r) => (r.ok ? r.json() : { callsign: cs, route_codes: null, source: 'error' }))
          .catch(() => ({ callsign: cs, route_codes: null, source: 'error' }))
          .then((routeInfo) => {
            this.routeInFlight.delete(cs);
            this.routeCache.set(cs, routeInfo || { callsign: cs, route_codes: null, source: 'not_found' });
            if (this.selectedIcao === icao && this.callbacks.onSelectAircraft) {
              this.callbacks.onSelectAircraft(this.getSelectedAircraft());
            }
          });
      }
    }
    if (this.callbacks.onSelectAircraft) {
      this.callbacks.onSelectAircraft(this.getSelectedAircraft());
    }
  }

  getSelectedAircraft() {
    if (!this.selectedIcao) return null;
    const entry = this.aircraftMap.get(this.selectedIcao);
    if (!entry) return null;
    const pred = extrapolateEnu(entry.data, Date.now());
    const route = entry.data.callsign ? this.routeCache.get(entry.data.callsign) || null : null;
    return {
      ...entry.data,
      freshness: pred.freshness,
      observation_age_s: pred.ageS,
      prediction_age_s: pred.predAgeS,
      route,
      is_approaching: this.isApproachingNearestAirport(entry.data),
    };
  }

  _emitStatus() {
    if (!this.callbacks.onStatusChange) return;
    this.callbacks.onStatusChange({
      active: this.active,
      passthroughMode: this.passthroughMode,
      simulatedPassthrough: this.simulatedPassthrough,
      sseState: this.sseState,
      providerId: this.providerId,
      aircraftCount: this.aircraftMap.size,
      lastSseLatencyMs: this.lastSseLatencyMs,
      lastPredMs: this.lastPredMs,
      lastGeomUpdateMs: this.lastGeomUpdateMs,
      drawCalls: this.drawCalls,
      calibration: { ...this.calibration },
      profile: this.activeProfile,
    });
  }

  dispose() {
    this.disconnectStream();
    this.scene.remove(this.root);
    this.root.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (obj.material.map) obj.material.map.dispose();
        obj.material.dispose();
      }
    });
  }
}
