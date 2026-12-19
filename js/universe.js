import { UNIVERSE_MAX_TEX_DIM, REDUCED_MOTION, clamp } from './config.js';
import { ctx, state, pool, cam, pointer, universeState } from './state.js';

const HERO_STAR_COUNT = 140;
const FALLBACK_STAR_COUNT = 220;
const FALLBACK_MAX_DIM = 1440;
const DISK_ROLL_RAD = -0.24;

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
  uniform float uWhiteHole;
  uniform vec2  uWhPos;
  uniform float uWhSize;
  uniform float uWhTilt;
  uniform float uWhIntensity;
  uniform float uWhFlow;
  uniform float uWhJets;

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

  // Analytical Schwarzschild-inspired white hole: pearl anti-horizon, photon ring, ISCO gap, outward spiral disk
  vec2 evalWhiteHole(vec2 rel, float rH, float rP) {
    float r = length(rel);
    float nr = r / max(rH, 0.03);
    float onePxNr = 1.0 / max(uRes.y * rH, 1.0);

    float coreMask = 1.0 - smoothstep(0.955, 1.015, nr);
    float zDome = sqrt(max(1.0 - clamp(nr * nr, 0.0, 1.0), 0.0));
    float coreLuma = (0.78 + 0.22 * pow(zDome, 0.62)) * coreMask;

    float ringR = rP / max(rH, 0.03);
    float ringW = max(0.022, onePxNr * 1.15);
    float shimmer = 0.92 + 0.08 * sin(uWhFlow * 1.3 + atan(rel.y, abs(rel.x) < 0.0001 ? 0.0001 : rel.x) * 3.0);
    float photonRing = exp(-pow((nr - ringR) / ringW, 2.0)) * 1.08 * shimmer;

    float rc = cos(${DISK_ROLL_RAD.toFixed(2)});
    float rs = sin(${DISK_ROLL_RAD.toFixed(2)});
    vec2 d = vec2(rc * rel.x - rs * rel.y, rs * rel.x + rc * rel.y);
    float sinT = max(sin(uWhTilt), 0.17);

    // Direct equatorial outward-spiraling expulsion disk (cos/sin eliminates atan seam)
    vec2 eq = vec2(d.x, d.y / sinT);
    float req = max(length(eq) / max(rH, 0.03), 0.05);
    float rIn = 1.85;
    float rOut = 4.90;
    float eqEnv = smoothstep(rIn - 0.12, rIn + 0.48, req)
                * exp(-max(req - rIn, 0.0) * 0.88)
                * (1.0 - smoothstep(rOut - 0.80, rOut + 0.30, req));

    float safeEqX = abs(eq.x) < 0.0001 ? 0.0001 : eq.x;
    float phi = atan(eq.y, safeEqX);
    float logR = log(max(req, 0.25));
    float shear = phi + 1.45 * logR - (uWhFlow * 0.30) / pow(max(req * 0.46, 0.36), 0.68);
    // Subtracting uWhFlow from logR makes spiral features travel strictly outward
    float filA = fbm(vec2(cos(shear) * 2.2, sin(shear) * 2.2) + vec2(logR * 2.6 - uWhFlow * 0.52, 1.3));
    float filB = fbm(vec2(cos(shear * 2.0) * 1.8, sin(shear * 2.0) * 1.8) + vec2(logR * 3.8 - uWhFlow * 0.78, -2.7));
    float filaments = 0.26 + 0.74 * smoothstep(0.28, 0.82, filA * 0.65 + filB * 0.45);
    float ripple = 0.86 + 0.14 * sin(logR * 9.5 - uWhFlow * 1.45);
    float doppler = 0.70 + 0.48 * clamp(d.x / max(length(d), 0.001), -1.0, 1.0);
    float backOcc = d.y > 0.0 ? smoothstep(0.96, 1.24, nr) : 1.0;
    float eqLuma = eqEnv * filaments * ripple * doppler * backOcc * 0.82;

    // Gravitationally lensed secondary upper and lower disk arches
    float archMask = smoothstep(1.16, 1.38, nr)
                   * exp(-max(nr - 1.34, 0.0) * 2.65)
                   * (1.0 - smoothstep(2.55, 3.35, nr));
    float vertW = smoothstep(0.18, 0.85, abs(d.y) / max(r, 0.001));
    float safeDX = abs(d.x) < 0.0001 ? 0.0001 : d.x;
    float archPhi = atan(d.y, safeDX) - uWhFlow * 0.24;
    float archFil = 0.35 + 0.65 * fbm(vec2(cos(archPhi) * 2.5, sin(archPhi) * 2.5) + vec2(nr * 2.4 - uWhFlow * 0.48, 4.1));
    float archLuma = archMask * vertW * archFil * doppler * 0.56;

    // Whisper-thin collimated polar emission wisps
    float jetLuma = 0.0;
    if (uWhJets > 0.5) {
      float ay = abs(d.y) / max(rH, 0.03);
      float ax = abs(d.x) / max(rH, 0.03);
      float jetW = 0.018 + 0.062 * pow(max(ay - 1.0, 0.0), 0.72);
      float jetProf = exp(-(ax * ax) / max(jetW * jetW, 0.00001));
      float jetEnv = smoothstep(1.06, 1.48, ay) * exp(-max(ay - 1.2, 0.0) * 0.78);
      float jetTex = 0.76 + 0.24 * vnoise(vec2(ay * 2.8 - uWhFlow * 1.15, ax / max(jetW, 0.001)));
      jetLuma = jetProf * jetEnv * jetTex * 0.24;
    }

    float diskOut = 1.0 - exp(-max(eqLuma + archLuma + jetLuma, 0.0) * max(uWhIntensity, 0.0) * 1.05);
    return vec2(clamp(coreLuma + photonRing, 0.0, 1.0), diskOut);
  }

  void main() {
    float aspect = uRes.x / max(uRes.y, 1.0);
    vec2 uv = (vUv - 0.5) * vec2(aspect, 1.0);
    vec2 lensUv = uv;

    float rH = max(uWhSize, 0.03);
    float rP = rH * 1.18;
    float rE = rH * 1.38;
    vec2 whRel = uv - uWhPos;
    float skyVis = 1.0;

    if (uWhiteHole > 0.5) {
      float r = length(whRel);
      float lensFactor = clamp(1.0 - (rE * rE) / max(r * r, rE * rE * 0.99), 0.0, 1.0);
      lensUv = uWhPos + whRel * lensFactor;
      skyVis = smoothstep(rP * 0.96, rE * 1.18, r);
    }

    vec2 sky = lensUv / max(uZoom, 0.5) + uOffset;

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
    float mwOut = 1.0 - exp(-(mwLuma + galLuma));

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

    float outL = clamp((mwOut + stars) * skyVis, 0.0, 1.0);
    if (uWhiteHole > 0.5) {
      vec2 wh = evalWhiteHole(whRel, rH, rP);
      outL = clamp(outL + wh.y + wh.x, 0.0, 1.0);
    }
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
let flowPhase = 0;
let twinklePhase = 0;
let meteor = null;
let nextMeteorAt = performance.now() + 9000;

const UNIFORM_NAMES = [
  'uRes', 'uTime', 'uDrift', 'uOffset',
  'uZoom', 'uAngle', 'uMilkyWay', 'uDensity', 'uTwinkle',
  'uWhiteHole', 'uWhPos', 'uWhSize', 'uWhTilt', 'uWhIntensity', 'uWhFlow', 'uWhJets'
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

function getWhPosSky(vw, vh) {
  const wh = state.config.whiteHole;
  const aspect = vw / Math.max(vh, 1);
  return { x: wh.offsetX * aspect * 0.5, y: -wh.offsetY * 0.5 };
}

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

export function stepUniverse(dt) {
  const u = state.config.universe;
  const mult = clamp(u.speedMult || 1, 1, 10);
  const effectiveSpeed = u.drift * mult;
  universeState.driftPhase += dt * effectiveSpeed;
  flowPhase += dt * (0.45 + u.drift * 0.85) * mult;
  // Damp twinkle scaling so 10x drift stays smooth instead of strobing
  twinklePhase += dt * (1 + (mult - 1) * 0.12);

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

  const now = performance.now();
  if (meteor) {
    meteor.t += dt / meteor.dur;
    if (meteor.t >= 1) {
      meteor = null;
      const baseCd = (15000 + Math.random() * 11000) / Math.pow(mult, 0.65);
      nextMeteorAt = now + Math.max(3500, baseCd);
    }
  } else if (!REDUCED_MOTION && effectiveSpeed >= 0.12 && now >= nextMeteorAt) {
    const leftToRight = Math.random() < 0.6;
    meteor = {
      x: leftToRight ? 0.08 + Math.random() * 0.45 : 0.46 + Math.random() * 0.42,
      y: 0.06 + Math.random() * 0.34,
      vx: (leftToRight ? 1 : -1) * (0.28 + Math.random() * 0.16),
      vy: 0.09 + Math.random() * 0.11,
      t: 0,
      dur: 0.48 + Math.random() * 0.32
    };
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

function drawWhiteHoleFallback(vw, vh) {
  const wh = state.config.whiteHole;
  const rH = Math.max(wh.size, 0.03) * vh;
  const cx = vw * 0.5 + wh.offsetX * vw * 0.5;
  const cy = vh * 0.5 + wh.offsetY * vh * 0.5;
  const sinT = Math.max(Math.sin((wh.tilt * Math.PI) / 180), 0.17);
  const inten = clamp(wh.intensity, 0, 2);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-DISK_ROLL_RAD);

  if (wh.jets && inten > 0.02) {
    const jLen = rH * 4.2;
    const jGrad = ctx.createLinearGradient(0, -jLen, 0, jLen);
    jGrad.addColorStop(0, 'rgba(255,255,255,0)');
    jGrad.addColorStop(0.35, `rgba(255,255,255,${0.12 * Math.min(1.4, inten)})`);
    jGrad.addColorStop(0.5, 'rgba(255,255,255,0)');
    jGrad.addColorStop(0.65, `rgba(255,255,255,${0.12 * Math.min(1.4, inten)})`);
    jGrad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.strokeStyle = jGrad;
    ctx.lineWidth = Math.max(1, rH * 0.06);
    ctx.beginPath();
    ctx.moveTo(0, -jLen);
    ctx.lineTo(0, jLen);
    ctx.stroke();
  }

  // Lensed double arch halo
  ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.45, 0.24 * inten)})`;
  ctx.lineWidth = rH * 0.28;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 1.48, 0, Math.PI * 2);
  ctx.stroke();

  // Back equatorial disk
  ctx.save();
  ctx.scale(1, sinT);
  const diskGrad = ctx.createRadialGradient(0, 0, rH * 1.85, 0, 0, rH * 4.6);
  diskGrad.addColorStop(0, `rgba(255,255,255,${Math.min(0.75, 0.42 * inten)})`);
  diskGrad.addColorStop(0.45, `rgba(255,255,255,${Math.min(0.45, 0.18 * inten)})`);
  diskGrad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = diskGrad;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 4.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Dark ISCO gap + razor-thin photon ring + pearl anti-horizon
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.arc(0, 0, rH * 1.24, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.lineWidth = Math.max(1.2, rH * 0.032);
  ctx.beginPath();
  ctx.arc(0, 0, rH * 1.18, 0, Math.PI * 2);
  ctx.stroke();

  const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, rH);
  coreGrad.addColorStop(0, '#fff');
  coreGrad.addColorStop(0.78, '#f0f0f0');
  coreGrad.addColorStop(1, '#c8c8c8');
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.arc(0, 0, rH, 0, Math.PI * 2);
  ctx.fill();

  // Front equatorial strip crossing over the lower gap
  ctx.save();
  ctx.beginPath();
  ctx.rect(-rH * 5, 0, rH * 10, rH * 5);
  ctx.clip();
  ctx.scale(1, sinT);
  const frontGrad = ctx.createRadialGradient(0, 0, rH * 1.85, 0, 0, rH * 4.2);
  frontGrad.addColorStop(0, `rgba(255,255,255,${Math.min(0.65, 0.34 * inten)})`);
  frontGrad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = frontGrad;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 4.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.restore();
}

function drawStarGroup(stars, vw, vh, u, countLimit, isWhiteHole) {
  const pxShiftX = (cam.tx / Math.max(vw, 1)) * u.parallax * 0.45;
  const pxShiftY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.45;
  const limit = Math.min(stars.length, countLimit);
  const aspect = vw / Math.max(vh, 1);
  const whPos = isWhiteHole ? getWhPosSky(vw, vh) : null;
  const rH = isWhiteHole ? Math.max(state.config.whiteHole.size, 0.03) : 0;
  const rE = rH * 1.38;

  for (let i = 0; i < limit; i++) {
    const s = stars[i];
    let nx = s.x - universeState.driftPhase * 0.012 * s.depth - pxShiftX * s.depth - u.offsetX * 0.28 * s.depth - universeState.wakeX * s.depth;
    let ny = s.y - universeState.driftPhase * 0.003 * s.depth - pxShiftY * s.depth - u.offsetY * 0.28 * s.depth - universeState.wakeY * s.depth;
    nx = ((nx % 1) + 1) % 1;
    ny = ((ny % 1) + 1) % 1;

    let sx = nx * vw;
    let sy = ny * vh;
    let whFade = 1;

    // Exact forward Schwarzschild primary image inverse to the shader backward lensing
    if (isWhiteHole) {
      const ux = nx * aspect - aspect * 0.5;
      const uy = 0.5 - ny;
      const dx = ux - whPos.x;
      const dy = uy - whPos.y;
      const beta = Math.hypot(dx, dy);
      if (beta < rH * 0.15) continue;
      const theta = 0.5 * (beta + Math.sqrt(beta * beta + 4 * rE * rE));
      const scale = theta / Math.max(beta, 0.0005);
      const lUx = whPos.x + dx * scale;
      const lUy = whPos.y + dy * scale;
      sx = (lUx + aspect * 0.5) * vh;
      sy = (0.5 - lUy) * vh;
      whFade = clamp((theta - rE * 1.02) / (rH * 0.45), 0, 1);
      if (whFade <= 0.02) continue;
    }

    const tw = 1 + u.twinkle * 0.12 * Math.sin(twinklePhase * s.freq + s.phase);
    const alpha = clamp(s.alpha * tw * whFade, 0, 1);
    if (alpha < 0.05) continue;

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

function drawMeteor(vw, vh) {
  if (!meteor) return;
  const p = meteor.t;
  const fade = Math.sin(Math.min(1, p) * Math.PI);
  const hx = (meteor.x + meteor.vx * p) * vw;
  const hy = (meteor.y + meteor.vy * p) * vh;
  const tx = hx - meteor.vx * 0.18 * vw;
  const ty = hy - meteor.vy * 0.18 * vh;

  const grad = ctx.createLinearGradient(hx, hy, tx, ty);
  grad.addColorStop(0, `rgba(255, 255, 255, ${fade * 0.52})`);
  grad.addColorStop(0.35, `rgba(255, 255, 255, ${fade * 0.18})`);
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');

  ctx.save();
  ctx.strokeStyle = grad;
  ctx.lineWidth = 0.85;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(hx, hy);
  ctx.stroke();

  ctx.fillStyle = `rgba(255, 255, 255, ${fade * 0.65})`;
  ctx.beginPath();
  ctx.arc(hx, hy, 1.0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function drawUniverse() {
  const { vw, vh } = state;
  const u = state.config.universe;
  const wh = state.config.whiteHole;
  const isWhiteHole = state.config.backdrop === 'whitehole';
  const effZoom = clamp(1 + (cam.z - 1) * u.parallax * 0.32, 0.72, 2.2);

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
    const whPos = getWhPosSky(vw, vh);

    uniGl.viewport(0, 0, rw, rh);
    uniGl.useProgram(uniProg);
    uniGl.bindVertexArray(uniVao);
    uniGl.uniform2f(uniUniforms.uRes, rw, rh);
    uniGl.uniform1f(uniUniforms.uTime, twinklePhase);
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
    uniGl.uniform1f(uniUniforms.uWhiteHole, isWhiteHole ? 1.0 : 0.0);
    uniGl.uniform2f(uniUniforms.uWhPos, whPos.x, whPos.y);
    uniGl.uniform1f(uniUniforms.uWhSize, wh.size);
    uniGl.uniform1f(uniUniforms.uWhTilt, (wh.tilt * Math.PI) / 180);
    uniGl.uniform1f(uniUniforms.uWhIntensity, wh.intensity);
    uniGl.uniform1f(uniUniforms.uWhFlow, flowPhase);
    uniGl.uniform1f(uniUniforms.uWhJets, wh.jets ? 1.0 : 0.0);
    uniGl.drawArrays(uniGl.TRIANGLES, 0, 3);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pool.universeCanvas, 0, 0, vw, vh);
    ctx.restore();
  } else {
    ctx.drawImage(ensureFallbackCanvas(), 0, 0, vw, vh);
    drawStarGroup(fallbackStars, vw, vh, u, Math.round(fallbackStars.length * clamp(u.density * 0.78, 0.25, 1)), isWhiteHole);
    if (isWhiteHole) drawWhiteHoleFallback(vw, vh);
  }

  drawStarGroup(heroStars, vw, vh, u, Math.round(heroStars.length * clamp(u.density * 0.78, 0.25, 1)), isWhiteHole);
  drawMeteor(vw, vh);
}