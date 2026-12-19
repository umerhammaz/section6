import { UNIVERSE_MAX_TEX_DIM, FLARE_SHAPES, clamp, smoothstep } from './config.js';
import { ctx, state, pool, cam, pointer, universeState } from './state.js';

const HERO_STAR_COUNT = 140;
const FALLBACK_STAR_COUNT = 220;
const FALLBACK_MAX_DIM = 1440;
const MAX_METEORS = 24;
const MAX_BURST_QUEUE = 6;
const MAX_SPAWNS_PER_FRAME = 2;
const TAU = Math.PI * 2;
const DEG_TO_RAD = Math.PI / 180;
const RADIANT_ANGLE = 0.42;
const FLARE_BASE_SCALE = 0.22;
const CROWN_HALF_ARC = 1.85;
const MAX_METEOR_TAIL_FRAC = 0.34;
const FLARE_SHAPE_INDEX = Object.fromEntries(FLARE_SHAPES.map((k, i) => [k, i]));
const GHOST_SPECS = [
  { t: 0.48, radius: 0.14, gain: 0.065, ring: false },
  { t: -0.42, radius: 0.20, gain: 0.060, ring: false },
  { t: -0.88, radius: 0.34, gain: 0.055, ring: true },
  { t: -1.38, radius: 0.09, gain: 0.075, ring: false }
];

const VS_SRC = `#version 300 es
  out vec2 vUv;
  void main() {
    vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    vUv = pos * 0.5 + 0.5;
    gl_Position = vec4(pos, 0.0, 1.0);
  }
`;

const FS_SRC = `#version 300 es
  precision highp float;
  in vec2 vUv;
  out vec4 fragColor;

  uniform vec2  uRes;
  uniform float uTime;
  uniform vec2  uDrift;
  uniform vec2  uOffset;
  uniform float uZoom;
  uniform float uAngle;
  uniform float uMilkyWay;
  uniform float uDensity;
  uniform float uTwinkle;
  uniform int   uFlareShape;
  uniform vec2  uFlarePos;
  uniform vec2  uFlareAxis;
  uniform vec4  uFlareParams;
  uniform vec4  uFlareOptics;
  uniform vec4  uFlareGeo;
  uniform vec4  uStreakGeo;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  vec2 hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p = rot * p * 2.04 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }

  // Rare, faint deep-sky spiral galaxies contained inside each cell
  float galaxyLayer(vec2 p) {
    vec2 sp = p * 0.72;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    if (hash21(id + 83.3) < 0.95) return 0.0;
    vec2 h = hash22(id + 41.7);
    vec2 c = 0.32 + 0.36 * h;
    float ang = hash21(id + 12.4) * 6.28318;
    float ca = cos(ang);
    float sa = sin(ang);
    vec2 d = f - c;
    vec2 rd = vec2(ca * d.x - sa * d.y, sa * d.x + ca * d.y);
    float tilt = 0.28 + 0.38 * hash21(id + 55.1);
    vec2 gd = vec2(rd.x, rd.y / tilt);
    float r = max(length(gd), 0.0005);
    float safeX = abs(gd.x) < 0.0001 ? 0.0001 : gd.x;
    float spiral = 0.5 + 0.5 * sin(2.0 * atan(gd.y, safeX) + 5.6 * log(r + 0.03) + h.x * 6.28318);
    float arm = smoothstep(0.015, 0.075, r) * exp(-r * 17.0) * pow(max(spiral, 0.0), 1.9);
    float disk = exp(-r * 24.0);
    float nuc = exp(-r * 58.0);
    return arm * 0.11 + disk * 0.04 + nuc * 0.16;
  }

  // Pixel-size-locked pinpoint star layer with restrained scintillation
  float starLayer(vec2 p, float scale, float thresh, float bandBoost, float twGain, float haloGain, float sizeBias) {
    vec2 sp = p * scale;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    vec2 h = hash22(id);
    vec2 center = 0.22 + 0.56 * h;
    float presence = hash21(id + 19.31);
    float effThresh = clamp(thresh - bandBoost, 0.08, 0.995);
    if (presence < effThresh) return 0.0;

    float d = length(f - center);
    float mag = clamp((presence - effThresh) / max(1.0 - effThresh, 0.001), 0.0, 1.0);
    float magPow = pow(max(mag, 0.0), 1.85);

    float cellPx = (uRes.y * max(uZoom, 0.5)) / scale;
    float onePx = 1.0 / max(cellPx, 1.0);
    float coreR = onePx * (sizeBias + 0.55 * magPow);
    float core = exp(-(d * d) / max(coreR * coreR, 0.00001));
    float halo = haloGain > 0.0 ? exp(-d / max(onePx * (2.2 + 3.2 * magPow), 0.0001)) * haloGain * magPow : 0.0;

    float cellFade = 1.0 - smoothstep(0.16, 0.23, d);
    float freq = 0.75 + h.x * 2.4;
    float ph = h.y * 6.28318;
    float twWave = 0.65 * sin(uTime * freq + ph) + 0.35 * sin(uTime * freq * 1.91 + ph * 1.4);
    float tw = 1.0 + twGain * 0.13 * twWave;
    return (core * (0.28 + 0.92 * magPow) + halo) * cellFade * clamp(tw, 0.65, 1.25);
  }

  float taperedSpike(vec2 ds, float spikeAng, float rBase, float rLen, float wBase, float softT, float shim) {
    vec2 dir = vec2(sin(spikeAng), cos(spikeAng));
    float along = dot(ds, dir);
    if (along <= rBase * 0.25) return 0.0;
    float perp = abs(ds.x * dir.y - ds.y * dir.x);
    float t = clamp((along - rBase) / max(rLen, 0.01), 0.0, 1.0);
    float radEnv = smoothstep(rBase * 0.35, rBase * 1.15, along) * pow(max(1.0 - t, 0.0), mix(1.45, 1.10, softT));
    float w = max(wBase * mix(1.0, mix(0.06, 0.16, softT), pow(t, 0.85)), 0.0008);
    float q = perp / w;
    float beam = exp(-q * q * mix(2.2, 1.35, softT)) + 0.28 * exp(-q * mix(1.6, 1.0, softT));
    return beam * radEnv * (1.0 + shim);
  }

  float evalCenterFlare(vec2 uv) {
    float intensity = uFlareParams.x * uFlareParams.w;
    if (intensity <= 0.002) return 0.0;

    float sz = max(uFlareParams.y, 0.02);
    float softT = clamp((uFlareParams.z - 0.2) / 1.8, 0.0, 1.0);
    float spread = max(uFlareGeo.x, 0.2);
    float rays = clamp(floor(uFlareGeo.y + 0.5), 3.0, 15.0);
    float shimPhase = uStreakGeo.z;
    float shimGain = min(uStreakGeo.w, 1.6) * 0.08;

    vec2 d = uv - uFlarePos;
    float r = length(d);

    float coreR = sz * mix(0.06, 0.16, softT);
    float midR = sz * mix(0.24, 0.52, softT);
    float veilR = sz * mix(0.68, 1.42, softT);
    float rc = r / max(coreR, 0.001);
    float rm = r / max(midR, 0.001);

    float core = (1.0 / pow(1.0 + rc * rc, mix(2.2, 1.55, softT))) * mix(1.35, 0.85, softT);
    float midBloom = (1.0 / pow(1.0 + rm * rm, mix(1.75, 1.35, softT))) * mix(0.42, 0.52, softT);
    float veil = exp(-r / max(veilR, 0.001)) * mix(0.15, 0.26, softT) * smoothstep(veilR * 4.5, 0.0, r);
    // Temper core inside eclipse/sculpted shapes so portrait features stay crisp
    float coreWeight = uFlareShape == 3 ? (0.18 + 0.22 * softT) : (uFlareShape == 0 ? 1.0 : 0.84);
    float total = (core + midBloom) * coreWeight + veil;

    if (uFlareShape != 0) {
      vec2 ds = vec2(uFlareGeo.z * d.x - uFlareGeo.w * d.y, uFlareGeo.w * d.x + uFlareGeo.z * d.y);
      float safeDy = abs(ds.y) < 0.00005 ? (ds.y < 0.0 ? -0.00005 : 0.00005) : ds.y;
      float thetaZ = atan(ds.x, safeDy);

      if (uFlareShape == 1) {
        // Liberty Crown: zenith-aligned clamped O(1) tapered spikes + filigree + diadem arch
        float halfArc = 1.85;
        float stepAng = (halfArc * 2.0) / max(rays - 1.0, 1.0);
        float halfN = (rays - 1.0) * 0.5;
        float pIdx = clamp(floor(thetaZ / stepAng + halfN + 0.5) - halfN, -halfN, halfN);
        float crownGrad = 1.0 - 0.24 * pow(abs(pIdx) / max(halfN, 1.0), 1.6);
        float rBase = sz * 0.30 * spread;
        float rLen = sz * 1.95 * spread * crownGrad;
        float wBase = sz * mix(0.055, 0.115, softT) * clamp(7.0 / rays, 0.52, 1.35);
        float pShim = shimGain * sin(shimPhase + pIdx * 1.73);
        float crownSum = taperedSpike(ds, pIdx * stepAng, rBase, rLen, wBase, softT, pShim) * 0.92;

        float sHalf = max(halfN - 0.5, 0.0);
        float sIdx = clamp(floor(thetaZ / stepAng + sHalf + 0.5) - sHalf, -sHalf, sHalf);
        float sGrad = 1.0 - 0.20 * pow(abs(sIdx) / max(halfN, 1.0), 1.5);
        float sShim = shimGain * cos(shimPhase * 1.17 + sIdx * 2.11);
        crownSum += taperedSpike(ds, sIdx * stepAng, rBase * 0.95, sz * 1.12 * spread * sGrad, wBase * 0.52, softT, sShim) * 0.36;

        float arcMask = smoothstep(halfArc + 0.24, halfArc - 0.08, abs(thetaZ));
        float bandW = sz * mix(0.045, 0.095, softT) * spread;
        float dBand = (r - rBase * 1.08) / max(bandW, 0.001);
        crownSum += exp(-dBand * dBand) * arcMask * 0.34;
        total += crownSum;
      } else if (uFlareShape == 2) {
        // Celestial Gloria 360-degree alternating sunburst
        float stepAng = 6.2831853 / rays;
        float pIdx = floor(thetaZ / stepAng + 0.5);
        float rBase = sz * 0.16 * spread;
        float rLen = sz * 2.15 * spread;
        float wBase = sz * mix(0.050, 0.110, softT) * clamp(7.0 / rays, 0.50, 1.35);
        float pShim = shimGain * sin(shimPhase + pIdx * 1.91);
        float sunSum = taperedSpike(ds, pIdx * stepAng, rBase, rLen, wBase, softT, pShim) * 0.84;

        float sIdx = floor(thetaZ / stepAng) + 0.5;
        float sShim = shimGain * cos(shimPhase * 1.13 + sIdx * 2.37);
        sunSum += taperedSpike(ds, sIdx * stepAng, rBase * 0.92, rLen * 0.62, wBase * 0.54, softT, sShim) * 0.38;
        total += sunSum;
      } else if (uFlareShape == 3) {
        // Solar Eclipse Aureole: asymmetric corona limb + streamers + rotating diamond ring
        float ringR = sz * 0.88 * spread;
        float dr = r - ringR;
        float limbW = dr < 0.0 ? sz * mix(0.032, 0.085, softT) * spread : sz * mix(0.14, 0.34, softT) * spread;
        float limb = exp(-(dr * dr) / max(limbW * limbW, 0.0001));
        float rimW = sz * mix(0.016, 0.042, softT) * spread;
        float rim = exp(-(dr * dr) / max(rimW * rimW, 0.00005)) * 0.72;
        float streamWave = pow(max(0.5 + 0.5 * cos(thetaZ * rays + sin(thetaZ * 2.0 + shimPhase * 0.5) * 0.25), 0.0), 2.4);
        float streamers = smoothstep(ringR * 0.88, ringR * 1.05, r)
                        * exp(-max(dr, 0.0) / max(sz * 0.85 * spread, 0.01))
                        * (0.20 + 0.32 * streamWave);

        vec2 dJewel = ds - vec2(0.0, ringR);
        float rJ = length(dJewel);
        float jCoreR = sz * mix(0.045, 0.095, softT);
        float jGlowR = sz * mix(0.22, 0.42, softT);
        float jewel = (1.0 / pow(1.0 + (rJ * rJ) / max(jCoreR * jCoreR, 0.00008), 1.8)) * 1.15
                    + exp(-rJ / max(jGlowR, 0.001)) * 0.32;
        float jGlint = exp(-abs(dJewel.y) / max(sz * 0.018, 0.0005))
                     / (1.0 + (dJewel.x * dJewel.x) / max(sz * sz * 0.16, 0.0005)) * 0.45;
        total += limb * 0.42 + rim + streamers + (jewel + jGlint) * (1.0 + shimGain * sin(shimPhase));
      } else if (uFlareShape == 4) {
        // Haute Cinema Cross: diametrically symmetric paired pinched blades
        float pairs = clamp(floor((rays + 1.0) * 0.5), 2.0, 7.0);
        float stepAng = 3.14159265 / pairs;
        float localA = mod(thetaZ + stepAng * 0.5, stepAng) - stepAng * 0.5;
        float perp = r * abs(sin(localA));
        float along = r * abs(cos(localA));
        float bladeL = sz * 1.85 * spread;
        float bladeW = sz * (mix(0.014, 0.036, softT) + 0.022 * along / max(bladeL, 0.01));
        float xFall = 1.0 / pow(1.0 + (along * along) / max(bladeL * bladeL, 0.0004), 1.25);
        float spine = exp(-perp / max(bladeW, 0.0004)) * 0.72 + exp(-perp / max(bladeW * 3.0, 0.001)) * 0.18;
        float bIdx = floor((thetaZ + stepAng * 0.5) / stepAng);
        total += spine * xFall * smoothstep(bladeL * 3.8, 0.0, along) * (1.0 + shimGain * sin(shimPhase + bIdx * 1.7));
      } else if (uFlareShape == 5) {
        // Aperture Prism Halo: O(1) polygonal diaphragm field + concentric interference ring
        float sides = clamp(floor((rays + 3.0) * 0.5), 5.0, 9.0);
        float sector = 6.2831853 / sides;
        float halfSec = sector * 0.5;
        float localA = mod(thetaZ + halfSec, sector) - halfSec;
        float polyR = r * cos(localA) / max(cos(halfSec), 0.25);
        float rimR = sz * 0.85 * spread;
        float rimW = sz * mix(0.042, 0.105, softT) * spread;
        float d1 = (polyR - rimR) / max(rimW, 0.001);
        float d2 = (polyR - rimR * 1.48) / max(rimW * 1.45, 0.001);
        float cornerGlint = pow(clamp(abs(localA) / max(halfSec, 0.01), 0.0, 1.0), 4.0) * exp(-d1 * d1 * 0.45) * 0.36;
        float innerVeil = smoothstep(rimR * 1.05, rimR * 0.45, polyR) * 0.12;
        total += (exp(-d1 * d1) * 0.68 + exp(-d2 * d2) * 0.24 + cornerGlint + innerVeil)
               * (1.0 + shimGain * cos(shimPhase + localA * 2.0));
      }
    }

    float streakGain = uFlareOptics.x;
    if (streakGain > 0.002) {
      vec2 dt = vec2(uFlareOptics.z * d.x - uFlareOptics.w * d.y, uFlareOptics.w * d.x + uFlareOptics.z * d.y);
      float sLen = max(uStreakGeo.x, 0.15);
      float sWid = max(uStreakGeo.y, 0.20);
      float thickNorm = 1.0 / sqrt(max(sWid, 0.35));
      float sW = sz * mix(1.45, 2.25, softT) * sLen;
      float sY = sz * (mix(0.014, 0.038, softT) + 0.024 * abs(dt.x) / max(sW, 0.01)) * sWid;
      float xFall = 1.0 / pow(1.0 + (dt.x * dt.x) / max(sW * sW, 0.0004), 1.15);
      float edgeCut = smoothstep(sW * 4.5, 0.0, abs(dt.x));
      float spine = xFall * exp(-abs(dt.y) / max(sY, 0.0004)) * 0.44 * thickNorm;
      float sheath = (1.0 / (1.0 + (dt.x * dt.x) / max(sW * sW * 2.1, 0.001)))
                   * exp(-abs(dt.y) / max(sY * 3.2, 0.001)) * 0.12 * thickNorm;
      total += (spine + sheath) * edgeCut * streakGain;
    }

    float ghostGain = uFlareOptics.y;
    if (ghostGain > 0.002) {
      vec2 axisVec = uFlarePos - uFlareAxis;
      float ghostVis = (0.38 + 0.62 * smoothstep(0.005, 0.18, length(axisVec))) * ghostGain;

      vec2 p0 = uFlareAxis + axisVec * 0.48;
      float r0 = sz * 0.14;
      float g0 = smoothstep(r0, r0 * 0.12, length(uv - p0)) * exp(-dot(p0, p0) * 1.1) * 0.065;

      vec2 p1 = uFlareAxis - axisVec * 0.42;
      float r1 = sz * 0.20;
      float g1 = smoothstep(r1, r1 * 0.10, length(uv - p1)) * exp(-dot(p1, p1) * 1.1) * 0.060;

      vec2 p2 = uFlareAxis - axisVec * 0.88;
      float r2 = sz * 0.34;
      float d2 = length(uv - p2);
      float ringDist = (d2 - r2 * 0.82) / max(r2 * 0.22, 0.001);
      float g2 = (exp(-ringDist * ringDist) * 0.055 + smoothstep(r2, 0.0, d2) * 0.015) * exp(-dot(p2, p2) * 1.1);

      vec2 p3 = uFlareAxis - axisVec * 1.38;
      float r3 = sz * 0.09;
      float g3 = smoothstep(r3, 0.0, length(uv - p3)) * exp(-dot(p3, p3) * 1.1) * 0.075;

      total += (g0 + g1 + g2 + g3) * ghostVis;
    }

    return total * intensity;
  }

  void main() {
    float aspect = uRes.x / max(uRes.y, 1.0);
    vec2 uv = (vUv - 0.5) * vec2(aspect, 1.0);
    vec2 sky = uv / max(uZoom, 0.5) + uOffset;

    float ca = cos(uAngle);
    float sa = sin(uAngle);
    vec2 g = vec2(ca * sky.x - sa * sky.y, sa * sky.x + ca * sky.y);

    // Restrained monochrome Milky Way emerging smoothly from pitch-black space
    float mwLuma = 0.0;
    float band = 0.0;
    float trans = 1.0;
    if (uMilkyWay > 0.005) {
      vec2 gSlow = g + uDrift * 0.06;
      float latWarp = (fbm(gSlow * 1.15 + vec2(3.1, -1.7)) - 0.5) * 0.22;
      float lat = gSlow.y + latWarp;
      band = exp(-lat * lat * 15.0);
      float coreWave = pow(max(0.5 + 0.5 * cos(gSlow.x * 1.05 + 0.4), 0.0), 2.8);
      float coreBulge = exp(-lat * lat * 26.0) * (0.20 + 0.80 * coreWave);

      float cloud = fbm(gSlow * vec2(2.4, 4.6) + vec2(7.3, 2.1));
      float detail = fbm(gSlow * vec2(5.4, 9.8) - vec2(4.2, 8.7));
      float dustRaw = fbm(gSlow * vec2(3.6, 8.4) + vec2(11.4, -5.2));
      float dust = smoothstep(0.38, 0.78, dustRaw) * exp(-lat * lat * 28.0);
      trans = exp(-dust * 2.35);

      float mwCloud = band * smoothstep(0.28, 0.86, cloud) * (0.55 + 0.45 * detail) * 0.14;
      float mwCore = coreBulge * (0.35 + 0.65 * cloud) * 0.24;
      float mwPowder = band * pow(max(hash21(floor(gSlow * 260.0) + 14.0), 0.0), 14.0) * 0.42;

      mwLuma = max((mwCloud + mwCore + mwPowder) * trans * uMilkyWay - 0.008, 0.0);
    }

    float galLuma = max(galaxyLayer(sky + uDrift * 0.04) - 0.005, 0.0);
    float flareLuma = evalCenterFlare(uv);
    float bgOut = 1.0 - exp(-(mwLuma + galLuma + flareLuma));

    float dens = clamp(uDensity, 0.2, 2.0);
    float bandBoost = band * trans * 0.20 * min(uMilkyWay, 1.3);
    float tDust = clamp(0.90 - 0.12 * dens, 0.56, 0.96);
    float tPin  = clamp(0.85 - 0.10 * dens, 0.55, 0.94);
    float tSpec = clamp(0.90 - 0.08 * dens, 0.65, 0.96);
    float tMid  = clamp(0.94 - 0.05 * dens, 0.76, 0.97);
    float tBright = clamp(0.972 - 0.02 * dens, 0.88, 0.99);

    float stars = 0.0;
    if (band * trans > 0.02) {
      stars += starLayer(sky + uDrift * 0.12, 132.0, tDust, bandBoost * 1.15, uTwinkle * 0.2, 0.0, 0.48) * (band * trans * 0.46);
    }
    stars += starLayer(sky + uDrift * 0.18 + 2.3, 82.0, tPin, bandBoost * 0.80, uTwinkle * 0.25, 0.0, 0.50) * 0.46;
    stars += starLayer(sky + uDrift * 0.30 + 5.7, 48.0, tSpec, bandBoost * 0.55, uTwinkle * 0.50, 0.03, 0.56) * 0.72;
    stars += starLayer(sky * 1.08 + uDrift * 0.44 - 9.3, 26.0, tMid, bandBoost * 0.28, uTwinkle * 0.72, 0.08, 0.64) * 0.94;
    stars += starLayer(sky * 1.24 + uDrift * 0.64 + 13.1, 12.5, tBright, 0.0, uTwinkle * 0.90, 0.18, 0.78) * 1.15;

    float baseL = bgOut + stars * (1.0 - bgOut * 0.35);
    // Sub-LSB triangular dither prevents 8-bit dark halo banding while preserving true #000 space
    float dither = ((hash21(gl_FragCoord.xy) + hash21(gl_FragCoord.xy + 17.3) - 1.0) / 255.0)
                 * smoothstep(0.0, 0.006, baseL);
    float outL = clamp(baseL + dither, 0.0, 1.0);
    fragColor = vec4(outL, outL, outL, 1.0);
  }
`;

let uniGl = null;
let uniProg = null;
let uniVao = null;
let uniUniforms = {};
let uniMaxTex = UNIVERSE_MAX_TEX_DIM;
let fallbackCanvas = null;
let fallbackKey = '';

const meteorPool = Array.from({ length: MAX_METEORS }, () => ({
  active: false, x: 0, y: 0, vx: 0, vy: 0,
  t: 0, dur: 0.4, tier: 1, alpha: 0.8, width: 1, tailSec: 0.14
}));

const UNIFORM_NAMES = [
  'uRes', 'uTime', 'uDrift', 'uOffset',
  'uZoom', 'uAngle', 'uMilkyWay', 'uDensity', 'uTwinkle',
  'uFlareShape', 'uFlarePos', 'uFlareAxis', 'uFlareParams', 'uFlareOptics', 'uFlareGeo', 'uStreakGeo'
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStarList(count, seed) {
  const rand = mulberry32(seed);
  const list = [];
  for (let i = 0; i < count; i++) {
    const depth = 0.22 + Math.pow(rand(), 1.35) * 0.78;
    const isBright = i < 8;
    list.push({
      x: rand(),
      y: rand(),
      depth,
      size: isBright ? 1.05 + rand() * 0.35 : 0.38 + Math.pow(rand(), 2.8) * 0.72,
      alpha: isBright ? 0.86 + rand() * 0.14 : 0.18 + Math.pow(rand(), 1.6) * 0.62,
      phase: rand() * Math.PI * 2,
      freq: 0.7 + rand() * 2.0,
      bright: isBright
    });
  }
  return list;
}

const heroStars = buildStarList(HERO_STAR_COUNT, 0x5EEDBEEF);
const fallbackStars = buildStarList(FALLBACK_STAR_COUNT, 0xA57410F1);

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

export function initUniverse() {
  try {
    const gl = pool.universeCanvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false
    });
    if (!gl) {
      universeState.ready = false;
      return false;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      universeState.ready = false;
      return false;
    }

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      universeState.ready = false;
      return false;
    }

    uniGl = gl;
    uniProg = prog;
    uniVao = gl.createVertexArray();
    uniMaxTex = Math.min(UNIVERSE_MAX_TEX_DIM, gl.getParameter(gl.MAX_TEXTURE_SIZE) || UNIVERSE_MAX_TEX_DIM);
    uniUniforms = {};
    for (const name of UNIFORM_NAMES) {
      uniUniforms[name] = gl.getUniformLocation(prog, name);
    }
    universeState.ready = true;
    return true;
  } catch (_) {
    universeState.ready = false;
    return false;
  }
}

pool.universeCanvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  universeState.ready = false;
});

pool.universeCanvas.addEventListener('webglcontextrestored', () => {
  initUniverse();
});

function spawnMeteor(dirOverride = 0) {
  let slot = null;
  let oldest = meteorPool[0];
  for (let i = 0; i < MAX_METEORS; i++) {
    const m = meteorPool[i];
    if (!m.active) {
      slot = m;
      break;
    }
    if (m.t > oldest.t) oldest = m;
  }
  if (!slot) slot = oldest;

  const u = state.config.universe;
  const r = Math.random();
  let tier = 0;
  let speedMult = 0.85 + Math.random() * 0.30;
  let width = 0.55 + Math.random() * 0.22;
  let alpha = 0.38 + Math.random() * 0.26;
  let tailSec = 0.09 + Math.random() * 0.04;
  if (r > 0.88) {
    tier = 2;
    speedMult = 1.15 + Math.random() * 0.37;
    width = 1.35 + Math.random() * 0.40;
    alpha = 0.90 + Math.random() * 0.10;
    tailSec = 0.16 + Math.random() * 0.06;
  } else if (r > 0.55) {
    tier = 1;
    speedMult = 1.05 + Math.random() * 0.33;
    width = 0.85 + Math.random() * 0.35;
    alpha = 0.68 + Math.random() * 0.24;
    tailSec = 0.12 + Math.random() * 0.05;
  }

  let ang;
  if (dirOverride || Math.random() < 0.80) {
    const dir = dirOverride || (Math.random() < 0.72 ? 1 : -1);
    const baseAng = dir > 0 ? RADIANT_ANGLE : Math.PI - RADIANT_ANGLE;
    ang = baseAng + (Math.random() - 0.5) * 0.72;
  } else {
    ang = 0.14 + Math.random() * (Math.PI - 0.28);
  }

  const speed = (0.62 + Math.random() * 0.44) * speedMult * u.meteorSpeed;
  const vx = Math.cos(ang) * speed;
  const vy = Math.sin(ang) * speed;

  slot.active = true;
  slot.x = vx >= 0 ? 0.05 + Math.random() * 0.64 : 0.31 + Math.random() * 0.64;
  slot.y = 0.03 + Math.random() * 0.54;
  slot.vx = vx;
  slot.vy = vy;
  slot.t = 0;
  slot.dur = clamp((0.30 + Math.random() * 0.26) / Math.pow(Math.max(u.meteorSpeed, 0.4), 0.55), 0.14, 0.75);
  slot.tier = tier;
  slot.alpha = alpha;
  slot.width = width;
  slot.tailSec = tailSec;
}

export function triggerMeteorBurst(count = 5) {
  const n = clamp(Math.round(count), 1, MAX_BURST_QUEUE);
  spawnMeteor(1);
  universeState.burstRemaining = clamp(universeState.burstRemaining + n - 1, 0, MAX_BURST_QUEUE);
  universeState.burstTimer = 0.08;
}

function computeFlareLayout(vw, vh) {
  const u = state.config.universe;
  const safeW = Math.max(vw, 1);
  const safeH = Math.max(vh, 1);
  const minDim = Math.min(safeW, safeH);
  const panX = Math.tanh((cam.tx / safeW) * 0.85) * minDim * 0.10 * u.parallax;
  const panY = Math.tanh((cam.ty / safeH) * 0.85) * minDim * 0.10 * u.parallax;
  const x = safeW * 0.5 + u.flareX * safeW + panX + universeState.flareCamX * minDim;
  const y = safeH * 0.5 + u.flareY * safeH + panY + universeState.flareCamY * minDim;
  const optX = safeW * 0.5 + universeState.flareAxisX * minDim;
  const optY = safeH * 0.5 + universeState.flareAxisY * minDim;
  const invH = 1 / safeH;
  return {
    x, y, optX, optY, minDim,
    uvX: (x - safeW * 0.5) * invH,
    uvY: -(y - safeH * 0.5) * invH,
    optUvX: (optX - safeW * 0.5) * invH,
    optUvY: -(optY - safeH * 0.5) * invH,
    refScale: minDim * invH
  };
}

export function getFlareScreenPos() {
  const u = state.config.universe;
  const layout = computeFlareLayout(state.vw, state.vh);
  return {
    x: layout.x,
    y: layout.y,
    optX: layout.optX,
    optY: layout.optY,
    shape: u.flareShape,
    shapeAngleRad: u.flareAngle * DEG_TO_RAD + universeState.flareRoll,
    streakAngleRad: u.streakAngle * DEG_TO_RAD + universeState.flareRoll,
    streakGain: u.flareStreak,
    streakLen: u.streakLength
  };
}

export function stepUniverse(dt) {
  const u = state.config.universe;
  universeState.driftPhase += dt * u.drift;

  if (!state.drag || state.drag.kind !== 'dragStars') {
    const decay = Math.exp(-4.2 * dt);
    universeState.velX *= decay;
    universeState.velY *= decay;
    if (Math.abs(universeState.velX) > 0.0005 || Math.abs(universeState.velY) > 0.0005) {
      u.offsetX = clamp(u.offsetX + universeState.velX * dt, -4, 4);
      u.offsetY = clamp(u.offsetY + universeState.velY * dt, -4, 4);
    }
  }

  const vw = Math.max(state.vw, 1);
  const vh = Math.max(state.vh, 1);
  const activeWake = !state.drag && u.cursorWake > 0.005;
  const targetWx = activeWake ? (pointer.x / vw - 0.5) * u.cursorWake * 0.055 : 0;
  const targetWy = activeWake ? (pointer.y / vh - 0.5) * u.cursorWake * 0.055 : 0;
  const wk = 1 - Math.exp(-4.0 * dt);
  universeState.wakeX += (targetWx - universeState.wakeX) * wk;
  universeState.wakeY += (targetWy - universeState.wakeY) * wk;

  // Wrapped incommensurate camera harmonics avoid float32 drift over long sessions
  const m = u.flareMotion;
  const rateScale = 0.55 + 0.45 * clamp(m, 0, 2);
  universeState.camPhaseA = (universeState.camPhaseA + dt * 0.41 * rateScale) % TAU;
  universeState.camPhaseB = (universeState.camPhaseB + dt * 0.67 * rateScale) % TAU;
  universeState.camPhaseC = (universeState.camPhaseC + dt * 1.13 * rateScale) % TAU;
  const a = universeState.camPhaseA;
  const b = universeState.camPhaseB;
  const c = universeState.camPhaseC;

  const amp = 0.018 * m;
  const targetCamX = amp * (Math.sin(a) * 0.56 + Math.sin(b * 1.17 + 1.4) * 0.30 + Math.cos(c * 0.89 + 0.6) * 0.14);
  const targetCamY = amp * (Math.cos(a * 0.83 + 0.9) * 0.52 + Math.sin(b * 1.31 + 2.6) * 0.32 + Math.sin(c * 0.73 + 1.8) * 0.16);
  const camK = 1 - Math.exp(-5.0 * dt);
  universeState.flareCamX += (targetCamX - universeState.flareCamX) * camK;
  universeState.flareCamY += (targetCamY - universeState.flareCamY) * camK;

  const targetRoll = 0.024 * m * (Math.sin(a * 0.72 + 0.5) * 0.65 + Math.cos(b * 1.08 + 1.9) * 0.35);
  universeState.flareRoll += (targetRoll - universeState.flareRoll) * camK;
  universeState.flareBreath = 1 + 0.038 * Math.min(m, 1.6) * (Math.sin(b * 0.91 + 0.4) * 0.6 + Math.sin(c * 1.24 + 2.1) * 0.4);

  const ptrTiltX = !state.drag ? Math.tanh((pointer.x / vw - 0.5) * 1.8) * 0.065 * m : 0;
  const ptrTiltY = !state.drag ? Math.tanh((pointer.y / vh - 0.5) * 1.8) * 0.065 * m : 0;
  const panTiltX = Math.tanh(cam.tx / vw) * 0.045 * u.parallax;
  const panTiltY = Math.tanh(cam.ty / vh) * 0.045 * u.parallax;
  const axisK = 1 - Math.exp(-4.5 * dt);
  universeState.flareAxisX += ((ptrTiltX - panTiltX - targetCamX * 0.85) - universeState.flareAxisX) * axisK;
  universeState.flareAxisY += ((ptrTiltY - panTiltY - targetCamY * 0.85) - universeState.flareAxisY) * axisK;

  for (let i = 0; i < MAX_METEORS; i++) {
    const met = meteorPool[i];
    if (!met.active) continue;
    met.t += dt / met.dur;
    if (met.t >= 1) met.active = false;
  }

  let spawns = 0;
  if (universeState.burstRemaining > 0) {
    universeState.burstTimer -= dt;
    if (universeState.burstTimer <= 0 && spawns < MAX_SPAWNS_PER_FRAME) {
      spawnMeteor(1);
      spawns++;
      universeState.burstRemaining--;
      universeState.burstTimer = 0.08 + Math.random() * 0.14;
    }
  }

  if (u.meteorRate > 0.005) {
    const lambda = 0.34 * u.meteorRate * (1 + 0.22 * u.meteorRate);
    const maxWait = 3.2 / lambda;
    if (universeState.meteorCooldown > maxWait) {
      universeState.meteorCooldown = maxWait * Math.random();
    }
    universeState.meteorCooldown -= dt;
    while (universeState.meteorCooldown <= 0 && spawns < MAX_SPAWNS_PER_FRAME) {
      spawnMeteor();
      spawns++;
      universeState.meteorCooldown += clamp(-Math.log(Math.max(1e-4, Math.random())) / lambda, 0.08, 12.0);
      if (u.meteorRate >= 1.4 && universeState.burstRemaining === 0 && Math.random() < Math.min(0.28, (u.meteorRate - 1.0) * 0.09)) {
        universeState.burstRemaining = Math.random() < 0.4 ? 2 : 1;
        universeState.burstTimer = 0.10 + Math.random() * 0.16;
      }
    }
  }
}

function ensureFallbackCanvas() {
  const { vw, vh } = state;
  const u = state.config.universe;
  const scale = Math.min(1, FALLBACK_MAX_DIM / Math.max(vw, vh, 1));
  const fw = Math.max(16, Math.round(vw * scale));
  const fh = Math.max(16, Math.round(vh * scale));
  const key = `${fw}x${fh}:${Math.round(u.angle)}:${Math.round(u.milkyWay * 20)}`;
  if (fallbackCanvas && fallbackKey === key) return fallbackCanvas;

  if (!fallbackCanvas) fallbackCanvas = document.createElement('canvas');
  fallbackCanvas.width = fw;
  fallbackCanvas.height = fh;
  fallbackKey = key;

  const fc = fallbackCanvas.getContext('2d');
  fc.fillStyle = '#000';
  fc.fillRect(0, 0, fw, fh);

  if (u.milkyWay > 0.01) {
    fc.save();
    fc.translate(fw * 0.5, fh * 0.5);
    fc.rotate((u.angle * Math.PI) / 180);
    const span = Math.hypot(fw, fh) * 0.72;
    const bandH = Math.max(fw, fh) * 0.19;
    const m = Math.min(1, u.milkyWay * 0.72);

    const bandGrad = fc.createLinearGradient(0, -bandH, 0, bandH);
    bandGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0)');
    bandGrad.addColorStop(0.32, `rgba(255, 255, 255, ${0.05 * m})`);
    bandGrad.addColorStop(0.50, `rgba(255, 255, 255, ${0.14 * m})`);
    bandGrad.addColorStop(0.68, `rgba(255, 255, 255, ${0.05 * m})`);
    bandGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = bandGrad;
    fc.fillRect(-span, -bandH, span * 2, bandH * 2);

    const core = fc.createRadialGradient(0, 0, 0, 0, 0, bandH * 1.15);
    core.addColorStop(0, `rgba(255, 255, 255, ${0.22 * m})`);
    core.addColorStop(0.5, `rgba(255, 255, 255, ${0.06 * m})`);
    core.addColorStop(1, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = core;
    fc.fillRect(-span, -bandH * 1.2, span * 2, bandH * 2.4);

    const rift = fc.createLinearGradient(0, -bandH * 0.14, 0, bandH * 0.14);
    rift.addColorStop(0, 'rgba(0, 0, 0, 0)');
    rift.addColorStop(0.5, `rgba(0, 0, 0, ${0.72 * m})`);
    rift.addColorStop(1, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = rift;
    fc.fillRect(-span, -bandH * 0.14, span * 2, bandH * 0.28);
    fc.restore();
  }
  return fallbackCanvas;
}

function drawStarGroup(stars, nowSec, vw, vh, u, countLimit) {
  const pxShiftX = (cam.tx / Math.max(vw, 1)) * u.parallax * 0.45;
  const pxShiftY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.45;
  const limit = Math.min(stars.length, countLimit);

  for (let i = 0; i < limit; i++) {
    const s = stars[i];
    let nx = s.x - universeState.driftPhase * 0.012 * s.depth - pxShiftX * s.depth - u.offsetX * 0.28 * s.depth - universeState.wakeX * s.depth;
    let ny = s.y - universeState.driftPhase * 0.003 * s.depth - pxShiftY * s.depth - u.offsetY * 0.28 * s.depth - universeState.wakeY * s.depth;
    nx = ((nx % 1) + 1) % 1;
    ny = ((ny % 1) + 1) % 1;

    const sx = nx * vw;
    const sy = ny * vh;
    const tw = 1 + u.twinkle * 0.12 * Math.sin(nowSec * s.freq + s.phase);
    const alpha = clamp(s.alpha * tw, 0.10, 1);

    if (s.bright) {
      const haloR = s.size * 3.8;
      const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
      halo.addColorStop(0, `rgba(255,255,255,${alpha * 0.26})`);
      halo.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = `rgba(255,255,255,${alpha})`;
    ctx.beginPath();
    ctx.arc(sx, sy, s.size, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawFallbackSpike(ang, rBase, rLen, wBase, alpha) {
  ctx.save();
  ctx.rotate(ang);
  const g = ctx.createLinearGradient(0, -rBase, 0, -(rBase + rLen));
  g.addColorStop(0, `rgba(255,255,255,${alpha})`);
  g.addColorStop(0.55, `rgba(255,255,255,${alpha * 0.35})`);
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(-wBase, -rBase);
  ctx.lineTo(0, -(rBase + rLen));
  ctx.lineTo(wBase, -rBase);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawFallbackFlare(layout, u) {
  const intensity = u.flareIntensity * universeState.flareBreath;
  if (intensity <= 0.002) return;

  const sz = Math.max(12, u.flareSize * layout.minDim * FLARE_BASE_SCALE);
  const softT = clamp((u.flareSoftness - 0.2) / 1.8, 0, 1);
  const spread = Math.max(0.3, u.flareSpread);
  const rays = clamp(Math.round(u.flareRays), 3, 15);
  const shapeRad = u.flareAngle * DEG_TO_RAD + universeState.flareRoll;
  const streakRad = u.streakAngle * DEG_TO_RAD + universeState.flareRoll;
  const coreScale = u.flareShape === 'eclipse' ? (0.20 + 0.20 * softT) : (u.flareShape === 'orb' ? 1.0 : 0.84);
  const coreA = clamp(intensity * 0.72 * coreScale, 0, 0.95);
  const veilR = sz * (1.5 + softT * 1.4);

  ctx.save();
  ctx.globalCompositeOperation = 'screen';

  const halo = ctx.createRadialGradient(layout.x, layout.y, 0, layout.x, layout.y, veilR);
  halo.addColorStop(0.0, `rgba(255,255,255,${coreA})`);
  halo.addColorStop(0.16 + softT * 0.10, `rgba(255,255,255,${coreA * 0.42})`);
  halo.addColorStop(0.48, `rgba(255,255,255,${clamp(intensity * 0.12, 0, 0.5)})`);
  halo.addColorStop(1.0, 'rgba(255,255,255,0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(layout.x, layout.y, veilR, 0, TAU);
  ctx.fill();

  if (u.flareShape !== 'orb') {
    ctx.save();
    ctx.translate(layout.x, layout.y);
    ctx.rotate(shapeRad);
    const shapeA = clamp(intensity * 0.56, 0, 0.88);
    if (u.flareShape === 'crown') {
      const halfN = (rays - 1) * 0.5;
      const step = (CROWN_HALF_ARC * 2) / Math.max(rays - 1, 1);
      const rBase = sz * 0.30 * spread;
      const wBase = sz * (0.06 + 0.05 * softT) * clamp(7 / rays, 0.52, 1.35);
      for (let i = 0; i < rays; i++) {
        const idx = i - halfN;
        const grad = 1 - 0.24 * Math.pow(Math.abs(idx) / Math.max(halfN, 1), 1.6);
        drawFallbackSpike(idx * step, rBase, sz * 1.95 * spread * grad, wBase, shapeA);
        if (i < rays - 1) {
          drawFallbackSpike((idx + 0.5) * step, rBase * 0.95, sz * 1.10 * spread * grad, wBase * 0.52, shapeA * 0.42);
        }
      }
      ctx.strokeStyle = `rgba(255,255,255,${shapeA * 0.42})`;
      ctx.lineWidth = Math.max(1.5, sz * 0.06 * spread);
      ctx.beginPath();
      ctx.arc(0, 0, rBase * 1.08, -Math.PI * 0.5 - CROWN_HALF_ARC, -Math.PI * 0.5 + CROWN_HALF_ARC);
      ctx.stroke();
    } else if (u.flareShape === 'sunburst') {
      const step = TAU / rays;
      const rBase = sz * 0.16 * spread;
      const wBase = sz * (0.055 + 0.05 * softT) * clamp(7 / rays, 0.50, 1.35);
      for (let i = 0; i < rays; i++) {
        drawFallbackSpike(i * step, rBase, sz * 2.15 * spread, wBase, shapeA * 0.9);
        drawFallbackSpike((i + 0.5) * step, rBase * 0.92, sz * 1.32 * spread, wBase * 0.54, shapeA * 0.42);
      }
    } else if (u.flareShape === 'eclipse') {
      const ringR = sz * 0.88 * spread;
      ctx.strokeStyle = `rgba(255,255,255,${shapeA * 0.92})`;
      ctx.lineWidth = Math.max(1.5, sz * (0.04 + 0.05 * softT) * spread);
      ctx.beginPath();
      ctx.arc(0, 0, ringR, 0, TAU);
      ctx.stroke();
      const jR = sz * (0.28 + 0.18 * softT);
      const jg = ctx.createRadialGradient(0, -ringR, 0, 0, -ringR, jR);
      jg.addColorStop(0, `rgba(255,255,255,${clamp(intensity * 0.9, 0, 1)})`);
      jg.addColorStop(0.35, `rgba(255,255,255,${shapeA * 0.45})`);
      jg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = jg;
      ctx.beginPath();
      ctx.arc(0, -ringR, jR, 0, TAU);
      ctx.fill();
    } else if (u.flareShape === 'cross') {
      const pairs = clamp(Math.floor((rays + 1) * 0.5), 2, 7);
      const step = Math.PI / pairs;
      const bL = sz * 1.95 * spread;
      const bW = sz * (0.045 + 0.04 * softT);
      for (let i = 0; i < pairs; i++) {
        ctx.save();
        ctx.rotate(i * step);
        ctx.scale(bW / Math.max(bL, 1), 1);
        const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, bL);
        cg.addColorStop(0, `rgba(255,255,255,${shapeA * 0.85})`);
        cg.addColorStop(0.45, `rgba(255,255,255,${shapeA * 0.25})`);
        cg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = cg;
        ctx.beginPath();
        ctx.arc(0, 0, bL, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
    } else if (u.flareShape === 'prism') {
      const sides = clamp(Math.floor((rays + 3) * 0.5), 5, 9);
      const rimR = sz * 0.85 * spread;
      ctx.strokeStyle = `rgba(255,255,255,${shapeA * 0.78})`;
      ctx.lineWidth = Math.max(1.5, sz * (0.06 + 0.05 * softT) * spread);
      ctx.beginPath();
      for (let i = 0; i <= sides; i++) {
        const a = (i / sides) * TAU - Math.PI * 0.5;
        const px = Math.cos(a) * rimR;
        const py = Math.sin(a) * rimR;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  if (u.flareStreak > 0.005) {
    const sW = sz * (2.1 + softT * 1.2) * Math.max(0.2, u.streakLength);
    const sH = sz * (0.042 + softT * 0.038) * Math.max(0.25, u.streakWidth);
    const sAlpha = clamp((intensity * u.flareStreak * 0.30) / Math.sqrt(Math.max(u.streakWidth, 0.35)), 0, 0.72);
    ctx.save();
    ctx.translate(layout.x, layout.y);
    ctx.rotate(streakRad);
    ctx.scale(1, sH / Math.max(sW, 1));
    const sGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, sW);
    sGrad.addColorStop(0, `rgba(255,255,255,${sAlpha})`);
    sGrad.addColorStop(0.45, `rgba(255,255,255,${sAlpha * 0.26})`);
    sGrad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sGrad;
    ctx.beginPath();
    ctx.arc(0, 0, sW, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  if (u.flareGhosts > 0.005) {
    const ax = layout.x - layout.optX;
    const ay = layout.y - layout.optY;
    const sep = Math.hypot(ax, ay) / Math.max(layout.minDim, 1);
    const vis = (0.38 + 0.62 * smoothstep(0.005, 0.18, sep)) * u.flareGhosts * intensity;
    for (const g of GHOST_SPECS) {
      const gx = layout.optX + ax * g.t;
      const gy = layout.optY + ay * g.t;
      const gr = sz * g.radius;
      const ga = clamp(g.gain * vis, 0, 0.45);
      if (g.ring) {
        ctx.strokeStyle = `rgba(255,255,255,${ga})`;
        ctx.lineWidth = Math.max(1, gr * 0.14);
        ctx.beginPath();
        ctx.arc(gx, gy, gr * 0.82, 0, TAU);
        ctx.stroke();
      } else {
        const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
        gg.addColorStop(0, `rgba(255,255,255,${ga})`);
        gg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = gg;
        ctx.beginPath();
        ctx.arc(gx, gy, gr, 0, TAU);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

function drawMeteors(vw, vh) {
  let hasAny = false;
  for (let i = 0; i < MAX_METEORS; i++) {
    if (meteorPool[i].active) { hasAny = true; break; }
  }
  if (!hasAny) return;

  const u = state.config.universe;
  const pxOffX = (cam.tx / Math.max(vw, 1)) * u.parallax * 0.16;
  const pxOffY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.16;
  const maxTailPx = Math.hypot(vw, vh) * MAX_METEOR_TAIL_FRAC;
  const tailSpeedBoost = 0.85 + 0.35 * Math.min(u.meteorSpeed, 2.5);

  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < MAX_METEORS; i++) {
    const m = meteorPool[i];
    if (!m.active) continue;

    const p = clamp(m.t, 0, 1);
    const rise = smoothstep(0.0, 0.18, p);
    const peak = 0.72 + 0.28 * Math.sin(clamp((p - 0.12) / 0.72, 0, 1) * Math.PI);
    const fall = smoothstep(1.0, 0.74, p);
    const bright = clamp(m.alpha * rise * peak * fall * u.meteorBrightness, 0, 1);
    if (bright <= 0.008) continue;

    const elapsed = p * m.dur;
    const hx = (m.x + m.vx * elapsed - pxOffX) * vw;
    const hy = (m.y + m.vy * elapsed - pxOffY) * vh;
    const tailSpan = Math.min(elapsed, m.tailSec * tailSpeedBoost);
    let dx = m.vx * tailSpan * vw;
    let dy = m.vy * tailSpan * vh;
    const len = Math.hypot(dx, dy);
    if (len > maxTailPx && len > 0.001) {
      const s = maxTailPx / len;
      dx *= s;
      dy *= s;
    }
    const tx = hx - dx;
    const ty = hy - dy;

    if (m.tier === 2) {
      const wakeGrad = ctx.createLinearGradient(hx, hy, tx, ty);
      wakeGrad.addColorStop(0, `rgba(255,255,255,${bright * 0.28})`);
      wakeGrad.addColorStop(0.5, `rgba(255,255,255,${bright * 0.08})`);
      wakeGrad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.strokeStyle = wakeGrad;
      ctx.lineWidth = m.width * 2.8;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();

      const glowR = 4.2 + 2.6 * bright;
      const headGlow = ctx.createRadialGradient(hx, hy, 0, hx, hy, glowR);
      headGlow.addColorStop(0, `rgba(255,255,255,${bright * 0.58})`);
      headGlow.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = headGlow;
      ctx.beginPath();
      ctx.arc(hx, hy, glowR, 0, TAU);
      ctx.fill();
    }

    const grad = ctx.createLinearGradient(hx, hy, tx, ty);
    grad.addColorStop(0, `rgba(255,255,255,${bright})`);
    grad.addColorStop(0.28, `rgba(255,255,255,${bright * 0.42})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = m.width;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(hx, hy);
    ctx.stroke();

    if (m.tier >= 1) {
      ctx.fillStyle = `rgba(255,255,255,${Math.min(1, bright * 1.1)})`;
      ctx.beginPath();
      ctx.arc(hx, hy, m.tier === 2 ? 1.35 : 0.85, 0, TAU);
      ctx.fill();
    }
  }
  ctx.restore();
}

export function drawUniverse(now) {
  const { vw, vh } = state;
  const u = state.config.universe;
  const nowSec = now * 0.001;
  const effZoom = clamp(1 + (cam.z - 1) * u.parallax * 0.32, 0.72, 2.2);
  const flareLayout = computeFlareLayout(vw, vh);

  if (universeState.ready && uniGl) {
    const dprCap = Math.min(state.dpr, 2, uniMaxTex / Math.max(vw, vh, 1));
    const rw = Math.max(1, Math.round(vw * dprCap));
    const rh = Math.max(1, Math.round(vh * dprCap));
    if (pool.universeCanvas.width !== rw || pool.universeCanvas.height !== rh) {
      pool.universeCanvas.width = rw;
      pool.universeCanvas.height = rh;
    }

    const pxOffX = (cam.tx / Math.max(vh, 1)) * u.parallax * 0.28;
    const pxOffY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.28;

    uniGl.viewport(0, 0, rw, rh);
    uniGl.useProgram(uniProg);
    uniGl.bindVertexArray(uniVao);
    uniGl.uniform2f(uniUniforms.uRes, rw, rh);
    uniGl.uniform1f(uniUniforms.uTime, nowSec);
    uniGl.uniform2f(uniUniforms.uDrift, universeState.driftPhase * 0.014, universeState.driftPhase * 0.004);
    uniGl.uniform2f(
      uniUniforms.uOffset,
      u.offsetX + pxOffX + universeState.wakeX * 0.55,
      -(u.offsetY + pxOffY + universeState.wakeY * 0.55)
    );
    uniGl.uniform1f(uniUniforms.uZoom, effZoom);
    uniGl.uniform1f(uniUniforms.uAngle, (u.angle * Math.PI) / 180);
    uniGl.uniform1f(uniUniforms.uMilkyWay, u.milkyWay);
    uniGl.uniform1f(uniUniforms.uDensity, u.density);
    uniGl.uniform1f(uniUniforms.uTwinkle, u.twinkle);
    const shapeRad = u.flareAngle * DEG_TO_RAD + universeState.flareRoll;
    const streakRad = u.streakAngle * DEG_TO_RAD + universeState.flareRoll;
    uniGl.uniform1i(uniUniforms.uFlareShape, FLARE_SHAPE_INDEX[u.flareShape] ?? 0);
    uniGl.uniform2f(uniUniforms.uFlarePos, flareLayout.uvX, flareLayout.uvY);
    uniGl.uniform2f(uniUniforms.uFlareAxis, flareLayout.optUvX, flareLayout.optUvY);
    uniGl.uniform4f(
      uniUniforms.uFlareParams,
      u.flareIntensity,
      Math.max(0.04, u.flareSize * flareLayout.refScale * FLARE_BASE_SCALE),
      u.flareSoftness,
      universeState.flareBreath
    );
    uniGl.uniform4f(
      uniUniforms.uFlareOptics,
      u.flareStreak,
      u.flareGhosts,
      Math.cos(streakRad),
      Math.sin(streakRad)
    );
    uniGl.uniform4f(
      uniUniforms.uFlareGeo,
      u.flareSpread,
      u.flareRays,
      Math.cos(shapeRad),
      Math.sin(shapeRad)
    );
    uniGl.uniform4f(
      uniUniforms.uStreakGeo,
      u.streakLength,
      u.streakWidth,
      universeState.camPhaseB * 2.0 + universeState.camPhaseC,
      u.flareMotion
    );
    uniGl.drawArrays(uniGl.TRIANGLES, 0, 3);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pool.universeCanvas, 0, 0, vw, vh);
    ctx.restore();
  } else {
    ctx.drawImage(ensureFallbackCanvas(), 0, 0, vw, vh);
    drawFallbackFlare(flareLayout, u);
    drawStarGroup(fallbackStars, nowSec, vw, vh, u, Math.round(fallbackStars.length * clamp(u.density * 0.78, 0.25, 1)));
  }

  drawStarGroup(heroStars, nowSec, vw, vh, u, Math.round(heroStars.length * clamp(u.density * 0.78, 0.25, 1)));
  drawMeteors(vw, vh);
}