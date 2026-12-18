import {
  ALLOWED_MIMES, SVG_MIME, MAX_FILE_BYTES, MAX_PIXELS,
  MAX_SVG_BYTES, MAX_SVG_NODES, MAX_BG_WORK_DIM,
  STANDARD_WORK_DIM, HIGH_RES_WORK_DIM, MASK_SIZE,
  clamp, smoothstep, median, luma
} from './config.js';
import { state, pool, assets, glState, hooks } from './state.js';
import { getFaceMetrics, ellipseDist, computeDrawRect, resetView } from './geometry.js';
import { uploadGLBaseTexture, uploadGLMaskTexture } from './webgl.js';

const BLOCKED_SVG_TAGS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed',
  'animate', 'animatetransform', 'animatemotion', 'set'
]);
const HEADER_SNIFF_BYTES = 65536;
const ALPHA_PROBE_DIM = 32;
let alphaProbeCanvas = null;
const SAFE_SVG_REF = /^(?:#|data:image\/(?:png|jpeg|webp|gif|avif)[;,])/i;
const UNSAFE_CSS_URL = /url\(\s*['"]?\s*(?!#|data:image\/(?:png|jpeg|webp|gif|avif)[;,])[^)]*\)/gi;
const SVG_UNIT_FACTORS = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };

function getTargetWorkDim() {
  const gpuMax = glState.maxTexSize || HIGH_RES_WORK_DIM;
  return state.config.global.highRes ? Math.min(HIGH_RES_WORK_DIM, gpuMax) : STANDARD_WORK_DIM;
}

function getBgTargetWorkDim() {
  return Math.min(getTargetWorkDim(), MAX_BG_WORK_DIM);
}

// Inspects raster magic bytes and header dimensions to reject spoofed files and decompression bombs before decode
async function inspectRasterHeader(file) {
  let buf;
  try {
    buf = await file.slice(0, HEADER_SNIFF_BYTES).arrayBuffer();
  } catch (_) {
    return null;
  }
  const len = buf.byteLength;
  if (len < 12) return null;
  const dv = new DataView(buf);

  // PNG: signature + IHDR chunk
  if (
    len >= 24 &&
    dv.getUint32(0, false) === 0x89504E47 &&
    dv.getUint32(4, false) === 0x0D0A1A0A &&
    dv.getUint32(12, false) === 0x49484452
  ) {
    return { mime: 'image/png', width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }

  // JPEG: SOI + SOF marker scan
  if (dv.getUint8(0) === 0xFF && dv.getUint8(1) === 0xD8 && dv.getUint8(2) === 0xFF) {
    let pos = 2;
    while (pos + 2 <= len) {
      while (pos < len && dv.getUint8(pos) === 0xFF) pos++;
      if (pos >= len) break;
      const marker = dv.getUint8(pos++);
      if (marker === 0xD9 || marker === 0xDA || marker === 0x00) break;
      if ((marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) continue;
      if (pos + 2 > len) break;
      const segLen = dv.getUint16(pos, false);
      if (segLen < 2) break;
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        if (pos + 7 > len) break;
        return { mime: 'image/jpeg', width: dv.getUint16(pos + 5, false), height: dv.getUint16(pos + 3, false) };
      }
      pos += segLen;
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }

  // WebP: RIFF....WEBP (VP8X / VP8L / VP8)
  if (dv.getUint32(0, false) === 0x52494646 && dv.getUint32(8, false) === 0x57454250 && len >= 20) {
    const tag = dv.getUint32(12, false);
    if (tag === 0x56503858 && len >= 30) {
      const w = 1 + dv.getUint8(24) + (dv.getUint8(25) << 8) + (dv.getUint8(26) << 16);
      const h = 1 + dv.getUint8(27) + (dv.getUint8(28) << 8) + (dv.getUint8(29) << 16);
      return { mime: 'image/webp', width: w, height: h };
    }
    if (tag === 0x5650384C && len >= 25 && dv.getUint8(20) === 0x2F) {
      const b0 = dv.getUint8(21);
      const b1 = dv.getUint8(22);
      const b2 = dv.getUint8(23);
      const b3 = dv.getUint8(24);
      const w = 1 + (((b1 & 0x3F) << 8) | b0);
      const h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6));
      return { mime: 'image/webp', width: w, height: h };
    }
    if (tag === 0x56503820 && len >= 30 && dv.getUint8(23) === 0x9D && dv.getUint8(24) === 0x01 && dv.getUint8(25) === 0x2A) {
      return { mime: 'image/webp', width: dv.getUint16(26, true) & 0x3FFF, height: dv.getUint16(28, true) & 0x3FFF };
    }
    return { mime: 'image/webp', width: 0, height: 0 };
  }

  // AVIF / ISOBMFF ftyp brand check
  if (dv.getUint32(4, false) === 0x66747970) {
    const boxSize = Math.min(len, dv.getUint32(0, false) || len);
    for (let pos = 8; pos + 4 <= boxSize; pos += 4) {
      if (pos === 12) continue;
      const brand = dv.getUint32(pos, false);
      if (brand === 0x61766966 || brand === 0x61766973 || brand === 0x6D696631) {
        return { mime: 'image/avif', width: 0, height: 0 };
      }
    }
  }

  return null;
}

function detectCanvasHasAlpha(srcCanvas) {
  if (!alphaProbeCanvas) {
    alphaProbeCanvas = document.createElement('canvas');
    alphaProbeCanvas.width = ALPHA_PROBE_DIM;
    alphaProbeCanvas.height = ALPHA_PROBE_DIM;
  }
  const pctx = alphaProbeCanvas.getContext('2d', { willReadFrequently: true });
  pctx.clearRect(0, 0, ALPHA_PROBE_DIM, ALPHA_PROBE_DIM);
  pctx.drawImage(srcCanvas, 0, 0, ALPHA_PROBE_DIM, ALPHA_PROBE_DIM);
  const d = pctx.getImageData(0, 0, ALPHA_PROBE_DIM, ALPHA_PROBE_DIM).data;
  for (let i = 3; i < d.length; i += 4) {
    if (d[i] < 245) return true;
  }
  return false;
}

function parseSvgLength(raw) {
  if (!raw) return 0;
  const m = String(raw).trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))(px|pt|pc|mm|cm|in)?$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n * SVG_UNIT_FACTORS[(m[2] || 'px').toLowerCase()];
}

// Strips active/external SVG content to prevent XSS, DoS, and canvas tainting, then enforces crisp raster bounds
async function prepareSvgBlob(file, targetDim) {
  if (file.size > MAX_SVG_BYTES) return null;
  const text = await file.text();
  const doc = new DOMParser().parseFromString(text, SVG_MIME);
  const root = doc.documentElement;
  if (!root || root.localName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
    return null;
  }

  const allEls = [...doc.querySelectorAll('*')];
  if (allEls.length > MAX_SVG_NODES) return null;

  for (const el of allEls) {
    if (!el.isConnected) continue;
    const tag = el.localName.toLowerCase();
    if (BLOCKED_SVG_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'style' && el.textContent) {
      el.textContent = el.textContent
        .replace(/@import\b[^;]*;?/gi, '')
        .replace(UNSAFE_CSS_URL, 'none');
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on') || /javascript:/i.test(val)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'stddeviation') {
        const nums = val.split(/[\s,]+/).map((n) => clamp(parseFloat(n) || 0, 0, 24));
        el.setAttribute(attr.name, nums.join(' '));
      } else if (name === 'href' || name === 'xlink:href' || name === 'src') {
        if (!SAFE_SVG_REF.test(val)) el.removeAttribute(attr.name);
      } else if (UNSAFE_CSS_URL.test(val)) {
        el.setAttribute(attr.name, val.replace(UNSAFE_CSS_URL, 'none'));
      }
      UNSAFE_CSS_URL.lastIndex = 0;
    }
  }

  const vbRaw = root.getAttribute('viewBox');
  const vb = vbRaw ? vbRaw.trim().split(/[\s,]+/).map(Number) : null;
  const hasVb = vb && vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0;
  const attrW = parseSvgLength(root.getAttribute('width'));
  const attrH = parseSvgLength(root.getAttribute('height'));

  let baseW = targetDim;
  let baseH = targetDim;
  if (attrW > 0 && attrH > 0) {
    baseW = attrW;
    baseH = attrH;
    if (!hasVb) root.setAttribute('viewBox', `0 0 ${attrW} ${attrH}`);
  } else if (hasVb) {
    baseW = vb[2];
    baseH = vb[3];
  }

  if (Math.max(baseW, baseH) / Math.max(1e-3, Math.min(baseW, baseH)) > 20) {
    return null;
  }
  const scale = targetDim / Math.max(baseW, baseH);
  const outW = Math.max(16, Math.round(baseW * scale));
  const outH = Math.max(16, Math.round(baseH * scale));
  root.setAttribute('width', String(outW));
  root.setAttribute('height', String(outH));
  if (!root.getAttribute('xmlns')) {
    root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }

  const xml = new XMLSerializer().serializeToString(root);
  return {
    blob: new Blob([xml], { type: `${SVG_MIME};charset=utf-8` }),
    width: outW,
    height: outH
  };
}

function analyzeImageTransparencyAndBounds() {
  const w = assets.workW;
  const h = assets.workH;
  const d = assets.srcPixels;

  let borderTotal = 0;
  let borderTransparent = 0;
  const borderR = [];
  const borderG = [];
  const borderB = [];
  const stepX = Math.max(1, Math.floor(w / 80));
  const stepY = Math.max(1, Math.floor(h / 80));

  const sampleBorder = (x, y) => {
    const idx = (y * w + x) * 4;
    borderTotal++;
    if (d[idx + 3] < 245) borderTransparent++;
    else { borderR.push(d[idx]); borderG.push(d[idx + 1]); borderB.push(d[idx + 2]); }
  };
  for (let x = 0; x < w; x += stepX) { sampleBorder(x, 0); sampleBorder(x, h - 1); }
  for (let y = 0; y < h; y += stepY) { sampleBorder(0, y); sampleBorder(w - 1, y); }

  assets.hasAlpha = borderTotal > 0 && (borderTransparent / borderTotal) >= 0.01;
  assets.bgColor = [median(borderR), median(borderG), median(borderB)];

  const fg = new Uint8Array(w * h);
  if (assets.hasAlpha) {
    for (let i = 0; i < w * h; i++) fg[i] = d[i * 4 + 3];
  } else {
    // Perimeter BFS matte preserves interior black hair and pupils on opaque backgrounds
    fg.fill(255);
    const visited = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let qHead = 0;
    let qTail = 0;
    const [br, bg, bb] = assets.bgColor;
    const tolSq = 28 * 28;

    const trySeed = (x, y) => {
      const p = y * w + x;
      if (visited[p]) return;
      const idx = p * 4;
      const dr = d[idx] - br;
      const dg = d[idx + 1] - bg;
      const db = d[idx + 2] - bb;
      if (dr * dr + dg * dg + db * db <= tolSq) {
        visited[p] = 1;
        fg[p] = 0;
        queue[qTail++] = p;
      }
    };

    for (let x = 0; x < w; x++) { trySeed(x, 0); trySeed(x, h - 1); }
    for (let y = 0; y < h; y++) { trySeed(0, y); trySeed(w - 1, y); }

    while (qHead < qTail) {
      const p = queue[qHead++];
      const px = p % w;
      const py = (p - px) / w;
      if (px > 0)     trySeed(px - 1, py);
      if (px < w - 1) trySeed(px + 1, py);
      if (py > 0)     trySeed(px, py - 1);
      if (py < h - 1) trySeed(px, py + 1);
    }
  }

  assets.fgMask = fg;
}

function inpaintRegion(bufData, w, h, maskAlpha) {
  const n = w * h;
  const curR = new Float32Array(n);
  const curG = new Float32Array(n);
  const curB = new Float32Array(n);
  const fixed = new Uint8Array(n);
  const [br, bg, bb] = assets.bgColor;

  for (let i = 0; i < n; i++) {
    if (maskAlpha[i] < 0.05) {
      fixed[i] = 1;
      curR[i] = bufData[i * 4];
      curG[i] = bufData[i * 4 + 1];
      curB[i] = bufData[i * 4 + 2];
    } else {
      curR[i] = br; curG[i] = bg; curB[i] = bb;
    }
  }

  const nextR = new Float32Array(curR);
  const nextG = new Float32Array(curG);
  const nextB = new Float32Array(curB);

  for (let pass = 0; pass < 10; pass++) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (fixed[i]) continue;
        nextR[i] = (curR[i - 1] + curR[i + 1] + curR[i - w] + curR[i + w]) * 0.25;
        nextG[i] = (curG[i - 1] + curG[i + 1] + curG[i - w] + curG[i + w]) * 0.25;
        nextB[i] = (curB[i - 1] + curB[i + 1] + curB[i - w] + curB[i + w]) * 0.25;
      }
    }
    curR.set(nextR); curG.set(nextG); curB.set(nextB);
  }

  for (let i = 0; i < n; i++) {
    const m = maskAlpha[i];
    if (m > 0.01) {
      const idx = i * 4;
      bufData[idx]     = Math.round(bufData[idx] * (1 - m) + curR[i] * m);
      bufData[idx + 1] = Math.round(bufData[idx + 1] * (1 - m) + curG[i] * m);
      bufData[idx + 2] = Math.round(bufData[idx + 2] * (1 - m) + curB[i] * m);
    }
  }
}

export function commitMaskCanvas() {
  const N = MASK_SIZE;
  const mCtx = pool.maskCanvas.getContext('2d');
  const imgData = mCtx.createImageData(N, N);
  const out = imgData.data;

  for (let i = 0; i < N * N; i++) {
    const wVal = clamp(assets.autoHairW[i] + assets.userMaskDelta[i], 0, 1);
    const fVal = assets.userMaskDelta[i] > 0.05 ? Math.max(assets.autoFlexT[i], 0.65) : assets.autoFlexT[i];
    out[i * 4]     = Math.round(wVal * 255);
    out[i * 4 + 1] = Math.round(clamp(fVal, 0, 1) * 255);
    out[i * 4 + 2] = Math.round(clamp(assets.autoSheen[i], 0, 1) * 255);
    out[i * 4 + 3] = 255;
  }
  mCtx.putImageData(imgData, 0, 0);
  uploadGLMaskTexture();
}

function rebuildDynamicFlyaways(srcData, w, h, fm, hRef) {
  const strands = [];
  const N = MASK_SIZE;
  const sampleColor = (nx, ny) => {
    const px = clamp(Math.round(nx * (w - 1)), 0, w - 1);
    const py = clamp(Math.round(ny * (h - 1)), 0, h - 1);
    const idx = (py * w + px) * 4;
    if (srcData[idx + 3] < 40) return hRef;
    return [srcData[idx], srcData[idx + 1], srcData[idx + 2]];
  };

  const bands = [0.20, 0.85, 1.55];
  for (const side of [-1, 1]) {
    for (let b = 0; b < bands.length; b++) {
      const ny = clamp(fm.fy + bands[b] * fm.ipd, 0.05, 0.92);
      const gy = clamp(Math.floor(ny * N), 1, N - 2);
      let bestX = null;
      if (side < 0) {
        for (let gx = 2; gx < N - 2; gx++) {
          if (assets.autoHairW[gy * N + gx] > 0.22) { bestX = (gx + 1) / N; break; }
        }
      } else {
        for (let gx = N - 3; gx >= 2; gx--) {
          if (assets.autoHairW[gy * N + gx] > 0.22) { bestX = (gx - 1) / N; break; }
        }
      }
      if (bestX !== null) {
        strands.push({
          x: bestX, y: ny,
          dx: side * (0.10 + b * 0.03) * fm.ipd * fm.invA,
          dy: (0.48 + b * 0.08) * fm.ipd,
          stiff: 0.95 + b * 0.16,
          width: 1.05,
          phase: 0.18 + b * 0.24 + (side > 0 ? 0.15 : 0),
          rgb: sampleColor(bestX, ny)
        });
      }
    }
  }

  const bangOffsets = [-0.45, 0.08, 0.52];
  for (let i = 0; i < bangOffsets.length; i++) {
    const nx = clamp(fm.fx + bangOffsets[i] * fm.ipd * fm.invA, 0.05, 0.95);
    const ny = clamp(fm.fy - 0.62 * fm.ipd, 0.04, 0.90);
    const gx = clamp(Math.floor(nx * N), 0, N - 1);
    const gy = clamp(Math.floor(ny * N), 0, N - 1);
    if (assets.autoSheen[gy * N + gx] > 0.25) {
      strands.push({
        x: nx, y: ny,
        dx: bangOffsets[i] * 0.06 * fm.ipd * fm.invA,
        dy: 0.26 * fm.ipd,
        stiff: 0.55,
        width: 0.9,
        phase: 0.12 + i * 0.28,
        rgb: sampleColor(nx, ny)
      });
    }
  }
  assets.flyaways = strands;
}

export function buildHairMask128() {
  if (!state.hasImage || !assets.fgMask || !assets.srcPixels) return;
  const w = assets.workW;
  const h = assets.workH;
  const srcData = assets.srcPixels;
  const fg = assets.fgMask;
  const fm = getFaceMetrics();
  const sensitivity = state.config.hair.sensitivity;

  const hairR = [], hairG = [], hairB = [];
  const skinR = [], skinG = [], skinB = [];

  const sampleAt = (nx, ny, arrR, arrG, arrB) => {
    const px = clamp(Math.round(nx * (w - 1)), 0, w - 1);
    const py = clamp(Math.round(ny * (h - 1)), 0, h - 1);
    if (fg[py * w + px] < 160) return;
    const idx = (py * w + px) * 4;
    arrR.push(srcData[idx]); arrG.push(srcData[idx + 1]); arrB.push(srcData[idx + 2]);
  };

  for (let ix = -5; ix <= 5; ix++) {
    for (let iy = 0; iy < 3; iy++) {
      sampleAt(fm.fx + ix * 0.24 * fm.ipd * fm.invA, fm.fy - (0.65 + iy * 0.28) * fm.ipd, hairR, hairG, hairB);
    }
  }
  for (let ix = -2; ix <= 2; ix++) {
    sampleAt(fm.fx + ix * 0.14 * fm.ipd * fm.invA, fm.fy + 0.55 * fm.ipd, skinR, skinG, skinB);
  }

  const hRef = [median(hairR, 22), median(hairG, 24), median(hairB, 28)];
  const sRef = [median(skinR, 190), median(skinG, 180), median(skinB, 175)];
  const hLuma = luma(hRef[0], hRef[1], hRef[2]);
  const sLuma = luma(sRef[0], sRef[1], sRef[2]);
  const darkHairMode = hLuma < 72 && (sLuma - hLuma) > 55;
  const hairSkinDist = Math.hypot(hRef[0] - sRef[0], hRef[1] - sRef[1], hRef[2] - sRef[2]);

  const N = MASK_SIZE;
  const rawW = new Float32Array(N * N);
  const rawFlex = new Float32Array(N * N);
  const rawSheen = new Float32Array(N * N);
  const shieldGrid = new Float32Array(N * N);
  const fgGrid = new Uint8Array(N * N);

  const topY = fm.fy - 1.55 * fm.ipd;
  const botY = fm.fy + 3.45 * fm.ipd;
  const spanY = Math.max(0.08, botY - topY);
  const maxXReach = 2.65 * fm.ipd * fm.invA;
  const tol = (darkHairMode ? 88 : 74) * sensitivity;

  for (let gy = 0; gy < N; gy++) {
    const ny = (gy + 0.5) / N;
    const vNorm = clamp((ny - topY) / spanY, 0, 1);
    const cantilever = vNorm * vNorm * (1.5 - 0.5 * vNorm);

    for (let gx = 0; gx < N; gx++) {
      const nx = (gx + 0.5) / N;
      const cell = gy * N + gx;

      const minD = Math.min(
        ellipseDist(nx, ny, fm.faceShield),
        ellipseDist(nx, ny, fm.leftEarShield),
        ellipseDist(nx, ny, fm.rightEarShield),
        ellipseDist(nx, ny, fm.neckShield)
      );
      const shield = smoothstep(0.92, 1.15, minD);
      shieldGrid[cell] = shield;

      const px = clamp(Math.round(nx * (w - 1)), 0, w - 1);
      const py = clamp(Math.round(ny * (h - 1)), 0, h - 1);
      const isFg = fg[py * w + px] > 64;
      fgGrid[cell] = isFg ? 1 : 0;

      if (!isFg) continue;
      if (Math.abs(nx - fm.fx) > maxXReach || ny < topY - 0.05 || ny > botY + 0.08) continue;

      const idx = (py * w + px) * 4;
      const r = srcData[idx];
      const g = srcData[idx + 1];
      const b = srcData[idx + 2];

      const dHair = Math.hypot(r - hRef[0], g - hRef[1], b - hRef[2]);
      const dSkin = Math.hypot(r - sRef[0], g - sRef[1], b - sRef[2]);
      let hairAffinity = smoothstep(tol * 1.15, tol * 0.45, dHair);
      if (darkHairMode) {
        hairAffinity = Math.max(hairAffinity, smoothstep(98 * sensitivity, 48 * sensitivity, luma(r, g, b)));
      }
      if (dSkin < dHair * 0.78 && hairSkinDist > 42) {
        hairAffinity *= smoothstep(dHair * 0.55, dHair * 0.85, dSkin);
      }

      if (ny < fm.fy + 0.25 * fm.ipd && ny > topY - 0.02) {
        rawSheen[cell] = hairAffinity * smoothstep(topY - 0.02, fm.fy - 0.4 * fm.ipd, ny);
      }

      const sideDist = Math.abs(nx - fm.fx) / (fm.ipd * fm.invA);
      const wingFactor = smoothstep(0.58, 1.18, sideDist);
      const rootFade = smoothstep(0.06, 0.30, vNorm);
      rawW[cell] = clamp(hairAffinity * shield * rootFade * (0.35 * cantilever + 0.65 * cantilever * wingFactor), 0, 1);
      rawFlex[cell] = clamp(vNorm, 0, 1);
    }
  }

  // Dilate only into empty void so inverse-mapped tips move cleanly without pulling face/neck pixels
  const dilW = new Float32Array(rawW);
  const dilFlex = new Float32Array(rawFlex);
  const dilPasses = Math.round(4 * (N / 128));
  for (let pass = 0; pass < dilPasses; pass++) {
    const srcW = new Float32Array(dilW);
    const srcF = new Float32Array(dilFlex);
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        if (fgGrid[i] || shieldGrid[i] < 0.85) continue;
        let bestW = srcW[i];
        let bestF = srcF[i];
        for (const nb of [i - 1, i + 1, i - N, i + N]) {
          if (srcW[nb] * 0.90 > bestW) {
            bestW = srcW[nb] * 0.90;
            bestF = srcF[nb];
          }
        }
        dilW[i] = bestW;
        dilFlex[i] = bestF;
      }
    }
  }

  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x;
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) sum += dilW[(y + dy) * N + (x + dx)];
      }
      assets.autoHairW[i] = clamp((sum / 9) * shieldGrid[i], 0, 1);
      assets.autoFlexT[i] = dilFlex[i];
      assets.autoSheen[i] = rawSheen[i];
    }
  }

  commitMaskCanvas();
  rebuildDynamicFlyaways(srcData, w, h, fm, hRef);
}

export function sampleEyeAppearances() {
  if (!state.hasImage || !assets.srcPixels) return;
  const w = assets.workW;
  const h = assets.workH;
  const srcData = assets.srcPixels;

  const getRGB = (x, y) => {
    const px = clamp(Math.round(x), 0, w - 1);
    const py = clamp(Math.round(y), 0, h - 1);
    const idx = (py * w + px) * 4;
    if (srcData[idx + 3] < 90) return null;
    return [srcData[idx], srcData[idx + 1], srcData[idx + 2]];
  };

  const medianRGB = (list, fallback) => {
    if (!list.length) return fallback;
    return [0, 1, 2].map((c) => median(list.map((p) => p[c]), fallback[c]));
  };

  ['leftEye', 'rightEye'].forEach((eyeKey, idx) => {
    const e = state.config[eyeKey];
    const cx = e.x * w;
    const cy = e.y * h;
    const rx = e.rx * h;
    const ry = e.ry * h;
    const rad = (e.angle * Math.PI) / 180;
    const ca = Math.cos(rad);
    const sa = Math.sin(rad);
    const toImg = (lx, ly) => [cx + lx * ca - ly * sa, cy + lx * sa + ly * ca];

    const topSamples = [];
    const botSamples = [];
    for (let i = -4; i <= 4; i++) {
      const u = i / 4.5;
      const arch = 1 - u * u;
      const [tx, ty] = toImg(u * rx * 0.82, -(e.upperArch * 0.85 * arch + 0.45) * ry);
      const pT = getRGB(tx, ty);
      if (pT) topSamples.push(pT);

      const [bx, by] = toImg(u * rx * 0.78, (Math.max(0.2, e.lowerArch) * 0.85 * arch + 0.55) * ry);
      const pB = getRGB(bx, by);
      if (pB) botSamples.push(pB);
    }

    const scleraPts = [];
    for (const side of [-1, 1]) {
      for (let s = 0.42; s <= 0.78; s += 0.12) {
        for (let v = -0.35; v <= 0.35; v += 0.35) {
          const [sx, sy] = toImg(side * s * rx, v * ry);
          const p = getRGB(sx, sy);
          if (p) scleraPts.push(p);
        }
      }
    }
    scleraPts.sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]));
    const scleraPick = scleraPts.length
      ? scleraPts[clamp(Math.floor(scleraPts.length * 0.72), 0, scleraPts.length - 1)]
      : [215, 218, 224];
    const sMax = Math.max(1, scleraPick[0], scleraPick[1], scleraPick[2]);
    const scleraRGB = scleraPick.map((c) => clamp(Math.round((c / sMax) * 238), 160, 250));

    const irisR = Math.max(4, rx * e.irisScale);
    const icx = cx + e.restX * rx;
    const icy = cy + e.restY * ry;
    const irisPts = [];
    for (let a = 0; a < 24; a++) {
      const ang = (a / 24) * Math.PI * 2;
      for (const rf of [0.55, 0.74]) {
        const p = getRGB(icx + Math.cos(ang) * irisR * rf, icy + Math.sin(ang) * irisR * rf);
        if (p) {
          const l = luma(p[0], p[1], p[2]);
          if (l > 16 && l < 225) irisPts.push(p);
        }
      }
    }
    const irisRGB = medianRGB(irisPts, [120, 126, 134]);

    const sprite = pool.irisSprites[idx];
    const spCtx = sprite.getContext('2d');
    spCtx.clearRect(0, 0, 96, 96);
    let irisValid = false;

    if (ry >= 6.5 && irisR >= 7 && irisPts.length >= 10) {
      spCtx.save();
      spCtx.beginPath();
      spCtx.arc(48, 48, 46, 0, Math.PI * 2);
      spCtx.clip();
      spCtx.drawImage(pool.srcCanvas, icx - irisR, icy - irisR, irisR * 2, irisR * 2, 2, 2, 92, 92);
      spCtx.restore();

      const spImg = spCtx.getImageData(0, 0, 96, 96);
      const sd = spImg.data;
      for (let y = 0; y < 96; y++) {
        for (let x = 0; x < 96; x++) {
          const i = (y * 96 + x) * 4;
          if (sd[i + 3] === 0) continue;
          const l = luma(sd[i], sd[i + 1], sd[i + 2]);
          if (l > 210) {
            const mix = smoothstep(210, 245, l) * 0.85;
            sd[i]     = Math.round(sd[i] * (1 - mix) + irisRGB[0] * mix);
            sd[i + 1] = Math.round(sd[i + 1] * (1 - mix) + irisRGB[1] * mix);
            sd[i + 2] = Math.round(sd[i + 2] * (1 - mix) + irisRGB[2] * mix);
          }
          const rNorm = Math.hypot(x - 48, y - 48) / 46;
          if (rNorm > 0.85) {
            sd[i + 3] = Math.round(sd[i + 3] * smoothstep(1.0, 0.85, rNorm));
          }
        }
      }
      spCtx.putImageData(spImg, 0, 0);
      irisValid = true;
    }

    assets.eyeAppearance[eyeKey] = {
      lidTop: medianRGB(topSamples, [96, 100, 108]),
      lidBot: medianRGB(botSamples, [120, 124, 132]),
      sclera: scleraRGB,
      iris: irisRGB,
      irisValid
    };
  });
}

export function rebuildBaseAndAccessories() {
  if (!state.hasImage || !assets.srcPixels) return;
  const w = assets.workW;
  const h = assets.workH;
  pool.baseCanvas.width = w;
  pool.baseCanvas.height = h;
  const baseCtx = pool.baseCanvas.getContext('2d', { willReadFrequently: true });
  baseCtx.clearRect(0, 0, w, h);
  baseCtx.drawImage(pool.srcCanvas, 0, 0);

  const srcPixels = assets.srcPixels;
  const fm = getFaceMetrics();
  const [br, bg, bb] = assets.bgColor;
  assets.charms = [null, null];

  state.config.accessories.forEach((acc, idx) => {
    if (!acc.enabled) return;

    const px = acc.pivotX * w;
    const py = acc.pivotY * h;
    const topPad = 0.008 * h;
    const leftPx = clamp(Math.floor(px - acc.leftW * h), 0, w - 4);
    const rightPx = clamp(Math.ceil(px + acc.rightW * h), leftPx + 4, w);
    const topPx = clamp(Math.floor(py - topPad), 0, h - 4);
    const botPx = clamp(Math.ceil(py + acc.height * h), topPx + 4, h);

    const ew = rightPx - leftPx;
    const eh = botPx - topPx;
    const pivotLocalX = px - leftPx;
    const pivotLocalY = py - topPx;

    const bImg = baseCtx.getImageData(leftPx, topPx, ew, eh);
    const bd = bImg.data;
    const n = ew * eh;

    const fgScore = new Float32Array(n);
    const blocked = new Uint8Array(n);
    const featherTop = Math.max(2.5, 0.008 * h);

    for (let y = 0; y < eh; y++) {
      const sy = topPx + y;
      const ny = sy / h;
      const abovePivot = y < pivotLocalY - featherTop * 0.45;
      for (let x = 0; x < ew; x++) {
        const p = y * ew + x;
        const nx = (leftPx + x) / w;
        if (abovePivot || Math.min(ellipseDist(nx, ny, fm.faceShield), ellipseDist(nx, ny, fm.neckShield)) < 0.94) {
          blocked[p] = 1;
          continue;
        }
        const si = (sy * w + (leftPx + x)) * 4;
        if (assets.hasAlpha) {
          fgScore[p] = smoothstep(10, 42, srcPixels[si + 3]);
        } else {
          const distBg = Math.hypot(srcPixels[si] - br, srcPixels[si + 1] - bg, srcPixels[si + 2] - bb);
          fgScore[p] = smoothstep(10, 32, distBg);
        }
      }
    }

    const comp = new Uint8Array(n);
    const queue = new Int32Array(n);
    let qHead = 0;
    let qTail = 0;

    const seedBand = (yStart, yEnd, xHalf) => {
      const x0 = clamp(Math.floor(pivotLocalX - xHalf), 1, ew - 2);
      const x1 = clamp(Math.ceil(pivotLocalX + xHalf), 1, ew - 2);
      const y0 = clamp(Math.floor(yStart), 1, eh - 2);
      const y1 = clamp(Math.ceil(yEnd), 1, eh - 2);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const p = y * ew + x;
          if (!comp[p] && !blocked[p] && fgScore[p] > 0.24) {
            comp[p] = 1;
            queue[qTail++] = p;
          }
        }
      }
    };

    seedBand(pivotLocalY + 1, pivotLocalY + Math.max(8, eh * 0.14), Math.max(6, ew * 0.16));
    if (qTail < 6) {
      seedBand(pivotLocalY + 2, pivotLocalY + Math.max(14, eh * 0.28), Math.max(9, ew * 0.24));
    }

    while (qHead < qTail) {
      const p = queue[qHead++];
      const cx = p % ew;
      const cy = (p - cx) / ew;
      const tryNb = (nx, ny) => {
        const np = ny * ew + nx;
        if (!comp[np] && !blocked[np] && fgScore[np] > 0.16) {
          comp[np] = 1;
          queue[qTail++] = np;
        }
      };
      if (cx > 0)      tryNb(cx - 1, cy);
      if (cx < ew - 1) tryNb(cx + 1, cy);
      if (cy > 0)      tryNb(cx, cy - 1);
      if (cy < eh - 1) tryNb(cx, cy + 1);
    }

    if (qTail < 10) return;

    const charmMask = new Float32Array(n);
    for (let y = 0; y < eh; y++) {
      const topFade = smoothstep(pivotLocalY - featherTop * 0.35, pivotLocalY + featherTop, y);
      const botFade = smoothstep(eh, eh - 3, y);
      for (let x = 0; x < ew; x++) {
        const p = y * ew + x;
        let cov = comp[p];
        if (!cov && !blocked[p] && fgScore[p] > 0.05) {
          let hits = 0;
          if (x > 0 && comp[p - 1]) hits++;
          if (x < ew - 1 && comp[p + 1]) hits++;
          if (y > 0 && comp[p - ew]) hits++;
          if (y < eh - 1 && comp[p + ew]) hits++;
          if (hits > 0) cov = Math.min(1, hits * 0.35);
        }
        const sideFade = smoothstep(0, 3, x) * smoothstep(ew, ew - 3, x);
        charmMask[p] = cov * topFade * botFade * sideFade;
      }
    }

    const cCanvas = pool.charmCanvases[idx];
    cCanvas.width = ew;
    cCanvas.height = eh;
    const cCtx = cCanvas.getContext('2d');
    const cOut = cCtx.createImageData(ew, eh);
    const co = cOut.data;

    for (let y = 0; y < eh; y++) {
      const sy = topPx + y;
      for (let x = 0; x < ew; x++) {
        const p = y * ew + x;
        const m = charmMask[p];
        if (m <= 0.005) continue;
        const i = p * 4;
        const si = (sy * w + (leftPx + x)) * 4;
        const outA = assets.hasAlpha ? (srcPixels[si + 3] / 255) * m : fgScore[p] * m;
        if (outA > 0.005) {
          co[i]     = srcPixels[si];
          co[i + 1] = srcPixels[si + 1];
          co[i + 2] = srcPixels[si + 2];
          co[i + 3] = Math.round(clamp(outA, 0, 1) * 255);
        }
        if (assets.hasAlpha) {
          bd[i + 3] = Math.round(bd[i + 3] * (1 - m));
        }
      }
    }
    cCtx.putImageData(cOut, 0, 0);

    if (!assets.hasAlpha) {
      inpaintRegion(bd, ew, eh, charmMask);
    }

    baseCtx.putImageData(bImg, leftPx, topPx);
    assets.charms[idx] = { valid: true, boxW: ew, boxH: eh, pivotLocalX, pivotLocalY };
  });

  if (!assets.hasAlpha && state.config.bgLayer.subjectCutout && assets.fgMask) {
    applyPortraitCutout(baseCtx, w, h);
  }

  uploadGLBaseTexture();
}

// Applies non-destructive auto-matte cutout with 1px neighbor color decontamination to eliminate fringe halos
function applyPortraitCutout(baseCtx, w, h) {
  const fg = assets.fgMask;
  const img = baseCtx.getImageData(0, 0, w, h);
  const d = img.data;
  const src = new Uint8ClampedArray(d);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const a = fg[p];
      const idx = p * 4;
      if (a < 8) {
        d[idx + 3] = 0;
        continue;
      }
      const touchesBg =
        (x > 0 && fg[p - 1] < 128) ||
        (x < w - 1 && fg[p + 1] < 128) ||
        (y > 0 && fg[p - w] < 128) ||
        (y < h - 1 && fg[p + w] < 128);
      if (touchesBg) {
        let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const np = ny * w + nx;
            if (fg[np] >= 240) {
              const ni = np * 4;
              sumR += src[ni]; sumG += src[ni + 1]; sumB += src[ni + 2];
              cnt++;
            }
          }
        }
        if (cnt > 0) {
          d[idx]     = Math.round(sumR / cnt);
          d[idx + 1] = Math.round(sumG / cnt);
          d[idx + 2] = Math.round(sumB / cnt);
        }
        d[idx + 3] = Math.round(a * 0.72);
      } else {
        d[idx + 3] = a;
      }
    }
  }
  baseCtx.putImageData(img, 0, 0);
}

export function rebuildAllAssets(resetBrush = false) {
  if (!state.hasImage) return;
  if (resetBrush) assets.userMaskDelta.fill(0);
  rebuildBaseAndAccessories();
  buildHairMask128();
  sampleEyeAppearances();
  hooks.updateStatusBadge();
}

function commitLoadedBitmap(source, naturalW, naturalH, opts = {}) {
  const { isUserDrop = false, isSvg = false, preserveView = false, preserveBrush = false } = opts;
  if (!Number.isFinite(naturalW) || !Number.isFinite(naturalH) || naturalW < 1 || naturalH < 1 || naturalW * naturalH > MAX_PIXELS) {
    hooks.showToast(`Image dimensions out of bounds (${naturalW}×${naturalH}, max 256MP).`, true);
    return;
  }

  const targetDim = getTargetWorkDim();
  const scale = Math.min(1, targetDim / Math.max(naturalW, naturalH));
  const workW = Math.max(16, Math.round(naturalW * scale));
  const workH = Math.max(16, Math.round(naturalH * scale));

  assets.workW = workW;
  assets.workH = workH;
  assets.isSvg = isSvg;
  pool.srcCanvas.width = workW;
  pool.srcCanvas.height = workH;
  const sCtx = pool.srcCanvas.getContext('2d', { willReadFrequently: true });
  sCtx.clearRect(0, 0, workW, workH);
  sCtx.imageSmoothingEnabled = true;
  sCtx.imageSmoothingQuality = 'high';
  sCtx.drawImage(source, 0, 0, workW, workH);
  assets.srcPixels = sCtx.getImageData(0, 0, workW, workH).data;

  state.hasImage = true;
  analyzeImageTransparencyAndBounds();

  if (isUserDrop && assets.hasAlpha && state.config.backdrop === 'black') {
    hooks.setBackdrop('checker');
    hooks.showToast(isSvg ? 'Transparent SVG detected — Alpha pipeline active!' : 'Transparent image detected — Alpha pipeline active!');
  } else if (isUserDrop) {
    hooks.showToast(isSvg ? 'SVG portrait rasterized & loaded' : (assets.hasAlpha ? 'Transparent portrait loaded' : 'Portrait loaded'));
  }

  computeDrawRect();
  rebuildAllAssets(!preserveBrush);
  if (!preserveView) resetView(true);
  hooks.hideDropzone();
}

function loadBlobViaImage(blob, onLoad, onError) {
  const objUrl = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    try { onLoad(img); }
    finally { URL.revokeObjectURL(objUrl); }
  };
  img.onerror = () => {
    URL.revokeObjectURL(objUrl);
    onError();
  };
  img.src = objUrl;
}

async function decodeImageFile(file, targetDim, isStale, onDecoded) {
  const isSvg = file.type === SVG_MIME || (!file.type && /\.svg$/i.test(file.name));
  if (isSvg) {
    const prepared = await prepareSvgBlob(file, targetDim);
    if (isStale()) return;
    if (!prepared) {
      hooks.showToast('SVG rejected (invalid, oversized, or too complex).', true);
      return;
    }
    loadBlobViaImage(
      prepared.blob,
      (img) => { if (!isStale()) onDecoded(img, prepared.width, prepared.height, true); },
      () => { if (!isStale()) hooks.showToast('Could not render SVG image.', true); }
    );
    return;
  }

  const header = await inspectRasterHeader(file);
  if (isStale()) return;
  if (!header) {
    hooks.showToast('Unrecognized or corrupted image header.', true);
    return;
  }
  if (header.width > 0 && header.height > 0 && header.width * header.height > MAX_PIXELS) {
    hooks.showToast(`Image dimensions out of bounds (${header.width}×${header.height}, max 256MP).`, true);
    return;
  }

  if (typeof createImageBitmap === 'function') {
    let bmp = null;
    try {
      const resizeOpts = header.width > 0 && header.height > 0 && Math.max(header.width, header.height) > targetDim
        ? {
            resizeWidth: Math.max(16, Math.round(header.width * (targetDim / Math.max(header.width, header.height)))),
            resizeHeight: Math.max(16, Math.round(header.height * (targetDim / Math.max(header.width, header.height)))),
            resizeQuality: 'high'
          }
        : undefined;
      bmp = resizeOpts ? await createImageBitmap(file, resizeOpts) : await createImageBitmap(file);
      if (isStale()) return;
      if (bmp.width > 0 && bmp.height > 0) {
        onDecoded(bmp, bmp.width, bmp.height, false);
        return;
      }
    } catch (_) {
      // Fall back to HTMLImageElement decoding below
    } finally {
      if (bmp && typeof bmp.close === 'function') bmp.close();
    }
  }

  if (isStale()) return;
  loadBlobViaImage(
    file,
    (img) => { if (!isStale()) onDecoded(img, img.naturalWidth, img.naturalHeight, false); },
    () => { if (!isStale()) hooks.showToast('Could not decode image file.', true); }
  );
}

function validateFileBasics(file) {
  if (!file) return false;
  const isSvg = file.type === SVG_MIME || (!file.type && /\.svg$/i.test(file.name));
  if (!isSvg && !ALLOWED_MIMES.has(file.type)) {
    hooks.showToast('Unsupported format. Please use PNG, WebP, JPG, AVIF, or SVG.', true);
    return false;
  }
  if (file.size > MAX_FILE_BYTES) {
    hooks.showToast('File exceeds 100 MB safety limit.', true);
    return false;
  }
  return true;
}

function commitBgBitmap(source, naturalW, naturalH, isSvg, isUserDrop) {
  if (!Number.isFinite(naturalW) || !Number.isFinite(naturalH) || naturalW < 1 || naturalH < 1 || naturalW * naturalH > MAX_PIXELS) {
    hooks.showToast(`BG dimensions out of bounds (${naturalW}×${naturalH}).`, true);
    return;
  }
  const targetDim = getBgTargetWorkDim();
  const scale = Math.min(1, targetDim / Math.max(naturalW, naturalH));
  const workW = Math.max(16, Math.round(naturalW * scale));
  const workH = Math.max(16, Math.round(naturalH * scale));

  pool.bgCanvas.width = workW;
  pool.bgCanvas.height = workH;
  const bCtx = pool.bgCanvas.getContext('2d');
  bCtx.clearRect(0, 0, workW, workH);
  bCtx.imageSmoothingEnabled = true;
  bCtx.imageSmoothingQuality = 'high';
  bCtx.drawImage(source, 0, 0, workW, workH);

  assets.bgLayer.hasImage = true;
  assets.bgLayer.hasAlpha = detectCanvasHasAlpha(pool.bgCanvas);
  assets.bgLayer.isSvg = isSvg;
  assets.bgLayer.workW = workW;
  assets.bgLayer.workH = workH;
  state.config.bgLayer.enabled = true;

  if (isUserDrop) {
    hooks.showToast(assets.bgLayer.hasAlpha
      ? 'Transparent BG layer placed over stage!'
      : 'BG layer loaded (adjust Opacity or Blend to reveal Universe)');
  }
  hooks.updateStatusBadge();
  hooks.syncPanelUI();
}

export async function handleFile(file) {
  if (!validateFileBasics(file)) return;
  const gen = ++assets.portraitLoadGen;
  const isStale = () => gen !== assets.portraitLoadGen;
  await decodeImageFile(file, getTargetWorkDim(), isStale, (src, w, h, isSvg) => {
    assets.lastFile = file;
    assets.lastDefaultImg = null;
    commitLoadedBitmap(src, w, h, { isUserDrop: true, isSvg, preserveView: false, preserveBrush: false });
  });
}

export async function handleBgFile(file) {
  if (!validateFileBasics(file)) return;
  const gen = ++assets.bgLayer.loadGen;
  const isStale = () => gen !== assets.bgLayer.loadGen;
  await decodeImageFile(file, getBgTargetWorkDim(), isStale, (src, w, h, isSvg) => {
    assets.bgLayer.lastFile = file;
    commitBgBitmap(src, w, h, isSvg, true);
  });
}

export function clearBgImage() {
  assets.bgLayer.loadGen++;
  assets.bgLayer.hasImage = false;
  assets.bgLayer.hasAlpha = false;
  assets.bgLayer.isSvg = false;
  assets.bgLayer.workW = 0;
  assets.bgLayer.workH = 0;
  assets.bgLayer.lastFile = null;
  pool.bgCanvas.width = 0;
  pool.bgCanvas.height = 0;
  if (state.stageMode === 'dragBg') state.stageMode = 'view';
  hooks.updateStatusBadge();
  hooks.syncPanelUI();
}

export async function reloadCurrentImage() {
  if (state.hasImage) {
    const gen = ++assets.portraitLoadGen;
    const isStale = () => gen !== assets.portraitLoadGen;
    const opts = { isUserDrop: false, preserveView: true, preserveBrush: true };
    if (assets.lastFile) {
      await decodeImageFile(assets.lastFile, getTargetWorkDim(), isStale, (src, w, h, isSvg) => {
        commitLoadedBitmap(src, w, h, { ...opts, isSvg });
      });
    } else if (assets.lastDefaultImg) {
      const img = assets.lastDefaultImg;
      commitLoadedBitmap(img, img.naturalWidth, img.naturalHeight, { ...opts, isSvg: false });
    }
  }
  if (assets.bgLayer.hasImage && assets.bgLayer.lastFile) {
    const gen = ++assets.bgLayer.loadGen;
    const isStale = () => gen !== assets.bgLayer.loadGen;
    await decodeImageFile(assets.bgLayer.lastFile, getBgTargetWorkDim(), isStale, (src, w, h, isSvg) => {
      commitBgBitmap(src, w, h, isSvg, false);
    });
  }
}

export function loadDefaultPortrait() {
  const gen = ++assets.portraitLoadGen;
  const defImg = new Image();
  defImg.onload = () => {
    if (gen !== assets.portraitLoadGen) return;
    assets.lastDefaultImg = defImg;
    assets.lastFile = null;
    commitLoadedBitmap(defImg, defImg.naturalWidth, defImg.naturalHeight, { isUserDrop: false, isSvg: false });
  };
  defImg.src = './portrait.png';
}