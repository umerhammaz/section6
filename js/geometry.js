import { MIN_ZOOM, MAX_ZOOM, clamp } from './config.js';
import { canvas, ctx, state, assets, cam, hooks } from './state.js';

export function getFaceMetrics() {
  const aspect = assets.workW && assets.workH ? assets.workW / assets.workH : 1;
  const invA = 1 / aspect;
  const l = state.config.leftEye;
  const r = state.config.rightEye;
  const fx = (l.x + r.x) * 0.5;
  const fy = (l.y + r.y) * 0.5;
  const ipd = clamp(Math.hypot((r.x - l.x) * aspect, r.y - l.y), 0.035, 0.42);
  const faceRx = clamp(1.38 * ipd * invA, 0.04, 0.45);
  const faceRy = clamp(1.95 * ipd, 0.06, 0.48);

  return {
    aspect, invA, fx, fy, ipd, faceRx, faceRy,
    faceShield:     { cx: fx,                     cy: fy + 0.90 * ipd, rx: 0.92 * ipd * invA, ry: 1.68 * ipd },
    leftEarShield:  { cx: fx - 1.00 * ipd * invA, cy: fy + 1.66 * ipd, rx: 0.25 * ipd * invA, ry: 0.44 * ipd },
    rightEarShield: { cx: fx + 1.08 * ipd * invA, cy: fy + 1.56 * ipd, rx: 0.26 * ipd * invA, ry: 0.44 * ipd },
    neckShield:     { cx: fx,                     cy: fy + 2.75 * ipd, rx: 0.72 * ipd * invA, ry: 1.15 * ipd }
  };
}

export function ellipseDist(nx, ny, oval) {
  return Math.hypot((nx - oval.cx) / oval.rx, (ny - oval.cy) / oval.ry);
}

export function computeDrawRect() {
  if (!state.hasImage || state.vw < 2 || state.vh < 2 || assets.workW < 2 || assets.workH < 2) return;
  const pl = state.config.portraitLayer;
  const scale = Math.min(state.vw / assets.workW, state.vh / assets.workH) * pl.scale;
  const w = assets.workW * scale;
  const h = assets.workH * scale;
  state.drawRect = {
    x: (state.vw - w) * 0.5 + pl.offsetX * state.vw,
    y: (state.vh - h) * 0.5 + pl.offsetY * state.vh,
    w, h
  };
}

export function uvToBasePos(nx, ny) {
  const box = state.drawRect;
  return { x: box.x + nx * box.w, y: box.y + ny * box.h };
}

export function screenToBase(sx, sy) {
  return {
    x: (sx - (state.vw * 0.5 + cam.tx)) / cam.z + state.vw * 0.5,
    y: (sy - (state.vh * 0.5 + cam.ty)) / cam.z + state.vh * 0.5
  };
}

export function localToBase(eyeKey, lx, ly) {
  const e = state.config[eyeKey];
  const pos = uvToBasePos(e.x, e.y);
  const rad = (e.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: pos.x + lx * c - ly * s, y: pos.y + lx * s + ly * c };
}

export function baseToLocal(eyeKey, bx, by) {
  const e = state.config[eyeKey];
  const pos = uvToBasePos(e.x, e.y);
  const dx = bx - pos.x;
  const dy = by - pos.y;
  const rad = (e.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: dx * c + dy * s, y: -dx * s + dy * c };
}

export function getEyeHandles(eyeKey) {
  const e = state.config[eyeKey];
  const box = state.drawRect;
  const rx = e.rx * box.h;
  const ry = e.ry * box.h;
  return {
    leftCorner:  localToBase(eyeKey, -rx, 0),
    rightCorner: localToBase(eyeKey,  rx, 0),
    upperPeak:   localToBase(eyeKey,  0.75 * e.upperSkew * rx, -0.75 * e.upperArch * ry),
    lowerPeak:   localToBase(eyeKey,  0.75 * e.lowerSkew * rx,  0.75 * e.lowerArch * ry),
    center:      uvToBasePos(e.x, e.y)
  };
}

export function resizeViewport() {
  state.vw = Math.max(1, window.innerWidth);
  state.vh = Math.max(1, window.innerHeight);
  const maxDpr = state.config.global.highRes ? 3 : 2;
  state.dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
  canvas.width = Math.round(state.vw * state.dpr);
  canvas.height = Math.round(state.vh * state.dpr);
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  computeDrawRect();
}

export function clampPan() {
  const maxX = state.vw * 0.5 + Math.max(state.vw * 0.5, state.drawRect.w * cam.targetZ * 0.65);
  const maxY = state.vh * 0.5 + Math.max(state.vh * 0.5, state.drawRect.h * cam.targetZ * 0.65);
  cam.targetTx = clamp(cam.targetTx, -maxX, maxX);
  cam.targetTy = clamp(cam.targetTy, -maxY, maxY);
}

export function zoomAtPoint(nextZ, sx = state.vw * 0.5, sy = state.vh * 0.5, instant = false) {
  const z = clamp(nextZ, MIN_ZOOM, MAX_ZOOM);
  const bx = (sx - (state.vw * 0.5 + cam.targetTx)) / cam.targetZ + state.vw * 0.5;
  const by = (sy - (state.vh * 0.5 + cam.targetTy)) / cam.targetZ + state.vh * 0.5;
  cam.targetZ = z;
  cam.targetTx = sx - state.vw * 0.5 - (bx - state.vw * 0.5) * z;
  cam.targetTy = sy - state.vh * 0.5 - (by - state.vh * 0.5) * z;
  clampPan();
  if (instant) {
    cam.z = cam.targetZ;
    cam.tx = cam.targetTx;
    cam.ty = cam.targetTy;
  }
  hooks.syncZoomUI();
}

export function resetView(instant = false) {
  cam.targetZ = 1;
  cam.targetTx = 0;
  cam.targetTy = 0;
  if (instant) {
    cam.z = 1;
    cam.tx = 0;
    cam.ty = 0;
  }
  hooks.syncZoomUI();
}

export function focusPreset(z, focusMode) {
  if (z <= 1.01) {
    resetView();
    return;
  }
  let fx = state.vw * 0.5;
  let fy = state.vh * 0.5;
  if (state.hasImage) {
    if (state.activeTab === 'hairEarring' && focusMode === 'active') {
      const acc = state.config.accessories[state.activeAccIdx];
      const ep = uvToBasePos(acc.pivotX, acc.pivotY);
      fx = ep.x;
      fy = ep.y + state.drawRect.h * 0.03;
    } else if (focusMode === 'active') {
      const e = state.config[state.activeEyeKey];
      const p = uvToBasePos(e.x, e.y);
      fx = p.x;
      fy = p.y;
    } else {
      const l = uvToBasePos(state.config.leftEye.x, state.config.leftEye.y);
      const r = uvToBasePos(state.config.rightEye.x, state.config.rightEye.y);
      fx = (l.x + r.x) * 0.5;
      fy = state.activeTab === 'hairEarring' ? l.y + state.drawRect.h * 0.12 : (l.y + r.y) * 0.5;
    }
  }
  const openCenterX = state.calibrating ? Math.max(180, (state.vw - 348) * 0.5) : state.vw * 0.5;
  const openCenterY = state.vh * 0.5;
  cam.targetZ = clamp(z, MIN_ZOOM, MAX_ZOOM);
  cam.targetTx = openCenterX - state.vw * 0.5 - (fx - state.vw * 0.5) * cam.targetZ;
  cam.targetTy = openCenterY - state.vh * 0.5 - (fy - state.vh * 0.5) * cam.targetZ;
  clampPan();
  hooks.syncZoomUI();
}

export function updateCamera(dt) {
  const k = 1 - Math.exp(-14 * dt);
  cam.z  += (cam.targetZ  - cam.z)  * k;
  cam.tx += (cam.targetTx - cam.tx) * k;
  cam.ty += (cam.targetTy - cam.ty) * k;
  if (Math.abs(cam.z  - cam.targetZ)  < 0.001) cam.z  = cam.targetZ;
  if (Math.abs(cam.tx - cam.targetTx) < 0.05)  cam.tx = cam.targetTx;
  if (Math.abs(cam.ty - cam.targetTy) < 0.05)  cam.ty = cam.targetTy;
}