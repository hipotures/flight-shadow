// Custom GLSL shaders for FlightShadow's luminous airport fountain effect.
// Designed for batched GPU BufferGeometry with AdditiveBlending and zero per-frame rebuilds.

export const TRAIL_VERTEX_SHADER = /* glsl */ `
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

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;

  void main() {
    vec3 p = position;
    p.y *= uVerticalScale;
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
  uniform int uColorMode; // 0 = Fountain Flow, 1 = Altitude, 2 = Age

  varying float vTimeSec;
  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;
  varying float vDimmed;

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
      // Gentle altitude warmth near airport even when vrate is missing/level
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
    // Inspired by KORD reference: low warm red-orange -> amber -> emerald-cyan -> cobalt-violet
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

  void main() {
    float fade = 1.0;
    float freshness = 0.5;

    if (uStaticMode < 0.5) {
      float age = uPlayheadSec - vTimeSec;
      // Strict replay invariant: never render future observations or expired trails
      if (age < 0.0 || age > uExposureSec) {
        discard;
      }
      freshness = clamp(1.0 - (age / max(uExposureSec, 1.0)), 0.0, 1.0);
      fade = pow(freshness, uGamma);
    } else {
      freshness = 0.55;
      fade = 0.85;
    }

    vec3 color;
    if (uColorMode == 0) {
      color = paletteFlow(vAltFt, vVrate, vGround, freshness);
    } else if (uColorMode == 1) {
      color = paletteAltitude(vAltFt, vGround);
    } else {
      color = paletteAge(freshness);
    }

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

export const HEAD_VERTEX_SHADER = /* glsl */ `
  attribute float aAltFt;
  attribute float aVrate;
  attribute float aGround;
  attribute float aSelected;

  uniform float uVerticalScale;
  uniform float uPointSize;
  uniform float uPixelRatio;

  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;

  void main() {
    vec3 p = position;
    p.y *= uVerticalScale;
    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPos;

    float dist = max(-mvPos.z, 1.0);
    float size = (uPointSize * uPixelRatio * 48.0) / dist;
    if (aSelected > 0.5) size *= 1.8;
    gl_PointSize = clamp(size, 3.0, 38.0);

    vAltFt = aAltFt;
    vVrate = aVrate;
    vGround = aGround;
    vSelected = aSelected;
  }
`;

export const HEAD_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  varying float vAltFt;
  varying float vVrate;
  varying float vGround;
  varying float vSelected;

  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float r = length(uv);
    if (r > 0.5) discard;

    // Soft radial halo + crisp luminous droplet core
    float core = exp(-r * r * 36.0);
    float halo = exp(-r * r * 10.0) * 0.55;

    vec3 tint = vec3(0.55, 0.84, 1.0);
    if (vGround > 0.5 && vGround < 1.5) {
      tint = vec3(1.0, 0.82, 0.45);
    } else if (vVrate > 120.0) {
      tint = vec3(1.0, 0.72, 0.30);
    } else if (vVrate < -120.0) {
      tint = vec3(0.28, 0.94, 1.0);
    }
    if (vSelected > 0.5) {
      tint = vec3(1.0, 0.98, 0.85);
    }

    vec3 col = mix(tint, vec3(1.0), core * 0.85);
    float alpha = clamp(core + halo, 0.0, 1.0);
    gl_FragColor = vec4(col, alpha);
  }
`;

export const ROUTE_VERTEX_SHADER = /* glsl */ `
  uniform float uVerticalScale;
  void main() {
    vec3 p = position;
    p.y *= uVerticalScale;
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
