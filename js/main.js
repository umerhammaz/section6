import { clamp } from './config.js';
import { state } from './state.js';
import { resizeViewport, updateCamera } from './geometry.js';
import { initWebGL } from './webgl.js';
import { initUniverse, stepUniverse } from './universe.js';
import { loadDefaultPortrait } from './assets.js';
import { updatePhysics } from './physics.js';
import { buildCheckerPattern, drawStageBackdrop, renderPortraitScene } from './renderer.js';
import { initUI } from './ui.js';
import { initInput } from './input.js';

initWebGL();
initUniverse();
buildCheckerPattern();
window.addEventListener('resize', resizeViewport);
resizeViewport();
initUI();
initInput();
loadDefaultPortrait();

let rafId = null;
let lastTime = performance.now();

function tick(now) {
  rafId = null;
  if (document.hidden) return;

  const dt = clamp((now - lastTime) / 1000, 0.001, 0.033);
  lastTime = now;

  if (state.vw >= 2 && state.vh >= 2) {
    if (state.config.backdrop === 'universe' || state.config.backdrop === 'whitehole') stepUniverse(dt);
    drawStageBackdrop(now);
    if (state.hasImage && state.drawRect.w >= 2 && state.drawRect.h >= 2) {
      updateCamera(dt);
      updatePhysics(now, dt);
      renderPortraitScene(now);
    }
  }

  rafId = requestAnimationFrame(tick);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  } else if (rafId === null) {
    lastTime = performance.now();
    rafId = requestAnimationFrame(tick);
  }
});

rafId = requestAnimationFrame(tick);