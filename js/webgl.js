import { clamp } from './config.js';
import { state, pool, assets, cam, windState, glState, hooks } from './state.js';
import { getFaceMetrics } from './geometry.js';

const VS_SRC = `#version 300 es
  out vec2 vUv;
  void main() {
    vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
    gl_Position = vec4(pos, 0.0, 1.0);
  }
`;

// Wave synthesis intentionally matches sampleAmbientWind() in js/physics.js
const FS_SRC = `#version 300 es
  precision highp float;
  in vec2 vUv;
  out vec4 fragColor;

  uniform sampler2D uBase;
  uniform sampler2D uMask;
  uniform vec2  uFaceCenter;
  uniform vec2  uFaceRadii;
  uniform float uTime;
  uniform float uWindStrength;
  uniform float uWindBias;
  uniform float uGustBoost;
  uniform float uCursorWake;
  uniform float uMaxSwayU;
  uniform float uAspect;
  uniform float uSheenGain;
  uniform float uWindCurrent;
  uniform float uHasAlpha;

  float safeTanh(float x) {
    return tanh(clamp(x, -9.0, 9.0));
  }

  void main() {
    vec4 m = texture(uMask, vUv);
    float hairW = m.r;
    float flexT = m.g;
    float sheenM = m.b;

    float dx = 0.0;
    float dy = 0.0;
    if (hairW > 0.002 && uMaxSwayU > 0.00001) {
      float phase = uTime - 0.24 * flexT + (vUv.x - uFaceCenter.x) * 1.35;
      float wave = sin(phase * 1.15) * 0.48
                 + sin(phase * 1.86 + 1.3) * 0.32
                 + sin(phase * 3.12 + 2.7) * 0.16;
      float gEnv = 0.50 + 0.50 * pow(0.5 + 0.5 * sin(phase * 0.43 + sin(phase * 0.17)), 2.0);
      float localW = (wave * gEnv + uWindBias + uGustBoost) * uWindStrength + uCursorWake;
      float boundedW = 1.65 * safeTanh(localW / 1.65);

      dx = hairW * boundedW * uMaxSwayU;
      dy = -abs(dx) * 0.18 * uAspect * flexT;
    }

    vec2 srcUv = vUv - vec2(dx, dy);

    vec4 col;
    if (uHasAlpha > 0.5 && (srcUv.x < 0.0 || srcUv.x > 1.0 || srcUv.y < 0.0 || srcUv.y > 1.0)) {
      col = vec4(0.0);
    } else {
      col = texture(uBase, clamp(srcUv, 0.0, 1.0));
    }

    if (uSheenGain > 0.01 && sheenM > 0.01 && col.a > 0.02) {
      vec2 sheenPos = vec2(uFaceCenter.x + uWindCurrent * 0.016, uFaceCenter.y - uFaceRadii.y * 0.62);
      vec2 sd = (vUv - sheenPos) / vec2(uFaceRadii.x * 1.55, uFaceRadii.y * 0.38);
      float glow = exp(-dot(sd, sd) * 1.8) * sheenM;
      float amt = glow * 0.07 * uSheenGain * (0.65 + 0.35 * abs(uWindCurrent));
      col.rgb += vec3(amt * 0.92, amt * 0.96, amt * 1.02) * col.a;
    }

    fragColor = col;
  }
`;

const UNIFORM_NAMES = [
  'uBase', 'uMask', 'uFaceCenter', 'uFaceRadii',
  'uTime', 'uWindStrength', 'uWindBias', 'uGustBoost', 'uCursorWake',
  'uMaxSwayU', 'uAspect', 'uSheenGain', 'uWindCurrent', 'uHasAlpha'
];

export function initWebGL() {
  try {
    const gl = pool.glCanvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false,
      depth: false, stencil: false, preserveDrawingBuffer: false
    });
    if (!gl) return false;

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    };

    const vs = compile(gl.VERTEX_SHADER, VS_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
    if (!vs || !fs) return false;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return false;
    }

    const makeTex = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };

    glState.gl = gl;
    glState.program = prog;
    glState.vao = gl.createVertexArray();
    glState.texBase = makeTex();
    glState.texMask = makeTex();
    glState.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    glState.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
    glState.maxAniso = glState.anisoExt
      ? Math.min(8, gl.getParameter(glState.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1)
      : 1;
    glState.u = {};
    for (const n of UNIFORM_NAMES) glState.u[n] = gl.getUniformLocation(prog, n);
    glState.ready = true;
    return true;
  } catch (_) {
    glState.ready = false;
    return false;
  }
}

export function uploadGLBaseTexture() {
  if (!glState.ready || !assets.workW) return;
  const gl = glState.gl;
  const highRes = state.config.global.highRes;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, glState.texBase);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pool.baseCanvas);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, highRes ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  if (highRes) {
    gl.generateMipmap(gl.TEXTURE_2D);
    if (glState.anisoExt) {
      gl.texParameterf(gl.TEXTURE_2D, glState.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, glState.maxAniso);
    }
  }
}

export function uploadGLMaskTexture() {
  if (!glState.ready) return;
  const gl = glState.gl;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, glState.texMask);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pool.maskCanvas);
}

export function drawWebGLPortrait(now) {
  const gl = glState.gl;
  const fm = getFaceMetrics();
  const cfg = state.config;
  const box = state.drawRect;

  // Match drawing buffer to screen pixels so WebGL2 hardware mipmaps handle downscaling cleanly
  const desiredW = cfg.global.highRes
    ? clamp(Math.ceil(box.w * cam.targetZ * state.dpr), 1, assets.workW)
    : assets.workW;
  const desiredH = cfg.global.highRes
    ? clamp(Math.ceil(box.h * cam.targetZ * state.dpr), 1, assets.workH)
    : assets.workH;
  if (pool.glCanvas.width !== desiredW || pool.glCanvas.height !== desiredH) {
    pool.glCanvas.width = desiredW;
    pool.glCanvas.height = desiredH;
  }

  gl.viewport(0, 0, desiredW, desiredH);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.useProgram(glState.program);
  gl.bindVertexArray(glState.vao);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, glState.texBase);
  gl.uniform1i(glState.u.uBase, 0);

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, glState.texMask);
  gl.uniform1i(glState.u.uMask, 1);

  gl.uniform2f(glState.u.uFaceCenter, fm.fx, fm.fy);
  gl.uniform2f(glState.u.uFaceRadii, fm.faceRx, fm.faceRy);
  gl.uniform1f(glState.u.uTime, now * 0.001);
  gl.uniform1f(glState.u.uWindStrength, cfg.wind.strength);
  gl.uniform1f(glState.u.uWindBias, cfg.wind.bias);
  gl.uniform1f(glState.u.uGustBoost, windState.gustBoost);
  gl.uniform1f(glState.u.uCursorWake, windState.cursorWake * cfg.wind.cursorDraft);
  gl.uniform1f(glState.u.uMaxSwayU, (0.0115 * cfg.hair.sway) / Math.max(0.2, fm.aspect));
  gl.uniform1f(glState.u.uAspect, fm.aspect);
  gl.uniform1f(glState.u.uSheenGain, cfg.hair.sheen);
  const effectiveAlpha = assets.hasAlpha || (cfg.bgLayer.subjectCutout && !!assets.fgMask);
  gl.uniform1f(glState.u.uWindCurrent, windState.current);
  gl.uniform1f(glState.u.uHasAlpha, effectiveAlpha ? 1.0 : 0.0);

  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

pool.glCanvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  glState.ready = false;
  hooks.updateStatusBadge();
});

pool.glCanvas.addEventListener('webglcontextrestored', () => {
  if (initWebGL() && state.hasImage) {
    uploadGLBaseTexture();
    uploadGLMaskTexture();
  }
  hooks.updateStatusBadge();
});