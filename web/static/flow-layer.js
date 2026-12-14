/**
 * FlightShadow M4 Multiresolution Flow Layer Manager.
 *
 * Manages GPU-batched rendering for the three derived M4 flow visualization modes:
 *   - 'streams'    : Aggregated Streams (animated luminous flow ribbons)
 *   - 'corridors'  : Traffic Corridors (wide translucent envelopes + crisp core spines)
 *   - 'flow_field' : 3D Vector Flow Field (GPU-instanced directional 3D arrows)
 *
 * All FSF1 binary decoding and curved-WGS84 geometry construction runs off the
 * XR rendering thread in `flow-worker.js`. Static aggregate geometry is never
 * rebuilt during playback; only shader uniforms (`uTime`, `uAltExag`, `uIntensity`)
 * update per frame.
 */

const STREAM_VERT = `
attribute float aSurfaceY;
attribute vec3 aColor;
attribute vec2 aUv;
attribute float aAlpha;

uniform float uAltExag;

varying vec3 vColor;
varying vec2 vUv;
varying float vAlpha;

void main() {
  vec3 pos = vec3(position.x, aSurfaceY + position.y * uAltExag, position.z);
  vColor = aColor;
  vUv = aUv;
  vAlpha = aAlpha;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const STREAM_FRAG = `
uniform float uTime;
uniform float uIntensity;
uniform float uFlowSpeed;
uniform float uAnimate;

varying vec3 vColor;
varying vec2 vUv;
varying float vAlpha;

void main() {
  // Soft Gaussian-like cross-section across ribbon width (vUv.y in [0, 1])
  float edge = 1.0 - abs(vUv.y * 2.0 - 1.0);
  float profile = pow(max(edge, 0.0), 1.45);
  float pulse = 1.0;
  if (uAnimate > 0.5) {
    // Directional flowing light pulses along the stream (u increases downstream)
    float wave = 0.5 + 0.5 * sin((vUv.x * 18.0 - uTime * uFlowSpeed) * 6.2831853);
    pulse = 0.58 + 0.62 * pow(wave, 2.2);
  }
  float alpha = clamp(vAlpha * profile * pulse * uIntensity, 0.0, 0.96);
  if (alpha < 0.015) discard;
  vec3 col = vColor * (0.85 + 0.45 * profile) * pulse * uIntensity;
  gl_FragColor = vec4(col, alpha);
}
`;

const CORRIDOR_FRAG = `
uniform float uIntensity;
uniform float uIsCore;

varying vec3 vColor;
varying vec2 vUv;
varying float vAlpha;

void main() {
  float edge = 1.0 - abs(vUv.y * 2.0 - 1.0);
  float profile = uIsCore > 0.5
    ? smoothstep(0.0, 0.55, edge)
    : pow(max(edge, 0.0), 0.75) * (0.65 + 0.35 * smoothstep(0.0, 0.25, edge));
  float alpha = clamp(vAlpha * profile * uIntensity, 0.0, 0.96);
  if (alpha < 0.01) discard;
  vec3 col = vColor * (uIsCore > 0.5 ? 1.25 : 0.95) * uIntensity;
  gl_FragColor = vec4(col, alpha);
}
`;

/**
 * Create a clean, sleek 3D directional arrow geometry pointing along +Z (length 1.0, centered).
 */
function createArrowGeometry(THREE) {
  // Shaft + crisp arrowhead chevron built from 14 triangles (~14 * 3 verts)
  const positions = new Float32Array([
    // Top face of shaft (y = +0.025)
    -0.045, 0.025, -0.45,  0.045, 0.025, -0.45,  0.045, 0.025,  0.14,
    -0.045, 0.025, -0.45,  0.045, 0.025,  0.14, -0.045, 0.025,  0.14,
    // Bottom face of shaft (y = -0.025)
    -0.045, -0.025, -0.45,  0.045, -0.025,  0.14,  0.045, -0.025, -0.45,
    -0.045, -0.025, -0.45, -0.045, -0.025,  0.14,  0.045, -0.025,  0.14,
    // Arrowhead top pyramid (tip at z = +0.50)
    -0.18,  0.0,  0.12,   0.18,  0.0,  0.12,   0.0,  0.0,  0.50,
    -0.18,  0.0,  0.12,   0.0,   0.08, 0.14,   0.0,  0.0,  0.50,
     0.0,   0.08, 0.14,   0.18,  0.0,  0.12,   0.0,  0.0,  0.50,
    // Arrowhead bottom pyramid
    -0.18,  0.0,  0.12,   0.0,   0.0,  0.50,   0.0, -0.08, 0.14,
     0.0,  -0.08, 0.14,   0.0,   0.0,  0.50,   0.18, 0.0,  0.12,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

export class FlowLayerManager {
  constructor(THREE, parentGroup) {
    this.THREE = THREE;
    this.root = new THREE.Group();
    this.root.name = 'm4-flow-layer';
    parentGroup.add(this.root);

    this.streamsGroup = new THREE.Group();
    this.corridorsGroup = new THREE.Group();
    this.fieldGroup = new THREE.Group();
    this.root.add(this.streamsGroup, this.corridorsGroup, this.fieldGroup);

    this.mode = 'individual'; // 'individual' | 'streams' | 'corridors' | 'flow_field'
    this.altExag = 3.0;
    this.intensity = 1.0;
    this.animTime = 0;

    this._streamMesh = null;
    this._corridorEnvMesh = null;
    this._corridorCoreMesh = null;
    this._arrowMesh = null;
    this._arrowData = null;

    this._meta = null;
    this._jobSeq = 0;
    this._activeJobId = 0;
    this._abort = null;
    this._lastKey = null;

    this.stats = {
      fetchMs: 0,
      prepMs: 0,
      commitMs: 0,
      payloadBytes: 0,
      drawCalls: 0,
      vertexCount: 0,
      arrowCount: 0,
      gpuMemBytes: 0,
    };

    try {
      this._worker = new Worker('/static/flow-worker.js', { type: 'module' });
      this._worker.onmessage = (ev) => this._onWorkerMessage(ev.data);
      this._worker.onerror = (err) => {
        console.warn('[FlowLayerManager] worker error:', err);
      };
    } catch (e) {
      console.warn('[FlowLayerManager] Web Worker unavailable:', e);
      this._worker = null;
    }

    this._pendingResolve = null;
    this.setActiveMode('individual');
  }

  get meta() {
    return this._meta;
  }

  setActiveMode(effectiveMode) {
    this.mode = effectiveMode;
    this.streamsGroup.visible = effectiveMode === 'streams';
    this.corridorsGroup.visible = effectiveMode === 'corridors';
    this.fieldGroup.visible = effectiveMode === 'flow_field';
    this._updateDrawCallStats();
  }

  setAltExag(altExag) {
    this.altExag = altExag;
    if (this._streamMesh) this._streamMesh.material.uniforms.uAltExag.value = altExag;
    if (this._corridorEnvMesh) this._corridorEnvMesh.material.uniforms.uAltExag.value = altExag;
    if (this._corridorCoreMesh) this._corridorCoreMesh.material.uniforms.uAltExag.value = altExag;
    if (this._arrowMesh && this._arrowData) {
      this._updateArrowInstances();
    }
  }

  setIntensity(intensity) {
    this.intensity = intensity;
    if (this._streamMesh) this._streamMesh.material.uniforms.uIntensity.value = intensity;
    if (this._corridorEnvMesh) this._corridorEnvMesh.material.uniforms.uIntensity.value = intensity;
    if (this._corridorCoreMesh) this._corridorCoreMesh.material.uniforms.uIntensity.value = intensity;
  }

  tick(dtSec, playing) {
    if (playing && this.streamsGroup.visible && this._streamMesh) {
      this.animTime += dtSec;
      this._streamMesh.material.uniforms.uTime.value = this.animTime;
    }
  }

  /**
   * Fetch and build multiresolution flow geometry for the given geographic anchor & UTC window.
   */
  async loadFlow({ lat, lon, altM, radiusKm, startIso, endIso, h3Res = null, minAltFt = null, maxAltFt = null, force = false }) {
    const key = `${lat.toFixed(4)}_${lon.toFixed(4)}_${radiusKm}_${startIso}_${endIso}_${h3Res ?? 'auto'}_${minAltFt ?? ''}_${maxAltFt ?? ''}`;
    if (!force && key === this._lastKey && this._meta) {
      return this._meta;
    }

    if (this._abort) {
      this._abort.abort();
    }
    this._abort = new AbortController();
    const signal = this._abort.signal;

    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      radius_km: String(radiusKm),
      start: startIso,
      end: endIso,
    });
    if (h3Res != null) params.set('h3_res', String(h3Res));
    if (minAltFt != null) params.set('min_alt_ft', String(minAltFt));
    if (maxAltFt != null) params.set('max_alt_ft', String(maxAltFt));

    const tFetch = performance.now();
    const resp = await fetch(`/api/v1/flow.bin?${params.toString()}`, { signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} loading flow field`);
    }
    const buf = await resp.arrayBuffer();
    if (signal.aborted) return null;

    this.stats.fetchMs = performance.now() - tFetch;
    this.stats.payloadBytes = buf.byteLength;
    this._lastKey = key;

    const jobId = ++this._jobSeq;
    this._activeJobId = jobId;

    if (!this._worker) {
      throw new Error('Flow Web Worker not initialized');
    }

    return new Promise((resolve, reject) => {
      this._pendingResolve = { jobId, resolve, reject };
      this._worker.postMessage(
        {
          type: 'build',
          jobId,
          buffer: buf,
          originLat: lat,
          originLon: lon,
          originAltM: altM || 0,
        },
        [buf]
      );
    });
  }

  _onWorkerMessage(msg) {
    if (!msg || msg.jobId !== this._activeJobId) {
      // Stale superseded worker result — discard safely.
      return;
    }
    const pending = this._pendingResolve;
    this._pendingResolve = null;

    if (msg.type === 'error') {
      if (pending) pending.reject(new Error(msg.error));
      return;
    }

    const tCommit = performance.now();
    this._disposeMeshes();
    this._meta = msg.meta;
    this.stats.prepMs = msg.prepMs || 0;

    // 1. Aggregated Streams mesh
    if (msg.streamGeom && msg.streamGeom.vertexCount > 0) {
      this._streamMesh = this._createRibbonMesh(msg.streamGeom, {
        isCorridor: false,
        isCore: false,
      });
      this.streamsGroup.add(this._streamMesh);
    }

    // 2. Traffic Corridors (wide envelope + bright core)
    if (msg.corridorEnvGeom && msg.corridorEnvGeom.vertexCount > 0) {
      this._corridorEnvMesh = this._createRibbonMesh(msg.corridorEnvGeom, {
        isCorridor: true,
        isCore: false,
      });
      this.corridorsGroup.add(this._corridorEnvMesh);
    }
    if (msg.corridorCoreGeom && msg.corridorCoreGeom.vertexCount > 0) {
      this._corridorCoreMesh = this._createRibbonMesh(msg.corridorCoreGeom, {
        isCorridor: true,
        isCore: true,
      });
      this.corridorsGroup.add(this._corridorCoreMesh);
    }

    // 3. 3D Vector Flow Field (single InstancedMesh)
    this._arrowData = msg.arrows;
    if (msg.arrows && msg.arrows.count > 0) {
      const THREE = this.THREE;
      const geo = createArrowGeometry(THREE);
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.90,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const inst = new THREE.InstancedMesh(geo, mat, msg.arrows.count);
      inst.frustumCulled = false;
      this._arrowMesh = inst;
      this._updateArrowInstances();
      this.fieldGroup.add(inst);
    }

    this.stats.commitMs = performance.now() - tCommit;
    this._updateDrawCallStats();
    if (pending) pending.resolve(this._meta);
  }

  _createRibbonMesh(g, { isCorridor, isCore }) {
    const THREE = this.THREE;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
    geo.setAttribute('aSurfaceY', new THREE.BufferAttribute(g.surfaceY, 1));
    geo.setAttribute('aColor', new THREE.BufferAttribute(g.colors, 3));
    geo.setAttribute('aUv', new THREE.BufferAttribute(g.uvs, 2));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(g.alphas, 1));
    geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
    geo.computeBoundingSphere();

    const mat = new THREE.ShaderMaterial({
      vertexShader: STREAM_VERT,
      fragmentShader: isCorridor ? CORRIDOR_FRAG : STREAM_FRAG,
      uniforms: {
        uAltExag: { value: this.altExag },
        uIntensity: { value: this.intensity },
        uTime: { value: this.animTime },
        uFlowSpeed: { value: 0.45 },
        uAnimate: { value: isCorridor ? 0.0 : 1.0 },
        uIsCore: { value: isCore ? 1.0 : 0.0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = isCore ? 4 : 2;
    return mesh;
  }

  _updateArrowInstances() {
    const inst = this._arrowMesh;
    const a = this._arrowData;
    if (!inst || !a || a.count === 0) return;
    const THREE = this.THREE;
    const dummy = new THREE.Object3D();
    const target = new THREE.Vector3();
    const col = new THREE.Color();
    const exag = this.altExag;

    for (let i = 0; i < a.count; i++) {
      const px = a.pos[i * 3];
      const py = a.surfY[i] + a.pos[i * 3 + 1] * exag;
      const pz = a.pos[i * 3 + 2];
      dummy.position.set(px, py, pz);

      const dx = a.dir[i * 3];
      const dy = a.dir[i * 3 + 1];
      const dz = a.dir[i * 3 + 2];
      target.set(px + dx, py + dy, pz + dz);
      dummy.lookAt(target);
      const s = a.scale[i];
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);

      const fade = a.alpha[i];
      col.setRGB(a.color[i * 3] * fade, a.color[i * 3 + 1] * fade, a.color[i * 3 + 2] * fade);
      inst.setColorAt(i, col);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  }

  _updateDrawCallStats() {
    let drawCalls = 0;
    let vertexCount = 0;
    let gpuMemBytes = 0;
    if (this.streamsGroup.visible && this._streamMesh) {
      drawCalls += 1;
      const v = this._streamMesh.geometry.attributes.position.count;
      vertexCount += v;
      gpuMemBytes += v * 40 + (this._streamMesh.geometry.index?.count || 0) * 4;
    }
    if (this.corridorsGroup.visible) {
      for (const m of [this._corridorEnvMesh, this._corridorCoreMesh]) {
        if (!m) continue;
        drawCalls += 1;
        const v = m.geometry.attributes.position.count;
        vertexCount += v;
        gpuMemBytes += v * 40 + (m.geometry.index?.count || 0) * 4;
      }
    }
    if (this.fieldGroup.visible && this._arrowMesh && this._arrowData) {
      drawCalls += 1;
      vertexCount += this._arrowData.count * 27;
      gpuMemBytes += this._arrowData.count * (64 + 12);
    }
    this.stats.drawCalls = drawCalls;
    this.stats.vertexCount = vertexCount;
    this.stats.arrowCount = this._arrowData ? this._arrowData.count : 0;
    this.stats.gpuMemBytes = gpuMemBytes;
  }

  _disposeMeshes() {
    for (const [grp, key] of [
      [this.streamsGroup, '_streamMesh'],
      [this.corridorsGroup, '_corridorEnvMesh'],
      [this.corridorsGroup, '_corridorCoreMesh'],
      [this.fieldGroup, '_arrowMesh'],
    ]) {
      if (this[key]) {
        grp.remove(this[key]);
        this[key].geometry?.dispose();
        this[key].material?.dispose();
        this[key] = null;
      }
    }
  }

  dispose() {
    if (this._abort) this._abort.abort();
    this._disposeMeshes();
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
  }
}
