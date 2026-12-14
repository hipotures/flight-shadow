// Batched GPU WebGL renderer and desktop/WebXR-compatible camera controller for FlightShadow.
// Follows VRiemann's A-Frame + Three.js BufferGeometry + ShaderMaterial pattern.
// M3.1: Curved-Earth altitude separation, 4 trajectory rendering styles (lines, ribbons,
// streams, tubes), directional comet aircraft markers, toggleable curved geographic context,
// and world-space selected-flight callout sprite.

import { FEET_TO_METERS, LocalEnuFrame } from './geo.js';
import { GeoLayerManager } from './geo-layer.js';
import { FlowLayerManager } from './flow-layer.js';
import {
  buildParallelTransportFrames,
  computeStabilizedHeading,
  hasRenderableAltitude,
} from './track-math.js';
import { formatRadius } from './units.js';
import {
  HEAD_FRAGMENT_SHADER,
  HEAD_VERTEX_SHADER,
  RIBBON_FRAGMENT_SHADER,
  RIBBON_VERTEX_SHADER,
  ROUTE_FRAGMENT_SHADER,
  ROUTE_VERTEX_SHADER,
  TRAIL_FRAGMENT_SHADER,
  TRAIL_VERTEX_SHADER,
  TUBE_FRAGMENT_SHADER,
  TUBE_VERTEX_SHADER,
} from './shaders.js';

const MAX_ACTIVE_HEADS = 16384;
const CORNER_TEMPLATE = [
  [-1.0, -0.5],
  [-1.0, 0.5],
  [0.35, -0.5],
  [0.35, 0.5],
];

const LABEL_PREFS_STORAGE_KEY = 'fs.labels.v1';

function paintLabelCanvas(canvas, text, subtext, opts = {}) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (opts.pill) {
    ctx.fillStyle = opts.bg || 'rgba(7, 12, 22, 0.88)';
    ctx.strokeStyle = opts.border || 'rgba(251, 191, 36, 0.85)';
    ctx.lineWidth = opts.borderWidth || 3;
    const r = 12;
    const w = canvas.width - 8;
    const h = canvas.height - 8;
    ctx.beginPath();
    ctx.moveTo(4 + r, 4);
    ctx.arcTo(4 + w, 4, 4 + w, 4 + h, r);
    ctx.arcTo(4 + w, 4 + h, 4, 4 + h, r);
    ctx.arcTo(4, 4 + h, 4, 4, r);
    ctx.arcTo(4, 4, 4 + w, 4, r);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 ${opts.fontSize || 34}px "IBM Plex Mono", ui-monospace, monospace`;
  ctx.fillStyle = opts.color || '#fef08a';
  ctx.fillText(text, canvas.width / 2, subtext ? canvas.height * 0.36 : canvas.height * 0.5);

  if (subtext) {
    ctx.font = `500 ${opts.subSize || 22}px "IBM Plex Mono", ui-monospace, monospace`;
    ctx.fillStyle = opts.subColor || '#cbd5e1';
    ctx.fillText(subtext, canvas.width / 2, canvas.height * 0.72);
  }
}

/**
 * Observer-position-oriented plane billboard (replaces camera-quaternion THREE.Sprite
 * for airport/aircraft labels so turning the headset never causes peripheral rotation
 * or stereo eye mismatch).
 */
function makeLabelBillboard(THREE, text, subtext, opts = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = opts.width || 384;
  canvas.height = opts.height || 112;
  paintLabelCanvas(canvas, text, subtext, opts);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: opts.depthTest ?? true,
    toneMapped: false,
  });
  const aspect = canvas.width / canvas.height;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1 / aspect), mat);
  mesh.userData._canvas = canvas;
  mesh.userData._tex = tex;
  mesh.userData._aspect = aspect;
  mesh.userData._labelCategory = opts.category || 'airports';
  mesh.userData._angularSize = opts.angularSize || 0.056;
  mesh.userData._minWorldM = opts.minWorldM || 0.08;
  mesh.userData._maxWorldM = opts.maxWorldM || 0.32;
  mesh.userData._desktopScaleKm = opts.desktopScaleKm || 8.0;
  return mesh;
}

/**
 * Build a slender Radar Shadow segmented reticle (4 arc quadrants + cardinal ticks)
 * for nearby airport hover and selection states.
 */
function makeRadarReticle(THREE, colorHex, radiusKm, withTicks = false) {
  const pts = [];
  const arcSegs = 8;
  const gap = 0.24; // radians gap around each 90° cardinal axis
  for (let q = 0; q < 4; q++) {
    const startA = q * (Math.PI / 2) + gap;
    const endA = (q + 1) * (Math.PI / 2) - gap;
    for (let i = 0; i < arcSegs; i++) {
      const a0 = startA + ((endA - startA) * i) / arcSegs;
      const a1 = startA + ((endA - startA) * (i + 1)) / arcSegs;
      pts.push(
        Math.cos(a0) * radiusKm, 0, Math.sin(a0) * radiusKm,
        Math.cos(a1) * radiusKm, 0, Math.sin(a1) * radiusKm
      );
    }
  }
  if (withTicks) {
    const inner = radiusKm * 0.74;
    const outer = radiusKm * 1.24;
    for (let q = 0; q < 4; q++) {
      const a = q * (Math.PI / 2);
      const ca = Math.cos(a), sa = Math.sin(a);
      pts.push(ca * inner, 0, sa * inner, ca * outer, 0, sa * outer);
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const mat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: withTicks ? 0.96 : 0.86,
    depthWrite: false,
    toneMapped: false,
  });
  const lines = new THREE.LineSegments(geom, mat);
  lines.visible = false;
  return lines;
}

function makeLabelSprite(THREE, text, subtext, opts = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = opts.width || 384;
  canvas.height = opts.height || 112;
  paintLabelCanvas(canvas, text, subtext, opts);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: opts.depthTest ?? true,
    toneMapped: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.userData._canvas = canvas;
  sprite.userData._tex = tex;
  return sprite;
}

export class FlightShadowScene {
  constructor(sceneEl, worldEl, rigEl, camEl, onSelectSegment, onSelectAirport = null) {
    this.sceneEl = sceneEl;
    this.worldEl = worldEl;
    this.rigEl = rigEl;
    this.camEl = camEl;
    this.onSelectSegment = onSelectSegment;
    this.onSelectAirport = onSelectAirport;

    this.THREE = window.THREE;
    this.worldObj = worldEl.object3D;

    // Groups inside #world
    this.refGroup = new this.THREE.Group();
    this.refGroup.name = 'airport-reference';
    this.worldObj.add(this.refGroup);

    this.contextGroup = new this.THREE.Group();
    this.contextGroup.name = 'geographic-context';
    this.refGroup.add(this.contextGroup);

    this.geoLayer = new GeoLayerManager(this.THREE, this.refGroup);

    this.runwayGroup = new this.THREE.Group();
    this.runwayGroup.name = 'airport-runways';
    this.refGroup.add(this.runwayGroup);

    this.nearbyGroup = new this.THREE.Group();
    this.nearbyGroup.name = 'nearby-airports';
    this.refGroup.add(this.nearbyGroup);

    this.tracksGroup = new this.THREE.Group();
    this.tracksGroup.name = 'trajectories';
    this.worldObj.add(this.tracksGroup);

    // M4 multiresolution flow layer (Aggregated Streams, Traffic Corridors, 3D Vector Flow Field)
    this.flowLayer = new FlowLayerManager(this.THREE, this.worldObj);
    this.effectiveFlowMode = 'individual';

    // Minimal XR diagnostic calibration wireframe (toggled via VR Settings to isolate head tracking)
    this.diagnosticGroup = new this.THREE.Group();
    this.diagnosticGroup.name = 'xr-diagnostic';
    this.diagnosticGroup.visible = false;
    const diagBox = new this.THREE.LineSegments(
      new this.THREE.EdgesGeometry(new this.THREE.BoxGeometry(0.6, 0.6, 0.6)),
      new this.THREE.LineBasicMaterial({ color: 0x38bdf8, toneMapped: false })
    );
    diagBox.position.set(0, 1.35, -1.6);
    this.diagnosticGroup.add(diagBox);
    this.sceneEl.object3D.add(this.diagnosticGroup);
    this.diagnosticMode = false;

    // Current state
    this.frame = null; // LocalEnuFrame
    this.dataset = null;
    this.pointAltValid = null; // Uint8Array: 1 if valid 3D altitude or on_ground, 0 if missing airborne alt
    this.nearbyMarkers = []; // [{ item, code, localPos, labelMesh, isLarge, isMajor }]
    this.hoveredAirportCode = null;
    this.selectedAirportCode = null;
    this.airportHoverRing = null;
    this.airportSelectRing = null;
    this.contextLabels = []; // anchor + north billboards
    this.runwayLabels = [];  // runway designator billboards (subordinate to airport labels)
    // Float32Array [eastKm, altAboveSurfaceKm, southKm, surfaceCurvatureYKm] per point
    this.sceneCoords = null;
    this.trailMesh = null;
    this.routeMesh = null;
    this.selectedFullRouteSegment = null;
    this.selectedSegIdx = -1;
    this.selectionSprite = null;
    this.lastSelectedWorldPos = new this.THREE.Vector3();

    // Label visibility & size preferences (persisted)
    this.labelSettings = {
      global: true,
      airports: true,
      aircraft: true,
      runways: true,
      scale: 1.15, // User-adjustable label size multiplier (0.6 .. 1.8)
    };
    this._loadLabelSettings();

    // Render parameters
    this.verticalScale = 2.5;
    this.playheadSec = 3600;
    this.exposureSec = 3600;
    this.gamma = 1.6;
    this.staticMode = false;
    this.intensity = 1.15;
    this.colorMode = 0; // 0 = flow, 1 = altitude, 2 = age
    this.trailStyle = 'ribbons'; // User's requested style — NEVER overwritten by Auto quality!
    this.effectiveTrailStyle = 'ribbons';
    this.trailWidthKm = 0.34;
    this.unitProfile = 'metric';
    this._lastRefArgs = null;
    this.contextVisible = true;
    this.qualityPreset = 'auto';
    this.vertexStride = 1;
    this.adaptiveReduced = false;
    this.adaptiveReason = '';
    this.adaptiveStyleLevel = 0; // 0 = requested, 1 = step down tubes->ribbons, 2 = step down -> lines
    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;
    this.adaptiveCooldownUntilMs = 0;
    this.adaptiveTransitions = [];
    this.geometryRebuildCount = 0;
    this.animTimeSec = 0;
    this.lastBuildStats = { vertexCount: 0, indexCount: 0, gpuBytes: 0, buildMs: 0, style: 'ribbons' };
    this._tmpHeadWorld = new this.THREE.Vector3();
    this._tmpObjWorld = new this.THREE.Vector3();
    this._tmpParentQuat = new this.THREE.Quaternion();
    this._tmpWorldQuat = new this.THREE.Quaternion();
    this._tmpEuler = new this.THREE.Euler(0, 0, 0, 'YXZ');
    this._tmpDir = [0, 0, -1];

    // Desktop orbit camera state
    this.orbitTarget = new this.THREE.Vector3(0, 1.5, 0);
    this.orbitYaw = 0.55;
    this.orbitPitch = 0.48;
    this.orbitDist = 52; // km
    this.liveSkyMode = false;
    this.liveCamYaw = 0.0; // radians clockwise from North (-Z)
    this.liveCamPitch = 0.22; // radians above horizon (+up)
    this.spatialScale = 1.0;
    this.keys = new Set();

    // Pre-allocated directional luminous comet head markers (single GPU draw call)
    this._initHeads();
    this._initDesktopControls();

    // Rolling frame time stats (180 frames for p50/p95/p99/max/long-frame diagnostics)
    this.frameTimes = [];
    this.longFrameCount = 0;
    this.lastFrameTs = performance.now();
    this.lastPipelineStats = { decodeMs: 0, transformMs: 0, buildMs: 0, uploadMs: 0, disposeMs: 0 };
    this._pickRaycaster = new this.THREE.Raycaster();
    this._pickVecA = new this.THREE.Vector3();
    this._pickVecB = new this.THREE.Vector3();
    this._labelFrameCounter = 0;
  }

  _initHeads() {
    const THREE = this.THREE;
    const vMax = MAX_ACTIVE_HEADS * 4;
    this.headPos = new Float32Array(vMax * 3);
    this.headSurfY = new Float32Array(vMax);
    this.headDir = new Float32Array(vMax * 3);
    this.headCorner = new Float32Array(vMax * 2);
    this.headAlt = new Float32Array(vMax);
    this.headVr = new Float32Array(vMax);
    this.headGnd = new Float32Array(vMax);
    this.headSel = new Float32Array(vMax);
    this.headCenter = new Float32Array(MAX_ACTIVE_HEADS * 4); // [x, altAboveSurf, z, surfY]
    this.headSegMap = new Int32Array(MAX_ACTIVE_HEADS);
    this.activeHeadCount = 0;

    const indices = new Uint32Array(MAX_ACTIVE_HEADS * 6);
    for (let i = 0; i < MAX_ACTIVE_HEADS; i++) {
      const vb = i * 4;
      for (let c = 0; c < 4; c++) {
        this.headCorner[(vb + c) * 2] = CORNER_TEMPLATE[c][0];
        this.headCorner[(vb + c) * 2 + 1] = CORNER_TEMPLATE[c][1];
      }
      const ib = i * 6;
      indices[ib] = vb;
      indices[ib + 1] = vb + 1;
      indices[ib + 2] = vb + 2;
      indices[ib + 3] = vb + 2;
      indices[ib + 4] = vb + 1;
      indices[ib + 5] = vb + 3;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(this.headPos, 3).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aSurfaceY', new THREE.BufferAttribute(this.headSurfY, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aDir', new THREE.BufferAttribute(this.headDir, 3).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aCorner', new THREE.BufferAttribute(this.headCorner, 2));
    geom.setAttribute('aAltFt', new THREE.BufferAttribute(this.headAlt, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aVrate', new THREE.BufferAttribute(this.headVr, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aGround', new THREE.BufferAttribute(this.headGnd, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aSelected', new THREE.BufferAttribute(this.headSel, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));
    geom.setDrawRange(0, 0);

    this.headMat = new THREE.ShaderMaterial({
      vertexShader: HEAD_VERTEX_SHADER,
      fragmentShader: HEAD_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uMarkerScale: { value: 0.72 },
        uAnimTime: { value: 0 },
      },
    });

    this.headMesh = new THREE.Mesh(geom, this.headMat);
    this.headMesh.frustumCulled = false;
    this.tracksGroup.add(this.headMesh);
  }

  _initDesktopControls() {
    const canvas = this.sceneEl.canvas;
    if (!canvas) {
      this.sceneEl.addEventListener('renderstart', () => this._bindCanvasEvents(), { once: true });
    } else {
      this._bindCanvasEvents();
    }

    window.addEventListener('keydown', (e) => {
      if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });
  }

  _bindCanvasEvents() {
    const canvas = this.sceneEl.canvas;
    if (!canvas) return;

    let dragging = false;
    let panMode = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;

    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      moved = false;
      panMode = e.button === 2 || e.shiftKey;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
      lastX = e.clientX;
      lastY = e.clientY;

      if (this.liveSkyMode) {
        this.liveCamYaw -= dx * 0.0045;
        this.liveCamPitch = Math.max(-0.35, Math.min(Math.PI * 0.48, this.liveCamPitch + dy * 0.0045));
      } else if (panMode) {
        const panScale = this.orbitDist * 0.0016;
        const cosY = Math.cos(this.orbitYaw);
        const sinY = Math.sin(this.orbitYaw);
        this.orbitTarget.x += (-dx * cosY - dy * sinY) * panScale;
        this.orbitTarget.z += (dx * sinY - dy * cosY) * panScale;
      } else {
        this.orbitYaw -= dx * 0.0055;
        this.orbitPitch = Math.max(0.06, Math.min(Math.PI * 0.49, this.orbitPitch + dy * 0.0055));
      }
      this.applyCamera();
    });

    canvas.addEventListener('pointerup', (e) => {
      if (dragging && !moved && e.button === 0) {
        this._pickAtScreen(e.clientX, e.clientY);
      }
      dragging = false;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
    });

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = Math.exp(e.deltaY * 0.0011);
        this.orbitDist = Math.max(4, Math.min(2600, this.orbitDist * factor));
        this.applyCamera();
      },
      { passive: false }
    );

    this.applyCamera();
  }

  setSpatialScale(scale) {
    this.spatialScale = Math.max(0.25, Math.min(4.0, scale));
    this.worldObj.scale.setScalar(this.spatialScale);
  }

  setVerticalScale(vScale) {
    this.verticalScale = Math.max(0.5, Math.min(8.0, vScale));
    if (this.trailMesh && this.trailMesh.material.uniforms.uVerticalScale) {
      this.trailMesh.material.uniforms.uVerticalScale.value = this.verticalScale;
    }
    if (this.routeMesh && this.routeMesh.material.uniforms.uVerticalScale) {
      this.routeMesh.material.uniforms.uVerticalScale.value = this.verticalScale;
    }
    this.headMat.uniforms.uVerticalScale.value = this.verticalScale;
    if (this.flowLayer) this.flowLayer.setAltExag(this.verticalScale);
    this._updateSelectionSpritePosition();
  }

  setTrailWidth(widthKm) {
    this.trailWidthKm = Math.max(0.08, Math.min(1.2, widthKm));
    if (this.trailMesh && this.trailMesh.material.uniforms.uTrailWidth) {
      this.trailMesh.material.uniforms.uTrailWidth.value = this.trailWidthKm;
    }
    if (this.routeMesh && this.routeMesh.material.uniforms.uTrailWidth) {
      this.routeMesh.material.uniforms.uTrailWidth.value = this.trailWidthKm;
    }
  }

  getTubeSides() {
    return this.qualityPreset === 'balanced' || this.qualityPreset === 'performance' ? 6 : 8;
  }

  setDiagnosticMode(enabled) {
    this.diagnosticMode = !!enabled;
    this.diagnosticGroup.visible = this.diagnosticMode;
    this.tracksGroup.visible = !this.diagnosticMode && this.effectiveFlowMode === 'individual';
    if (this.flowLayer) {
      this.flowLayer.root.visible = !this.diagnosticMode && this.effectiveFlowMode !== 'individual';
    }
    this.contextGroup.visible = !this.diagnosticMode && this.geoLayer.mode !== 'off' && this.contextVisible;
    this.geoLayer.root.visible = !this.diagnosticMode && this.geoLayer.mode !== 'off' && this.geoLayer.mode !== 'grid';
    this.nearbyGroup.visible = !this.diagnosticMode;
  }

  setFlowMode(effectiveMode) {
    this.effectiveFlowMode = effectiveMode || 'individual';
    this.tracksGroup.visible = !this.diagnosticMode && this.effectiveFlowMode === 'individual';
    if (this.flowLayer) {
      this.flowLayer.root.visible = !this.diagnosticMode && this.effectiveFlowMode !== 'individual';
      this.flowLayer.setActiveMode(this.effectiveFlowMode);
      this.flowLayer.setAltExag(this.verticalScale);
      this.flowLayer.setIntensity(this.intensity);
    }
  }

  setGeoMode(mode) {
    this.geoLayer.setMode(mode);
    this.contextVisible = mode !== 'off';
    this.contextGroup.visible = !this.diagnosticMode && this.contextVisible;
    this._applyLabelVisibility();
  }

  setGeoBrightness(val) {
    return this.geoLayer.setBrightness(val);
  }

  _loadLabelSettings() {
    try {
      const raw = localStorage.getItem(LABEL_PREFS_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.global === 'boolean') this.labelSettings.global = saved.global;
      if (typeof saved.airports === 'boolean') this.labelSettings.airports = saved.airports;
      if (typeof saved.aircraft === 'boolean') this.labelSettings.aircraft = saved.aircraft;
      if (typeof saved.runways === 'boolean') this.labelSettings.runways = saved.runways;
      if (typeof saved.scale === 'number') {
        this.labelSettings.scale = Math.max(0.6, Math.min(1.8, saved.scale));
      }
    } catch (_) {}
  }

  stepLabelScale(delta) {
    const next = Math.max(0.6, Math.min(1.8, Math.round((this.labelSettings.scale + delta) * 100) / 100));
    this.labelSettings.scale = next;
    this._saveLabelSettings();
    return next;
  }

  _saveLabelSettings() {
    try {
      localStorage.setItem(LABEL_PREFS_STORAGE_KEY, JSON.stringify(this.labelSettings));
    } catch (_) {}
  }

  setLabelSettings(partial) {
    Object.assign(this.labelSettings, partial);
    this._saveLabelSettings();
    this._applyLabelVisibility();
  }

  toggleGlobalLabels() {
    this.labelSettings.global = !this.labelSettings.global;
    this._saveLabelSettings();
    this._applyLabelVisibility();
    return this.labelSettings.global;
  }

  toggleLabelCategory(cat) {
    if (cat in this.labelSettings) {
      this.labelSettings[cat] = !this.labelSettings[cat];
      this._saveLabelSettings();
      this._applyLabelVisibility();
    }
  }

  _applyLabelVisibility() {
    const g = this.labelSettings.global;
    const showAp = g && this.labelSettings.airports;
    const showAc = g && this.labelSettings.aircraft;
    const showRw = g && this.labelSettings.runways;

    for (const lbl of this.contextLabels) {
      lbl.visible = this.contextVisible && showAp;
    }
    for (const rwLbl of this.runwayLabels) {
      rwLbl.visible = showRw;
    }
    if (this.selectionSprite) {
      this.selectionSprite.visible = showAc;
    }
    this._updateNearbyLabelVisibility();
  }

  setTrailStyle(style) {
    const valid = ['lines', 'ribbons', 'streams', 'tubes'];
    if (!valid.includes(style)) return this.lastBuildStats;
    const prevEffective = this.effectiveTrailStyle;
    this.trailStyle = style;
    // User explicitly changed style -> reset adaptive style step-down and grant grace cooldown
    this.adaptiveStyleLevel = 0;
    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;
    this.adaptiveCooldownUntilMs = performance.now() + 3000;
    const nextEffective = this._resolveEffectiveTrailStyle();
    this._syncAdaptiveFlags(nextEffective);

    // Switching between ribbons <-> streams only toggles a shader uniform (zero rebuild!)
    if (
      this.trailMesh &&
      ((prevEffective === 'ribbons' && nextEffective === 'streams') ||
        (prevEffective === 'streams' && nextEffective === 'ribbons'))
    ) {
      this.effectiveTrailStyle = nextEffective;
      this.trailMesh.material.uniforms.uStreamMode.value = nextEffective === 'streams' ? 1.0 : 0.0;
      if (this.routeMesh && this.routeMesh.material.uniforms.uStreamMode) {
        this.routeMesh.material.uniforms.uStreamMode.value = nextEffective === 'streams' ? 1.0 : 0.0;
      }
      this.lastBuildStats.style = nextEffective;
      return this.lastBuildStats;
    }

    const savedRoute = this.selectedFullRouteSegment;
    const savedSegIdx = this.selectedSegIdx;
    let out = this.lastBuildStats;
    if (this.dataset) {
      out = this.setRegionalDataset(this.dataset);
      if (savedSegIdx >= 0) {
        this.selectedSegIdx = savedSegIdx;
        if (savedRoute) {
          this.setSelectedFullRoute(savedRoute);
        } else if (this.trailMesh) {
          this.trailMesh.material.uniforms.uSelectedSeg.value = savedSegIdx;
        }
      }
    } else {
      this.effectiveTrailStyle = nextEffective;
    }
    return out;
  }

  _resolveEffectiveTrailStyle() {
    if (this.qualityPreset === 'high') {
      return this.trailStyle;
    }
    if (this.qualityPreset === 'performance' && this.dataset && this.dataset.pointCount > 300000) {
      return 'lines';
    }
    if (this.qualityPreset === 'auto' && this.adaptiveStyleLevel > 0) {
      if (this.trailStyle === 'tubes') {
        return this.adaptiveStyleLevel === 1 ? 'ribbons' : 'lines';
      }
      if (this.trailStyle === 'ribbons' || this.trailStyle === 'streams') {
        return 'lines';
      }
    }
    return this.trailStyle;
  }

  _syncAdaptiveFlags(effectiveStyle) {
    const styleReduced = effectiveStyle !== this.trailStyle;
    const strideReduced = this.qualityPreset === 'auto' && this.vertexStride > 1;
    this.adaptiveReduced = styleReduced || strideReduced;
    if (styleReduced) {
      this.adaptiveReason = `style ${this.trailStyle}→${effectiveStyle}`;
    } else if (strideReduced) {
      this.adaptiveReason = `stride ${this.vertexStride}×`;
    } else {
      this.adaptiveReason = '';
    }
  }

  setContextVisible(vis) {
    this.contextVisible = !!vis;
    this.contextGroup.visible = this.contextVisible;
    this._applyLabelVisibility();
  }

  setUnitProfile(profile) {
    this.unitProfile = profile || 'metric';
    if (this._lastRefArgs) {
      const { airport, runways, radiusKm } = this._lastRefArgs;
      this.setAirportReference(airport, runways, radiusKm);
    }
  }

  setCameraPreset(preset, radiusKm = 50) {
    if (preset === 'fountain') {
      this.orbitTarget.set(0, 1.8, 0);
      this.orbitYaw = 0.55;
      this.orbitPitch = 0.42;
      this.orbitDist = Math.max(18, radiusKm * 1.12);
    } else if (preset === 'top') {
      this.orbitTarget.set(0, 0, 0);
      this.orbitYaw = 0.0;
      this.orbitPitch = 1.52;
      this.orbitDist = Math.max(25, radiusKm * 1.85);
    } else if (preset === 'horizon') {
      this.orbitTarget.set(0, 3.0, 0);
      this.orbitYaw = 0.85;
      this.orbitPitch = 0.17;
      this.orbitDist = Math.max(16, radiusKm * 0.95);
    } else if (preset === 'route') {
      this.orbitTarget.set(0, 5.0, 0);
      this.orbitYaw = 0.45;
      this.orbitPitch = 0.65;
      this.orbitDist = 380;
    }
    this.applyCamera();
  }

  setLiveSkyCameraMode(enabled) {
    this.liveSkyMode = Boolean(enabled);
    if (this.liveSkyMode) {
      this.liveCamYaw = 0.0; // Face True North (-Z) with East (+X) on the right
      this.liveCamPitch = 0.22; // Slightly elevated toward the sky
    }
    this.applyCamera();
  }

  applyCamera() {
    if (this.sceneEl.is('vr-mode')) return;
    const THREE = this.THREE;
    const camGroup = this.camEl.object3D;
    if (this.liveSkyMode) {
      camGroup.position.set(0, 1.7, 0);
      camGroup.rotation.set(this.liveCamPitch, -this.liveCamYaw, 0, 'YXZ');
      return;
    }
    const r = this.orbitDist;
    const cosP = Math.cos(this.orbitPitch);
    const x = this.orbitTarget.x + r * cosP * Math.sin(this.orbitYaw);
    const y = this.orbitTarget.y + r * Math.sin(this.orbitPitch);
    const z = this.orbitTarget.z + r * cosP * Math.cos(this.orbitYaw);
    camGroup.position.set(x, y, z);
    const m = new THREE.Matrix4().lookAt(
      camGroup.position,
      this.orbitTarget,
      new THREE.Vector3(0, 1, 0)
    );
    camGroup.quaternion.setFromRotationMatrix(m);
    this._updateNearbyLabelVisibility();
  }

  _disposeGroup(group) {
    while (group.children.length > 0) {
      const child = group.children.pop();
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        if (child.material.map) child.material.map.dispose();
        child.material.dispose();
      }
    }
  }

  /**
   * Build abstract airport anchor, curved WGS84 reference ground surface,
   * geodesic lat/lon grid, curved range rings, North indicator, and OurAirports runways.
   */
  setAirportReference(airport, runways, radiusKm) {
    this._lastRefArgs = { airport, runways, radiusKm };
    const THREE = this.THREE;
    this._disposeGroup(this.contextGroup);
    this._disposeGroup(this.runwayGroup);

    const altM = (airport.elevation_ft ?? 0) * FEET_TO_METERS;
    this.frame = new LocalEnuFrame(airport.latitude_deg, airport.longitude_deg, altM);
    this.contextLabels = [];
    this.runwayLabels = [];
    const maxR = Math.max(radiusKm, 50);
    const tmpA = [0, 0, 0];
    const tmpB = [0, 0, 0];

    // 1. Curved translucent WGS84 reference ground disc (subdivided polar mesh)
    const radialSteps = 12;
    const angularSteps = 64;
    const discPos = [];
    const discIdx = [];
    // Center vertex
    discPos.push(0, -0.02, 0);
    for (let ir = 1; ir <= radialSteps; ir++) {
      const r = (ir / radialSteps) * maxR;
      for (let ia = 0; ia < angularSteps; ia++) {
        const ang = (ia / angularSteps) * Math.PI * 2;
        const east = Math.cos(ang) * r;
        const north = Math.sin(ang) * r;
        this.frame.offsetToCurvedSurfaceKm(east, north, tmpA);
        discPos.push(tmpA[0], tmpA[1] - 0.02, tmpA[2]);
      }
    }
    for (let ia = 0; ia < angularSteps; ia++) {
      const next = (ia + 1) % angularSteps;
      discIdx.push(0, 1 + ia, 1 + next);
    }
    for (let ir = 1; ir < radialSteps; ir++) {
      const row0 = 1 + (ir - 1) * angularSteps;
      const row1 = 1 + ir * angularSteps;
      for (let ia = 0; ia < angularSteps; ia++) {
        const next = (ia + 1) % angularSteps;
        discIdx.push(row0 + ia, row1 + ia, row1 + next);
        discIdx.push(row0 + ia, row1 + next, row0 + next);
      }
    }
    const discGeom = new THREE.BufferGeometry();
    discGeom.setAttribute('position', new THREE.Float32BufferAttribute(discPos, 3));
    discGeom.setIndex(discIdx);
    const discMesh = new THREE.Mesh(
      discGeom,
      new THREE.MeshBasicMaterial({
        color: 0x06101f,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.contextGroup.add(discMesh);

    // 2. Curved concentric range rings (10, 25, 50, 100, 250, 500 km) & curved cardinal axes
    const ringRadii = [10, 25, 50, 100, 250, 500].filter((r) => r <= maxR);
    const gridPts = [];
    const gridCols = [];
    for (const r of ringRadii) {
      const segs = 128;
      const isMain = Math.abs(r - radiusKm) < 1;
      const col = isMain ? [0.22, 0.48, 0.72] : [0.10, 0.21, 0.35];
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        this.frame.offsetToCurvedSurfaceKm(Math.cos(a0) * r, Math.sin(a0) * r, tmpA);
        this.frame.offsetToCurvedSurfaceKm(Math.cos(a1) * r, Math.sin(a1) * r, tmpB);
        gridPts.push(tmpA[0], tmpA[1], tmpA[2], tmpB[0], tmpB[1], tmpB[2]);
        gridCols.push(...col, ...col);
      }
    }

    // Curved cardinal axes (subdivided so they hug the WGS84 ellipsoid)
    const axisSteps = 32;
    const axisCol = [0.11, 0.24, 0.38];
    const northCol = [0.28, 0.64, 0.94];
    for (let i = 0; i < axisSteps; i++) {
      const f0 = -1 + (2 * i) / axisSteps;
      const f1 = -1 + (2 * (i + 1)) / axisSteps;
      // E-W axis
      this.frame.offsetToCurvedSurfaceKm(f0 * maxR, 0, tmpA);
      this.frame.offsetToCurvedSurfaceKm(f1 * maxR, 0, tmpB);
      gridPts.push(tmpA[0], tmpA[1], tmpA[2], tmpB[0], tmpB[1], tmpB[2]);
      gridCols.push(...axisCol, ...axisCol);
      // N-S axis (North half highlighted)
      this.frame.offsetToCurvedSurfaceKm(0, f0 * maxR, tmpA);
      this.frame.offsetToCurvedSurfaceKm(0, f1 * maxR, tmpB);
      const nsCol = f0 >= 0 ? northCol : axisCol;
      gridPts.push(tmpA[0], tmpA[1], tmpA[2], tmpB[0], tmpB[1], tmpB[2]);
      gridCols.push(...nsCol, ...nsCol);
    }

    // Subtle geodesic latitude/longitude grid lines within maxR (adaptive spacing up to 500 km)
    const degStep = maxR >= 400 ? 2.0 : maxR >= 200 ? 1.0 : maxR >= 80 ? 0.5 : 0.25;
    const latSpan = maxR / 111.132;
    const lonSpan = maxR / (111.32 * Math.max(0.15, Math.cos((airport.latitude_deg * Math.PI) / 180)));
    const latMin = Math.floor((airport.latitude_deg - latSpan) / degStep) * degStep;
    const latMax = Math.ceil((airport.latitude_deg + latSpan) / degStep) * degStep;
    const lonMin = Math.floor((airport.longitude_deg - lonSpan) / degStep) * degStep;
    const lonMax = Math.ceil((airport.longitude_deg + lonSpan) / degStep) * degStep;
    const geoCol = [0.07, 0.14, 0.24];

    for (let lat = latMin; lat <= latMax + 1e-6; lat += degStep) {
      const steps = 28;
      for (let i = 0; i < steps; i++) {
        const l0 = lonMin + ((lonMax - lonMin) * i) / steps;
        const l1 = lonMin + ((lonMax - lonMin) * (i + 1)) / steps;
        this.frame.toSceneKm(lat, l0, altM, tmpA);
        this.frame.toSceneKm(lat, l1, altM, tmpB);
        if (Math.hypot(tmpA[0], tmpA[2]) <= maxR && Math.hypot(tmpB[0], tmpB[2]) <= maxR) {
          gridPts.push(tmpA[0], tmpA[1], tmpA[2], tmpB[0], tmpB[1], tmpB[2]);
          gridCols.push(...geoCol, ...geoCol);
        }
      }
    }
    for (let lon = lonMin; lon <= lonMax + 1e-6; lon += degStep) {
      const steps = 28;
      for (let i = 0; i < steps; i++) {
        const la0 = latMin + ((latMax - latMin) * i) / steps;
        const la1 = latMin + ((latMax - latMin) * (i + 1)) / steps;
        this.frame.toSceneKm(la0, lon, altM, tmpA);
        this.frame.toSceneKm(la1, lon, altM, tmpB);
        if (Math.hypot(tmpA[0], tmpA[2]) <= maxR && Math.hypot(tmpB[0], tmpB[2]) <= maxR) {
          gridPts.push(tmpA[0], tmpA[1], tmpA[2], tmpB[0], tmpB[1], tmpB[2]);
          gridCols.push(...geoCol, ...geoCol);
        }
      }
    }

    const gridGeom = new THREE.BufferGeometry();
    gridGeom.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
    gridGeom.setAttribute('color', new THREE.Float32BufferAttribute(gridCols, 3));
    this.contextGroup.add(
      new THREE.LineSegments(
        gridGeom,
        new THREE.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.78,
          depthWrite: false,
        })
      )
    );

    // 3. North (N) orientation marker & Airport Name / ICAO label (high-DPI observer-position billboards)
    this.frame.offsetToCurvedSurfaceKm(0, maxR * 1.03, tmpA);
    const northLabel = makeLabelBillboard(THREE, 'N', formatRadius(maxR, this.unitProfile), {
      width: 256,
      height: 112,
      fontSize: 44,
      subSize: 24,
      color: '#38bdf8',
      subColor: '#94a3b8',
      pill: true,
      border: 'rgba(56, 189, 248, 0.72)',
      category: 'airports',
      angularSize: 0.056,
      minWorldM: 0.08,
      maxWorldM: 0.26,
      desktopScaleKm: Math.min(22, maxR * 0.09),
    });
    northLabel.position.set(tmpA[0], tmpA[1] + 0.8, tmpA[2]);
    this.contextGroup.add(northLabel);
    this.contextLabels.push(northLabel);

    const icao = airport.icao_code || airport.ident;
    const apLabel = makeLabelBillboard(THREE, icao, airport.name.slice(0, 26), {
      width: 512,
      height: 128,
      fontSize: 40,
      subSize: 23,
      color: '#fbbf24',
      subColor: '#cbd5e1',
      pill: true,
      border: 'rgba(251, 191, 36, 0.62)',
      category: 'airports',
      angularSize: 0.084,
      minWorldM: 0.13,
      maxWorldM: 0.36,
      desktopScaleKm: Math.min(24, maxR * 0.12),
    });
    apLabel.position.set(0, 0.75, 4.2);
    this.contextGroup.add(apLabel);
    this.contextLabels.push(apLabel);

    this.contextGroup.visible = !this.diagnosticMode && this.geoLayer.mode !== 'off' && this.contextVisible;
    this.geoLayer.setAnchor(airport, radiusKm);

    // 4. Airport origin beacon + Runways (always visible, strictly from OurAirports coordinates)
    const originGeom = new THREE.BufferGeometry();
    originGeom.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 1.0, 0], 3));
    this.runwayGroup.add(
      new THREE.LineSegments(
        originGeom,
        new THREE.LineBasicMaterial({
          color: 0xffc864,
          transparent: true,
          opacity: 0.78,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        })
      )
    );

    const rwQuadPos = [];
    const rwLinePts = [];
    for (const rw of runways || []) {
      if (
        rw.le_latitude_deg != null &&
        rw.le_longitude_deg != null &&
        rw.he_latitude_deg != null &&
        rw.he_longitude_deg != null
      ) {
        const leAlt = (rw.le_elevation_ft ?? airport.elevation_ft ?? 0) * FEET_TO_METERS;
        const heAlt = (rw.he_elevation_ft ?? airport.elevation_ft ?? 0) * FEET_TO_METERS;
        this.frame.toSceneKm(rw.le_latitude_deg, rw.le_longitude_deg, leAlt, tmpA);
        this.frame.toSceneKm(rw.he_latitude_deg, rw.he_longitude_deg, heAlt, tmpB);
        const y0 = tmpA[1] + 0.03;
        const y1 = tmpB[1] + 0.03;
        rwLinePts.push(tmpA[0], y0, tmpA[2], tmpB[0], y1, tmpB[2]);

        // Visible flat runway ribbon strip (width scaled to ~180m so it is legible at airport scale)
        const dx = tmpB[0] - tmpA[0];
        const dz = tmpB[2] - tmpA[2];
        const len = Math.hypot(dx, dz) || 1;
        const halfW = Math.max(0.08, ((rw.width_ft || 150) * FEET_TO_METERS * 0.001) * 1.4);
        const px = (-dz / len) * halfW;
        const pz = (dx / len) * halfW;

        rwQuadPos.push(
          tmpA[0] - px, y0, tmpA[2] - pz,
          tmpA[0] + px, y0, tmpA[2] + pz,
          tmpB[0] + px, y1, tmpB[2] + pz,
          tmpA[0] - px, y0, tmpA[2] - pz,
          tmpB[0] + px, y1, tmpB[2] + pz,
          tmpB[0] - px, y1, tmpB[2] - pz
        );

        // Runway end designator labels: crisp mipmapped billboards visually subordinate to airport labels
        if (rw.le_ident && rw.he_ident && !rw.closed) {
          const rwOpts = {
            width: 192,
            height: 88,
            fontSize: 44,
            color: '#fde68a',
            category: 'runways',
            angularSize: 0.028,
            minWorldM: 0.036,
            maxWorldM: 0.105,
            desktopScaleKm: 2.0,
          };
          const leSp = makeLabelBillboard(THREE, rw.le_ident, '', rwOpts);
          leSp.position.set(tmpA[0] - (dx / len) * 0.65, y0 + 0.22, tmpA[2] - (dz / len) * 0.65);
          this.runwayGroup.add(leSp);
          this.runwayLabels.push(leSp);

          const heSp = makeLabelBillboard(THREE, rw.he_ident, '', rwOpts);
          heSp.position.set(tmpB[0] + (dx / len) * 0.65, y1 + 0.22, tmpB[2] + (dz / len) * 0.65);
          this.runwayGroup.add(heSp);
          this.runwayLabels.push(heSp);
        }
      }
    }

    if (rwQuadPos.length > 0) {
      const rwQuadGeom = new THREE.BufferGeometry();
      rwQuadGeom.setAttribute('position', new THREE.Float32BufferAttribute(rwQuadPos, 3));
      this.runwayGroup.add(
        new THREE.Mesh(
          rwQuadGeom,
          new THREE.MeshBasicMaterial({
            color: 0xffcf70,
            transparent: true,
            opacity: 0.55,
            side: THREE.DoubleSide,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          })
        )
      );
    }

    if (rwLinePts.length > 0) {
      const rwGeom = new THREE.BufferGeometry();
      rwGeom.setAttribute('position', new THREE.Float32BufferAttribute(rwLinePts, 3));
      this.runwayGroup.add(
        new THREE.LineSegments(
          rwGeom,
          new THREE.LineBasicMaterial({
            color: 0xffe4a0,
            transparent: true,
            opacity: 0.95,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          })
        )
      );
    }

    this._applyLabelVisibility();
  }

  /**
   * Render regional nearby airports on the curved WGS84 ellipsoid with markers,
   * optional runway geometry, and distance-aware ICAO labels.
   */
  setNearbyAirports(items, anchorCode, radiusKm = 50) {
    const THREE = this.THREE;
    this._disposeGroup(this.nearbyGroup);
    this.nearbyMarkers = [];
    if (!this.frame || !items || items.length === 0) return;

    const anchorUpper = (anchorCode || '').toUpperCase();
    const tmp = [0, 0, 0, 0];
    const tmpA = [0, 0, 0];
    const tmpB = [0, 0, 0];

    const markerPtsLarge = [];
    const markerPtsMed = [];
    const markerPtsSmall = [];
    const rwPts = [];
    const stemPts = [];
    const stemScale = Math.max(0.45, Math.min(3.5, radiusKm * 0.012));

    for (const item of items) {
      const ap = item.airport;
      if (!ap || ap.latitude_deg == null || ap.longitude_deg == null) continue;
      const code = (ap.icao_code || ap.ident || '').toUpperCase();
      if (code === anchorUpper && item.distance_km < 1.5) continue;

      const altM = (ap.elevation_ft ?? 0) * FEET_TO_METERS;
      this.frame.toSceneCurvedKm(ap.latitude_deg, ap.longitude_deg, altM, tmp);
      const x = tmp[0];
      const y = tmp[3] + tmp[1]; // exact curved-Earth position at true airport elevation
      const z = tmp[2];

      const isLarge = ap.airport_type === 'large_airport';
      const isMedium = ap.airport_type === 'medium_airport';
      const isMajor = isLarge || isMedium;

      if (isLarge) markerPtsLarge.push(x, y + 0.06, z);
      else if (isMedium) markerPtsMed.push(x, y + 0.06, z);
      else markerPtsSmall.push(x, y + 0.05, z);

      // Subtle vertical tick stem on curved ground
      const h = isLarge ? stemScale * 1.4 : isMedium ? stemScale : stemScale * 0.55;
      stemPts.push(x, y, z, x, y + h, z);

      // Optional runway geometry for nearby airports (from OurAirports)
      for (const rw of item.runways || []) {
        if (
          rw.le_latitude_deg != null &&
          rw.le_longitude_deg != null &&
          rw.he_latitude_deg != null &&
          rw.he_longitude_deg != null
        ) {
          const leAlt = (rw.le_elevation_ft ?? ap.elevation_ft ?? 0) * FEET_TO_METERS;
          const heAlt = (rw.he_elevation_ft ?? ap.elevation_ft ?? 0) * FEET_TO_METERS;
          this.frame.toSceneKm(rw.le_latitude_deg, rw.le_longitude_deg, leAlt, tmpA);
          this.frame.toSceneKm(rw.he_latitude_deg, rw.he_longitude_deg, heAlt, tmpB);
          rwPts.push(tmpA[0], tmpA[1] + 0.03, tmpA[2], tmpB[0], tmpB[1] + 0.03, tmpB[2]);
        }
      }

      // Create crisp high-DPI observer-position ICAO label billboard (comfortable angular size)
      let labelMesh = null;
      if (isMajor || item.distance_km <= Math.min(radiusKm * 0.45, 45)) {
        const sub = isLarge && ap.iata_code ? ap.iata_code : '';
        labelMesh = makeLabelBillboard(THREE, code, sub, {
          width: 288,
          height: 104,
          fontSize: isLarge ? 44 : 36,
          subSize: 24,
          color: isLarge ? '#fde68a' : isMedium ? '#7dd3fc' : '#94a3b8',
          subColor: '#cbd5e1',
          pill: isMajor,
          bg: 'rgba(7, 12, 22, 0.84)',
          border: isLarge ? 'rgba(251, 191, 36, 0.68)' : 'rgba(56, 189, 248, 0.48)',
          category: 'airports',
          angularSize: isLarge ? 0.064 : 0.052,
          minWorldM: isLarge ? 0.095 : 0.075,
          maxWorldM: isLarge ? 0.28 : 0.22,
          desktopScaleKm: Math.max(3.2, Math.min(20.0, radiusKm * (isLarge ? 0.075 : 0.058))),
        });
        labelMesh.position.set(x, y + h + stemScale * 0.55, z);
        labelMesh.userData._airportCode = code;
        labelMesh.userData._labelMeta = { code, sub, isLarge, isMedium, isMajor };
        this.nearbyGroup.add(labelMesh);
      }

      this.nearbyMarkers.push({
        item,
        code,
        localPos: [x, y + h * 0.5, z],
        basePos: [x, y + 0.08, z],
        labelSprite: labelMesh,
        labelMesh,
        isLarge,
        isMajor,
      });
    }

    // M3.4 Slender Radar Shadow segmented reticles (4 arcs + optional cardinal ticks)
    const reticleR = Math.max(0.75, Math.min(5.5, radiusKm * 0.015));
    this.airportHoverRing = makeRadarReticle(THREE, 0x38bdf8, reticleR, false);
    this.airportSelectRing = makeRadarReticle(THREE, 0xfbbf24, reticleR * 1.18, true);
    this.nearbyGroup.add(this.airportHoverRing);
    this.nearbyGroup.add(this.airportSelectRing);

    const addMarkerPoints = (pts, colorHex, size) => {
      if (pts.length === 0) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const m = new THREE.Points(
        g,
        new THREE.PointsMaterial({
          color: colorHex,
          size,
          sizeAttenuation: false,
          transparent: true,
          opacity: 0.92,
          depthWrite: false,
        })
      );
      this.nearbyGroup.add(m);
    };

    addMarkerPoints(markerPtsLarge, 0xfbbf24, 7.5);
    addMarkerPoints(markerPtsMed, 0x38bdf8, 5.5);
    addMarkerPoints(markerPtsSmall, 0x64748b, 3.8);

    if (stemPts.length > 0) {
      const sg = new THREE.BufferGeometry();
      sg.setAttribute('position', new THREE.Float32BufferAttribute(stemPts, 3));
      this.nearbyGroup.add(
        new THREE.LineSegments(
          sg,
          new THREE.LineBasicMaterial({
            color: 0x38bdf8,
            transparent: true,
            opacity: 0.52,
            depthWrite: false,
          })
        )
      );
    }

    if (rwPts.length > 0) {
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(rwPts, 3));
      this.nearbyGroup.add(
        new THREE.LineSegments(
          rg,
          new THREE.LineBasicMaterial({
            color: 0xffd27a,
            transparent: true,
            opacity: 0.75,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          })
        )
      );
    }

    this._applyLabelVisibility();
    this._syncAirportHighlights();
  }

  setHoveredAirport(code) {
    const next = code ? code.toUpperCase() : null;
    if (this.hoveredAirportCode === next) return;
    this.hoveredAirportCode = next;
    this._syncAirportHighlights();
  }

  setSelectedAirportCode(code) {
    const next = code ? code.toUpperCase() : null;
    if (this.selectedAirportCode === next) return;
    this.selectedAirportCode = next;
    this._syncAirportHighlights();
  }

  _syncAirportHighlights() {
    if (!this.nearbyMarkers) return;
    let hovMarker = null;
    let selMarker = null;
    for (const m of this.nearbyMarkers) {
      const isHov = m.code === this.hoveredAirportCode;
      const isSel = m.code === this.selectedAirportCode;
      if (isHov) hovMarker = m;
      if (isSel) selMarker = m;
      if (m.labelMesh && m.labelMesh.userData._canvas && m.labelMesh.userData._labelMeta) {
        const meta = m.labelMesh.userData._labelMeta;
        const stateKey = isSel ? 'sel' : isHov ? 'hov' : 'norm';
        if (m.labelMesh.userData._highlightState !== stateKey) {
          m.labelMesh.userData._highlightState = stateKey;
          paintLabelCanvas(m.labelMesh.userData._canvas, meta.code, isSel ? 'SELECT · TRIG=TP' : meta.sub, {
            fontSize: meta.isLarge ? 32 : 26,
            subSize: isSel ? 15 : 18,
            color: isSel ? '#fef08a' : isHov ? '#ffffff' : meta.isLarge ? '#fde68a' : meta.isMedium ? '#7dd3fc' : '#94a3b8',
            subColor: isSel ? '#fbbf24' : '#cbd5e1',
            pill: meta.isMajor || isHov || isSel,
            bg: isSel ? 'rgba(30, 22, 6, 0.94)' : isHov ? 'rgba(12, 34, 58, 0.94)' : 'rgba(7, 12, 22, 0.82)',
            border: isSel ? '#fbbf24' : isHov ? '#38bdf8' : meta.isLarge ? 'rgba(251, 191, 36, 0.65)' : 'rgba(56, 189, 248, 0.45)',
            borderWidth: isSel || isHov ? 5 : 3,
          });
          m.labelMesh.userData._tex.needsUpdate = true;
        }
      }
    }
    if (this.airportHoverRing) {
      if (hovMarker && hovMarker !== selMarker) {
        this.airportHoverRing.position.set(hovMarker.basePos[0], hovMarker.basePos[1], hovMarker.basePos[2]);
        this.airportHoverRing.visible = true;
      } else {
        this.airportHoverRing.visible = false;
      }
    }
    if (this.airportSelectRing) {
      if (selMarker) {
        this.airportSelectRing.position.set(selMarker.basePos[0], selMarker.basePos[1], selMarker.basePos[2]);
        this.airportSelectRing.visible = true;
      } else {
        this.airportSelectRing.visible = false;
      }
    }
  }

  /**
   * Distance-aware label culling respecting global + airports label toggles.
   * Uses true observer distance in VR instead of stale desktop orbitDist.
   */
  _updateNearbyLabelVisibility() {
    if (!this.nearbyMarkers || this.nearbyMarkers.length === 0) return;
    const allowAirports = this.labelSettings.global && this.labelSettings.airports;
    const inVr = this.sceneEl.is('vr-mode') || this.worldObj.scale.x < 0.9;
    const dist = inVr ? Math.max(25, 2.5 / Math.max(1e-4, this.worldObj.scale.x)) : this.orbitDist;
    let shown = 0;
    const maxLabels = dist > 300 ? 16 : dist > 120 ? 24 : 38;

    for (const m of this.nearbyMarkers) {
      if (!m.labelMesh) continue;
      if (!allowAirports) {
        m.labelMesh.visible = false;
        continue;
      }
      if (m.code === this.selectedAirportCode || m.code === this.hoveredAirportCode) {
        m.labelMesh.visible = true;
        shown++;
        continue;
      }
      if (m.isLarge) {
        m.labelMesh.visible = shown < maxLabels;
      } else if (m.isMajor) {
        m.labelMesh.visible = dist < 460 && shown < maxLabels;
      } else {
        m.labelMesh.visible = dist < 110 && shown < maxLabels;
      }
      if (m.labelMesh.visible) shown++;
    }
  }

  /**
   * Orient all observer-facing label billboards toward the observer's head position
   * (roll = 0, never copying camera quaternion) and apply bounded angular-size scaling
   * decoupled from geographic scene scale with user-configurable `labelSettings.scale`.
   */
  _updateLabelBillboards() {
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;
    if (!camObj) return;
    camObj.getWorldPosition(this._tmpHeadWorld);
    const worldScale = Math.max(1e-5, this.worldObj.scale.x);
    const inVr = this.sceneEl.is('vr-mode') || worldScale < 0.9;
    const userMult = this.labelSettings.scale || 1.15;

    const orientAndScale = (mesh) => {
      if (!mesh || !mesh.visible || !mesh.parent) return;
      mesh.getWorldPosition(this._tmpObjWorld);
      const dx = this._tmpHeadWorld.x - this._tmpObjWorld.x;
      const dy = this._tmpHeadWorld.y - this._tmpObjWorld.y;
      const dz = this._tmpHeadWorld.z - this._tmpObjWorld.z;
      const dist = Math.hypot(dx, dy, dz);
      const horiz = Math.hypot(dx, dz);

      const yaw = horiz > 1e-4 ? Math.atan2(dx, dz) : 0;
      const pitch = horiz > 1e-4 ? Math.max(-0.65, Math.min(0.65, -Math.atan2(dy, horiz))) : 0;
      this._tmpEuler.set(pitch, yaw, 0, 'YXZ');
      this._tmpWorldQuat.setFromEuler(this._tmpEuler);
      mesh.parent.getWorldQuaternion(this._tmpParentQuat);
      mesh.quaternion.copy(this._tmpParentQuat.invert().multiply(this._tmpWorldQuat));

      const ang = (mesh.userData._angularSize || 0.056) * userMult;
      if (inVr) {
        // Bounded apparent size in physical VR meters, completely decoupled from worldScale!
        const minM = (mesh.userData._minWorldM || 0.08) * userMult;
        const maxM = (mesh.userData._maxWorldM || 0.30) * userMult;
        const wWorldM = Math.max(minM, Math.min(maxM, dist * ang));
        const localW = wWorldM / worldScale;
        mesh.scale.set(localW, localW, 1);
      } else {
        const minKm = 0.85 * userMult;
        const maxKm = (mesh.userData._desktopScaleKm || 14.0) * userMult;
        const localW = Math.max(minKm, Math.min(maxKm, dist * ang * 2.1));
        mesh.scale.set(localW, localW, 1);
      }
    };

    for (const lbl of this.contextLabels) orientAndScale(lbl);
    for (const rwLbl of this.runwayLabels) orientAndScale(rwLbl);
    for (const m of this.nearbyMarkers) {
      if (m.labelMesh) orientAndScale(m.labelMesh);
    }
    if (this.selectionSprite) orientAndScale(this.selectionSprite);
  }

  /**
   * 3D world-space ray picking for nearby airport markers AND visible airport labels (VR Touch Plus).
   * Zero per-frame heap allocations; returns `{ item, code, distance, hitPoint }`.
   */
  pickAirportByRay(rayOrigin, rayDir, invokeCallback = true) {
    if (!this.nearbyMarkers || this.nearbyMarkers.length === 0 || this.diagnosticMode) return null;
    const pWorld = this._pickVecA;
    const toPt = this._pickVecB;
    const matWorld = this.worldObj.matrixWorld;

    let best = null;
    let bestAngle = 0.055;
    let bestDist = 4.5;
    let bestPoint = null;

    // 1. Direct raycast against visible airport label billboards first (crisp exact hit distance)
    const labelMeshes = [];
    for (const m of this.nearbyMarkers) {
      if (m.labelMesh && m.labelMesh.visible) labelMeshes.push(m.labelMesh);
    }
    if (labelMeshes.length > 0) {
      this._pickRaycaster.set(rayOrigin, rayDir);
      const hits = this._pickRaycaster.intersectObjects(labelMeshes, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const code = hit.object.userData._airportCode;
        const m = this.nearbyMarkers.find((x) => x.code === code);
        if (m) {
          best = m;
          bestDist = hit.distance;
          bestPoint = hit.point.clone();
        }
      }
    }

    // 2. Fallback angular cone check on marker stems (works even when labels are hidden!)
    if (!best) {
      for (const m of this.nearbyMarkers) {
        pWorld.set(m.localPos[0], m.localPos[1], m.localPos[2]).applyMatrix4(matWorld);
        toPt.subVectors(pWorld, rayOrigin);
        const dist = toPt.length();
        if (dist < 0.05) continue;
        const proj = toPt.dot(rayDir);
        if (proj <= 0) continue;
        const perp = Math.sqrt(Math.max(0, dist * dist - proj * proj));
        const angle = perp / proj;
        if (angle < bestAngle) {
          bestAngle = angle;
          best = m;
          bestDist = proj;
          bestPoint = pWorld.clone();
        }
      }
    }

    if (best) {
      if (invokeCallback && this.onSelectAirport) {
        this.onSelectAirport(best.item);
      }
      return { item: best.item, code: best.code, distance: bestDist, hitPoint: bestPoint };
    }
    return null;
  }

  /**
   * Commit pre-built Web Worker GPU buffers on the main thread in ~1-3 ms
   * (zero blocking FSB1 decode, ENU transform, or tube frame construction on the XR thread!).
   */
  setPreparedRegionalDataset({ ds, coords, altValid, geom, timings }) {
    const tDisp0 = performance.now();
    if (this.trailMesh) {
      this.tracksGroup.remove(this.trailMesh);
      this.trailMesh.geometry.dispose();
      this.trailMesh.material.dispose();
      this.trailMesh = null;
    }
    this.clearSelectedRoute();
    const disposeMs = performance.now() - tDisp0;

    this.dataset = ds;
    this.sceneCoords = coords;
    this.pointAltValid = altValid;
    this.selectedSegIdx = -1;
    this._clearSelectionSprite();

    const tUp0 = performance.now();
    const THREE = this.THREE;
    const b = geom.buffers;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(b.pos, 3));
    g.setAttribute('aSurfaceY', new THREE.BufferAttribute(b.aSurfY, 1));
    g.setAttribute('aTimeSec', new THREE.BufferAttribute(b.aTime, 1));
    g.setAttribute('aAltFt', new THREE.BufferAttribute(b.aAlt, 1));
    g.setAttribute('aVrate', new THREE.BufferAttribute(b.aVrate, 1));
    g.setAttribute('aGround', new THREE.BufferAttribute(b.aGround, 1));
    g.setAttribute('aSegIdx', new THREE.BufferAttribute(b.aSegIdx, 1));

    const style = geom.kind === 'ribbons' ? (geom.isStream ? 'streams' : 'ribbons') : geom.kind;
    this.effectiveTrailStyle = style;
    this._syncAdaptiveFlags(style);

    if (geom.kind === 'lines') {
      const mat = new THREE.ShaderMaterial({
        vertexShader: TRAIL_VERTEX_SHADER,
        fragmentShader: TRAIL_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uVerticalScale: { value: this.verticalScale },
          uPlayheadSec: { value: this.playheadSec },
          uExposureSec: { value: this.exposureSec },
          uGamma: { value: this.gamma },
          uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
          uBaseOpacity: { value: this._computeAdaptiveOpacity() },
          uColorMode: { value: this.colorMode },
          uSelectedSeg: { value: -1.0 },
        },
      });
      this.trailMesh = new THREE.LineSegments(g, mat);
    } else if (geom.kind === 'tubes') {
      g.setAttribute('aRadial', new THREE.BufferAttribute(b.aRadial, 3));
      g.setIndex(new THREE.BufferAttribute(b.indices, 1));
      const mat = new THREE.ShaderMaterial({
        vertexShader: TUBE_VERTEX_SHADER,
        fragmentShader: TUBE_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        side: THREE.FrontSide,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uVerticalScale: { value: this.verticalScale },
          uPlayheadSec: { value: this.playheadSec },
          uExposureSec: { value: this.exposureSec },
          uGamma: { value: this.gamma },
          uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
          uBaseOpacity: { value: this._computeAdaptiveOpacity() },
          uColorMode: { value: this.colorMode },
          uSelectedSeg: { value: -1.0 },
          uTrailWidth: { value: this.trailWidthKm },
        },
      });
      this.trailMesh = new THREE.Mesh(g, mat);
    } else {
      g.setAttribute('aTangent', new THREE.BufferAttribute(b.aTangent, 3));
      g.setAttribute('aSide', new THREE.BufferAttribute(b.aSide, 1));
      g.setAttribute('aArcKm', new THREE.BufferAttribute(b.aArcKm, 1));
      g.setIndex(new THREE.BufferAttribute(b.indices, 1));
      const mat = new THREE.ShaderMaterial({
        vertexShader: RIBBON_VERTEX_SHADER,
        fragmentShader: RIBBON_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uVerticalScale: { value: this.verticalScale },
          uPlayheadSec: { value: this.playheadSec },
          uExposureSec: { value: this.exposureSec },
          uGamma: { value: this.gamma },
          uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
          uBaseOpacity: { value: this._computeAdaptiveOpacity() },
          uColorMode: { value: this.colorMode },
          uSelectedSeg: { value: -1.0 },
          uTrailWidth: { value: this.trailWidthKm },
          uStreamMode: { value: geom.isStream ? 1.0 : 0.0 },
          uAnimTime: { value: this.animTimeSec },
        },
      });
      this.trailMesh = new THREE.Mesh(g, mat);
    }

    this.trailMesh.frustumCulled = false;
    this.tracksGroup.add(this.trailMesh);
    this.updateUniformsAndHeads();
    const uploadMs = performance.now() - tUp0;

    this.frameTimes = [];
    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;
    this.adaptiveCooldownUntilMs = Math.max(this.adaptiveCooldownUntilMs, performance.now() + 2800);
    this.geometryRebuildCount++;

    this.lastPipelineStats = {
      decodeMs: timings ? timings.decodeMs : 0,
      transformMs: timings ? timings.transformMs : 0,
      buildMs: timings ? timings.buildMs : 0,
      uploadMs,
      disposeMs,
    };

    this.lastBuildStats = {
      vertexCount: geom.vertexCount,
      indexCount: geom.indexCount || 0,
      gpuBytes: geom.gpuBytes,
      buildMs: (timings ? timings.buildMs : 0) + uploadMs,
      uploadMs,
      disposeMs,
      style,
    };
    return this.lastBuildStats;
  }

  /**
   * Upload a decoded FSB1 regional dataset into a single batched GPU buffer
   * matching the active trajectory style (lines, ribbons, streams, or tubes).
   * Segment boundaries and observation gaps are strictly preserved.
   */
  setRegionalDataset(dataset) {
    if (this.trailMesh) {
      this.tracksGroup.remove(this.trailMesh);
      this.trailMesh.geometry.dispose();
      this.trailMesh.material.dispose();
      this.trailMesh = null;
    }
    this.clearSelectedRoute();
    this.dataset = dataset;
    this.selectedSegIdx = -1;
    this._clearSelectionSprite();

    if (!dataset || !this.frame || dataset.pointCount === 0) {
      this.sceneCoords = null;
      this.headMesh.geometry.setDrawRange(0, 0);
      this.lastBuildStats = { vertexCount: 0, gpuBytes: 0, buildMs: 0, style: this.trailStyle };
      return this.lastBuildStats;
    }

    const t0 = performance.now();
    const n = dataset.pointCount;
    const coords = new Float32Array(n * 4); // [eastKm, altAboveSurfKm, southKm, surfCurvYKm]
    const altValid = new Uint8Array(n);
    const tmp = [0, 0, 0, 0];

    for (let i = 0; i < n; i++) {
      const altFt = dataset.altFt[i];
      const onGnd = dataset.onGround[i];
      const isGround = onGnd === 1;
      const valid = hasRenderableAltitude(altFt, onGnd);
      altValid[i] = valid ? 1 : 0;
      const altM = isGround
        ? this.frame.originAltM
        : Number.isFinite(altFt)
          ? altFt * FEET_TO_METERS
          : this.frame.originAltM;
      this.frame.toSceneCurvedKm(dataset.latDeg[i], dataset.lonDeg[i], altM, tmp);
      coords[i * 4] = tmp[0];
      coords[i * 4 + 1] = tmp[1];
      coords[i * 4 + 2] = tmp[2];
      coords[i * 4 + 3] = tmp[3];
    }
    this.sceneCoords = coords;
    this.pointAltValid = altValid;

    // Count valid 3D edges strictly inside each trajectory segment (never bridging time gaps
    // OR missing-altitude gaps like N203DS where airborne alt is NULL!)
    const stride = this.vertexStride;
    let totalEdges = 0;
    for (let s = 0; s < dataset.segments.length; s++) {
      const seg = dataset.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
      for (let i = start; i + 1 < end; i += step) {
        const i0 = i;
        const i1 = Math.min(i + step, end - 1);
        if (altValid[i0] && altValid[i1]) totalEdges++;
      }
    }

    const style = this._resolveEffectiveTrailStyle();
    this.effectiveTrailStyle = style;
    this._syncAdaptiveFlags(style);

    let stats;
    if (style === 'lines') {
      stats = this._buildFineLinesMesh(dataset, coords, altValid, totalEdges, stride);
    } else if (style === 'tubes') {
      stats = this._buildSpatialTubesMesh(dataset, coords, altValid, stride);
    } else {
      stats = this._buildRibbonMesh(dataset, coords, altValid, totalEdges, stride, style === 'streams');
    }

    this.tracksGroup.add(this.trailMesh);
    this.updateUniformsAndHeads();

    // Clear stale frame-time history and grant adaptive cooldown so mesh build spikes
    // NEVER trigger false Auto-quality downgrades after airport switches!
    this.frameTimes = [];
    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;
    this.adaptiveCooldownUntilMs = Math.max(this.adaptiveCooldownUntilMs, performance.now() + 2800);
    this.geometryRebuildCount++;

    const buildMs = performance.now() - t0;
    this.lastBuildStats = {
      vertexCount: stats.vertexCount,
      indexCount: stats.indexCount || 0,
      gpuBytes: stats.gpuBytes,
      buildMs,
      style,
    };
    return this.lastBuildStats;
  }

  _buildFineLinesMesh(dataset, coords, altValid, totalEdges, stride) {
    const THREE = this.THREE;
    const vCount = totalEdges * 2;
    const pos = new Float32Array(vCount * 3);
    const aSurfY = new Float32Array(vCount);
    const aTime = new Float32Array(vCount);
    const aAlt = new Float32Array(vCount);
    const aVrate = new Float32Array(vCount);
    const aGround = new Float32Array(vCount);
    const aSegIdx = new Float32Array(vCount);

    let v = 0;
    for (let s = 0; s < dataset.segments.length; s++) {
      const seg = dataset.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
      for (let i = start; i + 1 < end; i += step) {
        const i0 = i;
        const i1 = Math.min(i + step, end - 1);
        if (!altValid[i0] || !altValid[i1]) continue;

        pos[v * 3] = coords[i0 * 4];
        pos[v * 3 + 1] = coords[i0 * 4 + 1];
        pos[v * 3 + 2] = coords[i0 * 4 + 2];
        aSurfY[v] = coords[i0 * 4 + 3];
        aTime[v] = dataset.tOffsetSec[i0];
        aAlt[v] = Number.isFinite(dataset.altFt[i0]) ? dataset.altFt[i0] : 0;
        aVrate[v] = Number.isFinite(dataset.vrateFpm[i0]) ? dataset.vrateFpm[i0] : 0;
        aGround[v] = dataset.onGround[i0];
        aSegIdx[v] = s;
        v++;

        pos[v * 3] = coords[i1 * 4];
        pos[v * 3 + 1] = coords[i1 * 4 + 1];
        pos[v * 3 + 2] = coords[i1 * 4 + 2];
        aSurfY[v] = coords[i1 * 4 + 3];
        aTime[v] = dataset.tOffsetSec[i1];
        aAlt[v] = Number.isFinite(dataset.altFt[i1]) ? dataset.altFt[i1] : 0;
        aVrate[v] = Number.isFinite(dataset.vrateFpm[i1]) ? dataset.vrateFpm[i1] : 0;
        aGround[v] = dataset.onGround[i1];
        aSegIdx[v] = s;
        v++;
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSurfaceY', new THREE.BufferAttribute(aSurfY, 1));
    geom.setAttribute('aTimeSec', new THREE.BufferAttribute(aTime, 1));
    geom.setAttribute('aAltFt', new THREE.BufferAttribute(aAlt, 1));
    geom.setAttribute('aVrate', new THREE.BufferAttribute(aVrate, 1));
    geom.setAttribute('aGround', new THREE.BufferAttribute(aGround, 1));
    geom.setAttribute('aSegIdx', new THREE.BufferAttribute(aSegIdx, 1));

    const mat = new THREE.ShaderMaterial({
      vertexShader: TRAIL_VERTEX_SHADER,
      fragmentShader: TRAIL_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uPlayheadSec: { value: this.playheadSec },
        uExposureSec: { value: this.exposureSec },
        uGamma: { value: this.gamma },
        uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
        uBaseOpacity: { value: this._computeAdaptiveOpacity() },
        uColorMode: { value: this.colorMode },
        uSelectedSeg: { value: -1.0 },
      },
    });

    this.trailMesh = new THREE.LineSegments(geom, mat);
    this.trailMesh.frustumCulled = false;
    const gpuBytes =
      pos.byteLength + aSurfY.byteLength + aTime.byteLength + aAlt.byteLength +
      aVrate.byteLength + aGround.byteLength + aSegIdx.byteLength;
    return { vertexCount: vCount, gpuBytes };
  }

  _buildRibbonMesh(dataset, coords, altValid, totalEdges, stride, isStream) {
    const THREE = this.THREE;
    const vCount = totalEdges * 4;
    const iCount = totalEdges * 6;
    const pos = new Float32Array(vCount * 3);
    const aSurfY = new Float32Array(vCount);
    const aTangent = new Float32Array(vCount * 3);
    const aSide = new Float32Array(vCount);
    const aTime = new Float32Array(vCount);
    const aAlt = new Float32Array(vCount);
    const aVrate = new Float32Array(vCount);
    const aGround = new Float32Array(vCount);
    const aSegIdx = new Float32Array(vCount);
    const aArcKm = new Float32Array(vCount);
    const indices = new Uint32Array(iCount);

    let v = 0;
    let idx = 0;

    for (let s = 0; s < dataset.segments.length; s++) {
      const seg = dataset.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;
      let arcKm = 0;

      for (let i = start; i + 1 < end; i += step) {
        const i0 = i;
        const i1 = Math.min(i + step, end - 1);
        if (!altValid[i0] || !altValid[i1]) continue;
        const b0 = i0 * 4;
        const b1 = i1 * 4;

        const dx = coords[b1] - coords[b0];
        const dy = coords[b1 + 1] - coords[b0 + 1];
        const dz = coords[b1 + 2] - coords[b0 + 2];
        const segLen = Math.hypot(dx, dy, dz);
        const invLen = segLen > 1e-6 ? 1 / segLen : 1;
        const tx = dx * invLen;
        const ty = dy * invLen;
        const tz = dz * invLen;

        const arc0 = arcKm;
        arcKm += segLen;
        const arc1 = arcKm;

        const vb = v;
        const alt0 = Number.isFinite(dataset.altFt[i0]) ? dataset.altFt[i0] : 0;
        const alt1 = Number.isFinite(dataset.altFt[i1]) ? dataset.altFt[i1] : 0;
        const vr0 = Number.isFinite(dataset.vrateFpm[i0]) ? dataset.vrateFpm[i0] : 0;
        const vr1 = Number.isFinite(dataset.vrateFpm[i1]) ? dataset.vrateFpm[i1] : 0;

        // 4 vertices: (i0, -1), (i0, +1), (i1, -1), (i1, +1)
        const emit = (bi, side, tSec, altF, vrF, gnd, arc) => {
          pos[v * 3] = coords[bi];
          pos[v * 3 + 1] = coords[bi + 1];
          pos[v * 3 + 2] = coords[bi + 2];
          aSurfY[v] = coords[bi + 3];
          aTangent[v * 3] = tx;
          aTangent[v * 3 + 1] = ty;
          aTangent[v * 3 + 2] = tz;
          aSide[v] = side;
          aTime[v] = tSec;
          aAlt[v] = altF;
          aVrate[v] = vrF;
          aGround[v] = gnd;
          aSegIdx[v] = s;
          aArcKm[v] = arc;
          v++;
        };

        emit(b0, -1, dataset.tOffsetSec[i0], alt0, vr0, dataset.onGround[i0], arc0);
        emit(b0, +1, dataset.tOffsetSec[i0], alt0, vr0, dataset.onGround[i0], arc0);
        emit(b1, -1, dataset.tOffsetSec[i1], alt1, vr1, dataset.onGround[i1], arc1);
        emit(b1, +1, dataset.tOffsetSec[i1], alt1, vr1, dataset.onGround[i1], arc1);

        indices[idx++] = vb;
        indices[idx++] = vb + 1;
        indices[idx++] = vb + 2;
        indices[idx++] = vb + 2;
        indices[idx++] = vb + 1;
        indices[idx++] = vb + 3;
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSurfaceY', new THREE.BufferAttribute(aSurfY, 1));
    geom.setAttribute('aTangent', new THREE.BufferAttribute(aTangent, 3));
    geom.setAttribute('aSide', new THREE.BufferAttribute(aSide, 1));
    geom.setAttribute('aTimeSec', new THREE.BufferAttribute(aTime, 1));
    geom.setAttribute('aAltFt', new THREE.BufferAttribute(aAlt, 1));
    geom.setAttribute('aVrate', new THREE.BufferAttribute(aVrate, 1));
    geom.setAttribute('aGround', new THREE.BufferAttribute(aGround, 1));
    geom.setAttribute('aSegIdx', new THREE.BufferAttribute(aSegIdx, 1));
    geom.setAttribute('aArcKm', new THREE.BufferAttribute(aArcKm, 1));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));

    const mat = new THREE.ShaderMaterial({
      vertexShader: RIBBON_VERTEX_SHADER,
      fragmentShader: RIBBON_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uPlayheadSec: { value: this.playheadSec },
        uExposureSec: { value: this.exposureSec },
        uGamma: { value: this.gamma },
        uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
        uBaseOpacity: { value: this._computeAdaptiveOpacity() },
        uColorMode: { value: this.colorMode },
        uSelectedSeg: { value: -1.0 },
        uTrailWidth: { value: this.trailWidthKm },
        uStreamMode: { value: isStream ? 1.0 : 0.0 },
        uAnimTime: { value: this.animTimeSec },
      },
    });

    this.trailMesh = new THREE.Mesh(geom, mat);
    this.trailMesh.frustumCulled = false;
    const gpuBytes =
      pos.byteLength + aSurfY.byteLength + aTangent.byteLength + aSide.byteLength +
      aTime.byteLength + aAlt.byteLength + aVrate.byteLength + aGround.byteLength +
      aSegIdx.byteLength + aArcKm.byteLength + indices.byteLength;
    return { vertexCount: vCount, indexCount: iCount, gpuBytes };
  }

  /**
   * M3.4 Volumetric Continuous Spatial Tubes:
   * Uses shared vertex rings (8 sides in High/Auto, 6 sides in Balanced/Perf) and
   * parallel-transport (Bishop) frames with directional + specular + Fresnel shading.
   */
  _buildSpatialTubesMesh(dataset, coords, altValid, stride) {
    const THREE = this.THREE;
    const sides = this.getTubeSides();
    const cosA = new Float32Array(sides);
    const sinA = new Float32Array(sides);
    for (let k = 0; k < sides; k++) {
      const ang = (k / sides) * Math.PI * 2;
      cosA[k] = Math.cos(ang);
      sinA[k] = Math.sin(ang);
    }

    // Pass 1: collect contiguous valid runs (never bridging missing-altitude gaps)
    const runs = [];
    let totalRings = 0;
    let totalEdges = 0;

    for (let s = 0; s < dataset.segments.length; s++) {
      const seg = dataset.segments[s];
      const start = seg.offset;
      const end = start + seg.count;
      const step = stride <= 1 || seg.count <= 4 ? 1 : stride;

      let run = [];
      for (let i = start; i < end; i += step) {
        if (altValid[i]) {
          run.push(i);
        } else {
          if (run.length >= 2) {
            runs.push({ segIdx: s, indices: run });
            totalRings += run.length;
            totalEdges += run.length - 1;
          }
          run = [];
        }
      }
      // Ensure final segment vertex is included when stride > 1
      const last = end - 1;
      if (last > start && altValid[last] && (run.length === 0 || run[run.length - 1] !== last)) {
        run.push(last);
      }
      if (run.length >= 2) {
        runs.push({ segIdx: s, indices: run });
        totalRings += run.length;
        totalEdges += run.length - 1;
      }
    }

    const vCount = totalRings * sides;
    const iCount = totalEdges * sides * 6;
    const pos = new Float32Array(vCount * 3);
    const aSurfY = new Float32Array(vCount);
    const aRadial = new Float32Array(vCount * 3);
    const aTime = new Float32Array(vCount);
    const aAlt = new Float32Array(vCount);
    const aVrate = new Float32Array(vCount);
    const aGround = new Float32Array(vCount);
    const aSegIdx = new Float32Array(vCount);
    const indices = new Uint32Array(iCount);

    let v = 0;
    let idx = 0;

    for (const run of runs) {
      const rIdx = run.indices;
      const rLen = rIdx.length;
      const runPts = new Float32Array(rLen * 3);
      for (let r = 0; r < rLen; r++) {
        const b = rIdx[r] * 4;
        runPts[r * 3] = coords[b];
        runPts[r * 3 + 1] = coords[b + 3] + coords[b + 1] * this.verticalScale;
        runPts[r * 3 + 2] = coords[b + 2];
      }

      const frames = buildParallelTransportFrames(runPts, rLen);
      const ringBaseVertex = v;

      for (let r = 0; r < rLen; r++) {
        const pi = rIdx[r];
        const b = pi * 4;
        const ux = frames.u[r * 3], uy = frames.u[r * 3 + 1], uz = frames.u[r * 3 + 2];
        const wx = frames.w[r * 3], wy = frames.w[r * 3 + 1], wz = frames.w[r * 3 + 2];
        const altVal = Number.isFinite(dataset.altFt[pi]) ? dataset.altFt[pi] : 0;
        const vrVal = Number.isFinite(dataset.vrateFpm[pi]) ? dataset.vrateFpm[pi] : 0;
        const tVal = dataset.tOffsetSec[pi];
        const gVal = dataset.onGround[pi];

        for (let k = 0; k < sides; k++) {
          const rx = ux * cosA[k] + wx * sinA[k];
          const ry = uy * cosA[k] + wy * sinA[k];
          const rz = uz * cosA[k] + wz * sinA[k];
          pos[v * 3] = coords[b];
          pos[v * 3 + 1] = coords[b + 1];
          pos[v * 3 + 2] = coords[b + 2];
          aSurfY[v] = coords[b + 3];
          aRadial[v * 3] = rx;
          aRadial[v * 3 + 1] = ry;
          aRadial[v * 3 + 2] = rz;
          aTime[v] = tVal;
          aAlt[v] = altVal;
          aVrate[v] = vrVal;
          aGround[v] = gVal;
          aSegIdx[v] = run.segIdx;
          v++;
        }
      }

      // Connect consecutive shared rings smoothly
      for (let r = 0; r + 1 < rLen; r++) {
        const r0 = ringBaseVertex + r * sides;
        const r1 = ringBaseVertex + (r + 1) * sides;
        for (let k = 0; k < sides; k++) {
          const kNext = (k + 1) % sides;
          const a0 = r0 + k;
          const b0 = r0 + kNext;
          const a1 = r1 + k;
          const b1 = r1 + kNext;
          indices[idx++] = a0;
          indices[idx++] = b0;
          indices[idx++] = a1;
          indices[idx++] = a1;
          indices[idx++] = b0;
          indices[idx++] = b1;
        }
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSurfaceY', new THREE.BufferAttribute(aSurfY, 1));
    geom.setAttribute('aRadial', new THREE.BufferAttribute(aRadial, 3));
    geom.setAttribute('aTimeSec', new THREE.BufferAttribute(aTime, 1));
    geom.setAttribute('aAltFt', new THREE.BufferAttribute(aAlt, 1));
    geom.setAttribute('aVrate', new THREE.BufferAttribute(aVrate, 1));
    geom.setAttribute('aGround', new THREE.BufferAttribute(aGround, 1));
    geom.setAttribute('aSegIdx', new THREE.BufferAttribute(aSegIdx, 1));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));

    const mat = new THREE.ShaderMaterial({
      vertexShader: TUBE_VERTEX_SHADER,
      fragmentShader: TUBE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.FrontSide,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uPlayheadSec: { value: this.playheadSec },
        uExposureSec: { value: this.exposureSec },
        uGamma: { value: this.gamma },
        uStaticMode: { value: this.staticMode ? 1.0 : 0.0 },
        uBaseOpacity: { value: this._computeAdaptiveOpacity() },
        uColorMode: { value: this.colorMode },
        uSelectedSeg: { value: -1.0 },
        uTrailWidth: { value: this.trailWidthKm },
      },
    });

    this.trailMesh = new THREE.Mesh(geom, mat);
    this.trailMesh.frustumCulled = false;
    const gpuBytes =
      pos.byteLength + aSurfY.byteLength + aRadial.byteLength + aTime.byteLength +
      aAlt.byteLength + aVrate.byteLength + aGround.byteLength + aSegIdx.byteLength + indices.byteLength;
    return { vertexCount: vCount, indexCount: iCount, gpuBytes };
  }

  _computeAdaptiveOpacity() {
    const segs = this.dataset ? Math.max(this.dataset.segmentCount, 1) : 1;
    const modeFactor = this.staticMode ? 0.65 : 1.0;
    const autoAlpha = Math.max(0.055, Math.min(0.72, (3.8 / Math.sqrt(segs)) * modeFactor));
    return Math.min(0.95, autoAlpha * this.intensity);
  }

  setTemporalParams({ playheadSec, exposureSec, gamma, staticMode, intensity, colorMode }) {
    if (playheadSec != null) this.playheadSec = playheadSec;
    if (exposureSec != null) this.exposureSec = exposureSec;
    if (gamma != null) this.gamma = gamma;
    if (staticMode != null) this.staticMode = staticMode;
    if (intensity != null) this.intensity = intensity;
    if (colorMode != null) this.colorMode = colorMode;
    this.updateUniformsAndHeads();
  }

  setSelectedSegmentIndex(segIdx) {
    this.selectedSegIdx = segIdx;
    if (this.trailMesh) {
      this.trailMesh.material.uniforms.uSelectedSeg.value = segIdx >= 0 ? segIdx : -1.0;
    }
    if (segIdx < 0) {
      this._clearSelectionSprite();
    }
    this.updateUniformsAndHeads();
  }

  /**
   * Show a compact temporary floating callout label right beside the selected trajectory.
   * M3.4: Uses hardware depthTest: true (renderOrder 15 < panel renderOrder 20) so closer
   * spatial panels cleanly occlude distant selected-aircraft labels.
   */
  setSelectedCallout(title, subtitle) {
    this._clearSelectionSprite();
    if (!title || this.selectedSegIdx < 0) return;
    const mesh = makeLabelBillboard(this.THREE, title, subtitle, {
      width: 512,
      height: 128,
      fontSize: 40,
      subSize: 25,
      color: '#fef08a',
      subColor: '#e2e8f0',
      pill: true,
      bg: 'rgba(7, 11, 20, 0.94)',
      border: 'rgba(251, 191, 36, 0.95)',
      depthTest: true,
      category: 'aircraft',
      angularSize: 0.088,
      minWorldM: 0.13,
      maxWorldM: 0.38,
      desktopScaleKm: 15.0,
    });
    mesh.renderOrder = 15;
    mesh.visible = this.labelSettings.global && this.labelSettings.aircraft;
    this.selectionSprite = mesh;
    this.tracksGroup.add(mesh);
    this._updateSelectionSpritePosition();
  }

  _clearSelectionSprite() {
    if (this.selectionSprite) {
      this.tracksGroup.remove(this.selectionSprite);
      if (this.selectionSprite.geometry) this.selectionSprite.geometry.dispose();
      if (this.selectionSprite.material.map) this.selectionSprite.material.map.dispose();
      this.selectionSprite.material.dispose();
      this.selectionSprite = null;
    }
  }

  _updateSelectionSpritePosition() {
    if (!this.selectionSprite || this.selectedSegIdx < 0 || !this.dataset || !this.sceneCoords) return;

    // Prefer the selected aircraft's live active head position if currently visible
    let found = false;
    for (let i = 0; i < this.activeHeadCount; i++) {
      if (this.headSegMap[i] === this.selectedSegIdx) {
        const b = i * 4;
        const y = this.headCenter[b + 3] + this.headCenter[b + 1] * this.verticalScale;
        this.selectionSprite.position.set(this.headCenter[b], y + 1.8, this.headCenter[b + 2]);
        found = true;
        break;
      }
    }

    // Fallback to the latest visible point of the selected segment
    if (!found) {
      const seg = this.dataset.segments[this.selectedSegIdx];
      if (seg && seg.count > 0) {
        const idx = seg.offset + Math.floor(seg.count * 0.65);
        const b = idx * 4;
        const y = this.sceneCoords[b + 3] + this.sceneCoords[b + 1] * this.verticalScale;
        this.selectionSprite.position.set(this.sceneCoords[b], y + 1.8, this.sceneCoords[b + 2]);
      }
    }
  }

  /**
   * Render the complete available selected trajectory using the active trajectory style
   * (Lines, Ribbons, Streams, or Volumetric Tubes) with matching Width, Glow, Color Palette,
   * and Vertical Exaggeration — eliminating the abrupt thin-line transition at the radius edge.
   */
  setSelectedFullRoute(segment) {
    this.clearSelectedRoute();
    if (!segment || !segment.points || segment.points.length < 2 || !this.frame) return;
    this.selectedFullRouteSegment = segment;

    const pts = segment.points;
    const n = pts.length;
    const coords = new Float32Array(n * 4);
    const altValid = new Uint8Array(n);
    const tOffsetSec = new Float32Array(n);
    const altFt = new Float32Array(n);
    const vrateFpm = new Float32Array(n);
    const onGround = new Uint8Array(n);
    const tmp = [0, 0, 0, 0];
    const t0Ms = pts[0].observed_at_ms ?? 0;

    let validEdges = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const alt = p.baro_alt_ft ?? p.geom_alt_ft;
      const gnd = p.on_ground ? 1 : 0;
      const valid = hasRenderableAltitude(alt, gnd);
      altValid[i] = valid ? 1 : 0;
      const altM = gnd === 1 ? this.frame.originAltM : valid ? alt * FEET_TO_METERS : this.frame.originAltM;
      this.frame.toSceneCurvedKm(p.latitude_e6 * 1e-6, p.longitude_e6 * 1e-6, altM, tmp);
      coords[i * 4] = tmp[0];
      coords[i * 4 + 1] = tmp[1];
      coords[i * 4 + 2] = tmp[2];
      coords[i * 4 + 3] = tmp[3];
      tOffsetSec[i] = ((p.observed_at_ms ?? t0Ms) - t0Ms) * 0.001;
      altFt[i] = valid && alt != null ? alt : NaN;
      vrateFpm[i] = p.vertical_rate_fpm != null ? p.vertical_rate_fpm : 0;
      onGround[i] = gnd;
      if (i > 0 && altValid[i - 1] && altValid[i]) validEdges++;
    }
    if (validEdges === 0) return;

    const miniDs = {
      segments: [{ offset: 0, count: n }],
      tOffsetSec,
      altFt,
      vrateFpm,
      onGround,
    };

    // Temporarily borrow the active trail mesh builder so full-route geometry & shaders
    // match the exact active style (Lines, Ribbons, Streams, or Volumetric Tubes)!
    const prevTrailMesh = this.trailMesh;
    this.trailMesh = null;
    const style = this.effectiveTrailStyle || this.trailStyle;
    if (style === 'lines') {
      this._buildFineLinesMesh(miniDs, coords, altValid, validEdges, 1);
    } else if (style === 'tubes') {
      this._buildSpatialTubesMesh(miniDs, coords, altValid, 1);
    } else {
      this._buildRibbonMesh(miniDs, coords, altValid, validEdges, 1, style === 'streams');
    }
    this.routeMesh = this.trailMesh;
    this.trailMesh = prevTrailMesh;

    if (this.routeMesh) {
      const u = this.routeMesh.material.uniforms;
      u.uStaticMode.value = 1.0;
      u.uSelectedSeg.value = 0.0;
      u.uBaseOpacity.value = Math.max(0.55, this._computeAdaptiveOpacity());
      this.routeMesh.userData._routeStyle = style;
      this.tracksGroup.add(this.routeMesh);
    }

    // Dim all regional segments (including the duplicate regional slice of the selected aircraft)
    // so routeMesh is the single seamless, non-overlapping full trajectory.
    if (this.trailMesh && this.selectedSegIdx >= 0) {
      this.trailMesh.material.uniforms.uSelectedSeg.value = 999999.0;
    }
  }

  clearSelectedRoute() {
    this.selectedFullRouteSegment = null;
    if (this.routeMesh) {
      this.tracksGroup.remove(this.routeMesh);
      this.routeMesh.geometry.dispose();
      this.routeMesh.material.dispose();
      this.routeMesh = null;
    }
    if (this.trailMesh && this.selectedSegIdx >= 0) {
      this.trailMesh.material.uniforms.uSelectedSeg.value = this.selectedSegIdx;
    }
  }

  updateUniformsAndHeads() {
    const adaptOp = this._computeAdaptiveOpacity();
    if (this.trailMesh) {
      const u = this.trailMesh.material.uniforms;
      u.uPlayheadSec.value = this.playheadSec;
      u.uExposureSec.value = this.exposureSec;
      u.uGamma.value = this.gamma;
      u.uStaticMode.value = this.staticMode ? 1.0 : 0.0;
      u.uBaseOpacity.value = adaptOp;
      u.uColorMode.value = this.colorMode;
    }
    if (this.routeMesh) {
      const ru = this.routeMesh.material.uniforms;
      ru.uBaseOpacity.value = Math.max(0.55, adaptOp);
      ru.uColorMode.value = this.colorMode;
    }

    if (!this.dataset || !this.sceneCoords || this.staticMode) {
      this.activeHeadCount = 0;
      this.headMesh.geometry.setDrawRange(0, 0);
      this._updateSelectionSpritePosition();
      return;
    }

    const ds = this.dataset;
    const coords = this.sceneCoords;
    const tNow = this.playheadSec;
    const tArr = ds.tOffsetSec;
    let count = 0;

    for (let s = 0; s < ds.segments.length && count < MAX_ACTIVE_HEADS; s++) {
      const seg = ds.segments[s];
      if (seg.count < 2) continue;
      const iStart = seg.offset;
      const iEnd = iStart + seg.count - 1;
      if (tNow < tArr[iStart] || tNow > tArr[iEnd]) continue;

      let lo = iStart;
      let hi = iEnd;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (tArr[mid] <= tNow) lo = mid;
        else hi = mid;
      }

      // Skip rendering an interpolated aircraft head across a missing-altitude observation gap
      if (this.pointAltValid && (!this.pointAltValid[lo] || !this.pointAltValid[hi])) continue;

      const t0 = tArr[lo];
      const t1 = tArr[hi];
      const span = Math.max(t1 - t0, 1e-4);
      const frac = Math.max(0, Math.min(1, (tNow - t0) / span));

      const b0 = lo * 4;
      const b1 = hi * 4;
      const px = coords[b0] + (coords[b1] - coords[b0]) * frac;
      const py = coords[b0 + 1] + (coords[b1 + 1] - coords[b0 + 1]) * frac;
      const pz = coords[b0 + 2] + (coords[b1 + 2] - coords[b0 + 2]) * frac;
      const surfY = coords[b0 + 3] + (coords[b1 + 3] - coords[b0 + 3]) * frac;

      // Stabilized 3D motion direction vector (prevents erratic ADS-B taxi heading flips on ground)
      const isGround = ds.onGround[lo] === 1 || ds.onGround[hi] === 1;
      computeStabilizedHeading(coords, iStart, iEnd, lo, hi, isGround, this._tmpDir);
      const dx = this._tmpDir[0];
      const dy = this._tmpDir[1];
      const dz = this._tmpDir[2];

      const altVal = Number.isFinite(ds.altFt[lo]) ? ds.altFt[lo] : 0;
      const vrVal = Number.isFinite(ds.vrateFpm[lo]) ? ds.vrateFpm[lo] : 0;
      const gndVal = ds.onGround[lo];
      const selVal = s === this.selectedSegIdx ? 1.0 : 0.0;

      this.headCenter[count * 4] = px;
      this.headCenter[count * 4 + 1] = py;
      this.headCenter[count * 4 + 2] = pz;
      this.headCenter[count * 4 + 3] = surfY;
      this.headSegMap[count] = s;

      const vb = count * 4;
      for (let c = 0; c < 4; c++) {
        const vi = vb + c;
        this.headPos[vi * 3] = px;
        this.headPos[vi * 3 + 1] = py;
        this.headPos[vi * 3 + 2] = pz;
        this.headSurfY[vi] = surfY;
        this.headDir[vi * 3] = dx;
        this.headDir[vi * 3 + 1] = dy;
        this.headDir[vi * 3 + 2] = dz;
        this.headAlt[vi] = altVal;
        this.headVr[vi] = vrVal;
        this.headGnd[vi] = gndVal;
        this.headSel[vi] = selVal;
      }
      count++;
    }

    this.activeHeadCount = count;
    const g = this.headMesh.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.aSurfaceY.needsUpdate = true;
    g.attributes.aDir.needsUpdate = true;
    g.attributes.aAltFt.needsUpdate = true;
    g.attributes.aVrate.needsUpdate = true;
    g.attributes.aGround.needsUpdate = true;
    g.attributes.aSelected.needsUpdate = true;
    g.setDrawRange(0, count * 6);
    this._updateSelectionSpritePosition();
  }

  _pickAtScreen(clientX, clientY) {
    if (!this.dataset || !this.sceneCoords || !this.onSelectSegment) return;
    const canvas = this.sceneEl.canvas;
    const cam = this.camEl.getObject3D('camera');
    if (!canvas || !cam) return;

    const rect = canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -((clientY - rect.top) / rect.height) * 2 + 1;

    const THREE = this.THREE;
    const v = new THREE.Vector3();
    let bestSeg = -1;
    let bestDistSq = 0.0022;

    // 0. Check nearby airport markers first on desktop click
    if (this.onSelectAirport && this.nearbyMarkers.length > 0) {
      let bestAp = null;
      let bestApD2 = 0.0018;
      for (const m of this.nearbyMarkers) {
        v.set(m.localPos[0], m.localPos[1], m.localPos[2]).multiplyScalar(this.spatialScale);
        v.project(cam);
        if (v.z < -1 || v.z > 1) continue;
        const dx = v.x - nx;
        const dy = v.y - ny;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestApD2) {
          bestApD2 = d2;
          bestAp = m;
        }
      }
      if (bestAp) {
        this.onSelectAirport(bestAp.item);
        return;
      }
    }

    // 1. Check active head particles first
    for (let i = 0; i < this.activeHeadCount; i++) {
      const b = i * 4;
      const y = this.headCenter[b + 3] + this.headCenter[b + 1] * this.verticalScale;
      v.set(this.headCenter[b], y, this.headCenter[b + 2]).multiplyScalar(this.spatialScale);
      v.project(cam);
      if (v.z < -1 || v.z > 1) continue;
      const dx = v.x - nx;
      const dy = v.y - ny;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestSeg = this.headSegMap[i];
      }
    }

    if (bestSeg < 0) {
      const ds = this.dataset;
      const coords = this.sceneCoords;
      const stride = Math.max(1, Math.floor(ds.pointCount / 25000));
      for (let s = 0; s < ds.segments.length; s++) {
        const seg = ds.segments[s];
        const end = seg.offset + seg.count;
        for (let i = seg.offset; i < end; i += stride) {
          if (!this.staticMode) {
            const age = this.playheadSec - ds.tOffsetSec[i];
            if (age < 0 || age > this.exposureSec) continue;
          }
          const b = i * 4;
          const y = coords[b + 3] + coords[b + 1] * this.verticalScale;
          v.set(coords[b], y, coords[b + 2]).multiplyScalar(this.spatialScale);
          v.project(cam);
          if (v.z < -1 || v.z > 1) continue;
          const dx = v.x - nx;
          const dy = v.y - ny;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestSeg = s;
          }
        }
      }
    }

    if (bestSeg >= 0) {
      // Clicking the already-selected trajectory again deselects it
      if (bestSeg === this.selectedSegIdx) {
        this.onSelectSegment(-1, null);
      } else {
        this.onSelectSegment(bestSeg, this.dataset.segments[bestSeg]);
      }
    } else if (this.selectedSegIdx >= 0 || this.selectedAirportCode) {
      // Clicking empty space clears selection immediately
      this.onSelectSegment(-1, null);
    }
  }

  tick(dtMs) {
    const now = performance.now();
    const frameMs = now - this.lastFrameTs;
    this.lastFrameTs = now;
    // Ignore huge single-frame pauses (>120ms, e.g. tab switch) while counting missed deadlines (>16.7ms)
    if (frameMs > 0 && frameMs < 120) {
      this.frameTimes.push(frameMs);
      if (this.frameTimes.length > 180) this.frameTimes.shift();
      if (frameMs > 16.7) this.longFrameCount++;
    }

    // Orient & scale observer-facing billboards & update adaptive geographic LOD (throttled)
    if (!this.diagnosticMode) {
      this._updateLabelBillboards();
      this._labelFrameCounter = (this._labelFrameCounter + 1) % 15;
      if (this._labelFrameCounter === 0 && this.geoLayer) {
        const inVr = this.sceneEl.is('vr-mode') || this.worldObj.scale.x < 0.9;
        const effDistKm = inVr
          ? Math.max(2, 2.2 / Math.max(1e-4, this.worldObj.scale.x))
          : this.orbitDist;
        this.geoLayer.updateLodForDistance(effDistKm);
      }
    }

    // Advance shader animation clock (for Flowing Streams pulses & comet shimmer)
    const dtSec = Math.min(dtMs * 0.001, 0.1);
    this.animTimeSec += dtSec;
    this.headMat.uniforms.uAnimTime.value = this.animTimeSec;
    if (this.trailMesh && this.trailMesh.material.uniforms.uAnimTime) {
      this.trailMesh.material.uniforms.uAnimTime.value = this.animTimeSec;
    }
    if (this.routeMesh && this.routeMesh.material.uniforms.uAnimTime) {
      this.routeMesh.material.uniforms.uAnimTime.value = this.animTimeSec;
    }
    if (this.flowLayer && this.effectiveFlowMode !== 'individual') {
      this.flowLayer.setIntensity(this.intensity);
      this.flowLayer.tick(dtSec, true);
    }

    // Smooth WASD / QE keyboard navigation on desktop
    if (!this.sceneEl.is('vr-mode') && this.keys.size > 0) {
      const speed = this.orbitDist * 0.65 * dtSec;
      const cosY = Math.cos(this.orbitYaw);
      const sinY = Math.sin(this.orbitYaw);
      let moved = false;

      if (this.keys.has('KeyW')) {
        this.orbitTarget.x -= sinY * speed;
        this.orbitTarget.z -= cosY * speed;
        moved = true;
      }
      if (this.keys.has('KeyS')) {
        this.orbitTarget.x += sinY * speed;
        this.orbitTarget.z += cosY * speed;
        moved = true;
      }
      if (this.keys.has('KeyA')) {
        this.orbitTarget.x -= cosY * speed;
        this.orbitTarget.z += sinY * speed;
        moved = true;
      }
      if (this.keys.has('KeyD')) {
        this.orbitTarget.x += cosY * speed;
        this.orbitTarget.z -= sinY * speed;
        moved = true;
      }
      if (this.keys.has('KeyE')) {
        this.orbitTarget.y += speed * 0.5;
        moved = true;
      }
      if (this.keys.has('KeyQ')) {
        this.orbitTarget.y = Math.max(0, this.orbitTarget.y - speed * 0.5);
        moved = true;
      }
      if (moved) this.applyCamera();
    }
  }

  /**
   * 3D world-space ray picking for VR laser pointers.
   * Returns { segIdx, distance, hitPoint } or null.
   */
  pickByRay(rayOrigin, rayDir, invokeCallback = true) {
    if (!this.dataset || !this.sceneCoords) return null;
    const THREE = this.THREE;
    const pWorld = new THREE.Vector3();
    const toPt = new THREE.Vector3();
    const matWorld = this.worldObj.matrixWorld;
    this.worldObj.updateMatrixWorld(true);

    let bestSeg = -1;
    let bestAngle = 0.065;
    let bestDist = 4.5;
    let bestPoint = null;

    for (let i = 0; i < this.activeHeadCount; i++) {
      const b = i * 4;
      const y = this.headCenter[b + 3] + this.headCenter[b + 1] * this.verticalScale;
      pWorld.set(this.headCenter[b], y, this.headCenter[b + 2]).applyMatrix4(matWorld);
      toPt.subVectors(pWorld, rayOrigin);
      const dist = toPt.length();
      if (dist < 0.05) continue;
      const proj = toPt.dot(rayDir);
      if (proj <= 0) continue;
      const perp = Math.sqrt(Math.max(0, dist * dist - proj * proj));
      const angle = perp / proj;
      if (angle < bestAngle) {
        bestAngle = angle;
        bestSeg = this.headSegMap[i];
        bestDist = proj;
        bestPoint = pWorld.clone();
      }
    }

    if (bestSeg < 0) {
      const ds = this.dataset;
      const coords = this.sceneCoords;
      const stride = Math.max(1, Math.floor(ds.pointCount / 20000));
      for (let s = 0; s < ds.segments.length; s++) {
        const seg = ds.segments[s];
        const end = seg.offset + seg.count;
        for (let i = seg.offset; i < end; i += stride) {
          if (!this.staticMode) {
            const age = this.playheadSec - ds.tOffsetSec[i];
            if (age < 0 || age > this.exposureSec) continue;
          }
          const b = i * 4;
          const y = coords[b + 3] + coords[b + 1] * this.verticalScale;
          pWorld.set(coords[b], y, coords[b + 2]).applyMatrix4(matWorld);
          toPt.subVectors(pWorld, rayOrigin);
          const dist = toPt.length();
          if (dist < 0.05) continue;
          const proj = toPt.dot(rayDir);
          if (proj <= 0) continue;
          const perp = Math.sqrt(Math.max(0, dist * dist - proj * proj));
          const angle = perp / proj;
          if (angle < bestAngle) {
            bestAngle = angle;
            bestSeg = s;
            bestDist = proj;
            bestPoint = pWorld.clone();
          }
        }
      }
    }

    if (bestSeg >= 0) {
      if (invokeCallback && this.onSelectSegment) {
        this.onSelectSegment(bestSeg, this.dataset.segments[bestSeg]);
      }
      return { segIdx: bestSeg, distance: bestDist, hitPoint: bestPoint };
    }
    return null;
  }

  setQualityPreset(preset) {
    this.qualityPreset = preset;
    const renderer = this.sceneEl.renderer;
    const nativeDpr = Math.min(window.devicePixelRatio || 1, 2);
    let targetDpr = nativeDpr;
    let targetStride = 1;

    if (preset === 'high') {
      targetDpr = nativeDpr;
      targetStride = 1;
      this.adaptiveStyleLevel = 0;
    } else if (preset === 'balanced') {
      targetDpr = Math.min(nativeDpr, 1.0);
      targetStride = this.dataset && this.dataset.pointCount > 400000 ? 2 : 1;
      this.adaptiveStyleLevel = 0;
    } else if (preset === 'performance') {
      targetDpr = 0.85;
      targetStride = this.dataset && this.dataset.pointCount > 100000 ? 2 : 1;
      this.adaptiveStyleLevel = 0;
    } else {
      targetDpr = nativeDpr;
      targetStride = this.sceneEl.is('vr-mode') && this.dataset && this.dataset.pointCount > 650000 ? 2 : 1;
      this.adaptiveStyleLevel = 0;
    }

    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;
    this.adaptiveCooldownUntilMs = performance.now() + 2800;

    if (renderer && !this.sceneEl.is('vr-mode')) {
      renderer.setPixelRatio(targetDpr);
    }

    const nextStyle = this._resolveEffectiveTrailStyle();
    this._syncAdaptiveFlags(nextStyle);
    if (targetStride !== this.vertexStride || nextStyle !== this.effectiveTrailStyle) {
      this.vertexStride = targetStride;
      if (this.dataset) {
        this.setRegionalDataset(this.dataset);
      } else {
        this.effectiveTrailStyle = nextStyle;
      }
    }
  }

  /**
   * M3.3 Adaptive Quality Management:
   * - Never overwrites the user's requested `this.trailStyle`.
   * - Uses hysteresis, sustained frame-budget thresholds, and cooldowns to avoid oscillation.
   * - Prefers stride adaptation within the requested style before stepping down effective style.
   * - Automatically restores requested style & full stride when frame time recovers.
   */
  evaluateAdaptiveQuality() {
    if (this.qualityPreset !== 'auto' || !this.sceneEl.is('vr-mode')) return;
    const now = performance.now();
    if (now < this.adaptiveCooldownUntilMs) return;
    if (this.frameTimes.length < 45) return;

    const avgMs = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
    const maxStyleSteps = this.trailStyle === 'tubes' ? 2 : this.trailStyle === 'lines' ? 0 : 1;

    if (avgMs > 16.5) {
      this.adaptiveLowCount++;
      this.adaptiveHighCount = 0;
      if (this.adaptiveLowCount >= 4 && this.dataset && this.dataset.pointCount > 80000) {
        this.adaptiveLowCount = 0;
        let changed = false;
        let reason = '';
        if (this.vertexStride < 3) {
          this.vertexStride++;
          reason = `avg ${avgMs.toFixed(1)}ms > 16.5ms: stride ${this.vertexStride}x`;
          changed = true;
        } else if (this.adaptiveStyleLevel < maxStyleSteps) {
          this.adaptiveStyleLevel++;
          reason = `avg ${avgMs.toFixed(1)}ms > 16.5ms: effective ${this._resolveEffectiveTrailStyle()}`;
          changed = true;
        }
        if (changed) {
          this.adaptiveCooldownUntilMs = now + 3500;
          this.adaptiveTransitions.push({ ts: now, dir: 'down', reason, avgMs });
          if (this.adaptiveTransitions.length > 20) this.adaptiveTransitions.shift();
          this.setRegionalDataset(this.dataset);
        }
      }
    } else if (avgMs < 11.5) {
      this.adaptiveHighCount++;
      this.adaptiveLowCount = 0;
      if (this.adaptiveHighCount >= 6) {
        this.adaptiveHighCount = 0;
        let changed = false;
        let reason = '';
        if (this.adaptiveStyleLevel > 0) {
          this.adaptiveStyleLevel--;
          reason = `avg ${avgMs.toFixed(1)}ms < 11.5ms: restored ${this._resolveEffectiveTrailStyle()}`;
          changed = true;
        } else if (this.vertexStride > 1) {
          this.vertexStride--;
          reason = `avg ${avgMs.toFixed(1)}ms < 11.5ms: stride ${this.vertexStride}x`;
          changed = true;
        }
        if (changed && this.dataset) {
          this.adaptiveCooldownUntilMs = now + 3500;
          this.adaptiveTransitions.push({ ts: now, dir: 'up', reason, avgMs });
          if (this.adaptiveTransitions.length > 20) this.adaptiveTransitions.shift();
          this.setRegionalDataset(this.dataset);
        }
      }
    } else {
      this.adaptiveLowCount = 0;
      this.adaptiveHighCount = 0;
    }
  }

  getRenderMetrics() {
    const renderer = this.sceneEl.renderer;
    const info = renderer ? renderer.info : null;
    const n = this.frameTimes.length;
    let avgFrameMs = 0;
    let p50Ms = 0;
    let p95Ms = 0;
    let p99Ms = 0;
    let maxFrameMs = 0;
    if (n > 0) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        sum += this.frameTimes[i];
        if (this.frameTimes[i] > maxFrameMs) maxFrameMs = this.frameTimes[i];
      }
      avgFrameMs = sum / n;
      const sorted = this.frameTimes.slice().sort((a, b) => a - b);
      p50Ms = sorted[Math.floor(n * 0.5)] || 0;
      p95Ms = sorted[Math.min(n - 1, Math.floor(n * 0.95))] || 0;
      p99Ms = sorted[Math.min(n - 1, Math.floor(n * 0.99))] || 0;
    }
    const xrSession = renderer && renderer.xr && renderer.xr.getSession ? renderer.xr.getSession() : null;
    const xrFrameRate = xrSession && typeof xrSession.frameRate === 'number' ? xrSession.frameRate : null;

    return {
      avgFrameMs,
      p50Ms,
      p95Ms,
      p99Ms,
      maxFrameMs,
      jitterMs: Math.max(0, p95Ms - p50Ms),
      longFrameCount: this.longFrameCount,
      xrFrameRate,
      fps: avgFrameMs > 0 ? 1000 / avgFrameMs : 0,
      drawCalls: info ? info.render.calls : 0,
      triangles: info ? info.render.triangles : 0,
      lines: info ? info.render.lines : 0,
      points: info ? info.render.points : 0,
      geometries: info ? info.memory.geometries : 0,
      textures: info ? info.memory.textures : 0,
      activeHeads: this.activeHeadCount,
      qualityPreset: this.qualityPreset,
      trailStyle: this.trailStyle,
      effectiveTrailStyle: this.effectiveTrailStyle,
      routeStyle: this.routeMesh ? this.routeMesh.userData._routeStyle || null : null,
      tubeSides: this.getTubeSides(),
      adaptiveReduced: this.adaptiveReduced,
      adaptiveReason: this.adaptiveReason,
      adaptiveTransitions: this.adaptiveTransitions.length,
      geometryRebuildCount: this.geometryRebuildCount,
      diagnosticMode: this.diagnosticMode,
      geo: this.geoLayer ? this.geoLayer.getMetrics() : null,
      flowMode: this.effectiveFlowMode,
      flow: this.flowLayer ? { ...this.flowLayer.stats } : null,
      flowMeta: this.flowLayer ? this.flowLayer.meta : null,
      pipeline: { ...this.lastPipelineStats },
      trailWidthKm: this.trailWidthKm,
      contextVisible: this.contextVisible,
      labelSettings: { ...this.labelSettings },
      vertexStride: this.vertexStride,
      pixelRatio: renderer ? renderer.getPixelRatio() : 1,
      inVr: this.sceneEl.is('vr-mode'),
      jsHeapMb: performance.memory ? performance.memory.usedJSHeapSize / (1024 * 1024) : null,
    };
  }
}
