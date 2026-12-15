// FlightShadow desktop & WebXR visualization application controller.

import {
  createInvestigation,
  fetchAirportDetail,
  fetchAvailability,
  fetchNearbyAirports,
  fetchRegionalTracksBin,
  fetchRegionalTracksRaw,
  fetchSegmentDetail,
  listInvestigations,
  searchAirports,
} from './api.js';
import { FEET_TO_METERS, haversineKm } from './geo.js';
import { LiveSkyLayer, computeLandmarkErrorDeg, detectWebXrCapabilities } from './live-sky.js?v=5.21';
import { FlightShadowScene } from './scene.js?v=5.21';
import {
  UNIT_PROFILES,
  altFromCanonicalFt,
  altToCanonicalFt,
  formatAltitude,
  formatDistance,
  formatElevation,
  formatRadius,
  formatRunwayLength,
  formatSpeed,
  formatTrailWidth,
  formatVerticalRate,
  getProfileMeta,
  loadUnitProfile,
  normalizeUnitProfile,
  saveUnitProfile,
} from './units.js';
import { VrControllerManager } from './vr-controls.js?v=5.21';
import { VrPanelRig } from './vr-panels.js?v=5.21';

const WINDOW_PRESETS_SEC = [900, 3600, 10800, 21600, 43200, 86400, 259200, 604800];
const FLOW_MODES = ['individual', 'streams', 'corridors', 'flow_field', 'auto'];

const state = {
  availability: [],
  airport: null,
  runways: [],
  dayUtc: '2026-12-12',
  radiusKm: 50,
  windowStartHour: 12,
  windowWidthSec: 3600,
  minAltFt: null,
  maxAltFt: null,
  playheadSec: 3600,
  exposureSec: 3600, // Default 60 minutes per docs/vision.md
  gamma: 1.6,
  playbackSpeed: 60,
  playing: true,
  staticMode: false,
  colorMode: 0,
  trailStyle: 'ribbons',
  trailWidthKm: 0.34,
  flowMode: 'individual',
  flowMeta: null,
  unitProfile: loadUnitProfile(),
  contextVisible: true,
  nearbyMode: 'major',
  nearbyAirports: [],
  selectedNearbyAirport: null,
  intensity: 1.15,
  dataset: null,
  lastApiStats: null,
  lastGpuStats: null,
  selectedSegment: null,
  selectedSegmentContext: null,
  selectedInspectorText: '',
  investigationStatus: { state: 'idle', id: null, error: null },
  vrPreview: false,
  latestLoadId: 0,
  abortTracks: null,
  abortNearby: null,
  abortSearch: null,
  abortSegment: null,
};

let scene = null;
let vrPanels = null;
let vrControls = null;
let liveSky = null;
let observerProfiles = [];
let xrCapabilities = { webxr: false, immersiveVr: false, immersiveAr: false };
let activeArSession = null;
let trackWorker = null;
const workerPending = new Map();

function getTrackWorker() {
  if (trackWorker || typeof Worker === 'undefined') return trackWorker;
  try {
    trackWorker = new Worker('/static/track-worker.js?v=3.4', { type: 'module' });
    trackWorker.onmessage = (ev) => {
      const msg = ev.data;
      const entry = workerPending.get(msg.reqId);
      if (!entry) return;
      workerPending.delete(msg.reqId);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error || 'Worker decode failed'));
    };
    trackWorker.onerror = (err) => {
      for (const [, entry] of workerPending) {
        entry.reject(new Error(err.message || 'Track worker error'));
      }
      workerPending.clear();
      trackWorker = null;
    };
  } catch (_) {
    trackWorker = null;
  }
  return trackWorker;
}

function runTrackWorker(payload, transferables) {
  const w = getTrackWorker();
  if (!w) return Promise.reject(new Error('Web Worker unavailable'));
  return new Promise((resolve, reject) => {
    workerPending.set(payload.reqId, { resolve, reject });
    w.postMessage(payload, transferables);
  });
}

const $ = (id) => document.getElementById(id);

function formatUtcTimestamp(ms) {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} UTC`;
}

function formatHm(ms) {
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function formatDurationShort(sec) {
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const h = min / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1)}h`;
}

function formatExposure(sec) {
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const h = (min / 60).toFixed(min % 60 === 0 ? 0 : 1);
  return `${h} h`;
}

function getWindowBoundsMs() {
  const dayStartMs = Date.parse(`${state.dayUtc}T00:00:00Z`);
  if (state.windowWidthSec > 86400) {
    // Multi-day flow window ending at the end of the selected UTC day.
    const endMs = dayStartMs + 86400 * 1000;
    const startMs = endMs - state.windowWidthSec * 1000;
    return { startMs, endMs };
  }
  let startHour = state.windowStartHour;
  if (state.windowWidthSec >= 86400) {
    startHour = 0;
  } else {
    const maxStartHour = Math.max(0, 24 - Math.ceil(state.windowWidthSec / 3600));
    startHour = Math.min(startHour, maxStartHour);
  }
  const startMs = dayStartMs + startHour * 3600 * 1000;
  const endMs = Math.min(dayStartMs + 86400 * 1000, startMs + state.windowWidthSec * 1000);
  return { startMs, endMs };
}

function resolveEffectiveFlowMode() {
  if (state.flowMode !== 'auto') return state.flowMode;
  if (state.windowWidthSec > 86400 || state.radiusKm > 250) return 'corridors';
  if (state.radiusKm > 100) return 'streams';
  return 'individual';
}

function updateFlowBanner() {
  const el = $('flow-banner');
  if (!el) return;
  const eff = resolveEffectiveFlowMode();
  if (eff === 'individual') {
    el.hidden = true;
    return;
  }
  const m = state.flowMeta;
  const modeLabel =
    eff === 'streams' ? 'Aggregated Streams'
    : eff === 'corridors' ? 'Traffic Corridors'
    : '3D Vector Flow Field';
  const autoTag = state.flowMode === 'auto' ? ' [Auto]' : '';
  if (!m) {
    el.textContent = `${modeLabel}${autoTag} — loading H3 flow…`;
    el.hidden = false;
    return;
  }
  const parts = [
    `${modeLabel}${autoTag}`,
    `H3 r${m.h3Res} (${m.cellAreaKm2.toFixed(1)} km²)`,
    `${m.totalCrossings.toLocaleString()} crossings (${m.totalObservations.toLocaleString()} obs)`,
    `${m.cellCount} cells · ${m.streamCount} streams · ${m.corridorCount} corridors`,
    `src: ${m.sourceTable}`,
  ];
  if (m.limitHit) parts.push('⚠ cell cap reached');
  el.textContent = parts.join(' · ');
  el.hidden = false;
}

async function syncFlowModeAndLoad(forceReloadFlow = false) {
  if (!scene || !state.airport) return;
  const eff = resolveEffectiveFlowMode();
  scene.setFlowMode(eff);
  updateFlowBanner();
  if (eff === 'individual') {
    return;
  }
  const { startMs, endMs } = getWindowBoundsMs();
  const apCode = state.airport.icao_code || state.airport.ident;
  setLoading(true, `Aggregating ${apCode} flow (${formatRadius(state.radiusKm, state.unitProfile)})…`);
  try {
    const meta = await scene.flowLayer.loadFlow({
      lat: state.airport.latitude_deg,
      lon: state.airport.longitude_deg,
      altM: (state.airport.elevation_ft ?? 0) * FEET_TO_METERS,
      radiusKm: state.radiusKm,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      minAltFt: state.minAltFt,
      maxAltFt: state.maxAltFt,
      force: forceReloadFlow,
    });
    if (meta) {
      state.flowMeta = meta;
      updateFlowBanner();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error('Flow load error:', err);
    }
  } finally {
    setLoading(false);
    if (vrPanels) vrPanels.markDirty();
  }
}

function getCoverageStatus() {
  const { startMs, endMs } = getWindowBoundsMs();
  const loadedSpanSec = Math.max(1, (endMs - startMs) / 1000);
  const exceedsLoaded = !state.staticMode && state.exposureSec > loadedSpanSec + 60;
  let suggestedSec = 86400;
  for (const p of WINDOW_PRESETS_SEC) {
    if (p >= state.exposureSec) {
      suggestedSec = p;
      break;
    }
  }
  return {
    loadedSpanSec,
    loadedWidthLabel: formatDurationShort(loadedSpanSec),
    loadedLabel: `${formatHm(startMs)}–${formatHm(endMs)} (${formatDurationShort(loadedSpanSec)})`,
    exceedsLoaded,
    suggestedSec,
    suggestedLabel: formatDurationShort(suggestedSec),
  };
}

function updateCoverageIndicator() {
  const cov = getCoverageStatus();
  const pill = $('coverage-pill');
  const btn = $('btn-expand-window');
  if (pill) {
    pill.textContent = cov.exceedsLoaded
      ? `⚠ Loaded: ${cov.loadedWidthLabel} < Exp`
      : `Loaded: ${cov.loadedWidthLabel}`;
    pill.classList.toggle('fs-coverage--warn', cov.exceedsLoaded);
  }
  if (btn) {
    btn.hidden = !cov.exceedsLoaded;
    btn.textContent = `Expand to ${cov.suggestedLabel}`;
  }
}

function setLoading(visible, text = 'Loading trajectories…') {
  const pill = $('loading-pill');
  pill.textContent = text;
  pill.hidden = !visible;
}

function updateClockAndScrubber() {
  const { startMs, endMs } = getWindowBoundsMs();
  const spanSec = Math.max(1, (endMs - startMs) / 1000);
  const slider = $('playhead-slider');
  slider.max = String(Math.floor(spanSec));
  slider.value = String(Math.floor(Math.max(0, Math.min(spanSec, state.playheadSec))));
  $('bound-start').textContent = formatHm(startMs);
  $('bound-end').textContent = formatHm(endMs);
  $('clock-utc').textContent = state.staticMode
    ? `${formatHm(startMs)}–${formatHm(endMs)} UTC`
    : formatUtcTimestamp(startMs + state.playheadSec * 1000);
  updateCoverageIndicator();
}

function updateStatsPanel() {
  if (!scene) return;
  const m = scene.getRenderMetrics();
  $('stat-points').textContent = state.dataset ? state.dataset.pointCount.toLocaleString() : '0';
  $('stat-segments').textContent = state.dataset ? state.dataset.segmentCount.toLocaleString() : '0';
  $('stat-heads').textContent = String(m.activeHeads);
  $('stat-fps').textContent = m.avgFrameMs > 0 ? `${m.fps.toFixed(0)} / ${m.avgFrameMs.toFixed(1)}ms` : '—';

  if (state.lastApiStats) {
    const kb = (state.lastApiStats.payloadBytes / 1024).toFixed(1);
    const gpuMb = state.lastGpuStats ? (state.lastGpuStats.gpuBytes / (1024 * 1024)).toFixed(1) : '0.0';
    const styleNote = m.adaptiveReduced
      ? `${m.trailStyle}→${m.effectiveTrailStyle} (Auto)`
      : m.effectiveTrailStyle;
    $('stat-net').textContent = `API ${state.lastApiStats.fetchMs.toFixed(0)}ms · ${kb} KB · GPU ${gpuMb} MB · ${styleNote} · ${m.drawCalls} calls`;
  }
}

function renderAirportSubtitleAndCoords() {
  if (!state.airport) return;
  const icao = state.airport.icao_code || state.airport.ident;
  const iata = state.airport.iata_code ? ` / ${state.airport.iata_code}` : '';
  $('airport-subtitle').textContent = `${icao}${iata}`;
  const maxRwFt = (state.runways || []).reduce((acc, rw) => Math.max(acc, rw.length_ft || 0), 0);
  const rwText = state.runways.length > 0
    ? `${state.runways.length} rwy${maxRwFt > 0 ? ' (max ' + formatRunwayLength(maxRwFt, state.unitProfile) + ')' : ''}`
    : '0 rwy';
  $('airport-coords').textContent = `${state.airport.name} · ${state.airport.latitude_deg.toFixed(4)}°, ${state.airport.longitude_deg.toFixed(4)}° · ${formatElevation(state.airport.elevation_ft, state.unitProfile)} · ${rwText}`;
}

function renderSelectedTrajectoryInspector() {
  const ctx = state.selectedSegmentContext;
  if (!ctx) return;
  const { data, segMeta, maxDistKm, maxAltFt, latestGsKt, latestVrateFpm, latencyMs } = ctx;
  const p = state.unitProfile;
  const ac = data.aircraft || {};
  const cs = (data.segment.callsigns && data.segment.callsigns.length > 0)
    ? data.segment.callsigns.join(', ')
    : '—';
  const partial = [];
  if (data.coverage_disclosure?.touches_dataset_start) partial.push('start boundary');
  if (data.coverage_disclosure?.touches_dataset_end) partial.push('end boundary');
  const coverageNote = partial.length > 0 ? `Partial (touches ${partial.join(' & ')})` : 'Complete within imported day';

  const calloutTitle = cs !== '—' ? cs : data.segment.aircraft_id.toUpperCase();
  const calloutSub = `${ac.aircraft_type || data.segment.aircraft_id.toUpperCase()} · ${maxAltFt != null ? formatAltitude(maxAltFt, p) : 'GND'} · ${formatDistance(maxDistKm, p, 0)}`;
  if (scene) scene.setSelectedCallout(calloutTitle, calloutSub);

  const inspectorText = [
    `Callsign: ${cs}`,
    `ICAO:     ${data.segment.aircraft_id.toUpperCase()}  Type: ${ac.aircraft_type || '—'}`,
    `Reg:      ${ac.registration || '—'}`,
    `Max Alt:  ${maxAltFt != null ? formatAltitude(maxAltFt, p) : '—'}  GS: ${formatSpeed(latestGsKt, p)}`,
    `V/Rate:   ${formatVerticalRate(latestVrateFpm, p)}`,
    `Points:   ${segMeta.count} regional → ${data.segment.point_count} full`,
    `Extent:   ${formatDistance(maxDistKm, p)} from anchor`,
    `Start:    ${formatUtcTimestamp(data.segment.start_ms)}`,
    `End:      ${formatUtcTimestamp(data.segment.end_ms)}`,
    `Coverage: ${coverageNote}`,
    `Query:    ${latencyMs.toFixed(0)} ms`,
  ].join('\n');
  state.selectedInspectorText = inspectorText;
  const body = $('inspector-body');
  if (body) body.textContent = inspectorText;
}

function applyUnitProfileToUi(prevProfile = null) {
  const p = state.unitProfile;
  const meta = getProfileMeta(p);

  const sel = $('units-select');
  if (sel) sel.value = p;

  // Update radius dropdown labels while keeping canonical km option values
  const radSel = $('radius-select');
  if (radSel) {
    for (const opt of radSel.options) {
      const km = Number(opt.value);
      if (Number.isFinite(km)) opt.textContent = formatRadius(km, p);
    }
  }

  // Update altitude filter labels/placeholders and preserve physical values when switching profiles
  const altLabel = $('alt-filter-label');
  if (altLabel) altLabel.textContent = `Altitude Filter (${meta.altUnit})`;
  const minIn = $('min-alt-input');
  const maxIn = $('max-alt-input');
  if (minIn && maxIn) {
    if (prevProfile && prevProfile !== p) {
      if (minIn.value.trim() !== '') {
        const ft = altToCanonicalFt(Number(minIn.value), prevProfile);
        if (ft != null) minIn.value = String(Math.round(altFromCanonicalFt(ft, p)));
      }
      if (maxIn.value.trim() !== '') {
        const ft = altToCanonicalFt(Number(maxIn.value), prevProfile);
        if (ft != null) maxIn.value = String(Math.round(altFromCanonicalFt(ft, p)));
      }
    }
    minIn.placeholder = `Min ${meta.altUnit}`;
    maxIn.placeholder = `Max ${meta.altUnit}`;
    minIn.step = String(meta.altStep);
    maxIn.step = String(meta.altStep);
  }

  // Update trail width readout
  const wVal = $('width-val');
  if (wVal) wVal.textContent = formatTrailWidth(state.trailWidthKm, p);

  // Refresh anchor airport, selected trajectory, selected nearby airport, 3D range badge, and VR panels
  renderAirportSubtitleAndCoords();
  if (state.selectedSegmentContext) renderSelectedTrajectoryInspector();
  if (state.selectedNearbyAirport) handleSelectNearbyAirport(state.selectedNearbyAirport);
  if (scene) scene.setUnitProfile(p);
  if (vrPanels) vrPanels.markDirty();
}

function setUnitProfile(profile) {
  const prev = state.unitProfile;
  const next = saveUnitProfile(normalizeUnitProfile(profile));
  state.unitProfile = next;
  applyUnitProfileToUi(prev);
}

async function selectAirport(code, autoLoad = true) {
  setLoading(true, `Teleporting to ${code}…`);
  try {
    const detail = await fetchAirportDetail(code);
    state.airport = detail.airport;
    state.runways = detail.runways || [];
    renderAirportSubtitleAndCoords();

    scene.setAirportReference(state.airport, state.runways, state.radiusKm);
    if (vrControls && vrControls.inVr) {
      vrControls.resetFramingForAirport(state.radiusKm);
    } else {
      scene.setCameraPreset('fountain', state.radiusKm);
    }
    clearSelection();
    clearSelectedNearbyAirport();

    if (autoLoad) {
      await Promise.all([loadRegionalTracks(), loadNearbyAirports()]);
    }
  } catch (err) {
    console.error(err);
    $('airport-coords').textContent = `Error: ${err.message}`;
  } finally {
    setLoading(false);
  }
}

async function loadNearbyAirports() {
  if (!state.airport || !scene) return;
  if (state.abortNearby) state.abortNearby.abort();
  if (state.nearbyMode === 'off') {
    state.nearbyAirports = [];
    scene.setNearbyAirports([], state.airport.icao_code || state.airport.ident, state.radiusKm);
    return;
  }
  state.abortNearby = new AbortController();
  try {
    const res = await fetchNearbyAirports(
      {
        lat: state.airport.latitude_deg,
        lon: state.airport.longitude_deg,
        radiusKm: state.radiusKm,
        mode: state.nearbyMode,
        limit: state.nearbyMode === 'all' ? 200 : 120,
      },
      state.abortNearby.signal
    );
    state.nearbyAirports = res.airports || [];
    scene.setNearbyAirports(
      state.nearbyAirports,
      state.airport.icao_code || state.airport.ident,
      state.radiusKm
    );
  } catch (err) {
    if (err.name !== 'AbortError') console.error('Nearby airports error:', err);
  }
}

function handleSelectNearbyAirport(item) {
  if (!item || !item.airport) return;
  state.selectedNearbyAirport = item;
  const ap = item.airport;
  const p = state.unitProfile;
  const code = ap.icao_code || ap.ident;
  if (scene) scene.setSelectedAirportCode(code);
  const iata = ap.iata_code ? ` / ${ap.iata_code}` : '';
  const maxRwFt = (item.runways || []).reduce((acc, rw) => Math.max(acc, rw.length_ft || 0), 0);
  const rwText = (item.runways || []).length > 0
    ? `${item.runways.length} active${maxRwFt > 0 ? ' (max ' + formatRunwayLength(maxRwFt, p) + ')' : ''}`
    : '0 active';
  const body = $('airport-inspector-body');
  if (body) {
    body.textContent = [
      `Code:      ${code}${iata}`,
      `Name:      ${ap.name}`,
      `Type:      ${(ap.airport_type || '').replace('_', ' ')}`,
      `Distance:  ${formatDistance(item.distance_km, p)} from anchor`,
      `Elevation: ${formatElevation(ap.elevation_ft, p)}`,
      `Runways:   ${rwText}`,
      `Location:  ${ap.municipality || '—'} (${ap.iso_country || '—'})`,
    ].join('\n');
  }
  const panel = $('airport-inspector');
  if (panel) panel.hidden = false;
  if (vrPanels) vrPanels.markDirty();
}

function clearSelectedNearbyAirport() {
  state.selectedNearbyAirport = null;
  if (scene) scene.setSelectedAirportCode(null);
  const panel = $('airport-inspector');
  if (panel) panel.hidden = true;
  if (vrPanels) vrPanels.markDirty();
}

async function loadRegionalTracks() {
  if (!state.airport) return;
  const effFlow = resolveEffectiveFlowMode();
  if (effFlow !== 'individual') {
    await syncFlowModeAndLoad(true);
    return;
  }
  // Multi-day windows (>24h) automatically use Aggregated Streams
  if (state.windowWidthSec > 86400) {
    state.flowMode = 'streams';
    if ($('flow-mode-select')) $('flow-mode-select').value = 'streams';
    await syncFlowModeAndLoad(true);
    return;
  }
  if (state.abortTracks) state.abortTracks.abort();
  state.abortTracks = new AbortController();
  const loadId = ++state.latestLoadId;
  const targetAirport = state.airport;

  const { startMs, endMs } = getWindowBoundsMs();
  const maxPoints = state.windowWidthSec >= 43200 ? 1000000 : 500000;
  const apCode = targetAirport.icao_code || targetAirport.ident;
  setLoading(true, `Fetching ${apCode} (${formatRadius(state.radiusKm, state.unitProfile)})…`);

  try {
    const raw = await fetchRegionalTracksRaw(
      {
        lat: targetAirport.latitude_deg,
        lon: targetAirport.longitude_deg,
        radiusKm: state.radiusKm,
        startMs,
        endMs,
        minAltFt: state.minAltFt,
        maxAltFt: state.maxAltFt,
        maxPoints,
      },
      state.abortTracks.signal
    );

    // Discard stale responses if a newer airport/window request superseded this one
    if (loadId !== state.latestLoadId) return;

    setLoading(true, `Preparing ${apCode} geometry…`);
    const effectiveStyle = scene._resolveEffectiveTrailStyle();
    let prepared = null;
    try {
      prepared = await runTrackWorker(
        {
          reqId: loadId,
          arrayBuf: raw.arrayBuf,
          originLat: targetAirport.latitude_deg,
          originLon: targetAirport.longitude_deg,
          originAltM: (targetAirport.elevation_ft ?? 0) * FEET_TO_METERS,
          style: effectiveStyle,
          stride: scene.vertexStride,
          verticalScale: scene.verticalScale,
          tubeSides: scene.getTubeSides(),
        },
        [raw.arrayBuf]
      );
    } catch (_workerErr) {
      // Fallback to synchronous path if Web Worker is unavailable
      const ds = await fetchRegionalTracksBin(
        {
          lat: targetAirport.latitude_deg,
          lon: targetAirport.longitude_deg,
          radiusKm: state.radiusKm,
          startMs,
          endMs,
          minAltFt: state.minAltFt,
          maxAltFt: state.maxAltFt,
          maxPoints,
        },
        state.abortTracks.signal
      );
      if (loadId !== state.latestLoadId) return;
      state.dataset = ds;
      state.lastApiStats = {
        fetchMs: ds.fetchMs,
        parseMs: ds.parseMs,
        payloadBytes: ds.payloadBytes,
        limitHit: ds.limitHit,
        timing: ds.timing || null,
      };
      const spanSec = Math.max(1, (endMs - startMs) / 1000);
      state.playheadSec = spanSec;
      state.lastGpuStats = scene.setRegionalDataset(ds);
      scene.setTemporalParams({
        playheadSec: state.playheadSec,
        exposureSec: state.exposureSec,
        gamma: state.gamma,
        staticMode: state.staticMode,
        intensity: state.intensity,
        colorMode: state.colorMode,
      });
      updateClockAndScrubber();
      updateStatsPanel();
      if (vrPanels) vrPanels.markDirty();
      return;
    }

    if (loadId !== state.latestLoadId) return;

    const ds = prepared.ds;
    state.dataset = ds;
    state.lastApiStats = {
      fetchMs: raw.fetchMs,
      parseMs: prepared.timings.decodeMs,
      payloadBytes: raw.payloadBytes,
      limitHit: ds.limitHit,
      timing: raw.timing || null,
    };
    const limitBanner = $('limit-banner');
    if (limitBanner) {
      limitBanner.hidden = !ds.limitHit;
      if (ds.limitHit) {
        limitBanner.textContent = `⚠ Point limit reached (${ds.pointCount.toLocaleString()} pts) — narrow window or radius for complete trajectories`;
      }
    }

    const spanSec = Math.max(1, (endMs - startMs) / 1000);
    state.playheadSec = spanSec;
    state.lastGpuStats = scene.setPreparedRegionalDataset(prepared);
    scene.setTemporalParams({
      playheadSec: state.playheadSec,
      exposureSec: state.exposureSec,
      gamma: state.gamma,
      staticMode: state.staticMode,
      intensity: state.intensity,
      colorMode: state.colorMode,
    });
    updateClockAndScrubber();
    updateStatsPanel();
    if (vrPanels) vrPanels.markDirty();
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(err);
      $('stat-net').textContent = `Error: ${err.message}`;
    }
  } finally {
    if (loadId === state.latestLoadId) setLoading(false);
  }
}

async function handleSelectSegment(segIdx, segMeta) {
  if (segIdx < 0 || !segMeta) {
    clearSelection();
    clearSelectedNearbyAirport();
    return;
  }
  if (state.abortSegment) state.abortSegment.abort();
  state.abortSegment = new AbortController();
  state.investigationStatus = { state: 'idle', id: null, error: null };
  updateInvestigationUi();

  scene.setSelectedSegmentIndex(segIdx);
  // Immediate visual confirmation right at the selected trajectory before network detail returns
  const quickTitle = segMeta.callsign || segMeta.icao.toUpperCase();
  scene.setSelectedCallout(quickTitle, `${segMeta.icao.toUpperCase()} · ${segMeta.count} pts`);

  const panel = $('inspector-panel');
  const body = $('inspector-body');
  panel.hidden = false;
  body.textContent = `Loading full route for ${quickTitle}…`;

  try {
    const { data, latencyMs } = await fetchSegmentDetail(segMeta.id, state.abortSegment.signal);
    state.selectedSegment = data;
    scene.setSelectedFullRoute(data.segment);

    let maxDistKm = 0;
    let maxAltFt = null;
    let latestGsKt = null;
    let latestVrateFpm = null;
    if (state.airport && data.segment.points) {
      for (const p of data.segment.points) {
        const d = haversineKm(
          state.airport.latitude_deg,
          state.airport.longitude_deg,
          p.latitude_e6 * 1e-6,
          p.longitude_e6 * 1e-6
        );
        if (d > maxDistKm) maxDistKm = d;
        const a = p.baro_alt_ft ?? p.geom_alt_ft;
        if (a != null && (maxAltFt == null || a > maxAltFt)) maxAltFt = a;
        if (p.ground_speed_kt != null) latestGsKt = p.ground_speed_kt;
        if (p.vertical_rate_fpm != null) latestVrateFpm = p.vertical_rate_fpm;
      }
    }

    state.selectedSegmentContext = {
      data,
      segMeta,
      maxDistKm,
      maxAltFt,
      latestGsKt,
      latestVrateFpm,
      latencyMs,
    };
    renderSelectedTrajectoryInspector();
    if (vrPanels) vrPanels.markDirty();
  } catch (err) {
    if (err.name !== 'AbortError') {
      body.textContent = `Failed to load segment: ${err.message}`;
    }
  }
}

function updateInvestigationUi() {
  const btn = $('btn-flag-investigation');
  const msg = $('inv-status-msg');
  const st = state.investigationStatus;
  if (btn) {
    btn.disabled = st.state === 'saving';
    btn.textContent =
      st.state === 'saving'
        ? 'Saving…'
        : st.state === 'saved'
          ? 'Saved for Investigation'
          : 'Flag for Investigation';
  }
  if (msg) {
    if (st.state === 'saved') {
      msg.hidden = false;
      msg.textContent = `✓ Saved for Investigation (${st.id})`;
    } else if (st.state === 'error') {
      msg.hidden = false;
      msg.textContent = `⚠ ${st.error}`;
    } else {
      msg.hidden = true;
    }
  }
  if (vrPanels) vrPanels.markPanelDirty('info');
}

async function flagSelectedForInvestigation(categoryOverride = null, note = '') {
  const ctx = state.selectedSegmentContext;
  if (!ctx || !ctx.data || !ctx.data.segment) return null;
  state.investigationStatus = { state: 'saving', id: null, error: null };
  updateInvestigationUi();

  const seg = ctx.data.segment;
  const ac = ctx.data.aircraft || {};
  const { startMs, endMs } = getWindowBoundsMs();
  const playheadMs = Math.round(startMs + state.playheadSec * 1000);
  const catSel = $('inv-category-select');
  const category = categoryOverride || (catSel ? catSel.value : 'other') || 'other';

  // Find nearest recorded observation to playhead for stable point reference
  let nearestPt = null;
  let bestDt = Infinity;
  const sourceIdsSet = new Set();
  for (const pt of seg.points || []) {
    if (pt.source_id != null) sourceIdsSet.add(pt.source_id);
    if (pt.observed_at_ms != null) {
      const dt = Math.abs(pt.observed_at_ms - playheadMs);
      if (dt < bestDt) {
        bestDt = dt;
        nearestPt = pt;
      }
    }
  }

  const m = scene ? scene.getRenderMetrics() : {};
  const payload = {
    category,
    note,
    aircraft_id: seg.aircraft_id,
    registration: ac.registration || null,
    callsign: seg.callsigns && seg.callsigns.length > 0 ? seg.callsigns[0] : null,
    aircraft_type: ac.aircraft_type || null,
    segment_id: ctx.segMeta.id,
    segment_start_ms: seg.start_ms,
    segment_end_ms: seg.end_ms,
    source_ids: Array.from(sourceIdsSet).slice(0, 32),
    dataset_day_utc: state.dayUtc,
    playhead_ms: playheadMs,
    selected_ts_ms: nearestPt ? nearestPt.observed_at_ms : null,
    selected_lat_deg: nearestPt ? nearestPt.latitude_e6 * 1e-6 : null,
    selected_lon_deg: nearestPt ? nearestPt.longitude_e6 * 1e-6 : null,
    anchor_icao: state.airport ? state.airport.icao_code || state.airport.ident : '',
    radius_km: state.radiusKm,
    window_start_ms: startMs,
    window_end_ms: endMs,
    exposure_sec: state.exposureSec,
    requested_style: m.trailStyle || state.trailStyle,
    effective_style: m.effectiveTrailStyle || state.trailStyle,
    quality_preset: m.qualityPreset || 'auto',
    vertical_scale: scene ? scene.verticalScale : 2.5,
    app_commit: 'm3.4',
  };

  try {
    const res = await createInvestigation(payload);
    state.investigationStatus = { state: 'saved', id: res.investigation.investigation_id, error: null };
    updateInvestigationUi();
    return res;
  } catch (err) {
    state.investigationStatus = { state: 'error', id: null, error: err.message };
    updateInvestigationUi();
    return null;
  }
}

function clearSelection() {
  state.selectedSegment = null;
  state.selectedSegmentContext = null;
  state.selectedInspectorText = '';
  state.investigationStatus = { state: 'idle', id: null, error: null };
  updateInvestigationUi();
  if (scene) {
    scene.setSelectedSegmentIndex(-1);
    scene.clearSelectedRoute();
  }
  if (vrPanels) vrPanels.markDirty();
  $('inspector-panel').hidden = true;
}

function expandWindowToExposure() {
  const cov = getCoverageStatus();
  if (!cov.exceedsLoaded) return;
  state.windowWidthSec = cov.suggestedSec;
  $('window-width-select').value = String(cov.suggestedSec);
  loadRegionalTracks();
}

function bindUiEvents() {
  const togglePanel = () => {
    const panel = $('control-panel');
    const collapsed = panel.classList.toggle('is-collapsed');
    $('btn-toggle-panel').textContent = collapsed ? 'Show' : 'Hide';
  };
  $('btn-toggle-panel').addEventListener('click', togglePanel);

  document.querySelectorAll('[data-preset-airport]').forEach((btn) => {
    btn.addEventListener('click', () => selectAirport(btn.dataset.presetAirport));
  });

  let searchTimer = null;
  const searchInput = $('airport-search');
  const dropdown = $('airport-results');

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (q.length < 2) {
      dropdown.hidden = true;
      return;
    }
    searchTimer = setTimeout(async () => {
      if (state.abortSearch) state.abortSearch.abort();
      state.abortSearch = new AbortController();
      try {
        const res = await searchAirports(q, 10, state.abortSearch.signal);
        dropdown.innerHTML = '';
        if (!res.airports || res.airports.length === 0) {
          dropdown.hidden = true;
          return;
        }
        for (const a of res.airports) {
          if (a.latitude_deg == null || a.longitude_deg == null) continue;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'fs-dropdown__item';
          const code = a.icao_code || a.ident;
          const iata = a.iata_code ? ` / ${a.iata_code}` : '';
          btn.innerHTML = `<span class="fs-dropdown__code fs-mono">${code}${iata}</span><span>${a.name} (${a.iso_country || '—'})</span>`;
          btn.addEventListener('click', () => {
            dropdown.hidden = true;
            searchInput.value = '';
            selectAirport(code);
          });
          dropdown.appendChild(btn);
        }
        dropdown.hidden = dropdown.children.length === 0;
      } catch (err) {
        if (err.name !== 'AbortError') console.error(err);
      }
    }, 180);
  });

  document.addEventListener('click', (e) => {
    if (!searchInput.contains(e.target) && !dropdown.contains(e.target)) {
      dropdown.hidden = true;
    }
  });

  $('date-select').addEventListener('change', (e) => {
    state.dayUtc = e.target.value;
    loadRegionalTracks();
  });

  $('radius-select').addEventListener('change', (e) => {
    state.radiusKm = Number(e.target.value);
    if (state.airport) {
      scene.setAirportReference(state.airport, state.runways, state.radiusKm);
      scene.setCameraPreset('fountain', state.radiusKm);
    }
    loadRegionalTracks();
    loadNearbyAirports();
  });

  $('nearby-select').addEventListener('change', (e) => {
    state.nearbyMode = e.target.value;
    clearSelectedNearbyAirport();
    loadNearbyAirports();
    if (vrPanels) vrPanels.markDirty();
  });

  $('btn-close-airport').addEventListener('click', clearSelectedNearbyAirport);
  $('btn-teleport-airport').addEventListener('click', () => {
    const sel = state.selectedNearbyAirport;
    if (!sel || !sel.airport) return;
    const code = sel.airport.icao_code || sel.airport.ident;
    clearSelectedNearbyAirport();
    selectAirport(code, true);
  });

  $('window-width-select').addEventListener('change', (e) => {
    state.windowWidthSec = Number(e.target.value);
    loadRegionalTracks();
  });

  const startSlider = $('window-start-slider');
  startSlider.addEventListener('input', (e) => {
    state.windowStartHour = Number(e.target.value);
    $('window-start-val').textContent = `${String(state.windowStartHour).padStart(2, '0')}:00`;
  });
  startSlider.addEventListener('change', () => loadRegionalTracks());

  $('units-select').addEventListener('change', (e) => {
    setUnitProfile(e.target.value);
  });

  $('btn-apply-filter').addEventListener('click', () => {
    const minV = $('min-alt-input').value.trim();
    const maxV = $('max-alt-input').value.trim();
    // Convert user-facing display units into canonical feet for the API
    state.minAltFt = minV === '' ? null : Math.round(altToCanonicalFt(Number(minV), state.unitProfile));
    state.maxAltFt = maxV === '' ? null : Math.round(altToCanonicalFt(Number(maxV), state.unitProfile));
    loadRegionalTracks();
  });

  $('mode-select').addEventListener('change', (e) => {
    state.staticMode = e.target.value === 'static';
    scene.setTemporalParams({ staticMode: state.staticMode });
    const playBtn = $('btn-play');
    if (playBtn) {
      playBtn.disabled = state.staticMode;
      playBtn.textContent = state.staticMode ? 'Static' : state.playing ? 'Pause' : 'Play';
    }
    const speedSel = $('speed-select');
    if (speedSel) speedSel.disabled = state.staticMode;
    updateClockAndScrubber();
  });

  $('color-select').addEventListener('change', (e) => {
    state.colorMode = Number(e.target.value);
    scene.setTemporalParams({ colorMode: state.colorMode });
  });

  $('style-select').addEventListener('change', (e) => {
    state.trailStyle = e.target.value;
    state.lastGpuStats = scene.setTrailStyle(state.trailStyle);
    updateStatsPanel();
    if (vrPanels) vrPanels.markDirty();
  });

  $('width-slider').addEventListener('input', (e) => {
    state.trailWidthKm = Number(e.target.value);
    $('width-val').textContent = formatTrailWidth(state.trailWidthKm, state.unitProfile);
    scene.setTrailWidth(state.trailWidthKm);
  });

  if ($('flow-mode-select')) {
    $('flow-mode-select').value = state.flowMode;
    $('flow-mode-select').addEventListener('change', async (e) => {
      state.flowMode = e.target.value;
      const eff = resolveEffectiveFlowMode();
      if (eff === 'individual') {
        if (state.windowWidthSec > 86400) {
          state.windowWidthSec = 86400;
          if ($('window-width-select')) $('window-width-select').value = '86400';
        }
        scene.setFlowMode('individual');
        updateFlowBanner();
        await loadRegionalTracks();
      } else {
        await syncFlowModeAndLoad(false);
      }
      if (vrPanels) vrPanels.markDirty();
    });
  }

  if ($('geo-mode-select')) {
    $('geo-mode-select').value = scene.geoLayer.mode;
    $('geo-mode-select').addEventListener('change', (e) => {
      scene.setGeoMode(e.target.value);
      state.contextVisible = e.target.value !== 'off';
      if (vrPanels) vrPanels.markDirty();
    });
  }
  if ($('geo-bright-slider')) {
    $('geo-bright-slider').value = String(scene.geoLayer.brightness);
    if ($('geo-bright-val')) $('geo-bright-val').textContent = `${scene.geoLayer.brightness.toFixed(2)}×`;
    $('geo-bright-slider').addEventListener('input', (e) => {
      const v = scene.setGeoBrightness(Number(e.target.value));
      if ($('geo-bright-val')) $('geo-bright-val').textContent = `${v.toFixed(2)}×`;
      if (vrPanels) vrPanels.markPanelDirty('settings');
    });
  }

  const syncLabelCheckboxes = () => {
    if (!scene) return;
    const ls = scene.labelSettings;
    if ($('labels-global-toggle')) $('labels-global-toggle').checked = ls.global;
    if ($('labels-airports-toggle')) $('labels-airports-toggle').checked = ls.airports;
    if ($('labels-aircraft-toggle')) $('labels-aircraft-toggle').checked = ls.aircraft;
    if ($('labels-runways-toggle')) $('labels-runways-toggle').checked = ls.runways;
  };
  if ($('labels-global-toggle')) {
    $('labels-global-toggle').addEventListener('change', (e) => {
      scene.setLabelSettings({ global: e.target.checked });
      if (vrPanels) vrPanels.markDirty();
    });
  }
  if ($('labels-airports-toggle')) {
    $('labels-airports-toggle').addEventListener('change', (e) => {
      scene.setLabelSettings({ airports: e.target.checked });
      if (vrPanels) vrPanels.markDirty();
    });
  }
  if ($('labels-aircraft-toggle')) {
    $('labels-aircraft-toggle').addEventListener('change', (e) => {
      scene.setLabelSettings({ aircraft: e.target.checked });
      if (vrPanels) vrPanels.markDirty();
    });
  }
  if ($('labels-runways-toggle')) {
    $('labels-runways-toggle').addEventListener('change', (e) => {
      scene.setLabelSettings({ runways: e.target.checked });
      if (vrPanels) vrPanels.markDirty();
    });
  }
  syncLabelCheckboxes();

  $('intensity-slider').addEventListener('input', (e) => {
    state.intensity = Number(e.target.value);
    $('intensity-val').textContent = `${state.intensity.toFixed(2)}×`;
    scene.setTemporalParams({ intensity: state.intensity });
  });

  $('gamma-slider').addEventListener('input', (e) => {
    state.gamma = Number(e.target.value);
    $('gamma-val').textContent = state.gamma.toFixed(1);
    scene.setTemporalParams({ gamma: state.gamma });
  });

  $('vscale-slider').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('vscale-val').textContent = `${v.toFixed(2)}×`;
    scene.setVerticalScale(v);
  });

  $('scale-slider').addEventListener('input', (e) => {
    const s = Number(e.target.value);
    $('scale-val').textContent = `${s.toFixed(2)}×`;
    scene.setSpatialScale(s);
  });

  document.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => scene.setCameraPreset(btn.dataset.cam, state.radiusKm));
  });

  $('quality-select').addEventListener('change', (e) => {
    scene.setQualityPreset(e.target.value);
    if (vrPanels) vrPanels.markDirty();
  });

  $('btn-vr-preview').addEventListener('click', () => {
    state.vrPreview = !state.vrPreview;
    if (state.vrPreview) {
      vrControls.onEnterVr();
      scene.orbitTarget.set(0, 1.15, -1.6);
      scene.orbitYaw = 0.0;
      scene.orbitPitch = 0.14;
      scene.orbitDist = 2.6;
      scene.applyCamera();
      $('ui-layer').hidden = false;
      $('btn-vr-preview').textContent = 'Exit Preview';
    } else {
      vrControls.onExitVr();
      scene.setCameraPreset('fountain', state.radiusKm);
      $('btn-vr-preview').textContent = 'VR Panels';
    }
  });

  $('btn-play').addEventListener('click', () => {
    state.playing = !state.playing;
    $('btn-play').textContent = state.playing ? 'Pause' : 'Play';
  });

  $('speed-select').addEventListener('change', (e) => {
    state.playbackSpeed = Number(e.target.value);
  });

  $('playhead-slider').addEventListener('input', (e) => {
    state.playheadSec = Number(e.target.value);
    scene.setTemporalParams({ playheadSec: state.playheadSec });
    updateClockAndScrubber();
  });

  $('exposure-slider').addEventListener('input', (e) => {
    state.exposureSec = Number(e.target.value) * 60;
    $('exposure-val').textContent = formatExposure(state.exposureSec);
    scene.setTemporalParams({ exposureSec: state.exposureSec });
    updateCoverageIndicator();
  });

  $('btn-expand-window').addEventListener('click', expandWindowToExposure);

  $('btn-clear-selection').addEventListener('click', clearSelection);
  $('btn-zoom-route').addEventListener('click', () => {
    scene.setCameraPreset('route', state.radiusKm);
  });
  if ($('btn-flag-investigation')) {
    $('btn-flag-investigation').addEventListener('click', () => flagSelectedForInvestigation());
  }

  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      state.playing = !state.playing;
      $('btn-play').textContent = state.playing ? 'Pause' : 'Play';
    } else if (e.code === 'KeyH') {
      togglePanel();
    } else if (e.code === 'Escape') {
      clearSelection();
    }
  });
}

async function boot() {
  const sceneEl = $('fs-scene');
  const worldEl = $('world');
  const rigEl = $('rig');
  const camEl = $('cam');

  const initScene = async () => {
    scene = new FlightShadowScene(sceneEl, worldEl, rigEl, camEl, handleSelectSegment, handleSelectNearbyAirport);
    const panelsEl = $('panels');

    const vrActions = {
      getState: () => state,
      getWindowBoundsMs,
      getCoverageStatus,
      expandWindowToExposure,
      getMetrics: () => ({
        api: state.lastApiStats,
        gpu: state.lastGpuStats,
        render: scene.getRenderMetrics(),
        pointCount: state.dataset ? state.dataset.pointCount : 0,
        segmentCount: state.dataset ? state.dataset.segmentCount : 0,
      }),
      getSelectedInspectorText: () => state.selectedInspectorText,
      formatClock: () => {
        const { startMs, endMs } = getWindowBoundsMs();
        return state.staticMode
          ? `${formatHm(startMs)}–${formatHm(endMs)} UTC`
          : formatUtcTimestamp(startMs + state.playheadSec * 1000);
      },
      searchAirports: (q) => searchAirports(q, 5),
      selectAirport: (code) => selectAirport(code, true),
      setDayUtc: (day) => {
        state.dayUtc = day;
        $('date-select').value = day;
        loadRegionalTracks();
      },
      setRadius: (rKm) => {
        state.radiusKm = rKm;
        $('radius-select').value = String(rKm);
        if (state.airport) scene.setAirportReference(state.airport, state.runways, rKm);
        if (vrControls && vrControls.inVr) {
          const vrScale = Math.max(0.0022, Math.min(0.05, 1.75 / Math.max(10, rKm)));
          worldEl.object3D.scale.setScalar(vrScale);
        }
        loadRegionalTracks();
        loadNearbyAirports();
      },
      getNearbyMode: () => state.nearbyMode,
      cycleNearbyMode: () => {
        const order = ['off', 'major', 'all'];
        state.nearbyMode = order[(order.indexOf(state.nearbyMode) + 1) % order.length];
        $('nearby-select').value = state.nearbyMode;
        clearSelectedNearbyAirport();
        loadNearbyAirports();
      },
      getSelectedAirport: () => state.selectedNearbyAirport,
      selectNearbyAirportItem: (item) => handleSelectNearbyAirport(item),
      teleportSelectedAirport: () => {
        const sel = state.selectedNearbyAirport;
        if (!sel || !sel.airport) return;
        const code = sel.airport.icao_code || sel.airport.ident;
        clearSelectedNearbyAirport();
        selectAirport(code, true);
      },
      clearSelectedAirport: clearSelectedNearbyAirport,
      setWindowWidth: (sec) => {
        state.windowWidthSec = sec;
        $('window-width-select').value = String(sec);
        loadRegionalTracks();
      },
      stepWindowStart: (deltaH) => {
        state.windowStartHour = Math.max(0, Math.min(23, state.windowStartHour + deltaH));
        $('window-start-slider').value = String(state.windowStartHour);
        $('window-start-val').textContent = `${String(state.windowStartHour).padStart(2, '0')}:00`;
        loadRegionalTracks();
      },
      togglePlay: () => {
        state.playing = !state.playing;
        $('btn-play').textContent = state.playing ? 'Pause' : 'Play';
      },
      setSpeed: (spd) => {
        state.playbackSpeed = spd;
        $('speed-select').value = String(spd);
      },
      setPlayheadFrac: (f) => {
        const { startMs, endMs } = getWindowBoundsMs();
        state.playheadSec = f * Math.max(1, (endMs - startMs) / 1000);
        scene.setTemporalParams({ playheadSec: state.playheadSec });
        updateClockAndScrubber();
      },
      setPlayheadSec: (sec) => {
        state.playheadSec = sec;
        scene.setTemporalParams({ playheadSec: state.playheadSec });
        updateClockAndScrubber();
      },
      setExposureMinutes: (min) => {
        state.exposureSec = Math.max(1, Math.min(1440, min)) * 60;
        $('exposure-slider').value = String(Math.round(state.exposureSec / 60));
        $('exposure-val').textContent = formatExposure(state.exposureSec);
        scene.setTemporalParams({ exposureSec: state.exposureSec });
        updateCoverageIndicator();
      },
      setStaticMode: (isStatic) => {
        state.staticMode = isStatic;
        $('mode-select').value = isStatic ? 'static' : 'replay';
        const playBtn = $('btn-play');
        if (playBtn) {
          playBtn.disabled = isStatic;
          playBtn.textContent = isStatic ? 'Static' : state.playing ? 'Pause' : 'Play';
        }
        const speedSel = $('speed-select');
        if (speedSel) speedSel.disabled = isStatic;
        scene.setTemporalParams({ staticMode: isStatic });
        updateClockAndScrubber();
      },
      setColorMode: (m) => {
        state.colorMode = m;
        $('color-select').value = String(m);
        scene.setTemporalParams({ colorMode: m });
      },
      cycleColorMode: () => {
        state.colorMode = (state.colorMode + 1) % 3;
        $('color-select').value = String(state.colorMode);
        scene.setTemporalParams({ colorMode: state.colorMode });
        if (vrPanels) vrPanels.markDirty();
      },
      getTrailStyle: () => scene.trailStyle,
      setTrailStyle: (st) => {
        state.trailStyle = st;
        $('style-select').value = st;
        state.lastGpuStats = scene.setTrailStyle(st);
        updateStatsPanel();
        if (vrPanels) vrPanels.markDirty();
      },
      stepTrailWidth: (delta) => {
        state.trailWidthKm = Math.max(0.08, Math.min(1.2, state.trailWidthKm + delta));
        $('width-slider').value = String(state.trailWidthKm);
        $('width-val').textContent = formatTrailWidth(state.trailWidthKm, state.unitProfile);
        scene.setTrailWidth(state.trailWidthKm);
      },
      cycleUnitProfile: () => {
        const idx = UNIT_PROFILES.indexOf(state.unitProfile);
        setUnitProfile(UNIT_PROFILES[(idx + 1) % UNIT_PROFILES.length]);
      },
      setUnitProfile,
      getContextVisible: () => scene.contextVisible,
      toggleContextVisible: () => {
        const next = scene.geoLayer.mode === 'off' ? 'auto' : 'off';
        scene.setGeoMode(next);
        state.contextVisible = next !== 'off';
        if ($('geo-mode-select')) $('geo-mode-select').value = next;
      },
      getGeoMode: () => scene.geoLayer.mode,
      getFlowMode: () => state.flowMode,
      getEffectiveFlowMode: () => resolveEffectiveFlowMode(),
      setFlowMode: async (m) => {
        if (!FLOW_MODES.includes(m)) return;
        state.flowMode = m;
        if ($('flow-mode-select')) $('flow-mode-select').value = m;
        const eff = resolveEffectiveFlowMode();
        if (eff === 'individual') {
          if (state.windowWidthSec > 86400) {
            state.windowWidthSec = 86400;
            if ($('window-width-select')) $('window-width-select').value = '86400';
          }
          scene.setFlowMode('individual');
          updateFlowBanner();
          await loadRegionalTracks();
        } else {
          await syncFlowModeAndLoad(false);
        }
        if (vrPanels) vrPanels.markDirty();
      },
      cycleFlowMode: () => {
        const idx = FLOW_MODES.indexOf(state.flowMode);
        const next = FLOW_MODES[(idx + 1) % FLOW_MODES.length];
        vrActions.setFlowMode(next);
      },
      setGeoMode: (m) => {
        scene.setGeoMode(m);
        state.contextVisible = m !== 'off';
        if ($('geo-mode-select')) $('geo-mode-select').value = m;
      },
      cycleGeoMode: () => {
        const next = scene.geoLayer.cycleMode();
        state.contextVisible = next !== 'off';
        if ($('geo-mode-select')) $('geo-mode-select').value = next;
        scene.contextVisible = state.contextVisible;
        scene.contextGroup.visible = !scene.diagnosticMode && state.contextVisible;
        scene._applyLabelVisibility();
      },
      getGeoBrightness: () => scene.geoLayer.brightness,
      stepGeoBrightness: (delta) => {
        const next = scene.setGeoBrightness(scene.geoLayer.brightness + delta);
        if ($('geo-bright-slider')) $('geo-bright-slider').value = String(next);
        if ($('geo-bright-val')) $('geo-bright-val').textContent = `${next.toFixed(2)}×`;
      },
      getLabelsVisible: () => scene.labelSettings.global,
      getLabelSettings: () => scene.labelSettings,
      toggleLabelsVisible: () => {
        const next = scene.toggleGlobalLabels();
        if ($('labels-global-toggle')) $('labels-global-toggle').checked = next;
      },
      toggleLabelCategory: (cat) => {
        scene.toggleLabelCategory(cat);
        const el = $(`labels-${cat}-toggle`);
        if (el) el.checked = scene.labelSettings[cat];
      },
      stepLabelScale: (delta) => scene.stepLabelScale(delta),
      getDiagnosticMode: () => scene.diagnosticMode,
      toggleDiagnosticMode: () => {
        scene.setDiagnosticMode(!scene.diagnosticMode);
        if (vrPanels) vrPanels.markPanelDirty('settings');
      },
      getInvestigationStatus: () => state.investigationStatus,
      flagSelectedForInvestigation: () => flagSelectedForInvestigation(),
      getWorldScale: () => worldEl.object3D.scale.x,
      getVerticalScale: () => scene.verticalScale,
      stepWorldScale: (mult) => {
        const cur = worldEl.object3D.scale.x;
        if (vrControls && vrControls.inVr) {
          const camObj = camEl.getObject3D('camera') || camEl.object3D;
          const headPos = new window.THREE.Vector3();
          const headDir = new window.THREE.Vector3();
          camObj.getWorldPosition(headPos);
          camObj.getWorldDirection(headDir);
          vrControls.scaleWorldAroundPivot(cur * mult, headPos.addScaledVector(headDir, 1.6));
        } else {
          const next = Math.max(0.0012, Math.min(0.85, cur * mult));
          worldEl.object3D.scale.setScalar(next);
        }
      },
      stepVerticalScale: (delta) => {
        const next = Math.max(0.5, Math.min(6.0, scene.verticalScale + delta));
        scene.setVerticalScale(next);
        $('vscale-slider').value = String(next);
        $('vscale-val').textContent = `${next.toFixed(2)}×`;
      },
      stepIntensity: (delta) => {
        state.intensity = Math.max(0.3, Math.min(2.6, state.intensity + delta));
        $('intensity-slider').value = String(state.intensity);
        $('intensity-val').textContent = `${state.intensity.toFixed(2)}×`;
        scene.setTemporalParams({ intensity: state.intensity });
      },
      getQualityPreset: () => scene.qualityPreset,
      setQualityPreset: (preset) => {
        scene.setQualityPreset(preset);
        $('quality-select').value = preset;
      },
      getNavSettings: () => vrControls.navSettings,
      setNavSetting: (key, val) => {
        vrControls.navSettings[key] = val;
        vrControls.saveNavSettings();
      },
      stepNavSetting: (key, delta, minV, maxV) => {
        const cur = Number(vrControls.navSettings[key]) || 0;
        const next = Math.max(minV, Math.min(maxV, Math.round((cur + delta) * 100) / 100));
        vrControls.navSettings[key] = next;
        vrControls.saveNavSettings();
      },
      resetNavDefaults: () => vrControls && vrControls.resetNavDefaults(),
      cycleTurnMode: () => {
        const order = ['snap15', 'snap30', 'snap45', 'smooth'];
        const i = order.indexOf(vrControls.navSettings.turnMode);
        vrControls.navSettings.turnMode = order[(i + 1) % order.length];
        vrControls.saveNavSettings();
      },
      cycleMoveSensitivity: () => {
        const order = [0.4, 0.7, 1.1, 1.8];
        const i = order.indexOf(vrControls.navSettings.moveSensitivity);
        vrControls.navSettings.moveSensitivity = order[(i + 1) % order.length];
        vrControls.saveNavSettings();
      },
      toggleFloorLock: () => {
        vrControls.navSettings.floorLock = !vrControls.navSettings.floorLock;
        vrControls.saveNavSettings();
      },
      resetPanelLayout: () => vrControls && vrControls.resetPanelLayout(),
      recenter: () => vrControls && vrControls.recenterPanels(),
      exitVr: () => {
        if (sceneEl.is('vr-mode')) sceneEl.exitVR();
        else if (state.vrPreview) $('btn-vr-preview').click();
      },
      zoomSelectedRoute: () => {
        if (sceneEl.is('vr-mode') || state.vrPreview) {
          worldEl.object3D.scale.setScalar(0.006);
        } else {
          scene.setCameraPreset('route', state.radiusKm);
        }
      },
      clearSelection: () => {
        clearSelection();
        if (liveSky) liveSky.selectAircraft(null);
        if (vrPanels) {
          vrPanels.markDirty();
          vrPanels.update();
        }
      },
      isLiveSkyActive: () => Boolean(liveSky && liveSky.active),
      toggleLiveSkyMode: () => setAppMode(liveSky && liveSky.active ? 'historical' : 'live'),
      isLiveCalibrationArmed: () => Boolean(state.liveCalArmed),
      armLiveCalibration: () => { state.liveCalArmed = true; },
      captureLiveSightline: async (rayDir) => {
        state.liveCalArmed = false;
        const prof = liveSky && liveSky.activeProfile;
        const lmId = $('live-landmark-select')?.value;
        const lm = prof?.landmarks?.find((l) => l.id === lmId) || prof?.landmarks?.[0];
        if (!prof || !lm) return;
        const r = await fetch('/api/v1/live/calibrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ observer: prof, landmark: lm, xr_ray_dir: rayDir }),
        });
        if (r.ok) {
          const cal = await r.json();
          liveSky.setCalibration(cal.yaw_offset_deg, {
            landmarkName: lm.name,
            estimatedAccuracyDeg: cal.estimated_accuracy_deg,
          });
        }
      },
      pickLiveAircraftByRay: (origin, dir) => {
        if (!liveSky || !liveSky.active) return null;
        if (!livePickRaycaster) livePickRaycaster = new window.THREE.Raycaster();
        livePickRaycaster.near = 0.5;
        livePickRaycaster.far = 650;
        livePickRaycaster.set(origin, dir);
        livePickRaycaster.camera = camEl.getObject3D('camera') || sceneEl.camera || null;
        const hit = liveSky.pickWithRay(livePickRaycaster);
        if (hit) {
          liveSky.selectAircraft(hit.icao);
          return hit;
        }
        return null;
      },
      hoverLiveAircraftByRay: (origin, dir) => {
        if (!liveSky || !liveSky.active) return null;
        if (!livePickRaycaster) livePickRaycaster = new window.THREE.Raycaster();
        livePickRaycaster.near = 0.5;
        livePickRaycaster.far = 650;
        livePickRaycaster.set(origin, dir);
        livePickRaycaster.camera = camEl.getObject3D('camera') || sceneEl.camera || null;
        return liveSky.pickWithRay(livePickRaycaster);
      },
      setHoveredLiveAircraft: (icao) => {
        if (liveSky) liveSky.setHoveredAircraft(icao);
      },
      adjustLiveYawTrim: (delta) => {
        if (liveSky) liveSky.adjustFineYaw(delta);
        if (vrPanels) vrPanels.markDirty();
      },
      adjustLiveFineYaw: (delta) => {
        if (liveSky) liveSky.adjustFineYaw(delta);
      },
      getLiveSkyState: () => {
        if (!liveSky) return {};
        const lmSel = $('live-landmark-select');
        const lmId = lmSel ? lmSel.value : '';
        const selectedLandmark =
          liveSky.activeProfile?.landmarks?.find((l) => l.id === lmId) ||
          liveSky.activeProfile?.landmarks?.[0] ||
          null;
        return {
          providerId: liveSky.providerId,
          sseState: liveSky.sseState,
          aircraftCount: liveSky.aircraftMap.size,
          lastSseLatencyMs: liveSky.lastSseLatencyMs,
          profile: liveSky.activeProfile,
          selectedLandmark,
          calibration: liveSky.calibration,
          showLabels: liveSky.prefs.showLabels,
          showTrails: liveSky.prefs.showTrails,
          approachOnly: liveSky.prefs.approachOnly,
          nightDim: liveSky.prefs.nightDim,
          nearestAirport: liveSky.nearestAirport,
          historicalOverlay: liveSky.prefs.historicalOverlay,
          markerScale: liveSky.prefs.markerScale,
        };
      },
      toggleLiveApproachOnly: () => {
        if (!liveSky) return null;
        liveSky.prefs.approachOnly = !liveSky.prefs.approachOnly;
        if ($('live-approach-toggle')) $('live-approach-toggle').checked = liveSky.prefs.approachOnly;
        if (vrPanels) {
          vrPanels.markDirty();
          vrPanels.update();
        }
        return {
          approachOnly: liveSky.prefs.approachOnly,
          code: liveSky.nearestAirport ? liveSky.nearestAirport.code : 'APT',
        };
      },
      selectNearestApproaching: () => {
        if (!liveSky) return null;
        const picked = liveSky.selectNearestApproaching();
        if (vrPanels) {
          vrPanels.markDirty();
          vrPanels.update();
        }
        return picked;
      },
      toggleLiveNightDim: () => {
        if (!liveSky) return false;
        liveSky.prefs.nightDim = !liveSky.prefs.nightDim;
        if (vrPanels) {
          vrPanels.markDirty();
          vrPanels.update();
        }
        return liveSky.prefs.nightDim;
      },
      cycleLiveProvider: () => {
        const cur = liveSky?.providerId || 'simulated';
        const next = cur === 'adsbfi' ? 'simulated' : 'adsbfi';
        vrActions.setLiveProvider(next);
        return next === 'adsbfi' ? 'adsb.fi' : 'Simulated';
      },
      getSelectedLiveAircraft: () => (liveSky ? liveSky.getSelectedAircraft() : null),
      captureVrSnapshot: async () => captureVrSnapshot(),
      cycleLiveProfile: () => {
        if (!observerProfiles.length) return;
        const curIdx = observerProfiles.findIndex((p) => p.id === liveSky?.activeProfile?.id);
        const next = observerProfiles[(curIdx + 1) % observerProfiles.length];
        if ($('live-profile-select')) $('live-profile-select').value = next.id;
        applyObserverProfile(next);
        if (vrPanels) vrPanels.markDirty();
      },
      cycleLiveLandmark: () => {
        const lms = liveSky?.activeProfile?.landmarks || [];
        const sel = $('live-landmark-select');
        if (!lms.length || !sel) return;
        const idx = lms.findIndex((l) => l.id === sel.value);
        const next = lms[(idx + 1) % lms.length];
        sel.value = next.id;
        if (vrPanels) vrPanels.markDirty();
      },
      setLiveProvider: async (pid) => {
        if ($('live-provider-select')) $('live-provider-select').value = pid;
        const p = liveSky?.activeProfile;
        await fetch('/api/v1/live/provider', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider_id: pid,
            lat: p?.lat_deg,
            lon: p?.lon_deg,
            alt_m: p ? p.elevation_m + p.height_above_ground_m : 249.0,
            radius_km: liveSky?.prefs?.radiusKm || 100,
          }),
        });
        if (liveSky && liveSky.active) liveSky.connectStream();
        if (vrPanels) vrPanels.markDirty();
      },
      toggleLiveLabels: () => {
        if (!liveSky) return false;
        liveSky.prefs.showLabels = !liveSky.prefs.showLabels;
        if ($('live-labels-toggle')) $('live-labels-toggle').checked = liveSky.prefs.showLabels;
        if (vrPanels) vrPanels.markDirty();
        return liveSky.prefs.showLabels;
      },
      toggleLiveTrails: () => {
        if (!liveSky) return;
        liveSky.prefs.showTrails = !liveSky.prefs.showTrails;
        if ($('live-trails-toggle')) $('live-trails-toggle').checked = liveSky.prefs.showTrails;
        if (vrPanels) vrPanels.markDirty();
      },
      toggleLiveHistOverlay: () => {
        if (!liveSky) return;
        const next = !liveSky.prefs.historicalOverlay;
        if ($('live-hist-overlay-toggle')) {
          $('live-hist-overlay-toggle').checked = next;
          $('live-hist-overlay-toggle').dispatchEvent(new Event('change'));
        }
        if (vrPanels) {
          if (vrPanels.panels?.nav) vrPanels.panels.nav.mesh.visible = next;
          vrPanels.markDirty();
        }
      },
      stepLiveMarkerScale: (delta) => {
        if (!liveSky) return;
        liveSky.prefs.markerScale = Math.max(0.5, Math.min(2.0, Math.round((liveSky.prefs.markerScale + delta) * 10) / 10));
        if ($('live-marker-size')) $('live-marker-size').value = String(liveSky.prefs.markerScale);
        if (vrPanels) vrPanels.markDirty();
      },
      switchToArFromVr: () => {
        setAppMode('live');
        if (sceneEl.is('vr-mode')) {
          sceneEl.exitVR();
        }
      },
    };

    vrPanels = new VrPanelRig(window.THREE, panelsEl.object3D, rigEl.object3D, sceneEl.object3D, vrActions);
    vrControls = new VrControllerManager(
      window.THREE,
      sceneEl,
      rigEl,
      camEl,
      worldEl.object3D,
      vrPanels,
      scene,
      vrActions
    );

    let livePickRaycaster = null;
    let liveHeadPos = null;
    let statsAccum = 0;

    async function captureVrSnapshot() {
      const THREE = window.THREE;
      const renderer = sceneEl.renderer;
      if (!renderer || !THREE) return { ok: false, error: 'renderer unavailable' };
      const W = 1920;
      const H = 1080;

      // Clone the active viewing camera (left XR eye when presenting, or desktop camera)
      const xrPresenting = Boolean(renderer.xr && renderer.xr.isPresenting);
      const srcCam = xrPresenting
        ? (renderer.xr.getCamera().cameras && renderer.xr.getCamera().cameras[0]) || renderer.xr.getCamera()
        : camEl.getObject3D('camera') || sceneEl.camera;
      if (!srcCam) return { ok: false, error: 'camera unavailable' };

      const snapCam = new THREE.PerspectiveCamera(68, W / H, 0.05, 5000);
      srcCam.updateMatrixWorld(true);
      srcCam.matrixWorld.decompose(snapCam.position, snapCam.quaternion, snapCam.scale);
      snapCam.updateMatrixWorld(true);
      snapCam.updateProjectionMatrix();

      const rt = new THREE.WebGLRenderTarget(W, H, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
      });

      const prevTarget = renderer.getRenderTarget();
      const prevXrEnabled = renderer.xr ? renderer.xr.enabled : false;
      const prevToastVis = vrControls && vrControls.hudToast ? vrControls.hudToast.sprite.visible : false;
      if (vrControls && vrControls.hudToast) vrControls.hudToast.sprite.visible = false;

      const pixels = new Uint8Array(W * H * 4);
      try {
        if (renderer.xr) renderer.xr.enabled = false;
        renderer.setRenderTarget(rt);
        renderer.clear();
        renderer.render(sceneEl.object3D, snapCam);
        renderer.readRenderTargetPixels(rt, 0, 0, W, H, pixels);
      } finally {
        renderer.setRenderTarget(prevTarget);
        if (renderer.xr) renderer.xr.enabled = prevXrEnabled;
        if (vrControls && vrControls.hudToast) vrControls.hudToast.sprite.visible = prevToastVis;
        rt.dispose();
      }

      // Flip Y into 2D canvas and encode PNG
      const c2d = document.createElement('canvas');
      c2d.width = W;
      c2d.height = H;
      const ctx2d = c2d.getContext('2d');
      const imgData = ctx2d.createImageData(W, H);
      const rowBytes = W * 4;
      for (let y = 0; y < H; y++) {
        const srcRow = (H - 1 - y) * rowBytes;
        const dstRow = y * rowBytes;
        imgData.data.set(pixels.subarray(srcRow, srcRow + rowBytes), dstRow);
      }
      ctx2d.putImageData(imgData, 0, 0);

      const blob = await new Promise((resolve) => c2d.toBlob(resolve, 'image/png'));
      if (!blob) return { ok: false, error: 'PNG encode failed' };

      const apCode = state.airport ? state.airport.icao_code || state.airport.ident || 'vr' : 'vr';
      const modeTag = state.appMode === 'live' ? `live-${apCode}` : `vr-${apCode}`;
      const resp = await fetch(`/api/v1/captures?label=${encodeURIComponent(modeTag)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: blob,
      });
      if (!resp.ok) {
        return { ok: false, error: `HTTP ${resp.status}` };
      }
      return await resp.json();
    }
    liveSky = new LiveSkyLayer(sceneEl.object3D, {
      onSelectAircraft: (ac) => renderLiveInspector(ac),
      onStatusChange: (st) => updateLiveSkyUiStatus(st),
    });

    function renderLiveInspector(ac) {
      if (vrPanels) {
        vrPanels.markPanelDirty('info');
      }
      if (ac && vrControls && vrControls.flightCard && vrControls.flightCard.mesh.visible) {
        vrControls.showFlightCard(ac, false);
      }
      // Avoid unnecessary desktop DOM layout mutations while inside an immersive WebXR session
      if (vrControls && vrControls.inVr) return;
      const panel = $('live-inspector-panel');
      const body = $('live-inspector-body');
      if (!panel || !body) return;
      if (!ac) {
        panel.hidden = true;
        body.textContent = '';
        return;
      }
      panel.hidden = false;
      const altStr =
        ac.alt_m != null
          ? `${formatAltitude(ac.alt_m / FEET_TO_METERS, state.unitProfile)} (${ac.alt_source})`
          : ac.on_ground
            ? 'On Ground'
            : 'Unknown (airborne)';
      const spdStr =
        ac.ground_speed_kt != null ? formatSpeed(ac.ground_speed_kt, state.unitProfile) : '—';
      const vrStr =
        ac.vertical_rate_fpm != null
          ? formatVerticalRate(ac.vertical_rate_fpm, state.unitProfile)
          : '—';
      const distStr = formatDistance((ac.slant_range_m || 0) / 1000, state.unitProfile);
      const routeStr = ac.route ? ac.route.route_codes || 'N/A' : ac.callsign ? 'Looking up…' : '—';
      const typeStr = ac.route?.aircraft_type_name
        ? `${ac.route.aircraft_type_name} (${ac.aircraft_type || ''})`
        : ac.aircraft_type || '—';
      body.textContent = [
        `Callsign : ${ac.callsign || '—'}  (${(ac.icao_hex || '').toUpperCase()})`,
        `Route    : ${routeStr}${ac.is_approaching ? '  [APPROACH]' : ''}`,
        `Aircraft : ${typeStr}  Reg: ${ac.registration || '—'}`,
        `Altitude : ${altStr}`,
        `Speed    : ${spdStr}  Hdg: ${ac.track_deg != null ? Math.round(ac.track_deg) + '°' : '—'}`,
        `VertRate : ${vrStr}`,
        `Sky Pos  : Az ${ac.azimuth_deg?.toFixed(1) ?? '—'}°  El ${ac.elevation_deg?.toFixed(1) ?? '—'}°  Dist ${distStr}`,
        `Status   : ${ac.freshness} (obs ${ac.observation_age_s?.toFixed(1) ?? '0'}s, pred +${ac.prediction_age_s?.toFixed(1) ?? '0'}s)`,
        `Provider : ${ac.provider_id}  Unc: ±${ac.estimated_ang_uncertainty_deg?.toFixed(2) ?? '—'}°`,
        `Note     : ${ac.uncertainty_note || 'Observational only'}`,
      ].join('\n');
    }

    function updateLiveSkyUiStatus(st) {
      if (!st) return;
      const fsEl = $('live-feed-status');
      if (fsEl) {
        fsEl.textContent = `SSE: ${st.sseState} · ${st.providerId} · ${st.aircraftCount} ac · ${Math.round(st.lastSseLatencyMs)} ms`;
      }
      const provSel = $('live-provider-select');
      if (provSel && st.providerId && provSel.value !== st.providerId) {
        for (const opt of provSel.options) {
          if (opt.value === st.providerId) {
            provSel.value = st.providerId;
            break;
          }
        }
      }
      const calBadge = $('live-cal-badge');
      const calDet = $('live-cal-detail');
      if (calBadge && calDet) {
        const c = st.calibration;
        if (c.needsRecalibration) {
          calBadge.textContent = 'Recalibrate!';
          calDet.textContent = 'XR reference space reset — recapture landmark sightline';
        } else if (c.calibrated) {
          calBadge.textContent = `Calibrated (±${c.estimatedAccuracyDeg ?? '1.0'}°)`;
          calDet.textContent = `Yaw ${(c.yawOffsetDeg + c.fineYawTrimDeg).toFixed(1)}° (trim ${c.fineYawTrimDeg >= 0 ? '+' : ''}${c.fineYawTrimDeg.toFixed(1)}°) via ${c.landmarkName || 'landmark'}`;
        } else {
          calBadge.textContent = 'Uncalibrated';
          calDet.textContent = `Yaw trim ${c.fineYawTrimDeg >= 0 ? '+' : ''}${c.fineYawTrimDeg.toFixed(1)}° — select landmark & capture sightline`;
        }
      }
    }

    async function loadObserverProfiles(selectId = null) {
      try {
        const r = await fetch('/api/v1/observer-profiles');
        const j = await r.json();
        observerProfiles = j.profiles || [];
        const sel = $('live-profile-select');
        if (!sel) return;
        sel.innerHTML = '';
        for (const p of observerProfiles) {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.name;
          sel.appendChild(opt);
        }
        const savedId = selectId || localStorage.getItem('fs_live_profile_id');
        const userCustom = [...observerProfiles]
          .reverse()
          .find((p) => p.source === 'phone_gps' || p.source === 'manual');
        const chosen =
          observerProfiles.find((p) => p.id === savedId) ||
          userCustom ||
          observerProfiles[0] ||
          null;
        if (chosen) {
          sel.value = chosen.id;
          applyObserverProfile(chosen);
        }
      } catch (e) {
        console.warn('Failed to load observer profiles:', e);
      }
    }

    function updateSelectedLandmarkInfo(profile) {
      const infoEl = $('live-lm-info');
      const lmSel = $('live-landmark-select');
      const togBtn = $('btn-live-toggle-landmark');
      if (!profile || !lmSel) return;
      const lms = profile.landmarks || [];
      const lm = lms.find((l) => l.id === lmSel.value);
      if (togBtn) {
        togBtn.textContent = lm && lm.visible === false ? 'Show' : 'Hide';
      }
      if (!infoEl) return;
      if (!lm) {
        infoEl.textContent = '—';
        return;
      }
      const cos0 = Math.cos((profile.lat_deg * Math.PI) / 180);
      const dn = (lm.lat_deg - profile.lat_deg) * 111132.0;
      const de = (lm.lon_deg - profile.lon_deg) * 111320.0 * cos0;
      const distM = Math.hypot(de, dn);
      const azDeg = ((Math.atan2(de, dn) * 180) / Math.PI + 360) % 360;
      const errDeg = computeLandmarkErrorDeg(distM, 10.0);
      const distStr = distM < 1000 ? `${Math.round(distM)} m` : formatDistance(distM / 1000, state.unitProfile);
      const errStr = errDeg >= 1.0 ? ` (±${errDeg.toFixed(1)}°)` : '';
      infoEl.textContent = `${lm.lat_deg.toFixed(5)}°, ${lm.lon_deg.toFixed(5)}° · ${distStr} · Az ${azDeg.toFixed(1)}°${errStr}`;
    }

    function applyObserverProfile(profile) {
      if (!profile || !liveSky) return;
      try {
        localStorage.setItem('fs_live_profile_id', profile.id);
      } catch (_) {}
      const coords = $('live-profile-coords');
      if (coords) {
        coords.textContent = `${profile.lat_deg.toFixed(4)}°, ${profile.lon_deg.toFixed(4)}° · ${Math.round(profile.elevation_m)} m (${profile.elevation_datum})`;
      }
      const lmSel = $('live-landmark-select');
      if (lmSel) {
        lmSel.innerHTML = '';
        const lms = profile.landmarks || [];
        if (lms.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'No landmarks in profile';
          lmSel.appendChild(opt);
        } else {
          for (const lm of lms) {
            const opt = document.createElement('option');
            opt.value = lm.id;
            opt.textContent = lm.visible === false ? `[Hidden] ${lm.name}` : lm.name;
            lmSel.appendChild(opt);
          }
        }
        updateSelectedLandmarkInfo(profile);
      }
      liveSky.setObserverProfile(profile);
    }

    function setAppMode(mode) {
      const isLive = mode === 'live';
      state.appMode = isLive ? 'live' : 'historical';
      if ($('live-sky-controls')) $('live-sky-controls').hidden = !isLive;
      if ($('historical-controls')) $('historical-controls').hidden = isLive;
      if ($('timeline-bar')) $('timeline-bar').hidden = isLive && !liveSky.prefs.historicalOverlay;
      if ($('btn-mode-live')) $('btn-mode-live').classList.toggle('tm-btn--primary', isLive);
      if ($('btn-mode-historical')) $('btn-mode-historical').classList.toggle('tm-btn--primary', !isLive);
      if ($('live-inspector-panel') && !isLive) $('live-inspector-panel').hidden = true;

      // Isolate historical #world visibility unless Historical Overlay is explicitly enabled
      worldEl.object3D.visible = !isLive || liveSky.prefs.historicalOverlay;
      liveSky.setActive(isLive);
      if (vrPanels) {
        if (vrPanels.panels?.nav) {
          vrPanels.panels.nav.mesh.visible = !isLive || liveSky.prefs.historicalOverlay;
        }
        vrPanels.markDirty();
      }

      if (isLive) {
        if (!sceneEl.is('vr-mode')) {
          scene.setLiveSkyCameraMode(true);
        }
      } else {
        scene.setLiveSkyCameraMode(false);
        setSimulatedPassthrough(false);
        scene.setCameraPreset('fountain', state.radiusKm);
      }
    }

    function setSimulatedPassthrough(enabled) {
      const on = Boolean(enabled);
      document.body.classList.toggle('fs-sim-passthrough', on);
      if (sceneEl.renderer) {
        sceneEl.renderer.setClearColor(0x02050b, on ? 0.0 : 1.0);
      }
      if (on) {
        sceneEl.removeAttribute('background');
      } else {
        sceneEl.setAttribute('background', 'color: #02050b');
      }
      if (liveSky) liveSky.setPassthroughVisuals(on, on);
      if ($('btn-sim-passthrough')) {
        $('btn-sim-passthrough').classList.toggle('tm-btn--primary', on);
      }
    }

    async function enterLiveArSession() {
      if (!navigator.xr || !xrCapabilities.immersiveAr) return;
      try {
        setAppMode('live');
        if (sceneEl.renderer) {
          sceneEl.renderer.setClearColor(0x000000, 0.0);
          if (sceneEl.renderer.xr && typeof sceneEl.renderer.xr.setFoveation === 'function') {
            sceneEl.renderer.xr.setFoveation(0);
          }
        }
        sceneEl.removeAttribute('background');
        liveSky.setPassthroughVisuals(true, false);

        if (typeof sceneEl.enterAR === 'function') {
          await sceneEl.enterAR();
        } else {
          const session = await navigator.xr.requestSession('immersive-ar', {
            optionalFeatures: ['unbounded', 'local-floor', 'hand-tracking'],
          });
          activeArSession = session;
          if (sceneEl.renderer) {
            await sceneEl.renderer.xr.setSession(session);
          }
          if (vrControls) vrControls.onEnterVr();
          session.addEventListener('end', () => {
            activeArSession = null;
            if (vrControls) vrControls.onExitVr();
          });
        }

        const refSpace = sceneEl.renderer?.xr?.getReferenceSpace?.();
        if (refSpace) {
          refSpace.addEventListener('reset', (ev) => {
            const ori = ev && ev.transform && ev.transform.orientation;
            if (ori && window.THREE) {
              const q = new window.THREE.Quaternion(ori.x, ori.y, ori.z, ori.w);
              const euler = new window.THREE.Euler().setFromQuaternion(q, 'YXZ');
              const deltaYawDeg = (euler.y * 180) / Math.PI;
              liveSky.compensateReferenceSpaceReset(deltaYawDeg);
              if (vrControls && typeof vrControls._showHudToast === 'function') {
                vrControls._showHudToast(
                  `Recenter auto-fixed (${deltaYawDeg >= 0 ? '+' : ''}${deltaYawDeg.toFixed(1)}°)`,
                  '#34d399',
                  2400
                );
              }
            } else {
              liveSky.flagReferenceSpaceReset();
              if (vrControls && typeof vrControls._showHudToast === 'function') {
                vrControls._showHudToast('Quest Recentered — Trim Yaw (L-Stick)', '#fbbf24', 3200);
              }
            }
          });
        }
        sceneEl.addEventListener(
          'exit-vr',
          () => {
            liveSky.setPassthroughVisuals(false, false);
            if (sceneEl.renderer) {
              sceneEl.renderer.setClearColor(0x02050b, 1.0);
              sceneEl.setAttribute('background', 'color: #02050b');
            }
          },
          { once: true },
        );
      } catch (err) {
        console.warn('immersive-ar session entry failed:', err);
        liveSky.setPassthroughVisuals(false, false);
        if (sceneEl.renderer) {
          sceneEl.renderer.setClearColor(0x02050b, 1.0);
          sceneEl.setAttribute('background', 'color: #02050b');
        }
      }
    }

    // Bind Live Sky UI events
    if ($('btn-mode-historical')) $('btn-mode-historical').addEventListener('click', () => setAppMode('historical'));
    if ($('btn-mode-live')) $('btn-mode-live').addEventListener('click', () => setAppMode('live'));
    if ($('live-profile-select')) {
      $('live-profile-select').addEventListener('change', (e) => {
        const p = observerProfiles.find((x) => x.id === e.target.value);
        if (p) applyObserverProfile(p);
      });
    }
    function parseLocalMapCoords(txt) {
      if (!txt) return null;
      const qm = txt.match(/[?&]lat=(-?\d+\.\d+)&lon=(-?\d+\.\d+)/i);
      if (qm) return [Number(qm[1]), Number(qm[2])];
      const hm = txt.match(/#map=\d+(?:\.\d+)?\/(-?\d+\.\d+)\/(-?\d+\.\d+)/i);
      if (hm) return [Number(hm[1]), Number(hm[2])];
      const am = txt.match(/\/@(-?\d+\.\d+),(-?\d+\.\d+)/);
      if (am) return [Number(am[1]), Number(am[2])];
      const pm = txt.match(/^\s*(-?\d+\.\d+)\s*[,;\s]\s*(-?\d+\.\d+)\s*$/);
      if (pm) return [Number(pm[1]), Number(pm[2])];
      return null;
    }

    let editingProfileId = null;

    if ($('btn-live-manual-profile') && $('live-manual-form')) {
      $('btn-live-manual-profile').addEventListener('click', () => {
        const form = $('live-manual-form');
        if (!form.hidden && editingProfileId === null) {
          form.hidden = true;
          return;
        }
        editingProfileId = null;
        form.hidden = false;
        $('live-man-name').value = '';
        if ($('live-man-coords')) $('live-man-coords').value = '';
        if (liveSky.activeProfile) {
          $('live-man-lat').value = liveSky.activeProfile.lat_deg.toFixed(6);
          $('live-man-lon').value = liveSky.activeProfile.lon_deg.toFixed(6);
          $('live-man-elev').value = Math.round(liveSky.activeProfile.elevation_m || 0);
          $('live-man-agl').value = (liveSky.activeProfile.height_above_ground_m || 1.7).toFixed(1);
        }
        $('live-man-name')?.focus();
      });
      $('btn-live-edit-profile')?.addEventListener('click', () => {
        const prof = liveSky.activeProfile;
        if (!prof) return;
        const form = $('live-manual-form');
        if (!form.hidden && editingProfileId === prof.id) {
          form.hidden = true;
          editingProfileId = null;
          return;
        }
        editingProfileId = prof.id;
        form.hidden = false;
        $('live-man-name').value = prof.name || '';
        if ($('live-man-coords')) $('live-man-coords').value = '';
        $('live-man-lat').value = prof.lat_deg.toFixed(6);
        $('live-man-lon').value = prof.lon_deg.toFixed(6);
        $('live-man-elev').value = Math.round(prof.elevation_m || 0);
        $('live-man-agl').value = (prof.height_above_ground_m || 1.7).toFixed(1);
        $('live-man-name')?.focus();
      });
      $('btn-live-del-profile')?.addEventListener('click', async () => {
        const prof = liveSky.activeProfile;
        if (!prof) return;
        if (!confirm(`Delete observer profile "${prof.name}"?`)) return;
        const r = await fetch(`/api/v1/observer-profiles/${encodeURIComponent(prof.id)}`, {
          method: 'DELETE',
        });
        if (r.ok) {
          localStorage.removeItem('fs_live_profile_id');
          await loadObserverProfiles();
        }
      });
      $('btn-live-man-cancel').addEventListener('click', () => {
        editingProfileId = null;
        $('live-manual-form').hidden = true;
      });
      if ($('live-man-coords')) {
        let manResolveTimer = null;
        $('live-man-coords').addEventListener('input', () => {
          const txt = ($('live-man-coords').value || '').trim();
          if (manResolveTimer) clearTimeout(manResolveTimer);
          manResolveTimer = setTimeout(async () => {
            const local = parseLocalMapCoords(txt);
            if (local) {
              $('live-man-lat').value = local[0].toFixed(6);
              $('live-man-lon').value = local[1].toFixed(6);
              return;
            }
            if (txt.startsWith('http://') || txt.startsWith('https://')) {
              try {
                const r = await fetch('/api/v1/live/resolve-link', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ input: txt }),
                });
                const j = await r.json();
                if (r.ok && j.ok) {
                  $('live-man-lat').value = Number(j.lat_deg).toFixed(6);
                  $('live-man-lon').value = Number(j.lon_deg).toFixed(6);
                }
              } catch (_) {}
            }
          }, 200);
        });
      }
      $('btn-live-man-save').addEventListener('click', async () => {
        const name = ($('live-man-name').value || '').trim() || 'Custom Observer';
        const lat = Number($('live-man-lat').value);
        const lon = Number($('live-man-lon').value);
        const elev = Number($('live-man-elev').value || 0);
        const agl = Number($('live-man-agl').value || 1.7);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
          alert('Enter valid WGS84 coordinates: Lat [-90, 90], Lon [-180, 180].');
          return;
        }
        const existing = editingProfileId ? observerProfiles.find((p) => p.id === editingProfileId) : null;
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'custom';
        const prof = existing
          ? {
              ...existing,
              name,
              lat_deg: lat,
              lon_deg: lon,
              elevation_m: Number.isFinite(elev) ? elev : existing.elevation_m,
              height_above_ground_m: Number.isFinite(agl) ? Math.max(0, agl) : existing.height_above_ground_m,
            }
          : {
              id: `manual-${slug}-${Date.now().toString(36).slice(-4)}`,
              name,
              lat_deg: lat,
              lon_deg: lon,
              elevation_m: Number.isFinite(elev) ? elev : 0,
              elevation_datum: 'MSL_ORTHOMETRIC',
              height_above_ground_m: Number.isFinite(agl) ? Math.max(0, agl) : 1.7,
              default_heading_deg: 0.0,
              landmarks: [],
              source: 'manual',
            };
        const r = await fetch('/api/v1/observer-profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(prof),
        });
        if (r.ok) {
          editingProfileId = null;
          $('live-manual-form').hidden = true;
          $('live-man-name').value = '';
          if ($('live-man-coords')) $('live-man-coords').value = '';
          await loadObserverProfiles(prof.id);
        } else {
          const err = await r.text();
          alert(`Could not save profile: ${err}`);
        }
      });
    }
    if ($('btn-live-phone-gps')) {
      $('btn-live-phone-gps').addEventListener('click', () => {
        if (!navigator.geolocation) {
          alert('Browser Geolocation API is unavailable on this device.');
          return;
        }
        navigator.geolocation.getCurrentPosition(
          async (pos) => {
            const prof = {
              id: `gps-${Date.now()}`,
              name: `Device GPS (${pos.coords.latitude.toFixed(3)}, ${pos.coords.longitude.toFixed(3)})`,
              lat_deg: pos.coords.latitude,
              lon_deg: pos.coords.longitude,
              elevation_m: pos.coords.altitude != null ? pos.coords.altitude : 100.0,
              elevation_datum: pos.coords.altitude != null ? 'WGS84_ELLIPSOIDAL' : 'MSL_ORTHOMETRIC',
              height_above_ground_m: 1.7,
              default_heading_deg: pos.coords.heading != null ? pos.coords.heading : null,
              landmarks: [],
              source: 'phone_gps',
            };
            const r = await fetch('/api/v1/observer-profiles', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(prof),
            });
            if (r.ok) await loadObserverProfiles(prof.id);
          },
          (err) => alert(`Geolocation denied or unavailable: ${err.message}`),
          { enableHighAccuracy: true, timeout: 10000 },
        );
      });
    }
    if ($('btn-live-from-airport')) {
      $('btn-live-from-airport').addEventListener('click', async () => {
        if (!state.airport) return;
        const ap = state.airport;
        const prof = {
          id: `apt-${(ap.icao_code || ap.ident).toLowerCase()}`,
          name: `${ap.icao_code || ap.ident} ${ap.name}`,
          lat_deg: ap.latitude_deg,
          lon_deg: ap.longitude_deg,
          elevation_m: (ap.elevation_ft || 0) * FEET_TO_METERS,
          elevation_datum: 'MSL_ORTHOMETRIC',
          height_above_ground_m: 5.0,
          default_heading_deg: 0.0,
          landmarks: [],
          source: 'airport',
        };
        const r = await fetch('/api/v1/observer-profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(prof),
        });
        if (r.ok) await loadObserverProfiles(prof.id);
      });
    }
    if ($('btn-live-export-profiles')) {
      $('btn-live-export-profiles').addEventListener('click', () => {
        window.open('/api/v1/observer-profiles/export', '_blank');
      });
    }
    if ($('btn-live-import-profiles') && $('live-import-file')) {
      $('btn-live-import-profiles').addEventListener('click', () => $('live-import-file').click());
      $('live-import-file').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const profiles = Array.isArray(parsed) ? parsed : parsed.profiles || [];
          await fetch('/api/v1/observer-profiles/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profiles }),
          });
          await loadObserverProfiles();
        } catch (err) {
          alert(`Profile import failed: ${err.message}`);
        }
      });
    }
    if ($('live-provider-select')) {
      $('live-provider-select').addEventListener('change', async (e) => {
        const p = liveSky.activeProfile;
        await fetch('/api/v1/live/provider', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider_id: e.target.value,
            lat: p?.lat_deg,
            lon: p?.lon_deg,
            alt_m: p ? p.elevation_m + p.height_above_ground_m : 249.0,
            radius_km: liveSky.prefs.radiusKm,
          }),
        });
        if (liveSky.active) liveSky.connectStream();
      });
    }
    if ($('live-radius-select')) {
      $('live-radius-select').addEventListener('change', (e) => {
        liveSky.prefs.radiusKm = Number(e.target.value) || 100;
        if (liveSky.active) liveSky.connectStream();
      });
    }
    if ($('btn-live-calibrate')) {
      $('btn-live-calibrate').addEventListener('click', async () => {
        const prof = liveSky.activeProfile;
        const lmId = $('live-landmark-select')?.value;
        const lm = prof?.landmarks?.find((l) => l.id === lmId);
        if (!prof || !lm) return;
        const dir = new window.THREE.Vector3(0, 0, -1);
        camEl.object3D.getWorldDirection(dir);
        const r = await fetch('/api/v1/live/calibrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            observer: prof,
            landmark: lm,
            xr_ray_dir: [dir.x, dir.y, dir.z],
          }),
        });
        if (r.ok) {
          const cal = await r.json();
          liveSky.setCalibration(cal.yaw_offset_deg, {
            landmarkName: lm.name,
            estimatedAccuracyDeg: cal.estimated_accuracy_deg,
          });
        }
      });
    }
    if ($('btn-live-add-landmark') && $('live-landmark-form')) {
      const lmForm = $('live-landmark-form');
      const lmCoords = $('live-lm-coords');
      const lmMsg = $('live-lm-resolve-msg');
      const lmLat = $('live-lm-lat');
      const lmLon = $('live-lm-lon');
      let resolveTimer = null;

      async function resolveLandmarkInput(val) {
        const txt = (val || '').trim();
        if (!txt) return;
        const local = parseLocalMapCoords(txt);
        if (local) {
          lmLat.value = local[0].toFixed(6);
          lmLon.value = local[1].toFixed(6);
          if (lmMsg) {
            lmMsg.hidden = false;
            lmMsg.textContent = `Parsed: ${lmLat.value}, ${lmLon.value}`;
          }
          return;
        }
        if (txt.startsWith('http://') || txt.startsWith('https://')) {
          if (lmMsg) {
            lmMsg.hidden = false;
            lmMsg.textContent = 'Resolving map link…';
          }
          try {
            const r = await fetch('/api/v1/live/resolve-link', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ input: txt }),
            });
            const j = await r.json();
            if (r.ok && j.ok) {
              lmLat.value = Number(j.lat_deg).toFixed(6);
              lmLon.value = Number(j.lon_deg).toFixed(6);
              if (lmMsg) lmMsg.textContent = `Resolved: ${lmLat.value}, ${lmLon.value}`;
            } else if (lmMsg) {
              lmMsg.textContent = j.error || 'Could not parse link';
            }
          } catch (err) {
            if (lmMsg) lmMsg.textContent = `Resolve failed: ${err.message}`;
          }
        }
      }

      $('btn-live-add-landmark').addEventListener('click', () => {
        lmForm.hidden = !lmForm.hidden;
        if (!lmForm.hidden && liveSky.activeProfile) {
          if (lmMsg) lmMsg.hidden = true;
          if ($('live-lm-elev') && !$('live-lm-elev').value) {
            $('live-lm-elev').value = String(Math.round(liveSky.activeProfile.elevation_m || 250));
          }
          lmCoords?.focus();
        }
      });
      $('btn-live-lm-cancel')?.addEventListener('click', () => {
        lmForm.hidden = true;
      });
      lmCoords?.addEventListener('input', () => {
        if (resolveTimer) clearTimeout(resolveTimer);
        resolveTimer = setTimeout(() => resolveLandmarkInput(lmCoords.value), 200);
      });
      $('btn-live-lm-save')?.addEventListener('click', async () => {
        const prof = liveSky.activeProfile;
        if (!prof) return;
        if ((!lmLat.value || !lmLon.value) && lmCoords?.value) {
          await resolveLandmarkInput(lmCoords.value);
        }
        const lat = Number(lmLat.value);
        const lon = Number(lmLon.value);
        const name = ($('live-lm-name')?.value || '').trim() || `Point (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
        const elev = Number($('live-lm-elev')?.value || prof.elevation_m || 0);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
          alert('Paste a Google Maps link or enter valid latitude (-90..90) and longitude (-180..180).');
          return;
        }
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'lm';
        const newLm = {
          id: `lm-${slug}-${Date.now().toString(36).slice(-4)}`,
          name,
          lat_deg: lat,
          lon_deg: lon,
          elevation_m: Number.isFinite(elev) ? elev : 0,
          visible: true,
        };
        const updated = {
          ...prof,
          landmarks: [...(prof.landmarks || []), newLm],
        };
        const r = await fetch('/api/v1/observer-profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        });
        if (r.ok) {
          lmForm.hidden = true;
          if ($('live-lm-name')) $('live-lm-name').value = '';
          if (lmCoords) lmCoords.value = '';
          lmLat.value = '';
          lmLon.value = '';
          await loadObserverProfiles(prof.id);
          if ($('live-landmark-select')) $('live-landmark-select').value = newLm.id;
        } else {
          alert(`Failed to save landmark: ${await r.text()}`);
        }
      });
      $('live-landmark-select')?.addEventListener('change', () => {
        updateSelectedLandmarkInfo(liveSky.activeProfile);
      });
      $('btn-live-toggle-landmark')?.addEventListener('click', async () => {
        const prof = liveSky.activeProfile;
        const lmId = $('live-landmark-select')?.value;
        if (!prof || !lmId) return;
        const nextLms = (prof.landmarks || []).map((l) =>
          l.id === lmId ? { ...l, visible: l.visible === false ? true : false } : l
        );
        const updated = { ...prof, landmarks: nextLms };
        const r = await fetch('/api/v1/observer-profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        });
        if (r.ok) {
          await loadObserverProfiles(prof.id);
          if ($('live-landmark-select')) {
            $('live-landmark-select').value = lmId;
            $('live-landmark-select').dispatchEvent(new Event('change'));
          }
        }
      });
      $('btn-live-del-landmark')?.addEventListener('click', async () => {
        const prof = liveSky.activeProfile;
        const lmId = $('live-landmark-select')?.value;
        if (!prof || !lmId) return;
        const nextLms = (prof.landmarks || []).filter((l) => l.id !== lmId);
        if (nextLms.length === (prof.landmarks || []).length) return;
        const updated = { ...prof, landmarks: nextLms };
        const r = await fetch('/api/v1/observer-profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        });
        if (r.ok) {
          await loadObserverProfiles(prof.id);
        }
      });
    }
    if ($('btn-live-yaw-minus')) $('btn-live-yaw-minus').addEventListener('click', () => liveSky.adjustFineYaw(-0.5));
    if ($('btn-live-yaw-plus')) $('btn-live-yaw-plus').addEventListener('click', () => liveSky.adjustFineYaw(0.5));
    if ($('btn-live-yaw-flip')) $('btn-live-yaw-flip').addEventListener('click', () => liveSky.adjustFineYaw(180));
    if ($('btn-enter-ar')) $('btn-enter-ar').addEventListener('click', enterLiveArSession);
    if ($('btn-floating-ar')) $('btn-floating-ar').addEventListener('click', enterLiveArSession);
    if ($('btn-sim-passthrough')) {
      $('btn-sim-passthrough').addEventListener('click', () => {
        setSimulatedPassthrough(!liveSky.simulatedPassthrough);
      });
    }
    if ($('live-marker-size')) {
      $('live-marker-size').addEventListener('input', (e) => {
        liveSky.prefs.markerScale = Number(e.target.value);
        if ($('live-marker-size-val')) $('live-marker-size-val').textContent = `${liveSky.prefs.markerScale.toFixed(1)}×`;
      });
    }
    if ($('live-brightness')) {
      $('live-brightness').addEventListener('input', (e) => {
        liveSky.prefs.brightness = Number(e.target.value);
        if ($('live-brightness-val')) $('live-brightness-val').textContent = `${liveSky.prefs.brightness.toFixed(1)}×`;
      });
    }
    if ($('live-labels-toggle')) {
      $('live-labels-toggle').addEventListener('change', (e) => {
        liveSky.prefs.showLabels = e.target.checked;
      });
    }
    if ($('live-approach-toggle')) {
      $('live-approach-toggle').addEventListener('change', (e) => {
        liveSky.prefs.approachOnly = e.target.checked;
      });
    }
    if ($('btn-live-pick-approach')) {
      $('btn-live-pick-approach').addEventListener('click', () => {
        liveSky.selectNearestApproaching();
      });
    }
    if ($('live-trails-toggle')) {
      $('live-trails-toggle').addEventListener('change', (e) => {
        liveSky.prefs.showTrails = e.target.checked;
      });
    }
    if ($('live-apt-beacon-toggle')) {
      $('live-apt-beacon-toggle').addEventListener('change', (e) => {
        liveSky.prefs.showNearestAirport = e.target.checked;
      });
    }
    if ($('live-hist-overlay-toggle')) {
      $('live-hist-overlay-toggle').addEventListener('change', (e) => {
        liveSky.prefs.historicalOverlay = e.target.checked;
        if ($('live-hist-opacity-row')) $('live-hist-opacity-row').hidden = !e.target.checked;
        if (liveSky.active) {
          worldEl.object3D.visible = e.target.checked;
          if ($('timeline-bar')) $('timeline-bar').hidden = !e.target.checked;
          scene.setTemporalParams({ intensity: e.target.checked ? liveSky.prefs.historicalOpacity : state.intensity });
        }
      });
    }
    if ($('live-hist-opacity')) {
      $('live-hist-opacity').addEventListener('input', (e) => {
        liveSky.prefs.historicalOpacity = Number(e.target.value);
        if ($('live-hist-opacity-val')) {
          $('live-hist-opacity-val').textContent = `${Math.round(liveSky.prefs.historicalOpacity * 100)}%`;
        }
        if (liveSky.active && liveSky.prefs.historicalOverlay) {
          scene.setTemporalParams({ intensity: liveSky.prefs.historicalOpacity });
        }
      });
    }
    if ($('btn-clear-live-selection')) {
      $('btn-clear-live-selection').addEventListener('click', () => liveSky.selectAircraft(null));
    }

    // Quest Media Sync (deduplicated upload of AR/VR screenshots & videos to /api/v1/captures)
    if ($('btn-live-sync-photos') && $('live-sync-input')) {
      const syncBtn = $('btn-live-sync-photos');
      const syncInput = $('live-sync-input');
      const syncStatus = $('live-sync-status');

      async function sha256Hex(arrayBuffer) {
        if (!window.crypto || !window.crypto.subtle) return '';
        const digest = await window.crypto.subtle.digest('SHA-256', arrayBuffer);
        return Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      }

      syncBtn.addEventListener('click', () => {
        syncInput.value = '';
        syncInput.click();
      });

      syncInput.addEventListener('change', async () => {
        const files = Array.from(syncInput.files || []);
        if (!files.length) return;
        syncBtn.disabled = true;
        if (syncStatus) syncStatus.textContent = `Checking ${files.length} file(s) against server…`;

        try {
          const existingResp = await fetch('/api/v1/captures');
          const existing = existingResp.ok ? await existingResp.json() : { hashes: [], names: [] };
          const knownHashes = new Set(existing.hashes || []);
          const knownNameSizes = new Set(
            (existing.names || []).map((n) => `${n.name}::${n.bytes}`)
          );

          let uploaded = 0;
          let skipped = 0;
          let failed = 0;

          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            if (knownNameSizes.has(`${f.name}::${f.size}`)) {
              skipped++;
              if (syncStatus) {
                syncStatus.textContent = `[${i + 1}/${files.length}] Skipped (exists): ${f.name.slice(0, 24)}`;
              }
              continue;
            }
            const buf = await f.arrayBuffer();
            const hash = await sha256Hex(buf);
            if (hash && knownHashes.has(hash)) {
              skipped++;
              if (syncStatus) {
                syncStatus.textContent = `[${i + 1}/${files.length}] Skipped (same content): ${f.name.slice(0, 20)}`;
              }
              continue;
            }
            if (syncStatus) {
              syncStatus.textContent = `Uploading ${i + 1}/${files.length}: ${f.name.slice(0, 24)}…`;
            }
            const qs = new URLSearchParams({
              label: 'quest',
              name: f.name,
              ...(hash ? { sha256: hash } : {}),
            });
            const r = await fetch(`/api/v1/captures?${qs.toString()}`, {
              method: 'POST',
              headers: { 'Content-Type': f.type || 'application/octet-stream' },
              body: buf,
            });
            if (r.ok) {
              const res = await r.json();
              if (res.skipped) skipped++;
              else uploaded++;
              if (hash) knownHashes.add(hash);
              knownNameSizes.add(`${f.name}::${f.size}`);
            } else {
              failed++;
            }
          }

          if (syncStatus) {
            syncStatus.textContent = `Done: ${uploaded} uploaded, ${skipped} skipped${failed ? `, ${failed} failed` : ''}`;
          }
        } catch (err) {
          if (syncStatus) syncStatus.textContent = `Sync error: ${String(err).slice(0, 40)}`;
        } finally {
          syncBtn.disabled = false;
        }
      });
    }

    // Desktop click picking for Live Sky aircraft reticles
    sceneEl.canvas?.addEventListener('click', (ev) => {
      if (!liveSky || !liveSky.active) return;
      const rect = sceneEl.canvas.getBoundingClientRect();
      const ndc = new window.THREE.Vector2(
        ((ev.clientX - rect.left) / rect.width) * 2 - 1,
        -((ev.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const rc = new window.THREE.Raycaster();
      const camObj = camEl.getObject3D('camera');
      if (!camObj) return;
      rc.setFromCamera(ndc, camObj);
      const hit = liveSky.pickWithRay(rc);
      if (hit) liveSky.selectAircraft(hit.icao);
    });

    // Probe WebXR VR & AR capabilities asynchronously
    detectWebXrCapabilities().then((caps) => {
      xrCapabilities = caps;
      const capEl = $('live-xr-cap');
      const arBtn = $('btn-enter-ar');
      const floatAr = $('btn-floating-ar');
      if (capEl) {
        capEl.textContent = caps.immersiveAr
          ? 'AR Passthrough Ready'
          : caps.immersiveVr
            ? 'VR Only (No AR)'
            : 'Desktop / No XR';
      }
      if (arBtn) arBtn.disabled = !caps.immersiveAr;
      if (floatAr) floatAr.hidden = !caps.immersiveAr;
    });

    loadObserverProfiles();

    window.AFRAME.registerComponent('fs-tick', {
      tick: function (_time, dtMs) {
        if (!scene) return;
        try {
          scene.tick(dtMs);
        } catch (err) {
          console.error('[fs-tick scene]', err);
        }
        try {
          if (liveSky && liveSky.active) {
            if (!liveHeadPos) liveHeadPos = new window.THREE.Vector3();
            const renderer = sceneEl.renderer;
            const headCam =
              renderer && renderer.xr && renderer.xr.isPresenting
                ? renderer.xr.getCamera()
                : camEl.getObject3D('camera') || camEl.object3D;
            headCam.getWorldPosition(liveHeadPos);
            liveSky.tick(liveHeadPos);
          }
        } catch (err) {
          console.error('[fs-tick liveSky]', err);
        }
        try {
          if (vrControls) vrControls.tick(dtMs);
        } catch (err) {
          console.error('[fs-tick vrControls]', err);
        }

        if (state.playing && !state.staticMode && state.dataset) {
          const { startMs, endMs } = getWindowBoundsMs();
          const spanSec = Math.max(1, (endMs - startMs) / 1000);
          state.playheadSec += (dtMs * 0.001) * state.playbackSpeed;
          if (state.playheadSec > spanSec) {
            state.playheadSec = 0;
          }
          scene.setTemporalParams({ playheadSec: state.playheadSec });
          updateClockAndScrubber();
        }

        // M3.4: Reduce telemetry redraw cadence to 500ms and ONLY redraw `info`
        // (plus `ctrl` if actively playing) to avoid 4x/sec 13MB CanvasTexture stalls on Quest 3!
        statsAccum += dtMs;
        if (statsAccum >= 500) {
          statsAccum = 0;
          scene.evaluateAdaptiveQuality();
          updateStatsPanel();
          if (vrPanels && vrPanels.root.visible) {
            vrPanels.markPanelDirty('info');
            if (state.playing && !state.staticMode) {
              vrPanels.markPanelDirty('ctrl');
            }
            vrPanels.update();
          }
        }
      },
    });
    worldEl.setAttribute('fs-tick', '');

    bindUiEvents();
    applyUnitProfileToUi(null);

    window.__FS_APP__ = {
      state,
      scene,
      vrPanels,
      vrControls,
      vrActions,
      liveSky,
      setAppMode,
      setSimulatedPassthrough,
      enterLiveArSession,
      loadObserverProfiles,
      selectAirport,
      loadRegionalTracks,
      loadNearbyAirports,
      setUnitProfile,
      handleSelectSegment,
      handleSelectNearbyAirport,
      clearSelection: () => {
        clearSelection();
        if (liveSky) liveSky.selectAircraft(null);
        if (vrPanels) {
          vrPanels.markDirty();
          vrPanels.update();
        }
      },
      clearSelectedNearbyAirport,
      flagSelectedForInvestigation,
      listInvestigations,
      setConfig: async (cfg) => {
        if (cfg.radiusKm != null) {
          state.radiusKm = cfg.radiusKm;
          $('radius-select').value = String(cfg.radiusKm);
        }
        if (cfg.nearbyMode != null) {
          state.nearbyMode = cfg.nearbyMode;
          $('nearby-select').value = cfg.nearbyMode;
        }
        if (cfg.windowStartHour != null) {
          state.windowStartHour = cfg.windowStartHour;
          $('window-start-slider').value = String(cfg.windowStartHour);
          $('window-start-val').textContent = `${String(cfg.windowStartHour).padStart(2, '0')}:00`;
        }
        if (cfg.windowWidthSec != null) {
          state.windowWidthSec = cfg.windowWidthSec;
          $('window-width-select').value = String(cfg.windowWidthSec);
        }
        if (cfg.trailStyle != null) {
          state.trailStyle = cfg.trailStyle;
          $('style-select').value = cfg.trailStyle;
          scene.trailStyle = cfg.trailStyle;
        }
        if (cfg.trailWidthKm != null) {
          state.trailWidthKm = cfg.trailWidthKm;
          $('width-slider').value = String(cfg.trailWidthKm);
          $('width-val').textContent = formatTrailWidth(cfg.trailWidthKm, state.unitProfile);
          scene.setTrailWidth(cfg.trailWidthKm);
        }
        if (cfg.unitProfile != null) {
          setUnitProfile(cfg.unitProfile);
        }
        if (cfg.geoMode != null) {
          scene.setGeoMode(cfg.geoMode);
          state.contextVisible = cfg.geoMode !== 'off';
          if ($('geo-mode-select')) $('geo-mode-select').value = cfg.geoMode;
        } else if (cfg.contextVisible != null) {
          state.contextVisible = cfg.contextVisible;
          scene.setGeoMode(cfg.contextVisible ? 'auto' : 'off');
          if ($('geo-mode-select')) $('geo-mode-select').value = cfg.contextVisible ? 'auto' : 'off';
        }
        if (cfg.flowMode != null && FLOW_MODES.includes(cfg.flowMode)) {
          state.flowMode = cfg.flowMode;
          if ($('flow-mode-select')) $('flow-mode-select').value = cfg.flowMode;
        }
        if (cfg.airport) {
          await selectAirport(cfg.airport, true);
        } else if (cfg.reload) {
          await loadRegionalTracks();
        } else if (cfg.flowMode != null) {
          if (resolveEffectiveFlowMode() === 'individual') {
            scene.setFlowMode('individual');
            updateFlowBanner();
            if (!state.dataset) await loadRegionalTracks();
          } else {
            await syncFlowModeAndLoad(false);
          }
        } else if (cfg.trailStyle != null) {
          state.lastGpuStats = scene.setTrailStyle(cfg.trailStyle);
        }
        if (cfg.playing != null) {
          state.playing = cfg.playing;
          $('btn-play').textContent = state.playing ? 'Pause' : 'Play';
        }
        if (cfg.staticMode != null) {
          state.staticMode = cfg.staticMode;
          $('mode-select').value = state.staticMode ? 'static' : 'replay';
        }
        if (cfg.exposureSec != null) {
          state.exposureSec = cfg.exposureSec;
          $('exposure-slider').value = String(Math.round(cfg.exposureSec / 60));
          $('exposure-val').textContent = formatExposure(cfg.exposureSec);
        }
        if (cfg.playheadSec != null) {
          state.playheadSec = cfg.playheadSec;
        }
        if (cfg.colorMode != null) {
          state.colorMode = cfg.colorMode;
          $('color-select').value = String(cfg.colorMode);
        }
        if (cfg.intensity != null) {
          state.intensity = cfg.intensity;
          $('intensity-slider').value = String(cfg.intensity);
          $('intensity-val').textContent = `${cfg.intensity.toFixed(2)}×`;
        }
        if (cfg.verticalScale != null) {
          scene.setVerticalScale(cfg.verticalScale);
          $('vscale-slider').value = String(cfg.verticalScale);
          $('vscale-val').textContent = `${cfg.verticalScale.toFixed(2)}×`;
        }
        scene.setTemporalParams({
          playheadSec: state.playheadSec,
          exposureSec: state.exposureSec,
          gamma: state.gamma,
          staticMode: state.staticMode,
          intensity: state.intensity,
          colorMode: state.colorMode,
        });
        if (cfg.cameraPreset) {
          scene.setCameraPreset(cfg.cameraPreset, state.radiusKm);
        }
        updateClockAndScrubber();
        updateStatsPanel();
      },
      getMetrics: () => ({
        api: state.lastApiStats,
        gpu: state.lastGpuStats,
        render: scene.getRenderMetrics(),
        pointCount: state.dataset ? state.dataset.pointCount : 0,
        segmentCount: state.dataset ? state.dataset.segmentCount : 0,
      }),
    };

    try {
      const avail = await fetchAvailability();
      state.availability = avail.days || [];
      const sel = $('date-select');
      sel.innerHTML = '';
      for (const d of state.availability) {
        const opt = document.createElement('option');
        opt.value = d.day_utc;
        opt.textContent = `${d.day_utc} (${(d.point_count / 1e6).toFixed(1)}M)`;
        sel.appendChild(opt);
      }
      if (state.availability.length > 0) {
        state.dayUtc = state.availability[0].day_utc;
        sel.value = state.dayUtc;
      }
    } catch (err) {
      console.error('Availability error:', err);
    }

    // Optional URL query parameters for reproducible Live Sky / Passthrough testing
    const qParams = new URLSearchParams(window.location.search);
    if (qParams.get('mode') === 'live') {
      await loadObserverProfiles();
      setAppMode('live');
      if (qParams.get('passthrough') === '1') {
        setSimulatedPassthrough(true);
      }
      if (qParams.get('vr') === '1' && vrPanels) {
        state.vrPreview = true;
        vrPanels.setVisible(true);
      }
      await liveSky.fetchInitialSnapshot();
      liveSky.tick(camEl.object3D.position);
      return;
    }

    await selectAirport('EPKK', true);
  };

  if (sceneEl.hasLoaded) {
    initScene();
  } else {
    sceneEl.addEventListener('loaded', initScene, { once: true });
  }
}

boot();
