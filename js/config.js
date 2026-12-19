export const STORAGE_KEY = 'portraitMotionRig_v4';
export const LEGACY_STORAGE_KEY = 'portraitMotionRig_v3';
export const REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
export const SVG_MIME = 'image/svg+xml';
export const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/avif', SVG_MIME]);
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_PIXELS = 256_000_000;
export const STANDARD_WORK_DIM = 1800;
export const HIGH_RES_WORK_DIM = 4096;
export const MAX_SVG_BYTES = 8 * 1024 * 1024;
export const MAX_SVG_NODES = 25000;
export const MAX_BG_WORK_DIM = 2560;
export const UNIVERSE_MAX_TEX_DIM = 2560;
export const MAX_JSON_BYTES = 32768;
export const MASK_SIZE = 256;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 8.0;
export const ZOOM_STEP = 1.22;

export const BG_LABELS = { transparent: 'Alpha', checker: 'Grid', black: 'Black', studio: 'Studio', light: 'Light', universe: 'Universe' };
export const BG_ORDER = ['black', 'studio', 'checker', 'transparent', 'light', 'universe'];
export const VALID_BACKDROPS = new Set(BG_ORDER);
export const VALID_BG_FITS = new Set(['cover', 'portrait', 'contain']);
export const VALID_BG_BLENDS = new Set(['source-over', 'screen', 'lighten', 'soft-light']);
export const FLARE_SHAPES = ['orb', 'crown', 'sunburst', 'eclipse', 'cross', 'prism'];
export const VALID_FLARE_SHAPES = new Set(FLARE_SHAPES);

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const smoothstep = (e0, e1, x) => {
  if (e1 === e0) return x < e0 ? 0 : 1;
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

export const median = (arr, fallback = 0) => {
  if (!arr.length) return fallback;
  arr.sort((a, b) => a - b);
  return arr[arr.length >> 1];
};

export const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

export const EYE_SCHEMA = {
  x: [0.05, 0.95], y: [0.05, 0.95], rx: [0.012, 0.110], ry: [0.005, 0.055],
  angle: [-50, 50], upperArch: [0.20, 3.00], upperSkew: [-0.55, 0.55],
  lowerArch: [-1.00, 1.80], lowerSkew: [-0.55, 0.55], irisScale: [0.25, 0.75],
  restX: [-0.60, 0.60], restY: [-1.60, 0.80], scleraTone: [0.40, 1.15]
};

export const ACC_SCHEMA = {
  enabled: 'bool',
  pivotX: [0.05, 0.95], pivotY: [0.10, 0.95],
  leftW: [0.010, 0.080], rightW: [0.010, 0.080], height: [0.030, 0.200],
  swingGain: [0, 2.0], twistGain: [0, 1.6], sparkle: [0, 1.6]
};

export const WIND_SCHEMA = { strength: [0, 2.0], bias: [-0.8, 0.8], cursorDraft: [0, 1.5] };
export const HAIR_SCHEMA = { sway: [0, 2.0], flyaways: [0, 1.6], sheen: [0, 1.5], sensitivity: [0.20, 1.80] };
export const GLOBAL_SCHEMA = {
  highRes: 'bool', enableEyes: 'bool', enableHairWarp: 'bool',
  photoIrisMix: [0, 1.0], lidFollow: [0, 1.4], lidFeather: [0, 3.5],
  lidShadow: [0, 1.5], irisGloss: [0, 0.90], headPitchDeg: [-20, 55],
  sensitivity: [0.4, 2.6], vergence: [0, 0.45], autoBlink: 'bool', idleSaccades: 'bool'
};
export const UNIVERSE_SCHEMA = {
  milkyWay: [0, 2.0], angle: [-180, 180], density: [0.2, 2.0],
  twinkle: [0, 2.0], drift: [0, 2.5], parallax: [0, 1.5],
  cursorWake: [0, 1.5], offsetX: [-4.0, 4.0], offsetY: [-4.0, 4.0],
  flareShape: { enum: VALID_FLARE_SHAPES },
  flareIntensity: [0, 2.0], flareSize: [0.25, 2.5], flareSoftness: [0.2, 2.0],
  flareSpread: [0.3, 2.5], flareRays: [3, 15], flareAngle: [-180, 180],
  flareStreak: [0, 2.0], streakLength: [0.2, 2.5], streakWidth: [0.25, 2.5], streakAngle: [-180, 180],
  flareGhosts: [0, 2.0], flareMotion: [0, 2.0],
  flareX: [-0.5, 0.5], flareY: [-0.5, 0.5],
  meteorRate: [0, 4.0], meteorSpeed: [0.4, 3.0], meteorBrightness: [0.2, 2.0]
};
export const BG_LAYER_SCHEMA = {
  enabled: 'bool',
  fit: { enum: VALID_BG_FITS },
  blend: { enum: VALID_BG_BLENDS },
  opacity: [0, 1.0], scale: [0.2, 4.0],
  offsetX: [-1.0, 1.0], offsetY: [-1.0, 1.0],
  rotation: [-180, 180], parallax: [0, 1.0],
  blur: [0, 24], subjectCutout: 'bool'
};
export const PORTRAIT_LAYER_SCHEMA = {
  scale: [0.2, 3.0],
  offsetX: [-1.0, 1.0],
  offsetY: [-1.0, 1.0]
};

export function createDefaultConfig() {
  return {
    version: 8,
    backdrop: 'black',
    leftEye: {
      x: 0.4685, y: 0.4310, rx: 0.0425, ry: 0.0155, angle: -20.0,
      upperArch: 1.65, upperSkew: 0.0, lowerArch: 0.25, lowerSkew: 0.0,
      irisScale: 0.48, restX: 0.0, restY: -0.45, scleraTone: 0.82
    },
    rightEye: {
      x: 0.5360, y: 0.4305, rx: 0.0425, ry: 0.0155, angle: 20.0,
      upperArch: 1.65, upperSkew: 0.0, lowerArch: 0.25, lowerSkew: 0.0,
      irisScale: 0.48, restX: 0.0, restY: -0.45, scleraTone: 0.82
    },
    wind: {
      strength: REDUCED_MOTION ? 0.15 : 0.85,
      bias: 0.14,
      cursorDraft: REDUCED_MOTION ? 0.1 : 0.65
    },
    hair: {
      sway: REDUCED_MOTION ? 0.2 : 0.95,
      flyaways: REDUCED_MOTION ? 0.2 : 0.72,
      sheen: 0.65,
      sensitivity: 1.0
    },
    accessories: [
      {
        enabled: false, pivotX: 0.5730, pivotY: 0.6845,
        leftW: 0.028, rightW: 0.036, height: 0.106,
        swingGain: 1.0, twistGain: 0.85, sparkle: 0.95
      },
      {
        enabled: false, pivotX: 0.4300, pivotY: 0.6845,
        leftW: 0.032, rightW: 0.028, height: 0.100,
        swingGain: 1.0, twistGain: 0.85, sparkle: 0.85
      }
    ],
    global: {
      highRes: true,
      enableEyes: true,
      enableHairWarp: true,
      photoIrisMix: 0.52,
      lidFollow: 0.85,
      lidFeather: 1.6,
      lidShadow: 1.0,
      irisGloss: 0.44,
      headPitchDeg: 32,
      sensitivity: 1.45,
      vergence: 0.18,
      autoBlink: true,
      idleSaccades: true
    },
    universe: {
      milkyWay: 1.25,
      angle: -30,
      density: 1.25,
      twinkle: REDUCED_MOTION ? 0.15 : 1.0,
      drift: REDUCED_MOTION ? 0.08 : 0.72,
      parallax: 0.25,
      cursorWake: REDUCED_MOTION ? 0.05 : 0.55,
      offsetX: 0,
      offsetY: 0,
      flareShape: 'crown',
      flareIntensity: 0.90,
      flareSize: 1.00,
      flareSoftness: 1.15,
      flareSpread: 1.00,
      flareRays: 7,
      flareAngle: 0,
      flareStreak: 0.65,
      streakLength: 1.00,
      streakWidth: 1.00,
      streakAngle: 0,
      flareGhosts: 0.55,
      flareMotion: REDUCED_MOTION ? 0.15 : 0.85,
      flareX: 0,
      flareY: 0,
      meteorRate: REDUCED_MOTION ? 0.25 : 1.25,
      meteorSpeed: 1.50,
      meteorBrightness: 1.15
    },
    portraitLayer: {
      scale: 1.0,
      offsetX: 0,
      offsetY: 0
    },
    bgLayer: {
      enabled: true,
      fit: 'cover',
      blend: 'source-over',
      opacity: 1.0,
      scale: 1.0,
      offsetX: 0,
      offsetY: 0,
      rotation: 0,
      parallax: 0.45,
      blur: 0,
      subjectCutout: false
    }
  };
}

function applySchemaObject(target, source, schema) {
  if (!source || typeof source !== 'object') return;
  for (const key of Object.keys(schema)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const rule = schema[key];
    const raw = source[key];
    if (rule === 'bool') {
      if (typeof raw === 'boolean') target[key] = raw;
    } else if (Array.isArray(rule)) {
      // Guard against JS coercing null, '', false, and [] to 0
      if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) {
        const num = Number(raw);
        if (Number.isFinite(num)) target[key] = clamp(num, rule[0], rule[1]);
      }
    } else if (rule && rule.enum) {
      if (typeof raw === 'string' && rule.enum.has(raw)) target[key] = raw;
    }
  }
}

export function sanitizeConfig(raw) {
  const clean = createDefaultConfig();
  if (!raw || typeof raw !== 'object') return clean;

  if (typeof raw.backdrop === 'string' && VALID_BACKDROPS.has(raw.backdrop)) {
    clean.backdrop = raw.backdrop;
  }
  applySchemaObject(clean.leftEye, raw.leftEye, EYE_SCHEMA);
  applySchemaObject(clean.rightEye, raw.rightEye, EYE_SCHEMA);
  applySchemaObject(clean.wind, raw.wind, WIND_SCHEMA);
  applySchemaObject(clean.hair, raw.hair, HAIR_SCHEMA);
  applySchemaObject(clean.global, raw.global, GLOBAL_SCHEMA);
  applySchemaObject(clean.universe, raw.universe, UNIVERSE_SCHEMA);
  applySchemaObject(clean.portraitLayer, raw.portraitLayer, PORTRAIT_LAYER_SCHEMA);
  applySchemaObject(clean.bgLayer, raw.bgLayer, BG_LAYER_SCHEMA);

  // Backward compatibility with legacy v3 single-earring JSON
  if (raw.earring && typeof raw.earring === 'object' && !Array.isArray(raw.accessories)) {
    applySchemaObject(clean.accessories[0], raw.earring, ACC_SCHEMA);
  } else if (Array.isArray(raw.accessories)) {
    for (let i = 0; i < clean.accessories.length; i++) {
      if (raw.accessories[i]) applySchemaObject(clean.accessories[i], raw.accessories[i], ACC_SCHEMA);
    }
  }

  // Disable legacy v3/v4 untouched default earring cutout so new uploads are not torn
  if (!(Number(raw.version) >= 5)) {
    const a0 = clean.accessories[0];
    if (a0.enabled && Math.abs(a0.pivotX - 0.5730) < 0.0002 && Math.abs(a0.pivotY - 0.6845) < 0.0002) {
      a0.enabled = false;
    }
  }
  clean.universe.flareRays = clamp(Math.round(clean.universe.flareRays), 3, 15);
  if (!(Number(raw.version) >= 8) && !(raw.universe && Object.prototype.hasOwnProperty.call(raw.universe, 'flareShape'))) {
    clean.universe.flareShape = 'orb';
  }
  return clean;
}

export function loadSavedConfig() {
  try {
    const str = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!str || str.length > MAX_JSON_BYTES) return createDefaultConfig();
    return sanitizeConfig(JSON.parse(str));
  } catch (_) {
    return createDefaultConfig();
  }
}

export function saveConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch (_) {}
}