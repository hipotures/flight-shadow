// Canvas-backed 3D spatial UI panels for Meta Quest 3 WebXR.
// Follows VRiemann's CanvasTexture + PlaneGeometry + UV hit-testing pattern,
// styled with The Mechanics dark-theme Sharp Retro-Tech visual grammar.
// M3.1: Adds draggable panel headers, saved/resettable layouts, pitch-aware recentering,
// zero-overlap control deck layout, trajectory style/width/context controls, comfort
// navigation settings, and explicit Loaded Window vs Trail Exposure feedback.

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
const PANEL_RENDER_ORDER = 100;
const LAYOUT_STORAGE_KEY = 'fs.vr.panelLayout.v1';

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

    this.canvas = document.createElement('canvas');
    this.canvas.width = pw;
    this.canvas.height = ph;
    this.ctx = this.canvas.getContext('2d');

    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 4;

    const mat = new THREE.MeshBasicMaterial({
      map: this.tex,
      transparent: true,
      side: THREE.DoubleSide,
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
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

    // Sharp Retro-Tech dark panel backing
    c.fillStyle = 'rgba(7, 11, 19, 0.94)';
    roundRect(c, 0, 0, this.pw, this.ph, 12);
    c.fill();
    c.strokeStyle = this.isGrabbed ? '#fbbf24' : 'rgba(120, 152, 196, 0.45)';
    c.lineWidth = this.isGrabbed ? 5 : 3;
    roundRect(c, 1.5, 1.5, this.pw - 3, this.ph - 3, 12);
    c.stroke();

    // Clearly identifiable draggable top header bar (54 px tall)
    const dragId = `${this.name}:drag`;
    const isDragHover = (hoverWidget && hoverWidget.id === dragId) || this.isGrabbed;
    c.fillStyle = this.isGrabbed
      ? 'rgba(251, 191, 36, 0.28)'
      : isDragHover
        ? 'rgba(56, 189, 248, 0.24)'
        : 'rgba(18, 28, 46, 0.92)';
    roundRect(c, 6, 6, this.pw - 12, 52, 8);
    c.fill();

    // Top accent stripe
    c.fillStyle = this.isGrabbed ? '#fbbf24' : 'rgba(56, 189, 248, 0.72)';
    c.fillRect(14, 8, this.pw - 28, 3);

    // Grip dots + optional Radar Shadow brand icon + title
    drawText(c, '⠿', 22, 41, { size: 24, weight: 700, color: isDragHover ? '#fbbf24' : '#64748b' });
    let titleX = 54;
    if (this.brandIcon && this.brandIcon.complete && this.brandIcon.naturalWidth > 0) {
      c.drawImage(this.brandIcon, 50, 15, 34, 34);
      titleX = 94;
    }
    drawText(c, this.title, titleX, 40, { size: 22, weight: 700, color: '#f8fafc' });
    drawText(c, this.isGrabbed ? 'MOVING (STICK: DIST)' : 'GRAB HEADER TO MOVE', this.pw - 24, 39, {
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
    const isHover = opts.hoverWidget && opts.hoverWidget.id === id;
    const active = !!opts.active;
    const accent = !!opts.accent;
    const warn = !!opts.warn;

    if (active) {
      c.fillStyle = 'rgba(56, 189, 248, 0.34)';
    } else if (accent) {
      c.fillStyle = isHover ? 'rgba(180, 224, 96, 0.96)' : 'rgba(163, 214, 82, 0.88)';
    } else if (warn) {
      c.fillStyle = isHover ? 'rgba(251, 191, 36, 0.38)' : 'rgba(251, 191, 36, 0.22)';
    } else if (isHover) {
      c.fillStyle = 'rgba(56, 189, 248, 0.22)';
    } else {
      c.fillStyle = 'rgba(20, 29, 46, 0.92)';
    }

    roundRect(c, x, y, w, h, 6);
    c.fill();

    c.strokeStyle = isHover
      ? '#f8fafc'
      : active
        ? '#38bdf8'
        : accent
          ? '#d9f99d'
          : warn
            ? '#fbbf24'
            : 'rgba(120, 152, 196, 0.40)';
    c.lineWidth = isHover ? 3 : 1.5;
    roundRect(c, x, y, w, h, 6);
    c.stroke();

    c.fillStyle = accent ? '#09101a' : warn ? '#fde68a' : '#f1f5f9';
    c.font = `600 ${opts.fontSize || Math.min(22, Math.floor(h * 0.44))}px ${opts.mono ? MONO : SANS}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(label, x + w / 2, y + h / 2 + 1);

    this.widgets.push({ id, type: 'button', x, y, w, h, label, onClick, panel: this });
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
  ctrl: { deg: 0, yM: 0.78, radius: 1.68, tiltX: -0.28 },
  info: { deg: 44, yM: 1.38, radius: 1.88, tiltX: 0 },
};

export class VrPanelRig {
  constructor(THREE, panelsRootObj, actions) {
    this.THREE = THREE;
    this.root = panelsRootObj;
    this.actions = actions;
    this.hoverWidget = null;
    this.searchQuery = '';
    this.searchResults = [];
    this.uiMode = 0; // 0 = panels shown, 1 = panels hidden (beams active for flight pick), 2 = all hidden

    this.panels = {};
    this._buildPanels();
    this.loadSavedLayout();
    this.setVisible(false);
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
          p.button(c, 28, ry, 764, 46, label, () => {
            this._kbClear();
            this.actions.selectAirport(code);
          }, { mono: true, fontSize: 18, hoverWidget: hov });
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
        hoverWidget: hov,
      });

      // Clean footer note
      drawText(c, 'Window width controls how much history is loaded from ClickHouse.', 28, 1024, {
        size: 16,
        color: '#64748b',
      });
    });

    // 2. Center-bottom panel: Timeline, Exposure, Styles, Comfort & Quality (zero overlap!)
    const ctrl = new SpatialPanel(THREE, 'ctrl', 1.24, 0.92, 1040, 770, 'VR CONTROL DECK', (c, p, hov) => {
      const s = this.actions.getState();
      const bounds = this.actions.getWindowBoundsMs();
      const spanSec = Math.max(1, (bounds.endMs - bounds.startMs) / 1000);
      const clock = this.actions.formatClock();
      const coverage = this.actions.getCoverageStatus();

      // Live UTC clock + Transport row
      p.button(c, 28, 74, 144, 52, s.playing ? 'PAUSE' : 'PLAY', () => this.actions.togglePlay(), {
        accent: true,
        hoverWidget: hov,
      });
      let sx = 184;
      for (const spd of [1, 10, 60, 300, 1200]) {
        p.button(c, sx, 74, 92, 52, `${spd}×`, () => this.actions.setSpeed(spd), {
          active: s.playbackSpeed === spd,
          mono: true,
          fontSize: 19,
          hoverWidget: hov,
        });
        sx += 100;
      }
      p.button(c, 696, 74, 148, 52, 'Recenter', () => this.actions.recenter(), { fontSize: 19, hoverWidget: hov });
      p.button(c, 856, 74, 156, 52, 'Exit VR', () => this.actions.exitVr(), { fontSize: 19, hoverWidget: hov });

      // Playhead scrubber + Explicit Loaded Window label
      drawText(c, `PLAYHEAD · LOADED: ${coverage.loadedLabel}`, 28, 160, { size: 18, color: '#94a3b8' });
      drawText(c, clock, 1012, 160, { size: 22, font: MONO, weight: 700, align: 'right', color: '#fbbf24' });
      p.slider(c, 28, 170, 984, 42, s.playheadSec / spanSec, (f) => this.actions.setPlayheadFrac(f), {
        id: 'ctrl:playhead',
        color: '#38bdf8',
        hoverWidget: hov,
      });

      // Independent Trail Exposure slider + presets + Coverage Warning
      const expMin = Math.round(s.exposureSec / 60);
      const expLabel = expMin < 60 ? `${expMin} min` : `${(expMin / 60).toFixed(expMin % 60 === 0 ? 0 : 1)} h`;
      drawText(c, `TRAIL EXPOSURE: ${expLabel}`, 28, 246, { size: 18, weight: 700, color: '#fbbf24' });
      if (coverage.exceedsLoaded) {
        drawText(c, `⚠ Exceeds loaded ${coverage.loadedWidthLabel}`, 300, 246, {
          size: 17,
          font: MONO,
          color: '#fbbf24',
        });
        p.button(c, 770, 218, 242, 36, `Expand to ${coverage.suggestedLabel}`, () => this.actions.expandWindowToExposure(), {
          warn: true,
          mono: true,
          fontSize: 16,
          hoverWidget: hov,
        });
      }

      p.slider(c, 28, 258, 500, 42, (expMin - 1) / 1439, (f) => this.actions.setExposureMinutes(Math.round(1 + f * 1439)), {
        id: 'ctrl:exposure',
        color: '#fbbf24',
        hoverWidget: hov,
      });
      const expPresets = [
        [15, '15m'],
        [60, '60m'],
        [180, '3h'],
        [360, '6h'],
        [1440, '24h'],
      ];
      let ex = 544;
      for (const [m, lbl] of expPresets) {
        p.button(c, ex, 258, 86, 42, lbl, () => this.actions.setExposureMinutes(m), {
          active: expMin === m,
          mono: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        ex += 94;
      }

      // Display Mode & Color Palette
      drawText(c, 'MODE & COLOR PALETTE', 28, 336, { size: 17, color: '#94a3b8' });
      p.button(c, 28, 348, 152, 48, 'Replay', () => this.actions.setStaticMode(false), {
        active: !s.staticMode,
        hoverWidget: hov,
      });
      p.button(c, 190, 348, 178, 48, 'Accumulated', () => this.actions.setStaticMode(true), {
        active: s.staticMode,
        hoverWidget: hov,
      });
      let px = 398;
      for (const [id, lbl] of [[0, 'Fountain Flow'], [1, 'Altitude'], [2, 'Trail Age']]) {
        p.button(c, px, 348, 196, 48, lbl, () => this.actions.setColorMode(id), {
          active: s.colorMode === id,
          hoverWidget: hov,
        });
        px += 206;
      }

      // Trajectory Geometry Style, Width, Ground Context & Nearby Airports
      const styleCur = this.actions.getTrailStyle();
      const ctxVis = this.actions.getContextVisible();
      const nearbyMode = this.actions.getNearbyMode();
      const nearbyLbl = nearbyMode === 'off' ? 'Airports: Off' : nearbyMode === 'all' ? 'Airports: All' : 'Airports: Maj';
      drawText(c, 'TRAJECTORY STYLE, GROUND & NEARBY AIRPORTS', 28, 430, { size: 17, color: '#94a3b8' });
      p.button(c, 28, 442, 124, 48, 'Lines', () => this.actions.setTrailStyle('lines'), { active: styleCur === 'lines', fontSize: 18, hoverWidget: hov });
      p.button(c, 160, 442, 124, 48, 'Ribbons', () => this.actions.setTrailStyle('ribbons'), { active: styleCur === 'ribbons', fontSize: 18, hoverWidget: hov });
      p.button(c, 292, 442, 124, 48, 'Streams', () => this.actions.setTrailStyle('streams'), { active: styleCur === 'streams', fontSize: 18, hoverWidget: hov });
      p.button(c, 424, 442, 104, 48, 'Tubes', () => this.actions.setTrailStyle('tubes'), { active: styleCur === 'tubes', fontSize: 18, hoverWidget: hov });
      p.button(c, 536, 442, 64, 48, 'W−', () => this.actions.stepTrailWidth(-0.08), { mono: true, fontSize: 18, hoverWidget: hov });
      p.button(c, 608, 442, 64, 48, 'W+', () => this.actions.stepTrailWidth(0.08), { mono: true, fontSize: 18, hoverWidget: hov });
      p.button(c, 682, 442, 142, 48, ctxVis ? 'Ground ON' : 'Ground OFF', () => this.actions.toggleContextVisible(), { active: ctxVis, fontSize: 17, hoverWidget: hov });
      p.button(c, 834, 442, 178, 48, nearbyLbl, () => this.actions.cycleNearbyMode(), { active: nearbyMode !== 'off', fontSize: 17, hoverWidget: hov });

      // Scale, Lift, Glow, Units & Reset Layout
      const unitMeta = getProfileMeta(s.unitProfile);
      drawText(c, 'SCALE, LIFT, GLOW, UNITS & LAYOUT', 28, 524, { size: 17, color: '#94a3b8' });
      p.button(c, 28, 536, 98, 48, 'Scale −', () => this.actions.stepWorldScale(0.8), { fontSize: 17, hoverWidget: hov });
      p.button(c, 134, 536, 98, 48, 'Scale +', () => this.actions.stepWorldScale(1.25), { fontSize: 17, hoverWidget: hov });
      p.button(c, 244, 536, 92, 48, 'Lift −', () => this.actions.stepVerticalScale(-0.5), { fontSize: 17, hoverWidget: hov });
      p.button(c, 344, 536, 92, 48, 'Lift +', () => this.actions.stepVerticalScale(0.5), { fontSize: 17, hoverWidget: hov });
      p.button(c, 448, 536, 96, 48, 'Glow −', () => this.actions.stepIntensity(-0.2), { fontSize: 17, hoverWidget: hov });
      p.button(c, 552, 536, 96, 48, 'Glow +', () => this.actions.stepIntensity(0.2), { fontSize: 17, hoverWidget: hov });
      p.button(c, 662, 536, 178, 48, `Units: ${unitMeta.label}`, () => this.actions.cycleUnitProfile(), {
        active: true,
        mono: true,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 850, 536, 162, 48, 'Reset Layout', () => this.actions.resetPanelLayout(), { fontSize: 17, hoverWidget: hov });

      // Quality & Comfort Navigation row
      drawText(c, 'QUALITY (72 HZ) & COMFORT NAVIGATION', 28, 616, { size: 17, color: '#94a3b8' });
      const qCur = this.actions.getQualityPreset();
      let qx = 28;
      for (const [qId, qLbl] of [['auto', 'Auto'], ['high', 'High'], ['balanced', 'Bal'], ['performance', 'Perf']]) {
        p.button(c, qx, 628, 102, 48, qLbl, () => this.actions.setQualityPreset(qId), {
          active: qCur === qId,
          mono: true,
          fontSize: 17,
          hoverWidget: hov,
        });
        qx += 110;
      }

      const navCfg = this.actions.getNavSettings();
      const turnLabel = navCfg.turnMode === 'snap30' ? 'Turn: 30°' : navCfg.turnMode === 'snap45' ? 'Turn: 45°' : 'Turn: Smooth';
      p.button(c, 486, 628, 174, 48, turnLabel, () => this.actions.cycleTurnMode(), {
        mono: true,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 670, 628, 162, 48, `Speed: ${navCfg.moveSensitivity}×`, () => this.actions.cycleMoveSensitivity(), {
        mono: true,
        fontSize: 17,
        hoverWidget: hov,
      });
      p.button(c, 842, 628, 170, 48, navCfg.floorLock ? 'Floor: Lock' : 'Floor: Free', () => this.actions.toggleFloorLock(), {
        active: navCfg.floorLock,
        mono: true,
        fontSize: 17,
        hoverWidget: hov,
      });

      // Dedicated non-overlapping footer bar
      c.fillStyle = 'rgba(120, 152, 196, 0.22)';
      c.fillRect(28, 704, 984, 2);
      drawText(
        c,
        'Header Drag: Move Panel   |   2-Grip: World Scale   |   2-Trig: Time & Exposure   |   Y: Hide UI',
        520,
        740,
        { size: 17, font: MONO, align: 'center', color: '#94a3b8' }
      );
    });

    // 3. Right panel: Performance Telemetry & Selected Flight Inspector
    const info = new SpatialPanel(THREE, 'info', 0.88, 1.14, 760, 980, 'TELEMETRY & INSPECTOR', (c, p, hov) => {
      const m = this.actions.getMetrics();
      const r = m.render || {};
      const api = m.api || {};
      const gpu = m.gpu || {};

      const frameMs = r.avgFrameMs || 0;
      const budgetRatio = Math.min(1.5, frameMs / 13.9);
      const budgetCol = frameMs <= 13.9 ? '#4ade80' : frameMs <= 18.0 ? '#fbbf24' : '#f87171';
      drawText(c, `FRAME: ${r.fps ? r.fps.toFixed(0) : '—'} FPS (${frameMs.toFixed(1)} ms / 13.9 ms 72Hz)`, 28, 104, {
        size: 20,
        font: MONO,
        color: budgetCol,
      });
      c.fillStyle = 'rgba(26, 36, 56, 0.95)';
      roundRect(c, 28, 118, 704, 16, 4);
      c.fill();
      c.fillStyle = budgetCol;
      roundRect(c, 28, 118, Math.min(704, (budgetRatio / 1.5) * 704), 16, 4);
      c.fill();

      const s = this.actions.getState();
      const lines = [
        `Points:     ${(m.pointCount || 0).toLocaleString()}${api.limitHit ? ' (⚠ LIMIT HIT)' : ''}  Segs: ${(m.segmentCount || 0).toLocaleString()}`,
        `Active AC:  ${r.activeHeads || 0}   Draw calls: ${r.drawCalls || 0}`,
        `Style:      ${r.effectiveTrailStyle || 'ribbons'} (${formatTrailWidth(r.trailWidthKm || 0.34, s.unitProfile)})  Stride: ${r.vertexStride || 1}×`,
        `GPU Buffer: ${((gpu.gpuBytes || 0) / (1024 * 1024)).toFixed(1)} MB   Quality: ${r.qualityPreset || 'auto'}`,
        `API FSB1:   ${api.fetchMs ? api.fetchMs.toFixed(0) : '—'} ms  (${((api.payloadBytes || 0) / 1024).toFixed(0)} KB)`,
      ];
      let ly = 172;
      for (const ln of lines) {
        const isWarn = ln.includes('LIMIT HIT');
        drawText(c, ln, 28, ly, { size: 19, font: MONO, color: isWarn ? '#fde68a' : '#cbd5e1' });
        ly += 34;
      }

      c.fillStyle = 'rgba(120, 152, 196, 0.25)';
      c.fillRect(28, 354, 704, 2);

      const selAp = this.actions.getSelectedAirport();
      const selText = this.actions.getSelectedInspectorText();
      if (selAp) {
        const ap = selAp.airport;
        const code = ap.icao_code || ap.ident;
        const maxRwFt = (selAp.runways || []).reduce((acc, rw) => Math.max(acc, rw.length_ft || 0), 0);
        const rwLabel = (selAp.runways || []).length > 0
          ? `${selAp.runways.length} active${maxRwFt > 0 ? ' (max ' + formatRunwayLength(maxRwFt, s.unitProfile) + ')' : ''}`
          : '0 active';
        drawText(c, 'SELECTED NEARBY AIRPORT', 28, 398, { size: 24, weight: 700, color: '#38bdf8' });
        const apRows = [
          `Code:      ${code}${ap.iata_code ? ' / ' + ap.iata_code : ''}`,
          `Name:      ${(ap.name || '').slice(0, 32)}`,
          `Type:      ${(ap.airport_type || '').replace('_', ' ')}`,
          `Distance:  ${formatDistance(selAp.distance_km, s.unitProfile)} from anchor`,
          `Elevation: ${formatElevation(ap.elevation_ft, s.unitProfile)}`,
          `Runways:   ${rwLabel}`,
          `Country:   ${ap.iso_country || '—'}  ${ap.municipality || ''}`,
        ];
        let sy = 446;
        for (const row of apRows) {
          drawText(c, row, 28, sy, { size: 21, font: MONO, color: '#f1f5f9' });
          sy += 38;
        }
        p.button(c, 28, 876, 340, 62, `Teleport to ${code}`, () => this.actions.teleportSelectedAirport(), {
          accent: true,
          hoverWidget: hov,
        });
        p.button(c, 392, 876, 340, 62, 'Close', () => this.actions.clearSelectedAirport(), {
          hoverWidget: hov,
        });
      } else if (selText) {
        drawText(c, 'SELECTED TRAJECTORY', 28, 398, { size: 24, weight: 700, color: '#fbbf24' });
        let sy = 440;
        for (const row of selText.split('\n')) {
          drawText(c, row, 28, sy, { size: 20, font: MONO, color: '#f1f5f9' });
          sy += 36;
        }
        p.button(c, 28, 876, 340, 62, 'Zoom Full Route', () => this.actions.zoomSelectedRoute(), {
          accent: true,
          hoverWidget: hov,
        });
        p.button(c, 392, 876, 340, 62, 'Clear Selection', () => this.actions.clearSelection(), {
          hoverWidget: hov,
        });
      } else {
        drawText(c, 'SELECTED TRAJECTORY', 28, 398, { size: 24, weight: 700, color: '#fbbf24' });
        drawText(c, 'Aim laser at any moving aircraft dart', 28, 448, { size: 21, color: '#94a3b8' });
        drawText(c, 'or luminous stream and pull Trigger', 28, 482, { size: 21, color: '#94a3b8' });
        drawText(c, 'to inspect its full recorded route.', 28, 516, { size: 21, color: '#94a3b8' });
        drawText(c, '(Works even when panels are hidden via Y)', 28, 550, { size: 18, color: '#64748b' });

        drawText(c, 'QUEST 3 CONTROLLER GUIDE', 28, 624, { size: 20, weight: 700, color: '#38bdf8' });
        const guide = [
          'Trigger   : Click UI / Drag Header / Pick Flight',
          'L Stick   : Smooth Move (Head-Relative)',
          'R Stick   : Snap/Smooth Turn · Elevator',
          'L Grip    : Grab & Move Airspace Diorama',
          '2 Grips   : Two-Hand World Scale',
          '2 Triggers: Two-Hand Time / Exposure',
          'A / B     : Recenter Panels / Play-Pause',
          'X / Y     : Color Mode / Hide VR Panels',
        ];
        let gy = 664;
        for (const g of guide) {
          drawText(c, g, 28, gy, { size: 18, font: MONO, color: '#94a3b8' });
          gy += 33;
        }
      }
    });

    this.panels = { nav, ctrl, info };
    // Attach official Radar Shadow brand icon to VR Control Deck header
    const brandImg = new Image();
    brandImg.onload = () => {
      ctrl.brandIcon = brandImg;
      ctrl.dirty = true;
    };
    brandImg.src = '/assets/icon-192.png?v=1';
    for (const p of Object.values(this.panels)) {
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

  resetLayout() {
    try {
      localStorage.removeItem(LAYOUT_STORAGE_KEY);
    } catch (_) {}
    this.applyDefaultArcLayout();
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
      this.searchResults = (res && res.airports) ? res.airports : [];
    } catch (_) {
      this.searchResults = [];
    }
    this.markDirty();
  }

  getMeshes() {
    return Object.values(this.panels).map((p) => p.mesh);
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
   * Pitch-aware recentering: aligns the panel arc horizontally with the observer's gaze
   * AND adjusts vertical elevation comfortably when looking upward or downward.
   */
  recenterToCamera(camObj) {
    const THREE = this.THREE;
    const pos = new THREE.Vector3();
    const dir = new THREE.Vector3();
    camObj.getWorldPosition(pos);
    camObj.getWorldDirection(dir);

    const pitchY = Math.max(-0.55, Math.min(0.65, dir.y));
    const horiz = new THREE.Vector3(dir.x, 0, dir.z);
    if (horiz.lengthSq() < 1e-4) horiz.set(0, 0, -1);
    horiz.normalize();

    this.root.position.set(pos.x, pos.y - 1.38 + pitchY * 0.85, pos.z);
    this.root.rotation.set(0, Math.atan2(-horiz.x, -horiz.z), 0);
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

  update() {
    if (!this.root.visible) return;
    for (const p of Object.values(this.panels)) {
      if (p.dirty) p.redraw(this.hoverWidget);
    }
  }
}
