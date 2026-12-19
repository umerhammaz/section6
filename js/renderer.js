import { clamp } from './config.js';
import { ctx, state, pool, assets, cam, gaze, blink, windState, pendulums, glState } from './state.js';
import { getFaceMetrics, uvToBasePos, getEyeHandles } from './geometry.js';
import { drawWebGLPortrait } from './webgl.js';
import { sampleAmbientWind } from './physics.js';
import { drawUniverse, getFlareScreenPos } from './universe.js';

export function buildCheckerPattern() {
  const pc = document.createElement('canvas');
  pc.width = 24;
  pc.height = 24;
  const pctx = pc.getContext('2d');
  pctx.fillStyle = '#14171f';
  pctx.fillRect(0, 0, 24, 24);
  pctx.fillStyle = '#1d222e';
  pctx.fillRect(0, 0, 12, 12);
  pctx.fillRect(12, 12, 12, 12);
  assets.checkerPattern = ctx.createPattern(pc, 'repeat');
}

export function drawStageBackdrop(now = performance.now()) {
  const { vw, vh } = state;
  const mode = state.config.backdrop;
  ctx.clearRect(0, 0, vw, vh);
  if (mode === 'transparent') return;
  if (mode === 'universe') {
    drawUniverse(now);
    return;
  }

  if (mode === 'black') {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, vw, vh);
  } else if (mode === 'checker') {
    ctx.fillStyle = assets.checkerPattern || '#14171f';
    ctx.fillRect(0, 0, vw, vh);
  } else if (mode === 'studio') {
    const g = ctx.createRadialGradient(vw * 0.5, vh * 0.46, vh * 0.05, vw * 0.5, vh * 0.5, Math.max(vw, vh) * 0.72);
    g.addColorStop(0, '#1f2533');
    g.addColorStop(0.55, '#0e1118');
    g.addColorStop(1, '#040507');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, vw, vh);
  } else if (mode === 'light') {
    const g = ctx.createRadialGradient(vw * 0.5, vh * 0.44, vh * 0.05, vw * 0.5, vh * 0.5, Math.max(vw, vh) * 0.72);
    g.addColorStop(0, '#f3f5f8');
    g.addColorStop(1, '#cfd6e2');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, vw, vh);
  }
}

function drawCustomBackgroundLayer() {
  const layer = assets.bgLayer;
  const bg = state.config.bgLayer;
  if (!layer.hasImage || !bg.enabled || bg.opacity <= 0.005 || layer.workW < 1 || layer.workH < 1) return;

  const { vw, vh } = state;
  const dr = state.drawRect;
  const usePortraitBox = bg.fit === 'portrait' && state.hasImage && dr.w >= 2 && dr.h >= 2;
  const refX = usePortraitBox ? dr.x : 0;
  const refY = usePortraitBox ? dr.y : 0;
  const refW = usePortraitBox ? dr.w : vw;
  const refH = usePortraitBox ? dr.h : vh;

  const fitScale = bg.fit === 'contain'
    ? Math.min(refW / layer.workW, refH / layer.workH)
    : Math.max(refW / layer.workW, refH / layer.workH);
  const drawW = layer.workW * fitScale;
  const drawH = layer.workH * fitScale;
  const cx = refX + refW * 0.5;
  const cy = refY + refH * 0.5;

  const p = bg.parallax;
  const effZ = 1 + (cam.z - 1) * p;
  const effTx = cam.tx * p;
  const effTy = cam.ty * p;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = state.config.global.highRes ? 'high' : 'medium';
  ctx.globalAlpha = bg.opacity;
  ctx.globalCompositeOperation = bg.blend;
  if (bg.blur > 0.2 && 'filter' in ctx) {
    ctx.filter = `blur(${bg.blur}px)`;
  }

  ctx.translate(vw * 0.5 + effTx, vh * 0.5 + effTy);
  ctx.scale(effZ, effZ);
  ctx.translate(-vw * 0.5, -vh * 0.5);

  ctx.translate(cx + bg.offsetX * vw, cy + bg.offsetY * vh);
  ctx.rotate((bg.rotation * Math.PI) / 180);
  ctx.scale(bg.scale, bg.scale);
  ctx.drawImage(pool.bgCanvas, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
  ctx.restore();
}

function drawPortraitLayer(now) {
  const box = state.drawRect;
  if (state.config.global.enableHairWarp && glState.ready) {
    drawWebGLPortrait(now);
    ctx.drawImage(pool.glCanvas, box.x, box.y, box.w, box.h);
  } else {
    ctx.drawImage(pool.baseCanvas, box.x, box.y, box.w, box.h);
  }
}

function traceEyelidPath(c, rx, ry, uArch, uSkew, lArch, lSkew) {
  c.beginPath();
  c.moveTo(-rx, 0);
  c.bezierCurveTo(-rx * (0.50 - uSkew), -ry * uArch, rx * (0.50 + uSkew), -ry * uArch, rx, 0);
  c.bezierCurveTo( rx * (0.48 + lSkew),  ry * lArch, -rx * (0.48 - lSkew),  ry * lArch, -rx, 0);
  c.closePath();
}

function drawProceduralEye(eyeKey, eyeGaze, eyeIdx) {
  const cfg = state.config;
  const e = cfg[eyeKey];
  const app = assets.eyeAppearance[eyeKey];
  const box = state.drawRect;
  const pos = uvToBasePos(e.x, e.y);
  const angleRad = (e.angle * Math.PI) / 180;
  const rx = e.rx * box.h;
  const ry = e.ry * box.h;
  const irisR = rx * e.irisScale;
  const sphereR = rx * 1.18;

  const follow = cfg.global.lidFollow;
  const pitchShift = state.freezeGaze ? 0 : eyeGaze.pitch;
  const dynUpperArch = clamp(e.upperArch * (1 - (pitchShift > 0 ? pitchShift * 0.44 : pitchShift * 0.16) * follow), 0.22, 3.2);
  const dynLowerArch = clamp(e.lowerArch + (pitchShift < 0 ? -pitchShift * 0.22 : -pitchShift * 0.08) * follow, -1.0, 2.0);

  const lx = Math.sin(eyeGaze.yaw) * Math.cos(eyeGaze.pitch);
  const ly = Math.sin(eyeGaze.pitch);
  const lz = Math.cos(eyeGaze.yaw) * Math.cos(eyeGaze.pitch);
  const headPitch = (cfg.global.headPitchDeg * Math.PI) / 180;
  const sinH = Math.sin(headPitch);
  const cosH = Math.cos(headPitch);

  const wx = lx;
  const wy = ly * cosH - lz * sinH;
  const wz = ly * sinH + lz * cosH;

  const irisX = wx * sphereR + e.restX * rx;
  const irisY = (wy + sinH) * sphereR + e.restY * ry;
  const radialLen = Math.hypot(wx, wy);
  const radialAngle = radialLen > 1e-4 ? Math.atan2(wy, wx) : 0;
  const foreshorten = clamp(wz, 0.48, 1.0);

  const alpha = state.calibrating ? state.xrayOpacity : 1.0;
  if (alpha > 0.005 && rx > 1 && ry > 0.5) {
    const sc = pool.eyeScratch;
    const sctx = sc.getContext('2d');
    const mc = pool.eyeMask;
    const mctx = mc.getContext('2d');

    const padR = Math.max(rx * 1.55, ry * (dynUpperArch + 2.0));
    const bufScale = clamp(Math.min(108 / Math.max(1, padR), state.dpr * cam.z), 0.75, 4.5);
    const cx = sc.width * 0.5;
    const cy = sc.height * 0.5;

    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, sc.width, sc.height);
    sctx.save();
    sctx.translate(cx, cy);
    sctx.scale(bufScale, bufScale);
    sctx.rotate(angleRad);
    traceEyelidPath(sctx, rx, ry, dynUpperArch, e.upperSkew, dynLowerArch, e.lowerSkew);
    sctx.clip();
    sctx.rotate(-angleRad);

    const [sr, sg, sb] = app.sclera;
    const t = e.scleraTone;
    const cHi = (c) => clamp(Math.round(c * t), 0, 255);
    const cMd = (c) => clamp(Math.round(c * t * 0.76), 0, 255);
    const cEd = (c) => clamp(Math.round(c * t * 0.42), 0, 255);
    const scleraGrad = sctx.createRadialGradient(irisX * 0.14, ry * 0.1, rx * 0.08, 0, -ry * 0.12, rx * 1.24);
    scleraGrad.addColorStop(0,    `rgb(${cHi(sr)},${cHi(sg)},${cHi(sb)})`);
    scleraGrad.addColorStop(0.62, `rgb(${cMd(sr)},${cMd(sg)},${cMd(sb)})`);
    scleraGrad.addColorStop(1,    `rgb(${cEd(sr)},${cEd(sg)},${cEd(sb)})`);
    sctx.fillStyle = scleraGrad;
    sctx.fillRect(-rx * 1.9, -ry * 5, rx * 3.8, ry * 10);

    const nasalX = (eyeKey === 'leftEye' ? 1 : -1) * rx * 0.92;
    const carGrad = sctx.createRadialGradient(nasalX, 0, 0, nasalX, 0, rx * 0.34);
    carGrad.addColorStop(0, `rgba(${Math.round(app.lidBot[0] * 0.75)},${Math.round(app.lidBot[1] * 0.55)},${Math.round(app.lidBot[2] * 0.55)},0.34)`);
    carGrad.addColorStop(1, 'rgba(0,0,0,0)');
    sctx.fillStyle = carGrad;
    sctx.fillRect(-rx * 1.5, -ry * 3, rx * 3, ry * 6);

    sctx.save();
    sctx.translate(irisX, irisY);
    sctx.rotate(radialAngle);
    sctx.scale(foreshorten, 1);
    sctx.rotate(-radialAngle);

    const [ir, ig, ib] = app.iris;
    const irisGrad = sctx.createRadialGradient(0, irisR * 0.22, irisR * 0.14, 0, 0, irisR);
    irisGrad.addColorStop(0.0,  `rgb(${Math.round(ir * 0.55)},${Math.round(ig * 0.55)},${Math.round(ib * 0.55)})`);
    irisGrad.addColorStop(0.55, `rgb(${clamp(Math.round(ir * 1.15), 0, 255)},${clamp(Math.round(ig * 1.15), 0, 255)},${clamp(Math.round(ib * 1.15), 0, 255)})`);
    irisGrad.addColorStop(0.84, `rgb(${Math.round(ir * 0.52)},${Math.round(ig * 0.52)},${Math.round(ib * 0.52)})`);
    irisGrad.addColorStop(1.0,  `rgb(${Math.round(ir * 0.16)},${Math.round(ig * 0.16)},${Math.round(ib * 0.16)})`);
    sctx.beginPath();
    sctx.arc(0, 0, irisR, 0, Math.PI * 2);
    sctx.fillStyle = irisGrad;
    sctx.fill();

    const photoMix = app.irisValid ? cfg.global.photoIrisMix : 0;
    if (photoMix > 0.01) {
      sctx.save();
      sctx.globalAlpha = photoMix;
      sctx.drawImage(pool.irisSprites[eyeIdx], -irisR, -irisR, irisR * 2, irisR * 2);
      sctx.restore();
    }

    sctx.save();
    sctx.beginPath();
    sctx.arc(0, 0, irisR * 0.94, 0, Math.PI * 2);
    sctx.clip();
    const fiberAlpha = 1 - photoMix * 0.55;
    for (let i = 0; i < 34; i++) {
      const a = (i / 34) * Math.PI * 2;
      sctx.strokeStyle = i % 2 === 0
        ? `rgba(235, 240, 248, ${0.13 * fiberAlpha})`
        : `rgba(14, 16, 22, ${0.22 * fiberAlpha})`;
      sctx.lineWidth = Math.max(0.45, irisR * 0.052);
      sctx.beginPath();
      sctx.moveTo(Math.cos(a) * irisR * 0.36, Math.sin(a) * irisR * 0.36);
      sctx.lineTo(Math.cos(a) * irisR * 0.92, Math.sin(a) * irisR * 0.92);
      sctx.stroke();
    }

    if (cfg.global.irisGloss > 0.01) {
      const cX = (0.34 - wx * 0.25) * irisR;
      const cY = (0.48 - wy * 0.20) * irisR;
      const caustic = sctx.createRadialGradient(cX, cY, irisR * 0.05, cX * 0.85, cY * 0.85, irisR * 0.72);
      caustic.addColorStop(0, `rgba(${clamp(ir + 95, 190, 255)},${clamp(ig + 95, 190, 255)},${clamp(ib + 100, 195, 255)},${cfg.global.irisGloss})`);
      caustic.addColorStop(1, 'rgba(255,255,255,0)');
      sctx.fillStyle = caustic;
      sctx.beginPath();
      sctx.arc(0, 0, irisR * 0.92, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    sctx.strokeStyle = 'rgba(10, 12, 16, 0.82)';
    sctx.lineWidth = Math.max(0.75, irisR * 0.11);
    sctx.beginPath();
    sctx.arc(0, 0, irisR * 0.95, 0, Math.PI * 2);
    sctx.stroke();

    const pupilR = irisR * (0.42 + gaze.pupilDilation * 0.095);
    sctx.beginPath();
    sctx.arc(wx * irisR * 0.08, wy * irisR * 0.08, pupilR, 0, Math.PI * 2);
    sctx.fillStyle = '#060709';
    sctx.fill();
    sctx.restore();

    sctx.save();
    sctx.translate(irisX * 0.30 - irisR * 0.27, irisY * 0.30 - irisR * 0.25);
    sctx.rotate(-0.35);
    sctx.fillStyle = 'rgba(250, 252, 255, 0.93)';
    sctx.beginPath();
    sctx.ellipse(0, 0, irisR * 0.16, irisR * 0.10, 0, 0, Math.PI * 2);
    sctx.fill();
    sctx.fillStyle = 'rgba(240, 246, 255, 0.56)';
    sctx.beginPath();
    sctx.arc(irisR * 0.48, irisR * 0.42, irisR * 0.055, 0, Math.PI * 2);
    sctx.fill();
    sctx.restore();

    sctx.rotate(angleRad);
    const sAmt = cfg.global.lidShadow;
    if (sAmt > 0.01) {
      sctx.save();
      sctx.strokeStyle = `rgba(8, 10, 14, ${Math.min(1, 0.86 * sAmt)})`;
      sctx.lineWidth = ry * 0.48 * sAmt;
      sctx.shadowColor = `rgba(6, 8, 12, ${Math.min(1, 0.94 * sAmt)})`;
      sctx.shadowBlur = ry * 0.72 * sAmt;
      sctx.shadowOffsetY = ry * 0.25 * sAmt;
      sctx.beginPath();
      sctx.moveTo(-rx * 1.08, -ry * 0.05);
      sctx.bezierCurveTo(-rx * (0.50 - e.upperSkew), -ry * (dynUpperArch + 0.10), rx * (0.50 + e.upperSkew), -ry * (dynUpperArch + 0.10), rx * 1.08, -ry * 0.05);
      sctx.stroke();

      sctx.shadowBlur = 0;
      sctx.shadowOffsetY = 0;
      sctx.strokeStyle = `rgba(${cHi(sr)},${cHi(sg)},${cHi(sb)}, 0.24)`;
      sctx.lineWidth = Math.max(0.55, ry * 0.09);
      sctx.beginPath();
      sctx.moveTo(-rx * 0.65, ry * 0.08);
      sctx.bezierCurveTo(-rx * (0.35 - e.lowerSkew), ry * (dynLowerArch - 0.08), rx * (0.35 + e.lowerSkew), ry * (dynLowerArch - 0.08), rx * 0.65, ry * 0.08);
      sctx.stroke();
      sctx.restore();
    }

    if (blink.value > 0.002) {
      const bt = blink.value;
      const curCtrlY = (-ry * dynUpperArch) + (ry * dynLowerArch + ry * dynUpperArch) * bt;
      const curSkew = e.upperSkew + (e.lowerSkew - e.upperSkew) * bt;
      const [tr, tg, tb] = app.lidTop;
      const [br2, bg2, bb2] = app.lidBot;

      sctx.save();
      sctx.beginPath();
      sctx.moveTo(-rx * 1.25, -ry * 4.5);
      sctx.lineTo( rx * 1.25, -ry * 4.5);
      sctx.lineTo( rx, 0);
      sctx.bezierCurveTo(rx * (0.50 + curSkew), curCtrlY, -rx * (0.50 - curSkew), curCtrlY, -rx, 0);
      sctx.closePath();
      const lidGrad = sctx.createLinearGradient(0, -ry * 1.8, 0, ry * 0.85);
      lidGrad.addColorStop(0,    `rgb(${Math.round(tr * 0.72)},${Math.round(tg * 0.72)},${Math.round(tb * 0.72)})`);
      lidGrad.addColorStop(0.72, `rgb(${Math.round((tr + br2) * 0.54)},${Math.round((tg + bg2) * 0.54)},${Math.round((tb + bb2) * 0.54)})`);
      lidGrad.addColorStop(1,    `rgb(${Math.round(tr * 0.35)},${Math.round(tg * 0.35)},${Math.round(tb * 0.35)})`);
      sctx.fillStyle = lidGrad;
      sctx.fill();
      sctx.strokeStyle = 'rgba(12, 13, 16, 0.9)';
      sctx.lineWidth = Math.max(1.1, ry * 0.22);
      sctx.beginPath();
      sctx.moveTo(-rx, 0);
      sctx.bezierCurveTo(-rx * (0.50 - curSkew), curCtrlY, rx * (0.50 + curSkew), curCtrlY, rx, 0);
      sctx.stroke();
      sctx.restore();
    }
    sctx.restore();

    const featherPx = cfg.global.lidFeather;
    if (featherPx > 0.05) {
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.clearRect(0, 0, mc.width, mc.height);
      mctx.save();
      mctx.translate(cx, cy);
      mctx.scale(bufScale, bufScale);
      mctx.rotate(angleRad);
      mctx.fillStyle = '#fff';
      mctx.shadowColor = '#fff';
      mctx.shadowBlur = featherPx * bufScale;
      traceEyelidPath(mctx, rx * 0.97, ry * 0.95, dynUpperArch, e.upperSkew, dynLowerArch, e.lowerSkew);
      mctx.fill();
      mctx.restore();

      sctx.save();
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(mc, 0, 0);
      sctx.restore();
    }

    ctx.save();
    ctx.globalAlpha = alpha;
    const drawW = sc.width / bufScale;
    const drawH = sc.height / bufScale;
    ctx.drawImage(sc, pos.x - drawW * 0.5, pos.y - drawH * 0.5, drawW, drawH);
    ctx.restore();
  }

  if (state.calibrating && (state.activeTab === 'leftEye' || state.activeTab === 'rightEye')) {
    const isActive = eyeKey === state.activeEyeKey;
    const invZ = 1 / cam.z;
    ctx.save();
    ctx.translate(pos.x, pos.y);
    ctx.rotate(angleRad);
    traceEyelidPath(ctx, rx, ry, e.upperArch, e.upperSkew, e.lowerArch, e.lowerSkew);
    ctx.strokeStyle = isActive ? 'rgba(56, 189, 248, 0.95)' : 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = (isActive ? 1.5 : 1.0) * invZ;
    ctx.stroke();
    ctx.restore();

    const handles = getEyeHandles(eyeKey);
    const defs = [
      { name: 'leftCorner',  color: '#f8fafc', ring: '#38bdf8', r: 4.5 },
      { name: 'rightCorner', color: '#f8fafc', ring: '#38bdf8', r: 4.5 },
      { name: 'upperPeak',   color: '#38bdf8', ring: '#0c4a6e', r: 4.2 },
      { name: 'lowerPeak',   color: '#fbbf24', ring: '#78350f', r: 4.2 },
      { name: 'center',      color: '#38bdf8', ring: '#ffffff', r: 3.4 }
    ];
    for (const d of defs) {
      const pt = handles[d.name];
      const hovered = state.hoverHandle && state.hoverHandle.kind === 'eye' && state.hoverHandle.eyeKey === eyeKey && state.hoverHandle.handle === d.name;
      const draggingThis = state.drag && state.drag.kind === 'eye' && state.drag.eyeKey === eyeKey && state.drag.handle === d.name;
      ctx.save();
      ctx.globalAlpha = isActive || hovered ? 1.0 : 0.42;
      ctx.fillStyle = d.color;
      ctx.strokeStyle = d.ring;
      ctx.lineWidth = 1.5 * invZ;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, (hovered || draggingThis ? d.r * 1.45 : d.r) * invZ, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }
}

function drawDynamicFlyaways(now) {
  const cfg = state.config;
  if (cfg.hair.flyaways <= 0.01 || !assets.flyaways.length) return;
  const tSec = now * 0.001;
  const box = state.drawRect;
  const maxTipPx = box.h * 0.022 * cfg.hair.flyaways;

  ctx.save();
  ctx.lineCap = 'round';
  for (const s of assets.flyaways) {
    const p0 = uvToBasePos(s.x, s.y);
    const wWave =
      (sampleAmbientWind(tSec - s.phase * 0.35) + cfg.wind.bias + windState.gustBoost) * cfg.wind.strength +
      windState.cursorWake * cfg.wind.cursorDraft;
    const bw = 1.65 * Math.tanh(wWave / 1.65);

    const bendX = bw * maxTipPx * s.stiff;
    const liftY = -Math.abs(bendX) * 0.22;
    const x2 = p0.x + s.dx * box.w + bendX;
    const y2 = p0.y + s.dy * box.h + liftY;
    const cx = (p0.x + x2) * 0.5 + bendX * 0.25;
    const cy = (p0.y + y2) * 0.5 + box.h * 0.004;

    const [r, g, b] = s.rgb;
    const grad = ctx.createLinearGradient(p0.x, p0.y, x2, y2);
    grad.addColorStop(0.0,  `rgba(${r},${g},${b},0.82)`);
    grad.addColorStop(0.65, `rgba(${r},${g},${b},0.46)`);
    grad.addColorStop(1.0,  `rgba(${r},${g},${b},0.0)`);

    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(0.65, s.width * (box.h / 760));
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.quadraticCurveTo(cx, cy, x2, y2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawAccessories(now) {
  const box = state.drawRect;
  const scaleX = box.w / Math.max(1, assets.workW);
  const scaleY = box.h / Math.max(1, assets.workH);

  state.config.accessories.forEach((acc, i) => {
    const charm = assets.charms[i];
    if (!acc.enabled || !charm || !charm.valid) return;

    const pend = pendulums[i];
    const pivot = uvToBasePos(acc.pivotX, acc.pivotY);
    const w = charm.boxW * scaleX;
    const h = charm.boxH * scaleY;
    const px = charm.pivotLocalX * scaleX;
    const py = charm.pivotLocalY * scaleY;
    const twistScaleX = Math.max(0.74, Math.cos(pend.twist));

    ctx.save();
    ctx.translate(pivot.x, pivot.y);
    ctx.rotate(pend.angle);
    ctx.scale(twistScaleX, 1);
    ctx.drawImage(pool.charmCanvases[i], -px, -py, w, h);

    if (acc.sparkle > 0.01) {
      const kinetic = clamp(Math.abs(pend.vel) * 0.75 + Math.abs(pend.twistVel) * 0.45 + Math.abs(pend.angle) * 2.0, 0, 1.25);
      const normalAlign = Math.pow(Math.max(0, Math.cos(pend.twist * 1.9 + pend.angle * 3.2 - 0.32)), 10);
      const intensity = clamp((0.10 + kinetic * 0.95) * (0.25 + 0.75 * normalAlign) * acc.sparkle, 0, 1.15);

      if (intensity > 0.06) {
        const ray = box.h * (0.012 + 0.011 * intensity);
        ctx.save();
        ctx.translate(w * 0.10, h * 0.42);
        ctx.scale(1 / twistScaleX, 1);
        ctx.rotate(pend.angle * 0.5 + now * 0.00025);
        ctx.globalCompositeOperation = 'lighter';

        const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, ray * 0.7);
        halo.addColorStop(0, `rgba(255,255,255,${0.55 * intensity})`);
        halo.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(0, 0, ray * 0.7, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgba(255,255,255,${0.86 * intensity})`;
        for (let k = 0; k < 2; k++) {
          ctx.save();
          ctx.rotate(k * Math.PI * 0.5);
          ctx.beginPath();
          ctx.moveTo(-ray, 0);
          ctx.quadraticCurveTo(0, -ray * 0.075, ray, 0);
          ctx.quadraticCurveTo(0, ray * 0.075, -ray, 0);
          ctx.fill();
          ctx.restore();
        }
        ctx.restore();
      }
    }
    ctx.restore();
  });
}

function drawCalibrationOverlay() {
  if (!state.calibrating) return;
  const invZ = 1 / cam.z;
  const box = state.drawRect;
  const isHairTab = state.activeTab === 'hairEarring';

  if (isHairTab && state.showDebugMasks) {
    ctx.save();
    ctx.globalAlpha = 0.28;
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(pool.maskCanvas, box.x, box.y, box.w, box.h);
    ctx.restore();

    const fm = getFaceMetrics();
    ctx.save();
    ctx.lineWidth = 1.1 * invZ;
    ctx.setLineDash([4 * invZ, 3 * invZ]);
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.76)';
    for (const o of [fm.faceShield, fm.leftEarShield, fm.rightEarShield, fm.neckShield]) {
      ctx.beginPath();
      ctx.ellipse(box.x + o.cx * box.w, box.y + o.cy * box.h, o.rx * box.w, o.ry * box.h, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  state.config.accessories.forEach((acc, i) => {
    if (!acc.enabled && !(isHairTab && i === state.activeAccIdx)) return;
    const ep = uvToBasePos(acc.pivotX, acc.pivotY);
    const isSelected = isHairTab && i === state.activeAccIdx;

    ctx.save();
    ctx.strokeStyle = isSelected ? 'rgba(251, 191, 36, 0.88)' : 'rgba(251, 191, 36, 0.34)';
    ctx.lineWidth = 1.15 * invZ;
    ctx.setLineDash([4 * invZ, 3 * invZ]);
    ctx.strokeRect(
      ep.x - acc.leftW * box.h,
      ep.y - 0.008 * box.h,
      (acc.leftW + acc.rightW) * box.h,
      (acc.height + 0.008) * box.h
    );
    ctx.setLineDash([]);

    const hovered = state.hoverHandle && state.hoverHandle.kind === 'accPivot' && state.hoverHandle.accIdx === i;
    const draggingThis = state.drag && state.drag.kind === 'accPivot' && state.drag.accIdx === i;
    ctx.fillStyle = acc.enabled ? '#fbbf24' : '#64748b';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.6 * invZ;
    ctx.beginPath();
    ctx.arc(ep.x, ep.y, (hovered || draggingThis ? 7 : 5) * invZ, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  });
}

function drawFlareCalibrationReticle() {
  if (
    !state.calibrating ||
    state.activeTab !== 'stageBg' ||
    state.stageMode !== 'dragFlare' ||
    state.config.backdrop !== 'universe'
  ) return;

  const { x, y, optX, optY, shape, shapeAngleRad, streakAngleRad, streakGain, streakLen } = getFlareScreenPos();
  ctx.save();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(optX, optY);
  ctx.lineTo(x, y);
  ctx.stroke();
  ctx.setLineDash([]);

  if (streakGain > 0.01) {
    const sHalf = 22 * clamp(streakLen, 0.4, 2.2);
    const sx = Math.cos(streakAngleRad) * sHalf;
    const sy = Math.sin(streakAngleRad) * sHalf;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.52)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x - sx, y - sy);
    ctx.lineTo(x + sx, y + sy);
    ctx.stroke();
  }

  ctx.strokeStyle = 'rgba(56, 189, 248, 0.92)';
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.arc(x, y, 10, 0, Math.PI * 2);
  ctx.moveTo(x - 16, y);
  ctx.lineTo(x - 5, y);
  ctx.moveTo(x + 5, y);
  ctx.lineTo(x + 16, y);
  ctx.moveTo(x, y - 16);
  ctx.lineTo(x, y - 5);
  ctx.moveTo(x, y + 5);
  ctx.lineTo(x, y + 16);
  if (shape !== 'orb') {
    const ax = Math.sin(shapeAngleRad);
    const ay = -Math.cos(shapeAngleRad);
    ctx.moveTo(x + ax * 10, y + ay * 10);
    ctx.lineTo(x + ax * 22, y + ay * 22);
  }
  ctx.stroke();

  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(x, y, 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function renderPortraitScene(now) {
  drawCustomBackgroundLayer();
  const g = state.config.global;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = g.highRes ? 'high' : 'medium';
  ctx.translate(state.vw * 0.5 + cam.tx, state.vh * 0.5 + cam.ty);
  ctx.scale(cam.z, cam.z);
  ctx.translate(-state.vw * 0.5, -state.vh * 0.5);

  if (state.compareOriginal) {
    const box = state.drawRect;
    ctx.drawImage(pool.srcCanvas, box.x, box.y, box.w, box.h);
  } else {
    drawPortraitLayer(now);
    if (g.enableEyes) {
      drawProceduralEye('leftEye', gaze.leftEye, 0);
      drawProceduralEye('rightEye', gaze.rightEye, 1);
    }
    if (g.enableHairWarp) drawDynamicFlyaways(now);
    drawAccessories(now);
    drawCalibrationOverlay();
  }

  ctx.restore();
  // Drawn outside portrait zoom transform to stay pixel-locked with viewport-space flare
  drawFlareCalibrationReticle();
}