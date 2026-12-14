// Canvas-backed 3D spatial UI panels for Meta Quest 3 WebXR.
// Follows VRiemann's CanvasTexture + PlaneGeometry + UV hit-testing pattern,
// styled with The Mechanics dark-theme Sharp Retro-Tech visual grammar.

const SANS = '"IBM Plex Sans", system-ui, sans-serif';
const MONO = '"IBM Plex Mono", ui-monospace, monospace';
const PANEL_RENDER_ORDER = 100;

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
  constructor(THREE, name, wM, hM, pw, ph, paintFn) {
    this.name = name;
    this.pw = pw;
    this.ph = ph;
    this.paintFn = paintFn;
    this.widgets = [];
    this.dirty = true;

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

    // Sharp Retro-Tech dark panel backing (The Mechanics grammar)
    c.fillStyle = 'rgba(7, 11, 19, 0.94)';
    roundRect(c, 0, 0, this.pw, this.ph, 12);
    c.fill();
    c.strokeStyle = 'rgba(120, 152, 196, 0.45)';
    c.lineWidth = 3;
    roundRect(c, 1.5, 1.5, this.pw - 3, this.ph - 3, 12);
    c.stroke();

    // Subtle top technical accent rule
    c.fillStyle = 'rgba(56, 189, 248, 0.45)';
    c.fillRect(14, 14, this.pw - 28, 3);

    this.paintFn(c, this, hoverWidget);
    this.tex.needsUpdate = true;
  }

  button(c, x, y, w, h, label, onClick, opts = {}) {
    const id = opts.id || `${this.name}:${label}:${x}:${y}`;
    const isHover = opts.hoverWidget && opts.hoverWidget.id === id;
    const active = !!opts.active;
    const accent = !!opts.accent;

    if (active) {
      c.fillStyle = 'rgba(56, 189, 248, 0.32)';
    } else if (accent) {
      c.fillStyle = isHover ? 'rgba(180, 224, 96, 0.95)' : 'rgba(163, 214, 82, 0.88)';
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
          : 'rgba(120, 152, 196, 0.40)';
    c.lineWidth = isHover ? 3 : 1.5;
    roundRect(c, x, y, w, h, 6);
    c.stroke();

    c.fillStyle = accent ? '#09101a' : '#f1f5f9';
    c.font = `600 ${opts.fontSize || Math.min(24, Math.floor(h * 0.44))}px ${opts.mono ? MONO : SANS}`;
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

    // Track
    c.fillStyle = 'rgba(26, 36, 56, 0.95)';
    roundRect(c, x, y + h * 0.32, w, h * 0.36, 6);
    c.fill();

    // Filled portion
    c.fillStyle = fillColor;
    roundRect(c, x, y + h * 0.32, Math.max(8, w * clamped), h * 0.36, 6);
    c.fill();

    // Thumb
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

export class VrPanelRig {
  constructor(THREE, panelsRootObj, actions) {
    this.THREE = THREE;
    this.root = panelsRootObj;
    this.actions = actions;
    this.hoverWidget = null;
    this.searchQuery = '';
    this.searchResults = [];
    this.uiMode = 0; // 0 = panels shown, 1 = panels hidden (beams only), 2 = all hidden

    this.panels = {};
    this._buildPanels();
    this.setVisible(false);
  }

  _buildPanels() {
    const THREE = this.THREE;

    // 1. Left panel: Airport search keyboard, presets, UTC date, radius, window
    const nav = new SpatialPanel(THREE, 'nav', 0.96, 1.18, 820, 1000, (c, p, hov) => {
      const s = this.actions.getState();
      drawText(c, 'AIRPORT & DATASET', 28, 56, { size: 28, weight: 700, color: '#f8fafc' });
      const ap = s.airport;
      const apLabel = ap
        ? `${ap.icao_code || ap.ident}${ap.iata_code ? ' / ' + ap.iata_code : ''} — ${ap.name.slice(0, 34)}`
        : 'No airport selected';
      drawText(c, apLabel, 28, 90, { size: 20, font: MONO, color: '#fbbf24' });

      // Quick airports row
      let x = 28;
      for (const code of QUICK_AIRPORTS) {
        p.button(c, x, 110, 120, 48, code, () => this.actions.selectAirport(code), {
          active: ap && (ap.icao_code === code || ap.ident === code),
          mono: true,
          hoverWidget: hov,
        });
        x += 128;
      }

      // On-panel VR Search Keyboard
      drawText(c, 'SEARCH AIRPORT (ICAO / IATA / NAME)', 28, 192, { size: 18, color: '#94a3b8' });
      c.fillStyle = 'rgba(15, 23, 42, 0.95)';
      roundRect(c, 28, 204, 540, 50, 6);
      c.fill();
      c.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      c.lineWidth = 2;
      roundRect(c, 28, 204, 540, 50, 6);
      c.stroke();
      drawText(c, this.searchQuery || 'Tap letters below…', 44, 237, {
        size: 24,
        font: MONO,
        color: this.searchQuery ? '#f8fafc' : '#64748b',
      });

      p.button(c, 580, 204, 100, 50, 'BKSP', () => this._kbBackspace(), { mono: true, hoverWidget: hov });
      p.button(c, 690, 204, 102, 50, 'CLR', () => this._kbClear(), { mono: true, hoverWidget: hov });

      let ky = 266;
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
      let ry = 448;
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
        drawText(c, 'Type 2+ letters to search 86,529 global airports', 28, ry + 28, {
          size: 18,
          color: '#64748b',
        });
      }

      // UTC Date selector from availability
      drawText(c, 'AVAILABLE UTC DATES', 28, 636, { size: 18, color: '#94a3b8' });
      let dx = 28;
      for (const d of (s.availability || []).slice(0, 3)) {
        const lbl = `${d.day_utc} (${(d.point_count / 1e6).toFixed(1)}M)`;
        p.button(c, dx, 648, 248, 48, lbl, () => this.actions.setDayUtc(d.day_utc), {
          active: s.dayUtc === d.day_utc,
          mono: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        dx += 258;
      }

      // Radius selector
      drawText(c, 'SPATIAL RADIUS', 28, 732, { size: 18, color: '#94a3b8' });
      let radX = 28;
      for (const rKm of [10, 25, 50, 100]) {
        p.button(c, radX, 744, 182, 48, `${rKm} km`, () => this.actions.setRadius(rKm), {
          active: s.radiusKm === rKm,
          mono: true,
          hoverWidget: hov,
        });
        radX += 194;
      }

      // Window Width
      drawText(c, 'TIME WINDOW WIDTH & START HOUR', 28, 828, { size: 18, color: '#94a3b8' });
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
        p.button(c, wx, 840, 120, 48, lbl, () => this.actions.setWindowWidth(sec), {
          active: s.windowWidthSec === sec,
          mono: true,
          hoverWidget: hov,
        });
        wx += 128;
      }

      // Window start hour stepper
      const hrStr = `${String(s.windowStartHour).padStart(2, '0')}:00 UTC`;
      p.button(c, 28, 908, 170, 52, '− 1h Start', () => this.actions.stepWindowStart(-1), {
        mono: true,
        hoverWidget: hov,
      });
      drawText(c, `Start: ${hrStr}`, 410, 942, {
        size: 24,
        font: MONO,
        align: 'center',
        color: '#f8fafc',
      });
      p.button(c, 622, 908, 170, 52, '+ 1h Start', () => this.actions.stepWindowStart(1), {
        mono: true,
        hoverWidget: hov,
      });
    });

    // 2. Center-bottom panel: Timeline, Exposure, Playback, Mode, Quality
    const ctrl = new SpatialPanel(THREE, 'ctrl', 1.18, 0.72, 1020, 620, (c, p, hov) => {
      const s = this.actions.getState();
      const bounds = this.actions.getWindowBoundsMs();
      const spanSec = Math.max(1, (bounds.endMs - bounds.startMs) / 1000);
      const clock = this.actions.formatClock();

      drawText(c, 'FLIGHTSHADOW  VR CONTROL DECK', 28, 52, { size: 24, weight: 700, color: '#f8fafc' });
      drawText(c, clock, 992, 52, { size: 26, font: MONO, weight: 700, align: 'right', color: '#fbbf24' });

      // Transport row
      p.button(c, 28, 76, 150, 54, s.playing ? 'PAUSE' : 'PLAY', () => this.actions.togglePlay(), {
        accent: true,
        hoverWidget: hov,
      });
      let sx = 192;
      for (const spd of [1, 10, 60, 300, 1200]) {
        p.button(c, sx, 76, 98, 54, `${spd}×`, () => this.actions.setSpeed(spd), {
          active: s.playbackSpeed === spd,
          mono: true,
          hoverWidget: hov,
        });
        sx += 106;
      }
      p.button(c, 740, 76, 120, 54, 'Recenter', () => this.actions.recenter(), { hoverWidget: hov });
      p.button(c, 872, 76, 120, 54, 'Exit VR', () => this.actions.exitVr(), { hoverWidget: hov });

      // Playhead scrubber
      drawText(c, 'HISTORICAL PLAYHEAD', 28, 166, { size: 18, color: '#94a3b8' });
      p.slider(c, 28, 174, 964, 44, s.playheadSec / spanSec, (f) => this.actions.setPlayheadFrac(f), {
        id: 'ctrl:playhead',
        color: '#38bdf8',
        hoverWidget: hov,
      });

      // Independent Trail Exposure slider + presets
      const expMin = Math.round(s.exposureSec / 60);
      const expLabel = expMin < 60 ? `${expMin} min` : `${(expMin / 60).toFixed(1)} h`;
      drawText(c, `TRAIL EXPOSURE (INDEPENDENT): ${expLabel}`, 28, 252, { size: 18, color: '#fbbf24' });
      p.slider(c, 28, 260, 580, 44, (expMin - 1) / 1439, (f) => this.actions.setExposureMinutes(Math.round(1 + f * 1439)), {
        id: 'ctrl:exposure',
        color: '#fbbf24',
        hoverWidget: hov,
      });
      const expPresets = [
        [15, '15m'],
        [60, '60m'],
        [180, '3h'],
        [1440, '24h'],
      ];
      let ex = 626;
      for (const [m, lbl] of expPresets) {
        p.button(c, ex, 260, 86, 44, lbl, () => this.actions.setExposureMinutes(m), {
          active: expMin === m,
          mono: true,
          fontSize: 18,
          hoverWidget: hov,
        });
        ex += 94;
      }

      // Display Mode & Color Mapping
      drawText(c, 'MODE & COLOR PALETTE', 28, 340, { size: 18, color: '#94a3b8' });
      p.button(c, 28, 352, 160, 50, 'Replay', () => this.actions.setStaticMode(false), {
        active: !s.staticMode,
        hoverWidget: hov,
      });
      p.button(c, 198, 352, 180, 50, 'Accumulated', () => this.actions.setStaticMode(true), {
        active: s.staticMode,
        hoverWidget: hov,
      });
      const palettes = [
        [0, 'Fountain Flow'],
        [1, 'Altitude'],
        [2, 'Trail Age'],
      ];
      let px = 408;
      for (const [id, lbl] of palettes) {
        p.button(c, px, 352, 188, 50, lbl, () => this.actions.setColorMode(id), {
          active: s.colorMode === id,
          hoverWidget: hov,
        });
        px += 198;
      }

      // World scale, Vertical lift, Luminance steppers
      drawText(c, 'SCALE, LIFT & QUALITY (QUEST 3 72 HZ)', 28, 438, { size: 18, color: '#94a3b8' });
      p.button(c, 28, 450, 96, 50, 'Scale −', () => this.actions.stepWorldScale(0.8), { fontSize: 18, hoverWidget: hov });
      p.button(c, 132, 450, 96, 50, 'Scale +', () => this.actions.stepWorldScale(1.25), { fontSize: 18, hoverWidget: hov });
      p.button(c, 248, 450, 96, 50, 'Lift −', () => this.actions.stepVerticalScale(-0.5), { fontSize: 18, hoverWidget: hov });
      p.button(c, 352, 450, 96, 50, 'Lift +', () => this.actions.stepVerticalScale(0.5), { fontSize: 18, hoverWidget: hov });
      p.button(c, 468, 450, 96, 50, 'Glow −', () => this.actions.stepIntensity(-0.2), { fontSize: 18, hoverWidget: hov });
      p.button(c, 572, 450, 96, 50, 'Glow +', () => this.actions.stepIntensity(0.2), { fontSize: 18, hoverWidget: hov });

      // Quality presets
      const qCur = this.actions.getQualityPreset();
      let qx = 28;
      for (const [qId, qLbl] of [['auto', 'Auto 72Hz'], ['high', 'High'], ['balanced', 'Balanced'], ['performance', 'Perf']]) {
        p.button(c, qx, 520, 180, 50, qLbl, () => this.actions.setQualityPreset(qId), {
          active: qCur === qId,
          mono: true,
          fontSize: 19,
          hoverWidget: hov,
        });
        qx += 192;
      }
      drawText(c, '2-Grip: Scale | 2-Trig: Time/Exp', 992, 482, {
        size: 17,
        font: MONO,
        align: 'right',
        color: '#64748b',
      });
    });

    // 3. Right panel: Performance Telemetry & Selected Flight Inspector
    const info = new SpatialPanel(THREE, 'info', 0.88, 1.08, 760, 920, (c, p, hov) => {
      const m = this.actions.getMetrics();
      const r = m.render || {};
      const api = m.api || {};
      const gpu = m.gpu || {};

      drawText(c, 'TELEMETRY & INSPECTOR', 28, 56, { size: 28, weight: 700, color: '#f8fafc' });

      // 72 Hz Frame Budget Bar (13.9 ms target)
      const frameMs = r.avgFrameMs || 0;
      const budgetRatio = Math.min(1.5, frameMs / 13.9);
      const budgetCol = frameMs <= 13.9 ? '#4ade80' : frameMs <= 18.0 ? '#fbbf24' : '#f87171';
      drawText(c, `FRAME: ${r.fps ? r.fps.toFixed(0) : '—'} FPS (${frameMs.toFixed(1)} ms / 13.9 ms 72Hz)`, 28, 102, {
        size: 20,
        font: MONO,
        color: budgetCol,
      });
      c.fillStyle = 'rgba(26, 36, 56, 0.95)';
      roundRect(c, 28, 114, 704, 16, 4);
      c.fill();
      c.fillStyle = budgetCol;
      roundRect(c, 28, 114, Math.min(704, (budgetRatio / 1.5) * 704), 16, 4);
      c.fill();

      const lines = [
        `Points:     ${(m.pointCount || 0).toLocaleString()}   Segments: ${(m.segmentCount || 0).toLocaleString()}`,
        `Active AC:  ${r.activeHeads || 0}   Draw calls: ${r.drawCalls || 0}`,
        `GPU Buffer: ${((gpu.gpuBytes || 0) / (1024 * 1024)).toFixed(1)} MB   Stride: ${r.vertexStride || 1}×`,
        `Quality:    ${r.qualityPreset || 'auto'}   DPR: ${(r.pixelRatio || 1).toFixed(2)}`,
        `API FSB1:   ${api.fetchMs ? api.fetchMs.toFixed(0) : '—'} ms  (${((api.payloadBytes || 0) / 1024).toFixed(0)} KB)`,
      ];
      let ly = 168;
      for (const ln of lines) {
        drawText(c, ln, 28, ly, { size: 20, font: MONO, color: '#cbd5e1' });
        ly += 34;
      }

      // Divider
      c.fillStyle = 'rgba(120, 152, 196, 0.25)';
      c.fillRect(28, 352, 704, 2);

      // Selected Trajectory Inspector
      drawText(c, 'SELECTED TRAJECTORY', 28, 396, { size: 24, weight: 700, color: '#fbbf24' });
      const selText = this.actions.getSelectedInspectorText();
      if (selText) {
        let sy = 438;
        for (const row of selText.split('\n')) {
          drawText(c, row, 28, sy, { size: 21, font: MONO, color: '#f1f5f9' });
          sy += 36;
        }
        p.button(c, 28, 824, 340, 62, 'Zoom Full Route', () => this.actions.zoomSelectedRoute(), {
          accent: true,
          hoverWidget: hov,
        });
        p.button(c, 392, 824, 340, 62, 'Clear Selection', () => this.actions.clearSelection(), {
          hoverWidget: hov,
        });
      } else {
        drawText(c, 'Aim right laser at any moving aircraft', 28, 448, { size: 21, color: '#94a3b8' });
        drawText(c, 'or luminous trail and pull Trigger', 28, 482, { size: 21, color: '#94a3b8' });
        drawText(c, 'to inspect its full recorded route.', 28, 516, { size: 21, color: '#94a3b8' });

        drawText(c, 'QUEST 3 CONTROLLER GUIDE', 28, 594, { size: 20, weight: 700, color: '#38bdf8' });
        const guide = [
          'R Trigger : Select UI / Pick Flight',
          'L Stick   : Move (strafe / forward)',
          'R Stick   : Snap Turn (L/R) · Elevator (U/D)',
          'L Grip    : Grab & Move Airspace',
          '2 Grips   : Two-Hand World Scale',
          '2 Triggers: Two-Hand Time / Exposure',
          'A / B     : Recenter Panels / Play-Pause',
          'X / Y     : Color Mode / Hide VR UI',
        ];
        let gy = 632;
        for (const g of guide) {
          drawText(c, g, 28, gy, { size: 18, font: MONO, color: '#94a3b8' });
          gy += 32;
        }
      }
    });

    // Arrange panels on a comfortable curved arc around the viewer (radius ~1.85 m)
    const placeOnArc = (panel, deg, yM, radius = 1.85, tiltX = 0) => {
      const rad = (deg * Math.PI) / 180;
      panel.mesh.position.set(Math.sin(rad) * radius, yM, -Math.cos(rad) * radius);
      panel.mesh.rotation.set(tiltX, -rad, 0, 'YXZ');
      this.root.add(panel.mesh);
      this.panels[panel.name] = panel;
    };

    placeOnArc(nav, -42, 1.38, 1.85);
    placeOnArc(ctrl, 0, 0.72, 1.65, -0.32);
    placeOnArc(info, 42, 1.38, 1.85);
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

  recenterToCamera(camObj) {
    const THREE = this.THREE;
    const pos = new THREE.Vector3();
    const dir = new THREE.Vector3();
    camObj.getWorldPosition(pos);
    camObj.getWorldDirection(dir);
    dir.y = 0;
    if (dir.lengthSq() < 1e-4) dir.set(0, 0, -1);
    dir.normalize();
    this.root.position.set(pos.x, pos.y - 1.45, pos.z);
    this.root.rotation.y = Math.atan2(-dir.x, -dir.z);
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
