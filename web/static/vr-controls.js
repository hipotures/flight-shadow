// Meta Quest 3 Touch Plus WebXR controller integration for FlightShadow.
// Implements laser-pointer UI interaction, 3D trajectory picking, comfort navigation
// (head-relative strafe, discrete snap-turn, elevator), 1-hand diorama grab,
// 2-hand grip spatial scaling, and 2-hand trigger time/exposure sculpting.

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

    // Controller state
    this.leftStick = { x: 0, y: 0 };
    this.rightStick = { x: 0, y: 0 };
    this.snapLatched = false;

    this.leftGrip = false;
    this.rightGrip = false;
    this.leftTrigger = false;
    this.rightTrigger = false;

    // Active drag states
    this.draggingSlider = null; // { hand, widget }
    this.grabState = null;      // 1-hand world grab
    this.twoGripState = null;   // 2-hand world scale
    this.twoTrigState = null;   // 2-hand time/exposure gesture

    this.raycaster = new THREE.Raycaster();
    this.rayOrigin = new THREE.Vector3();
    this.rayDir = new THREE.Vector3();
    this.tmpA = new THREE.Vector3();
    this.tmpB = new THREE.Vector3();

    this._initLaserBeams();
    this._bindEvents();
  }

  _initLaserBeams() {
    const THREE = this.THREE;
    const makeBeam = (colorHex) => {
      const geom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -4.5),
      ]);
      const mat = new THREE.LineBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
      });
      const line = new THREE.Line(geom, mat);
      line.visible = false;
      return line;
    };

    this.leftBeam = makeBeam(0xfbbf24);
    this.rightBeam = makeBeam(0x38bdf8);
    if (this.lcEl) this.lcEl.object3D.add(this.leftBeam);
    if (this.rcEl) this.rcEl.object3D.add(this.rightBeam);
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
        this.leftBeam.visible = showBeams;
        this.rightBeam.visible = showBeams;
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

  onEnterVr() {
    this.inVr = true;
    const uiLayer = document.getElementById('ui-layer');
    if (uiLayer) uiLayer.hidden = true;

    // Position the airspace fountain as a comfortable 3.5m room-scale sculpture in front of the user
    this.rigEl.object3D.position.set(0, 0, 0);
    this.rigEl.object3D.rotation.set(0, 0, 0);
    this.camEl.object3D.position.set(0, 1.6, 0);
    this.camEl.object3D.quaternion.identity();

    const vrScale = 0.035; // 50 km -> 1.75 m radius
    this.worldObj.scale.setScalar(vrScale);
    this.worldObj.position.set(0, 0.95, -2.1);

    this.leftBeam.visible = true;
    this.rightBeam.visible = true;
    this.panelRig.uiMode = 0;
    this.panelRig.setVisible(true);
    this.recenterPanels();
    this.panelRig.markDirty();
  }

  onExitVr() {
    this.inVr = false;
    const uiLayer = document.getElementById('ui-layer');
    if (uiLayer) uiLayer.hidden = false;

    this.leftBeam.visible = false;
    this.rightBeam.visible = false;
    this.panelRig.setVisible(false);

    // Restore desktop scale & origin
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

  _controllerRay(hand) {
    const el = hand === 'left' ? this.lcEl : this.rcEl;
    if (!el) return null;
    const obj = el.object3D;
    obj.getWorldPosition(this.rayOrigin);
    this.rayDir.set(0, 0, -1).applyQuaternion(obj.getWorldQuaternion(new this.THREE.Quaternion())).normalize();
    this.raycaster.set(this.rayOrigin, this.rayDir);
    return { origin: this.rayOrigin, dir: this.rayDir };
  }

  _raycastPanel(hand) {
    if (!this.panelRig.root.visible) return null;
    if (!this._controllerRay(hand)) return null;
    const hits = this.raycaster.intersectObjects(this.panelRig.getMeshes(), false);
    if (hits.length === 0) return null;
    const hit = hits[0];
    const panel = hit.object.userData.fsPanel;
    if (!panel || !hit.uv) return null;
    const res = panel.hit(hit.uv.x, hit.uv.y);
    return res ? { ...res, distance: hit.distance } : null;
  }

  _onTriggerDown(hand) {
    if (hand === 'left') this.leftTrigger = true;
    else this.rightTrigger = true;

    // 1. Check spatial UI panel hit first
    const hit = this._raycastPanel(hand);
    if (hit) {
      if (hit.widget.type === 'button') {
        hit.widget.onClick();
        this.panelRig.markDirty();
      } else if (hit.widget.type === 'slider') {
        this.draggingSlider = { hand, widget: hit.widget };
        hit.widget.onChange(hit.frac);
        this.panelRig.markDirty();
      }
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

    // 3. Single right trigger in open space -> 3D trajectory ray pick
    if (hand === 'right' && this._controllerRay('right')) {
      this.scene.pickByRay(this.rayOrigin, this.rayDir);
      this.panelRig.markDirty();
    }
  }

  _onTriggerUp(hand) {
    if (hand === 'left') this.leftTrigger = false;
    else this.rightTrigger = false;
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
      // Transition to two-hand world scaling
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

    // 1. Update laser hover & active slider drag
    if (this.draggingSlider) {
      const hit = this._raycastPanel(this.draggingSlider.hand);
      if (hit && hit.widget.id === this.draggingSlider.widget.id) {
        hit.widget.onChange(hit.frac);
        this.panelRig.markDirty();
      }
    } else {
      const rHit = this._raycastPanel('right') || this._raycastPanel('left');
      this.panelRig.setHover(rHit ? rHit.widget : null);
    }

    // 2. Two-hand grip world scaling
    if (this.twoGripState && this.lcEl && this.rcEl) {
      this.lcEl.object3D.getWorldPosition(this.tmpA);
      this.rcEl.object3D.getWorldPosition(this.tmpB);
      const curDist = Math.max(0.05, this.tmpA.distanceTo(this.tmpB));
      const ratio = curDist / this.twoGripState.startDist;
      const nextScale = Math.max(0.005, Math.min(0.25, this.twoGripState.startScale * ratio));
      this.worldObj.scale.setScalar(nextScale);
    } else if (this.grabState && this.lcEl) {
      // 1-hand diorama reposition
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

    // 4. Comfort Navigation: Left thumbstick head-relative strafe/forward, Right stick snap-turn + elevator
    const dead = 0.18;
    const rig = this.rigEl.object3D;
    const camObj = this.camEl.getObject3D('camera') || this.camEl.object3D;

    if (Math.abs(this.leftStick.x) > dead || Math.abs(this.leftStick.y) > dead) {
      const fwd = new this.THREE.Vector3();
      camObj.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-4) fwd.normalize();
      const right = new this.THREE.Vector3(-fwd.z, 0, fwd.x);
      const moveSpeed = 2.2 * dtSec;
      rig.position.addScaledVector(right, this.leftStick.x * moveSpeed);
      rig.position.addScaledVector(fwd, -this.leftStick.y * moveSpeed);
    }

    // Right thumbstick Y -> Elevator
    if (Math.abs(this.rightStick.y) > dead) {
      rig.position.y = Math.max(-1.0, Math.min(8.0, rig.position.y - this.rightStick.y * 1.8 * dtSec));
    }

    // Right thumbstick X -> Comfort discrete snap-turn (+/- 30 deg)
    if (Math.abs(this.rightStick.x) > 0.65) {
      if (!this.snapLatched) {
        const stepRad = (30 * Math.PI) / 180;
        rig.rotation.y += this.rightStick.x > 0 ? -stepRad : stepRad;
        this.snapLatched = true;
      }
    } else if (Math.abs(this.rightStick.x) < 0.25) {
      this.snapLatched = false;
    }

    this.panelRig.update();
  }
}
