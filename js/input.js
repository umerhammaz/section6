import { MASK_SIZE, ZOOM_STEP, clamp, smoothstep, saveConfig } from './config.js';
import { canvas, state, assets, cam, pointer, universeState } from './state.js';
import {
  uvToBasePos, screenToBase, baseToLocal, getEyeHandles,
  computeDrawRect, clampPan, zoomAtPoint, resetView
} from './geometry.js';
import { triggerBlink, triggerWindGust } from './physics.js';
import {
  buildHairMask128, commitMaskCanvas, sampleEyeAppearances, rebuildBaseAndAccessories
} from './assets.js';
import { syncPanelUI, selectTab, toggleCalibrate, toggleFreeze, toggleCompareOriginal, scheduleRebuild } from './ui.js';

const activeTouches = new Map();
let pinchPrevDist = 0;
let pinchPrevMid = null;

function findHitHandle(baseX, baseY) {
  const hitRadius = 14 / cam.z;
  for (let i = 0; i < state.config.accessories.length; i++) {
    const acc = state.config.accessories[i];
    if (!acc.enabled && state.activeTab !== 'hairEarring') continue;
    const ep = uvToBasePos(acc.pivotX, acc.pivotY);
    if (Math.hypot(baseX - ep.x, baseY - ep.y) <= hitRadius * 1.15) {
      return { kind: 'accPivot', accIdx: i };
    }
  }

  const order = state.activeEyeKey === 'leftEye' ? ['leftEye', 'rightEye'] : ['rightEye', 'leftEye'];
  const handleNames = ['leftCorner', 'rightCorner', 'upperPeak', 'lowerPeak', 'center'];
  for (const eyeKey of order) {
    const handles = getEyeHandles(eyeKey);
    for (const name of handleNames) {
      const h = handles[name];
      if (Math.hypot(baseX - h.x, baseY - h.y) <= hitRadius) {
        return { kind: 'eye', eyeKey, handle: name };
      }
    }
  }
  return null;
}

function applyHairBrushAt(baseX, baseY) {
  const box = state.drawRect;
  if (box.w < 2 || box.h < 2) return;
  const nx = (baseX - box.x) / box.w;
  const ny = (baseY - box.y) / box.h;
  if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return;

  const N = MASK_SIZE;
  const cx = nx * N;
  const cy = ny * N;
  const r = state.brushRadius * (N / 128);
  const x0 = clamp(Math.floor(cx - r), 0, N - 1);
  const x1 = clamp(Math.ceil(cx + r), 0, N - 1);
  const y0 = clamp(Math.floor(cy - r), 0, N - 1);
  const y1 = clamp(Math.ceil(cy + r), 0, N - 1);
  const isPaint = state.brushMode === 'paint';

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > r) continue;
      const falloff = smoothstep(r, r * 0.2, dist);
      const i = y * N + x;
      assets.userMaskDelta[i] = isPaint
        ? clamp(assets.userMaskDelta[i] + 0.35 * falloff, -1, 1)
        : clamp(-assets.autoHairW[i] * falloff + assets.userMaskDelta[i] * (1 - falloff), -1, 1);
    }
  }
  commitMaskCanvas();
}

export function initInput() {
  canvas.addEventListener('pointerdown', (e) => {
    if (!state.hasImage) return;
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activeTouches.size === 2) {
      const pts = [...activeTouches.values()];
      pinchPrevDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchPrevMid = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
      state.drag = null;
      return;
    }

    const startPan = () => {
      state.drag = { kind: 'pan', lastX: e.clientX, lastY: e.clientY };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = 'grabbing';
    };

    if (e.button === 1 || e.altKey || !state.calibrating) {
      startPan();
      return;
    }

    if (state.activeTab === 'stageBg') {
      if (state.stageMode === 'dragL1' && state.hasImage) {
        state.drag = { kind: 'dragL1', lastX: e.clientX, lastY: e.clientY };
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (state.stageMode === 'dragBg' && assets.bgLayer.hasImage) {
        state.drag = { kind: 'dragBg', lastX: e.clientX, lastY: e.clientY };
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (state.stageMode === 'dragStars' && state.config.backdrop === 'universe') {
        universeState.velX = 0;
        universeState.velY = 0;
        state.drag = { kind: 'dragStars', lastX: e.clientX, lastY: e.clientY };
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (state.stageMode === 'dragFlare' && state.config.backdrop === 'universe') {
        state.drag = { kind: 'dragFlare', lastX: e.clientX, lastY: e.clientY };
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        canvas.style.cursor = 'grabbing';
        return;
      }
      startPan();
      return;
    }

    const base = screenToBase(e.clientX, e.clientY);
    if (state.activeTab === 'hairEarring' && state.brushMode !== 'off') {
      state.drag = { kind: 'brush' };
      applyHairBrushAt(base.x, base.y);
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      return;
    }

    const hit = findHitHandle(base.x, base.y);
    if (!hit) {
      startPan();
      return;
    }

    if (hit.kind === 'accPivot') {
      state.activeAccIdx = hit.accIdx;
      selectTab('hairEarring');
      const acc = state.config.accessories[hit.accIdx];
      const ep = uvToBasePos(acc.pivotX, acc.pivotY);
      state.drag = { kind: 'accPivot', accIdx: hit.accIdx, grabDx: ep.x - base.x, grabDy: ep.y - base.y };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      canvas.style.cursor = 'grabbing';
      return;
    }

    selectTab(hit.eyeKey);
    const handles = getEyeHandles(hit.eyeKey);
    let pinX = 0, pinY = 0, grabDx = 0, grabDy = 0;
    if (hit.handle === 'leftCorner')       { pinX = handles.rightCorner.x; pinY = handles.rightCorner.y; }
    else if (hit.handle === 'rightCorner') { pinX = handles.leftCorner.x;  pinY = handles.leftCorner.y; }
    else if (hit.handle === 'center')      { grabDx = handles.center.x - base.x; grabDy = handles.center.y - base.y; }

    state.drag = { kind: 'eye', eyeKey: hit.eyeKey, handle: hit.handle, pinX, pinY, grabDx, grabDy };
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    canvas.style.cursor = 'grabbing';
  });

  window.addEventListener('pointermove', (e) => {
    if (activeTouches.has(e.pointerId)) {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (state.hasImage && activeTouches.size === 2 && pinchPrevDist > 10 && pinchPrevMid) {
      const pts = [...activeTouches.values()];
      const curDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const curMid = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
      cam.targetTx += curMid.x - pinchPrevMid.x;
      cam.targetTy += curMid.y - pinchPrevMid.y;
      cam.tx = cam.targetTx;
      cam.ty = cam.targetTy;
      zoomAtPoint(cam.targetZ * (curDist / pinchPrevDist), curMid.x, curMid.y, true);
      pinchPrevDist = curDist;
      pinchPrevMid = curMid;
      return;
    }

    pointer.x = clamp(e.clientX, -state.vw, state.vw * 2);
    pointer.y = clamp(e.clientY, -state.vh, state.vh * 2);
    pointer.lastMove = performance.now();
    if (!state.hasImage || state.drawRect.w < 2 || state.drawRect.h < 2) return;

    if (state.drag && state.drag.kind === 'pan') {
      cam.targetTx += e.clientX - state.drag.lastX;
      cam.targetTy += e.clientY - state.drag.lastY;
      clampPan();
      cam.tx = cam.targetTx;
      cam.ty = cam.targetTy;
      state.drag.lastX = e.clientX;
      state.drag.lastY = e.clientY;
      return;
    }

    if (state.calibrating && state.drag) {
      if (state.drag.kind === 'dragL1') {
        const pl = state.config.portraitLayer;
        const dx = e.clientX - state.drag.lastX;
        const dy = e.clientY - state.drag.lastY;
        pl.offsetX = clamp(pl.offsetX + dx / Math.max(state.vw * cam.z, 1), -1, 1);
        pl.offsetY = clamp(pl.offsetY + dy / Math.max(state.vh * cam.z, 1), -1, 1);
        state.drag.lastX = e.clientX;
        state.drag.lastY = e.clientY;
        computeDrawRect();
        syncPanelUI();
        return;
      }
      if (state.drag.kind === 'dragBg') {
        const bg = state.config.bgLayer;
        const effZ = Math.max(0.25, 1 + (cam.z - 1) * bg.parallax);
        const dx = e.clientX - state.drag.lastX;
        const dy = e.clientY - state.drag.lastY;
        bg.offsetX = clamp(bg.offsetX + dx / (Math.max(state.vw, 1) * effZ), -1, 1);
        bg.offsetY = clamp(bg.offsetY + dy / (Math.max(state.vh, 1) * effZ), -1, 1);
        state.drag.lastX = e.clientX;
        state.drag.lastY = e.clientY;
        syncPanelUI();
        return;
      }
      if (state.drag.kind === 'dragStars') {
        const u = state.config.universe;
        const invH = 1 / Math.max(state.vh, 1);
        const dx = e.clientX - state.drag.lastX;
        const dy = e.clientY - state.drag.lastY;
        u.offsetX = clamp(u.offsetX - dx * invH, -4, 4);
        u.offsetY = clamp(u.offsetY - dy * invH, -4, 4);
        universeState.velX = clamp(-dx * invH * 22, -2.5, 2.5);
        universeState.velY = clamp(-dy * invH * 22, -2.5, 2.5);
        state.drag.lastX = e.clientX;
        state.drag.lastY = e.clientY;
        syncPanelUI();
        return;
      }
      if (state.drag.kind === 'dragFlare') {
        const u = state.config.universe;
        const dx = e.clientX - state.drag.lastX;
        const dy = e.clientY - state.drag.lastY;
        u.flareX = clamp(u.flareX + dx / Math.max(state.vw, 1), -0.5, 0.5);
        u.flareY = clamp(u.flareY + dy / Math.max(state.vh, 1), -0.5, 0.5);
        state.drag.lastX = e.clientX;
        state.drag.lastY = e.clientY;
        syncPanelUI();
        return;
      }

      const base = screenToBase(e.clientX, e.clientY);
      const box = state.drawRect;

      if (state.drag.kind === 'brush') {
        applyHairBrushAt(base.x, base.y);
        return;
      }
      if (state.drag.kind === 'accPivot') {
        const acc = state.config.accessories[state.drag.accIdx];
        acc.pivotX = clamp((base.x + state.drag.grabDx - box.x) / box.w, 0.05, 0.95);
        acc.pivotY = clamp((base.y + state.drag.grabDy - box.y) / box.h, 0.10, 0.95);
        syncPanelUI();
        return;
      }

      const eye = state.config[state.drag.eyeKey];
      const rx = eye.rx * box.h;
      const ry = eye.ry * box.h;

      if (state.drag.handle === 'center') {
        eye.x = clamp((base.x + state.drag.grabDx - box.x) / box.w, 0.05, 0.95);
        eye.y = clamp((base.y + state.drag.grabDy - box.y) / box.h, 0.05, 0.95);
      } else if (state.drag.handle === 'rightCorner' || state.drag.handle === 'leftCorner') {
        const vx = state.drag.handle === 'rightCorner' ? (base.x - state.drag.pinX) : (state.drag.pinX - base.x);
        const vy = state.drag.handle === 'rightCorner' ? (base.y - state.drag.pinY) : (state.drag.pinY - base.y);
        const dist = Math.hypot(vx, vy);
        if (vx > 6 && dist >= 10) {
          eye.x = clamp(((state.drag.pinX + base.x) * 0.5 - box.x) / box.w, 0.05, 0.95);
          eye.y = clamp(((state.drag.pinY + base.y) * 0.5 - box.y) / box.h, 0.05, 0.95);
          eye.rx = clamp((dist * 0.5) / box.h, 0.012, 0.110);
          eye.angle = clamp((Math.atan2(vy, vx) * 180) / Math.PI, -50, 50);
        }
      } else if (state.drag.handle === 'upperPeak') {
        const loc = baseToLocal(state.drag.eyeKey, base.x, base.y);
        eye.upperSkew = clamp(loc.x / (0.75 * rx), -0.55, 0.55);
        eye.upperArch = clamp(-loc.y / (0.75 * ry), 0.20, 3.00);
      } else if (state.drag.handle === 'lowerPeak') {
        const loc = baseToLocal(state.drag.eyeKey, base.x, base.y);
        eye.lowerSkew = clamp(loc.x / (0.75 * rx), -0.55, 0.55);
        eye.lowerArch = clamp(loc.y / (0.75 * ry), -1.00, 1.80);
      }
      syncPanelUI();
      return;
    }

    if (state.calibrating) {
      if (state.activeTab === 'hairEarring' && state.brushMode !== 'off') {
        state.hoverHandle = null;
        canvas.style.cursor = 'crosshair';
      } else if (state.activeTab === 'stageBg' && state.stageMode !== 'view') {
        state.hoverHandle = null;
        canvas.style.cursor = 'grab';
      } else {
        const base = screenToBase(e.clientX, e.clientY);
        state.hoverHandle = findHitHandle(base.x, base.y);
        canvas.style.cursor = state.hoverHandle ? 'grab' : 'default';
      }
    } else {
      state.hoverHandle = null;
      canvas.style.cursor = 'default';
    }
  });

  const endPointer = (e) => {
    activeTouches.delete(e.pointerId);
    if (activeTouches.size < 2) { pinchPrevDist = 0; pinchPrevMid = null; }
    if (state.drag) {
      const kind = state.drag.kind;
      state.drag = null;
      if (kind === 'accPivot') { rebuildBaseAndAccessories(); saveConfig(state.config); }
      else if (kind === 'eye') { sampleEyeAppearances(); buildHairMask128(); saveConfig(state.config); }
      else if (kind === 'brush' || kind === 'dragL1' || kind === 'dragBg' || kind === 'dragStars' || kind === 'dragFlare') { saveConfig(state.config); }
      canvas.style.cursor = state.hoverHandle || (state.calibrating && state.activeTab === 'stageBg' && state.stageMode !== 'view')
        ? 'grab'
        : (state.calibrating && state.brushMode !== 'off' && state.activeTab === 'hairEarring' ? 'crosshair' : 'default');
    }
  };
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', (e) => {
    if (!state.hasImage) return;
    e.preventDefault();
    const factor = Math.exp(-clamp(e.deltaY, -240, 240) * 0.0018);
    if (state.calibrating && state.activeTab === 'stageBg' && state.stageMode === 'dragL1') {
      state.config.portraitLayer.scale = clamp(state.config.portraitLayer.scale * factor, 0.2, 3.0);
      computeDrawRect();
      syncPanelUI();
      saveConfig(state.config);
      return;
    }
    if (state.calibrating && state.activeTab === 'stageBg' && state.stageMode === 'dragBg' && assets.bgLayer.hasImage) {
      state.config.bgLayer.scale = clamp(state.config.bgLayer.scale * factor, 0.2, 4.0);
      syncPanelUI();
      saveConfig(state.config);
      return;
    }
    if (state.calibrating && state.activeTab === 'stageBg' && state.stageMode === 'dragFlare' && state.config.backdrop === 'universe') {
      const u = state.config.universe;
      const wrapDeg = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
      const degStep = clamp(e.deltaY, -240, 240) * 0.08;
      if (e.altKey) {
        u.streakAngle = wrapDeg(u.streakAngle + degStep);
      } else if (e.shiftKey) {
        if (u.flareShape === 'orb') u.streakAngle = wrapDeg(u.streakAngle + degStep);
        else u.flareAngle = wrapDeg(u.flareAngle + degStep);
      } else {
        u.flareSize = clamp(u.flareSize * factor, 0.25, 2.5);
      }
      syncPanelUI();
      saveConfig(state.config);
      return;
    }
    zoomAtPoint(cam.targetZ * factor, e.clientX, e.clientY);
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (k === 'c') toggleCalibrate();
    if (k === 'o') toggleCompareOriginal();
    if (k === 'b') triggerBlink();
    if (k === 'g') triggerWindGust();
    if (k === 'f' && state.calibrating) toggleFreeze();
    if (k === '+' || k === '=') zoomAtPoint(cam.targetZ * ZOOM_STEP);
    if (k === '-' || k === '_') zoomAtPoint(cam.targetZ / ZOOM_STEP);
    if (k === '0') resetView();

    if (state.calibrating && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(k)) {
      e.preventDefault();
      const step = e.shiftKey ? 0.0015 : 0.0003;
      if (state.activeTab === 'hairEarring') {
        const acc = state.config.accessories[state.activeAccIdx];
        if (k === 'arrowleft')  acc.pivotX = clamp(acc.pivotX - step, 0.05, 0.95);
        if (k === 'arrowright') acc.pivotX = clamp(acc.pivotX + step, 0.05, 0.95);
        if (k === 'arrowup')    acc.pivotY = clamp(acc.pivotY - step, 0.10, 0.95);
        if (k === 'arrowdown')  acc.pivotY = clamp(acc.pivotY + step, 0.10, 0.95);
        scheduleRebuild(rebuildBaseAndAccessories);
      } else {
        const eye = state.config[state.activeEyeKey];
        if (k === 'arrowleft')  eye.x = clamp(eye.x - step, 0.05, 0.95);
        if (k === 'arrowright') eye.x = clamp(eye.x + step, 0.05, 0.95);
        if (k === 'arrowup')    eye.y = clamp(eye.y - step, 0.05, 0.95);
        if (k === 'arrowdown')  eye.y = clamp(eye.y + step, 0.05, 0.95);
        scheduleRebuild(() => { sampleEyeAppearances(); buildHairMask128(); });
      }
      saveConfig(state.config);
      syncPanelUI();
    }
  });
}