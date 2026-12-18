import { UNIVERSE_MAX_TEX_DIM, REDUCED_MOTION, clamp } from './config.js';
import { ctx, state, pool, cam, pointer, universeState } from './state.js';

const HERO_STAR_COUNT = 190;
const FALLBACK_STAR_COUNT = 170;
const FALLBACK_MAX_DIM = 1280;
const SPECTRAL_PALETTE = [
  [155, 184, 255], // O/B blue-white
  [212, 224, 255], // B/A ice-white
  [248, 249, 255], // A pure white
  [255, 241, 214], // F/G pale cream
  [255, 210, 161], // K warm amber
  [255, 176, 122]  // M soft orange
];
const SPECTRAL_CDF = [0.06, 0.16, 0.34, 0.56, 0.78, 1.0];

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
      p = rot * p * 2.04 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }

  vec3 spectralColor(float t) {
    if (t < 0.16) return mix(vec3(0.60, 0.72, 1.00), vec3(0.84, 0.89, 1.00), t / 0.16);
    if (t < 0.45) return mix(vec3(0.84, 0.89, 1.00), vec3(1.00, 0.96, 0.88), (t - 0.16) / 0.29);
    if (t < 0.76) return mix(vec3(1.00, 0.96, 0.88), vec3(1.00, 0.82, 0.62), (t - 0.45) / 0.31);
    return mix(vec3(1.00, 0.82, 0.62), vec3(1.00, 0.67, 0.46), (t - 0.76) / 0.24);
  }

  vec3 galaxyLayer(vec2 p) {
    vec2 sp = p * 0.72;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    if (hash21(id + 83.3) < 0.84) return vec3(0.0);
    vec2 h = hash22(id + 41.7);
    vec2 c = 0.30 + 0.40 * h;
    float ang = hash21(id + 12.4) * 6.28318;
    float ca = cos(ang);
    float sa = sin(ang);
    vec2 d = f - c;
    vec2 rd = vec2(ca * d.x - sa * d.y, sa * d.x + ca * d.y);
    float tilt = 0.24 + 0.42 * hash21(id + 55.1);
    float r = length(vec2(rd.x, rd.y / tilt));
    float disk = exp(-r * 13.5);
    float nuc = exp(-r * 38.0);
    vec3 tint = mix(vec3(0.55, 0.66, 0.95), vec3(0.98, 0.82, 0.62), hash21(id + 9.2));
    return (tint * disk * 0.08 + vec3(1.0, 0.92, 0.78) * nuc * 0.14);
  }

  vec3 starLayer(vec2 p, float scale, float thresh, float glowSize, float bandBoost, float twGain) {
    vec2 sp = p * scale;
    vec2 id = floor(sp);
    vec2 f = fract(sp);
    vec2 h = hash22(id);
    // Keep center inside [0.24, 0.76] so halos stay inside the cell without a 3x3 scan
    vec2 center = 0.24 + 0.52 * h;
    float presence = hash21(id + 19.31);
    float effThresh = clamp(thresh - bandBoost, 0.08, 0.992);
    if (presence < effThresh) return vec3(0.0);

    float d = length(f - center);
    float mag = (presence - effThresh) / max(1.0 - effThresh, 0.001);
    mag = mag * mag;
    float core = 1.0 - smoothstep(0.0, glowSize, d);
    float halo = exp(-(d * d) / max(glowSize * glowSize * 2.6, 0.0001)) * 0.40;
    float tw = 1.0 + twGain * 0.28 * sin(uTime * (1.1 + h.x * 3.6) + h.y * 6.28318);
    vec3 col = spectralColor(hash21(id + 73.17));
    return col * (core + halo) * (0.20 + 1.15 * mag) * max(tw, 0.18);
  }

  void main() {
    float aspect = uRes.x / max(uRes.y, 1.0);
    vec2 uv = (vUv - 0.5) * vec2(aspect, 1.0);
    vec2 sky = uv / max(uZoom, 0.5) + uOffset;

    float ca = cos(uAngle);
    float sa = sin(uAngle);
    vec2 g = vec2(ca * sky.x - sa * sky.y, sa * sky.x + ca * sky.y);

    vec3 col = mix(vec3(0.007, 0.010, 0.022), vec3(0.016, 0.022, 0.048), clamp(1.0 - length(uv) * 0.85, 0.0, 1.0));

    float band = 0.0;
    float trans = 1.0;
    if (uMilkyWay > 0.005) {
      vec2 gSlow = g + uDrift * 0.08;
      float lat = gSlow.y + (fbm(gSlow * 1.45 + vec2(3.1, -1.7)) - 0.5) * 0.24;
      band = exp(-lat * lat * 10.5);
      float wideBand = exp(-lat * lat * 3.2);
      float coreWave = pow(max(0.5 + 0.5 * cos(gSlow.x * 1.05 + 0.35), 0.0), 2.2);
      float coreBulge = exp(-lat * lat * 22.0) * (0.28 + 0.72 * coreWave);

      float cloud = fbm(gSlow * vec2(2.6, 5.2) + vec2(7.3, 2.1));
      float fine = fbm(gSlow * vec2(6.4, 11.2) - vec2(4.2, 8.7));
      float dustRaw = fbm(gSlow * vec2(3.8, 9.4) + vec2(11.4, -5.2));
      float dust = smoothstep(0.36, 0.76, dustRaw) * exp(-lat * lat * 32.0);
      trans = exp(-dust * 1.85);

      vec3 armCol = vec3(0.16, 0.25, 0.50) * wideBand * (0.38 + 0.62 * cloud);
      vec3 coreCol = vec3(0.95, 0.72, 0.44) * coreBulge * (0.32 + 0.78 * cloud);
      vec3 cyanCol = vec3(0.16, 0.46, 0.66) * band * smoothstep(0.42, 0.82, fine) * 0.48;
      vec3 roseCol = vec3(0.62, 0.24, 0.42) * band * smoothstep(0.58, 0.88, cloud * fine * 1.65) * 0.58;
      vec3 starCloud = vec3(0.66, 0.74, 0.90) * band * (0.22 + 0.78 * fine) * 0.34;

      vec3 mw = (armCol + (coreCol + cyanCol + roseCol + starCloud) * trans) * uMilkyWay;
      col += mw * (0.65 + 0.35 * (0.35 + 0.65 * trans));
    }

    col += galaxyLayer(sky + uDrift * 0.05);

    float densScale = clamp(uDensity, 0.2, 2.0);
    float bandBoost = band * trans * 0.16 * min(uMilkyWay, 1.3);
    float t1 = clamp(0.90 - 0.14 * densScale, 0.45, 0.94);
    float t2 = clamp(0.93 - 0.10 * densScale, 0.55, 0.96);
    float t3 = clamp(0.95 - 0.06 * densScale, 0.68, 0.97);
    float t4 = clamp(0.975 - 0.025 * densScale, 0.82, 0.985);

    col += starLayer(sky + uDrift * 0.18, 44.0, t1, 0.09, bandBoost, uTwinkle * 0.25) * 0.62;
    col += starLayer(sky + uDrift * 0.34 + 5.7, 26.0, t2, 0.10, bandBoost * 0.75, uTwinkle * 0.55) * 0.82;
    col += starLayer(sky * 1.15 + uDrift * 0.56 - 9.3, 15.0, t3, 0.11, bandBoost * 0.35, uTwinkle * 0.85) * 0.95;
    col += starLayer(sky * 1.35 + uDrift * 0.82 + 13.1, 8.5, t4, 0.13, 0.0, uTwinkle) * 1.15;

    col = col / (1.0 + col * 0.42);
    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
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
let nextMeteorAt = performance.now() + 7000;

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

function pickSpectralRGB(r) {
  for (let i = 0; i < SPECTRAL_CDF.length; i++) {
    if (r <= SPECTRAL_CDF[i]) return SPECTRAL_PALETTE[i];
  }
  return SPECTRAL_PALETTE[2];
}

function buildStarList(count, seed) {
  const rand = mulberry32(seed);
  const list = [];
  for (let i = 0; i < count; i++) {
    const depth = 0.25 + Math.pow(rand(), 1.35) * 0.75;
    const isHero = i < 18;
    list.push({
      x: rand(),
      y: rand(),
      depth,
      size: isHero ? 1.55 + rand() * 1.15 : 0.65 + Math.pow(rand(), 2.2) * 1.25,
      alpha: isHero ? 0.85 + rand() * 0.15 : 0.35 + rand() * 0.55,
      phase: rand() * Math.PI * 2,
      freq: 0.9 + rand() * 2.8,
      rgb: pickSpectralRGB(rand()),
      spiked: i < 14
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
      nextMeteorAt = now + 8000 + Math.random() * 10000;
    }
  } else if (!REDUCED_MOTION && u.drift >= 0.15 && now >= nextMeteorAt) {
    const leftToRight = Math.random() < 0.65;
    meteor = {
      x: leftToRight ? 0.08 + Math.random() * 0.45 : 0.48 + Math.random() * 0.42,
      y: 0.06 + Math.random() * 0.35,
      vx: (leftToRight ? 1 : -1) * (0.24 + Math.random() * 0.16),
      vy: 0.10 + Math.random() * 0.12,
      t: 0,
      dur: 0.65 + Math.random() * 0.45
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
  const bg = fc.createRadialGradient(fw * 0.5, fh * 0.5, fw * 0.05, fw * 0.5, fh * 0.5, Math.max(fw, fh) * 0.72);
  bg.addColorStop(0, '#070b18');
  bg.addColorStop(1, '#020308');
  fc.fillStyle = bg;
  fc.fillRect(0, 0, fw, fh);

  if (u.milkyWay > 0.01) {
    fc.save();
    fc.translate(fw * 0.5, fh * 0.5);
    fc.rotate((u.angle * Math.PI) / 180);
    const span = Math.hypot(fw, fh) * 0.72;
    const bandH = Math.max(fw, fh) * 0.30;
    const bandGrad = fc.createLinearGradient(0, -bandH, 0, bandH);
    const m = Math.min(1, u.milkyWay * 0.7);
    bandGrad.addColorStop(0.0, 'rgba(30, 52, 108, 0)');
    bandGrad.addColorStop(0.32, `rgba(48, 76, 145, ${0.24 * m})`);
    bandGrad.addColorStop(0.50, `rgba(182, 148, 108, ${0.30 * m})`);
    bandGrad.addColorStop(0.68, `rgba(44, 72, 138, ${0.22 * m})`);
    bandGrad.addColorStop(1.0, 'rgba(30, 52, 108, 0)');
    fc.fillStyle = bandGrad;
    fc.fillRect(-span, -bandH, span * 2, bandH * 2);

    const core = fc.createRadialGradient(0, 0, 0, 0, 0, bandH * 1.15);
    core.addColorStop(0, `rgba(245, 198, 134, ${0.38 * m})`);
    core.addColorStop(0.5, `rgba(98, 118, 178, ${0.14 * m})`);
    core.addColorStop(1, 'rgba(0, 0, 0, 0)');
    fc.fillStyle = core;
    fc.fillRect(-span, -bandH * 1.2, span * 2, bandH * 2.4);

    // Subtle dark dust lane through galactic equator
    const rift = fc.createLinearGradient(0, -bandH * 0.22, 0, bandH * 0.22);
    rift.addColorStop(0, 'rgba(3, 5, 12, 0)');
    rift.addColorStop(0.5, `rgba(3, 5, 12, ${0.42 * m})`);
    rift.addColorStop(1, 'rgba(3, 5, 12, 0)');
    fc.fillStyle = rift;
    fc.fillRect(-span, -bandH * 0.22, span * 2, bandH * 0.44);
    fc.restore();
  }
  return fallbackCanvas;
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
    if (wakeOn && s.depth > 0.48) {
      const dx = nx - ptrNx;
      const dy = ny - ptrNy;
      const d2 = dx * dx + dy * dy;
      if (d2 > 0.00001 && d2 < 0.032) {
        const push = (1 - d2 / 0.032) * 0.012 * u.cursorWake * s.depth;
        const d = Math.sqrt(d2);
        sx += (dx / d) * push * pxRatio;
        sy += (dy / d) * push * pxRatio;
      }
    }

    const tw = 1 + u.twinkle * 0.25 * Math.sin(nowSec * s.freq + s.phase);
    const alpha = clamp(s.alpha * tw, 0.08, 1);
    const [r, g, b] = s.rgb;

    if (s.spiked) {
      const haloR = s.size * 5.2;
      const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
      halo.addColorStop(0, `rgba(${r},${g},${b},${alpha * 0.48})`);
      halo.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
      ctx.fill();

      const ray = s.size * 6.5 * (0.75 + 0.25 * tw);
      ctx.strokeStyle = `rgba(${r},${g},${b},${alpha * 0.36})`;
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(sx - ray, sy);
      ctx.lineTo(sx + ray, sy);
      ctx.moveTo(sx, sy - ray);
      ctx.lineTo(sx, sy + ray);
      ctx.stroke();
    }

    ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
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
  const tx = hx - meteor.vx * 0.22 * vw;
  const ty = hy - meteor.vy * 0.22 * vh;
  const grad = ctx.createLinearGradient(hx, hy, tx, ty);
  grad.addColorStop(0, `rgba(240, 248, 255, ${fade * 0.85})`);
  grad.addColorStop(0.35, `rgba(180, 212, 255, ${fade * 0.32})`);
  grad.addColorStop(1, 'rgba(180, 212, 255, 0)');
  ctx.save();
  ctx.strokeStyle = grad;
  ctx.lineWidth = 1.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(hx, hy);
  ctx.stroke();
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

    ctx.drawImage(pool.universeCanvas, 0, 0, vw, vh);
  } else {
    ctx.drawImage(ensureFallbackCanvas(), 0, 0, vw, vh);
    drawStarGroup(fallbackStars, nowSec, vw, vh, u, Math.round(fallbackStars.length * clamp(u.density * 0.75, 0.25, 1)));
  }

  drawStarGroup(heroStars, nowSec, vw, vh, u, Math.round(heroStars.length * clamp(u.density * 0.65, 0.25, 1)));
  drawMeteor(vw, vh);
}