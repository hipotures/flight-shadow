// Canvas-backed 3D spatial UI panels for Meta Quest 3 WebXR.
// M3.3:
// - True hardware depth occlusion (depthTest: true, depthWrite: true, alphaTest: 0.04).
// - Observer-relative anchoring ("Follow Observer" default under #rig, optional "World Locked").
// - Lock Panels mode, smooth roll-free observer-facing orientation helper, reliable Recenter & Reset.
// - Dedicated toggleable VR Settings & Guide panel (locomotion, turn modes, deadzones, labels, legend).
// - Press-and-hold numeric controls with current values, units, and min/max limit states.
// - High-contrast simplified Radar Shadow VR mark (/assets/flightshadow-vr.svg).

import {
  formatDistance,
  formatElevation,
  formatRadius,
  formatRunwayLength,
  formatTrailWidth,
  getProfileMeta,
} from './units.js';

const SANS = '"IBM Plex Sans", system-ui, sans-serif';
const MONO = '"IBM Plex Mono", ui-monospace, monospace';
const PANEL_RENDER_ORDER = 20;
const LAYOUT_STORAGE_KEY = 'fs.vr.panelLayout.v2';
const PANEL_PREFS_STORAGE_KEY = 'fs.vr.panelPrefs.v1';

/**
 * Compute a roll-free local quaternion that orients a panel's +Z front face toward `headWorldPos`.
 * Works identically regardless of parent transforms (#rig vs world), teleportation, or scene scale.
 */
export function computeObserverFacingLocalQuat(
  THREE,
  panelWorldPos,
  headWorldPos,
  parentWorldQuat,
  maxPitchRad = 0.56
) {
  const dx = headWorldPos.x - panelWorldPos.x;
  const dy = headWorldPos.y - panelWorldPos.y;
  const dz = headWorldPos.z - panelWorldPos.z;
  const horizDist = Math.hypot(dx, dz);

  const yaw = horizDist > 1e-4 ? Math.atan2(dx, dz) : 0;
  const rawPitch = horizDist > 1e-4 ? -Math.atan2(dy, horizDist) : 0;
  const pitch = Math.max(-maxPitchRad, Math.min(maxPitchRad, rawPitch));

  const worldQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'));
  if (!parentWorldQuat) return worldQuat;
  return parentWorldQuat.clone().invert().multiply(worldQuat);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawText(ctx, str, x, y, opts = {}) {
  ctx.font = `${opts.weight || 500} ${opts.size || 24}px ${opts.font || SANS}`;
  ctx.fillStyle = opts.color || '#e2e8f0';
  ctx.textAlign = opts.align || 'left';
  ctx.textBaseline = opts.base || 'alphabetic';
  ctx.fillText(str, x, y);
}

class SpatialPanel {
  constructor(THREE, name, wM, hM, pw, ph, title, paintFn) {
    this.name = name;
    this.wM = wM;
    this.hM = hM;
    this.pw = pw;
    this.ph = ph;
    this.title = title;
    this.paintFn = paintFn;
    this.widgets = [];
    this.dirty = true;
    this.isGrabbed = false;
    this.isLocked = false;

    this.canvas = document.createElement('canvas');
    this.canvas.width = pw;
    this.canvas.height = ph;
    this.ctx = this.canvas.getContext('2d');

    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 8;

    // 100% opaque material (transparent: false) so Quest 3 AR passthrough compositor
    // treats every panel pixel as solid alpha=1.0 (eliminates premultiplied-alpha bleed/blur/shimmer)
    // and guarantees physically accurate hardware Z-occlusion in both stereo eyes.
    const mat = new THREE.MeshBasicMaterial({
      map: this.tex,
      transparent: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      depthTest: true,
      depthWrite: true,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(wM, hM), mat);
    this.mesh.renderOrder = PANEL_RENDER_ORDER;
    this.mesh.userData.fsPanel = this;
  }

  redraw(hoverWidget) {
    this.dirty = false;
    this.widgets = [];
    const c = this.ctx;
    c.clearRect(0, 0, this.pw, this.ph);

    // Sharp Retro-Tech 100% opaque dark panel backing (solid alpha=1.0 for crisp AR/VR legibility)
    c.fillStyle = '#070b13';
    c.fillRect(0, 0, this.pw, this.ph);
    c.strokeStyle = this.isGrabbed ? '#fbbf24' : '#4a6b94';
    c.lineWidth = this.isGrabbed ? 6 : 4;
    c.strokeRect(2, 2, this.pw - 4, this.ph - 4);

    // Clearly identifiable draggable top header bar (54 px tall)
    const dragId = `${this.name}:drag`;
    const isDragHover = !this.isLocked && ((hoverWidget && hoverWidget.id === dragId) || this.isGrabbed);
    c.fillStyle = this.isGrabbed
      ? 'rgba(251, 191, 36, 0.28)'
      : isDragHover
        ? 'rgba(56, 189, 248, 0.24)'
        : 'rgba(18, 28, 46, 0.96)';
    roundRect(c, 6, 6, this.pw - 12, 52, 8);
    c.fill();

    // Top accent stripe
    c.fillStyle = this.isGrabbed ? '#fbbf24' : this.isLocked ? '#64748b' : 'rgba(56, 189, 248, 0.78)';
    c.fillRect(14, 8, this.pw - 28, 3);

    // Grip dots + optional high-contrast VR Radar Shadow mark + title
    drawText(c, this.isLocked ? '🔒' : '⠿', 22, 41, {
      size: 22,
      weight: 700,
      color: isDragHover ? '#fbbf24' : '#64748b',
    });
    let titleX = 54;
    if (this.brandIcon && this.brandIcon.complete && this.brandIcon.naturalWidth > 0) {
      c.drawImage(this.brandIcon, 50, 12, 38, 38);
      titleX = 98;
    }
    drawText(c, this.title, titleX, 40, { size: 22, weight: 700, color: '#f8fafc' });
    const statusRight = this.isLocked
      ? 'PANELS LOCKED'
      : this.isGrabbed
        ? 'MOVING (STICK: DIST)'
        : 'GRAB HEADER TO MOVE';
    drawText(c, statusRight, this.pw - 24, 39, {
      size: 15,
      font: MONO,
      align: 'right',
      color: this.isGrabbed ? '#fbbf24' : isDragHover ? '#38bdf8' : '#64748b',
    });

    this.widgets.push({
      id: dragId,
      type: 'drag_handle',
      x: 6,
      y: 6,
      w: this.pw - 12,
      h: 52,
      panel: this,
    });

    this.paintFn(c, this, hoverWidget);
    this.tex.needsUpdate = true;
  }

  button(c, x, y, w, h, label, onClick, opts = {}) {
    const id = opts.id || `${this.name}:${label}:${x}:${y}`;
    const disabled = !!opts.disabled;
    const isHover = !disabled && opts.hoverWidget && opts.hoverWidget.id === id;
    const active = !!opts.active;
    const accent = !!opts.accent;
    const warn = !!opts.warn;

    if (disabled) {
      c.fillStyle = 'rgba(15, 22, 36, 0.72)';
    } else if (active) {
      c.fillStyle = 'rgba(56, 189, 248, 0.34)';
    } else if (accent) {
      c.fillStyle = isHover ? 'rgba(180, 224, 96, 0.96)' : 'rgba(163, 214, 82, 0.88)';
    } else if (warn) {
      c.fillStyle = isHover ? 'rgba(251, 191, 36, 0.38)' : 'rgba(251, 191, 36, 0.22)';
    } else if (isHover) {
      c.fillStyle = 'rgba(56, 189, 248, 0.22)';
    } else {
      c.fillStyle = 'rgba(20, 29, 46, 0.94)';
    }

    roundRect(c, x, y, w, h, 6);
    c.fill();

    c.strokeStyle = disabled
      ? 'rgba(71, 85, 105, 0.28)'
      : isHover
        ? '#f8fafc'
        : active
          ? '#38bdf8'
          : accent
            ? '#d9f99d'
            : warn
              ? '#fbbf24'
              : 'rgba(120, 152, 196, 0.42)';
    c.lineWidth = isHover ? 3 : 1.5;
    roundRect(c, x, y, w, h, 6);
    c.stroke();

    c.fillStyle = disabled ? '#475569' : accent ? '#09101a' : warn ? '#fde68a' : '#f1f5f9';
    c.font = `600 ${opts.fontSize || Math.min(22, Math.floor(h * 0.44))}px ${opts.mono ? MONO : SANS}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(label, x + w / 2, y + h / 2 + 1);

    this.widgets.push({
      id,
      type: 'button',
      x,
      y,
      w,
      h,
      label,
      onClick,
      disabled,
      holdable: !!opts.holdable,
      panel: this,
    });
  }

  /**
   * Numeric stepper with press-and-hold repeat, current formatted value, and explicit min/max states.
   */
  stepper(c, x, y, w, h, label, valueStr, onDec, onInc, opts = {}) {
    const atMin = !!opts.atMin;
    const atMax = !!opts.atMax;
    const btnW = opts.btnW || 44;
    const idBase = opts.id || `${this.name}:step:${label}:${x}:${y}`;

    this.button(c, x, y, btnW, h, '−', onDec, {
      id: `${idBase}:dec`,
      mono: true,
      fontSize: 22,
      disabled: atMin,
      holdable: true,
      hoverWidget: opts.hoverWidget,
    });

    const midX = x + btnW + 4;
    const midW = w - btnW * 2 - 8;
    c.fillStyle = 'rgba(13, 20, 34, 0.94)';
    roundRect(c, midX, y, midW, h, 6);
    c.fill();
    c.strokeStyle = atMin || atMax ? 'rgba(251, 191, 36, 0.55)' : 'rgba(120, 152, 196, 0.30)';
    c.lineWidth = 1.2;
    roundRect(c, midX, y, midW, h, 6);
    c.stroke();

    drawText(c, label, midX + midW / 2, y + h * 0.36, {
      size: 13,
      weight: 600,
      align: 'center',
      base: 'middle',
      color: '#94a3b8',
    });
    drawText(c, valueStr, midX + midW / 2, y + h * 0.72, {
      size: 16,
      font: MONO,
      weight: 700,
      align: 'center',
      base: 'middle',
      color: atMin || atMax ? '#fde68a' : '#f8fafc',
    });

    this.button(c, x + w - btnW, y, btnW, h, '+', onInc, {
      id: `${idBase}:inc`,
      mono: true,
      fontSize: 22,
      disabled: atMax,
      holdable: true,
      hoverWidget: opts.hoverWidget,
    });
  }

  slider(c, x, y, w, h, frac, onChange, opts = {}) {
    const id = opts.id || `${this.name}:slider:${x}:${y}`;
    const isHover = opts.hoverWidget && opts.hoverWidget.id === id;
    const clamped = Math.max(0, Math.min(1, frac));
    const fillColor = opts.color || '#38bdf8';

    c.fillStyle = 'rgba(26, 36, 56, 0.95)';
    roundRect(c, x, y + h * 0.32, w, h * 0.36, 6);
    c.fill();

    c.fillStyle = fillColor;
    roundRect(c, x, y + h * 0.32, Math.max(8, w * clamped), h * 0.36, 6);
    c.fill();

    const tx = x + w * clamped;
    c.beginPath();
    c.arc(tx, y + h * 0.5, isHover ? 16 : 13, 0, Math.PI * 2);
    c.fillStyle = isHover ? '#ffffff' : fillColor;
    c.fill();
    c.strokeStyle = '#070b13';
    c.lineWidth = 3;
    c.stroke();

    this.widgets.push({ id, type: 'slider', x, y, w, h, onChange, panel: this });
  }

  hit(u, v) {
    const px = u * this.pw;
    const py = (1 - v) * this.ph;
    for (const w of this.widgets) {
      if (px >= w.x && px <= w.x + w.w && py >= w.y && py <= w.y + w.h) {
        return {
          widget: w,
          frac: Math.max(0, Math.min(1, (px - w.x) / Math.max(1, w.w))),
        };
      }
    }
    return null;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.tex.dispose();
  }
}

const QUICK_AIRPORTS = ['EPKK', 'EGLL', 'KJFK', 'EDDF', 'KORD', 'RJTT'];
const KB_ROWS = [
  ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
  ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
  ['Z', 'X', 'C', 'V', 'B', 'N', 'M'],
];

const DEFAULT_ARC = {
  nav: { deg: -44, yM: 1.38, radius: 1.88, tiltX: 0 },
  ctrl: { deg: 0, yM: 0.78, radius: 1.68, tiltX: -0.26 },
  info: { deg: 44, yM: 1.38, radius: 1.88, tiltX: 0 },
  settings: { deg: 0, yM: 1.54, radius: 1.72, tiltX: 0.04 },
};

export class VrPanelRig {
  constructor(THREE, panelsRootObj, rigObj, sceneRootObj, actions) {
    this.THREE = THREE;
    this.root = panelsRootObj;
    this.rigObj = rigObj;
    this.sceneRootObj = sceneRootObj;
    this.actions = actions;
    this.hoverWidget = null;
    this.searchQuery = '';
    this.searchResults = [];
    this.uiMode = 0; // 0 = panels shown, 1 = panels hidden (beams active), 2 = all hidden
    this.settingsOpen = false;
    this.anchorMode = 'follow'; // 'follow' (default, under #rig) | 'world' (under scene root)
    this.panelsLocked = false;

    this._loadPrefs();
    this.panels = {};
    this._buildPanels();
    this.loadSavedLayout();
    this._applyAnchorParent(false);
    this.setVisible(false);
  }

  _loadPrefs() {
    try {
      const raw = localStorage.getItem(PANEL_PREFS_STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p.anchorMode === 'follow' || p.anchorMode === 'world') this.anchorMode = p.anchorMode;
      if (typeof p.panelsLocked === 'boolean') this.panelsLocked = p.panelsLocked;
    } catch (_) {}
  }

  _savePrefs() {
    try {
      localStorage.setItem(
        PANEL_PREFS_STORAGE_KEY,
        JSON.stringify({
          anchorMode: this.anchorMode,
          panelsLocked: this.panelsLocked,
        })
      );
    } catch (_) {}
  }

  setAnchorMode(mode) {
    if (mode !== 'follow' && mode !== 'world') return;
    if (this.anchorMode === mode) return;
    this.anchorMode = mode;
    this._applyAnchorParent(true);
    this._savePrefs();
    this.markDirty();
  }

  toggleAnchorMode() {
    this.setAnchorMode(this.anchorMode === 'follow' ? 'world' : 'follow');
  }

  setPanelsLocked(locked) {
    this.panelsLocked = !!locked;
    for (const p of Object.values(this.panels)) {
      p.isLocked = this.panelsLocked;
      p.dirty = true;
    }
    this._savePrefs();
  }

  togglePanelsLocked() {
    this.setPanelsLocked(!this.panelsLocked);
  }

  toggleSettingsPanel() {
    this.settingsOpen = !this.settingsOpen;
    if (this.panels.settings) {
      this.panels.settings.mesh.visible = this.settingsOpen;
      this.panels.settings.dirty = true;
    }
    this.markDirty();
  }

  _applyAnchorParent(preserveWorldTransform) {
    const targetParent = this.anchorMode === 'world' ? this.sceneRootObj : this.rigObj;
    if (!targetParent || this.root.parent === targetParent) return;
    if (preserveWorldTransform) {
      this.root.updateMatrixWorld(true);
      targetParent.updateMatrixWorld(true);
      targetParent.attach(this.root);
    } else {
      targetParent.add(this.root);
    }
  }

  _buildPanels() {
    const THREE = this.THREE;

    // 1. Left panel: Airport search keyboard, presets, UTC date, radius, window
    const nav = new SpatialPanel(THREE, 'nav', 0.96, 1.24, 820, 1060, 'AIRPORT & DATASET', (c, p, hov) => {
      const s = this.actions.getState();
      const ap = s.airport;
      const apLabel = ap
        ? `${ap.icao_code || ap.ident}${ap.iata_code ? ' / ' + ap.iata_code : ''} — ${ap.name.slice(0, 34)}`
        : 'No airport selected';
      drawText(c, apLabel, 28, 96, { size: 20, font: MONO, color: '#fbbf24' });

      // Quick airports row
      let x = 28;
      for (const code of QUICK_AIRPORTS) {
        p.button(c, x, 114, 120, 48, code, () => this.actions.selectAirport(code), {
          active: ap && (ap.icao_code === code || ap.ident === code),
          mono: true,
          hoverWidget: hov,
        });
        x += 128;
      }

      // On-panel VR Search Keyboard
      drawText(c, 'SEARCH AIRPORT (ICAO / IATA / NAME)', 28, 198, { size: 18, color: '#94a3b8' });
      c.fillStyle = 'rgba(15, 23, 42, 0.95)';
      roundRect(c, 28, 210, 540, 50, 6);
      c.fill();
      c.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      c.lineWidth = 2;
      roundRect(c, 28, 210, 540, 50, 6);
      c.stroke();
      drawText(c, this.searchQuery || 'Tap letters below…', 44, 243, {
        size: 24,
        font: MONO,
        color: this.searchQuery ? '#f8fafc' : '#64748b',
      });

      p.button(c, 580, 210, 100, 50, 'BKSP', () => this._kbBackspace(), { mono: true, hoverWidget: hov });
      p.button(c, 690, 210, 102, 50, 'CLR', () => this._kbClear(), { mono: true, hoverWidget: hov });

      let ky = 274;
      for (let r = 0; r < KB_ROWS.length; r++) {
        const row = KB_ROWS[r];
        let kx = 28 + r * 24;
        for (const ch of row) {
          p.button(c, kx, ky, 70, 52, ch, () => this._kbAppend(ch), {
            mono: true,
            fontSize: 22,
            hoverWidget: hov,
          });
          kx += 76;
        }
        ky += 58;
      }

      // Search results list (top 3 matches)
      let ry = 460;
      const results = this.searchResults.slice(0, 3);
      if (results.length > 0) {
        for (const a of results) {
          const code = a.icao_code || a.ident;
          const label = `${code}${a.iata_code ? '/' + a.iata_code : ''}  ${a.name.slice(0, 32)} (${a.iso_country || ''})`;
          p.button(
            c,
            28,
            ry,
            764,
            46,
            label,
            () => {
              this._kbClear();
              this.actions.selectAirport(code);
            },
            { mono: true, fontSize: 18, hoverWidget: hov }
          );
          ry += 52;
        }
      } else {
        drawText(c, 'Type 2+ letters to search 86,529 global airports', 28, ry + 32, {
          size: 18,
          color: '#64748b',
        });
      }

      // UTC Date selector
      drawText(c, 'AVAILABLE UTC DATES', 28, 650, { size: 18, color: '#94a3b8' });
      let dx = 28;
      for (const d of (s.availability || []).slice(0, 3)) {
        const lbl = `${d.day_utc} (${(d.point_count / 1e6).toFixed(1)}M)`;
        p.button(c, dx, 662, 248, 48, lbl, () => this.actions.setDayUtc(d.day_utc), {
          active: s.dayUtc === d.day_utc,
          mono: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        dx += 258;
      }

      // Radius selector (10 .. 500 km, formatted in active unit profile)
      drawText(c, 'SPATIAL RADIUS', 28, 748, { size: 18, color: '#94a3b8' });
      let radX = 28;
      for (const rKm of [10, 25, 50, 100, 250, 500]) {
        p.button(c, radX, 760, 120, 48, formatRadius(rKm, s.unitProfile), () => this.actions.setRadius(rKm), {
          active: s.radiusKm === rKm,
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });
        radX += 128;
      }

      // Loaded Window Width
      drawText(c, 'LOADED DATA WINDOW WIDTH & START HOUR', 28, 846, { size: 18, color: '#94a3b8' });
      const widths = [
        [900, '15m'],
        [3600, '1h'],
        [10800, '3h'],
        [21600, '6h'],
        [43200, '12h'],
        [86400, '24h'],
      ];
      let wx = 28;
      for (const [sec, lbl] of widths) {
        p.button(c, wx, 858, 120, 48, lbl, () => this.actions.setWindowWidth(sec), {
          active: s.windowWidthSec === sec,
          mono: true,
          hoverWidget: hov,
        });
        wx += 128;
      }

      const hrStr = `${String(s.windowStartHour).padStart(2, '0')}:00 UTC`;
      p.button(c, 28, 926, 176, 52, '− 1h Start', () => this.actions.stepWindowStart(-1), {
        mono: true,
        holdable: true,
        disabled: s.windowStartHour <= 0,
        hoverWidget: hov,
      });
      drawText(c, `Start: ${hrStr}`, 410, 960, {
        size: 24,
        font: MONO,
        align: 'center',
        color: '#f8fafc',
      });
      p.button(c, 616, 926, 176, 52, '+ 1h Start', () => this.actions.stepWindowStart(1), {
        mono: true,
        holdable: true,
        disabled: s.windowStartHour >= 23,
        hoverWidget: hov,
      });

      drawText(c, 'Window width controls how much history is loaded from ClickHouse.', 28, 1024, {
        size: 16,
        color: '#64748b',
      });
    });

    // 2. Center-bottom panel: Timeline, Exposure, Styles, Steppers, Quality & Settings toggle
    //    (Automatically switches to Live Sky MR Control Deck when Live Sky mode is active!)
    const ctrl = new SpatialPanel(THREE, 'ctrl', 1.24, 0.94, 1040, 790, 'VR CONTROL DECK', (c, p, hov) => {
      if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
        const ls = (this.actions.getLiveSkyState && this.actions.getLiveSkyState()) || {};
        const cal = ls.calibration || {};
        const profName = ls.profile?.name || 'No profile';
        const lmName = ls.selectedLandmark?.name || 'No landmark';
        const calArmed = Boolean(this.actions.isLiveCalibrationArmed && this.actions.isLiveCalibrationArmed());

        drawText(c, 'LIVE SKY & GEOREFERENCED MIXED REALITY (M5)', 28, 96, {
          size: 21,
          weight: 700,
          color: '#22d3ee',
        });
        drawText(
          c,
          `Profile: ${profName.slice(0, 36)}   |   Feed: ${(ls.providerId || 'simulated').toUpperCase()} (${ls.sseState || '—'}, ${ls.aircraftCount || 0} ac)`,
          28,
          128,
          { size: 17, font: MONO, color: '#cbd5e1' },
        );

        // Row 1: Observer Profile & Feed Selection
        p.button(c, 28, 152, 236, 54, 'Next Profile', () => this.actions.cycleLiveProfile && this.actions.cycleLiveProfile(), {
          accent: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        const providers = [
          ['simulated', 'Simulated'],
          ['adsblol', 'ADSB.lol'],
          ['replay', 'Replay'],
          ['readsb', 'readsb'],
        ];
        let px = 278;
        for (const [pid, plbl] of providers) {
          p.button(c, px, 152, 174, 54, plbl, () => this.actions.setLiveProvider && this.actions.setLiveProvider(pid), {
            active: ls.providerId === pid,
            fontSize: 17,
            hoverWidget: hov,
          });
          px += 184;
        }

        // Row 2: True-North Landmark Calibration
        drawText(
          c,
          `Landmark: ${lmName.slice(0, 34)}   |   Yaw: ${((cal.yawOffsetDeg || 0) + (cal.fineYawTrimDeg || 0)).toFixed(1)}° (${cal.calibrated ? 'CALIBRATED' : 'Uncalibrated'})`,
          28,
          248,
          { size: 17, font: MONO, color: cal.needsRecalibration ? '#fde68a' : '#7dd3fc' },
        );
        p.button(c, 28, 268, 230, 56, 'Next Landmark', () => this.actions.cycleLiveLandmark && this.actions.cycleLiveLandmark(), {
          fontSize: 17,
          hoverWidget: hov,
        });
        p.button(c, 270, 268, 268, 56, calArmed ? 'Aim Landmark + Trig!' : 'Calibrate True North', () => this.actions.armLiveCalibration && this.actions.armLiveCalibration(), {
          warn: calArmed,
          accent: !calArmed,
          fontSize: 17,
          hoverWidget: hov,
        });
        p.button(c, 550, 268, 138, 56, 'Yaw -0.5°', () => this.actions.adjustLiveYawTrim && this.actions.adjustLiveYawTrim(-0.5), {
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });
        p.button(c, 700, 268, 138, 56, 'Yaw +0.5°', () => this.actions.adjustLiveYawTrim && this.actions.adjustLiveYawTrim(0.5), {
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });
        p.button(c, 850, 268, 162, 56, 'Flip 180°', () => this.actions.adjustLiveYawTrim && this.actions.adjustLiveYawTrim(180), {
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });

        // Row 3: Visual toggles, Approach filter, Night Dim & marker size
        const nearAp = ls.nearestAirport?.code || 'APT';
        p.button(c, 28, 360, 178, 54, ls.showLabels ? 'Labels: ON' : 'Labels: OFF', () => this.actions.toggleLiveLabels && this.actions.toggleLiveLabels(), {
          active: Boolean(ls.showLabels),
          fontSize: 17,
          hoverWidget: hov,
        });
        p.button(c, 216, 360, 232, 54, ls.approachOnly ? `To ${nearAp}: ONLY` : `To ${nearAp}: ALL`, () => this.actions.toggleLiveApproachOnly && this.actions.toggleLiveApproachOnly(), {
          active: Boolean(ls.approachOnly),
          warn: Boolean(ls.approachOnly),
          fontSize: 16,
          hoverWidget: hov,
        });
        p.button(c, 458, 360, 198, 54, `Pick To ${nearAp}`, () => this.actions.selectNearestApproaching && this.actions.selectNearestApproaching(), {
          accent: true,
          fontSize: 16,
          hoverWidget: hov,
        });
        p.button(c, 666, 360, 166, 54, ls.nightDim ? 'Night: ON' : 'Night: OFF', () => this.actions.toggleLiveNightDim && this.actions.toggleLiveNightDim(), {
          active: Boolean(ls.nightDim),
          fontSize: 16,
          hoverWidget: hov,
        });
        p.button(c, 842, 360, 170, 54, ls.showTrails ? 'Trails: ON' : 'Trails: OFF', () => this.actions.toggleLiveTrails && this.actions.toggleLiveTrails(), {
          active: Boolean(ls.showTrails),
          fontSize: 16,
          hoverWidget: hov,
        });

        // Row 4: Historical overlay & marker size
        p.button(c, 28, 430, 240, 50, ls.historicalOverlay ? 'Hist Overlay: ON' : 'Hist Overlay: OFF', () => this.actions.toggleLiveHistOverlay && this.actions.toggleLiveHistOverlay(), {
          active: Boolean(ls.historicalOverlay),
          fontSize: 16,
          hoverWidget: hov,
        });
        p.button(c, 280, 430, 160, 50, 'Marker -', () => this.actions.stepLiveMarkerScale && this.actions.stepLiveMarkerScale(-0.2), {
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });
        p.button(c, 452, 430, 160, 50, 'Marker +', () => this.actions.stepLiveMarkerScale && this.actions.stepLiveMarkerScale(0.2), {
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });

        // Safety & operational disclosure
        drawText(c, 'OBSERVATIONAL & EDUCATIONAL ONLY — Not for aviation navigation or collision avoidance.', 28, 526, {
          size: 16,
          font: MONO,
          color: '#fde68a',
        });
        drawText(c, 'Aim controller at any aircraft label or reticle and pull Trigger for route & details.', 28, 556, {
          size: 16,
          font: MONO,
          color: '#94a3b8',
        });

        // Bottom bar: Switch back to Historical, Recenter, Settings, Exit XR
        p.button(c, 28, 692, 240, 62, 'Historical Mode', () => this.actions.toggleLiveSkyMode && this.actions.toggleLiveSkyMode(), {
          fontSize: 18,
          hoverWidget: hov,
        });
        p.button(c, 282, 692, 220, 62, 'Recenter Panels', () => this.actions.recenter(), {
          fontSize: 18,
          hoverWidget: hov,
        });
        p.button(c, 516, 692, 240, 62, 'Settings & Comfort', () => this.toggleSettingsPanel(), {
          active: this.settingsOpen,
          fontSize: 18,
          hoverWidget: hov,
        });
        p.button(c, 770, 692, 242, 62, 'Exit XR', () => this.actions.exitVr(), {
          warn: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        return;
      }

      const s = this.actions.getState();
      const bounds = this.actions.getWindowBoundsMs();
      const spanSec = Math.max(1, (bounds.endMs - bounds.startMs) / 1000);
      const clock = this.actions.formatClock();
      const coverage = this.actions.getCoverageStatus();
      const m = this.actions.getMetrics();
      const r = m.render || {};

      // Row 1: Transport (clearly distinguishes Replay vs static Accumulated mode)
      if (s.staticMode) {
        p.button(c, 28, 74, 144, 52, 'STATIC', () => this.actions.setStaticMode(false), {
          warn: true,
          fontSize: 18,
          hoverWidget: hov,
        });
      } else {
        p.button(c, 28, 74, 144, 52, s.playing ? 'PAUSE' : 'PLAY', () => this.actions.togglePlay(), {
          accent: true,
          hoverWidget: hov,
        });
      }
      let sx = 184;
      for (const spd of [1, 10, 60, 300, 1200]) {
        p.button(c, sx, 74, 86, 52, `${spd}×`, () => this.actions.setSpeed(spd), {
          active: !s.staticMode && s.playbackSpeed === spd,
          disabled: s.staticMode,
          mono: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        sx += 94;
      }
      p.button(c, 660, 74, 124, 52, 'Settings', () => this.toggleSettingsPanel(), {
        active: this.settingsOpen,
        fontSize: 18,
        hoverWidget: hov,
      });
      p.button(c, 792, 74, 112, 52, 'Recenter', () => this.actions.recenter(), { fontSize: 17, hoverWidget: hov });
      p.button(c, 912, 74, 100, 52, 'Exit VR', () => this.actions.exitVr(), { fontSize: 17, hoverWidget: hov });

      // Row 2: Playhead scrubber + Explicit Loaded Window label
      const modeTag = s.staticMode ? 'STATIC ACCUMULATED' : 'REPLAY PLAYHEAD';
      drawText(c, `${modeTag} · LOADED: ${coverage.loadedLabel}`, 28, 158, { size: 17, color: '#94a3b8' });
      drawText(c, clock, 1012, 158, { size: 21, font: MONO, weight: 700, align: 'right', color: '#fbbf24' });
      p.slider(c, 28, 168, 984, 40, s.playheadSec / spanSec, (f) => this.actions.setPlayheadFrac(f), {
        id: 'ctrl:playhead',
        color: s.staticMode ? '#64748b' : '#38bdf8',
        hoverWidget: hov,
      });

      // Row 3: Independent Trail Exposure slider + separated presets + Coverage Warning
      const expMin = Math.round(s.exposureSec / 60);
      const expLabel = expMin < 60 ? `${expMin} min` : `${(expMin / 60).toFixed(expMin % 60 === 0 ? 0 : 1)} h`;
      drawText(c, `TRAIL EXPOSURE: ${expLabel}`, 28, 244, { size: 18, weight: 700, color: '#fbbf24' });
      if (coverage.exceedsLoaded) {
        drawText(c, `⚠ Exceeds ${coverage.loadedWidthLabel}`, 310, 244, {
          size: 16,
          font: MONO,
          color: '#fbbf24',
        });
        p.button(c, 754, 216, 258, 36, `Expand to ${coverage.suggestedLabel}`, () => this.actions.expandWindowToExposure(), {
          warn: true,
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });
      }

      p.slider(c, 28, 258, 468, 40, (expMin - 1) / 1439, (f) => this.actions.setExposureMinutes(Math.round(1 + f * 1439)), {
        id: 'ctrl:exposure',
        color: '#fbbf24',
        hoverWidget: hov,
      });
      // Visual separator between slider and duration presets
      c.fillStyle = 'rgba(120, 152, 196, 0.32)';
      c.fillRect(512, 260, 2, 36);
      const expPresets = [
        [15, '15m'],
        [60, '60m'],
        [180, '3h'],
        [360, '6h'],
        [1440, '24h'],
      ];
      let ex = 530;
      for (const [minVal, lbl] of expPresets) {
        p.button(c, ex, 258, 90, 40, lbl, () => this.actions.setExposureMinutes(minVal), {
          active: expMin === minVal,
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });
        ex += 98;
      }

      // Row 4: Display Mode & Color Palette
      drawText(c, 'MODE & COLOR PALETTE', 28, 332, { size: 16, color: '#94a3b8' });
      p.button(c, 28, 344, 148, 46, 'Replay', () => this.actions.setStaticMode(false), {
        active: !s.staticMode,
        hoverWidget: hov,
      });
      p.button(c, 184, 344, 176, 46, 'Accumulated', () => this.actions.setStaticMode(true), {
        active: s.staticMode,
        hoverWidget: hov,
      });
      let px = 386;
      for (const [id, lbl] of [
        [0, 'Fountain Flow'],
        [1, 'Altitude'],
        [2, 'Trail Age'],
      ]) {
        p.button(c, px, 344, 202, 46, lbl, () => this.actions.setColorMode(id), {
          active: s.colorMode === id,
          hoverWidget: hov,
        });
        px += 212;
      }

      // Row 5: Trajectory Style + Ground + Nearby Airports + Labels
      const styleCur = this.actions.getTrailStyle();
      const geoMode = this.actions.getGeoMode();
      const geoLblMap = { off: 'Map: Off', grid: 'Map: Grid', geographic: 'Map: Geo', detailed: 'Map: Detail', auto: 'Map: Auto' };
      const geoLbl = geoLblMap[geoMode] || 'Map: Auto';
      const nearbyMode = this.actions.getNearbyMode();
      const nearbyLbl = nearbyMode === 'off' ? 'Airports: Off' : nearbyMode === 'all' ? 'Airports: All' : 'Airports: Maj';
      const labelsOn = this.actions.getLabelsVisible();
      const aqNote = r.adaptiveReduced ? `  [AUTO: ${r.effectiveTrailStyle} · ${r.adaptiveReason}]` : '';
      drawText(c, `TRAJECTORY STYLE & CONTEXT${aqNote}`, 28, 424, {
        size: 16,
        color: r.adaptiveReduced ? '#fbbf24' : '#94a3b8',
      });
      p.button(c, 28, 436, 114, 46, 'Lines', () => this.actions.setTrailStyle('lines'), {
        active: styleCur === 'lines',
        fontSize: 18,
        hoverWidget: hov,
      });
      p.button(c, 150, 436, 120, 46, 'Ribbons', () => this.actions.setTrailStyle('ribbons'), {
        active: styleCur === 'ribbons',
        fontSize: 18,
        hoverWidget: hov,
      });
      p.button(c, 278, 436, 120, 46, 'Streams', () => this.actions.setTrailStyle('streams'), {
        active: styleCur === 'streams',
        fontSize: 18,
        hoverWidget: hov,
      });
      p.button(c, 406, 436, 104, 46, 'Tubes', () => this.actions.setTrailStyle('tubes'), {
        active: styleCur === 'tubes',
        fontSize: 18,
        hoverWidget: hov,
      });
      p.button(c, 524, 436, 146, 46, geoLbl, () => this.actions.cycleGeoMode(), {
        active: geoMode !== 'off',
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 678, 436, 166, 46, nearbyLbl, () => this.actions.cycleNearbyMode(), {
        active: nearbyMode !== 'off',
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 852, 436, 160, 46, labelsOn ? 'Labels ON' : 'Labels OFF', () => this.actions.toggleLabelsVisible(), {
        active: labelsOn,
        fontSize: 17,
        hoverWidget: hov,
      });

      // Row 6: Holdable Numeric Steppers with live values & min/max indicators
      const worldScale = this.actions.getWorldScale();
      const vScale = this.actions.getVerticalScale();
      drawText(c, 'HOLDABLE CONTROLS (PRESS & HOLD FOR CONTINUOUS ADJUSTMENT)', 28, 514, { size: 15, color: '#94a3b8' });
      p.stepper(
        c,
        28,
        526,
        236,
        52,
        'WIDTH',
        formatTrailWidth(s.trailWidthKm, s.unitProfile),
        () => this.actions.stepTrailWidth(-0.04),
        () => this.actions.stepTrailWidth(0.04),
        { id: 'ctrl:width', atMin: s.trailWidthKm <= 0.081, atMax: s.trailWidthKm >= 1.199, hoverWidget: hov }
      );
      p.stepper(
        c,
        278,
        526,
        236,
        52,
        'GLOW',
        `${s.intensity.toFixed(2)}×`,
        () => this.actions.stepIntensity(-0.1),
        () => this.actions.stepIntensity(0.1),
        { id: 'ctrl:glow', atMin: s.intensity <= 0.31, atMax: s.intensity >= 2.59, hoverWidget: hov }
      );
      p.stepper(
        c,
        528,
        526,
        236,
        52,
        'SCALE',
        `${(worldScale * 100).toFixed(1)}%`,
        () => this.actions.stepWorldScale(0.88),
        () => this.actions.stepWorldScale(1.14),
        { id: 'ctrl:scale', atMin: worldScale <= 0.0013, atMax: worldScale >= 0.84, hoverWidget: hov }
      );
      p.stepper(
        c,
        778,
        526,
        234,
        52,
        'VERT LIFT',
        `${vScale.toFixed(1)}×`,
        () => this.actions.stepVerticalScale(-0.25),
        () => this.actions.stepVerticalScale(0.25),
        { id: 'ctrl:lift', atMin: vScale <= 0.51, atMax: vScale >= 5.99, hoverWidget: hov }
      );

      // Row 7: Quality, Panel Anchoring, Units & VR Snapshot
      drawText(c, 'QUALITY (72 HZ TARGET), PANEL ANCHORING & SNAPSHOT', 28, 612, { size: 16, color: '#94a3b8' });
      const qCur = this.actions.getQualityPreset();
      let qx = 28;
      for (const [qId, qLbl] of [
        ['auto', 'Auto'],
        ['high', 'High'],
        ['balanced', 'Bal'],
        ['performance', 'Perf'],
      ]) {
        p.button(c, qx, 624, 80, 48, qLbl, () => this.actions.setQualityPreset(qId), {
          active: qCur === qId,
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });
        qx += 86;
      }

      const anchorLbl = this.anchorMode === 'follow' ? 'Panels: Follow' : 'Panels: World';
      p.button(c, 382, 624, 162, 48, anchorLbl, () => this.toggleAnchorMode(), {
        active: this.anchorMode === 'follow',
        mono: true,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(
        c,
        552,
        624,
        142,
        48,
        this.panelsLocked ? 'Locked: ON' : 'Locked: OFF',
        () => this.togglePanelsLocked(),
        {
          active: this.panelsLocked,
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        }
      );
      const unitMeta = getProfileMeta(s.unitProfile);
      p.button(c, 702, 624, 162, 48, `Units: ${unitMeta.label}`, () => this.actions.cycleUnitProfile(), {
        mono: true,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(
        c,
        872,
        624,
        140,
        48,
        'Snap PNG',
        () => {
          if (this.actions.captureVrSnapshot) this.actions.captureVrSnapshot();
        },
        {
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        }
      );

      // Dedicated non-overlapping footer bar
      c.fillStyle = 'rgba(120, 152, 196, 0.24)';
      c.fillRect(28, 704, 984, 2);
      drawText(
        c,
        'R-Grip+Stick: Scale  |  L-Click: Labels  |  R-Click: Clear  |  Hold B: Snap PNG  |  Hold A: Reset',
        520,
        744,
        { size: 15, font: MONO, align: 'center', color: '#94a3b8' }
      );
    });

    // 3. Right panel: Performance Telemetry, Inspector & Airport Legend (or Live Sky Telemetry in M5)
    const info = new SpatialPanel(THREE, 'info', 0.88, 1.14, 760, 980, 'TELEMETRY & INSPECTOR', (c, p, hov) => {
      const s = this.actions.getState();
      if (this.actions.isLiveSkyActive && this.actions.isLiveSkyActive()) {
        const ls = (this.actions.getLiveSkyState && this.actions.getLiveSkyState()) || {};
        const ac = this.actions.getSelectedLiveAircraft && this.actions.getSelectedLiveAircraft();
        const cal = ls.calibration || {};
        drawText(c, 'LIVE SKY STATUS', 28, 94, { size: 22, weight: 700, color: '#22d3ee' });
        const statusLines = [
          `Feed:       ${ls.providerId || 'simulated'}  (SSE: ${ls.sseState || '—'})`,
          `Aircraft:   ${ls.aircraftCount || 0} active   SSE lag: ${Math.round(ls.lastSseLatencyMs || 0)} ms`,
          `Observer:   ${(ls.profile?.name || '—').slice(0, 30)}`,
          `Coords:     ${ls.profile ? ls.profile.lat_deg.toFixed(4) + ', ' + ls.profile.lon_deg.toFixed(4) : '—'}`,
          `Calibration:${cal.calibrated ? ' OK' : ' Uncalibrated'}  Yaw ${((cal.yawOffsetDeg || 0) + (cal.fineYawTrimDeg || 0)).toFixed(1)}°`,
        ];
        let ly = 136;
        for (const ln of statusLines) {
          drawText(c, ln, 28, ly, { size: 18, font: MONO, color: '#cbd5e1' });
          ly += 34;
        }
        c.fillStyle = 'rgba(120, 152, 196, 0.25)';
        c.fillRect(28, 326, 704, 2);

        if (ac) {
          drawText(c, 'SELECTED LIVE AIRCRAFT', 28, 368, { size: 23, weight: 700, color: '#fbbf24' });
          const altTxt =
            ac.alt_m != null
              ? `${formatAltitude(ac.alt_m / 0.3048, s.unitProfile)} (${ac.alt_source})`
              : ac.on_ground
                ? 'On Ground'
                : 'Unknown (airborne)';
          const routeTxt = ac.route ? ac.route.route_codes || 'Route: N/A' : ac.callsign ? 'Looking up route…' : '—';
          const typeTxt = ac.route?.aircraft_type_name
            ? `${ac.route.aircraft_type_name} (${ac.aircraft_type || ''})`
            : ac.aircraft_type || '—';
          const rows = [
            `Callsign:   ${ac.callsign || '—'}  (${ac.icao_hex.toUpperCase()})`,
            `Route:      ${routeTxt}${ac.is_approaching ? '  [APPROACH]' : ''}`,
            `Aircraft:   ${typeTxt.slice(0, 34)}`,
            `Reg:        ${ac.registration || '—'}`,
            `Altitude:   ${altTxt}`,
            `Speed/Hdg:  ${ac.ground_speed_kt != null ? formatSpeed(ac.ground_speed_kt, s.unitProfile) : '—'}  Hdg ${ac.track_deg != null ? Math.round(ac.track_deg) + '°' : '—'}`,
            `Vert Rate:  ${ac.vertical_rate_fpm != null ? formatVerticalRate(ac.vertical_rate_fpm, s.unitProfile) : '—'}`,
            `Sky Pos:    Az ${ac.azimuth_deg?.toFixed(1) ?? '—'}°  El ${ac.elevation_deg?.toFixed(1) ?? '—'}°  Dist ${formatDistance((ac.slant_range_m || 0) / 1000, s.unitProfile)}`,
            `Freshness:  ${ac.freshness} (obs ${ac.observation_age_s?.toFixed(1) ?? '0'}s, pred +${ac.prediction_age_s?.toFixed(1) ?? '0'}s)`,
            `Uncertainty:±${ac.estimated_ang_uncertainty_deg?.toFixed(2) ?? '—'}° (heuristic)`,
          ];
          let sy = 408;
          for (const row of rows) {
            const isHi = row.startsWith('Route:') || row.startsWith('Aircraft:');
            drawText(c, row, 28, sy, { size: 18, font: MONO, color: isHi ? '#fef08a' : '#f8fafc' });
            sy += 36;
          }
          p.button(c, 28, 868, 704, 58, 'Clear Selection', () => this.actions.clearSelection(), {
            hoverWidget: hov,
          });
        } else {
          drawText(c, 'NO AIRCRAFT SELECTED', 28, 410, { size: 22, weight: 700, color: '#94a3b8' });
          drawText(c, 'Aim controller laser at any aircraft reticle', 28, 456, { size: 18, color: '#cbd5e1' });
          drawText(c, 'in the sky and pull Trigger to inspect.', 28, 488, { size: 18, color: '#cbd5e1' });
        }
        return;
      }

      const m = this.actions.getMetrics();
      const r = m.render || {};
      const api = m.api || {};
      const gpu = m.gpu || {};

      const frameMs = r.avgFrameMs || 0;
      const budgetRatio = Math.min(1.5, frameMs / 13.9);
      const budgetCol = frameMs <= 13.9 ? '#4ade80' : frameMs <= 18.0 ? '#fbbf24' : '#f87171';
      const xrHzStr = r.xrFrameRate ? ` · XR ${Math.round(r.xrFrameRate)}Hz` : '';
      drawText(c, `APP FRAME: ${r.fps ? r.fps.toFixed(0) : '—'} FPS (${frameMs.toFixed(1)} ms${xrHzStr})`, 28, 98, {
        size: 19,
        font: MONO,
        color: budgetCol,
      });
      drawText(
        c,
        `p50 ${(r.p50Ms || 0).toFixed(1)}  p95 ${(r.p95Ms || 0).toFixed(1)}  p99 ${(r.p99Ms || 0).toFixed(1)}  max ${(r.maxFrameMs || 0).toFixed(1)} ms  long:${r.longFrameCount || 0}`,
        28,
        122,
        { size: 15, font: MONO, color: '#94a3b8' }
      );
      c.fillStyle = 'rgba(26, 36, 56, 0.95)';
      roundRect(c, 28, 132, 704, 12, 4);
      c.fill();
      c.fillStyle = budgetCol;
      roundRect(c, 28, 132, Math.min(704, (budgetRatio / 1.5) * 704), 12, 4);
      c.fill();

      const styleStr =
        r.effectiveTrailStyle !== r.trailStyle
          ? `${r.trailStyle} → ${r.effectiveTrailStyle} (Auto)`
          : r.effectiveTrailStyle || 'ribbons';
      const lines = [
        `Points:     ${(m.pointCount || 0).toLocaleString()}${api.limitHit ? ' (⚠ LIMIT HIT)' : ''}  Segs: ${(m.segmentCount || 0).toLocaleString()}`,
        `Active AC:  ${r.activeHeads || 0}   Draw calls: ${r.drawCalls || 0}`,
        `Style:      ${styleStr} (${formatTrailWidth(r.trailWidthKm || 0.34, s.unitProfile)})  Stride: ${r.vertexStride || 1}×`,
        `GPU Buffer: ${((gpu.gpuBytes || 0) / (1024 * 1024)).toFixed(1)} MB   Quality: ${r.qualityPreset || 'auto'}`,
        `API FSB1:   ${api.fetchMs ? api.fetchMs.toFixed(0) : '—'} ms  (${((api.payloadBytes || 0) / 1024).toFixed(0)} KB)`,
      ];
      let ly = 176;
      for (const ln of lines) {
        const isWarn = ln.includes('LIMIT HIT') || ln.includes('(Auto)');
        drawText(c, ln, 28, ly, { size: 18, font: MONO, color: isWarn ? '#fde68a' : '#cbd5e1' });
        ly += 31;
      }

      c.fillStyle = 'rgba(120, 152, 196, 0.25)';
      c.fillRect(28, 340, 704, 2);

      const selAp = this.actions.getSelectedAirport();
      const selText = this.actions.getSelectedInspectorText();
      if (selAp) {
        const ap = selAp.airport;
        const code = ap.icao_code || ap.ident;
        const maxRwFt = (selAp.runways || []).reduce((acc, rw) => Math.max(acc, rw.length_ft || 0), 0);
        const rwLabel =
          (selAp.runways || []).length > 0
            ? `${selAp.runways.length} active${maxRwFt > 0 ? ' (max ' + formatRunwayLength(maxRwFt, s.unitProfile) + ')' : ''}`
            : '0 active';
        drawText(c, 'SELECTED NEARBY AIRPORT', 28, 382, { size: 23, weight: 700, color: '#38bdf8' });
        drawText(c, 'Tip: Pull Trigger on it again to Teleport directly', 28, 412, {
          size: 16,
          font: MONO,
          color: '#fbbf24',
        });
        const apRows = [
          `Code:      ${code}${ap.iata_code ? ' / ' + ap.iata_code : ''}`,
          `Name:      ${(ap.name || '').slice(0, 32)}`,
          `Type:      ${(ap.airport_type || '').replace('_', ' ')}`,
          `Distance:  ${formatDistance(selAp.distance_km, s.unitProfile)} from anchor`,
          `Elevation: ${formatElevation(ap.elevation_ft, s.unitProfile)}`,
          `Runways:   ${rwLabel}`,
          `Country:   ${ap.iso_country || '—'}  ${ap.municipality || ''}`,
        ];
        let sy = 456;
        for (const row of apRows) {
          drawText(c, row, 28, sy, { size: 20, font: MONO, color: '#f1f5f9' });
          sy += 38;
        }
        p.button(c, 28, 876, 340, 62, `Teleport to ${code}`, () => this.actions.teleportSelectedAirport(), {
          accent: true,
          hoverWidget: hov,
        });
        p.button(c, 392, 876, 340, 62, 'Clear Selection', () => this.actions.clearSelectedAirport(), {
          hoverWidget: hov,
        });
      } else if (selText) {
        drawText(c, 'SELECTED TRAJECTORY', 28, 382, { size: 23, weight: 700, color: '#fbbf24' });
        let sy = 420;
        for (const row of selText.split('\n')) {
          drawText(c, row, 28, sy, { size: 19, font: MONO, color: '#f1f5f9' });
          sy += 34;
        }
        const invStatus = this.actions.getInvestigationStatus();
        const flagLbl =
          invStatus.state === 'saving'
            ? 'Saving…'
            : invStatus.state === 'saved'
              ? '✓ Saved for Investigation'
              : invStatus.state === 'error'
                ? 'Save Failed — Retry'
                : 'Flag for Investigation';
        p.button(c, 28, 804, 704, 56, flagLbl, () => this.actions.flagSelectedForInvestigation(), {
          warn: invStatus.state !== 'saved',
          active: invStatus.state === 'saved',
          disabled: invStatus.state === 'saving',
          fontSize: 20,
          hoverWidget: hov,
        });
        p.button(c, 28, 876, 340, 62, 'Zoom Full Route', () => this.actions.zoomSelectedRoute(), {
          accent: true,
          hoverWidget: hov,
        });
        p.button(c, 392, 876, 340, 62, 'Clear Selection', () => this.actions.clearSelection(), {
          hoverWidget: hov,
        });
      } else {
        drawText(c, 'SCENE INTERACTION', 28, 382, { size: 22, weight: 700, color: '#fbbf24' });
        drawText(c, '• Aim at aircraft or airport & pull Trigger to select', 28, 422, { size: 19, color: '#cbd5e1' });
        drawText(c, '• Click empty space or same flight to deselect', 28, 454, { size: 19, color: '#cbd5e1' });
        drawText(c, '• Click selected airport again to Teleport directly', 28, 486, { size: 19, color: '#cbd5e1' });

        // Compact Geographic Symbol Legend (verified against scene.js colors)
        drawText(c, 'MAP & AIRPORT LEGEND', 28, 548, { size: 20, weight: 700, color: '#38bdf8' });
        const legend = [
          ['#fbbf24', 'Large International Airport (amber marker & pill)'],
          ['#38bdf8', 'Medium Regional Airport (cyan marker & pill)'],
          ['#64748b', 'Small Airfield (slate dot, visible in All mode)'],
          ['#ffd27a', 'Active Runway Geometry (OurAirports WGS84)'],
        ];
        let gy = 584;
        for (const [col, desc] of legend) {
          c.fillStyle = col;
          c.beginPath();
          c.arc(40, gy - 6, 7, 0, Math.PI * 2);
          c.fill();
          drawText(c, desc, 62, gy, { size: 18, color: '#cbd5e1' });
          gy += 34;
        }

        drawText(c, 'QUEST 3 SHORTCUTS', 28, 744, { size: 20, weight: 700, color: '#38bdf8' });
        const guide = [
          'L-Stick / R-Stick : Move · Turn & Elevator',
          'R-Grip + R-Stick  : Continuous Scene Scale',
          'L-Grip / 2-Grip   : Move / Scale Airspace',
          '2-Triggers        : Sculpt Time & Exposure',
          'A / Hold A        : Recenter / Reset Layout',
          'L-Clk / R-Clk     : Labels ON-OFF / Clear Sel',
        ];
        let cy = 780;
        for (const g of guide) {
          drawText(c, g, 28, cy, { size: 17, font: MONO, color: '#94a3b8' });
          cy += 30;
        }
      }
    });

    // 4. Dedicated VR Settings & Comfort Panel (toggleable from Control Deck)
    const settings = new SpatialPanel(THREE, 'settings', 1.04, 1.06, 900, 920, 'VR SETTINGS & COMFORT', (c, p, hov) => {
      const navCfg = this.actions.getNavSettings();
      const lblCfg = this.actions.getLabelSettings();

      // Section 1: Locomotion & Comfort
      drawText(c, 'LOCOMOTION SENSITIVITY & DEAD ZONE', 28, 96, { size: 18, weight: 700, color: '#38bdf8' });
      p.stepper(
        c,
        28,
        112,
        270,
        54,
        'HORIZ SPEED',
        `${navCfg.moveSensitivity.toFixed(2)}×`,
        () => this.actions.stepNavSetting('moveSensitivity', -0.1, 0.2, 2.5),
        () => this.actions.stepNavSetting('moveSensitivity', 0.1, 0.2, 2.5),
        { id: 'set:hspeed', atMin: navCfg.moveSensitivity <= 0.21, atMax: navCfg.moveSensitivity >= 2.49, hoverWidget: hov }
      );
      p.stepper(
        c,
        314,
        112,
        270,
        54,
        'VERT SPEED',
        `${navCfg.verticalSensitivity.toFixed(2)}×`,
        () => this.actions.stepNavSetting('verticalSensitivity', -0.15, 0.3, 2.5),
        () => this.actions.stepNavSetting('verticalSensitivity', 0.15, 0.3, 2.5),
        { id: 'set:vspeed', atMin: navCfg.verticalSensitivity <= 0.31, atMax: navCfg.verticalSensitivity >= 2.49, hoverWidget: hov }
      );
      p.stepper(
        c,
        600,
        112,
        272,
        54,
        'DEAD ZONE',
        `${Math.round(navCfg.deadzone * 100)}%`,
        () => this.actions.stepNavSetting('deadzone', -0.02, 0.08, 0.36),
        () => this.actions.stepNavSetting('deadzone', 0.02, 0.08, 0.36),
        { id: 'set:dead', atMin: navCfg.deadzone <= 0.085, atMax: navCfg.deadzone >= 0.355, hoverWidget: hov }
      );

      // Acceleration & Ground Floor Constraint
      drawText(c, 'ACCELERATION CURVE & FLOOR CONSTRAINT', 28, 200, { size: 17, color: '#94a3b8' });
      const accelModes = [
        ['off', 'Instant'],
        ['gentle', 'Gentle Accel'],
        ['medium', 'Medium Accel'],
        ['crisp', 'Crisp Accel'],
      ];
      let ax = 28;
      for (const [id, lbl] of accelModes) {
        p.button(c, ax, 214, 148, 46, lbl, () => this.actions.setNavSetting('accelMode', id), {
          active: navCfg.accelMode === id,
          fontSize: 16,
          hoverWidget: hov,
        });
        ax += 156;
      }
      p.button(
        c,
        662,
        214,
        210,
        46,
        navCfg.floorLock ? 'Ground: Locked' : 'Ground: Free Fly',
        () => this.actions.toggleFloorLock(),
        { active: navCfg.floorLock, mono: true, fontSize: 16, hoverWidget: hov }
      );

      // Turn Mode (Snap 15 / 30 / 45 / Smooth) + Smooth Speed
      drawText(c, 'ROTATION MODE & SMOOTH TURN SPEED', 28, 296, { size: 17, color: '#94a3b8' });
      const turns = [
        ['snap15', 'Snap 15°'],
        ['snap30', 'Snap 30°'],
        ['snap45', 'Snap 45°'],
        ['smooth', 'Smooth Turn'],
      ];
      let tx = 28;
      for (const [id, lbl] of turns) {
        p.button(c, tx, 310, 142, 48, lbl, () => this.actions.setNavSetting('turnMode', id), {
          active: navCfg.turnMode === id,
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });
        tx += 150;
      }
      p.stepper(
        c,
        636,
        310,
        236,
        48,
        'SMOOTH °/S',
        `${Math.round(navCfg.smoothTurnDegPerSec)}°/s`,
        () => this.actions.stepNavSetting('smoothTurnDegPerSec', -10, 30, 120),
        () => this.actions.stepNavSetting('smoothTurnDegPerSec', 10, 30, 120),
        {
          id: 'set:turnspd',
          atMin: navCfg.smoothTurnDegPerSec <= 30,
          atMax: navCfg.smoothTurnDegPerSec >= 120,
          hoverWidget: hov,
        }
      );

      // Section 2: Label Visibility & Size Multiplier
      drawText(c, 'LABEL VISIBILITY & SIZE (INDEPENDENT OF MARKERS & RUNWAYS)', 28, 396, { size: 17, weight: 700, color: '#38bdf8' });
      p.button(c, 28, 412, 152, 48, lblCfg.global ? 'All: ON' : 'All: OFF', () => this.actions.toggleLabelsVisible(), {
        active: lblCfg.global,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(c, 188, 412, 148, 48, lblCfg.airports ? 'Apts: ON' : 'Apts: OFF', () => this.actions.toggleLabelCategory('airports'), {
        active: lblCfg.airports && lblCfg.global,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(c, 344, 412, 144, 48, lblCfg.aircraft ? 'AC: ON' : 'AC: OFF', () => this.actions.toggleLabelCategory('aircraft'), {
        active: lblCfg.aircraft && lblCfg.global,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(c, 496, 412, 142, 48, lblCfg.runways ? 'Rwy: ON' : 'Rwy: OFF', () => this.actions.toggleLabelCategory('runways'), {
        active: lblCfg.runways && lblCfg.global,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.stepper(
        c,
        646,
        412,
        226,
        48,
        'LABEL SIZE',
        `${(lblCfg.scale || 1.15).toFixed(2)}×`,
        () => this.actions.stepLabelScale(-0.1),
        () => this.actions.stepLabelScale(0.1),
        {
          id: 'set:lblscale',
          btnW: 40,
          atMin: (lblCfg.scale || 1.15) <= 0.61,
          atMax: (lblCfg.scale || 1.15) >= 1.79,
          hoverWidget: hov,
        }
      );

      // Section 3: Panel Anchoring & Layout Recovery
      drawText(c, 'SPATIAL PANEL ANCHORING & RECOVERY', 28, 506, { size: 18, weight: 700, color: '#38bdf8' });
      p.button(c, 28, 522, 204, 48, 'Follow Observer', () => this.setAnchorMode('follow'), {
        active: this.anchorMode === 'follow',
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 244, 522, 184, 48, 'World Locked', () => this.setAnchorMode('world'), {
        active: this.anchorMode === 'world',
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 440, 522, 204, 48, this.panelsLocked ? 'Unlock Panels' : 'Lock Panels', () => this.togglePanelsLocked(), {
        active: this.panelsLocked,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 656, 522, 216, 48, 'Reset Layout', () => this.actions.resetPanelLayout(), {
        warn: true,
        fontSize: 17,
        hoverWidget: hov,
      });

      // Section 4: Geographic Context Brightness & Control Glossary
      const geoBr = this.actions.getGeoBrightness();
      const geoM = this.actions.getGeoMode();
      drawText(c, `GEOGRAPHIC MAP CONTEXT (${geoM.toUpperCase()}) & BRIGHTNESS`, 28, 608, { size: 17, weight: 700, color: '#38bdf8' });
      const gModes = [
        ['off', 'Off'],
        ['grid', 'Grid'],
        ['geographic', 'Geo'],
        ['detailed', 'Detail'],
        ['auto', 'Auto LOD'],
      ];
      let gmx = 28;
      for (const [id, lbl] of gModes) {
        p.button(c, gmx, 622, 114, 46, lbl, () => this.actions.setGeoMode(id), {
          active: geoM === id,
          fontSize: 16,
          hoverWidget: hov,
        });
        gmx += 120;
      }
      p.stepper(
        c,
        636,
        622,
        236,
        46,
        'MAP BRIGHT',
        `${geoBr.toFixed(2)}×`,
        () => this.actions.stepGeoBrightness(-0.1),
        () => this.actions.stepGeoBrightness(0.1),
        { id: 'set:geobright', btnW: 40, atMin: geoBr <= 0.21, atMax: geoBr >= 1.99, hoverWidget: hov }
      );

      // M4 Multiresolution Visualization Mode row
      const curFlowMode = this.actions.getFlowMode ? this.actions.getFlowMode() : 'individual';
      const effFlowMode = this.actions.getEffectiveFlowMode ? this.actions.getEffectiveFlowMode() : 'individual';
      drawText(
        c,
        `FLOW VISUALIZATION (M4)${curFlowMode === 'auto' ? `  [ACTIVE: ${effFlowMode}]` : ''}`,
        28,
        694,
        { size: 15, color: '#94a3b8' }
      );
      const flowModes = [
        ['individual', 'Trajectories', 164],
        ['streams', 'Agg. Streams', 168],
        ['corridors', 'Corridors', 148],
        ['flow_field', '3D Vectors', 152],
        ['auto', 'Auto Flow', 148],
      ];
      let fmx = 28;
      for (const [fmId, fmLbl, fmW] of flowModes) {
        p.button(c, fmx, 710, fmW, 46, fmLbl, () => this.actions.setFlowMode && this.actions.setFlowMode(fmId), {
          active: curFlowMode === fmId,
          fontSize: 16,
          hoverWidget: hov,
        });
        fmx += fmW + 10;
      }

      // M5 Live Sky & True-North Calibration quick controls in VR
      const liveOn = Boolean(this.actions.isLiveSkyActive && this.actions.isLiveSkyActive());
      const calArmed = Boolean(this.actions.isLiveCalibrationArmed && this.actions.isLiveCalibrationArmed());
      drawText(c, 'LIVE SKY & TRUE-NORTH CALIBRATION (M5)', 28, 774, { size: 17, weight: 700, color: '#38bdf8' });
      p.button(c, 28, 784, 176, 44, liveOn ? 'Live Sky: ON' : 'Live Sky: OFF', () => this.actions.toggleLiveSkyMode && this.actions.toggleLiveSkyMode(), {
        active: liveOn,
        accent: liveOn,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(c, 214, 784, 214, 44, calArmed ? 'Aim + Trigger!' : 'Calibrate North', () => this.actions.armLiveCalibration && this.actions.armLiveCalibration(), {
        warn: calArmed,
        fontSize: 16,
        hoverWidget: hov,
      });
      p.button(c, 438, 784, 118, 44, 'Yaw -0.5°', () => this.actions.adjustLiveYawTrim && this.actions.adjustLiveYawTrim(-0.5), {
        mono: true,
        fontSize: 15,
        hoverWidget: hov,
      });
      p.button(c, 566, 784, 118, 44, 'Yaw +0.5°', () => this.actions.adjustLiveYawTrim && this.actions.adjustLiveYawTrim(0.5), {
        mono: true,
        fontSize: 15,
        hoverWidget: hov,
      });
      p.button(c, 694, 784, 178, 44, 'Exit -> AR (MR)', () => this.actions.switchToArFromVr && this.actions.switchToArFromVr(), {
        accent: true,
        fontSize: 15,
        hoverWidget: hov,
      });

      // Bottom action bar (includes XR Diagnostic Scene toggle to isolate Quest 3 head tracking)
      const diagOn = this.actions.getDiagnosticMode();
      p.button(c, 28, 840, 260, 52, 'Reset Comfort Defaults', () => this.actions.resetNavDefaults(), {
        warn: true,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 304, 840, 336, 52, diagOn ? 'XR Diag Scene: ON' : 'XR Diag Scene: OFF', () => this.actions.toggleDiagnosticMode(), {
        active: diagOn,
        mono: true,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 656, 840, 216, 52, 'Close Settings', () => this.toggleSettingsPanel(), {
        accent: true,
        fontSize: 18,
        hoverWidget: hov,
      });
    });

    this.panels = { nav, ctrl, info, settings };
    settings.mesh.visible = this.settingsOpen;

    // Load high-contrast simplified VR Radar Shadow mark (transparent background, crisp strokes)
    const vrBrandImg = new Image();
    vrBrandImg.onload = () => {
      ctrl.brandIcon = vrBrandImg;
      ctrl.dirty = true;
    };
    vrBrandImg.src = '/assets/flightshadow-vr.svg?v=2';

    for (const p of Object.values(this.panels)) {
      p.isLocked = this.panelsLocked;
      this.root.add(p.mesh);
    }
    this.applyDefaultArcLayout();
  }

  applyDefaultArcLayout() {
    for (const [name, cfg] of Object.entries(DEFAULT_ARC)) {
      const panel = this.panels[name];
      if (!panel) continue;
      const rad = (cfg.deg * Math.PI) / 180;
      panel.mesh.position.set(Math.sin(rad) * cfg.radius, cfg.yM, -Math.cos(rad) * cfg.radius);
      panel.mesh.rotation.set(cfg.tiltX, -rad, 0, 'YXZ');
      panel.mesh.scale.setScalar(1.0);
    }
  }

  saveLayout() {
    try {
      const data = {};
      for (const [name, p] of Object.entries(this.panels)) {
        data[name] = {
          pos: p.mesh.position.toArray(),
          quat: p.mesh.quaternion.toArray(),
          scale: p.mesh.scale.x,
        };
      }
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(data));
    } catch (_) {}
  }

  loadSavedLayout() {
    try {
      const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      for (const [name, cfg] of Object.entries(data)) {
        const p = this.panels[name];
        if (!p || !Array.isArray(cfg.pos) || !Array.isArray(cfg.quat)) continue;
        p.mesh.position.fromArray(cfg.pos);
        p.mesh.quaternion.fromArray(cfg.quat);
        if (typeof cfg.scale === 'number' && cfg.scale >= 0.6 && cfg.scale <= 1.6) {
          p.mesh.scale.setScalar(cfg.scale);
        }
      }
    } catch (_) {}
  }

  resetLayout(camObj = null) {
    try {
      localStorage.removeItem(LAYOUT_STORAGE_KEY);
    } catch (_) {}
    this.uiMode = 0;
    this.root.visible = true;
    this.applyDefaultArcLayout();
    if (camObj) this.recenterToCamera(camObj);
    this.markDirty();
  }

  _kbAppend(ch) {
    if (this.searchQuery.length >= 16) return;
    this.searchQuery += ch;
    this._runSearch();
    this.markDirty();
  }

  _kbBackspace() {
    this.searchQuery = this.searchQuery.slice(0, -1);
    this._runSearch();
    this.markDirty();
  }

  _kbClear() {
    this.searchQuery = '';
    this.searchResults = [];
    this.markDirty();
  }

  async _runSearch() {
    if (this.searchQuery.length < 2) {
      this.searchResults = [];
      this.markDirty();
      return;
    }
    try {
      const res = await this.actions.searchAirports(this.searchQuery);
      this.searchResults = res && res.airports ? res.airports : [];
    } catch (_) {
      this.searchResults = [];
    }
    this.markDirty();
  }

  getMeshes() {
    return Object.values(this.panels)
      .filter((p) => p.mesh.visible)
      .map((p) => p.mesh);
  }

  setVisible(vis) {
    this.root.visible = vis && this.uiMode === 0;
  }

  cycleUiMode(inVr) {
    this.uiMode = (this.uiMode + 1) % 3;
    this.root.visible = inVr && this.uiMode === 0;
    return this.uiMode;
  }

  /**
   * Reliable pitch-aware recentering: restores both position AND clean observer-facing
   * orientation in either Follow Observer or World Locked mode, without losing custom offsets.
   */
  recenterToCamera(camObj) {
    const THREE = this.THREE;
    const headWorld = new THREE.Vector3();
    const dirWorld = new THREE.Vector3();
    camObj.getWorldPosition(headWorld);
    camObj.getWorldDirection(dirWorld);

    const pitchY = Math.max(-0.5, Math.min(0.55, dirWorld.y));
    const horiz = new THREE.Vector3(dirWorld.x, 0, dirWorld.z);
    if (horiz.lengthSq() < 1e-4) horiz.set(0, 0, -1);
    horiz.normalize();

    const targetWorldPos = new THREE.Vector3(
      headWorld.x,
      headWorld.y - 1.38 + pitchY * 0.72,
      headWorld.z
    );
    const targetWorldQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(0, Math.atan2(-horiz.x, -horiz.z), 0, 'YXZ')
    );

    const parent = this.root.parent;
    if (parent) {
      parent.updateMatrixWorld(true);
      const localPos = parent.worldToLocal(targetWorldPos.clone());
      const parentWorldQuat = new THREE.Quaternion();
      parent.getWorldQuaternion(parentWorldQuat);
      const localQuat = parentWorldQuat.clone().invert().multiply(targetWorldQuat);
      this.root.position.copy(localPos);
      this.root.quaternion.copy(localQuat);
    } else {
      this.root.position.copy(targetWorldPos);
      this.root.quaternion.copy(targetWorldQuat);
    }

    // Re-orient every panel cleanly toward the observer (roll = 0) so Recenter always
    // recovers readability even if a panel was previously rotated away.
    this.root.updateMatrixWorld(true);
    const rootWorldQuat = new THREE.Quaternion();
    this.root.getWorldQuaternion(rootWorldQuat);
    const panelWorldPos = new THREE.Vector3();
    for (const p of Object.values(this.panels)) {
      p.mesh.getWorldPosition(panelWorldPos);
      const q = computeObserverFacingLocalQuat(THREE, panelWorldPos, headWorld, rootWorldQuat, 0.52);
      p.mesh.quaternion.copy(q);
    }
    this.markDirty();
  }

  setHover(widget) {
    if (this.hoverWidget === widget) return;
    if (this.hoverWidget && this.hoverWidget.panel) this.hoverWidget.panel.dirty = true;
    this.hoverWidget = widget;
    if (widget && widget.panel) widget.panel.dirty = true;
  }

  markDirty() {
    for (const p of Object.values(this.panels)) p.dirty = true;
  }

  markPanelDirty(name) {
    if (this.panels[name]) this.panels[name].dirty = true;
  }

  update() {
    if (!this.root.visible) return;
    // Budget at most 1 Canvas2D panel redraw + GPU upload per XR frame to prevent Quest 3 stalls
    for (const p of Object.values(this.panels)) {
      if (p.mesh.visible && p.dirty) {
        p.redraw(this.hoverWidget);
        break;
      }
    }
  }
}
