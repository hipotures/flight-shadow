// Meta Quest 3 Touch Plus WebXR controller integration for FlightShadow.
// M3.1:
// - Single world-space interaction ray per controller aligned exactly to WebXR targetRaySpace
//   via VRiemann's rayOf(el) reading A-Frame laser-controls raycaster.data.{origin, direction}.
// - Rays terminate cleanly at the nearest panel or trajectory hit with a 3D hit reticle dot.
// - Remote ray-based grabbing and repositioning of individual spatial panels via header bar.
// - Smooth acceleration/deceleration navigation, configurable sensitivity, deadzone,
//   Snap 30° / Snap 45° / Smooth Turn, optional Floor Lock, and restrained WebXR haptics.

const DEFAULT_RAY_LENGTH = 4.5;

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

    // Configurable comfort navigation settings
    this.navSettings = {
      deadzone: 0.20,
      moveSensitivity: 1.0,    // 0.5, 1.0, 1.8
      maxSpeed: 2.0,           // m/s at 1.0×
      verticalSensitivity: 1.4,
      turnMode: 'snap30',      // 'snap30' | 'snap45' | 'smooth'
      smoothTurnDegPerSec: 65,
      floorLock: true,
    };

    this.leftGrip = false;
    this.rightGrip = false;
    this.leftTrigger = false;
    this.rightTrigger = false;

    // Active drag states
    this.draggingSlider = null; // { hand, widget }
    this.draggingPanel = null;  // { hand, panel, dist, offsetLocal }
    this.grabState = null;      // 1-hand world grab
    this.twoGripState = null;   // 2-hand world scale
    this.twoTrigState = null;   // 2-hand time/exposure gesture

    this.raycaster = new THREE.Raycaster();
    this.tmpA = new THREE.Vector3();
    this.tmpB = new THREE.Vector3();
    this.tmpC = new THREE.Vector3();

    this._initLaserBeams();
    this._bindEvents();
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
        opacity: 0.85,
        depthWrite: false,
      });
      const line = new THREE.Line(geom, mat);
      line.frustumCulled = false;
      line.renderOrder = 105;
      line.visible = false;

      const reticle = new THREE.Mesh(
        new THREE.SphereGeometry(0.014, 12, 12),
        new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        })
      );
      reticle.renderOrder = 106;
      reticle.visible = false;

      // Attach to scene root in WORLD SPACE so vertex positions match WebXR targetRaySpace exactly
      this.sceneEl.object3D.add(line);
      this.sceneEl.object3D.add(reticle);
      return { line, reticle, positions };
    };

    this.beams = {
      left: makeBeamAndReticle(0xfbbf24),
      right: makeBeamAndReticle(0x38bdf8),
    };
  }

  _bindEvents() {
    this.sceneEl.addEventListener('enter-vr', () => this.onEnterVr());
    this.sceneEl.addEventListener('exit-vr', () => this.onExitVr());

    if (this.lcEl) {
      this.lcEl.addEventListener('thumbstickmoved', (e) => {
        this.leftStick.x = e.detail.x || 0;
        this.leftStick.y = e.detail.y || 0;
      });
      this.lcEl.addEventListener('triggerdown', () => this._onTriggerDown('left'));
      this.lcEl.addEventListener('triggerup', () => this._onTriggerUp('left'));
      this.lcEl.addEventListener('gripdown', () => this._onGripDown('left'));
      this.lcEl.addEventListener('gripup', () => this._onGripUp('left'));
      this.lcEl.addEventListener('xbuttondown', () => this.actions.cycleColorMode());
      this.lcEl.addEventListener('ybuttondown', () => {
        const mode = this.panelRig.cycleUiMode(this.inVr);
        const showBeams = this.inVr && mode < 2;
        this._setBeamsVisible(showBeams);
      });
    }

    if (this.rcEl) {
      this.rcEl.addEventListener('thumbstickmoved', (e) => {
        this.rightStick.x = e.detail.x || 0;
        this.rightStick.y = e.detail.y || 0;
      });
      this.rcEl.addEventListener('triggerdown', () => this._onTriggerDown('right'));
      this.rcEl.addEventListener('triggerup', () => this._onTriggerUp('right'));
      this.rcEl.addEventListener('gripdown', () => this._onGripDown('right'));
      this.rcEl.addEventListener('gripup', () => this._onGripUp('right'));
      this.rcEl.addEventListener('abuttondown', () => this.recenterPanels());
      this.rcEl.addEventListener('bbuttondown', () => this.actions.togglePlay());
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

    this.rigEl.object3D.position.set(0, 0, 0);
    this.rigEl.object3D.rotation.set(0, 0, 0);
    this.camEl.object3D.position.set(0, 1.6, 0);
    this.camEl.object3D.quaternion.identity();
    this.moveVel.set(0, 0, 0);

    const s = this.actions.getState();
    const rKm = Math.max(10, (s && s.radiusKm) || 50);
    const vrScale = Math.max(0.0022, Math.min(0.05, 1.75 / rKm));
    this.worldObj.scale.setScalar(vrScale);
    this.worldObj.position.set(0, 0.95, -2.1);

    this._setBeamsVisible(true);
    this.panelRig.uiMode = 0;
    this.panelRig.setVisible(true);
    this.recenterPanels();
    this.panelRig.markDirty();
  }

  onExitVr() {
    this.inVr = false;
    const uiLayer = document.getElementById('ui-layer');
    if (uiLayer) uiLayer.hidden = false;

    this._setBeamsVisible(false);
    this.panelRig.setVisible(false);
    this.draggingPanel = null;
    this.draggingSlider = null;
    this.moveVel.set(0, 0, 0);

    this.worldObj.position.set(0, 0, 0);
    this.worldObj.scale.setScalar(this.scene.spatialScale);
    this.rigEl.object3D.position.set(0, 0, 0);
    this.rigEl.object3D.rotation.set(0, 0, 0);
    this.scene.applyCamera();
  }

  recenterPanels() {
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;
    this.panelRig.recenterToCamera(camObj);
  }

  /**
   * Exact VRiemann WebXR targetRaySpace extraction.
   * Reads A-Frame laser-controls' raycaster.data.{origin, direction} (populated with
   * Meta Quest Touch Plus's true pointing axis) and transforms by el.object3D.matrixWorld.
   * Used identically for beam rendering, UI hit testing, panel grabbing, and trajectory picking.
   */
  getControllerRay(hand) {
    const el = hand === 'left' ? this.lcEl : this.rcEl;
    if (!el || !el.object3D) return null;
    el.object3D.updateWorldMatrix(true, false);
    const rc = el.components && el.components.raycaster && el.components.raycaster.data;
    const lo = rc && rc.origin
      ? new this.THREE.Vector3(rc.origin.x, rc.origin.y, rc.origin.z)
      : new this.THREE.Vector3(0, 0, 0);
    const ld = rc && rc.direction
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
    this.raycaster.set(ray.origin, ray.dir);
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

  _updateBeamVisual(hand, ray, hitDist, hasHit) {
    const beam = this.beams[hand];
    if (!beam || !beam.line.visible || !ray) return;
    const dist = Math.max(0.05, Math.min(DEFAULT_RAY_LENGTH, hitDist));
    const p = beam.positions;
    p[0] = ray.origin.x;
    p[1] = ray.origin.y;
    p[2] = ray.origin.z;
    p[3] = ray.origin.x + ray.dir.x * dist;
    p[4] = ray.origin.y + ray.dir.y * dist;
    p[5] = ray.origin.z + ray.dir.z * dist;
    beam.line.geometry.attributes.position.needsUpdate = true;

    if (hasHit) {
      beam.reticle.position.set(p[3], p[4], p[5]);
      beam.reticle.visible = true;
    } else {
      beam.reticle.visible = false;
    }
  }

  _onTriggerDown(hand) {
    if (hand === 'left') this.leftTrigger = true;
    else this.rightTrigger = true;

    const ray = this.getControllerRay(hand);

    // 1. Check spatial UI panel hit first (when panels are visible)
    const hit = this._raycastPanel(hand, ray);
    if (hit) {
      if (hit.widget && hit.widget.type === 'drag_handle') {
        // Remote ray-based panel grab!
        const panel = hit.panel;
        panel.isGrabbed = true;
        panel.dirty = true;
        const panelWorldPos = new this.THREE.Vector3();
        panel.mesh.getWorldPosition(panelWorldPos);
        const offsetWorld = panelWorldPos.clone().sub(hit.point);
        this.draggingPanel = {
          hand,
          panel,
          dist: Math.max(0.75, Math.min(3.5, hit.distance)),
          offsetWorld,
        };
        this._pulseHaptic(hand, 0.22, 25);
        return;
      }
      if (hit.widget && hit.widget.type === 'button') {
        hit.widget.onClick();
        this._pulseHaptic(hand, 0.28, 30);
        this.panelRig.markDirty();
        return;
      }
      if (hit.widget && hit.widget.type === 'slider') {
        this.draggingSlider = { hand, widget: hit.widget };
        hit.widget.onChange(hit.frac);
        this._pulseHaptic(hand, 0.18, 20);
        this.panelRig.markDirty();
        return;
      }
      // Clicked panel background — consume without accidentally picking a flight behind the panel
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

    // 3. Single trigger in open space -> nearby airport pick or 3D trajectory pick
    if (ray) {
      const pickedAp = this.scene.pickAirportByRay(ray.origin, ray.dir);
      if (pickedAp) {
        this._pulseHaptic(hand, 0.28, 30);
        this.panelRig.markDirty();
        return;
      }
      const picked = this.scene.pickByRay(ray.origin, ray.dir, true);
      if (picked) {
        this._pulseHaptic(hand, 0.32, 40);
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
    if (!this.leftTrigger || !this.rightTrigger) {
      this.twoTrigState = null;
    }
  }

  _onGripDown(hand) {
    if (hand === 'left') this.leftGrip = true;
    else this.rightGrip = true;

    if (this.leftGrip && this.rightGrip && this.lcEl && this.rcEl) {
      this.grabState = null;
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      this.twoGripState = {
        startDist: Math.max(0.08, this.tmpA.distanceTo(this.tmpB)),
        startScale: this.worldObj.scale.x,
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

    // 1. Raycast both controllers using exact targetRaySpace and update single world-space beams
    const rayL = this.getControllerRay('left');
    const rayR = this.getControllerRay('right');
    let hoverWidget = null;

    if (this.draggingPanel) {
      const dp = this.draggingPanel;
      const dragRay = dp.hand === 'left' ? rayL : rayR;
      const stick = dp.hand === 'left' ? this.leftStick : this.rightStick;
      if (dragRay) {
        // Thumbstick Y adjusts panel distance smoothly while grabbing
        if (Math.abs(stick.y) > 0.2) {
          dp.dist = Math.max(0.75, Math.min(3.5, dp.dist - stick.y * 1.4 * dtSec));
        }
        const targetWorld = dragRay.origin.clone()
          .addScaledVector(dragRay.dir, dp.dist)
          .add(dp.offsetWorld);
        this.panelRig.root.updateMatrixWorld(true);
        const localPos = this.panelRig.root.worldToLocal(targetWorld.clone());
        dp.panel.mesh.position.copy(localPos);

        // Keep grabbed panel facing the observer comfortably
        const camPos = new this.THREE.Vector3();
        camObj.getWorldPosition(camPos);
        const camLocal = this.panelRig.root.worldToLocal(camPos);
        dp.panel.mesh.lookAt(camLocal);

        this._updateBeamVisual(dp.hand, dragRay, dp.dist, true);
      }
      const otherHand = dp.hand === 'left' ? 'right' : 'left';
      const otherRay = dp.hand === 'left' ? rayR : rayL;
      this._updateBeamVisual(otherHand, otherRay, DEFAULT_RAY_LENGTH, false);
    } else if (this.draggingSlider) {
      const ds = this.draggingSlider;
      const sRay = ds.hand === 'left' ? rayL : rayR;
      const hit = this._raycastPanel(ds.hand, sRay);
      if (hit && hit.widget && hit.widget.id === ds.widget.id) {
        hit.widget.onChange(hit.frac);
        this.panelRig.markDirty();
        hoverWidget = hit.widget;
      }
      this._updateBeamVisual(ds.hand, sRay, hit ? hit.distance : DEFAULT_RAY_LENGTH, !!hit);
      const otherHand = ds.hand === 'left' ? 'right' : 'left';
      const otherRay = ds.hand === 'left' ? rayR : rayL;
      this._updateBeamVisual(otherHand, otherRay, DEFAULT_RAY_LENGTH, false);
    } else {
      const hitR = this._raycastPanel('right', rayR);
      const hitL = this._raycastPanel('left', rayL);
      hoverWidget = (hitR && hitR.widget) || (hitL && hitL.widget) || null;
      this._updateBeamVisual('right', rayR, hitR ? hitR.distance : DEFAULT_RAY_LENGTH, !!hitR);
      this._updateBeamVisual('left', rayL, hitL ? hitL.distance : DEFAULT_RAY_LENGTH, !!hitL);
    }
    this.panelRig.setHover(hoverWidget);

    // 2. Two-hand grip world scaling / 1-hand diorama grab (separated from panel grab)
    if (this.twoGripState && this.lcEl && this.rcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      const curDist = Math.max(0.05, this.tmpA.distanceTo(this.tmpB));
      const ratio = curDist / this.twoGripState.startDist;
      const nextScale = Math.max(0.0018, Math.min(0.25, this.twoGripState.startScale * ratio));
      this.worldObj.scale.setScalar(nextScale);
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

    // 4. Configurable Comfort Navigation (disabled on stick currently adjusting panel distance)
    const cfg = this.navSettings;
    const dead = cfg.deadzone;
    const rig = this.rigEl.object3D;

    const applyDeadzone = (v) => {
      const a = Math.abs(v);
      if (a <= dead) return 0;
      const norm = (a - dead) / (1 - dead);
      // Smooth quadratic response curve for gentle micro-adjustments
      return Math.sign(v) * norm * norm;
    };

    const targetVel = this.tmpC.set(0, 0, 0);
    if (!this.draggingPanel || this.draggingPanel.hand !== 'left') {
      const lx = applyDeadzone(this.leftStick.x);
      const ly = applyDeadzone(this.leftStick.y);
      if (lx !== 0 || ly !== 0) {
        const fwd = new this.THREE.Vector3();
        camObj.getWorldDirection(fwd);
        fwd.y = 0;
        if (fwd.lengthSq() > 1e-4) fwd.normalize();
        const right = new this.THREE.Vector3(-fwd.z, 0, fwd.x);
        const speed = cfg.maxSpeed * cfg.moveSensitivity;
        targetVel.addScaledVector(right, lx * speed);
        targetVel.addScaledVector(fwd, -ly * speed);
      }
    }

    // Smooth exponential acceleration & deceleration
    const accel = 1.0 - Math.exp(-8.5 * dtSec);
    this.moveVel.lerp(targetVel, accel);
    if (this.moveVel.lengthSq() > 1e-6) {
      rig.position.addScaledVector(this.moveVel, dtSec);
    }

    // Right thumbstick Y -> Elevator (with optional Floor Lock)
    if (!this.draggingPanel || this.draggingPanel.hand !== 'right') {
      const ry = applyDeadzone(this.rightStick.y);
      if (ry !== 0) {
        const minY = cfg.floorLock ? 0.0 : -3.0;
        rig.position.y = Math.max(minY, Math.min(10.0, rig.position.y - ry * cfg.verticalSensitivity * dtSec));
      }

      // Right thumbstick X -> Snap 30°, Snap 45°, or Smooth Turn
      if (cfg.turnMode === 'smooth') {
        const rx = applyDeadzone(this.rightStick.x);
        if (rx !== 0) {
          const radPerSec = (cfg.smoothTurnDegPerSec * Math.PI) / 180;
          rig.rotation.y -= rx * radPerSec * dtSec;
        }
      } else {
        const snapDeg = cfg.turnMode === 'snap45' ? 45 : 30;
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
}
