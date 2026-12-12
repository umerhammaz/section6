import { clamp } from './config.js';
import { state, pointer, gaze, idle, blink, windState, pendulums } from './state.js';
import { uvToBasePos, screenToBase } from './geometry.js';

export function sampleAmbientWind(tSec) {
  const base =
    Math.sin(tSec * 1.15) * 0.48 +
    Math.sin(tSec * 1.86 + 1.3) * 0.32 +
    Math.sin(tSec * 3.12 + 2.7) * 0.16;
  const gustEnv = 0.50 + 0.50 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 0.43 + Math.sin(tSec * 0.17)), 2);
  return base * gustEnv;
}

export function triggerWindGust() {
  const dir = Math.random() < 0.72 ? 1 : -1;
  windState.gustBoost = clamp(windState.gustBoost + dir * 1.15, -1.6, 1.6);
}

export function triggerBlink() {
  if (blink.phase === 'idle') {
    blink.phase = 'closing';
    blink.timer = 0;
  }
}

export function updatePhysics(now, dt) {
  const tSec = now * 0.001;
  const cfg = state.config;

  // 1. Unified wind field bounded against rapid pointer spikes
  windState.gustBoost *= Math.exp(-2.2 * dt);
  const rawVx = clamp((pointer.x - pointer.prevX) / dt, -5000, 5000);
  pointer.prevX = pointer.x;
  const wakeTarget = state.drag ? 0 : Math.tanh(rawVx / 1650) * 0.85;
  windState.cursorWake += (wakeTarget - windState.cursorWake) * (1 - Math.exp(-6.5 * dt));

  const rawWind =
    (sampleAmbientWind(tSec) + cfg.wind.bias + windState.gustBoost) * cfg.wind.strength +
    windState.cursorWake * cfg.wind.cursorDraft;
  windState.current = 1.65 * Math.tanh(rawWind / 1.65);

  // 2. Coupled 2.5D swing-twist pendulums (symplectic Euler)
  const maxAng = (18 * Math.PI) / 180;
  cfg.accessories.forEach((acc, i) => {
    const pend = pendulums[i];
    if (!acc.enabled) {
      pend.angle *= 0.85; pend.vel = 0;
      pend.twist *= 0.85; pend.twistVel = 0;
      return;
    }

    const omega0 = 5.4 + i * 0.25;
    const zeta = 0.21;
    const windTorque = -windState.current * 4.5;
    const accel = -(omega0 * omega0) * Math.sin(pend.angle) - 2 * zeta * omega0 * pend.vel + windTorque * acc.swingGain;

    pend.vel = clamp(pend.vel + accel * dt, -4.5, 4.5);
    pend.angle += pend.vel * dt;

    if (Math.abs(pend.angle) > maxAng) {
      pend.angle = Math.sign(pend.angle) * maxAng;
      pend.vel *= -0.25;
    }

    const omT = 7.2;
    const zT = 0.28;
    const tForce = (pend.vel * 2.5 + windState.current * 1.35) * acc.twistGain;
    const tAccel = -(omT * omT) * pend.twist - 2 * zT * omT * pend.twistVel + tForce;
    pend.twistVel = clamp(pend.twistVel + tAccel * dt, -6.0, 6.0);
    pend.twist = clamp(pend.twist + pend.twistVel * dt, -0.58, 0.58);
  });

  // 3. Auto-blink state machine
  if (state.freezeGaze || !cfg.global.autoBlink) {
    if (blink.phase === 'idle') blink.value = 0;
  } else if (blink.phase === 'idle' && now >= blink.nextAt) {
    blink.phase = 'closing';
    blink.timer = 0;
    blink.doubleQueued = Math.random() < 0.16;
  }

  if (blink.phase === 'closing') {
    blink.timer += dt / 0.070;
    blink.value = Math.min(1, blink.timer * blink.timer);
    if (blink.timer >= 1) { blink.phase = 'hold'; blink.timer = 0; }
  } else if (blink.phase === 'hold') {
    blink.timer += dt / 0.026;
    blink.value = 1;
    if (blink.timer >= 1) { blink.phase = 'opening'; blink.timer = 0; }
  } else if (blink.phase === 'opening') {
    blink.timer += dt / 0.125;
    const t = Math.min(1, blink.timer);
    blink.value = 1 - (1 - Math.pow(1 - t, 3));
    if (t >= 1) {
      blink.value = 0;
      blink.phase = 'idle';
      blink.nextAt = now + (blink.doubleQueued ? 140 : 3100 + Math.random() * 4400);
      blink.doubleQueued = false;
    }
  }

  // 4. Idle micro-saccades + dual-regime ballistic saccade / smooth pursuit gaze
  if (!state.freezeGaze && cfg.global.idleSaccades && now - pointer.lastMove > 2200) {
    if (now >= idle.nextShift) {
      idle.yaw = (Math.random() - 0.5) * 0.11;
      idle.pitch = (Math.random() - 0.5) * 0.08;
      idle.nextShift = now + 1100 + Math.random() * 2000;
    }
  } else {
    idle.yaw = 0;
    idle.pitch = 0;
  }

  const pointerBase = screenToBase(pointer.x, pointer.y);
  const lPos = uvToBasePos(cfg.leftEye.x, cfg.leftEye.y);
  const rPos = uvToBasePos(cfg.rightEye.x, cfg.rightEye.y);
  const faceX = (lPos.x + rPos.x) * 0.5;
  const faceY = (lPos.y + rPos.y) * 0.5;
  const virtualZ = Math.max(240, state.drawRect.h * 0.62);
  const verg = cfg.global.vergence;

  let bigJump = false;
  for (const [key, pos] of [['leftEye', lPos], ['rightEye', rPos]]) {
    const g = gaze[key];
    let tYaw = 0;
    let tPitch = 0;
    if (!state.freezeGaze) {
      const ox = faceX * (1 - verg) + pos.x * verg;
      const oy = faceY * (1 - verg) + pos.y * verg;
      tYaw   = 0.58 * Math.tanh(((pointerBase.x - ox) / virtualZ) * cfg.global.sensitivity) + idle.yaw;
      tPitch = 0.44 * Math.tanh(((pointerBase.y - oy) / virtualZ) * cfg.global.sensitivity) + idle.pitch;
    }
    const err = Math.hypot(tYaw - g.yaw, tPitch - g.pitch);
    if (err > 0.34) bigJump = true;

    const isSaccade = err > 0.14;
    const stiffness = isSaccade ? 260 : 145;
    const damping   = isSaccade ? 26  : 23.5;
    g.vYaw   += ((tYaw - g.yaw) * stiffness - g.vYaw * damping) * dt;
    g.vPitch += ((tPitch - g.pitch) * stiffness - g.vPitch * damping) * dt;
    g.vYaw   = clamp(g.vYaw, -12, 12);
    g.vPitch = clamp(g.vPitch, -12, 12);
    g.yaw   = clamp(g.yaw + g.vYaw * dt, -0.75, 0.75);
    g.pitch = clamp(g.pitch + g.vPitch * dt, -0.60, 0.60);
  }

  if (bigJump && cfg.global.autoBlink && !state.freezeGaze && blink.phase === 'idle' && Math.random() < 0.04) {
    triggerBlink();
  }

  const faceDist = Math.hypot(pointerBase.x - faceX, pointerBase.y - faceY);
  const targetDil = state.freezeGaze ? 0 : Math.max(0, 1 - faceDist / Math.max(120, state.drawRect.h * 0.45));
  gaze.pupilDilation += (targetDil - gaze.pupilDilation) * (1 - Math.exp(-5 * dt));
}