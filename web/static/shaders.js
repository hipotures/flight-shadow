// Custom GLSL shaders for FlightShadow's luminous airport fountain effect.
// Designed for batched GPU BufferGeometry with AdditiveBlending and zero per-frame rebuilds.
// M3.1: Separates WGS84 curved-Earth surface elevation (aSurfaceY) from relative altitude (position.y)
// so vertical exaggeration lifts aircraft above the curved surface without pushing trajectories underground.

const PALETTE_GLSL = /* glsl */ `
  vec3 paletteFlow(float altFt, float vrate, float ground, float freshness) {
    // Ground / runway surface: warm amber-white
    if (ground > 0.5 && ground < 1.5) {
      return vec3(1.0, 0.78, 0.45);
    }
    // Climbing / departures: warm sunlit amber-gold -> coral-orange fountain jets
    vec3 climbLow  = vec3(1.00, 0.52, 0.16);
    vec3 climbHigh = vec3(1.00, 0.84, 0.36);
    // Descending / arrivals: electric cyan -> ice-blue converging streams
    vec3 descLow   = vec3(0.18, 0.92, 1.00);
    vec3 descHigh  = vec3(0.44, 0.54, 1.00);
    // Level / transit cruise: deep sapphire-violet river
    vec3 cruise    = vec3(0.30, 0.52, 0.96);

    float altNorm = clamp(altFt / 38000.0, 0.0, 1.0);
    vec3 col = cruise;

    if (vrate > 120.0) {
      float t = clamp((vrate - 120.0) / 1400.0, 0.0, 1.0);
      vec3 climbCol = mix(climbLow, climbHigh, altNorm);
      col = mix(cruise, climbCol, smoothstep(0.0, 1.0, t));
    } else if (vrate < -120.0) {
      float t = clamp((-vrate - 120.0) / 1400.0, 0.0, 1.0);
      vec3 descCol = mix(descLow, descHigh, altNorm);
      col = mix(cruise, descCol, smoothstep(0.0, 1.0, t));
    } else {
      col = mix(vec3(0.32, 0.78, 0.88), cruise, smoothstep(0.0, 0.45, altNorm));
    }

    // Subtle hot white-gold sheen right behind the moving aircraft head
    col = mix(col, vec3(1.0, 0.97, 0.90), pow(freshness, 6.0) * 0.55);
    return col;
  }

  vec3 paletteAltitude(float altFt, float ground) {
    if (ground > 0.5 && ground < 1.5) {
      return vec3(1.0, 0.36, 0.18);
    }
    float t = clamp(altFt / 40000.0, 0.0, 1.0);
    vec3 c0 = vec3(1.00, 0.30, 0.16);
    vec3 c1 = vec3(1.00, 0.82, 0.22);
    vec3 c2 = vec3(0.18, 0.92, 0.72);
    vec3 c3 = vec3(0.24, 0.58, 1.00);
    vec3 c4 = vec3(0.68, 0.30, 1.00);
    if (t < 0.25) return mix(c0, c1, t / 0.25);
    if (t < 0.50) return mix(c1, c2, (t - 0.25) / 0.25);
    if (t < 0.75) return mix(c2, c3, (t - 0.50) / 0.25);
    return mix(c3, c4, (t - 0.75) / 0.25);
  }

  vec3 paletteAge(float freshness) {
    vec3 oldCol = vec3(0.16, 0.28, 0.78);
    vec3 midCol = vec3(0.18, 0.84, 1.00);
    vec3 hotCol = vec3(1.00, 0.86, 0.48);
    if (freshness < 0.65) {
      return mix(oldCol, midCol, freshness / 0.65);
    }
    return mix(midCol, hotCol, (freshness - 0.65) / 0.35);
  }

  vec3 evalPalette(int mode, float altFt, float vrate, float ground, float freshness) {
    if (mode == 0) return paletteFlow(altFt, vrate, ground, freshness);
    if (mode == 1) return paletteAltitude(altFt, ground);
    return paletteAge(freshness);
  }
`;

// ---------------------------------------------------------------------------
// 1. Fine Lines (lightweight 1px GPU LineSegments baseline)
// ---------------------------------------------------------------------------
export const TRAIL_VERTEX_SHADER = /* glsl */ `
  attribute float aSurfaceY;
  attribute float aTimeSec;
  attribute float aAltFt;
  attribute float aVrate;
  attribute float aGround;
  attribute float aSegIdx;

  uniform float uVerticalScale;
  uniform float uSelectedSeg;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;

  void main() {
    vec3 p = vec3(position.x, aSurfaceY + position.y * uVerticalScale, position.z);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);

    vTimeSec = aTimeSec;
    vAltFt = aAltFt;
    vVrate = aVrate;
    vGround = aGround;

    if (uSelectedSeg >= 0.0) {
      float isSel = step(abs(aSegIdx - uSelectedSeg), 0.25);
      vSelected = isSel;
      vDimmed = 1.0 - isSel;
    } else {
      vSelected = 0.0;
      vDimmed = 0.0;
    }
  }
`;

export const TRAIL_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform float uPlayheadSec;
  uniform float uExposureSec;
  uniform float uGamma;
  uniform float uStaticMode;
  uniform float uBaseOpacity;
  uniform int uColorMode;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;

  ${PALETTE_GLSL}

  void main() {
    float fade = 1.0;
    float freshness = 0.5;

    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - vTimeSec;
      if (age < 0.0 || age > uExposureSec) discard;
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
      fade = pow(freshness, uGamma);
    } else {
      freshness = 0.55;
      fade = 0.85;
    }

    vec3 color = evalPalette(uColorMode, vAltFt, vVrate, vGround, freshness);
    float alpha = uBaseOpacity * fade;

    if (vSelected > 0.5) {
      color = mix(color, vec3(1.0, 0.96, 0.82), 0.45);
      alpha = max(alpha * 2.8, 0.85 * fade);
    } else if (vDimmed > 0.5) {
      alpha *= 0.22;
    }

    if (alpha < 0.003) discard;
    gl_FragColor = vec4(color, alpha);
  }
`;

// ---------------------------------------------------------------------------
// 2. Luminous Ribbons & Flowing Streams (camera-facing billboarded ribbon quads)
// ---------------------------------------------------------------------------
export const RIBBON_VERTEX_SHADER = /* glsl */ `
  attribute float aSurfaceY;
  attribute vec3 aTangent;
  attribute float aSide;
  attribute float aTimeSec;
  attribute float aAltFt;
  attribute float aVrate;
  attribute float aGround;
  attribute float aSegIdx;
  attribute float aArcKm;

  uniform float uVerticalScale;
  uniform float uPlayheadSec;
  uniform float uExposureSec;
  uniform float uStaticMode;
  uniform float uSelectedSeg;
  uniform float uTrailWidth;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;
  varying float vCross;
  varying float vArcKm;

  void main() {
    vec3 p = vec3(position.x, aSurfaceY + position.y * uVerticalScale, position.z);
    vec3 tangLocal = vec3(aTangent.x, aTangent.y * uVerticalScale, aTangent.z);
    float tLen = length(tangLocal);
    tangLocal = tLen > 1e-6 ? (tangLocal / tLen) : vec3(0.0, 0.0, -1.0);

    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    vec3 mvTang = normalize((modelViewMatrix * vec4(tangLocal, 0.0)).xyz + vec3(1e-6, 0.0, 0.0));
    vec3 viewDir = normalize(-mvPos.xyz + vec3(0.0, 0.0, 1e-6));
    vec3 sideDir = cross(mvTang, viewDir);
    float sLen = length(sideDir);
    sideDir = sLen > 1e-4 ? (sideDir / sLen) : vec3(1.0, 0.0, 0.0);

    float isSel = 0.0;
    float isDim = 0.0;
    if (uSelectedSeg >= 0.0) {
      isSel = step(abs(aSegIdx - uSelectedSeg), 0.25);
      isDim = 1.0 - isSel;
    }

    // Age-modulated ribbon tapering: fresh heads are fuller, older tails gently taper
    float freshness = 0.6;
    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - aTimeSec;
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
    }

    // World uniform scale (1.0 on desktop km-space, ~0.035 in VR room-scale)
    float worldScale = length(vec3(modelViewMatrix[0].xyz));
    float widthKm = uTrailWidth * (0.45 + 0.55 * pow(freshness, 0.65));
    if (isSel > 0.5) widthKm *= 2.1;
    else if (isDim > 0.5) widthKm *= 0.72;

    // Slight distance-aware floor so ribbons never alias below sub-pixel width
    float dist = max(-mvPos.z, 0.05);
    float halfWidthView = max(widthKm * worldScale * 0.5, dist * 0.0012);

    mvPos.xyz += sideDir * (aSide * halfWidthView);
    gl_Position = projectionMatrix * mvPos;

    vTimeSec = aTimeSec;
    vAltFt = aAltFt;
    vVrate = aVrate;
    vGround = aGround;
    vSelected = isSel;
    vDimmed = isDim;
    vCross = aSide;
    vArcKm = aArcKm;
  }
`;

export const RIBBON_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform float uPlayheadSec;
  uniform float uExposureSec;
  uniform float uGamma;
  uniform float uStaticMode;
  uniform float uBaseOpacity;
  uniform int uColorMode;
  uniform float uStreamMode; // 0.0 = Luminous Ribbons, 1.0 = Flowing Streams
  uniform float uAnimTime;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;
  varying float vCross;
  varying float vArcKm;

  ${PALETTE_GLSL}

  void main() {
    float fade = 1.0;
    float freshness = 0.55;

    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - vTimeSec;
      if (age < 0.0 || age > uExposureSec) discard;
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
      fade = pow(freshness, uGamma);
    } else {
      freshness = 0.55;
      fade = 0.85;
    }

    // Soft feathered Gaussian cross-section + crisp luminous filament core
    float c2 = vCross * vCross;
    float sheath = exp(-c2 * 4.2);
    float core = exp(-c2 * 22.0);
    float profile = sheath * 0.62 + core * 0.58;

    vec3 color = evalPalette(uColorMode, vAltFt, vVrate, vGround, freshness);
    color = mix(color, vec3(1.0, 0.98, 0.94), core * 0.35);

    // Flowing Streams: animated directional light droplets traveling along the recorded flight path
    float streamBoost = 1.0;
    if (uStreamMode > 0.5) {
      float phase1 = fract(vArcKm * 0.24 - uAnimTime * 0.95);
      float pulse1 = smoothstep(0.0, 0.08, phase1) * exp(-phase1 * 4.8);
      float phase2 = fract(vArcKm * 0.55 - uAnimTime * 1.55 + 0.37);
      float pulse2 = smoothstep(0.0, 0.10, phase2) * exp(-phase2 * 6.0) * 0.55;
      float pulse = clamp(pulse1 + pulse2, 0.0, 1.35);
      streamBoost = 0.34 + pulse * 1.65;
      color = mix(color, vec3(1.0, 0.97, 0.90), clamp(pulse * 0.48, 0.0, 0.6));
    }

    float alpha = uBaseOpacity * 0.72 * fade * profile * streamBoost;

    if (vSelected > 0.5) {
      color = mix(color, vec3(1.0, 0.96, 0.82), 0.45);
      alpha = max(alpha * 2.4, 0.82 * profile * fade);
    } else if (vDimmed > 0.5) {
      alpha *= 0.20;
    }

    if (alpha < 0.003) discard;
    gl_FragColor = vec4(color, min(alpha, 0.95));
  }
`;

// ---------------------------------------------------------------------------
// 3. Spatial Tubes (3-sided batched 3D prism geometry with cylindrical shading)
// ---------------------------------------------------------------------------
export const TUBE_VERTEX_SHADER = /* glsl */ `
  attribute float aSurfaceY;
  attribute vec3 aRadial;
  attribute float aTimeSec;
  attribute float aAltFt;
  attribute float aVrate;
  attribute float aGround;
  attribute float aSegIdx;

  uniform float uVerticalScale;
  uniform float uPlayheadSec;
  uniform float uExposureSec;
  uniform float uStaticMode;
  uniform float uSelectedSeg;
  uniform float uTrailWidth;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;
  varying vec3 vViewNormal;
  varying vec3 vViewDir;

  void main() {
    float isSel = 0.0;
    float isDim = 0.0;
    if (uSelectedSeg >= 0.0) {
      isSel = step(abs(aSegIdx - uSelectedSeg), 0.25);
      isDim = 1.0 - isSel;
    }

    float freshness = 0.6;
    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - aTimeSec;
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
    }

    float radiusKm = uTrailWidth * 0.42 * (0.45 + 0.55 * pow(freshness, 0.65));
    if (isSel > 0.5) radiusKm *= 2.0;
    else if (isDim > 0.5) radiusKm *= 0.7;

    vec3 center = vec3(position.x, aSurfaceY + position.y * uVerticalScale, position.z);
    vec3 p = center + aRadial * radiusKm;
    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPos;

    vViewNormal = normalize((modelViewMatrix * vec4(aRadial, 0.0)).xyz);
    vViewDir = normalize(-mvPos.xyz);
    vTimeSec = aTimeSec;
    vAltFt = aAltFt;
    vVrate = aVrate;
    vGround = aGround;
    vSelected = isSel;
    vDimmed = isDim;
  }
`;

export const TUBE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform float uPlayheadSec;
  uniform float uExposureSec;
  uniform float uGamma;
  uniform float uStaticMode;
  uniform float uBaseOpacity;
  uniform int uColorMode;

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;
  varying vec3 vViewNormal;
  varying vec3 vViewDir;

  ${PALETTE_GLSL}

  void main() {
    float fade = 1.0;
    float freshness = 0.55;

    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - vTimeSec;
      if (age < 0.0 || age > uExposureSec) discard;
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
      fade = pow(freshness, uGamma);
    } else {
      freshness = 0.55;
      fade = 0.85;
    }

    // M3.4 Volumetric 3D cylindrical shading: directional key light + specular ridge + Fresnel rim
    vec3 N = normalize(vViewNormal);
    vec3 V = normalize(vViewDir);
    float ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
    vec3 L = normalize(vec3(0.32, 0.78, 0.54));
    vec3 H = normalize(L + V);
    float diff = 0.42 + 0.58 * max(dot(N, L), 0.0);
    float spec = pow(max(dot(N, H), 0.0), 20.0) * 0.65;
    float rim = pow(1.0 - ndv, 2.3) * 0.48;
    float core = pow(ndv, 1.15) * 0.62;
    float volume = clamp(core * diff + rim + spec * 0.5, 0.08, 1.35);

    vec3 baseCol = evalPalette(uColorMode, vAltFt, vVrate, vGround, freshness);
    vec3 shadedCol = baseCol * (0.58 + 0.55 * diff) + vec3(0.95, 0.98, 1.0) * (spec + rim * 0.25);

    float alpha = uBaseOpacity * 0.62 * fade * volume;
    if (vSelected > 0.5) {
      shadedCol = mix(shadedCol, vec3(1.0, 0.96, 0.84), 0.42);
      alpha = max(alpha * 2.4, 0.84 * volume * fade);
    } else if (vDimmed > 0.5) {
      alpha *= 0.18;
    }

    if (alpha < 0.003) discard;
    gl_FragColor = vec4(shadedCol, min(alpha, 0.95));
  }
`;

// ---------------------------------------------------------------------------
// 4. Directional Luminous Aircraft Comet Markers (single batched quad mesh)
// ---------------------------------------------------------------------------
export const HEAD_VERTEX_SHADER = /* glsl */ `
  attribute float aSurfaceY;
  attribute vec3 aDir;
  attribute vec2 aCorner; // x in [-1.0 (tail), +0.35 (nose)], y in [-0.5, +0.5]
  attribute float aAltFt;
  attribute float aVrate;
  attribute float aGround;
  attribute float aSelected;

  uniform float uVerticalScale;
  uniform float uMarkerScale;

  varying vec2 vUv;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;

  void main() {
    vec3 p = vec3(position.x, aSurfaceY + position.y * uVerticalScale, position.z);
    vec3 dirLocal = vec3(aDir.x, aDir.y * uVerticalScale, aDir.z);
    float dLen = length(dirLocal);
    dirLocal = dLen > 1e-5 ? (dirLocal / dLen) : vec3(0.0, 0.0, -1.0);

    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    vec3 mvDir = normalize((modelViewMatrix * vec4(dirLocal, 0.0)).xyz + vec3(1e-6, 0.0, 0.0));
    vec3 viewDir = normalize(-mvPos.xyz + vec3(0.0, 0.0, 1e-6));
    vec3 sideDir = cross(mvDir, viewDir);
    float sLen = length(sideDir);
    sideDir = sLen > 1e-4 ? (sideDir / sLen) : vec3(1.0, 0.0, 0.0);

    // Distance-compensated marker size so darts remain crisp in VR and visible on desktop
    float worldScale = length(vec3(modelViewMatrix[0].xyz));
    float dist = max(-mvPos.z, 0.1);
    float baseLen = max(uMarkerScale * worldScale, dist * 0.022);
    if (aSelected > 0.5) baseLen *= 1.65;

    float lenAlong = baseLen * 1.45;
    float widthAcross = baseLen * 0.52;

    mvPos.xyz += mvDir * (aCorner.x * lenAlong) + sideDir * (aCorner.y * widthAcross);
    gl_Position = projectionMatrix * mvPos;

    vUv = aCorner;
    vAltFt = aAltFt;
    vVrate = aVrate;
    vGround = aGround;
    vSelected = aSelected;
  }
`;

export const HEAD_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform float uAnimTime;

  varying vec2 vUv; // x in [-1.0, +0.35], y in [-0.5, +0.5]
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;

  void main() {
    // Normalize along-axis: 0 at tip (+0.35), 1 at tail end (-1.0)
    float t = clamp((0.35 - vUv.x) / 1.35, 0.0, 1.0);
    if (vUv.x > 0.35 || vUv.x < -1.0) discard;

    // Tapered dart envelope: sharp nose broadening near head, tapering smoothly into wake tail
    float envelope = smoothstep(0.0, 0.14, t) * (1.0 - smoothstep(0.14, 1.0, t) * 0.85);
    float halfW = max(0.02, envelope * 0.44);
    float crossNorm = abs(vUv.y) / halfW;
    if (crossNorm > 1.8) discard;

    // Crisp luminous dart head + tapered directional comet tail
    float headDist = length(vec2((vUv.x - 0.10) * 2.4, vUv.y * 3.8));
    float headCore = exp(-headDist * headDist * 5.2);
    float wake = exp(-crossNorm * crossNorm * 3.6) * pow(1.0 - t, 1.55) * 0.78;
    float pulse = 0.90 + 0.10 * sin(uAnimTime * 5.0 + vAltFt * 0.01);

    vec3 tint = vec3(0.45, 0.82, 1.0);
    if (vGround > 0.5 && vGround < 1.5) {
      tint = vec3(1.0, 0.82, 0.45);
    } else if (vVrate > 120.0) {
      tint = vec3(1.0, 0.68, 0.24);
    } else if (vVrate < -120.0) {
      tint = vec3(0.22, 0.94, 1.0);
    }
    if (vSelected > 0.5) {
      tint = vec3(1.0, 0.97, 0.78);
    }

    vec3 col = mix(tint, vec3(1.0, 0.99, 0.96), clamp(headCore * 0.92, 0.0, 1.0));
    float alpha = clamp((headCore * 1.1 + wake) * pulse, 0.0, 1.0);
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

// ---------------------------------------------------------------------------
// 5. Full Selected Route Highlight
// ---------------------------------------------------------------------------
export const ROUTE_VERTEX_SHADER = /* glsl */ `
  attribute float aSurfaceY;
  uniform float uVerticalScale;
  void main() {
    vec3 p = vec3(position.x, aSurfaceY + position.y * uVerticalScale, position.z);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

export const ROUTE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    gl_FragColor = vec4(uColor, uOpacity);
  }
`;
