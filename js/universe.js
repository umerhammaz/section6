import { UNIVERSE_MAX_TEX_DIM, REDUCED_MOTION, clamp } from './config.js';
import { ctx, state, pool, cam, pointer, universeState } from './state.js';

const HERO_STAR_COUNT = 140;
const FALLBACK_STAR_COUNT = 220;
const FALLBACK_MAX_DIM = 1440;
const DISK_ROLL_RAD = -0.22;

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

  // Smooth sky evaluation with zero quantized dust blocks
  float sampleSky(vec2 sky) {
    float ca = cos(uAngle);
    float sa = sin(uAngle);
    vec2 g = vec2(ca * sky.x - sa * sky.y, sa * sky.x + ca * sky.y);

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
      float detail = fbm(gSlow * vec2(5.8, 10.6) - vec2(4.2, 8.7));
      float dustRaw = fbm(gSlow * vec2(3.6, 8.4) + vec2(11.4, -5.2));
      float dust = smoothstep(0.38, 0.78, dustRaw) * exp(-lat * lat * 28.0);
      trans = exp(-dust * 2.35);

      float mwCloud = band * smoothstep(0.28, 0.86, cloud) * (0.55 + 0.45 * detail) * 0.14;
      float mwCore = coreBulge * (0.35 + 0.65 * cloud) * 0.24;
      mwLuma = max((mwCloud + mwCore) * trans * uMilkyWay - 0.008, 0.0);
    }

    float galLuma = max(galaxyLayer(sky + uDrift * 0.04) - 0.005, 0.0);
    float mwOut = 1.0 - exp(-(mwLuma + galLuma));

    float dens = clamp(uDensity, 0.2, 2.0);
    float bandBoost = band * trans * 0.20 * min(uMilkyWay, 1.3);
    float tDust   = clamp(0.89 - 0.12 * dens, 0.55, 0.96);
    float tPin    = clamp(0.84 - 0.10 * dens, 0.52, 0.94);
    float tSpec   = clamp(0.89 - 0.08 * dens, 0.64, 0.96);
    float tMid    = clamp(0.935 - 0.05 * dens, 0.75, 0.97);
    float tBright = clamp(0.970 - 0.02 * dens, 0.88, 0.99);

    float stars = 0.0;
    if (band * trans > 0.02) {
      stars += starLayer(sky + uDrift * 0.12, 132.0, tDust, bandBoost * 1.15, uTwinkle * 0.20, 0.0, 0.48) * (band * trans * 0.52);
    }
    stars += starLayer(sky + uDrift * 0.18 + 2.3, 82.0, tPin, bandBoost * 0.80, uTwinkle * 0.25, 0.0, 0.50) * 0.48;
    stars += starLayer(sky + uDrift * 0.30 + 5.7, 48.0, tSpec, bandBoost * 0.55, uTwinkle * 0.50, 0.03, 0.56) * 0.74;
    stars += starLayer(sky * 1.08 + uDrift * 0.44 - 9.3, 26.0, tMid, bandBoost * 0.28, uTwinkle * 0.72, 0.08, 0.64) * 0.96;
    stars += starLayer(sky * 1.24 + uDrift * 0.64 + 13.1, 12.5, tBright, 0.0, uTwinkle * 0.90, 0.18, 0.78) * 1.18;

    return clamp(mwOut + stars, 0.0, 1.0);
  }

  float acesFilmic(float x) {
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
  }

  // Turbulent relativistic outward-spiraling expulsion disk with Doppler beaming
  vec2 evalDiskCrossing(vec3 hit, vec3 toCam) {
    float r = length(hit.xz);
    float rIn = 1.92;
    float rOut = 11.8;
    if (r < rIn * 0.88 || r > rOut) return vec2(0.0);

    float env = smoothstep(rIn * 0.88, rIn + 0.85, r)
              * exp(-max(r - rIn, 0.0) * 0.34)
              * (1.0 - smoothstep(rOut - 3.6, rOut, r));

    float safeX = abs(hit.x) < 0.0001 ? 0.0001 : hit.x;
    float phi = atan(hit.z, safeX);
    float lr = log(max(r, 0.5));
    // cos/sin wrapping avoids any -pi/+pi seam across the equatorial plane
    float spin = phi + 2.9 * lr - (uWhFlow * 0.68) / pow(max(r * 0.30, 0.42), 0.72);
    float warp = fbm(vec2(cos(spin) * 1.6, sin(spin) * 1.6) + vec2(lr * 2.2 - uWhFlow * 0.42, 3.1));
    float s2 = spin * 2.0 + warp * 1.6;
    float nA = fbm(vec2(cos(spin + warp * 0.7) * 2.1, sin(spin + warp * 0.7) * 2.1) + vec2(lr * 3.1 - uWhFlow * 0.55, -1.4));
    float nB = fbm(vec2(cos(s2) * 3.2, sin(s2) * 3.2) + vec2(lr * 5.2 - uWhFlow * 0.90, 2.7));
    float gas = mix(nA, nB, 0.46);
    float streaks = 0.22 + 0.78 * smoothstep(0.24, 0.86, gas * 1.18);
    float heat = 0.65 + 1.35 * exp(-max(r - rIn, 0.0) * 0.68);

    // Relativistic Doppler beaming brightens the approaching limb and cools the receding side
    vec3 tang = normalize(vec3(-hit.z, 0.0, hit.x));
    float beta = clamp(sqrt(0.5 / max(r - 0.5, 0.4)), 0.0, 0.60);
    float beam = pow(clamp(1.0 + beta * dot(tang, toCam) * 0.78, 0.28, 1.85), 2.1);

    float density = env * streaks;
    float emit = density * heat * beam * 0.88 * max(uWhIntensity, 0.0);
    float opa = clamp(density * 0.62, 0.0, 0.86);
    return vec2(emit, opa);
  }

  // True 3D Schwarzschild null-geodesic ray marcher (r_s = 1.0, photon sphere = 1.5)
  float renderSceneWithWhiteHole(vec2 uv) {
    vec2 rel = uv - uWhPos;
    float rc = cos(DISK_ROLL_RAD);
    float rs = sin(DISK_ROLL_RAD);
    vec2 dRel = vec2(rc * rel.x - rs * rel.y, rs * rel.x + rc * rel.y);

    float focal = 1.0 / max(uWhSize * 6.0, 0.28);
    float camDist = 22.0;
    float ce = cos(uWhTilt);
    float se = sin(uWhTilt);

    vec3 ro = vec3(0.0, camDist * se, -camDist * ce);
    vec3 rdCam = normalize(vec3(dRel.x, dRel.y, focal));
    vec3 rd = normalize(vec3(
      rdCam.x,
      rdCam.y * ce - rdCam.z * se,
      rdCam.y * se + rdCam.z * ce
    ));

    vec3 hVec = cross(ro, rd);
    float h2 = dot(hVec, hVec);

    // Fast bypass for far rays outside disk and meaningful deflection radius
    if (sqrt(max(h2, 0.0)) > 17.5) {
      return sampleSky(uv / max(uZoom, 0.5) + uOffset);
    }

    vec3 p = ro;
    vec3 v = rd;
    float acc = 0.0;
    float trans = 1.0;
    bool hitCore = false;

    for (int i = 0; i < 68; i++) {
      float r2 = max(dot(p, p), 0.25);
      float r = sqrt(r2);

      if (r <= 1.01) {
        // Radiant anti-horizon sphere with subtle erupting turbulent white surface detail
        vec3 n = p / r;
        float facing = clamp(dot(-v, n), 0.0, 1.0);
        float surfNoise = fbm(vec2(n.x * 3.4 - uWhFlow * 0.22, n.z * 3.4 + n.y * 2.2));
        float limb = pow(max(1.0 - facing, 0.0), 1.5);
        float coreEmit = (1.65 + 0.55 * surfNoise + 1.45 * limb);
        acc += trans * coreEmit;
        trans = 0.0;
        hitCore = true;
        break;
      }

      float dt = clamp(0.088 * r, 0.042, 0.58);
      vec3 a1 = -1.5 * h2 * p / (r2 * r2 * r);
      vec3 vMid = v + a1 * (0.5 * dt);
      vec3 pMid = p + vMid * (0.5 * dt);
      float rm2 = max(dot(pMid, pMid), 0.25);
      float rm = sqrt(rm2);
      vec3 aMid = -1.5 * h2 * pMid / (rm2 * rm2 * rm);

      vec3 prevP = p;
      p += vMid * dt;
      v = normalize(v + aMid * dt);

      // Soft luminous corona smoothly bridging the white core into the photon ring
      float corona = exp(-max(r - 1.0, 0.0) * 1.45) * 0.046 * dt * (0.45 + 0.55 * max(uWhIntensity, 0.0));
      acc += trans * corona;

      // Exact equatorial disk crossing produces primary disk, upper/lower arches, and photon subrings naturally
      if (i > 0 && prevP.y * p.y <= 0.0) {
        float denom = abs(prevP.y - p.y);
        float frac = denom > 0.0001 ? clamp(abs(prevP.y) / denom, 0.0, 1.0) : 0.5;
        vec3 hit = mix(prevP, p, frac);
        vec2 ds = evalDiskCrossing(hit, -v);
        if (ds.x > 0.0) {
          acc += trans * ds.x;
          trans *= (1.0 - ds.y);
          if (trans < 0.015) break;
        }
      }

      // Optional whisper-thin 3D volumetric polar emission wisps
      if (uWhJets > 0.5 && abs(p.y) > 1.05 && abs(p.y) < 11.5) {
        float rho = length(p.xz);
        float jW = 0.08 + 0.04 * abs(p.y);
        if (rho < jW * 3.0) {
          float jEnv = exp(-(rho * rho) / max(jW * jW, 0.001)) * exp(-(abs(p.y) - 1.05) * 0.42);
          float jTex = 0.65 + 0.35 * vnoise(vec2(abs(p.y) * 1.2 - uWhFlow * 0.9, rho * 3.0));
          acc += trans * jEnv * jTex * 0.032 * dt * max(uWhIntensity, 0.0);
        }
      }

      if (r > 26.0 && dot(p, v) > 0.0) break;
    }

    float whOut = acesFilmic(acc);
    if (hitCore || trans < 0.01) return whOut;

    // Transform deflected ray back into camera frame so background sky bends authentically in 3D
    vec3 vCam = vec3(
      v.x,
      v.y * ce + v.z * se,
      -v.y * se + v.z * ce
    );
    vec2 vUn = vec2(rc * vCam.x + rs * vCam.y, -rs * vCam.x + rc * vCam.y);
    float safeVZ = abs(vCam.z) < 0.0001 ? 0.0001 : vCam.z;
    vec2 lensUv = uWhPos + vec2(atan(vUn.x, safeVZ), asin(clamp(vUn.y, -0.999, 0.999))) * focal;
    float skyOut = sampleSky(lensUv / max(uZoom, 0.5) + uOffset);
    return clamp(skyOut * trans + whOut, 0.0, 1.0);
  }

  void main() {
    float aspect = uRes.x / max(uRes.y, 1.0);
    vec2 uv = (vUv - 0.5) * vec2(aspect, 1.0);

    float outL = uWhiteHole > 0.5
      ? renderSceneWithWhiteHole(uv)
      : sampleSky(uv / max(uZoom, 0.5) + uOffset);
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
  const rH = Math.max(wh.size, 0.03) * vh * 0.72;
  const cx = vw * 0.5 + wh.offsetX * vw * 0.5;
  const cy = vh * 0.5 + wh.offsetY * vh * 0.5;
  const sinT = Math.max(Math.sin((wh.tilt * Math.PI) / 180), 0.17);
  const inten = clamp(wh.intensity, 0, 2);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-DISK_ROLL_RAD);

  // Soft continuous coronal glow behind the lensed arches and disk
  const corona = ctx.createRadialGradient(0, 0, rH * 0.85, 0, 0, rH * 3.1);
  corona.addColorStop(0, `rgba(255,255,255,${Math.min(0.95, 0.75 * Math.max(0.5, inten))})`);
  corona.addColorStop(0.22, `rgba(255,255,255,${Math.min(0.55, 0.26 * inten)})`);
  corona.addColorStop(0.55, `rgba(255,255,255,${Math.min(0.2, 0.07 * inten)})`);
  corona.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = corona;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 3.1, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.scale(1, sinT);
  const disk = ctx.createRadialGradient(0, 0, rH * 1.15, 0, 0, rH * 5.2);
  disk.addColorStop(0, `rgba(255,255,255,${Math.min(0.85, 0.58 * inten)})`);
  disk.addColorStop(0.4, `rgba(255,255,255,${Math.min(0.4, 0.18 * inten)})`);
  disk.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = disk;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 5.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, rH * 1.08);
  core.addColorStop(0, '#fff');
  core.addColorStop(0.75, 'rgba(255,255,255,0.96)');
  core.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, rH * 1.08, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function drawStarGroup(stars, vw, vh, u, countLimit, isWhiteHole) {
  const pxShiftX = (cam.tx / Math.max(vw, 1)) * u.parallax * 0.45;
  const pxShiftY = (cam.ty / Math.max(vh, 1)) * u.parallax * 0.45;
  const limit = Math.min(stars.length, countLimit);
  const aspect = vw / Math.max(vh, 1);
  const whPos = isWhiteHole ? getWhPosSky(vw, vh) : null;
  const rClear = isWhiteHole ? Math.max(state.config.whiteHole.size, 0.03) * 2.5 : 0;

  for (let i = 0; i < limit; i++) {
    const s = stars[i];
    let nx = s.x - universeState.driftPhase * 0.012 * s.depth - pxShiftX * s.depth - u.offsetX * 0.28 * s.depth - universeState.wakeX * s.depth;
    let ny = s.y - universeState.driftPhase * 0.003 * s.depth - pxShiftY * s.depth - u.offsetY * 0.28 * s.depth - universeState.wakeY * s.depth;
    nx = ((nx % 1) + 1) % 1;
    ny = ((ny % 1) + 1) % 1;

    let whFade = 1;
    if (isWhiteHole) {
      // Keep flat 2D dots clear of the 3D ray-traced disk so all lensing stays physically consistent
      const ux = nx * aspect - aspect * 0.5;
      const uy = 0.5 - ny;
      const dist = Math.hypot(ux - whPos.x, uy - whPos.y);
      whFade = clamp((dist - rClear) / (rClear * 0.7), 0, 1);
      if (whFade <= 0.02) continue;
    }

    const sx = nx * vw;
    const sy = ny * vh;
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