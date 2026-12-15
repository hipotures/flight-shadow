// Meta Quest 3 Touch Plus WebXR controller integration for FlightShadow.
// M3.3:
// - Single world-space interaction ray per controller aligned to WebXR targetRaySpace.
// - Simultaneous raycasting on BOTH controllers even while one controller grabs a panel or slider.
// - Smooth roll-free observer-facing panel orientation during remote grab (zero jump on grab/release).
// - Press-and-hold numeric button repeat with strict clamping & immediate stop on release/target loss.
// - Persisted comfort locomotion settings (H/V sensitivity, deadzone, accel curve, Snap 15/30/45, Smooth Turn).
// - Controller shortcuts (R-Grip+R-Stick continuous scale around focal pivot, L-Click Labels,
//   R-Click Clear Selection, Hold A Reset Layout, 2nd-trigger/R-Grip+Trigger Direct Airport Teleport).
// - Airport hover highlighting, laser termination on interactive targets, and empty-space/re-click deselection.

import { formatAltitude, formatDistance, formatSpeed, formatVerticalRate } from './units.js';
import { computeObserverFacingLocalQuat } from './vr-panels.js';

const DEFAULT_RAY_LENGTH = 4.5;
const NAV_STORAGE_KEY = 'fs.vr.navSettings.v1';
const HOLD_INITIAL_DELAY_MS = 360;
const HOLD_REPEAT_INTERVAL_MS = 110;
const A_HOLD_RESET_MS = 800;

export const DEFAULT_NAV_SETTINGS = Object.freeze({
  deadzone: 0.22,
  moveSensitivity: 0.70,
  maxSpeed: 1.8,
  verticalSensitivity: 1.10,
  accelMode: 'medium', // 'off' | 'gentle' | 'medium' | 'crisp'
  turnMode: 'snap30',  // 'snap15' | 'snap30' | 'snap45' | 'smooth'
  smoothTurnDegPerSec: 60,
  floorLock: true,
});

export const VR_SCALE_MIN = 0.0012;
export const VR_SCALE_MAX = 0.85;

export class VrControllerManager {
  constructor(THREE, sceneEl, rigEl, camEl, worldObj, panelRig, scene, actions) {
    this.THREE = THREE;
    this.sceneEl = sceneEl;
    this.rigEl = rigEl;
    this.camEl = camEl;
    this.worldObj = worldObj;
    this.panelRig = panelRig;
    this.scene = scene;
    this.actions = actions;

    this.lcEl = document.getElementById('lc');
    this.rcEl = document.getElementById('rc');
    this.inVr = false;

    // Controller input state
    this.leftStick = { x: 0, y: 0 };
    this.rightStick = { x: 0, y: 0 };
    this.snapLatched = false;
    this.moveVel = new THREE.Vector3();

    // Configurable persisted comfort navigation settings
    this.navSettings = { ...DEFAULT_NAV_SETTINGS };
    this._loadNavSettings();

    this.leftGrip = false;
    this.rightGrip = false;
    this.leftTrigger = false;
    this.rightTrigger = false;

    // Active interaction states
    this.draggingSlider = null; // { hand, widget }
    this.draggingPanel = null;  // { hand, panel, dist, offsetWorld }
    this.activeHold = null;     // { hand, widget, elapsedMs, nextFireMs }
    this.aButtonHold = null;    // { elapsedMs, firedReset }
    this.bButtonHold = null;    // { elapsedMs, firedSnap }
    this.grabState = null;      // 1-hand world grab
    this.twoGripState = null;   // 2-hand world scale
    this.twoTrigState = null;   // 2-hand time/exposure gesture

    this.raycaster = new THREE.Raycaster();
    this.tmpA = new THREE.Vector3();
    this.tmpB = new THREE.Vector3();
    this.tmpC = new THREE.Vector3();
    this.tmpD = new THREE.Vector3();
    this.tmpE = new THREE.Vector3();
    this.tmpQuat = new THREE.Quaternion();
    this.leftThumbLatched = false;
    this.lastLabelToggleMs = 0;
    this.rightThumbLatched = false;
    this._lastLiveHoverMs = 0;
    this._cachedLiveHover = { left: null, right: null };

    this._initLaserBeams();
    this._bindEvents();
  }

  _loadNavSettings() {
    try {
      const raw = localStorage.getItem(NAV_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.deadzone === 'number') this.navSettings.deadzone = Math.max(0.08, Math.min(0.36, saved.deadzone));
      if (typeof saved.moveSensitivity === 'number') this.navSettings.moveSensitivity = Math.max(0.2, Math.min(2.5, saved.moveSensitivity));
      if (typeof saved.verticalSensitivity === 'number') this.navSettings.verticalSensitivity = Math.max(0.3, Math.min(2.5, saved.verticalSensitivity));
      if (['off', 'gentle', 'medium', 'crisp'].includes(saved.accelMode)) this.navSettings.accelMode = saved.accelMode;
      if (['snap15', 'snap30', 'snap45', 'smooth'].includes(saved.turnMode)) this.navSettings.turnMode = saved.turnMode;
      if (typeof saved.smoothTurnDegPerSec === 'number') this.navSettings.smoothTurnDegPerSec = Math.max(30, Math.min(120, saved.smoothTurnDegPerSec));
      if (typeof saved.floorLock === 'boolean') this.navSettings.floorLock = saved.floorLock;
    } catch (_) {}
  }

  saveNavSettings() {
    try {
      localStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(this.navSettings));
    } catch (_) {}
  }

  resetNavDefaults() {
    this.navSettings = { ...DEFAULT_NAV_SETTINGS };
    this.saveNavSettings();
    this.panelRig.markDirty();
  }

  _initLaserBeams() {
    const THREE = this.THREE;
    const makeBeamAndReticle = (colorHex) => {
      const positions = new Float32Array(6);
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
      const mat = new THREE.LineBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.88,
        depthTest: true,
        depthWrite: false,
      });
      const line = new THREE.Line(geom, mat);
      line.frustumCulled = false;
      line.renderOrder = 105;
      line.visible = false;

      const reticle = new THREE.Mesh(
        new THREE.SphereGeometry(0.013, 12, 12),
        new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.96,
          depthTest: true,
          depthWrite: false,
          toneMapped: false,
        })
      );
      reticle.renderOrder = 106;
      reticle.visible = false;

      this.sceneEl.object3D.add(line);
      this.sceneEl.object3D.add(reticle);
      return { line, reticle, positions };
    };

    this.beams = {
      left: makeBeamAndReticle(0xfbbf24),
      right: makeBeamAndReticle(0x38bdf8),
    };

    // Compact head-locked HUD toast sprite for instant controller button confirmation in AR/VR
    const toastCanvas = document.createElement('canvas');
    toastCanvas.width = 512;
    toastCanvas.height = 84;
    const toastTex = new THREE.CanvasTexture(toastCanvas);
    const toastMat = new THREE.SpriteMaterial({
      map: toastTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const toastSprite = new THREE.Sprite(toastMat);
    toastSprite.position.set(0, -0.22, -1.25);
    toastSprite.scale.set(0.42, 0.07, 1);
    toastSprite.renderOrder = 999;
    toastSprite.visible = false;
    this.camEl.object3D.add(toastSprite);
    this.hudToast = {
      sprite: toastSprite,
      canvas: toastCanvas,
      ctx: toastCanvas.getContext('2d'),
      tex: toastTex,
      hideAtMs: 0,
    };

    // Crisp 100% opaque Pop-up Flight Card shown directly in front of the user when an aircraft is picked in AR/VR
    const fcCanvas = document.createElement('canvas');
    fcCanvas.width = 960;
    fcCanvas.height = 570;
    const fcTex = new THREE.CanvasTexture(fcCanvas);
    fcTex.colorSpace = THREE.SRGBColorSpace;
    fcTex.anisotropy = 8;
    const fcMat = new THREE.MeshBasicMaterial({
      map: fcTex,
      transparent: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      depthTest: true,
      depthWrite: true,
    });
    const fcMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.84, 0.50), fcMat);
    fcMesh.renderOrder = 40;
    fcMesh.visible = false;
    this.sceneEl.object3D.add(fcMesh);
    this.flightCard = {
      mesh: fcMesh,
      canvas: fcCanvas,
      ctx: fcCanvas.getContext('2d'),
      tex: fcTex,
      lastKey: '',
      lastRefreshMs: 0,
    };
  }

  showFlightCard(ac, reposition = true) {
    if (!this.flightCard || !ac) return;
    if (reposition) {
      const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;
      camObj.updateWorldMatrix(true, false);
      const headPos = new this.THREE.Vector3();
      const headDir = new this.THREE.Vector3();
      camObj.getWorldPosition(headPos);
      camObj.getWorldDirection(headDir);
      // Place 1.50 m directly in front of observer, slightly below eye line so sky stays clear
      const pos = headPos.clone().addScaledVector(headDir, 1.50);
      pos.y -= 0.14;
      this.flightCard.mesh.position.copy(pos);
      const q = computeObserverFacingLocalQuat(this.THREE, pos, headPos, null, 0.52);
      this.flightCard.mesh.quaternion.copy(q);
    }
    this._paintFlightCard(ac);
    this.flightCard.mesh.visible = true;
  }

  hideFlightCard() {
    if (this.flightCard) {
      this.flightCard.mesh.visible = false;
      this.flightCard.lastKey = '';
    }
  }

  _paintFlightCard(ac) {
    const fc = this.flightCard;
    if (!fc || !ac) return;
    const label = ac.callsign || (ac.icao_hex || '').toUpperCase();
    const reg = ac.registration ? ` · ${ac.registration}` : '';
    const route = ac.route || null;
    const routeTxt = route
      ? route.route_codes || 'Route: N/A'
      : ac.callsign
        ? 'Route: lookup…'
        : 'Route: —';
    const typeTxt =
      route && route.aircraft_type_name
        ? `${route.aircraft_type_name}${ac.aircraft_type ? ` (${ac.aircraft_type})` : ''}`
        : ac.aircraft_type || 'Type unknown';
    const altTxt =
      ac.alt_m != null
        ? `${formatAltitude(ac.alt_m / 0.3048)}${ac.alt_source === 'barometric_only' ? ' (BARO)' : ''}`
        : ac.on_ground
          ? 'ON GROUND'
          : 'ALT UNKNOWN';
    const spdTxt = ac.ground_speed_kt != null ? formatSpeed(ac.ground_speed_kt) : '—';
    const vrTxt = ac.vertical_rate_fpm != null ? formatVerticalRate(ac.vertical_rate_fpm) : '—';
    const distTxt = ac.slant_range_m != null ? formatDistance(ac.slant_range_m / 1000) : '—';
    const azEl = `${(ac.azimuth_deg ?? 0).toFixed(0)}° / ${(ac.elevation_deg ?? 0).toFixed(1)}°`;
    const hdgTxt = ac.track_deg != null ? `${Math.round(ac.track_deg)}°` : '—';
    const fresh = ac.freshness || 'LIVE';
    const appr = ac.is_approaching ? 'APPROACH' : '';

    const key = `${label}|${reg}|${routeTxt}|${typeTxt}|${altTxt}|${spdTxt}|${vrTxt}|${distTxt}|${azEl}|${hdgTxt}|${fresh}|${appr}`;
    if (fc.lastKey === key) return;
    fc.lastKey = key;

    const { ctx: c, canvas, tex } = fc;
    const W = canvas.width;
    const H = canvas.height;
    // 100% opaque dark background (alpha = 1.0) so AR passthrough never bleeds or shimmers through text
    c.fillStyle = '#06101e';
    c.fillRect(0, 0, W, H);

    // Crisp outer border
    c.strokeStyle = ac.is_approaching ? '#fbbf24' : '#38bdf8';
    c.lineWidth = 8;
    c.strokeRect(4, 4, W - 8, H - 8);

    // Top header band
    c.fillStyle = '#0e1d34';
    c.fillRect(8, 8, W - 16, 98);

    c.font = '700 46px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillStyle = '#fef08a';
    c.fillText(`${label}${reg}`, 28, 58);

    c.font = '700 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.textAlign = 'right';
    c.fillStyle = fresh === 'LIVE' ? '#34d399' : fresh === 'PREDICTED' ? '#38bdf8' : '#f59e0b';
    c.fillText(`${fresh}${appr ? ' · APPROACH' : ''}`, W - 28, 58);

    // Route (Origin -> Destination)
    c.textAlign = 'left';
    c.font = '700 40px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.fillStyle = ac.is_approaching ? '#fbbf24' : '#38bdf8';
    c.fillText(routeTxt, 28, 152);

    // Full Aircraft Model Name
    c.font = '600 32px "IBM Plex Sans", system-ui, sans-serif';
    c.fillStyle = '#f8fafc';
    c.fillText(typeTxt.slice(0, 42), 28, 214);

    // Divider
    c.fillStyle = '#1e3a5f';
    c.fillRect(28, 250, W - 56, 3);

    // Telemetry grid (large high-contrast mono)
    c.font = '600 26px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.fillStyle = '#94a3b8';
    c.fillText('ALTITUDE', 28, 294);
    c.fillText('SPEED', 360, 294);
    c.fillText('VERT RATE', 650, 294);

    c.font = '700 32px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.fillStyle = '#f8fafc';
    c.fillText(altTxt, 28, 336);
    c.fillText(spdTxt, 360, 336);
    c.fillText(vrTxt, 650, 336);

    c.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.fillStyle = '#94a3b8';
    c.fillText('DISTANCE', 28, 404);
    c.fillText('AZIMUTH / ELEV', 360, 404);
    c.fillText('HEADING', 650, 404);

    c.font = '700 30px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.fillStyle = '#cbd5e1';
    c.fillText(distTxt, 28, 444);
    c.fillText(azEl, 360, 444);
    c.fillText(hdgTxt, 650, 444);

    // Footer close instruction
    c.fillStyle = '#0e1d34';
    c.fillRect(8, H - 64, W - 16, 56);
    c.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.textAlign = 'center';
    c.fillStyle = '#94a3b8';
    c.fillText('Trigger on empty sky or R-Stick Click to close', W / 2, H - 36);

    tex.needsUpdate = true;
  }

  _showHudToast(text, accent = '#38bdf8', durationMs = 2200) {
    if (!this.hudToast) return;
    const { sprite, canvas, ctx, tex } = this.hudToast;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(4, 14, 28, 0.90)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.fillRect(4, 4, canvas.width - 8, canvas.height - 8);
    ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);
    ctx.font = '700 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(String(text).slice(0, 32), canvas.width / 2, canvas.height / 2);
    tex.needsUpdate = true;
    sprite.visible = true;
    this.hudToast.hideAtMs = performance.now() + durationMs;
  }

  _suppressBuiltinLine(el) {
    if (!el) return;
    try {
      el.setAttribute('raycaster', 'showLine: false; enabled: false');
      el.setAttribute('line', 'visible: false');
      const lineObj = el.getObject3D && el.getObject3D('line');
      if (lineObj) lineObj.visible = false;
    } catch (_) {}
  }

  _bindEvents() {
    this.sceneEl.addEventListener('enter-vr', () => this.onEnterVr());
    this.sceneEl.addEventListener('exit-vr', () => this.onExitVr());

    if (this.lcEl) {
      this.lcEl.addEventListener('controllerconnected', () => this._suppressBuiltinLine(this.lcEl));
      this.lcEl.addEventListener('thumbstickmoved', (e) => {
        this.leftStick.x = e.detail.x || 0;
        this.leftStick.y = e.detail.y || 0;
      });
      this.lcEl.addEventListener('triggerdown', () => this._onTriggerDown('left'));
      this.lcEl.addEventListener('triggerup', () => this._onTriggerUp('left'));
      this.lcEl.addEventListener('gripdown', () => this._onGripDown('left'));
      this.lcEl.addEventListener('gripup', () => this._onGripUp('left'));
      this.lcEl.addEventListener('xbuttondown', () => {
        if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive() && this.actions.toggleLiveApproachOnly) {
          const res = this.actions.toggleLiveApproachOnly();
          const code = res && res.code ? res.code : 'APT';
          this._showHudToast(res && res.approachOnly ? `To ${code}: ONLY` : `To ${code}: ALL`, '#fbbf24');
          this.panelRig.markDirty();
          this.panelRig.update();
        } else {
          this.actions.cycleColorMode();
        }
        this._pulseHaptic('left', 0.16, 18);
      });
      this.lcEl.addEventListener('ybuttondown', () => {
        const mode = this.panelRig.cycleUiMode(this.inVr);
        const showBeams = this.inVr && mode < 2;
        this._setBeamsVisible(showBeams);
        if (mode === 0) {
          this.recenterPanels();
          this._showHudToast('Panels: SHOWN', '#38bdf8');
        } else if (mode === 1) {
          this._showHudToast('Panels: MINIMAL', '#94a3b8');
        } else {
          this._showHudToast('Panels: HIDDEN (Y/A to show)', '#94a3b8');
        }
        this._pulseHaptic('left', 0.18, 20);
      });
      // L-Thumbstick press: Global Labels ON/OFF shortcut (latched + debounced against Quest stick bounce)
      this.lcEl.addEventListener('thumbstickdown', () => {
        const now = performance.now();
        if (this.leftThumbLatched || now - this.lastLabelToggleMs < 220) return;
        this.leftThumbLatched = true;
        this.lastLabelToggleMs = now;
        if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive() && this.actions.toggleLiveLabels) {
          const on = this.actions.toggleLiveLabels();
          this._showHudToast(on ? 'Labels: ON' : 'Labels: OFF', on ? '#22d3ee' : '#94a3b8');
        } else {
          this.actions.toggleLabelsVisible();
        }
        this._pulseHaptic('left', 0.22, 24);
        this.panelRig.markDirty();
        this.panelRig.update();
      });
      this.lcEl.addEventListener('thumbstickup', () => {
        this.leftThumbLatched = false;
      });
    }

    if (this.rcEl) {
      this.rcEl.addEventListener('controllerconnected', () => this._suppressBuiltinLine(this.rcEl));
      this.rcEl.addEventListener('thumbstickmoved', (e) => {
        this.rightStick.x = e.detail.x || 0;
        this.rightStick.y = e.detail.y || 0;
      });
      this.rcEl.addEventListener('triggerdown', () => this._onTriggerDown('right'));
      this.rcEl.addEventListener('triggerup', () => this._onTriggerUp('right'));
      this.rcEl.addEventListener('gripdown', () => this._onGripDown('right'));
      this.rcEl.addEventListener('gripup', () => this._onGripUp('right'));
      // A short press = Recenter panels; Hold A (>0.8s) = Reset Panel Layout
      this.rcEl.addEventListener('abuttondown', () => {
        this.aButtonHold = { elapsedMs: 0, firedReset: false };
      });
      this.rcEl.addEventListener('abuttonup', () => {
        if (this.aButtonHold && !this.aButtonHold.firedReset) {
          if (this.panelRig.uiMode === 2 || !this.panelRig.root.visible) {
            this.panelRig.uiMode = 0;
            this.panelRig.setVisible(true);
            this._setBeamsVisible(true);
          }
          this.recenterPanels();
          this._showHudToast('Panels Recentered', '#38bdf8');
          this._pulseHaptic('right', 0.2, 22);
        }
        this.aButtonHold = null;
      });
      this.rcEl.addEventListener('bbuttondown', () => {
        if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive() && this.actions.selectNearestApproaching) {
          const picked = this.actions.selectNearestApproaching();
          if (picked) {
            const name = picked.callsign || picked.icao_hex.toUpperCase();
            this._showHudToast(`Picked Approach: ${name}`, '#fbbf24');
            const full = this.actions.getSelectedLiveAircraft && this.actions.getSelectedLiveAircraft();
            if (full) this.showFlightCard(full, true);
          } else {
            this._showHudToast('No Approaching Aircraft', '#f59e0b');
          }
          this.panelRig.markPanelDirty('info');
          this._pulseHaptic('right', 0.18, 20);
        } else {
          // Short press B = Play/Pause; Hold B (>0.65s) = Capture VR Snapshot PNG -> Server
          this.bButtonHold = { elapsedMs: 0, firedSnap: false };
        }
      });
      this.rcEl.addEventListener('bbuttonup', () => {
        if (this.bButtonHold && !this.bButtonHold.firedSnap) {
          this.actions.togglePlay();
          this._pulseHaptic('right', 0.18, 20);
        }
        this.bButtonHold = null;
      });
      // R-Thumbstick press: Clear Selection shortcut
      this.rcEl.addEventListener('thumbstickdown', () => {
        if (this.rightThumbLatched) return;
        this.rightThumbLatched = true;
        this.actions.clearSelection();
        this.actions.clearSelectedAirport();
        this.hideFlightCard();
        if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
          this._showHudToast('Selection Cleared', '#94a3b8');
        }
        this._pulseHaptic('right', 0.22, 24);
        this.panelRig.markDirty();
        this.panelRig.update();
      });
      this.rcEl.addEventListener('thumbstickup', () => {
        this.rightThumbLatched = false;
      });
    }
  }

  _setBeamsVisible(vis) {
    for (const b of Object.values(this.beams)) {
      b.line.visible = vis;
      if (!vis) b.reticle.visible = false;
    }
  }

  _pulseHaptic(hand, strength = 0.25, durationMs = 30) {
    try {
      const el = hand === 'left' ? this.lcEl : this.rcEl;
      const tc = el && el.components && el.components['tracked-controls'];
      const gp = tc && tc.controller;
      if (gp && gp.hapticActuators && gp.hapticActuators.length > 0) {
        gp.hapticActuators[0].pulse(strength, durationMs);
      }
    } catch (_) {}
  }

  onEnterVr() {
    this.inVr = true;
    const uiLayer = document.getElementById('ui-layer');
    if (uiLayer) uiLayer.hidden = true;

    this._suppressBuiltinLine(this.lcEl);
    this._suppressBuiltinLine(this.rcEl);

    // Keep camEl at identity in VR: WebXR local-floor applies real eye height directly to camera!
    this.rigEl.object3D.position.set(0, 0, 0);
    this.rigEl.object3D.rotation.set(0, 0, 0);
    this.camEl.object3D.position.set(0, 0, 0);
    this.camEl.object3D.quaternion.identity();
    const cam = this.camEl.getObject3D('camera');
    if (cam) {
      cam.far = 800;
      cam.updateProjectionMatrix();
    }
    this.moveVel.set(0, 0, 0);

    const s = this.actions.getState();
    this.resetFramingForAirport((s && s.radiusKm) || 50);

    this._setBeamsVisible(true);
    this.panelRig.uiMode = 0;
    this.panelRig.setVisible(true);
    this.recenterPanels();
    this.panelRig.markDirty();
    // Re-run recenter once WebXR delivers the real headset pose (frame 0 is often origin)
    setTimeout(() => {
      if (this.inVr && this.panelRig.root.visible) {
        this.recenterPanels();
        this.panelRig.update();
      }
    }, 650);
  }

  /**
   * Place the observer in a predictable, comfortable position relative to the destination
   * airport on teleportation (clearing stale locomotion/grab offsets without resetting preferences).
   */
  resetFramingForAirport(radiusKm = 50) {
    if (!this.inVr) return;
    const rKm = Math.max(10, radiusKm || 50);
    const vrScale = Math.max(0.0022, Math.min(0.06, 1.75 / rKm));
    this.rigEl.object3D.position.set(0, 0, 0);
    this.moveVel.set(0, 0, 0);
    this.grabState = null;
    this.twoGripState = null;
    this.worldObj.scale.setScalar(vrScale);
    this.worldObj.position.set(0, 0.95, -2.1);
    this.worldObj.updateMatrixWorld(true);
  }

  onExitVr() {
    this.inVr = false;
    this.hideFlightCard();
    const uiLayer = document.getElementById('ui-layer');
    if (uiLayer) uiLayer.hidden = false;

    const cam = this.camEl.getObject3D('camera');
    if (cam) {
      cam.far = 6000;
      cam.updateProjectionMatrix();
    }

    this._setBeamsVisible(false);
    this.panelRig.setVisible(false);
    this.draggingPanel = null;
    this.draggingSlider = null;
    this.activeHold = null;
    this.aButtonHold = null;
    this.grabState = null;
    this.twoGripState = null;
    this.twoTrigState = null;
    this.moveVel.set(0, 0, 0);
    this.scene.setHoveredAirport(null);

    this.worldObj.position.set(0, 0, 0);
    this.worldObj.scale.setScalar(this.scene.spatialScale);
    this.rigEl.object3D.position.set(0, 0, 0);
    this.rigEl.object3D.rotation.set(0, 0, 0);
    this.scene.applyCamera();
  }

  recenterPanels() {
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;
    this.panelRig.uiMode = 0;
    this.panelRig.setVisible(this.inVr);
    this.panelRig.recenterToCamera(camObj);
  }

  resetPanelLayout() {
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;
    this.panelRig.resetLayout(camObj);
  }

  /**
   * Scale the geographic diorama around a predictable world-space pivot point so
   * close-up runway/aircraft inspection stays centered without displacing the observer.
   */
  scaleWorldAroundPivot(nextScale, pivotWorld) {
    const curScale = Math.max(1e-6, this.worldObj.scale.x);
    const clamped = Math.max(VR_SCALE_MIN, Math.min(VR_SCALE_MAX, nextScale));
    const ratio = clamped / curScale;
    if (Math.abs(ratio - 1) < 1e-6) return clamped;

    const p = this.worldObj.position;
    p.x = pivotWorld.x + (p.x - pivotWorld.x) * ratio;
    p.y = pivotWorld.y + (p.y - pivotWorld.y) * ratio;
    p.z = pivotWorld.z + (p.z - pivotWorld.z) * ratio;
    this.worldObj.scale.setScalar(clamped);
    return clamped;
  }

  /**
   * Exact VRiemann WebXR targetRaySpace extraction.
   * Used identically for beam rendering, UI hit testing, panel grabbing, airport hover, and trajectory picking.
   */
  getControllerRay(hand) {
    const el = hand === 'left' ? this.lcEl : this.rcEl;
    if (!el || !el.object3D) return null;
    el.object3D.updateWorldMatrix(true, false);
    const rc = el.components && el.components.raycaster && el.components.raycaster.data;
    const lo =
      rc && rc.origin
        ? new this.THREE.Vector3(rc.origin.x, rc.origin.y, rc.origin.z)
        : new this.THREE.Vector3(0, 0, 0);
    const ld =
      rc && rc.direction
        ? new this.THREE.Vector3(rc.direction.x, rc.direction.y, rc.direction.z)
        : new this.THREE.Vector3(0, 0, -1);

    const origin = lo.applyMatrix4(el.object3D.matrixWorld);
    const dir = ld.transformDirection(el.object3D.matrixWorld).normalize();
    return { origin, dir };
  }

  _raycastPanel(hand, rayOpt = null) {
    if (!this.panelRig.root.visible) return null;
    const ray = rayOpt || this.getControllerRay(hand);
    if (!ray) return null;
    this.panelRig.root.updateMatrixWorld(true);
    this.raycaster.set(ray.origin, ray.dir);
    // intersectObjects returns hits sorted ascending by distance -> hits[0] is frontmost visible panel
    const hits = this.raycaster.intersectObjects(this.panelRig.getMeshes(), false);
    if (hits.length === 0) return null;
    const hit = hits[0];
    const panel = hit.object.userData.fsPanel;
    if (!panel || !hit.uv) return null;
    const res = panel.hit(hit.uv.x, hit.uv.y);
    return {
      panel,
      widget: res ? res.widget : null,
      frac: res ? res.frac : 0,
      distance: hit.distance,
      point: hit.point,
    };
  }

  _updateBeamVisual(hand, ray, hitDist, hasHit, reticleColor = 0xffffff, hitPointOpt = null) {
    const beam = this.beams[hand];
    if (!beam || !beam.line.visible || !ray) return;
    const p = beam.positions;
    p[0] = ray.origin.x;
    p[1] = ray.origin.y;
    p[2] = ray.origin.z;

    if (hasHit) {
      // Terminate BOTH the visible ray endpoint and the reticle dot at the EXACT same surface point
      // pulled 4 mm toward the controller so the ray can NEVER visually penetrate a panel.
      let ex, ey, ez;
      if (hitPointOpt) {
        ex = hitPointOpt.x - ray.dir.x * 0.004;
        ey = hitPointOpt.y - ray.dir.y * 0.004;
        ez = hitPointOpt.z - ray.dir.z * 0.004;
      } else {
        const dist = Math.max(0.04, Math.min(DEFAULT_RAY_LENGTH, hitDist) - 0.004);
        ex = ray.origin.x + ray.dir.x * dist;
        ey = ray.origin.y + ray.dir.y * dist;
        ez = ray.origin.z + ray.dir.z * dist;
      }
      p[3] = ex;
      p[4] = ey;
      p[5] = ez;
      beam.reticle.position.set(ex, ey, ez);
      beam.reticle.material.color.setHex(reticleColor);
      beam.reticle.visible = true;
    } else {
      const dist = Math.max(0.05, Math.min(DEFAULT_RAY_LENGTH, hitDist));
      p[3] = ray.origin.x + ray.dir.x * dist;
      p[4] = ray.origin.y + ray.dir.y * dist;
      p[5] = ray.origin.z + ray.dir.z * dist;
      beam.reticle.visible = false;
    }
    beam.line.geometry.attributes.position.needsUpdate = true;
  }

  _onTriggerDown(hand) {
    try {
      this._onTriggerDownInner(hand);
    } catch (err) {
      console.error('[VR triggerdown]', err);
    }
  }

  _onTriggerDownInner(hand) {
    if (hand === 'left') this.leftTrigger = true;
    else this.rightTrigger = true;

    const ray = this.getControllerRay(hand);

    // 1. Check spatial UI panel hit first (frontmost visible surface)
    const hit = this._raycastPanel(hand, ray);
    if (hit) {
      if (hit.widget && hit.widget.type === 'drag_handle') {
        if (this.panelRig.panelsLocked) {
          this._pulseHaptic(hand, 0.1, 15);
          return;
        }
        // Remote ray-based panel grab: preserve exact position AND orientation on grab start!
        const panel = hit.panel;
        panel.isGrabbed = true;
        panel.dirty = true;
        const panelWorldPos = new this.THREE.Vector3();
        panel.mesh.getWorldPosition(panelWorldPos);
        const offsetWorld = panelWorldPos.clone().sub(hit.point);
        this.draggingPanel = {
          hand,
          panel,
          dist: Math.max(0.75, Math.min(3.6, hit.distance)),
          offsetWorld,
        };
        this._pulseHaptic(hand, 0.22, 25);
        return;
      }
      if (hit.widget && hit.widget.type === 'button') {
        if (hit.widget.disabled) {
          this._pulseHaptic(hand, 0.08, 12);
          return;
        }
        hit.widget.onClick();
        this._pulseHaptic(hand, 0.26, 28);
        this.panelRig.markDirty();
        this.panelRig.update();
        if (hit.widget.holdable) {
          this.activeHold = {
            hand,
            widgetId: hit.widget.id,
            panel: hit.panel,
            elapsedMs: 0,
            nextFireMs: HOLD_INITIAL_DELAY_MS,
          };
        }
        return;
      }
      if (hit.widget && hit.widget.type === 'slider') {
        this.draggingSlider = { hand, widget: hit.widget };
        hit.widget.onChange(hit.frac);
        this._pulseHaptic(hand, 0.18, 20);
        this.panelRig.markDirty();
        this.panelRig.update();
        return;
      }
      // Clicked panel background — consume without picking anything behind the panel
      return;
    }

    // 2. If BOTH triggers are held in open space -> Two-Hand Time / Exposure Sculpting
    if (this.leftTrigger && this.rightTrigger && this.lcEl && this.rcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      const s = this.actions.getState();
      this.twoTrigState = {
        startDist: Math.max(0.08, this.tmpA.distanceTo(this.tmpB)),
        startExposureSec: s.exposureSec,
        startMidX: (this.tmpA.x + this.tmpB.x) * 0.5,
        startPlayheadSec: s.playheadSec,
      };
      return;
    }

    // 3. Single trigger in open space -> Live Sky sightline/aircraft pick, nearby airport pick/teleport, trajectory pick/toggle, or empty-space deselect
    if (ray) {
      if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
        if (this.actions.isLiveCalibrationArmed && this.actions.isLiveCalibrationArmed()) {
          this.actions.captureLiveSightline([ray.dir.x, ray.dir.y, ray.dir.z]);
          this._pulseHaptic(hand, 0.45, 50);
          this.panelRig.markDirty();
          return;
        }
        const liveHit = this.actions.pickLiveAircraftByRay && this.actions.pickLiveAircraftByRay(ray.origin, ray.dir);
        if (liveHit) {
          this._pulseHaptic(hand, 0.30, 30);
          const full = this.actions.getSelectedLiveAircraft && this.actions.getSelectedLiveAircraft();
          if (full) this.showFlightCard(full, true);
          // Only mark the info panel dirty (let tick() budget 1 panel redraw/frame so XR never stalls)
          this.panelRig.markPanelDirty('info');
          return;
        }
        // Clicked empty sky in Live Sky mode -> close Flight Card & clear selection!
        if (this.flightCard && this.flightCard.mesh.visible) {
          this.hideFlightCard();
          this.actions.clearSelection();
          this._pulseHaptic(hand, 0.14, 16);
          this.panelRig.markPanelDirty('info');
          return;
        }
        return;
      }
      const pickedAp = this.scene.pickAirportByRay(ray.origin, ray.dir, false);
      if (pickedAp) {
        const curSel = this.actions.getSelectedAirport();
        const curCode = curSel && curSel.airport ? (curSel.airport.icao_code || curSel.airport.ident) : null;
        const targetCode = pickedAp.code;
        // Direct teleportation: second trigger on already-selected airport OR R-Grip + Trigger!
        if ((curCode && curCode === targetCode) || this.rightGrip) {
          this._pulseHaptic(hand, 0.42, 55);
          this.actions.clearSelectedAirport();
          this.actions.selectAirport(targetCode);
        } else {
          this.actions.selectNearbyAirportItem(pickedAp.item);
          this._pulseHaptic(hand, 0.28, 30);
        }
        this.panelRig.markDirty();
        return;
      }

      const picked = this.scene.pickByRay(ray.origin, ray.dir, false);
      if (picked) {
        // Clicking the already-selected trajectory again deselects it!
        if (picked.segIdx === this.scene.selectedSegIdx) {
          this.actions.clearSelection();
          this._pulseHaptic(hand, 0.18, 22);
        } else if (this.scene.onSelectSegment) {
          this.scene.onSelectSegment(picked.segIdx, this.scene.dataset.segments[picked.segIdx]);
          this._pulseHaptic(hand, 0.32, 40);
        }
        this.panelRig.markDirty();
        return;
      }

      // Clicking empty space clears any active selection immediately!
      if (this.scene.selectedSegIdx >= 0 || this.actions.getSelectedAirport()) {
        this.actions.clearSelection();
        this.actions.clearSelectedAirport();
        this._pulseHaptic(hand, 0.14, 18);
        this.panelRig.markDirty();
      }
    }
  }

  _onTriggerUp(hand) {
    if (hand === 'left') this.leftTrigger = false;
    else this.rightTrigger = false;

    if (this.draggingPanel && this.draggingPanel.hand === hand) {
      this.draggingPanel.panel.isGrabbed = false;
      this.draggingPanel.panel.dirty = true;
      this.draggingPanel = null;
      this.panelRig.saveLayout();
    }
    if (this.draggingSlider && this.draggingSlider.hand === hand) {
      this.draggingSlider = null;
    }
    if (this.activeHold && this.activeHold.hand === hand) {
      this.activeHold = null;
    }
    if (!this.leftTrigger || !this.rightTrigger) {
      this.twoTrigState = null;
    }
  }

  _onGripDown(hand) {
    if (hand === 'left') this.leftGrip = true;
    else this.rightGrip = true;

    // Live Sky AR/VR direct grip shortcuts: L-Grip = Night Dim, R-Grip = Switch Provider
    if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
      if (hand === 'left' && this.actions.toggleLiveNightDim) {
        const on = this.actions.toggleLiveNightDim();
        this._showHudToast(on ? 'Night Dim: ON' : 'Night Dim: OFF', '#38bdf8');
        this._pulseHaptic('left', 0.18, 20);
        this.panelRig.markDirty();
        this.panelRig.update();
      } else if (hand === 'right' && this.actions.cycleLiveProvider) {
        const nextProv = this.actions.cycleLiveProvider();
        this._showHudToast(`Provider: ${nextProv}`, '#34d399');
        this._pulseHaptic('right', 0.2, 22);
        this.panelRig.markDirty();
        this.panelRig.update();
      }
      return;
    }

    if (this.leftGrip && this.rightGrip && this.lcEl && this.rcEl) {
      this.grabState = null;
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      this.twoGripState = {
        startDist: Math.max(0.08, this.tmpA.distanceTo(this.tmpB)),
        startScale: this.worldObj.scale.x,
        pivotWorld: this.tmpA.clone().add(this.tmpB).multiplyScalar(0.5),
      };
    } else if (hand === 'left' && this.lcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.grabState = {
        startHand: this.tmpA.clone(),
        startWorld: this.worldObj.position.clone(),
      };
    }
  }

  _onGripUp(hand) {
    if (hand === 'left') this.leftGrip = false;
    else this.rightGrip = false;
    if (!this.leftGrip || !this.rightGrip) {
      this.twoGripState = null;
    }
    if (!this.leftGrip) {
      this.grabState = null;
    }
  }

  tick(dtMs) {
    if (!this.inVr) return;
    const dtSec = Math.min(dtMs * 0.001, 0.1);
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;

    // 0. Check Hold-A layout reset recovery & Hold-B VR snapshot capture
    if (this.aButtonHold && !this.aButtonHold.firedReset) {
      this.aButtonHold.elapsedMs += dtMs;
      if (this.aButtonHold.elapsedMs >= A_HOLD_RESET_MS) {
        this.aButtonHold.firedReset = true;
        this.resetPanelLayout();
        this._pulseHaptic('right', 0.45, 65);
      }
    }
    if (this.bButtonHold && !this.bButtonHold.firedSnap) {
      this.bButtonHold.elapsedMs += dtMs;
      if (this.bButtonHold.elapsedMs >= 650) {
        this.bButtonHold.firedSnap = true;
        this._triggerVrSnapshot();
      }
    }

    // 1. Raycast BOTH controllers simultaneously (never let either laser pass through panels!)
    const rayL = this.getControllerRay('left');
    const rayR = this.getControllerRay('right');
    const panelHitL = this._raycastPanel('left', rayL);
    const panelHitR = this._raycastPanel('right', rayR);

    let hoverWidget = null;
    let hoveredAirport = null;
    let hoveredLiveIcao = null;
    const isLive = Boolean(this.actions.isLiveSkyActive && this.actions.isLiveSkyActive());

    // Handle active remote panel drag (smooth roll-free observer-facing orientation)
    if (this.draggingPanel) {
      const dp = this.draggingPanel;
      const dragRay = dp.hand === 'left' ? rayL : rayR;
      const stick = dp.hand === 'left' ? this.leftStick : this.rightStick;
      if (dragRay) {
        if (Math.abs(stick.y) > this.navSettings.deadzone) {
          dp.dist = Math.max(0.75, Math.min(3.6, dp.dist - stick.y * 1.4 * dtSec));
        }
        const targetWorld = dragRay.origin
          .clone()
          .addScaledVector(dragRay.dir, dp.dist)
          .add(dp.offsetWorld);

        this.panelRig.root.updateMatrixWorld(true);
        const localPos = this.panelRig.root.worldToLocal(targetWorld.clone());
        dp.panel.mesh.position.copy(localPos);

        // Smoothly orient panel toward observer's head in world space, converted cleanly to root local space
        const headWorld = new this.THREE.Vector3();
        camObj.getWorldPosition(headWorld);
        const rootWorldQuat = new this.THREE.Quaternion();
        this.panelRig.root.getWorldQuaternion(rootWorldQuat);
        const targetLocalQuat = computeObserverFacingLocalQuat(
          this.THREE,
          targetWorld,
          headWorld,
          rootWorldQuat,
          0.52
        );
        const rotLerp = 1.0 - Math.exp(-10.0 * dtSec);
        dp.panel.mesh.quaternion.slerp(targetLocalQuat, rotLerp);
      }
    }

    // Handle active slider drag
    if (this.draggingSlider) {
      const ds = this.draggingSlider;
      const hit = ds.hand === 'left' ? panelHitL : panelHitR;
      if (hit && hit.widget && hit.widget.id === ds.widget.id) {
        hit.widget.onChange(hit.frac);
        this.panelRig.markDirty();
        hoverWidget = hit.widget;
      }
    }

    // Handle press-and-hold numeric button repeat
    if (this.activeHold) {
      const ah = this.activeHold;
      const hit = ah.hand === 'left' ? panelHitL : panelHitR;
      if (!hit || !hit.widget || hit.widget.id !== ah.widgetId || hit.widget.disabled) {
        this.activeHold = null;
      } else {
        ah.elapsedMs += dtMs;
        if (ah.elapsedMs >= ah.nextFireMs) {
          ah.nextFireMs += HOLD_REPEAT_INTERVAL_MS;
          hit.widget.onClick();
          this._pulseHaptic(ah.hand, 0.12, 14);
          this.panelRig.markDirty();
        }
      }
    }

    // Update BOTH laser beams independently so neither controller penetrates panels or airports
    const nowHoverMs = performance.now();
    const doLiveHoverScan = isLive && nowHoverMs - this._lastLiveHoverMs >= 50;
    if (doLiveHoverScan) this._lastLiveHoverMs = nowHoverMs;

    for (const [hand, ray, pHit] of [
      ['right', rayR, panelHitR],
      ['left', rayL, panelHitL],
    ]) {
      if (this.draggingPanel && this.draggingPanel.hand === hand) {
        // Re-raycast dragged panel after its new pose so beam terminates exactly on its surface
        const dragHit = this._raycastPanel(hand, ray);
        this._updateBeamVisual(
          hand,
          ray,
          dragHit ? dragHit.distance : this.draggingPanel.dist,
          true,
          0xfbbf24,
          dragHit ? dragHit.point : null
        );
        continue;
      }
      if (pHit) {
        if (!hoverWidget && pHit.widget) hoverWidget = pHit.widget;
        this._cachedLiveHover[hand] = null;
        this._updateBeamVisual(hand, ray, pHit.distance, true, 0xffffff, pHit.point);
      } else if (ray && isLive && this.actions.hoverLiveAircraftByRay) {
        if (doLiveHoverScan) {
          this._cachedLiveHover[hand] = this.actions.hoverLiveAircraftByRay(ray.origin, ray.dir);
        }
        const lHit = this._cachedLiveHover[hand];
        if (lHit) {
          if (!hoveredLiveIcao) hoveredLiveIcao = lHit.icao;
          this._updateBeamVisual(hand, ray, Math.min(lHit.distance, 12.0), true, 0xfbbf24, null);
        } else {
          this._updateBeamVisual(hand, ray, DEFAULT_RAY_LENGTH, false);
        }
      } else if (ray) {
        // Check interactive nearby airport target in open space for hover highlight & laser termination
        const apHit = this.scene.pickAirportByRay(ray.origin, ray.dir, false);
        if (apHit) {
          if (!hoveredAirport) hoveredAirport = apHit;
          this._updateBeamVisual(hand, ray, apHit.distance, true, 0x38bdf8, apHit.hitPoint);
        } else {
          this._updateBeamVisual(hand, ray, DEFAULT_RAY_LENGTH, false);
        }
      }
    }

    this.panelRig.setHover(hoverWidget);
    this.scene.setHoveredAirport(hoveredAirport ? hoveredAirport.code : null);
    if (isLive && this.actions.setHoveredLiveAircraft) {
      this.actions.setHoveredLiveAircraft(hoveredLiveIcao);
    }

    // Keep open Pop-up Flight Card refreshed with live telemetry & async route lookup
    if (isLive && this.flightCard && this.flightCard.mesh.visible) {
      const nowMs = performance.now();
      if (nowMs - this.flightCard.lastRefreshMs >= 300) {
        this.flightCard.lastRefreshMs = nowMs;
        const sel = this.actions.getSelectedLiveAircraft && this.actions.getSelectedLiveAircraft();
        if (sel) this._paintFlightCard(sel);
        else this.hideFlightCard();
      }
    }

    // 2. World scaling & diorama grab
    if (this.twoGripState && this.lcEl && this.rcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      const curDist = Math.max(0.05, this.tmpA.distanceTo(this.tmpB));
      const ratio = curDist / this.twoGripState.startDist;
      this.scaleWorldAroundPivot(this.twoGripState.startScale * ratio, this.twoGripState.pivotWorld);
    } else if (this.rightGrip && !this.leftGrip && Math.abs(this.rightStick.y) > this.navSettings.deadzone) {
      // R-Grip + R-Stick Y -> Continuous scene scaling around focal point 1.6 m in front of observer!
      const ry = this._applyDeadzone(this.rightStick.y);
      const scaleFactor = Math.exp(-ry * 1.35 * dtSec);
      const headPos = new this.THREE.Vector3();
      const headDir = new this.THREE.Vector3();
      camObj.getWorldPosition(headPos);
      camObj.getWorldDirection(headDir);
      const pivot = headPos.addScaledVector(headDir, 1.6);
      this.scaleWorldAroundPivot(this.worldObj.scale.x * scaleFactor, pivot);
    } else if (this.grabState && this.lcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.worldObj.position.set(
        this.grabState.startWorld.x + (this.tmpA.x - this.grabState.startHand.x) * 1.4,
        this.grabState.startWorld.y + (this.tmpA.y - this.grabState.startHand.y) * 1.4,
        this.grabState.startWorld.z + (this.tmpA.z - this.grabState.startHand.z) * 1.4
      );
    }

    // 3. Two-hand trigger time & exposure sculpting
    if (this.twoTrigState && this.lcEl && this.rcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      const curDist = Math.max(0.05, this.tmpA.distanceTo(this.tmpB));
      const ratio = curDist / this.twoTrigState.startDist;
      const nextExpMin = Math.round(Math.max(1, Math.min(1440, (this.twoTrigState.startExposureSec * ratio) / 60)));
      this.actions.setExposureMinutes(nextExpMin);

      const curMidX = (this.tmpA.x + this.tmpB.x) * 0.5;
      const dx = curMidX - this.twoTrigState.startMidX;
      const bounds = this.actions.getWindowBoundsMs();
      const spanSec = Math.max(60, (bounds.endMs - bounds.startMs) / 1000);
      const nextPlayhead = Math.max(0, Math.min(spanSec, this.twoTrigState.startPlayheadSec + dx * spanSec * 0.8));
      this.actions.setPlayheadSec(nextPlayhead);
      this.panelRig.markDirty();
    }

    // Auto-hide HUD toast after its timer expires
    if (this.hudToast && this.hudToast.sprite.visible && performance.now() > this.hudToast.hideAtMs) {
      this.hudToast.sprite.visible = false;
    }

    // Live Sky AR/VR: keep georeferenced rig stationary; use intentional L-Stick X (>0.35) for smooth True-North yaw trim
    if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
      if (Math.abs(this.leftStick.x) > 0.35 && this.actions.adjustLiveFineYaw) {
        const lx = this._applyDeadzone(this.leftStick.x);
        if (lx !== 0) this.actions.adjustLiveFineYaw(lx * 14.0 * dtSec);
      }
      this.panelRig.update();
      return;
    }

    // 4. Frame-rate-independent Configurable Comfort Navigation
    // M3.4: Disable left-stick locomotion whenever Left Grip / world grab is held to prevent
    // conflicting rig + worldObj positive-feedback jumps!
    const cfg = this.navSettings;
    const rig = this.rigEl.object3D;

    const targetVel = this.tmpC.set(0, 0, 0);
    const leftStickFree =
      (!this.draggingPanel || this.draggingPanel.hand !== 'left') &&
      !this.leftGrip &&
      !this.grabState &&
      !this.twoGripState;
    if (leftStickFree) {
      const lx = this._applyDeadzone(this.leftStick.x);
      const ly = this._applyDeadzone(this.leftStick.y);
      if (lx !== 0 || ly !== 0) {
        camObj.getWorldDirection(this.tmpD);
        this.tmpD.y = 0;
        if (this.tmpD.lengthSq() > 1e-4) this.tmpD.normalize();
        this.tmpE.set(-this.tmpD.z, 0, this.tmpD.x);
        const speed = cfg.maxSpeed * cfg.moveSensitivity;
        targetVel.addScaledVector(this.tmpE, lx * speed);
        targetVel.addScaledVector(this.tmpD, -ly * speed);
      }
    } else {
      this.moveVel.set(0, 0, 0);
    }

    if (cfg.accelMode === 'off') {
      this.moveVel.copy(targetVel);
    } else {
      const rate = cfg.accelMode === 'gentle' ? 4.5 : cfg.accelMode === 'crisp' ? 14.0 : 8.0;
      const accel = 1.0 - Math.exp(-rate * dtSec);
      this.moveVel.lerp(targetVel, accel);
    }
    if (this.moveVel.lengthSq() > 1e-6) {
      rig.position.addScaledVector(this.moveVel, dtSec);
    }

    // Right thumbstick Y -> Elevator (disabled when R-Grip is held for continuous scaling or dragging panel)
    const rightStickFree = (!this.draggingPanel || this.draggingPanel.hand !== 'right') && !this.rightGrip;
    if (rightStickFree) {
      const ry = this._applyDeadzone(this.rightStick.y);
      if (ry !== 0) {
        const minY = cfg.floorLock ? 0.0 : -4.0;
        rig.position.y = Math.max(minY, Math.min(12.0, rig.position.y - ry * cfg.verticalSensitivity * dtSec));
      }

      // Right thumbstick X -> Snap 15° / 30° / 45° or Smooth Turn
      if (cfg.turnMode === 'smooth') {
        const rx = this._applyDeadzone(this.rightStick.x);
        if (rx !== 0) {
          const radPerSec = (cfg.smoothTurnDegPerSec * Math.PI) / 180;
          rig.rotation.y -= rx * radPerSec * dtSec;
        }
      } else {
        const snapDeg = cfg.turnMode === 'snap15' ? 15 : cfg.turnMode === 'snap45' ? 45 : 30;
        if (Math.abs(this.rightStick.x) > 0.65) {
          if (!this.snapLatched) {
            const stepRad = (snapDeg * Math.PI) / 180;
            rig.rotation.y += this.rightStick.x > 0 ? -stepRad : stepRad;
            this.snapLatched = true;
          }
        } else if (Math.abs(this.rightStick.x) < 0.25) {
          this.snapLatched = false;
        }
      }
    }

    this.panelRig.update();
  }

  async _triggerVrSnapshot() {
    if (!this.actions.captureVrSnapshot) return;
    this._pulseHaptic('right', 0.35, 45);
    this._showHudToast('Capturing VR PNG…', '#38bdf8', 1200);
    try {
      const res = await this.actions.captureVrSnapshot();
      if (res && res.ok) {
        this._showHudToast(`Saved: ${res.filename}`, '#34d399', 2600);
        this._pulseHaptic('right', 0.25, 30);
      } else {
        this._showHudToast(`Snap failed: ${res?.error || 'err'}`, '#f59e0b', 2400);
      }
    } catch (err) {
      this._showHudToast(`Snap err: ${String(err).slice(0, 20)}`, '#f59e0b', 2400);
    }
  }

  _applyDeadzone(v) {
    const dead = this.navSettings.deadzone;
    const a = Math.abs(v);
    if (a <= dead) return 0;
    const norm = (a - dead) / (1 - dead);
    return Math.sign(v) * norm * norm;
  }
}
