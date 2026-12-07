/**
 * WE2 550W Local Digital Twin Kinematic Controller & Precision Optical-TOF Eye SVG Builder.
 *
 * Extracted from fui-we2/js/stage-controller.js. Pure WebGL canvas event emitter & SVG DOM builder.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

const TWIN_GESTURES = {
  nod:       { ms: 1200, path: [[0.28, 0, 14, 0], [0.56, 0, -7, 0], [0.76, 0, 6, 0]] },
  shake:     { ms: 1350, path: [[0.24, -26, 0, 0], [0.53, 26, 0, 0], [0.77, -15, 0, 0]] },
  look_user: { ms: 1550, path: [[0.30, -24, 8, -0.05], [0.70, -24, 8, -0.05]] },
  patrol:    { ms: 2200, path: [[0.24, -34, 9, -0.10], [0.66, 34, -8, 0.10]] },
};

const TWIN_MODE_COLORS = {
  standby: '#5ad7f5',
  listening: '#e5281b',
  thinking: '#f5b938',
  speaking: '#ff4f45',
  alert: '#ff4f45',
  dnd: '#4a0b06',
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const parseHexRgb = (color) => color.slice(1).match(/../g).map((h) => parseInt(h, 16));

export { clamp };

export function createLocalDigitalTwin({ getCanvas, isReduced, isFrozen }) {
  const defaultTheme = { color: '#ff4f45' };
  let baseTheme = defaultTheme;
  let ownTheme = null;
  let lastColor = '';
  let canvas = null;
  let yaw = 0;
  let pitch = 0;
  let rail = 0.5;
  let lastBootId = '';
  let lastSeq = 0;
  let rafId = null;
  let frozen = false;
  let destroyed = false;

  const emit = (target, type, detail) => {
    if (typeof CustomEvent === 'function') target?.dispatchEvent?.(new CustomEvent(type, { detail }));
  };

  const onTheme = ({ detail }) => {
    if (detail !== ownTheme && detail?.color) {
      baseTheme = detail;
      lastColor = '';
    }
  };

  const sendTheme = (detail) => {
    ownTheme = detail;
    emit(window, 'moss-theme', detail);
    ownTheme = null;
  };

  const cancel = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    if (lastColor) sendTheme(baseTheme);
    lastColor = '';
  };

  const onViewReset = () => {
    cancel();
    yaw = 0;
    pitch = 0;
    rail = 0.5;
  };

  const bindCanvas = (nextCanvas) => {
    if (canvas === nextCanvas) return;
    canvas?.removeEventListener('moss-reset-view', onViewReset);
    canvas?.removeEventListener('moss-view-preset', onViewReset);
    canvas = nextCanvas;
    onViewReset();
    canvas?.addEventListener('moss-reset-view', onViewReset);
    canvas?.addEventListener('moss-view-preset', onViewReset);
  };

  const move = (nextYaw, nextPitch, nextRail) => {
    if (!canvas) return;
    const deltaYawDeg = nextYaw - yaw;
    const deltaPitchDeg = nextPitch - pitch;
    if (deltaYawDeg || deltaPitchDeg) {
      const span = Math.max(1, Math.min(canvas.clientWidth || 720, canvas.clientHeight || 720));
      const dx = (deltaYawDeg / 360) * span;
      const dy = (deltaPitchDeg / 65) * span;
      yaw = nextYaw;
      pitch = nextPitch;
      emit(canvas, 'moss-palm-drag', { dx, dy });
    }
    if (rail !== nextRail) {
      rail = nextRail;
      emit(canvas, 'moss-rail-slide', { x: rail });
    }
  };

  const pulseColor = (color, progress) => {
    if (!color) return;
    const amount = Math.round(Math.sin(Math.PI * progress) * 8) / 8;
    const fromHex = /^#[\da-f]{6}$/i.test(baseTheme.color) ? baseTheme.color : defaultTheme.color;
    const from = parseHexRgb(fromHex);
    const next = `#${parseHexRgb(color)
      .map((ch, i) => Math.round(lerp(from[i], ch, amount)).toString(16).padStart(2, '0'))
      .join('')}`;
    if (next === lastColor || (!lastColor && amount === 0)) return;
    lastColor = next;
    sendTheme({ ...baseTheme, color: next });
  };

  function update(frame) {
    if (destroyed) return;
    if (!frame) {
      cancel();
      return;
    }
    const seq = Number(frame.seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    const bootId = String(frame.boot_id || '');
    if (bootId !== lastBootId) {
      lastBootId = bootId;
      lastSeq = 0;
    }
    if (seq <= lastSeq) return;
    const first = lastSeq === 0;
    lastSeq = seq;
    if ((first && Number(frame.ts) > 0 && Date.now() - Number(frame.ts) > 12000)
      || frame.digital_twin !== true || frozen || isFrozen() || isReduced()) return;

    const target = getCanvas?.();
    if (!target) return;
    cancel();
    bindCanvas(target);

    const servo = frame.servo || {};
    const gesture = String(servo.gesture || '').trim().toLowerCase();
    const isReset = gesture === 'reset';
    if (isReset) {
      emit(canvas, 'moss-reset-view');
      emit(canvas, 'moss-rail-slide', { x: 0.5 });
    }
    const toYaw = isReset ? 0 : clamp(Number(servo.yaw_deg) || 0, -60, 60);
    const toPitch = isReset ? 0 : clamp(Number(servo.pitch_deg) || 0, -18, 18);
    const timeline = Object.hasOwn(TWIN_GESTURES, gesture) ? TWIN_GESTURES[gesture] : null;
    const speed = clamp(Number(servo.speed) || 0.6, 0.3, 1);
    const duration = ((timeline?.ms ?? 720) * 0.6) / speed;
    const points = [
      [0, yaw, pitch, rail],
      ...(timeline?.path ?? []).map(([time, dyaw, dpitch, dx]) => [
        time,
        clamp(toYaw + dyaw, -60, 60),
        clamp(toPitch + dpitch, -18, 18),
        0.5 + dx,
      ]),
      [1, toYaw, toPitch, 0.5],
    ];
    const color = Object.hasOwn(TWIN_MODE_COLORS, frame.mode) ? TWIN_MODE_COLORS[frame.mode] : null;
    let start = null;
    let segment = 1;

    function tick(now) {
      rafId = null;
      if (destroyed || frozen || isFrozen() || isReduced() || getCanvas?.() !== target) {
        cancel();
        return;
      }
      start ??= now;
      const progress = Math.min(1, (now - start) / duration);
      while (segment < points.length - 1 && progress > points[segment][0]) segment += 1;
      const [a, ay, ap, ar] = points[segment - 1];
      const [b, by, bp, br] = points[segment];
      const span = Math.max(0.0001, b - a);
      const part = clamp((progress - a) / span, 0, 1);
      const eased = part * part * (3 - 2 * part);
      move(lerp(ay, by, eased), lerp(ap, bp, eased), lerp(ar, br, eased));
      if (progress >= 1) cancel();
      else {
        pulseColor(color, progress);
        rafId = requestAnimationFrame(tick);
      }
    }
    rafId = requestAnimationFrame(tick);
  }

  if (typeof window !== 'undefined') window.addEventListener('moss-theme', onTheme);
  return {
    update,
    setFrozen(next) {
      frozen = Boolean(next);
      if (frozen) cancel();
    },
    destroy() {
      destroyed = true;
      cancel();
      bindCanvas(null);
      if (typeof window !== 'undefined') window.removeEventListener('moss-theme', onTheme);
    },
  };
}

export function injectStageStyles(doc) {
  if (!doc?.head || doc.getElementById('we2-stage-controller-css')) return;
  const style = doc.createElement('style');
  style.id = 'we2-stage-controller-css';
  style.textContent = `
    .we2-stage-shell {
      display: flex; flex-direction: column; flex: 1; width: 100%; height: 100%;
      min-width: 0; min-height: 0;
      background: var(--we2-void); position: relative;
    }
    .we2-stage-topbar {
      display: flex; align-items: center; justify-content: space-between; gap: var(--we2-s2);
      padding: var(--we2-s1) var(--we2-s3);
      border-bottom: 1px solid var(--we2-line-2);
      background: var(--we2-base);
      flex: none; min-width: 0; flex-wrap: wrap;
    }
    .we2-stage-topbar__id {
      display: flex; align-items: center; gap: var(--we2-s2); min-width: 0;
    }
    .we2-stage-mode-group { flex: none; }
    .we2-stage-mode-group > button {
      min-height: 26px; padding: 2px 9px; font-size: var(--we2-t-micro);
      font-family: var(--we2-font-code); letter-spacing: 0.08em;
    }
    .we2-stage-mode-group > button:hover:not([aria-pressed="true"]) {
      background: var(--we2-raise); color: var(--we2-ink);
    }
    .we2-stage-viewport {
      flex: 1; min-width: 0; min-height: 0; position: relative;
      display: flex; flex-direction: column; overflow: hidden;
    }
    .we2-stage-entity-layer {
      flex: 1; min-width: 0; min-height: 0; position: relative;
      display: flex; flex-direction: column;
    }
    .we2-stage-entity-layer.is-offscreen {
      position: fixed; left: -9999px; top: 0; width: 420px; height: 320px;
      visibility: hidden; pointer-events: none;
    }
    .we2-stage-aux-layer {
      flex: 1; min-width: 0; min-height: 0; position: relative;
      display: flex; flex-direction: column;
    }
    .we2-stage-aux-layer[hidden] { display: none; }
    .we2-stage-optical {
      flex: 1; min-height: 0; position: relative;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      padding: var(--we2-s3) var(--we2-s4) 56px;
    }
    .we2-stage-spec {
      position: absolute; top: var(--we2-s2); left: var(--we2-s3);
      display: flex; flex-direction: column; gap: 2px;
      font-family: var(--we2-font-code); font-size: 10px; letter-spacing: 0.08em;
      color: var(--we2-dim); pointer-events: none;
    }
    .we2-stage-spec b { color: var(--we2-ink); font-weight: 600; }
    .we2-stage-vert {
      position: absolute; right: var(--we2-s2); top: 44%; transform: translateY(-50%);
      pointer-events: none;
    }
    .we2-stage-eye-svg {
      display: block; aspect-ratio: 1; width: min(100%, 310px); height: auto; max-height: 100%;
    }
    .we2-stage-eye-svg .eye-bezel-outer { fill: none; stroke: var(--we2-line-2); stroke-width: 1; }
    .we2-stage-eye-svg .eye-bezel-arc { fill: none; stroke: var(--we2-line-3); stroke-width: 4; transition: stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-hazard-ring { fill: none; stroke: var(--we2-line-1); stroke-width: 2; stroke-dasharray: 12 8; transition: stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-ring-fine { fill: none; stroke: var(--we2-line-1); stroke-width: 1; }
    .we2-stage-eye-svg .eye-cross { stroke: var(--we2-line-2); stroke-width: 1; transition: stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-blade { stroke: var(--we2-line-2); stroke-width: 1.2; fill: none; transition: stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-bracket { fill: none; stroke: var(--we2-line-3); stroke-width: 2; transition: stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-deg { fill: var(--we2-dim); font-family: var(--we2-font-code); font-size: 9px; letter-spacing: 0.08em; text-anchor: middle; dominant-baseline: central; }
    .we2-stage-eye-svg .eye-micro { fill: var(--we2-faint); font-family: var(--we2-font-code); font-size: 8.5px; letter-spacing: 0.1em; }
    .we2-stage-eye-svg .eye-iris-core { fill: var(--we2-eye-deep); stroke: var(--we2-line-3); stroke-width: 1.5; transition: fill var(--we2-dur-slow) var(--we2-ease), stroke var(--we2-dur-slow) var(--we2-ease); }
    .we2-stage-eye-svg .eye-pupil-group { transform-origin: 0 0; }
    .we2-stage-eye-svg .eye-rot-outer,
    .we2-stage-eye-svg .eye-rot-tof,
    .we2-stage-eye-svg .eye-rot-blades,
    .we2-stage-eye-svg .eye-radar-sweep,
    .we2-stage-eye-svg .eye-bracket { transform-origin: 0 0; }
    .we2-stage-eye-svg .eye-radar-sweep { fill: none; stroke: var(--we2-ueg); stroke-width: 2.2; stroke-dasharray: 56 912; opacity: 0.78; }
    .we2-stage-eye-svg[data-state="takeover"] .eye-radar-sweep { stroke: var(--we2-eye); opacity: 0.95; }
    .we2-stage-eye-svg .eye-reticle-center { stroke: var(--we2-dim); stroke-width: 1; fill: none; }
    .we2-stage-eye-svg[data-state="observe"] .eye-bezel-arc { stroke: var(--we2-line-hi); }
    .we2-stage-eye-svg[data-state="observe"] .eye-cross { stroke: var(--we2-line-3); }
    .we2-stage-eye-svg[data-state="observe"] .eye-bracket { stroke: var(--we2-eye); }
    .we2-stage-eye-svg[data-state="observe"] .eye-blade { stroke: var(--we2-eye-deep); }
    .we2-stage-eye-svg[data-state="observe"] .eye-iris-core { fill: var(--we2-eye); stroke: var(--we2-ink); }
    .we2-stage-eye-svg[data-state="observe"] .eye-deg { fill: var(--we2-ink); }
    .we2-stage-eye-svg[data-state="observe"] .eye-micro { fill: var(--we2-dim); }
    .we2-stage-eye-svg[data-state="observe"] .eye-reticle-center { stroke: var(--we2-ink); }
    .we2-stage-eye-svg[data-state="takeover"] .eye-bezel-outer,
    .we2-stage-eye-svg[data-state="takeover"] .eye-bezel-arc,
    .we2-stage-eye-svg[data-state="takeover"] .eye-hazard-ring,
    .we2-stage-eye-svg[data-state="takeover"] .eye-bracket,
    .we2-stage-eye-svg[data-state="takeover"] .eye-cross,
    .we2-stage-eye-svg[data-state="takeover"] .eye-blade,
    .we2-stage-eye-svg[data-state="takeover"] .eye-ring { stroke: var(--we2-eye); }
    .we2-stage-eye-svg[data-state="takeover"] .eye-iris-core { fill: var(--we2-eye); stroke: var(--we2-ink); }
    .we2-stage-eye-svg[data-state="takeover"] .eye-deg,
    .we2-stage-eye-svg[data-state="takeover"] .eye-micro { fill: var(--we2-eye); }
    .we2-stage-eye-svg[data-state="takeover"] .eye-reticle-center { stroke: var(--we2-eye); }
    .we2-stage-eye-svg[data-state="takeover"] .eye-pupil-group { transform: scale(0.82); }
    .we2-stage-shell[data-frozen="true"] .we2-eye .eye-tof { animation-play-state: paused !important; }
    .we2-stage-tof-bar {
      position: absolute; bottom: 0; left: 0; right: 0;
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--we2-s2);
      padding: var(--we2-s2) var(--we2-s3);
      border-top: 1px solid var(--we2-line-2);
      background: var(--we2-void);
      pointer-events: none;
    }
    .we2-stage-tof-bar .we2-readout__v { font-size: var(--we2-t-body); }
    .we2-stage-canvas-box {
      flex: 1 1 0; min-width: 0; min-height: 0; position: relative; overflow: hidden;
    }
    .we2-stage-canvas {
      position: absolute; inset: 0; display: block; width: 100%; height: 100%;
      z-index: 2;
      --we2-ink: var(--we2-ueg);
      --we2-wire-accent: var(--we2-ueg);
      opacity: 1;
      transition: opacity 220ms var(--we2-ease);
    }
    .we2-stage-canvas[data-boot-hidden="true"] {
      opacity: 0;
      pointer-events: none;
    }
    .we2-stage-boot-wire {
      position: absolute; inset: 0; display: block; width: 100%; height: 100%;
      z-index: 3;
      pointer-events: none;
      opacity: 1;
      transition: opacity 240ms var(--we2-ease);
    }
    .we2-stage-boot-wire[data-fade-out="true"] {
      opacity: 0;
    }
    .we2-stage-boot-wire[hidden] {
      display: none;
    }
    .we2-stage-mat-rail {
      position: absolute; top: 0; left: 0; right: 0; height: 2px;
      z-index: 6; pointer-events: none;
      background: var(--we2-line-1);
      opacity: 0; transition: opacity 160ms var(--we2-ease);
    }
    .we2-stage-mat-rail[data-active="true"] {
      opacity: 1;
    }
    .we2-stage-mat-rail__fill {
      height: 100%; width: 0%;
      background: var(--we2-focus);
      transition: width 40ms linear;
    }
    .we2-stage-mat-rail[data-mode="assembly"] .we2-stage-mat-rail__fill {
      background: var(--we2-eye);
    }
    .we2-stage-ruler-top {
      position: absolute; top: 0; left: 16px; right: 16px; height: 8px;
      pointer-events: none; z-index: 3; opacity: 0.48;
    }
    .we2-stage-ruler-right {
      position: absolute; top: 24px; right: 0; bottom: 24px; width: 8px;
      pointer-events: none; z-index: 3; opacity: 0.42;
    }
    .we2-stage-neural-canvas {
      position: absolute; inset: 0; display: block; width: 100%; height: 100%;
      cursor: grab;
    }
    .we2-stage-neural-canvas:active { cursor: grabbing; }
    .we2-stage-wire-hud {
      position: absolute; top: var(--we2-s2); left: var(--we2-s3); right: var(--we2-s3);
      z-index: 5;
      display: flex; align-items: center; justify-content: space-between; gap: var(--we2-s2);
      pointer-events: none; min-width: 0;
      font-family: var(--we2-font-code); font-size: 10px; color: var(--we2-dim);
    }
    .we2-stage-hud-left {
      display: inline-flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden;
    }
    .we2-stage-wire-part {
      color: var(--we2-ueg); background: var(--we2-void); padding: 2px 6px;
      border-left: 2px solid var(--we2-ueg);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .we2-stage-emo-chip {
      padding: 1px 5px; border: 1px solid var(--we2-line-3);
      background: var(--we2-void); color: var(--we2-ueg);
      font-family: var(--we2-font-code); font-size: 10px; white-space: nowrap;
    }
    .we2-stage-emo-chip[data-tone="warn"] { border-color: var(--we2-signal); color: var(--we2-signal); }
    .we2-stage-emo-chip[data-tone="ok"] { border-color: var(--we2-ok); color: var(--we2-ok); }
    .we2-stage-emo-chip[data-tone="crit"] { border-color: var(--we2-alert); color: var(--we2-alert); }
    .we2-stage-emo-chip[hidden] { display: none; }
    .we2-stage-entity-load {
      position: absolute; left: var(--we2-s3); bottom: var(--we2-s2); right: var(--we2-s3);
      z-index: 6;
      display: flex; align-items: center; gap: var(--we2-s2);
      padding: 4px 8px; border: 1px solid var(--we2-line-2); background: var(--we2-base);
      font-family: var(--we2-font-code); font-size: var(--we2-t-micro); color: var(--we2-dim);
      pointer-events: none;
    }
    .we2-stage-entity-load[hidden] { display: none; }
    .we2-stage-entity-load .model-load-meter {
      flex: 1; height: 4px; border: 0; background: var(--we2-line-1);
      accent-color: var(--we2-ueg); -webkit-appearance: none; appearance: none;
    }
    .we2-stage-entity-load .model-load-meter::-webkit-progress-bar {
      background: var(--we2-line-1);
    }
    .we2-stage-entity-load .model-load-meter::-webkit-progress-value {
      background: var(--we2-ueg);
    }
    .we2-stage-entity-layer .camera-overlay {
      position: absolute; left: var(--we2-s3); bottom: var(--we2-s2);
      z-index: 5;
      display: inline-flex; align-items: center; gap: 6px;
      padding: 2px 6px; border: 1px solid var(--we2-signal); background: var(--we2-void);
      font-family: var(--we2-font-code); font-size: 10px; color: var(--we2-signal);
      pointer-events: none;
    }
    .we2-stage-entity-layer .camera-overlay:not(:has(.check-indicator:not([hidden]))) {
      display: none;
    }
    .we2-stage-entity-layer .camera-overlay > span:not(.check-indicator) { display: none; }
    .we2-stage-entity-layer .camera-overlay .check-indicator { color: var(--we2-signal); }
    .we2-stage-subbar {
      flex: none; display: flex; flex-direction: column; gap: 4px;
      padding: 5px var(--we2-s2);
      border-top: 1px solid var(--we2-line-2);
      background: var(--we2-base); min-width: 0;
    }
    .we2-stage-subbar-row {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      min-width: 0; flex-wrap: wrap;
    }
    .we2-stage-subbar .we2-key {
      min-height: 24px; padding: 0 7px; font-size: 10px;
      letter-spacing: 0.05em;
    }
    .we2-stage-subbar .we2-key:hover:not([aria-pressed="true"]) {
      background: var(--we2-raise); border-color: var(--we2-line-hi);
    }
    .we2-stage-cam-grid {
      display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 3px;
      width: 100%; min-width: 0;
    }
    .we2-stage-cam-grid .we2-key {
      padding: 0 3px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .we2-stage-fallback {
      position: absolute; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: var(--we2-s3);
      padding: var(--we2-s4); text-align: center; background: var(--we2-base);
    }
    .we2-stage-fallback[hidden] { display: none; }
    .we2-stage-fallback__msg {
      max-width: 340px; font-size: var(--we2-t-label); color: var(--we2-dim); line-height: 1.5; margin: 0;
    }
    .we2-stage-think {
      flex: none; padding: 5px var(--we2-s3) var(--we2-s2);
      border-top: 1px solid var(--we2-line-2);
      background: var(--we2-base);
      display: flex; flex-direction: column; gap: 5px;
      min-width: 0;
    }
    .we2-stage-think__head {
      display: flex; align-items: center; justify-content: space-between; gap: var(--we2-s2);
      min-width: 0; font-family: var(--we2-font-code); font-size: 10px;
    }
    .we2-stage-think__label { color: var(--we2-dim); white-space: nowrap; }
    .we2-stage-think__tool {
      color: var(--we2-ueg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
    }
    .we2-stage-think[data-running="true"] .we2-stage-think__tool { color: var(--we2-signal); }
    .we2-stage-think[data-error="true"] .we2-stage-think__tool { color: var(--we2-alert); }
    .we2-stage-think__steps {
      display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 2px;
      list-style: none; margin: 0; padding: 0;
    }
    .we2-stage-think__seg {
      display: flex; align-items: center; justify-content: center; gap: 3px;
      padding: 3px 2px; border: 1px solid var(--we2-line-1);
      background: var(--we2-void); color: var(--we2-faint);
      font-family: var(--we2-font-code); font-size: 10px;
      min-width: 0; white-space: nowrap; overflow: hidden;
    }
    .we2-stage-think__seg[data-state="done"] {
      border-color: var(--we2-line-3); color: var(--we2-ok); background: var(--we2-base);
    }
    .we2-stage-think__seg[data-state="active"] {
      border-color: var(--we2-ueg); color: var(--we2-ink); background: var(--we2-press);
    }
    .we2-stage-think__seg[data-state="crit"] {
      border-color: var(--we2-alert); color: var(--we2-alert); background: var(--we2-alert-surface);
    }
    @media (max-width: 520px) {
      .we2-stage-optical { padding: var(--we2-s2) var(--we2-s3) 54px; }
      .we2-stage-vert { display: none; }
      .we2-stage-cam-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .we2-stage-think__steps { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
  `;
  doc.head.append(style);
}

/** Build the precision 550W Optical-TOF SVG (72 ticks, 4 quadrants, 8 iris blades). Shared by wall-app.js. */
export function buildOpticalEyeSvg(doc, { idPrefix = 'we2-eye' } = {}) {
  injectStageStyles(doc);
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'we2-eye we2-stage-eye-svg');
  svg.setAttribute('data-state', 'standby');
  svg.setAttribute('viewBox', '-230 -230 460 460');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '550W 精密光学传感单元');

  svg.innerHTML = `
    <circle class="eye-bezel-outer" r="214"/>
    <g class="eye-rot-outer" data-eye-rot-outer>
      <circle class="eye-hazard-ring" r="204"/>
      <path class="eye-bezel-arc" d="M -52 -208 A 214 214 0 0 1 52 -208"/>
      <path class="eye-bezel-arc" d="M 208 -52 A 214 214 0 0 1 208 52"/>
      <path class="eye-bezel-arc" d="M 52 208 A 214 214 0 0 1 -52 208"/>
      <path class="eye-bezel-arc" d="M -208 52 A 214 214 0 0 1 -208 -52"/>
      <g data-eye-ticks></g>
    </g>
    <g data-eye-degs></g>
    <circle class="eye-ring" r="172"/>
    <g class="eye-rot-tof" data-eye-rot-tof>
      <circle class="eye-tof" r="154"/>
      <circle class="eye-radar-sweep" r="154"/>
    </g>
    <circle class="eye-ring-fine" r="136"/>
    <circle class="eye-ring" r="120"/>
    <g class="eye-cross">
      <line x1="-194" y1="0" x2="-104" y2="0"/>
      <line x1="104" y1="0" x2="194" y2="0"/>
      <line x1="0" y1="-194" x2="0" y2="-104"/>
      <line x1="0" y1="104" x2="0" y2="194"/>
      <line x1="-142" y1="-142" x2="-112" y2="-112"/>
      <line x1="142" y1="-142" x2="112" y2="-112"/>
      <line x1="-142" y1="142" x2="-112" y2="112"/>
      <line x1="142" y1="142" x2="112" y2="112"/>
    </g>
    <g class="eye-bracket" data-eye-brackets>
      <path d="M -86 -108 L -108 -108 L -108 -86"/>
      <path d="M 86 -108 L 108 -108 L 108 -86"/>
      <path d="M -86 108 L -108 108 L -108 86"/>
      <path d="M 86 108 L 108 108 L 108 86"/>
    </g>
    <g data-eye-blades class="eye-blade eye-rot-blades"></g>
    <g data-eye-gaze-group>
      <circle class="eye-iris-ring" r="98"/>
      <circle class="eye-iris-core" r="78"/>
      <g class="eye-pupil-group" data-eye-pupil>
        <circle class="eye-pupil" r="36"/>
        <circle class="eye-reticle-center" r="18"/>
        <line class="eye-reticle-center" x1="-24" y1="0" x2="-10" y2="0"/>
        <line class="eye-reticle-center" x1="10" y1="0" x2="24" y2="0"/>
        <line class="eye-reticle-center" x1="0" y1="-24" x2="0" y2="-10"/>
        <line class="eye-reticle-center" x1="0" y1="10" x2="0" y2="24"/>
        <rect class="eye-lens" x="-24" y="-26" width="11" height="11"/>
      </g>
    </g>
    <text class="eye-micro" x="-166" y="-158" text-anchor="start">TOF-A</text>
    <text class="eye-micro" x="166" y="-158" text-anchor="end">f/1.4</text>
    <text class="eye-micro" x="-166" y="166" text-anchor="start">CAL-OK</text>
    <text class="eye-micro" x="166" y="166" text-anchor="end">Ø64MM</text>
  `;

  const ticksG = svg.querySelector('[data-eye-ticks]');
  for (let i = 0; i < 72; i += 1) {
    const a = (i / 72) * Math.PI * 2 - Math.PI / 2;
    const major = i % 6 === 0;
    const quad = i % 18 === 0;
    const r1 = quad ? 172 : major ? 178 : 184;
    const r2 = 194;
    const line = doc.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', (Math.cos(a) * r1).toFixed(2));
    line.setAttribute('y1', (Math.sin(a) * r1).toFixed(2));
    line.setAttribute('x2', (Math.cos(a) * r2).toFixed(2));
    line.setAttribute('y2', (Math.sin(a) * r2).toFixed(2));
    line.setAttribute('class', major ? 'eye-tick is-major' : 'eye-tick');
    ticksG.append(line);
  }

  const degsG = svg.querySelector('[data-eye-degs]');
  [
    ['000°', 0, -220],
    ['090°', 218, 0],
    ['180°', 0, 222],
    ['270°', -218, 0],
  ].forEach(([label, x, y]) => {
    const text = doc.createElementNS(SVG_NS, 'text');
    text.setAttribute('class', 'eye-deg');
    text.setAttribute('x', String(x));
    text.setAttribute('y', String(y));
    text.textContent = label;
    degsG.append(text);
  });

  const bladesG = svg.querySelector('[data-eye-blades]');
  for (let i = 0; i < 8; i += 1) {
    const a1 = (i / 8) * Math.PI * 2;
    const a2 = ((i + 1.35) / 8) * Math.PI * 2;
    const blade = doc.createElementNS(SVG_NS, 'line');
    blade.setAttribute('x1', (Math.cos(a1) * 98).toFixed(2));
    blade.setAttribute('y1', (Math.sin(a1) * 98).toFixed(2));
    blade.setAttribute('x2', (Math.cos(a2) * 120).toFixed(2));
    blade.setAttribute('y2', (Math.sin(a2) * 120).toFixed(2));
    bladesG.append(blade);
  }

  svg.dataset.idPrefix = idPrefix;
  return svg;
}
