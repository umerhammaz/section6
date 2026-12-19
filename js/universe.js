import { UNIVERSE_MAX_TEX_DIM, REDUCED_MOTION, clamp } from './config.js';
import { ctx, state, pool, cam, pointer, universeState } from './state.js';

const HERO_STAR_COUNT = 280;
const FALLBACK_STAR_COUNT = 360;
const FALLBACK_MAX_DIM = 1440;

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
      p = rot * p * 2.05 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }

  float ridgedFbm(vec2 p) {
    float v = 0.0;
    float a = 0.55;
    mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
    for (int i = 0; i < 4; i++) {
      float n = 1.0 - abs(vnoise(p) * 2.0 - 1.0);
      v += a * n * n;
      p = rot * p * 2.12 + vec2(4.3, -2.9);
      a *= 0.5;
    }
    return v;
  }

  // Crisp monochrome 2-arm logarithmic spiral galaxies contained safely inside each cell
  float galaxyLayer(vec2 p) {
    vec2 sp = p * 0.78;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    if (hash21(id + 83.3) < 0.80) return 0.0;
    vec2 h = hash22(id + 41.7);
    vec2 c = 0.32 + 0.36 * h;
    float ang = hash21(id + 12.4) * 6.28318;
    float ca = cos(ang);
    float sa = sin(ang);
    vec2 d = f - c;
    vec2 rd = vec2(ca * d.x - sa * d.y, sa * d.x + ca * d.y);
    float tilt = 0.26 + 0.40 * hash21(id + 55.1);
    vec2 gd = vec2(rd.x, rd.y / tilt);
    float r = max(length(gd), 0.0005);
    float safeX = abs(gd.x) < 0.0001 ? 0.0001 : gd.x;
    float spiral = 0.5 + 0.5 * sin(2.0 * atan(gd.y, safeX) + 5.8 * log(r + 0.03) + h.x * 6.28318);
    float arm = smoothstep(0.015, 0.075, r) * exp(-r * 16.5) * pow(max(spiral, 0.0), 2.0);
    float disk = exp(-r * 23.0);
    float nuc = exp(-r * 56.0);
    return arm * 0.36 + disk * 0.09 + nuc * 0.62;
  }

  // Pixel-size-locked pure white star layer with dual-wave scintillation and optical flares
  float starLayer(vec2 p, float scale, float thresh, float bandBoost, float twGain, float haloGain, float spikeGain, float sizeBias) {
    vec2 sp = p * scale;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    vec2 h = hash22(id);
    vec2 center = 0.22 + 0.56 * h;
    float presence = hash21(id + 19.31);
    float effThresh = clamp(thresh - bandBoost, 0.04, 0.992);
    if (presence < effThresh) return 0.0;

    vec2 dv = f - center;
    float d = length(dv);
    float mag = clamp((presence - effThresh) / max(1.0 - effThresh, 0.001), 0.0, 1.0);
    float magPow = pow(max(mag, 0.0), 1.65);

    float cellPx = (uRes.y * max(uZoom, 0.5)) / scale;
    float onePx = 1.0 / max(cellPx, 1.0);
    float coreR = onePx * (sizeBias + 0.85 * magPow);
    float core = exp(-(d * d) / max(coreR * coreR, 0.00001));
    float halo = haloGain > 0.0 ? exp(-d / max(onePx * (2.6 + 5.6 * magPow), 0.0001)) * haloGain * magPow : 0.0;

    float spikes = 0.0;
    if (spikeGain > 0.0 && mag > 0.54) {
      float spLen = onePx * (6.5 + 15.0 * magPow);
      float spW = onePx * 0.56;
      float spH = exp(-abs(dv.y) / max(spW, 0.0001)) * exp(-abs(dv.x) / max(spLen, 0.001));
      float spV = exp(-abs(dv.x) / max(spW, 0.0001)) * exp(-abs(dv.y) / max(spLen, 0.001));
      spikes = (spH + spV) * spikeGain * (mag - 0.54) * 2.15;
    }

    float cellFade = 1.0 - smoothstep(0.16, 0.23, d);
    float freq = 1.1 + h.x * 4.2;
    float ph = h.y * 6.28318;
    float twWave = 0.65 * sin(uTime * freq + ph) + 0.35 * sin(uTime * freq * 2.17 + ph * 1.7);
    float tw = 1.0 + twGain * 0.42 * twWave;
    return (core * (0.52 + 1.35 * magPow) + halo + spikes) * cellFade * max(tw, 0.14);
  }

  void main() {
    float aspect = uRes.x / max(uRes.y, 1.0);
    vec2 uv = (vUv - 0.5) * vec2(aspect, 1.0);
    vec2 sky = uv / max(uZoom, 0.5) + uOffset;

    float ca = cos(uAngle);
    float sa = sin(uAngle);
    vec2 g = vec2(ca * sky.x - sa * sky.y, sa * sky.x + ca * sky.y);

    // Subtle high-contrast monochrome Milky Way carved by pitch-black dust rifts
    float mwLuma = 0.0;
    float band = 0.0;
    float trans = 1.0;
    if (uMilkyWay > 0.005) {
      vec2 gSlow = g + uDrift * 0.07;
      float latWarp = (fbm(gSlow * 1.15 + vec2(3.1, -1.7)) - 0.5) * 0.24;
      float lat = gSlow.y + latWarp;
      band = exp(-lat * lat * 18.0);
      float coreWave = pow(max(0.5 + 0.5 * cos(gSlow.x * 1.02 + 0.4), 0.0), 2.6);
      float coreBulge = exp(-lat * lat * 30.0) * (0.24 + 0.76 * coreWave);

      float cloud = fbm(gSlow * vec2(2.8, 5.4) + vec2(7.3, 2.1));
      float fine = ridgedFbm(gSlow * vec2(5.6, 10.4) - vec2(4.2, 8.7));
      float filaments = pow(clamp(fine, 0.0, 1.0), 1.85);
      float dustRaw = ridgedFbm(gSlow * vec2(3.8, 9.2) + vec2(11.4, -5.2));
      float dust = smoothstep(0.28, 0.68, dustRaw) * exp(-lat * lat * 26.0);
      trans = exp(-dust * 3.4);

      float dustSpark = pow(max(hash21(floor(gSlow * 240.0) + 14.0), 0.0), 12.0) * 1.65;
      float mwHaze = band * smoothstep(0.32, 0.85, cloud) * 0.22;
      float mwWisps = band * filaments * 0.42;
      float mwCore = coreBulge * (0.22 + 0.78 * cloud) * 0.58;
      float mwSpark = band * dustSpark * (0.35 + 0.65 * fine);

      mwLuma = max((mwHaze + mwWisps + mwCore + mwSpark) * trans * uMilkyWay - 0.012, 0.0);
    }

    float galLuma = max(galaxyLayer(sky + uDrift * 0.04) - 0.008, 0.0);
    float mwOut = 1.0 - exp(-(mwLuma + galLuma) * 1.08);

    float dens = clamp(uDensity, 0.2, 2.0);
    float bandBoost = band * trans * 0.36 * min(uMilkyWay, 1.4);
    float tDust = clamp(0.84 - 0.19 * dens, 0.30, 0.94);
    float tPin  = clamp(0.75 - 0.20 * dens, 0.24, 0.90);
    float tSpec = clamp(0.83 - 0.14 * dens, 0.36, 0.93);
    float tMid  = clamp(0.89 - 0.09 * dens, 0.50, 0.95);
    float tFore = clamp(0.935 - 0.05 * dens, 0.66, 0.97);
    float tHero = clamp(0.958 - 0.03 * dens, 0.76, 0.985);

    float stars = 0.0;
    if (band * trans > 0.01) {
      stars += starLayer(sky + uDrift * 0.14, 110.0, tDust, bandBoost * 1.35, uTwinkle * 0.30, 0.0, 0.0, 0.64) * (band * trans * 1.15);
    }
    stars += starLayer(sky + uDrift * 0.20 + 2.3, 74.0, tPin, bandBoost * 0.95, uTwinkle * 0.35, 0.0, 0.0, 0.60) * 0.78;
    stars += starLayer(sky + uDrift * 0.32 + 5.7, 46.0, tSpec, bandBoost * 0.75, uTwinkle * 0.62, 0.12, 0.0, 0.66) * 0.96;
    stars += starLayer(sky * 1.08 + uDrift * 0.46 - 9.3, 28.0, tMid, bandBoost * 0.45, uTwinkle * 0.85, 0.24, 0.0, 0.74) * 1.12;
    stars += starLayer(sky * 1.22 + uDrift * 0.66 + 13.1, 16.5, tFore, bandBoost * 0.20, uTwinkle * 1.05, 0.36, 0.0, 0.84) * 1.26;
    stars += starLayer(sky * 1.38 + uDrift * 0.88 - 17.4, 9.5, tHero, 0.0, uTwinkle * 1.22, 0.48, 0.86, 0.92) * 1.42;

    float outL = clamp(mwOut + stars, 0.0, 1.0);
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
let meteor = null;
let nextMeteorAt = performance.now() + 1800;

const UNIFORM_NAMES = [
  'uRes', 'uTime', 'uDrift', 'uOffset',
  'uZoom', 'uAngle', 'uMilkyWay', 'uDensity', 'uTwinkle'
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
    const depth = 0.24 + Math.pow(rand(), 1.3) * 0.76;
    const isHero = i < 28;
    list.push({
      x: rand(),
      y: rand(),
      depth,
      size: isHero ? 1.15 + rand() * 0.95 : 0.42 + Math.pow(rand(), 2.35) * 1.08,
      alpha: isHero ? 0.92 + rand() * 0.08 : 0.44 + rand() * 0.54,
      phase: rand() * Math.PI * 2,
      freq: 1.0 + rand() * 3.6,
      spiked: isHero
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
  const targetWx = activeWake ? (pointer.x / vw - 0.5) * u.cursorWake * 0.14 : 0;
  const targetWy = activeWake ? (pointer.y / vh - 0.5) * u.cursorWake * 0.14 : 0;
  const wk = 1 - Math.exp(-5.0 * dt);
  universeState.wakeX += (targetWx - universeState.wakeX) * wk;
  universeState.wakeY += (targetWy - universeState.wakeY) * wk;

  const now = performance.now();
  if (meteor) {
    meteor.t += dt / meteor.dur;
    if (meteor.t >= 1) {
      meteor = null;
      nextMeteorAt = now + 3000 + Math.random() * 3500;
    }
  } else if (!REDUCED_MOTION && u.drift >= 0.10 && now >= nextMeteorAt) {
    const leftToRight = Math.random() < 0.6;
    meteor = {
      x: leftToRight ? 0.05 + Math.random() * 0.48 : 0.48 + Math.random() * 0.46,
      y: 0.05 + Math.random() * 0.36,
      vx: (leftToRight ? 1 : -1) * (0.30 + Math.random() * 0.20),
      vy: 0.10 + Math.random() * 0.14,
      t: 0,
      dur: 0.50 + Math.random() * 0.38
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
    const m = Math.min(1, u.milkyWay * 0.75);

    const bandGrad = fc.createLinearGradient(0, -bandH, 0, bandH);
    bandGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0)');
    bandGrad.addColorStop(0.32, `rgba(255, 255, 255, ${0.10 * m})`);
    bandGrad.addColorStop(0.50, `rgba(255, 255, 255, ${0.28 * m})`);
    bandGrad.addColorStop(0.68, `rgba(255, 255, 255, ${0.10 * m})`);
    bandGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = bandGrad;
    fc.fillRect(-span, -bandH, span * 2, bandH * 2);

    const core = fc.createRadialGradient(0, 0, 0, 0, 0, bandH * 1.15);
    core.addColorStop(0, `rgba(255, 255, 255, ${0.42 * m})`);
    core.addColorStop(0.5, `rgba(255, 255, 255, ${0.12 * m})`);
    core.addColorStop(1, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = core;
    fc.fillRect(-span, -bandH * 1.2, span * 2, bandH * 2.4);

    // High-contrast pitch-black Great Rift dust lane
    const rift = fc.createLinearGradient(0, -bandH * 0.16, 0, bandH * 0.16);
    rift.addColorStop(0, 'rgba(0, 0, 0, 0)');
    rift.addColorStop(0.5, `rgba(0, 0, 0, ${0.86 * m})`);
    rift.addColorStop(1, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = rift;
    fc.fillRect(-span, -bandH * 0.16, span * 2, bandH * 0.32);
    fc.restore();
  }
  return fallbackCanvas;
}

function drawFlareCross(sx, sy, ray, thick, alpha) {
  ctx.fillStyle = `rgba(255,255,255,${alpha})`;
  ctx.beginPath();
  ctx.moveTo(sx - ray, sy);
  ctx.quadraticCurveTo(sx, sy - thick, sx + ray, sy);
  ctx.quadraticCurveTo(sx, sy + thick, sx - ray, sy);
  ctx.moveTo(sx, sy - ray);
  ctx.quadraticCurveTo(sx - thick, sy, sx, sy + ray);
  ctx.quadraticCurveTo(sx + thick, sy, sx, sy - ray);
  ctx.fill();
}

function drawStarGroup(stars, nowSec, vw, vh, u, countLimit) {
  const pxRatio = Math.min(vw, vh);
  const pxShiftX = (cam.tx / Math.max(vw, 1)) * u.parallax * 0.45;
  const pxShiftY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.45;
  const ptrNx = pointer.x / Math.max(vw, 1);
  const ptrNy = pointer.y / Math.max(vh, 1);
  const wakeOn = u.cursorWake > 0.01 && !state.drag;
  const limit = Math.min(stars.length, countLimit);

  for (let i = 0; i < limit; i++) {
    const s = stars[i];
    let nx = s.x - universeState.driftPhase * 0.016 * s.depth - pxShiftX * s.depth - u.offsetX * 0.28 * s.depth - universeState.wakeX * s.depth;
    let ny = s.y - universeState.driftPhase * 0.004 * s.depth - pxShiftY * s.depth - u.offsetY * 0.28 * s.depth - universeState.wakeY * s.depth;
    nx = ((nx % 1) + 1) % 1;
    ny = ((ny % 1) + 1) % 1;

    let sx = nx * vw;
    let sy = ny * vh;
    let glowBoost = 0;
    if (wakeOn && s.depth > 0.42) {
      const dx = nx - ptrNx;
      const dy = ny - ptrNy;
      const d2 = dx * dx + dy * dy;
      if (d2 > 0.00001 && d2 < 0.036) {
        const proximity = 1 - d2 / 0.036;
        const push = proximity * 0.013 * u.cursorWake * s.depth;
        const d = Math.sqrt(d2);
        sx += (dx / d) * push * pxRatio;
        sy += (dy / d) * push * pxRatio;
        glowBoost = proximity * 0.45 * u.cursorWake;
      }
    }

    const tw = 1 + u.twinkle * 0.34 * Math.sin(nowSec * s.freq + s.phase);
    const alpha = clamp(s.alpha * tw + glowBoost * 0.4, 0.14, 1);

    if (s.spiked) {
      const glint = u.twinkle > 0.05
        ? Math.pow(Math.max(0, Math.sin(nowSec * s.freq * 0.72 + s.phase)), 10) * Math.min(1, u.twinkle)
        : 0;
      const haloR = s.size * (7.2 + glint * 3.8 + glowBoost * 3.0);
      const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
      halo.addColorStop(0, `rgba(255,255,255,${clamp(alpha * 0.68 + glint * 0.24, 0, 1)})`);
      halo.addColorStop(0.28, `rgba(255,255,255,${clamp(alpha * 0.18 + glint * 0.10, 0, 1)})`);
      halo.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
      ctx.fill();

      const ray = s.size * (10.5 + glint * 8.0 + glowBoost * 4.5) * (0.78 + 0.22 * tw);
      drawFlareCross(sx, sy, ray, Math.max(0.42, s.size * 0.36), clamp(alpha * 0.65 + glint * 0.3, 0, 1));
    } else if (glowBoost > 0.06) {
      const haloR = s.size * (4.2 + glowBoost * 2.5);
      const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
      halo.addColorStop(0, `rgba(255,255,255,${clamp(glowBoost * 0.6, 0, 0.75)})`);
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
  const tx = hx - meteor.vx * 0.25 * vw;
  const ty = hy - meteor.vy * 0.25 * vh;

  const grad = ctx.createLinearGradient(hx, hy, tx, ty);
  grad.addColorStop(0, `rgba(255, 255, 255, ${fade})`);
  grad.addColorStop(0.24, `rgba(255, 255, 255, ${fade * 0.52})`);
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');

  ctx.save();
  ctx.strokeStyle = grad;
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(hx, hy);
  ctx.stroke();

  const headGlow = ctx.createRadialGradient(hx, hy, 0, hx, hy, 8);
  headGlow.addColorStop(0, `rgba(255, 255, 255, ${fade})`);
  headGlow.addColorStop(0.35, `rgba(255, 255, 255, ${fade * 0.35})`);
  headGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = headGlow;
  ctx.beginPath();
  ctx.arc(hx, hy, 8, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = `rgba(255, 255, 255, ${fade})`;
  ctx.beginPath();
  ctx.arc(hx, hy, 1.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function drawUniverse(now) {
  const { vw, vh } = state;
  const u = state.config.universe;
  const nowSec = now * 0.001;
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

    uniGl.viewport(0, 0, rw, rh);
    uniGl.useProgram(uniProg);
    uniGl.bindVertexArray(uniVao);
    uniGl.uniform2f(uniUniforms.uRes, rw, rh);
    uniGl.uniform1f(uniUniforms.uTime, nowSec);
    uniGl.uniform2f(uniUniforms.uDrift, universeState.driftPhase * 0.018, universeState.driftPhase * 0.005);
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
    uniGl.drawArrays(uniGl.TRIANGLES, 0, 3);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pool.universeCanvas, 0, 0, vw, vh);
    ctx.restore();
  } else {
    ctx.drawImage(ensureFallbackCanvas(), 0, 0, vw, vh);
    drawStarGroup(fallbackStars, nowSec, vw, vh, u, Math.round(fallbackStars.length * clamp(u.density * 0.85, 0.25, 1)));
  }

  drawStarGroup(heroStars, nowSec, vw, vh, u, Math.round(heroStars.length * clamp(u.density * 0.85, 0.25, 1)));
  drawMeteor(vw, vh);
}