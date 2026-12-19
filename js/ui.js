import {
  EYE_SCHEMA, ACC_SCHEMA, WIND_SCHEMA, HAIR_SCHEMA, GLOBAL_SCHEMA,
  UNIVERSE_SCHEMA, WHITE_HOLE_SCHEMA, BG_LAYER_SCHEMA, PORTRAIT_LAYER_SCHEMA, VALID_BG_FITS, VALID_BG_BLENDS,
  BG_LABELS, BG_ORDER, VALID_BACKDROPS, MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, MAX_JSON_BYTES,
  clamp, createDefaultConfig, sanitizeConfig, saveConfig
} from './config.js';
import { canvas, state, assets, cam, glState, hooks } from './state.js';
import { resizeViewport, computeDrawRect, zoomAtPoint, resetView, focusPreset } from './geometry.js';
import { triggerBlink, triggerWindGust } from './physics.js';
import {
  handleFile, handleBgFile, clearBgImage, reloadCurrentImage, buildHairMask128, commitMaskCanvas,
  sampleEyeAppearances, rebuildBaseAndAccessories, rebuildAllAssets
} from './assets.js';

const $ = (id) => document.getElementById(id);

const dropzone = $('dropzone');
const fileInput = $('fileInput');
const panel = $('panel');
const statusBadge = $('statusBadge');
const toastEl = $('toast');
const eyeControlsEl = $('eyeControls');
const hairEarControlsEl = $('hairEarringControls');
const globalControlsEl = $('globalControls');
const stageBgControlsEl = $('stageBgControls');
const whiteHoleSectionEl = $('whiteHoleSection');
const bgDropzone = $('bgDropzone');
const bgFileInput = $('bgFileInput');
const bgFileLabel = $('bgFileLabel');
const btnMirror = $('btnMirror');
const btnFreeze = $('btnFreeze');
const btnCompare = $('btnCompare');
const btnBackdrop = $('btnBackdrop');
const btnZoomReset = $('btnZoomReset');
const zoomSlider = $('zoomSlider');
const xraySlider = $('xrayOpacity');

const ACC_GEOM_KEYS = new Set(['pivotX', 'pivotY', 'leftW', 'rightW', 'height']);
const PREC_4_KEYS = new Set(['x', 'y', 'rx', 'ry', 'pivotX', 'pivotY']);
const PREC_3_KEYS = new Set(['leftW', 'rightW', 'height']);

let toastTimer = null;
let rebuildTimer = null;

export function showToast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

export function scheduleRebuild(fn) {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(fn, 45);
}

export function setBackdrop(mode) {
  if (!VALID_BACKDROPS.has(mode)) return;
  state.config.backdrop = mode;
  btnBackdrop.textContent = 'Stage: ' + BG_LABELS[mode];
  document.querySelectorAll('#bgPills .pill').forEach((p) => {
    p.classList.toggle('active', p.dataset.bg === mode);
  });
  whiteHoleSectionEl.classList.toggle('is-hidden', mode !== 'whitehole');
  saveConfig(state.config);
}

export function updateStatusBadge() {
  if (!state.hasImage) {
    statusBadge.textContent = 'No image';
    return;
  }
  if (state.compareOriginal) {
    statusBadge.textContent = `Original (${assets.workW}×${assets.workH})`;
    return;
  }
  const formatTag = assets.isSvg ? 'SVG · ' : '';
  const alphaTag = assets.hasAlpha ? 'RGBA' : (state.config.bgLayer.subjectCutout ? 'Cutout' : 'Opaque');
  const gpuTag = glState.ready ? 'WebGL2' : 'C2D';
  const bgTag = assets.bgLayer.hasImage && state.config.bgLayer.enabled ? ' · +BG' : '';
  statusBadge.textContent = `${formatTag}${alphaTag} · ${assets.workW}×${assets.workH} · ${gpuTag}${bgTag}`;
}

export function syncZoomUI() {
  const pct = Math.round(cam.targetZ * 100) + '%';
  btnZoomReset.textContent = pct;
  $('v_zoom').textContent = pct;
  zoomSlider.value = clamp(cam.targetZ, MIN_ZOOM, MAX_ZOOM);
  document.querySelectorAll('.pill[data-zoom]').forEach((p) => {
    p.classList.toggle('active', Math.abs(cam.targetZ - parseFloat(p.dataset.zoom)) < 0.20);
  });
}

function fmtVal(prop, val) {
  const n = Number(val);
  if (PREC_4_KEYS.has(prop)) return n.toFixed(4);
  if (PREC_3_KEYS.has(prop)) return n.toFixed(3);
  if (prop === 'angle' || prop === 'headPitchDeg' || prop === 'rotation' || prop === 'tilt') return n.toFixed(1) + '°';
  if (prop === 'speedMult') return n.toFixed(1) + '×';
  if (prop === 'blur') return n.toFixed(1) + 'px';
  if (prop === 'opacity') return Math.round(n * 100) + '%';
  return n.toFixed(2);
}

const RANGE_GROUPS = [
  {
    root: eyeControlsEl, attr: 'prop', prefix: 'v_', schema: EYE_SCHEMA,
    target: () => state.config[state.activeEyeKey],
    onChange: () => scheduleRebuild(() => { sampleEyeAppearances(); buildHairMask128(); })
  },
  {
    root: hairEarControlsEl, attr: 'wind', prefix: 'v_wind_', schema: WIND_SCHEMA,
    target: () => state.config.wind
  },
  {
    root: hairEarControlsEl, attr: 'hair', prefix: 'v_hair_', schema: HAIR_SCHEMA,
    target: () => state.config.hair,
    onChange: (p) => { if (p === 'sensitivity') scheduleRebuild(buildHairMask128); }
  },
  {
    root: hairEarControlsEl, attr: 'accProp', selectorAttr: 'data-acc-prop', prefix: 'v_acc_', schema: ACC_SCHEMA,
    target: () => state.config.accessories[state.activeAccIdx],
    onChange: (p) => { if (ACC_GEOM_KEYS.has(p)) scheduleRebuild(rebuildBaseAndAccessories); }
  },
  {
    root: globalControlsEl, attr: 'global', prefix: 'v_', schema: GLOBAL_SCHEMA,
    target: () => state.config.global
  },
  {
    root: stageBgControlsEl, attr: 'universe', prefix: 'v_uni_', schema: UNIVERSE_SCHEMA,
    target: () => state.config.universe
  },
  {
    root: whiteHoleSectionEl, attr: 'whiteHole', selectorAttr: 'data-white-hole', prefix: 'v_wh_', schema: WHITE_HOLE_SCHEMA,
    target: () => state.config.whiteHole
  },
  {
    root: stageBgControlsEl, attr: 'portraitLayer', selectorAttr: 'data-portrait-layer', prefix: 'v_l1_', schema: PORTRAIT_LAYER_SCHEMA,
    target: () => state.config.portraitLayer,
    onChange: () => computeDrawRect()
  },
  {
    root: stageBgControlsEl, attr: 'bgLayer', selectorAttr: 'data-bg-layer', prefix: 'v_bg_', schema: BG_LAYER_SCHEMA,
    target: () => state.config.bgLayer
  }
];

export function syncPanelUI() {
  for (const g of RANGE_GROUPS) {
    const obj = g.target();
    const sel = `input[${g.selectorAttr || 'data-' + g.attr}]`;
    g.root.querySelectorAll(sel).forEach((inp) => {
      const p = inp.dataset[g.attr];
      inp.value = obj[p];
      $(g.prefix + p).textContent = fmtVal(p, obj[p]);
    });
  }

  btnMirror.textContent = state.activeEyeKey === 'leftEye' ? 'Mirror Shape → Right' : 'Mirror Shape → Left';
  $('chkAccEnabled').checked = state.config.accessories[state.activeAccIdx].enabled;
  document.querySelectorAll('[data-acc]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.acc) === state.activeAccIdx);
  });

  $('chkHighRes').checked = state.config.global.highRes;
  $('chkEnableEyes').checked = state.config.global.enableEyes;
  $('chkEnableHair').checked = state.config.global.enableHairWarp;
  $('chkBlink').checked = state.config.global.autoBlink;
  $('chkIdle').checked = state.config.global.idleSaccades;
  $('chkDebugMasks').checked = state.showDebugMasks;
  $('chkBgEnabled').checked = state.config.bgLayer.enabled;
  $('chkSubjectCutout').checked = state.config.bgLayer.subjectCutout;
  $('chkWhJets').checked = state.config.whiteHole.jets;
  whiteHoleSectionEl.classList.toggle('is-hidden', state.config.backdrop !== 'whitehole');
  document.querySelectorAll('[data-speed-mult]').forEach((b) => {
    b.classList.toggle('active', Math.abs(state.config.universe.speedMult - parseFloat(b.dataset.speedMult)) < 0.05);
  });
  bgFileLabel.textContent = assets.bgLayer.hasImage
    ? `${assets.bgLayer.hasAlpha ? 'Transparent' : 'Opaque'} BG (${assets.bgLayer.workW}×${assets.bgLayer.workH})`
    : 'Drop Transparent BG Image Here';
  document.querySelectorAll('[data-bg-fit]').forEach((b) => {
    b.classList.toggle('active', b.dataset.bgFit === state.config.bgLayer.fit);
  });
  document.querySelectorAll('[data-bg-blend]').forEach((b) => {
    b.classList.toggle('active', b.dataset.bgBlend === state.config.bgLayer.blend);
  });
  document.querySelectorAll('[data-stage-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.stageMode === state.stageMode);
  });
  btnBackdrop.textContent = 'Stage: ' + BG_LABELS[state.config.backdrop];
  document.querySelectorAll('#bgPills .pill').forEach((p) => {
    p.classList.toggle('active', p.dataset.bg === state.config.backdrop);
  });
}

export function selectTab(tabName) {
  state.activeTab = tabName;
  if (tabName !== 'stageBg') state.stageMode = 'view';
  if (tabName === 'leftEye' || tabName === 'rightEye') state.activeEyeKey = tabName;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
  eyeControlsEl.classList.toggle('active', tabName === 'leftEye' || tabName === 'rightEye');
  hairEarControlsEl.classList.toggle('active', tabName === 'hairEarring');
  globalControlsEl.classList.toggle('active', tabName === 'global');
  stageBgControlsEl.classList.toggle('active', tabName === 'stageBg');
  syncPanelUI();
}

export function toggleFreeze(force) {
  state.freezeGaze = force !== undefined ? force : !state.freezeGaze;
  btnFreeze.classList.toggle('active', state.freezeGaze);
}

export function toggleCompareOriginal(force) {
  state.compareOriginal = force !== undefined ? force : !state.compareOriginal;
  btnCompare.classList.toggle('active', state.compareOriginal);
  btnCompare.textContent = state.compareOriginal ? 'Original: ON [O]' : 'Original [O]';
  updateStatusBadge();
}

export function toggleCalibrate(force) {
  state.calibrating = force !== undefined ? force : !state.calibrating;
  panel.classList.toggle('open', state.calibrating);
  if (!state.calibrating) {
    state.drag = null;
    state.stageMode = 'view';
    canvas.style.cursor = 'default';
  }
  syncPanelUI();
}

export function initUI() {
  hooks.showToast = showToast;
  hooks.setBackdrop = setBackdrop;
  hooks.updateStatusBadge = updateStatusBadge;
  hooks.syncZoomUI = syncZoomUI;
  hooks.syncPanelUI = syncPanelUI;
  hooks.hideDropzone = () => dropzone.classList.add('hidden');

  for (const g of RANGE_GROUPS) {
    const sel = `input[${g.selectorAttr || 'data-' + g.attr}]`;
    g.root.querySelectorAll(sel).forEach((inp) => {
      inp.addEventListener('input', () => {
        const p = inp.dataset[g.attr];
        const [lo, hi] = g.schema[p];
        const obj = g.target();
        obj[p] = clamp(parseFloat(inp.value), lo, hi);
        $(g.prefix + p).textContent = fmtVal(p, obj[p]);
        if (g.onChange) g.onChange(p);
        saveConfig(state.config);
      });
    });
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)));
  document.querySelectorAll('#bgPills .pill').forEach((b) => b.addEventListener('click', () => setBackdrop(b.dataset.bg)));
  btnBackdrop.addEventListener('click', () => {
    setBackdrop(BG_ORDER[(BG_ORDER.indexOf(state.config.backdrop) + 1) % BG_ORDER.length]);
  });

  document.querySelectorAll('[data-brush]').forEach((b) => {
    b.addEventListener('click', () => {
      state.brushMode = b.dataset.brush;
      document.querySelectorAll('[data-brush]').forEach((x) => x.classList.toggle('active', x === b));
    });
  });

  $('brushSize').addEventListener('input', (e) => {
    state.brushRadius = clamp(parseInt(e.target.value, 10) || 9, 3, 20);
    $('v_brushSize').textContent = String(state.brushRadius);
  });

  document.querySelectorAll('[data-acc]').forEach((b) => {
    b.addEventListener('click', () => { state.activeAccIdx = Number(b.dataset.acc); syncPanelUI(); });
  });

  $('chkAccEnabled').addEventListener('change', (e) => {
    state.config.accessories[state.activeAccIdx].enabled = e.target.checked;
    rebuildBaseAndAccessories();
    saveConfig(state.config);
  });
  $('chkHighRes').addEventListener('change', async (e) => {
    state.config.global.highRes = e.target.checked;
    saveConfig(state.config);
    resizeViewport();
    await reloadCurrentImage();
    showToast(e.target.checked ? 'High-Res Crisp Mode enabled (up to 4K)' : 'Standard Performance Mode (1800px)');
  });
  $('chkEnableEyes').addEventListener('change', (e) => { state.config.global.enableEyes = e.target.checked; saveConfig(state.config); });
  $('chkEnableHair').addEventListener('change', (e) => { state.config.global.enableHairWarp = e.target.checked; saveConfig(state.config); });
  $('chkBlink').addEventListener('change', (e) => { state.config.global.autoBlink = e.target.checked; saveConfig(state.config); });
  $('chkIdle').addEventListener('change', (e) => { state.config.global.idleSaccades = e.target.checked; saveConfig(state.config); });
  $('chkDebugMasks').addEventListener('change', (e) => { state.showDebugMasks = e.target.checked; });
  $('chkBgEnabled').addEventListener('change', (e) => {
    state.config.bgLayer.enabled = e.target.checked;
    updateStatusBadge();
    saveConfig(state.config);
  });
  $('chkSubjectCutout').addEventListener('change', (e) => {
    state.config.bgLayer.subjectCutout = e.target.checked;
    rebuildBaseAndAccessories();
    updateStatusBadge();
    saveConfig(state.config);
  });
  document.querySelectorAll('[data-stage-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      state.stageMode = b.dataset.stageMode;
      syncPanelUI();
    });
  });
  document.querySelectorAll('[data-bg-fit]').forEach((b) => {
    b.addEventListener('click', () => {
      if (!VALID_BG_FITS.has(b.dataset.bgFit)) return;
      state.config.bgLayer.fit = b.dataset.bgFit;
      syncPanelUI();
      saveConfig(state.config);
    });
  });
  document.querySelectorAll('[data-bg-blend]').forEach((b) => {
    b.addEventListener('click', () => {
      if (!VALID_BG_BLENDS.has(b.dataset.bgBlend)) return;
      state.config.bgLayer.blend = b.dataset.bgBlend;
      syncPanelUI();
      saveConfig(state.config);
    });
  });
  bgDropzone.addEventListener('click', () => bgFileInput.click());
  $('btnBgLoad').addEventListener('click', () => bgFileInput.click());
  $('btnBgClear').addEventListener('click', () => { clearBgImage(); showToast('Custom BG layer removed'); });
  bgFileInput.addEventListener('change', (e) => { handleBgFile(e.target.files[0]); e.target.value = ''; });
  bgDropzone.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); bgDropzone.classList.add('dragover'); });
  bgDropzone.addEventListener('dragleave', (e) => { e.stopPropagation(); bgDropzone.classList.remove('dragover'); });
  bgDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    bgDropzone.classList.remove('dragover');
    handleBgFile(e.dataTransfer.files[0]);
  });
  $('btnLayers').addEventListener('click', () => {
    toggleCalibrate(true);
    selectTab('stageBg');
  });
  $('btnResetPortraitLayer').addEventListener('click', () => {
    state.config.portraitLayer = createDefaultConfig().portraitLayer;
    computeDrawRect();
    saveConfig(state.config);
    syncPanelUI();
  });
  $('btnResetBgLayer').addEventListener('click', () => {
    const keepCutout = state.config.bgLayer.subjectCutout;
    const keepEnabled = state.config.bgLayer.enabled;
    state.config.bgLayer = { ...createDefaultConfig().bgLayer, enabled: keepEnabled, subjectCutout: keepCutout };
    saveConfig(state.config);
    syncPanelUI();
  });
  $('chkWhJets').addEventListener('change', (e) => {
    state.config.whiteHole.jets = e.target.checked;
    saveConfig(state.config);
  });
  document.querySelectorAll('[data-speed-mult]').forEach((b) => {
    b.addEventListener('click', () => {
      state.config.universe.speedMult = clamp(parseFloat(b.dataset.speedMult) || 1, 1, 10);
      saveConfig(state.config);
      syncPanelUI();
    });
  });
  $('btnResetWhiteHole').addEventListener('click', () => {
    state.config.whiteHole = createDefaultConfig().whiteHole;
    saveConfig(state.config);
    syncPanelUI();
  });
  $('btnResetUniverse').addEventListener('click', () => {
    state.config.universe = createDefaultConfig().universe;
    saveConfig(state.config);
    syncPanelUI();
  });

  document.querySelectorAll('.pill[data-zoom]').forEach((p) => {
    p.addEventListener('click', () => {
      const z = parseFloat(p.dataset.zoom);
      focusPreset(z, z > 3.1 ? 'active' : 'face');
    });
  });

  $('btnZoomIn').addEventListener('click', () => zoomAtPoint(cam.targetZ * ZOOM_STEP));
  $('btnZoomOut').addEventListener('click', () => zoomAtPoint(cam.targetZ / ZOOM_STEP));
  btnZoomReset.addEventListener('click', () => resetView());
  zoomSlider.addEventListener('input', () => {
    const openCenterX = state.calibrating ? Math.max(180, (state.vw - 348) * 0.5) : state.vw * 0.5;
    zoomAtPoint(parseFloat(zoomSlider.value) || 1, openCenterX, state.vh * 0.5);
  });

  btnFreeze.addEventListener('click', () => toggleFreeze());
  xraySlider.addEventListener('input', () => {
    state.xrayOpacity = clamp(parseFloat(xraySlider.value) || 0, 0, 1);
    $('v_xray').textContent = Math.round(state.xrayOpacity * 100) + '%';
  });

  btnMirror.addEventListener('click', () => {
    const src = state.config[state.activeEyeKey];
    const dstKey = state.activeEyeKey === 'leftEye' ? 'rightEye' : 'leftEye';
    const dst = state.config[dstKey];
    dst.rx = src.rx; dst.ry = src.ry; dst.angle = -src.angle;
    dst.upperArch = src.upperArch; dst.upperSkew = -src.upperSkew;
    dst.lowerArch = src.lowerArch; dst.lowerSkew = -src.lowerSkew;
    dst.irisScale = src.irisScale; dst.restX = -src.restX;
    dst.restY = src.restY; dst.scleraTone = src.scleraTone;
    sampleEyeAppearances();
    buildHairMask128();
    saveConfig(state.config);
    selectTab(dstKey);
  });

  $('btnResetEye').addEventListener('click', () => {
    state.config[state.activeEyeKey] = createDefaultConfig()[state.activeEyeKey];
    sampleEyeAppearances();
    buildHairMask128();
    saveConfig(state.config);
    syncPanelUI();
  });

  $('btnClearBrush').addEventListener('click', () => {
    assets.userMaskDelta.fill(0);
    commitMaskCanvas();
    showToast('Hair brush strokes cleared');
  });

  $('btnResetHairEar').addEventListener('click', () => {
    const def = createDefaultConfig();
    state.config.wind = def.wind;
    state.config.hair = def.hair;
    state.config.accessories = def.accessories;
    rebuildAllAssets(true);
    saveConfig(state.config);
    syncPanelUI();
  });

  $('btnResetAll').addEventListener('click', async () => {
    const prevHighRes = state.config.global.highRes;
    state.config = createDefaultConfig();
    if (assets.hasAlpha) state.config.backdrop = 'checker';
    saveConfig(state.config);
    if (prevHighRes !== state.config.global.highRes) {
      resizeViewport();
      await reloadCurrentImage();
    } else {
      computeDrawRect();
      rebuildAllAssets(true);
    }
    syncPanelUI();
  });

  $('btnCopy').addEventListener('click', async () => {
    const txt = JSON.stringify(state.config, null, 2);
    try {
      await navigator.clipboard.writeText(txt);
      showToast('Config JSON copied to clipboard');
    } catch (_) {
      window.prompt('Copy your Config JSON:', txt);
    }
  });

  $('btnImport').addEventListener('click', async () => {
    const text = window.prompt('Paste saved Config JSON (v3–v5):');
    if (!text) return;
    if (text.length > MAX_JSON_BYTES) { showToast('Config JSON exceeds 32 KB limit.', true); return; }
    try {
      const prevHighRes = state.config.global.highRes;
      state.config = sanitizeConfig(JSON.parse(text));
      saveConfig(state.config);
      if (prevHighRes !== state.config.global.highRes) {
        resizeViewport();
        await reloadCurrentImage();
      } else {
        computeDrawRect();
        rebuildAllAssets(false);
      }
      syncPanelUI();
      showToast('Config imported & validated');
    } catch (_) {
      showToast('Invalid JSON format.', true);
    }
  });

  dropzone.addEventListener('click', () => fileInput.click());
  $('btnLoad').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });
  window.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  window.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    bgDropzone.classList.remove('dragover');
    if (e.target && e.target.closest && e.target.closest('#bgDropzone')) return;
    handleFile(e.dataTransfer.files[0]);
  });

  $('btnCalibrate').addEventListener('click', () => toggleCalibrate());
  btnCompare.addEventListener('click', () => toggleCompareOriginal());
  $('btnClose').addEventListener('click', () => toggleCalibrate(false));
  $('btnBlink').addEventListener('click', triggerBlink);
  $('btnGust').addEventListener('click', triggerWindGust);
  $('btnPanelGust').addEventListener('click', triggerWindGust);

  syncPanelUI();
}