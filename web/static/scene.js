// Batched GPU WebGL renderer and desktop/WebXR-compatible camera controller for FlightShadow.
// Follows VRiemann's A-Frame + Three.js BufferGeometry + ShaderMaterial pattern.

import { FEET_TO_METERS, LocalEnuFrame } from './geo.js';
import {
  HEAD_FRAGMENT_SHADER,
  HEAD_VERTEX_SHADER,
  ROUTE_FRAGMENT_SHADER,
  ROUTE_VERTEX_SHADER,
  TRAIL_FRAGMENT_SHADER,
  TRAIL_VERTEX_SHADER,
} from './shaders.js';

const MAX_ACTIVE_HEADS = 16384;

export class FlightShadowScene {
  constructor(sceneEl, worldEl, rigEl, camEl, onSelectSegment) {
    this.sceneEl = sceneEl;
    this.worldEl = worldEl;
    this.rigEl = rigEl;
    this.camEl = camEl;
    this.onSelectSegment = onSelectSegment;

    this.THREE = window.THREE;
    this.worldObj = worldEl.object3D;

    // Groups inside #world
    this.refGroup = new this.THREE.Group();
    this.refGroup.name = 'airport-reference';
    this.worldObj.add(this.refGroup);

    this.tracksGroup = new this.THREE.Group();
    this.tracksGroup.name = 'trajectories';
    this.worldObj.add(this.tracksGroup);

    // Current state
    this.frame = null; // LocalEnuFrame
    this.dataset = null;
    this.sceneCoords = null; // Float32Array [x, y, z] per dataset point (in km)
    this.trailMesh = null;
    this.routeMesh = null;
    this.selectedSegIdx = -1;

    // Render parameters
    this.verticalScale = 2.5; // Slight vertical lift makes airport fountains legible in 3D
    this.playheadSec = 3600;
    this.exposureSec = 3600;
    this.gamma = 1.6;
    this.staticMode = false;
    this.intensity = 1.0;
    this.colorMode = 0; // 0 = flow, 1 = altitude, 2 = age
    this.qualityPreset = 'auto';
    this.vertexStride = 1;
    this.adaptiveLowCount = 0;
    this.adaptiveHighCount = 0;

    // Desktop orbit camera state (operates on #rig & #cam without breaking WebXR)
    this.orbitTarget = new this.THREE.Vector3(0, 1.5, 0);
    this.orbitYaw = 0.55;
    this.orbitPitch = 0.48;
    this.orbitDist = 52; // km
    this.spatialScale = 1.0;
    this.keys = new Set();

    // Pre-allocated moving aircraft head particles (single GPU draw call)
    this._initHeads();
    this._initDesktopControls();

    // Rolling frame time stats
    this.frameTimes = [];
    this.lastFrameTs = performance.now();
  }

  _initHeads() {
    const THREE = this.THREE;
    this.headPos = new Float32Array(MAX_ACTIVE_HEADS * 3);
    this.headAlt = new Float32Array(MAX_ACTIVE_HEADS);
    this.headVr = new Float32Array(MAX_ACTIVE_HEADS);
    this.headGnd = new Float32Array(MAX_ACTIVE_HEADS);
    this.headSel = new Float32Array(MAX_ACTIVE_HEADS);
    this.headSegMap = new Int32Array(MAX_ACTIVE_HEADS);
    this.activeHeadCount = 0;

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(this.headPos, 3).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aAltFt', new THREE.BufferAttribute(this.headAlt, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aVrate', new THREE.BufferAttribute(this.headVr, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aGround', new THREE.BufferAttribute(this.headGnd, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setAttribute('aSelected', new THREE.BufferAttribute(this.headSel, 1).setUsage(THREE.DynamicDrawUsage));
    geom.setDrawRange(0, 0);

    this.headMat = new THREE.ShaderMaterial({
      vertexShader: HEAD_VERTEX_SHADER,
      fragmentShader: HEAD_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uPointSize: { value: 11.5 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
      },
    });

    this.headPoints = new THREE.Points(geom, this.headMat);
    this.headPoints.frustumCulled = false;
    this.tracksGroup.add(this.headPoints);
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

      if (panMode) {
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
        this.orbitDist = Math.max(4, Math.min(1800, this.orbitDist * factor));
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
    if (this.trailMesh) {
      this.trailMesh.material.uniforms.uVerticalScale.value = this.verticalScale;
    }
    if (this.routeMesh) {
      this.routeMesh.material.uniforms.uVerticalScale.value = this.verticalScale;
    }
    this.headMat.uniforms.uVerticalScale.value = this.verticalScale;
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

  applyCamera() {
    if (this.sceneEl.is('vr-mode')) return;
    const THREE = this.THREE;
    const camGroup = this.camEl.object3D;
    const r = this.orbitDist;
    const cosP = Math.cos(this.orbitPitch);
    const x = this.orbitTarget.x + r * cosP * Math.sin(this.orbitYaw);
    const y = this.orbitTarget.y + r * Math.sin(this.orbitPitch);
    const z = this.orbitTarget.z + r * cosP * Math.cos(this.orbitYaw);
    camGroup.position.set(x, y, z);
    // A-Frame's camera entity object3D is a THREE.Group whose child PerspectiveCamera faces -Z.
    // Matrix4.lookAt(eye, target, up) uses camera convention (-Z toward target).
    const m = new THREE.Matrix4().lookAt(
      camGroup.position,
      this.orbitTarget,
      new THREE.Vector3(0, 1, 0)
    );
    camGroup.quaternion.setFromRotationMatrix(m);
  }

  /**
   * Build abstract airport anchor, glowing runway lines, concentric range rings,
   * and cardinal ticks on the local tangent plane.
   */
  setAirportReference(airport, runways, radiusKm) {
    const THREE = this.THREE;
    while (this.refGroup.children.length > 0) {
      const child = this.refGroup.children.pop();
      if (child.geometry) child.geometry.dispose();
      if (child.material) child.material.dispose();
    }

    const altM = (airport.elevation_ft ?? 0) * FEET_TO_METERS;
    this.frame = new LocalEnuFrame(airport.latitude_deg, airport.longitude_deg, altM);

    // 1. Concentric range rings (10, 25, 50, 100 km)
    const ringRadii = [10, 25, 50, 100].filter((r) => r <= Math.max(radiusKm, 50));
    const ringPts = [];
    const ringCols = [];
    for (const r of ringRadii) {
      const segs = 128;
      const isMain = Math.abs(r - radiusKm) < 1;
      const col = isMain ? [0.18, 0.42, 0.64] : [0.09, 0.18, 0.30];
      for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        ringPts.push(
          Math.cos(a0) * r, 0, Math.sin(a0) * r,
          Math.cos(a1) * r, 0, Math.sin(a1) * r
        );
        ringCols.push(...col, ...col);
      }
    }

    // Subtle cardinal axis ticks (N-S, E-W)
    const axisR = Math.max(radiusKm, 50);
    const axisCol = [0.10, 0.22, 0.36];
    const northCol = [0.24, 0.56, 0.85];
    ringPts.push(
      -axisR, 0, 0, axisR, 0, 0,
      0, 0, 0, 0, 0, axisR,
      0, 0, 0, 0, 0, -axisR
    );
    ringCols.push(
      ...axisCol, ...axisCol,
      ...axisCol, ...axisCol,
      ...northCol, ...northCol
    );

    const gridGeom = new THREE.BufferGeometry();
    gridGeom.setAttribute('position', new THREE.Float32BufferAttribute(ringPts, 3));
    gridGeom.setAttribute('color', new THREE.Float32BufferAttribute(ringCols, 3));
    const gridLines = new THREE.LineSegments(
      gridGeom,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      })
    );
    this.refGroup.add(gridLines);

    // 2. Airport origin beacon (subtle vertical pulse stem + ring)
    const originGeom = new THREE.BufferGeometry();
    originGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 0, 1.2, 0], 3)
    );
    this.refGroup.add(
      new THREE.LineSegments(
        originGeom,
        new THREE.LineBasicMaterial({
          color: 0xffc864,
          transparent: true,
          opacity: 0.75,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        })
      )
    );

    // 3. Available runway geometry (strictly from OurAirports coordinates, never fabricated)
    const rwPts = [];
    const tmpA = [0, 0, 0];
    const tmpB = [0, 0, 0];
    for (const rw of runways || []) {
      if (
        rw.le_latitude_deg != null &&
        rw.le_longitude_deg != null &&
        rw.he_latitude_deg != null &&
        rw.he_longitude_deg != null
      ) {
        const leAlt = ((rw.le_elevation_ft ?? airport.elevation_ft ?? 0) * FEET_TO_METERS);
        const heAlt = ((rw.he_elevation_ft ?? airport.elevation_ft ?? 0) * FEET_TO_METERS);
        this.frame.toSceneKm(rw.le_latitude_deg, rw.le_longitude_deg, leAlt, tmpA);
        this.frame.toSceneKm(rw.he_latitude_deg, rw.he_longitude_deg, heAlt, tmpB);
        rwPts.push(tmpA[0], Math.max(tmpA[1], 0.02), tmpA[2], tmpB[0], Math.max(tmpB[1], 0.02), tmpB[2]);
      }
    }

    if (rwPts.length > 0) {
      const rwGeom = new THREE.BufferGeometry();
      rwGeom.setAttribute('position', new THREE.Float32BufferAttribute(rwPts, 3));
      const rwLines = new THREE.LineSegments(
        rwGeom,
        new THREE.LineBasicMaterial({
          color: 0xffd27a,
          transparent: true,
          opacity: 0.95,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        })
      );
      this.refGroup.add(rwLines);
    }
  }

  /**
   * Upload a decoded FSB1 regional dataset into a single batched GPU LineSegments buffer.
   * Segment boundaries and observation gaps are strictly preserved (no bridging lines).
   */
  setRegionalDataset(dataset) {
    const THREE = this.THREE;
    if (this.trailMesh) {
      this.tracksGroup.remove(this.trailMesh);
      this.trailMesh.geometry.dispose();
      this.trailMesh.material.dispose();
      this.trailMesh = null;
    }
    this.clearSelectedRoute();
    this.dataset = dataset;
    this.selectedSegIdx = -1;

    if (!dataset || !this.frame || dataset.pointCount === 0) {
      this.sceneCoords = null;
      this.headPoints.geometry.setDrawRange(0, 0);
      return { vertexCount: 0, gpuBytes: 0, buildMs: 0 };
    }

    const t0 = performance.now();
    const n = dataset.pointCount;
    const coords = new Float32Array(n * 3);
    const tmp = [0, 0, 0];

    for (let i = 0; i < n; i++) {
      const altFt = dataset.altFt[i];
      const isGround = dataset.onGround[i] === 1;
      const altM = isGround
        ? this.frame.originAltM
        : Number.isFinite(altFt)
          ? altFt * FEET_TO_METERS
          : this.frame.originAltM;
      this.frame.toSceneKm(dataset.latDeg[i], dataset.lonDeg[i], altM, tmp);
      coords[i * 3] = tmp[0];
      coords[i * 3 + 1] = tmp[1];
      coords[i * 3 + 2] = tmp[2];
    }
    this.sceneCoords = coords;

    // Count line segments strictly inside each trajectory segment (never bridging gaps!)
    // Respect vertexStride for performance/adaptive VR quality presets while always preserving endpoints.
    const stride = this.vertexStride;
    let totalEdges = 0;
    for (let s = 0; s < dataset.segments.length; s++) {
      const c = dataset.segments[s].count;
      if (c >= 2) {
        if (stride <= 1 || c <= 4) {
          totalEdges += c - 1;
        } else {
          let steps = 0;
          for (let i = 0; i < c - 1; i += stride) steps++;
          totalEdges += steps;
        }
      }
    }

    const vCount = totalEdges * 2;
    const pos = new Float32Array(vCount * 3);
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

        pos[v * 3] = coords[i0 * 3];
        pos[v * 3 + 1] = coords[i0 * 3 + 1];
        pos[v * 3 + 2] = coords[i0 * 3 + 2];
        aTime[v] = dataset.tOffsetSec[i0];
        aAlt[v] = Number.isFinite(dataset.altFt[i0]) ? dataset.altFt[i0] : 0;
        aVrate[v] = Number.isFinite(dataset.vrateFpm[i0]) ? dataset.vrateFpm[i0] : 0;
        aGround[v] = dataset.onGround[i0];
        aSegIdx[v] = s;
        v++;

        pos[v * 3] = coords[i1 * 3];
        pos[v * 3 + 1] = coords[i1 * 3 + 1];
        pos[v * 3 + 2] = coords[i1 * 3 + 2];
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
    this.tracksGroup.add(this.trailMesh);

    this.updateUniformsAndHeads();
    const buildMs = performance.now() - t0;
    const gpuBytes =
      pos.byteLength + aTime.byteLength + aAlt.byteLength + aVrate.byteLength + aGround.byteLength + aSegIdx.byteLength;
    return { vertexCount: vCount, gpuBytes, buildMs };
  }

  /**
   * Density-adaptive base alpha so both regional airports (EPKK) and dense hubs (EGLL 24h)
   * stay legible with additive blending.
   */
  _computeAdaptiveOpacity() {
    const segs = this.dataset ? Math.max(this.dataset.segmentCount, 1) : 1;
    // True linear alpha for THREE.AdditiveBlending (SRC_ALPHA, ONE).
    // Scales inversely with sqrt(density) so EPKK 1h (~0.55), EGLL 1h (~0.20),
    // and EGLL 24h (~0.07) all build luminous corridors without clipping to white.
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
    this.updateUniformsAndHeads();
  }

  /**
   * Render a selected full recorded trajectory retrieved from /api/v1/segments/{id},
   * extending beyond the current regional viewport.
   */
  setSelectedFullRoute(segment) {
    this.clearSelectedRoute();
    if (!segment || !segment.points || segment.points.length < 2 || !this.frame) return;

    const THREE = this.THREE;
    const pts = segment.points;
    const pos = new Float32Array((pts.length - 1) * 2 * 3);
    const tmp0 = [0, 0, 0];
    const tmp1 = [0, 0, 0];

    let k = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const a0 = p0.on_ground ? this.frame.originAltM : (p0.baro_alt_ft ?? p0.geom_alt_ft ?? 0) * FEET_TO_METERS;
      const a1 = p1.on_ground ? this.frame.originAltM : (p1.baro_alt_ft ?? p1.geom_alt_ft ?? 0) * FEET_TO_METERS;
      this.frame.toSceneKm(p0.latitude_e6 * 1e-6, p0.longitude_e6 * 1e-6, a0, tmp0);
      this.frame.toSceneKm(p1.latitude_e6 * 1e-6, p1.longitude_e6 * 1e-6, a1, tmp1);
      pos[k++] = tmp0[0];
      pos[k++] = tmp0[1];
      pos[k++] = tmp0[2];
      pos[k++] = tmp1[0];
      pos[k++] = tmp1[1];
      pos[k++] = tmp1[2];
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.ShaderMaterial({
      vertexShader: ROUTE_VERTEX_SHADER,
      fragmentShader: ROUTE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uVerticalScale: { value: this.verticalScale },
        uColor: { value: new THREE.Color(0xfff0b8) },
        uOpacity: { value: 0.92 },
      },
    });
    this.routeMesh = new THREE.LineSegments(geom, mat);
    this.routeMesh.frustumCulled = false;
    this.tracksGroup.add(this.routeMesh);
  }

  clearSelectedRoute() {
    if (this.routeMesh) {
      this.tracksGroup.remove(this.routeMesh);
      this.routeMesh.geometry.dispose();
      this.routeMesh.material.dispose();
      this.routeMesh = null;
    }
  }

  updateUniformsAndHeads() {
    if (this.trailMesh) {
      const u = this.trailMesh.material.uniforms;
      u.uPlayheadSec.value = this.playheadSec;
      u.uExposureSec.value = this.exposureSec;
      u.uGamma.value = this.gamma;
      u.uStaticMode.value = this.staticMode ? 1.0 : 0.0;
      u.uBaseOpacity.value = this._computeAdaptiveOpacity();
      u.uColorMode.value = this.colorMode;
    }

    // Update active moving aircraft head particles (only in replay mode)
    if (!this.dataset || !this.sceneCoords || this.staticMode) {
      this.activeHeadCount = 0;
      this.headPoints.geometry.setDrawRange(0, 0);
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

      // Binary search for largest i with tArr[i] <= tNow
      let lo = iStart;
      let hi = iEnd;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (tArr[mid] <= tNow) lo = mid;
        else hi = mid;
      }

      const t0 = tArr[lo];
      const t1 = tArr[hi];
      const span = Math.max(t1 - t0, 1e-4);
      const frac = Math.max(0, Math.min(1, (tNow - t0) / span));

      const b0 = lo * 3;
      const b1 = hi * 3;
      this.headPos[count * 3] = coords[b0] + (coords[b1] - coords[b0]) * frac;
      this.headPos[count * 3 + 1] = coords[b0 + 1] + (coords[b1 + 1] - coords[b0 + 1]) * frac;
      this.headPos[count * 3 + 2] = coords[b0 + 2] + (coords[b1 + 2] - coords[b0 + 2]) * frac;
      this.headAlt[count] = Number.isFinite(ds.altFt[lo]) ? ds.altFt[lo] : 0;
      this.headVr[count] = Number.isFinite(ds.vrateFpm[lo]) ? ds.vrateFpm[lo] : 0;
      this.headGnd[count] = ds.onGround[lo];
      this.headSel[count] = s === this.selectedSegIdx ? 1.0 : 0.0;
      this.headSegMap[count] = s;
      count++;
    }

    this.activeHeadCount = count;
    const g = this.headPoints.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.aAltFt.needsUpdate = true;
    g.attributes.aVrate.needsUpdate = true;
    g.attributes.aGround.needsUpdate = true;
    g.attributes.aSelected.needsUpdate = true;
    g.setDrawRange(0, count);
  }

  /**
   * Pick the nearest visible aircraft particle or trajectory vertex under screen coordinates.
   */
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
    let bestDistSq = 0.0022; // ~2.3% of viewport

    // 1. Check active head particles first (highest precision)
    for (let i = 0; i < this.activeHeadCount; i++) {
      v.set(
        this.headPos[i * 3],
        this.headPos[i * 3 + 1] * this.verticalScale,
        this.headPos[i * 3 + 2]
      ).multiplyScalar(this.spatialScale);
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

    // 2. Fallback: sample visible trail vertices if no head particle hit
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
          v.set(
            coords[i * 3],
            coords[i * 3 + 1] * this.verticalScale,
            coords[i * 3 + 2]
          ).multiplyScalar(this.spatialScale);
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
      this.onSelectSegment(bestSeg, this.dataset.segments[bestSeg]);
    }
  }

  /**
   * Called every animation frame from the A-Frame `fs-tick` component.
   */
  tick(dtMs) {
    // Track rolling frame time
    const now = performance.now();
    const frameMs = now - this.lastFrameTs;
    this.lastFrameTs = now;
    if (frameMs > 0 && frameMs < 1000) {
      this.frameTimes.push(frameMs);
      if (this.frameTimes.length > 60) this.frameTimes.shift();
    }

    // Smooth WASD / QE keyboard navigation on desktop
    if (!this.sceneEl.is('vr-mode') && this.keys.size > 0) {
      const dtSec = Math.min(dtMs * 0.001, 0.1);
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
   * 3D world-space ray picking for VR laser pointers (Meta Quest 3 Touch Plus).
   * Finds the closest visible active aircraft particle or trail vertex to the laser ray.
   */
  pickByRay(rayOrigin, rayDir) {
    if (!this.dataset || !this.sceneCoords || !this.onSelectSegment) return -1;
    const THREE = this.THREE;
    const pWorld = new THREE.Vector3();
    const toPt = new THREE.Vector3();
    const matWorld = this.worldObj.matrixWorld;
    this.worldObj.updateMatrixWorld(true);

    let bestSeg = -1;
    let bestAngle = 0.065; // ~3.7 deg laser cone

    // 1. Check active head particles first
    for (let i = 0; i < this.activeHeadCount; i++) {
      pWorld.set(
        this.headPos[i * 3],
        this.headPos[i * 3 + 1] * this.verticalScale,
        this.headPos[i * 3 + 2]
      ).applyMatrix4(matWorld);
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
      }
    }

    // 2. Fallback: sample visible trail vertices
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
          pWorld.set(
            coords[i * 3],
            coords[i * 3 + 1] * this.verticalScale,
            coords[i * 3 + 2]
          ).applyMatrix4(matWorld);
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
          }
        }
      }
    }

    if (bestSeg >= 0) {
      this.onSelectSegment(bestSeg, this.dataset.segments[bestSeg]);
    }
    return bestSeg;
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
    } else if (preset === 'balanced') {
      targetDpr = Math.min(nativeDpr, 1.0);
      targetStride = this.dataset && this.dataset.pointCount > 400000 ? 2 : 1;
    } else if (preset === 'performance') {
      targetDpr = 0.85;
      targetStride = this.dataset && this.dataset.pointCount > 100000 ? 2 : 1;
    } else {
      // 'auto': start at native DPR, stride 1 (or 2 for >600k points in VR)
      targetDpr = nativeDpr;
      targetStride = this.sceneEl.is('vr-mode') && this.dataset && this.dataset.pointCount > 500000 ? 2 : 1;
    }

    if (renderer && !this.sceneEl.is('vr-mode')) {
      renderer.setPixelRatio(targetDpr);
    }
    this.headMat.uniforms.uPixelRatio.value = targetDpr;

    if (targetStride !== this.vertexStride) {
      this.vertexStride = targetStride;
      if (this.dataset) {
        this.setRegionalDataset(this.dataset);
      }
    }
  }

  evaluateAdaptiveQuality() {
    if (this.qualityPreset !== 'auto' || !this.sceneEl.is('vr-mode')) return;
    if (this.frameTimes.length < 45) return;
    const avgMs = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
    // Target 72 Hz = 13.89 ms budget
    if (avgMs > 15.5) {
      this.adaptiveLowCount++;
      this.adaptiveHighCount = 0;
      if (this.adaptiveLowCount >= 3 && this.vertexStride < 3 && this.dataset && this.dataset.pointCount > 80000) {
        this.vertexStride++;
        this.adaptiveLowCount = 0;
        this.setRegionalDataset(this.dataset);
      }
    } else if (avgMs < 10.5) {
      this.adaptiveHighCount++;
      this.adaptiveLowCount = 0;
      if (this.adaptiveHighCount >= 6 && this.vertexStride > 1) {
        this.vertexStride--;
        this.adaptiveHighCount = 0;
        this.setRegionalDataset(this.dataset);
      }
    }
  }

  getRenderMetrics() {
    const renderer = this.sceneEl.renderer;
    const info = renderer ? renderer.info : null;
    const avgFrameMs =
      this.frameTimes.length > 0
        ? this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length
        : 0;
    return {
      avgFrameMs,
      fps: avgFrameMs > 0 ? 1000 / avgFrameMs : 0,
      drawCalls: info ? info.render.calls : 0,
      lines: info ? info.render.lines : 0,
      points: info ? info.render.points : 0,
      geometries: info ? info.memory.geometries : 0,
      activeHeads: this.activeHeadCount,
      qualityPreset: this.qualityPreset,
      vertexStride: this.vertexStride,
      pixelRatio: renderer ? renderer.getPixelRatio() : 1,
      inVr: this.sceneEl.is('vr-mode'),
      jsHeapMb: performance.memory ? performance.memory.usedJSHeapSize / (1024 * 1024) : null,
    };
  }
}
