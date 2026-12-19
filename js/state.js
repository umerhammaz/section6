import { MASK_SIZE, loadSavedConfig } from './config.js';

export const canvas = document.getElementById('stage');
export const ctx = canvas.getContext('2d', { alpha: true });

export const state = {
  config: loadSavedConfig(),
  hasImage: false,
  vw: window.innerWidth,
  vh: window.innerHeight,
  dpr: Math.min(window.devicePixelRatio || 1, 2),
  drawRect: { x: 0, y: 0, w: 0, h: 0 },
  calibrating: false,
  activeTab: 'leftEye',
  activeEyeKey: 'leftEye',
  activeAccIdx: 0,
  brushMode: 'off',
  brushRadius: 9,
  freezeGaze: false,
  compareOriginal: false,
  xrayOpacity: 1.0,
  showDebugMasks: true,
  stageMode: 'view',
  drag: null,
  hoverHandle: null
};

const makeCanvas = (w = 0, h = 0) => {
  const c = document.createElement('canvas');
  if (w) c.width = w;
  if (h) c.height = h;
  return c;
};

// Pre-allocated offscreen buffer pool avoids DOM churn during calibration rebuilds
export const pool = {
  srcCanvas: makeCanvas(),
  baseCanvas: makeCanvas(),
  maskCanvas: makeCanvas(MASK_SIZE, MASK_SIZE),
  glCanvas: makeCanvas(),
  bgCanvas: makeCanvas(),
  universeCanvas: makeCanvas(),
  eyeScratch: makeCanvas(256, 192),
  eyeMask: makeCanvas(256, 192),
  irisSprites: [makeCanvas(96, 96), makeCanvas(96, 96)],
  charmCanvases: [makeCanvas(), makeCanvas()]
};

export const assets = {
  workW: 0,
  workH: 0,
  hasAlpha: false,
  isSvg: false,
  portraitLoadGen: 0,
  lastFile: null,
  lastDefaultImg: null,
  bgLayer: {
    hasImage: false,
    hasAlpha: false,
    isSvg: false,
    workW: 0,
    workH: 0,
    lastFile: null,
    loadGen: 0
  },
  srcPixels: null,
  bgColor: [0, 0, 0],
  fgMask: null,
  userMaskDelta: new Float32Array(MASK_SIZE * MASK_SIZE),
  autoHairW: new Float32Array(MASK_SIZE * MASK_SIZE),
  autoFlexT: new Float32Array(MASK_SIZE * MASK_SIZE),
  autoSheen: new Float32Array(MASK_SIZE * MASK_SIZE),
  flyaways: [],
  eyeAppearance: {
    leftEye:  { lidTop: [96, 100, 108], lidBot: [120, 124, 132], sclera: [215, 218, 224], iris: [122, 128, 136], irisValid: false },
    rightEye: { lidTop: [96, 100, 108], lidBot: [120, 124, 132], sclera: [215, 218, 224], iris: [122, 128, 136], irisValid: false }
  },
  charms: [null, null],
  checkerPattern: null
};

export const cam = { z: 1, targetZ: 1, tx: 0, ty: 0, targetTx: 0, targetTy: 0 };

const now = performance.now();
export const pointer = { x: state.vw * 0.5, y: state.vh * 0.28, prevX: state.vw * 0.5, lastMove: now };
export const gaze = {
  leftEye:  { yaw: 0, pitch: 0, vYaw: 0, vPitch: 0 },
  rightEye: { yaw: 0, pitch: 0, vYaw: 0, vPitch: 0 },
  pupilDilation: 0
};
export const idle = { yaw: 0, pitch: 0, nextShift: now + 2000 };
export const blink = { value: 0, phase: 'idle', timer: 0, nextAt: now + 3400, doubleQueued: false };
export const windState = { current: 0, cursorWake: 0, gustBoost: 0 };
export const pendulums = [
  { angle: 0, vel: 0, twist: 0, twistVel: 0 },
  { angle: 0, vel: 0, twist: 0, twistVel: 0 }
];
export const universeState = {
  ready: false,
  driftPhase: 0,
  velX: 0,
  velY: 0,
  wakeX: 0,
  wakeY: 0,
  camPhaseA: 0,
  camPhaseB: 0,
  camPhaseC: 0,
  flareCamX: 0,
  flareCamY: 0,
  flareAxisX: 0,
  flareAxisY: 0,
  flareRoll: 0,
  flareBreath: 1,
  meteorCooldown: 0.9,
  burstRemaining: 0,
  burstTimer: 0
};

export const glState = {
  gl: null,
  ready: false,
  program: null,
  vao: null,
  texBase: null,
  texMask: null,
  maxTexSize: 4096,
  anisoExt: null,
  maxAniso: 1,
  u: {}
};

// Decouples engine/asset modules from DOM panel controls (acyclic imports)
export const hooks = {
  showToast: () => {},
  setBackdrop: () => {},
  updateStatusBadge: () => {},
  syncZoomUI: () => {},
  syncPanelUI: () => {},
  hideDropzone: () => {}
};