/**
 * WE2 550W Unified Left-Wing Primary Stage Controller.
 *
 * Single-viewport zero-reload stage (zero overlapping floating cards):
 *  - `entity` (DEFAULT — 550W 3D): Persistent `.we2-stage-entity-layer` mounted once
 *    via `/we2-stage/moss-view.js` + `/we2-stage/moss-render.js` reveal worker:
 *      - Instant 0ms SOLID / WIRE / PULSE / ASSEM switching with cached 26k contours
 *      - Live overhead rail ('mount') toggle saving 51,632 tris & 6 draw calls
 *      - 6-camera preset matrix + RESET + live AZ/EL telemetry
 *      - 3D Digital Twin gestures (nod / shake / look_user / patrol / reset)
 *      - 18-emotion 5-family 3D lens resonance + OLED preset sync
 *      - Opt-in lazy webcam hand-gesture & single-frame capture (strict track.stop())
 *      - Offscreen `.is-offscreen` caching + BroadcastChannel GPU pause when inactive
 *  - `neural` (∞ NEURAL): Interactive WebGL2 ∞ GPU particle neural brain (`beam`/`aura`,
 *    orbit drag, zoom, synced to 6-stage thinking & memory fragments, Canvas2D fallback)
 *  - `optical` (OPTICAL): Precision 2D 550W Optical-TOF red-eye SVG + inline `CAD 剖扫`
 *    toggle mounting `vendor/we2/we2-wire.js` (`quantum550w`) with cutaway scan & pick
 */
import { digits } from '../vendor/we2/we2.js';
import { Wire } from '../vendor/we2/we2-wire.js';
import { catalogue, models } from '../vendor/we2/we2-wire-models.js';
import { createBootHologramWire } from './boot-hologram-wire.js';
import {
  createInfinityCameraState,
  disposeGpuRenderer,
  getInfinityStyle,
  prewarmInfinityGpu,
  renderInfinityGpu,
  setInfinityStyle,
  stepInfinityCamera,
} from './infinity-neural.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const STAGE_CHANNEL = 'we2-550w-stage';
const REVEAL_STORAGE_KEY = 'moss.we2.revealMode';
const RAIL_STORAGE_KEY = 'moss.we2.railHidden.v2';
const OLED_STORAGE_KEY = 'moss-fui.oled-preset';

export const STAGE_MODES = ['entity', 'neural', 'optical'];
export const REVEAL_MODES = ['solid', 'wire', 'pulse', 'assembly'];
export const OLED_PRESETS = ['mono-white', 'ssd-dual', 'ice-cyan', 'amber', 'phosphor-green', 'moss-red'];

export const CAMERAS = [
  { id: 'interview',   code: '01 MAIN',  zh: '01 主镜头', short: '主镜头', wire: { yaw: -25, pitch: -8, zoom: 1.0 } },
  { id: 'front',       code: '02 FRONT', zh: '02 正视',   short: '正视',   wire: { yaw: 0, pitch: 0, zoom: 1.15 } },
  { id: 'optics',      code: '03 LENS',  zh: '03 光瞳',   short: '光瞳',   wire: { yaw: -8, pitch: -4, zoom: 1.55 } },
  { id: 'instruments', code: '04 PANEL', zh: '04 仪器',   short: '仪器',   wire: { yaw: 24, pitch: -14, zoom: 1.35 } },
  { id: 'right',       code: '05 ARRAY', zh: '05 右翼',   short: '右翼',   wire: { yaw: 68, pitch: -6, zoom: 1.1 } },
  { id: 'whole',       code: '06 WHOLE', zh: '06 整机',   short: '整机',   wire: { yaw: -32, pitch: 18, zoom: 0.92 } },
];

const THINK_STAGES = [
  { id: 'perceive',   code: '01', zh: '感知', short: 'PERCEIVE' },
  { id: 'memory',     code: '02', zh: '记忆', short: 'MEMORY' },
  { id: 'route',      code: '03', zh: '路由', short: 'ROUTE' },
  { id: 'tools',      code: '04', zh: '工具', short: 'TOOLS' },
  { id: 'synthesize', code: '05', zh: '综合', short: 'SYNTH' },
  { id: 'affect',     code: '06', zh: '情感', short: 'AFFECT' },
];

const PHASE_PROFILES = {
  standby:   { eye: 'standby',  tag: 'STANDBY',  tagState: 'idle', rate: '0.0',   fov: '114.2', targets: '0' },
  listening: { eye: 'observe',  tag: 'LISTEN',   tagState: 'live', rate: '24.0',  fov: '86.4',  targets: '1' },
  thinking:  { eye: 'observe',  tag: 'THINK',    tagState: 'warn', rate: '48.0',  fov: '68.5',  targets: '2' },
  speaking:  { eye: 'observe',  tag: 'SPEAK',    tagState: 'ok',   rate: '30.0',  fov: '86.4',  targets: '1' },
  takeover:  { eye: 'takeover', tag: 'TAKEOVER', tagState: 'crit', rate: '120.0', fov: '42.0',  targets: '3' },
};

const SCENE_WIRE_HEX = {
  '550w': 0x7bc9e8,
  paris: 0x84c5e2,
  'earth-wall': 0x60dcf6,
  elevator: 0x6dc7e8,
  optical: 0x7ae6de,
};

const EMO_FAMILY_MAP = {
  calm: 'core', focused: 'core', analytical: 'core', whisper: 'core',
  warm: 'warmth', empathetic: 'warmth', encouraging: 'warmth', proud: 'warmth',
  happy: 'joy', amused: 'joy', playful: 'joy', sarcastic: 'joy',
  curious: 'wonder', surprised: 'wonder', awe: 'wonder',
  somber: 'gravity', alert: 'gravity', urgent: 'gravity',
};

const EMOTION_RESONANCE = {
  warmth:  { color: '#f5b938', tone: 'warn', zh: '温暖' },
  joy:     { color: '#46d99a', tone: 'ok',   zh: '喜悦' },
  wonder:  { color: '#5ad7f5', tone: 'live', zh: '惊奇' },
  gravity: { color: '#ff4f45', tone: 'crit', zh: '凝重' },
  core:    { color: '#7bc9e8', tone: 'live', zh: '核心' },
};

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

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const parseHexRgb = (color) => color.slice(1).match(/../g).map((h) => parseInt(h, 16));

function readStorage(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Private mode / blocked storage
  }
}

function normalizePhase(raw) {
  const p = String(raw || '').trim().toLowerCase();
  if (p === 'error' || p === 'alert' || p === 'critical' || p === 'takeover') return 'takeover';
  if (p === 'listening' || p === 'listen') return 'listening';
  if (p === 'thinking' || p === 'think') return 'thinking';
  if (p === 'speaking' || p === 'speak') return 'speaking';
  return 'standby';
}

function normalizeThinkPhase(raw) {
  const p = String(raw || '').trim().toLowerCase();
  if (p === 'synth') return 'synthesize';
  return THINK_STAGES.some((s) => s.id === p) ? p : 'perceive';
}

function mergeActiveTools(thinkingTools, liveOpsTools) {
  const byKey = new Map();
  const pushEntry = (raw, prefer) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      const name = raw.trim();
      if (!name) return;
      if (!byKey.has(name)) byKey.set(name, { name, label: name, status: '', ms: null });
      return;
    }
    if (typeof raw === 'object') {
      const name = String(raw.name || raw.id || raw.label || '').trim();
      const label = String(raw.label || raw.name || '').trim();
      if (!name && !label) return;
      const key = name || label;
      const prev = byKey.get(key) || {};
      const status = String(raw.status || prev.status || '').trim().toLowerCase();
      const ms = Number.isFinite(Number(raw.ms)) ? Math.round(Number(raw.ms)) : prev.ms ?? null;
      byKey.set(key, {
        name: name || prev.name || label,
        label: prefer || !prev.label ? (label || prev.label || name) : prev.label,
        status: status || prev.status || '',
        ms,
      });
    }
  };
  if (Array.isArray(thinkingTools)) thinkingTools.forEach((item) => pushEntry(item, false));
  if (Array.isArray(liveOpsTools)) liveOpsTools.forEach((item) => pushEntry(item, true));
  return [...byKey.values()];
}

function hasWebGlSupport(doc) {
  try {
    if (!globalThis.WebGLRenderingContext) return false;
    const probe = doc.createElement('canvas');
    return Boolean(probe.getContext('webgl2') || probe.getContext('webgl') || probe.getContext('experimental-webgl'));
  } catch {
    return false;
  }
}

function classifyHandGesture(points) {
  if (!Array.isArray(points) || points.length !== 21) return 'none';
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const wrist = points[0];
  const palm = dist(wrist, points[9]);
  if (palm < 0.025) return 'none';
  const reach = (joint, tip) => dist(wrist, points[tip]) / Math.max(0.001, dist(wrist, points[joint]));
  const indexReach = reach(6, 8);
  const middleReach = reach(10, 12);
  const ringReach = reach(14, 16);
  const pinkyReach = reach(18, 20);
  const indexExt = indexReach > 1.15;
  const middleExt = middleReach > 1.15;
  const ringExt = ringReach > 1.12;
  const pinkyExt = pinkyReach > 1.24 && pinkyReach >= ringReach * 0.85;
  const indexCurled = indexReach < 1.05;
  const middleCurled = middleReach < 1.05;
  const ringCurled = ringReach < 1.05;
  const pinkyCurled = pinkyReach < 1.08;
  const pinchDist = dist(points[4], points[8]) / palm;
  const openFingers4 = (indexExt ? 1 : 0) + (middleExt ? 1 : 0) + (ringExt ? 1 : 0) + (pinkyExt ? 1 : 0);

  if (indexExt && (points[6].y - points[8].y) / palm > 0.20 && middleCurled && ringCurled && pinkyCurled) return 'point';
  if (indexExt && middleExt && ringCurled && pinkyCurled && pinchDist > 0.36) return 'peace';
  if (indexExt && middleExt && ringExt && !pinkyExt && pinchDist > 0.36) return 'rail';
  if (pinchDist < 0.36 && openFingers4 >= 2) return 'pinch';
  if (indexCurled && middleCurled && ringCurled && pinkyCurled) return 'fist';
  if (indexExt && middleExt && ringExt && pinkyExt) return 'palm';
  return 'none';
}

function createLocalDigitalTwin({ getCanvas, isReduced, isFrozen }) {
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

function injectStageStyles(doc) {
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
      --we2-ink: var(--we2-ink);
      --we2-wire-accent: var(--we2-ueg);
      --we2-wire-section: var(--we2-ueg);
      opacity: 1;
      transition: opacity 280ms var(--we2-ease);
      z-index: 2;
      pointer-events: none;
    }
    .we2-stage-boot-wire[data-fade-out="true"] {
      opacity: 0;
      pointer-events: none;
    }
    .we2-stage-boot-wire[hidden] { display: none; }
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
    .we2-stage-gesture-hud {
      position: absolute; right: var(--we2-s2); bottom: var(--we2-s2);
      width: 144px; border: 1px solid var(--we2-line-3); background: var(--we2-base);
      display: flex; flex-direction: column;
    }
    .we2-stage-gesture-hud[hidden] { display: none; }
    .we2-stage-gesture-view {
      position: relative; width: 142px; height: 96px; overflow: hidden; background: var(--we2-void);
    }
    .we2-stage-gesture-view video {
      position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1);
    }
    .we2-stage-gesture-view canvas {
      position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;
    }
    .we2-stage-gesture-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      padding: 2px 4px; border-top: 1px solid var(--we2-line-2);
      font-family: var(--we2-font-code); font-size: 9px; color: var(--we2-dim);
    }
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

export function createStageController(rootEl, { onModeChange, onLog, onToast, onOpenViewer, onCameraCapture } = {}) {
  if (!rootEl) {
    const noop = () => {};
    return {
      setPhase: noop,
      setThinking: noop,
      setLiveOps: noop,
      setEmotionResonance: noop,
      setMemoryFragments: noop,
      setOledPreset: noop,
      setRevealMode: noop,
      setRailHidden: noop,
      setMode: noop,
      getMode: () => 'entity',
      setCamera: noop,
      cycleCamera: noop,
      prevCamera: noop,
      resetCamera: noop,
      setFrozen: noop,
      setScene: noop,
      triggerDigitalTwin: noop,
      setGestureEnabled: noop,
      captureCameraFrame: async () => null,
      getRevealMode: () => 'pulse',
      getRailHidden: () => false,
      getOledPreset: () => 'mono-white',
      getEmotionResonance: () => null,
      isGestureEnabled: () => false,
      getStatus: () => ({ mode: 'entity', ready: false }),
      destroy: noop,
    };
  }

  const doc = rootEl.ownerDocument;
  injectStageStyles(doc);
  const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const qs = new URLSearchParams(location.search);

  let mode = 'entity';
  let currentPhase = 'standby';
  let activeCamera = 'interview';
  let isFrozen = qs.get('paused') === '1' || doc.documentElement.dataset.frozen === 'true';
  let destroyed = false;

  const savedBootReveal = readStorage(REVEAL_STORAGE_KEY, 'pulse');
  let bootRevealMode = savedBootReveal === 'assembly' ? 'assembly' : 'pulse';
  let activeRevealMode = bootRevealMode;
  let activeRevealPhase = 'waiting';
  let activeLineSegments = 0;

  let railHidden = readStorage(RAIL_STORAGE_KEY, 'false') === 'true';
  let userExplicitRail = false;

  let activeSceneId = doc.documentElement.dataset.scene || '550w';
  let activeWireColor = SCENE_WIRE_HEX[activeSceneId] || SCENE_WIRE_HEX['550w'];

  const savedOled = readStorage(OLED_STORAGE_KEY, 'mono-white');
  let oledPreset = OLED_PRESETS.includes(savedOled) ? savedOled : 'mono-white';

  let emotionResonance = null;
  let lastResonanceTheme = '';
  let currentLiveOps = null;
  let lastLiveOpsSig = '';
  let localTwinSeq = 1;

  // Cognitive state for 6-stage strip + ∞ NEURAL
  let thinkingState = {
    active: false,
    phaseIdx: 0,
    isError: false,
    memoryHits: 0,
    label: 'STANDBY',
  };
  let memoryFragments = [];

  // Persistent Entity WebGL state (NEVER destroyed on mode switch!)
  let entityUnmount = null;
  let entityMounted = false;
  let entityCanvasTransferred = false;
  let entityObserver = null;
  let entityLoadTimer = 0;
  let entityEpoch = 0;
  let pendingCamera = null;
  let entityPoseText = 'AZ +0° · EL +0°';
  let lastOptics = { yaw: 0, pitch: 0, x: 0.445, y: 0.497, grip: null };
  let neuralPrewarmCancel = null;
  let openingLockOwned = false;
  let seamlessWaveInFlight = false;

  function setOpeningStartupLock(locked) {
    const mainEl = entityCanvas?.closest?.('main') || doc.querySelector('main');
    if (!mainEl) return;
    if (locked) {
      mainEl.setAttribute('data-opening', '');
      openingLockOwned = true;
    } else if (openingLockOwned) {
      mainEl.removeAttribute('data-opening');
      openingLockOwned = false;
    }
  }

  // Progressive real-GLB looping CAD boot wireframe (224KB exact silhouette -> 1:1 in-place handoff)
  let bootWireViewer = null;
  let bootWireFadeTimer = 0;
  let bootHandoffCompleted = false;
  let opticalRaf = 0;
  let opticalPointer = { active: false, nx: 0, ny: 0 };
  let opticalGaze = { x: 0, y: 0, tx: 0, ty: 0, nextShift: 0 };
  let opticalAngle = { outer: 0, tof: 0, lastTs: 0 };

  // BroadcastChannel to /we2-stage/moss-render.js worker
  let stageChannel = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      stageChannel = new BroadcastChannel(STAGE_CHANNEL);
    }
  } catch {
    stageChannel = null;
  }

  // Aux views (∞ NEURAL & OPTICAL + inline CAD 剖扫)
  let neuralRaf = 0;
  let neuralCanvas = null;
  let neuralStatusEl = null;
  const neuralCam = createInfinityCameraState({ yaw: 0.28, pitch: 0.26, zoom: 9.4 });
  let neuralDragging = false;
  let neuralHoveredId = null;
  let neuralHitTargets = [];
  let neuralStyle = getInfinityStyle();
  let neuralLastTs = 0;
  let neuralTimeSec = 0;

  let opticalEyeSvg = null;
  let tofRateEl = null;
  let tofFovEl = null;
  let tofTargetsEl = null;
  let opticalCadActive = false;
  let wireViewer = null;
  let wirePartEl = null;
  let wireScanActive = false;
  let wireBuildSpin = false;

  // Optional webcam & hand-gesture state
  let gestureActive = false;
  let gestureStream = null;
  let gestureLandmarker = null;
  let gestureRaf = 0;
  let gestureHold = { name: 'none', since: 0, fired: false };
  let gesturePalm = null;
  let gesturePinch = null;
  let gestureRail = null;
  let gestureVideoLastTime = -1;

  const digitalTwin = createLocalDigitalTwin({
    getCanvas: () => (mode === 'entity' && entityCanvas?.dataset.ready === 'true' ? entityCanvas : null),
    isReduced: () => reducedQuery.matches,
    isFrozen: () => isFrozen,
  });

  // ── Build persistent shell ──
  const shell = doc.createElement('div');
  shell.className = 'we2-stage-shell';
  shell.dataset.frozen = isFrozen ? 'true' : 'false';

  const topbar = doc.createElement('div');
  topbar.className = 'we2-stage-topbar';
  topbar.innerHTML = `
    <div class="we2-stage-topbar__id">
      <span class="we2-section__idx">01</span>
      <span class="we2-label">550W · STAGE</span>
      <span class="we2-tag" data-stage-tag data-state="idle">STANDBY</span>
    </div>
    <div class="we2-seg-group we2-stage-mode-group" role="group" aria-label="主视场模式">
      <button type="button" data-stage-mode="entity" aria-pressed="true">550W 3D</button>
      <button type="button" data-stage-mode="optical" aria-pressed="false">OPTICAL</button>
    </div>`;

  const viewport = doc.createElement('div');
  viewport.className = 'we2-stage-viewport we2-field we2-corners';

  // Persistent Entity Layer (stays mounted inside <main>, hidden offscreen when mode !== 'entity')
  const entityLayer = doc.createElement('div');
  entityLayer.className = 'we2-stage-entity-layer';
  entityLayer.innerHTML = `
    <div class="we2-stage-canvas-box">
      <div class="we2-ruler we2-stage-ruler-top" aria-hidden="true"></div>
      <div class="we2-ruler we2-stage-ruler-right" data-axis="y" aria-hidden="true"></div>
      <div class="we2-stage-vf" aria-hidden="true">
        <i></i><i></i><i></i><i></i>
        <svg class="we2-stage-chamber" data-stage-chamber data-phase="standby" viewBox="0 0 1200 760" preserveAspectRatio="xMidYMid slice" role="presentation">
          <defs>
            <pattern id="we2-chamber-grid" width="60" height="60" patternUnits="userSpaceOnUse">
              <path d="M 60 0 L 0 0 0 60" fill="none" stroke="currentColor" stroke-width="0.6" stroke-opacity="0.14"/>
              <path d="M -3 0 H 3 M 0 -3 V 3" fill="none" stroke="currentColor" stroke-width="0.8" stroke-opacity="0.28"/>
            </pattern>
          </defs>
          <rect x="0" y="0" width="1200" height="760" fill="url(#we2-chamber-grid)"/>
          <!-- Whisper-faint optical calibration hairline sweep -->
          <g class="we2-chamber-sweep">
            <line x1="0" y1="0" x2="1200" y2="0" stroke="currentColor" stroke-width="0.9" stroke-opacity="0.24" stroke-dasharray="10 6"/>
            <rect x="116" y="-2" width="4" height="4" fill="currentColor" fill-opacity="0.55" class="we2-chamber-wide"/>
            <rect x="1080" y="-2" width="4" height="4" fill="currentColor" fill-opacity="0.55" class="we2-chamber-wide"/>
          </g>
          <!-- Static Cardinal Axis Framing Marks (center left completely clear for 550W) -->
          <path d="M 274 360 H 332 M 868 360 H 926 M 600 34 V 88 M 600 632 V 686" stroke="currentColor" stroke-width="1" stroke-opacity="0.26"/>
          <!-- Outer Counter-Clockwise / Clockwise Rotating Precision Optical Vernier Rings -->
          <g class="we2-chamber-ring-cw">
            <circle cx="600" cy="360" r="326" fill="none" stroke="currentColor" stroke-width="1" stroke-opacity="0.19" stroke-dasharray="28 10 4 10"/>
            <circle cx="600" cy="360" r="338" fill="none" stroke="currentColor" stroke-width="0.7" stroke-opacity="0.14" stroke-dasharray="1 14"/>
            <path d="M 588 34 A 326 326 0 0 1 612 34 M 926 348 A 326 326 0 0 1 926 372 M 612 686 A 326 326 0 0 1 588 686 M 274 372 A 326 326 0 0 1 274 348" fill="none" stroke="currentColor" stroke-width="1.8" stroke-opacity="0.46"/>
            <polygon points="600,26 596,19 604,19" fill="var(--we2-eye)" fill-opacity="0.75"/>
            <rect x="929" y="358" width="4" height="4" fill="currentColor" fill-opacity="0.65"/>
          </g>
          <g class="we2-chamber-ring-ccw">
            <circle cx="600" cy="360" r="248" fill="none" stroke="currentColor" stroke-width="0.95" stroke-opacity="0.22" stroke-dasharray="4 6"/>
            <path d="M 556 116 A 248 248 0 0 1 644 116 M 644 604 A 248 248 0 0 1 556 604" fill="none" stroke="currentColor" stroke-width="1.4" stroke-opacity="0.38"/>
            <path d="M 424 184 L 434 194 M 776 184 L 766 194 M 424 536 L 434 526 M 776 536 L 766 526" stroke="currentColor" stroke-width="1.1" stroke-opacity="0.36"/>
          </g>
          <!-- Staggered Outer Grid-Intersection Calibration Sensors (strictly outside hero silhouette) -->
          <g class="we2-chamber-nodes">
            <g class="we2-chamber-node" style="--d:0s" transform="translate(240 180)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="currentColor"/></g>
            <g class="we2-chamber-node" style="--d:1.6s" transform="translate(960 180)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="currentColor"/></g>
            <g class="we2-chamber-node" style="--d:3.2s" transform="translate(300 540)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="currentColor"/></g>
            <g class="we2-chamber-node" style="--d:4.8s" transform="translate(900 540)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="currentColor"/></g>
            <g class="we2-chamber-node we2-chamber-wide" style="--d:0.8s" transform="translate(180 360)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="var(--we2-eye)"/></g>
            <g class="we2-chamber-node we2-chamber-wide" style="--d:2.4s" transform="translate(1020 360)"><path d="M -5 0 H 5 M 0 -5 V 5" stroke="currentColor" stroke-width="1"/><rect x="-1.5" y="-1.5" width="3" height="3" fill="currentColor"/></g>
            <g class="we2-chamber-node" style="--d:4.0s" transform="translate(420 120)"><path d="M -4 0 H 4 M 0 -4 V 4" stroke="currentColor" stroke-width="1"/></g>
            <g class="we2-chamber-node" style="--d:5.6s" transform="translate(780 600)"><path d="M -4 0 H 4 M 0 -4 V 4" stroke="currentColor" stroke-width="1"/></g>
          </g>
          <!-- Left & Right Elevation Scale Hairlines (Cinema Widescreen) -->
          <g class="we2-chamber-wide">
            <path d="M 110 150 V 570 M 110 150 H 124 M 110 255 H 120 M 110 360 H 128 M 110 465 H 120 M 110 570 H 124" fill="none" stroke="currentColor" stroke-width="0.9" stroke-opacity="0.22"/>
            <path d="M 1090 150 V 570 M 1090 150 H 1076 M 1090 255 H 1080 M 1090 360 H 1072 M 1090 465 H 1080 M 1090 570 H 1076" fill="none" stroke="currentColor" stroke-width="0.9" stroke-opacity="0.22"/>
            <g fill="currentColor" fill-opacity="0.34" font-family="JetBrains Mono, monospace" font-size="9" letter-spacing="1.4">
              <text x="600" y="26" text-anchor="middle">000° · UEG OPTICAL CALIBRATION BAY</text>
              <text x="132" y="153">+30°</text>
              <text x="132" y="363">00°</text>
              <text x="132" y="573">-30°</text>
              <text x="1068" y="153" text-anchor="end">EL +30°</text>
              <text x="1068" y="363" text-anchor="end">HORIZON</text>
              <text x="1068" y="573" text-anchor="end">EL -30°</text>
              <text x="110" y="616">BSC-IQC // 550W QUANTUM CORE · BAY-01</text>
              <text x="1090" y="616" text-anchor="end">OPT-TOF · NOMINAL LOCK</text>
            </g>
          </g>
        </svg>
      </div>
      <span class="we2-vert we2-stage-vmark" aria-hidden="true">五五零瓦 · 光学主视场</span>
      <div class="we2-stage-gimbal-hud" data-gimbal-hud aria-hidden="true">
        <span>OPT-TOF</span>
        <span>AZ <b data-gimbal-az>+0°</b></span>
        <span>EL <b data-gimbal-el>+0°</b></span>
        <span data-gimbal-cam>MAIN</span>
      </div>
      <canvas class="we2-stage-canvas" data-entity-canvas data-boot-hidden="true" aria-label="550W WebGL 实机三维视景"></canvas>
      <canvas class="we2-stage-boot-wire" data-boot-wire-canvas aria-label="550W 全息线框渐进构建预览"></canvas>
      <div class="we2-stage-wire-hud">
        <span class="we2-stage-hud-left">
          <span data-entity-badge>550W · HOLOGRAM</span>
          <span class="we2-stage-emo-chip" data-stage-emotion hidden></span>
        </span>
        <span data-entity-pose>线框构建中 · 后台装载 550W 实体…</span>
      </div>
      <div class="camera-overlay" aria-hidden="true" hidden>
        <span class="check-indicator" hidden>机构自检</span>
        <span>AZ <b data-angle="yaw">0°</b></span>
        <span>EL <b data-angle="pitch">0°</b></span>
      </div>
      <div class="we2-stage-entity-load" data-entity-loading>
        <span id="model-load-stage" role="status">载入 550W 三维模型</span>
        <progress class="model-load-meter" aria-labelledby="model-load-stage"></progress>
        <output class="model-load-reading" aria-hidden="true" hidden></output>
      </div>
      <div class="we2-stage-gesture-hud" data-gesture-hud hidden>
        <div class="we2-stage-gesture-view">
          <video data-gesture-video muted playsinline></video>
          <canvas data-gesture-canvas width="142" height="96"></canvas>
        </div>
        <div class="we2-stage-gesture-foot">
          <span data-gesture-status>手势待命</span>
          <button type="button" class="we2-key" data-gesture-stop style="min-height:18px;padding:0 4px;font-size:9px">关闭</button>
        </div>
      </div>
      <div class="we2-stage-fallback" data-entity-fallback hidden>
        <span class="we2-code-badge" data-tone="signal">550W 3D · 降级待命</span>
        <p class="we2-stage-fallback__msg" data-entity-fallback-msg></p>
        <div class="we2-keys">
          <button type="button" class="we2-key" data-tone="focus" data-entity-retry>重试载入 3D</button>
          <button type="button" class="we2-key" data-fallback-mode="neural">切换 ∞ NEURAL</button>
          <button type="button" class="we2-key" data-fallback-mode="optical">切回 OPTICAL</button>
        </div>
      </div>
    </div>
    <div class="we2-stage-subbar">
      <div class="we2-stage-subbar-row">
        <div class="we2-keys" data-joined role="group" aria-label="三维线框实景模式">
          <button type="button" class="we2-key" data-reveal-btn="solid" aria-pressed="false" title="PBR 实机实体模式">SOLID</button>
          <button type="button" class="we2-key" data-reveal-btn="wire" aria-pressed="false" title="26k 真实关节 CAD 线框">WIRE</button>
          <button type="button" class="we2-key" data-reveal-btn="pulse" aria-pressed="false" title="镜头脉冲线框→实体扫描">PULSE</button>
          <button type="button" class="we2-key" data-reveal-btn="assembly" aria-pressed="false" title="4 段序列上电装配动画">ASSEM</button>
        </div>
        <div class="we2-keys" data-joined>
          <button type="button" class="we2-key" data-rail-btn aria-pressed="true" title="切换顶部顶座显隐（默认完整显示；隐藏可省 51,632 面与 6 Draw Calls）">RAIL</button>
          <button type="button" class="we2-key" data-gesture-btn aria-pressed="false" title="开启本地摄像头手势控机">手势</button>
          <button type="button" class="we2-key" data-cam-reset title="复位主镜头">RESET</button>
        </div>
      </div>
      <div class="we2-stage-cam-grid" role="group" aria-label="6 机位视角矩阵">
        ${CAMERAS.map((c) => `<button type="button" class="we2-key" data-cam-id="${c.id}" aria-pressed="${String(c.id === activeCamera)}" title="${c.zh}">${c.short}</button>`).join('')}
      </div>
    </div>`;

  // Hidden panel anchors required by overlay-travel.js ResizeObserver inside moss-view.js
  for (const shimId of ['dialogue', 'lore-panel', 'tools-panel']) {
    if (!doc.getElementById(shimId)) {
      const shim = doc.createElement('div');
      shim.id = shimId;
      shim.hidden = true;
      shim.setAttribute('aria-hidden', 'true');
      entityLayer.append(shim);
    }
  }

  // Auxiliary layer for ∞ NEURAL and OPTICAL (+ inline CAD 剖扫)
  const auxLayer = doc.createElement('div');
  auxLayer.className = 'we2-stage-aux-layer';
  auxLayer.hidden = true;

  viewport.append(entityLayer, auxLayer);

  const thinkBar = doc.createElement('div');
  thinkBar.className = 'we2-stage-think';
  thinkBar.dataset.running = 'false';
  thinkBar.dataset.active = 'false';
  thinkBar.dataset.error = 'false';
  thinkBar.innerHTML = `
    <div class="we2-stage-think__head">
      <span class="we2-stage-think__label" data-think-meta>认知链路 · 待命 IDLE</span>
      <span class="we2-stage-think__tool" data-think-tool>NO ACTIVE TOOLS</span>
    </div>
    <ol class="we2-stage-think__steps" aria-label="6阶段思考进度">
      ${THINK_STAGES.map((s) => `<li class="we2-stage-think__seg" data-think-step="${s.id}" data-state="idle"><span>${s.code}</span><span>${s.zh}</span></li>`).join('')}
    </ol>`;

  shell.append(topbar, viewport, thinkBar);
  rootEl.replaceChildren(shell);

  // Cached DOM references
  const stageTagEl = topbar.querySelector('[data-stage-tag]');
  const modeBtns = [...topbar.querySelectorAll('[data-stage-mode]')];
  let entityCanvas = entityLayer.querySelector('[data-entity-canvas]');
  const bootWireCanvas = entityLayer.querySelector('[data-boot-wire-canvas]');
  const entityBadgeEl = entityLayer.querySelector('[data-entity-badge]');
  const emotionChipEl = entityLayer.querySelector('[data-stage-emotion]');
  const entityPoseEl = entityLayer.querySelector('[data-entity-pose]');
  const gimbalAzEl = entityLayer.querySelector('[data-gimbal-az]');
  const gimbalElEl = entityLayer.querySelector('[data-gimbal-el]');
  const gimbalCamEl = entityLayer.querySelector('[data-gimbal-cam]');
  const srcYawEl = entityLayer.querySelector('[data-angle="yaw"]');
  const srcPitchEl = entityLayer.querySelector('[data-angle="pitch"]');
  let gimbalObserver = null;
  if (srcYawEl && srcPitchEl && (gimbalAzEl || gimbalElEl) && typeof MutationObserver === 'function') {
    const syncGimbal = () => {
      if (gimbalAzEl) gimbalAzEl.textContent = srcYawEl.textContent || '+0°';
      if (gimbalElEl) gimbalElEl.textContent = srcPitchEl.textContent || '+0°';
    };
    gimbalObserver = new MutationObserver(syncGimbal);
    gimbalObserver.observe(srcYawEl, { childList: true, characterData: true, subtree: true });
    gimbalObserver.observe(srcPitchEl, { childList: true, characterData: true, subtree: true });
  }
  const entityLoadEl = entityLayer.querySelector('[data-entity-loading]');
  const entityFallbackEl = entityLayer.querySelector('[data-entity-fallback]');
  const entityFallbackMsgEl = entityLayer.querySelector('[data-entity-fallback-msg]');
  const entityRetryBtn = entityLayer.querySelector('[data-entity-retry]');
  const revealBtns = [...entityLayer.querySelectorAll('[data-reveal-btn]')];
  const railBtn = entityLayer.querySelector('[data-rail-btn]');
  const gestureBtn = entityLayer.querySelector('[data-gesture-btn]');
  const gestureHudEl = entityLayer.querySelector('[data-gesture-hud]');
  const gestureVideoEl = entityLayer.querySelector('[data-gesture-video]');
  const gestureCanvasEl = entityLayer.querySelector('[data-gesture-canvas]');
  const gestureStatusEl = entityLayer.querySelector('[data-gesture-status]');
  const gestureStopBtn = entityLayer.querySelector('[data-gesture-stop]');
  const camButtons = [...entityLayer.querySelectorAll('[data-cam-id]')];
  const camResetBtn = entityLayer.querySelector('[data-cam-reset]');

  const thinkMetaEl = thinkBar.querySelector('[data-think-meta]');
  const thinkToolEl = thinkBar.querySelector('[data-think-tool]');
  const thinkStepEls = new Map(
    [...thinkBar.querySelectorAll('[data-think-step]')].map((el) => [el.dataset.thinkStep, el]),
  );

  function logStage(text, level = 'info') {
    onLog?.({ time: Date.now(), source: 'STAGE', text, level });
  }

  function postWorkerCommand(payload) {
    if (!stageChannel) return;
    try {
      stageChannel.postMessage(payload);
    } catch {
      // Ignore closed channel
    }
  }

  function effectiveRailHiddenForCamera(camId) {
    if (userExplicitRail) return railHidden;
    return camId === 'whole' ? false : railHidden;
  }

  function syncRevealButtonsUI() {
    const highlighted = activeRevealPhase === 'solid' ? 'solid' : activeRevealMode;
    revealBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.revealBtn === highlighted));
    });
    if (entityBadgeEl) {
      if (activeRevealMode === 'wire' && activeRevealPhase !== 'solid') {
        const segK = activeLineSegments > 0 ? ` ${Math.round(activeLineSegments / 1000)}K` : '';
        entityBadgeEl.textContent = `550W · WIRE${segK}`;
      } else if (activeRevealPhase === 'sweep') {
        entityBadgeEl.textContent = `550W · ${activeRevealMode === 'assembly' ? 'ASSEM' : 'PULSE'}`;
      } else if (activeRevealPhase === 'wireframe') {
        entityBadgeEl.textContent = `550W · ${activeRevealMode.toUpperCase()}`;
      } else {
        entityBadgeEl.textContent = '550W · SOLID';
      }
    }
    if (railBtn) {
      const shown = !effectiveRailHiddenForCamera(activeCamera);
      railBtn.setAttribute('aria-pressed', String(shown));
    }
  }

  function syncWorkerInitialConfig() {
    postWorkerCommand({ type: 'we2-wire-color', color: activeWireColor });
    postWorkerCommand({
      type: 'we2-rail',
      hidden: effectiveRailHiddenForCamera(activeCamera),
      explicit: userExplicitRail,
    });
    const shouldHold = Boolean(bootWireViewer && !bootHandoffCompleted);
    postWorkerCommand({
      type: 'we2-reveal',
      mode: activeRevealMode,
      color: activeWireColor,
      forceSoftware: false,
      hold: shouldHold,
    });
    postWorkerCommand({
      type: 'we2-pause',
      paused: mode !== 'entity' || isFrozen,
    });
  }

  if (stageChannel) {
    stageChannel.onmessage = ({ data }) => {
      if (destroyed || !data || typeof data !== 'object') return;
      if (data.type === 'we2-worker-hello') {
        syncWorkerInitialConfig();
      } else if (data.type === 'we2-reveal-state') {
        activeRevealPhase = String(data.phase || 'solid');
        if (REVEAL_MODES.includes(data.mode)) activeRevealMode = data.mode;
        if (Number.isFinite(Number(data.lineSegments))) activeLineSegments = Number(data.lineSegments);
        if (typeof data.railHidden === 'boolean' && userExplicitRail) {
          railHidden = data.railHidden;
        }
        // Drive 1:1 synchronized radial cutout on bootWireViewer during seamless boot shockwave!
        if (seamlessWaveInFlight && bootWireViewer) {
          const prog = activeRevealPhase === 'solid' ? 1 : Number(data.progress || 0);
          bootWireViewer.setRevealCutout(prog, { x: lastOptics.x, y: lastOptics.y });
          if (activeRevealPhase === 'solid' || prog >= 0.995) {
            seamlessWaveInFlight = false;
            if (bootWireCanvas) bootWireCanvas.dataset.fadeOut = 'true';
            if (bootWireFadeTimer) clearTimeout(bootWireFadeTimer);
            bootWireFadeTimer = setTimeout(() => {
              bootWireFadeTimer = 0;
              stopBootWirePreview();
              setOpeningStartupLock(false); // Wake 550W solid entity with its living self-check head turn!
            }, 260);
          }
        } else if (activeRevealPhase === 'solid' && openingLockOwned) {
          setOpeningStartupLock(false);
        }
        syncRevealButtonsUI();
      }
    };
  }

  function applyPhaseToOptical() {
    const prof = PHASE_PROFILES[currentPhase] || PHASE_PROFILES.standby;
    if (stageTagEl) {
      stageTagEl.dataset.state = prof.tagState;
      stageTagEl.textContent = prof.tag;
    }
    if (opticalEyeSvg) opticalEyeSvg.dataset.state = prof.eye;
    if (tofRateEl) digits(tofRateEl, prof.rate);
    if (tofFovEl) digits(tofFovEl, prof.fov);
    if (tofTargetsEl) digits(tofTargetsEl, prof.targets);
  }

  function computeOpsSignalLevel() {
    const ops = currentLiveOps;
    if (!ops || typeof ops !== 'object') return currentPhase === 'thinking' ? 0.28 : 0;
    const tools = Array.isArray(ops.active_tools) ? ops.active_tools : [];
    const runningCount = tools.filter((item) => item?.status === 'running').length;
    if (runningCount >= 2) return 0.78;
    if (runningCount === 1) return 0.62;
    if (ops.failover && (ops.failover.to || ops.failover.from)) return 0.72;
    if (tools.length > 0) return 0.36;
    return currentPhase === 'thinking' ? 0.28 : 0;
  }

  function dispatchEntitySignal(phaseName) {
    if (mode !== 'entity' || !entityCanvas || entityCanvas.dataset.ready !== 'true') return;
    const map = { standby: 'standby', listening: 'listen', thinking: 'think', speaking: 'speak', takeover: 'think' };
    const opsLevel = computeOpsSignalLevel();
    const hasOps = opsLevel > 0;
    const effectivePhase = (map[phaseName] === 'standby' && hasOps) ? 'think' : (map[phaseName] || 'standby');
    entityCanvas.dispatchEvent(new CustomEvent('moss-signal', {
      detail: {
        phase: effectivePhase,
        source: hasOps ? 'ops' : 'idle',
        bins: new Uint8Array(0),
        sampleRate: 48000,
        dbfs: hasOps ? 20 * Math.log10(Math.max(0.00001, opsLevel * 0.22)) : -100,
        level: opsLevel,
        emotion: emotionResonance
          ? {
              id: emotionResonance.id,
              family: emotionResonance.family,
              intensity: emotionResonance.intensity,
              color: emotionResonance.color,
            }
          : null,
      },
    }));
  }

  function clearEntityTimer() {
    if (entityLoadTimer) {
      clearTimeout(entityLoadTimer);
      entityLoadTimer = 0;
    }
  }

  function stopBootWirePreview() {
    if (bootWireFadeTimer) {
      clearTimeout(bootWireFadeTimer);
      bootWireFadeTimer = 0;
    }
    if (bootWireViewer) {
      try { bootWireViewer.destroy(); } catch { /* ignore */ }
      bootWireViewer = null;
    }
    if (bootWireCanvas) {
      bootWireCanvas.hidden = true;
      bootWireCanvas.dataset.fadeOut = 'false';
    }
  }

  function startBootWirePreview() {
    stopBootWirePreview();
    bootHandoffCompleted = false;
    if (!bootWireCanvas || destroyed) return;
    bootWireCanvas.hidden = false;
    bootWireCanvas.dataset.fadeOut = 'false';
    if (entityCanvas) entityCanvas.dataset.bootHidden = 'true';
    try {
      bootWireViewer = createBootHologramWire(bootWireCanvas, {
        frozen: isFrozen,
        reduced: reducedQuery.matches,
      });
      if (entityBadgeEl) entityBadgeEl.textContent = '550W · HOLO DRAFT';
      if (entityPoseEl) entityPoseEl.textContent = 'CAD 线框 · 后台装载 550W';
    } catch {
      stopBootWirePreview();
      if (entityCanvas) entityCanvas.dataset.bootHidden = 'false';
    }
  }

  function performBootHandoff() {
    if (destroyed || bootHandoffCompleted) return;
    bootHandoffCompleted = true;
    const useSeamlessWave = Boolean(bootWireViewer && bootRevealMode === 'pulse' && !reducedQuery.matches && !isFrozen);
    if (entityCanvas) entityCanvas.dataset.bootHidden = 'false';

    if (useSeamlessWave) {
      // Keep pixel-aligned CAD wireframe ON TOP while worker solid expands inside the exact same radial shockwave!
      seamlessWaveInFlight = true;
      bootWireViewer.setRevealCutout(0, { x: lastOptics.x, y: lastOptics.y });
      postWorkerCommand({
        type: 'we2-boot-handoff',
        mode: 'pulse',
        color: activeWireColor,
        forceSoftware: false,
        seamlessBoot: true,
      });
      // Safety fallback in case software renderer jumps directly to solid
      if (bootWireFadeTimer) clearTimeout(bootWireFadeTimer);
      bootWireFadeTimer = setTimeout(() => {
        if (!seamlessWaveInFlight) return;
        seamlessWaveInFlight = false;
        if (bootWireCanvas) bootWireCanvas.dataset.fadeOut = 'true';
        setTimeout(() => {
          stopBootWirePreview();
          setOpeningStartupLock(false);
        }, 280);
      }, 3600);
      return;
    }

    if (bootWireCanvas && !bootWireCanvas.hidden) {
      bootWireCanvas.dataset.fadeOut = 'true';
    }
    postWorkerCommand({
      type: 'we2-boot-handoff',
      mode: bootRevealMode,
      color: activeWireColor,
      forceSoftware: false,
      seamlessBoot: false,
    });
    if (bootWireFadeTimer) clearTimeout(bootWireFadeTimer);
    bootWireFadeTimer = setTimeout(() => {
      bootWireFadeTimer = 0;
      stopBootWirePreview();
      setOpeningStartupLock(false);
    }, 420);
  }

  function scheduleBootHandoffWhenReady() {
    if (destroyed || bootHandoffCompleted) return;
    if (!bootWireViewer || reducedQuery.matches || isFrozen) {
      performBootHandoff();
      return;
    }
    bootWireViewer.requestHandoff(() => performBootHandoff());
  }

  function showEntityFallback(reasonText) {
    stopBootWirePreview();
    if (entityCanvas) entityCanvas.dataset.bootHidden = 'false';
    if (entityLoadEl) entityLoadEl.hidden = true;
    if (entityFallbackMsgEl) entityFallbackMsgEl.textContent = reasonText;
    if (entityFallbackEl) entityFallbackEl.hidden = false;
  }

  function hideEntityFallback() {
    if (entityFallbackEl) entityFallbackEl.hidden = true;
  }

  function onEntityOptics(ev) {
    const o = ev.detail;
    if (!o) return;
    lastOptics = {
      yaw: typeof o.yaw === 'number' ? o.yaw : lastOptics.yaw,
      pitch: typeof o.pitch === 'number' ? o.pitch : lastOptics.pitch,
      x: typeof o.x === 'number' ? o.x : lastOptics.x,
      y: typeof o.y === 'number' ? o.y : lastOptics.y,
      grip: o.grip !== undefined ? o.grip : lastOptics.grip,
    };
    if (o.modelReveal?.phase) {
      activeRevealPhase = o.modelReveal.phase;
      syncRevealButtonsUI();
      if (o.modelReveal.phaseOnly) return;
    }
    const yaw = Math.round((((o.yaw + 180) % 360) + 360) % 360 - 180);
    const pitch = Math.round(o.pitch);
    entityPoseText = `AZ ${yaw >= 0 ? '+' : ''}${yaw}° · EL ${pitch >= 0 ? '+' : ''}${pitch}°`;
    if (entityPoseEl) entityPoseEl.textContent = entityPoseText;
  }

  function resetEntityCanvasIfTransferred() {
    if (!entityCanvas) return;
    if (entityCanvasTransferred) {
      entityCanvas.removeEventListener('moss-optics', onEntityOptics);
      const fresh = entityCanvas.cloneNode(false);
      delete fresh.dataset.error;
      delete fresh.dataset.ready;
      entityCanvas.replaceWith(fresh);
      entityCanvas = fresh;
      entityCanvasTransferred = false;
    } else {
      delete entityCanvas.dataset.error;
      delete entityCanvas.dataset.ready;
    }
  }

  function cancelNeuralPrewarm() {
    if (neuralPrewarmCancel) {
      neuralPrewarmCancel();
      neuralPrewarmCancel = null;
    }
  }

  function scheduleNeuralPrewarm() {
    if (destroyed || neuralPrewarmCancel) return;
    const run = () => {
      neuralPrewarmCancel = null;
      if (destroyed) return;
      prewarmInfinityGpu('we2-neural-stage', doc);
    };
    if (typeof requestIdleCallback === 'function') {
      const handle = requestIdleCallback(run, { timeout: 800 });
      neuralPrewarmCancel = () => cancelIdleCallback(handle);
    } else {
      const handle = setTimeout(run, 150);
      neuralPrewarmCancel = () => clearTimeout(handle);
    }
  }

  function mountMossViewWithRoleGuard(mountFn, canvasEl) {
    const isAdmin = doc.body?.dataset?.authRole === 'CS';
    const NativeEventSource = globalThis.EventSource;
    if (isAdmin || typeof NativeEventSource !== 'function') {
      return mountFn(canvasEl);
    }
    // Prevent locked moss-view.js from opening CS-only /api/runtime-log/stream in C-role or pre-auth boot.
    function GuardedEventSource(url, init) {
      if (String(url || '').includes('/api/runtime-log/stream')) {
        return {
          url: String(url || ''),
          readyState: 2,
          onmessage: null,
          onerror: null,
          onopen: null,
          close() {},
          addEventListener() {},
          removeEventListener() {},
        };
      }
      return new NativeEventSource(url, init);
    }
    GuardedEventSource.CONNECTING = NativeEventSource.CONNECTING;
    GuardedEventSource.OPEN = NativeEventSource.OPEN;
    GuardedEventSource.CLOSED = NativeEventSource.CLOSED;
    globalThis.EventSource = GuardedEventSource;
    try {
      return mountFn(canvasEl);
    } finally {
      globalThis.EventSource = NativeEventSource;
    }
  }

  function mountEntityOnce() {
    if (entityMounted || destroyed) return;
    hideEntityFallback();

    if (!hasWebGlSupport(doc)) {
      logStage('550W 3D unavailable: WebGL unsupported', 'warn');
      showEntityFallback('当前浏览器环境不支持 WebGL 硬件渲染，可切换 ∞ NEURAL 或 OPTICAL。');
      return;
    }

    entityMounted = true;
    const myEpoch = ++entityEpoch;
    if (entityUnmount) {
      try { entityUnmount(); } catch { /* ignore */ }
      entityUnmount = null;
    }
    entityObserver?.disconnect();
    entityObserver = null;
    resetEntityCanvasIfTransferred();

    if (entityLoadEl) entityLoadEl.hidden = false;
    setOpeningStartupLock(true); // Hold 550W dead-still at AZ 0° EL 0° until wireframe->solid completes!
    startBootWirePreview();
    pendingCamera = activeCamera === 'interview' ? null : activeCamera;

    const applyPendingCamera = () => {
      if (!entityCanvas || entityCanvas.dataset.ready !== 'true' || !pendingCamera) return;
      const targetCam = pendingCamera;
      pendingCamera = null;
      entityCanvas.dispatchEvent(new CustomEvent('moss-view-preset', { detail: targetCam }));
    };

    entityCanvas.removeEventListener('moss-optics', onEntityOptics);
    entityCanvas.addEventListener('moss-optics', onEntityOptics);

    entityObserver = new MutationObserver(() => {
      if (myEpoch !== entityEpoch || !entityCanvas) return;
      if (entityCanvas.dataset.error) {
        clearEntityTimer();
        entityMounted = false;
        logStage(`550W 3D render error: ${entityCanvas.dataset.error}`, 'warn');
        showEntityFallback('550W WebGL 实机渲染初始化失败，可重试或切换 ∞ NEURAL / OPTICAL。');
      } else if (entityCanvas.dataset.ready === 'true') {
        clearEntityTimer();
        if (entityLoadEl) entityLoadEl.hidden = true;
        hideEntityFallback();
        if (entityPoseEl) entityPoseEl.textContent = entityPoseText;
        applyPendingCamera();
        dispatchEntitySignal(currentPhase);
        syncWorkerInitialConfig();
        scheduleBootHandoffWhenReady();
        if (currentLiveOps?.hardware_frame) digitalTwin.update(currentLiveOps.hardware_frame);
        scheduleNeuralPrewarm();
        logStage('550W 3D entity ready (zero-reload cached)', 'ok');
      }
    });
    entityObserver.observe(entityCanvas, { attributes: true, attributeFilter: ['data-ready', 'data-error'] });

    clearEntityTimer();
    entityLoadTimer = setTimeout(() => {
      entityLoadTimer = 0;
      if (myEpoch !== entityEpoch || destroyed) return;
      if (entityCanvas?.dataset?.ready !== 'true') {
        entityMounted = false;
        logStage('550W 3D load timeout (offline or sim)', 'warn');
        showEntityFallback('550W WebGL 实机资产加载超时（可能处于离线演练或后端未启动），可切换 ∞ NEURAL 或 OPTICAL。');
      }
    }, 28000);

    import('/we2-stage/moss-view.js?entry=fui-we2&lifecycle=1')
      .catch(() => import('/conversation-assets/moss-view.js?entry=fui-we2&lifecycle=1'))
      .then(({ mountMossView }) => {
        if (myEpoch !== entityEpoch || destroyed || !entityCanvas) return;
        entityCanvasTransferred = true;
        entityUnmount = mountMossViewWithRoleGuard(mountMossView, entityCanvas);
      })
      .catch(() => {
        if (myEpoch !== entityEpoch || destroyed) return;
        clearEntityTimer();
        entityMounted = false;
        logStage('550W 3D unavailable: backend offline', 'warn');
        showEntityFallback('未检测到在线 /we2-stage/moss-view.js（离线演练或后端未挂载），可切换 ∞ NEURAL 或 OPTICAL。');
      });
  }

  function destroyEntityOnTeardown() {
    entityEpoch += 1;
    clearEntityTimer();
    entityObserver?.disconnect();
    entityObserver = null;
    gimbalObserver?.disconnect();
    gimbalObserver = null;
    if (entityUnmount) {
      try { entityUnmount(); } catch { /* ignore */ }
      entityUnmount = null;
    }
    entityMounted = false;
  }

  // ── ∞ NEURAL Mode (WebGL2 GPU + Canvas2D fallback) ──
  function stopNeuralLoop() {
    if (neuralRaf) {
      cancelAnimationFrame(neuralRaf);
      neuralRaf = 0;
    }
    neuralLastTs = 0;
    neuralCanvas = null;
    neuralStatusEl = null;
  }

  function drawNeuralFrame(ts) {
    if (destroyed || mode !== 'neural' || !neuralCanvas) {
      neuralRaf = 0;
      return;
    }
    const rect = neuralCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.min(2048, Math.round(w * dpr));
    const ph = Math.min(2048, Math.round(h * dpr));
    if (neuralCanvas.width !== pw || neuralCanvas.height !== ph) {
      neuralCanvas.width = pw;
      neuralCanvas.height = ph;
    }
    const dt = neuralLastTs ? clamp((ts - neuralLastTs) / 1000, 0, 0.1) : 0.016;
    neuralLastTs = ts;
    const frozenOrReduced = isFrozen || reducedQuery.matches;
    const camStep = stepInfinityCamera(neuralCam, {
      dt,
      phase: currentPhase,
      thinkingActive: thinkingState.active,
      dragging: neuralDragging,
      nowMs: ts,
      frozen: frozenOrReduced,
    });
    if (!frozenOrReduced) neuralTimeSec += dt * camStep.speedMult;

    const ctx = neuralCanvas.getContext('2d');
    if (ctx) {
      ctx.save();
      ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
      const res = renderInfinityGpu(ctx, w, h, {
        key: 'we2-neural-stage',
        style: neuralStyle,
        timeSec: neuralTimeSec,
        dtSec: dt * camStep.speedMult,
        yaw: neuralCam.yaw,
        pitch: neuralCam.pitch,
        zoom: neuralCam.zoom,
        stages: THINK_STAGES,
        activeStageIdx: thinkingState.phaseIdx,
        ambient: !camStep.cognizing,
        isError: thinkingState.isError,
        memoryFragments,
        hoveredId: neuralHoveredId,
        reducedMotion: frozenOrReduced,
        transparentBg: false,
      });
      neuralHitTargets = Array.isArray(res?.hitTargets) ? res.hitTargets : [];
      ctx.restore();
    }

    if (!frozenOrReduced) {
      neuralRaf = requestAnimationFrame(drawNeuralFrame);
    } else {
      neuralRaf = 0;
    }
  }

  function mountNeural() {
    stopNeuralLoop();
    destroyCadWire();
    opticalEyeSvg = null;
    tofRateEl = tofFovEl = tofTargetsEl = null;

    auxLayer.innerHTML = `
      <div class="we2-stage-canvas-box">
        <canvas class="we2-stage-neural-canvas" data-neural-canvas aria-label="550W 量子神经脑 ∞ 粒子核心"></canvas>
        <div class="we2-stage-wire-hud">
          <span>∞ NEURAL BRAIN · QUANTUM CORE</span>
          <span class="we2-stage-wire-part" data-neural-status>拖拽轨道旋转 · 滚轮缩放</span>
        </div>
      </div>
      <div class="we2-stage-subbar">
        <div class="we2-stage-subbar-row">
          <div class="we2-keys" data-joined role="group" aria-label="神经脑粒子风格">
            <button type="button" class="we2-key" data-neural-style="beam" aria-pressed="${String(neuralStyle === 'beam')}">BEAM 光束</button>
            <button type="button" class="we2-key" data-neural-style="aura" aria-pressed="${String(neuralStyle === 'aura')}">AURA 灵气</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key" data-neural-reset>复位 RESET</button>
          </div>
        </div>
      </div>`;

    neuralCanvas = auxLayer.querySelector('[data-neural-canvas]');
    neuralStatusEl = auxLayer.querySelector('[data-neural-status]');
    const styleBtns = [...auxLayer.querySelectorAll('[data-neural-style]')];
    const resetBtn = auxLayer.querySelector('[data-neural-reset]');

    styleBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        neuralStyle = setInfinityStyle(btn.dataset.neuralStyle);
        styleBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.neuralStyle === neuralStyle)));
        if (!neuralRaf) neuralRaf = requestAnimationFrame(drawNeuralFrame);
      });
    });

    resetBtn.addEventListener('click', () => {
      neuralCam.yaw = neuralCam.homeYaw;
      neuralCam.pitch = neuralCam.homePitch;
      neuralCam.zoom = neuralCam.orbitZoom;
      neuralCam.manualHoldUntil = 0;
      neuralCam.userZoomOverride = false;
      neuralHoveredId = null;
      if (neuralStatusEl) neuralStatusEl.textContent = '轨道视角已复位 · 720° 巡航';
      if (!neuralRaf) neuralRaf = requestAnimationFrame(drawNeuralFrame);
    });

    let dragStart = null;
    neuralCanvas.addEventListener('pointerdown', (ev) => {
      neuralDragging = true;
      dragStart = { x: ev.clientX, y: ev.clientY, yaw: neuralCam.yaw, pitch: neuralCam.pitch };
      neuralCanvas.setPointerCapture?.(ev.pointerId);
    });
    neuralCanvas.addEventListener('pointermove', (ev) => {
      if (dragStart) {
        neuralCam.yaw = dragStart.yaw + (ev.clientX - dragStart.x) * 0.008;
        neuralCam.pitch = dragStart.pitch + (ev.clientY - dragStart.y) * 0.006;
        if (!neuralRaf) neuralRaf = requestAnimationFrame(drawNeuralFrame);
        return;
      }
      const rect = neuralCanvas.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      let best = null;
      let bestDist = Infinity;
      for (const t of neuralHitTargets) {
        const d = Math.hypot(px - t.sx, py - t.sy);
        if (d <= (t.r || 10) + 6 && d < bestDist) {
          best = t;
          bestDist = d;
        }
      }
      neuralHoveredId = best?.id || null;
      if (neuralStatusEl) {
        if (best) {
          neuralStatusEl.textContent = `${best.label}${best.detail ? ` · ${best.detail.slice(0, 24)}` : ''}`;
        } else {
          const memTag = memoryFragments.length ? ` · MEM ${memoryFragments.length}` : '';
          neuralStatusEl.textContent = `${thinkingState.label}${memTag}`;
        }
      }
    });
    const endDrag = () => {
      if (dragStart) neuralCam.manualHoldUntil = performance.now() + 4500;
      dragStart = null;
      neuralDragging = false;
    };
    neuralCanvas.addEventListener('pointerup', endDrag);
    neuralCanvas.addEventListener('pointercancel', endDrag);
    neuralCanvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      neuralCam.userZoomOverride = true;
      neuralCam.zoom = clamp(neuralCam.zoom + ev.deltaY * 0.006, 6.2, 14);
      if (!neuralRaf) neuralRaf = requestAnimationFrame(drawNeuralFrame);
    }, { passive: false });

    neuralLastTs = 0;
    neuralRaf = requestAnimationFrame(drawNeuralFrame);
  }

  // ── OPTICAL Mode (+ live mechanical animation & inline CAD 剖扫 toggle) ──
  function stopOpticalLoop() {
    if (opticalRaf) {
      cancelAnimationFrame(opticalRaf);
      opticalRaf = 0;
    }
  }

  function runOpticalFrame(now) {
    opticalRaf = 0;
    if (destroyed || mode !== 'optical' || opticalCadActive || !opticalEyeSvg) return;
    const dt = opticalAngle.lastTs ? Math.min(0.08, Math.max(0.001, (now - opticalAngle.lastTs) / 1000)) : 0.016;
    opticalAngle.lastTs = now;

    const speedMult = currentPhase === 'thinking' ? 2.8
      : currentPhase === 'takeover' ? 3.4
        : currentPhase === 'listening' ? 1.9
          : currentPhase === 'speaking' ? 2.2
            : 1.0;

    if (!isFrozen && !reducedQuery.matches) {
      opticalAngle.outer = (opticalAngle.outer + dt * 5.2 * speedMult) % 360;
      opticalAngle.tof = (opticalAngle.tof - dt * 16.5 * speedMult + 3600) % 360;

      // Autonomous deterministic micro-saccade when pointer is not tracking
      if (opticalPointer.active) {
        opticalGaze.tx = opticalPointer.nx * 14;
        opticalGaze.ty = opticalPointer.ny * 14;
      } else if (now >= opticalGaze.nextShift) {
        const step = Math.floor(now / 1850);
        const angle = (step * 2.39996) % (Math.PI * 2);
        const mag = (step % 3 === 0) ? 0 : (currentPhase === 'standby' ? 7.5 : 10.5);
        opticalGaze.tx = Math.cos(angle) * mag;
        opticalGaze.ty = Math.sin(angle) * mag * 0.72;
        opticalGaze.nextShift = now + (currentPhase === 'standby' ? 2100 : 1150);
      }
      const ease = 1 - Math.exp(-dt * (opticalPointer.active ? 10 : 4.2));
      opticalGaze.x += (opticalGaze.tx - opticalGaze.x) * ease;
      opticalGaze.y += (opticalGaze.ty - opticalGaze.y) * ease;
    }

    const outerEl = opticalEyeSvg.querySelector('[data-eye-rot-outer]');
    const tofEl = opticalEyeSvg.querySelector('[data-eye-rot-tof]');
    const bladesEl = opticalEyeSvg.querySelector('[data-eye-blades]');
    const bracketsEl = opticalEyeSvg.querySelector('[data-eye-brackets]');
    const gazeEl = opticalEyeSvg.querySelector('[data-eye-gaze-group]');
    const pupilEl = opticalEyeSvg.querySelector('[data-eye-pupil]');

    const tSec = now * 0.001;
    const breath = isFrozen || reducedQuery.matches ? 0 : Math.sin(tSec * (currentPhase === 'speaking' ? 7.5 : 1.7));
    const irisScale = currentPhase === 'takeover' ? 0.82
      : currentPhase === 'listening' ? 1.07 + breath * 0.04
        : currentPhase === 'speaking' ? 0.94 + breath * 0.09
          : 1.0 + breath * 0.035;
    const bracketScale = 1.0 - (currentPhase === 'thinking' || opticalPointer.active ? 0.045 : 0.015) * (0.5 + 0.5 * Math.sin(tSec * 2.4));

    if (outerEl) outerEl.setAttribute('transform', `rotate(${opticalAngle.outer.toFixed(2)})`);
    if (tofEl) tofEl.setAttribute('transform', `rotate(${opticalAngle.tof.toFixed(2)})`);
    if (bladesEl) bladesEl.setAttribute('transform', `rotate(${(breath * 6.5).toFixed(2)})`);
    if (bracketsEl) bracketsEl.setAttribute('transform', `scale(${bracketScale.toFixed(4)})`);
    if (gazeEl) gazeEl.setAttribute('transform', `translate(${(opticalGaze.x * 0.45).toFixed(2)} ${(opticalGaze.y * 0.45).toFixed(2)})`);
    if (pupilEl) pupilEl.setAttribute('transform', `translate(${(opticalGaze.x * 0.55).toFixed(2)} ${(opticalGaze.y * 0.55).toFixed(2)}) scale(${irisScale.toFixed(3)})`);

    if (tofRateEl && !isFrozen && !reducedQuery.matches && Math.floor(tSec * 4) !== Math.floor((tSec - dt) * 4)) {
      const baseRate = currentPhase === 'thinking' ? 48.0 : currentPhase === 'speaking' ? 30.0 : currentPhase === 'listening' ? 24.0 : 12.0;
      const jitter = Math.sin(tSec * 2.3) * 0.6;
      digits(tofRateEl, (baseRate + jitter).toFixed(1));
    }

    if (!isFrozen && !reducedQuery.matches && mode === 'optical' && !opticalCadActive) {
      opticalRaf = requestAnimationFrame(runOpticalFrame);
    }
  }

  function destroyCadWire() {
    if (wireViewer) {
      try { wireViewer.destroy(); } catch { /* ignore */ }
      wireViewer = null;
    }
    wirePartEl = null;
  }

  function mountOptical() {
    stopNeuralLoop();
    stopOpticalLoop();
    destroyCadWire();

    if (opticalCadActive) {
      mountOpticalCad();
      return;
    }

    auxLayer.innerHTML = `
      <div class="we2-stage-optical" data-optical-wrap>
        <div class="we2-stage-spec" aria-hidden="true">
          <span>OPTICS <b>f/1.4 · 28mm</b></span>
          <span>TOF-IR <b>940 nm</b></span>
          <span>IRIS <b>Ø 64.0 mm</b></span>
        </div>
        <span class="we2-vert we2-stage-vert">领航员核心光学传感单元</span>
        <div class="we2-stage-tof-bar">
          <div class="we2-readout" data-size="s">
            <span class="we2-label">TOF 频率 · RATE</span>
            <span class="we2-readout__v"><span class="we2-digits" data-tof-rate>12.0</span><span class="we2-unit">Hz</span></span>
          </div>
          <div class="we2-readout" data-size="s">
            <span class="we2-label">视场 · FOV</span>
            <span class="we2-readout__v"><span class="we2-digits" data-tof-fov>114.2</span><span class="we2-unit">deg</span></span>
          </div>
          <div class="we2-readout" data-size="s">
            <span class="we2-label">目标 · TARGETS</span>
            <span class="we2-readout__v"><span class="we2-digits" data-tof-targets>1</span><span class="we2-unit">OBJ</span></span>
          </div>
        </div>
      </div>
      <div class="we2-stage-subbar">
        <div class="we2-stage-subbar-row">
          <span class="we2-label">OPTICAL-TOF 2D · ACTIVE TRACK</span>
          <button type="button" class="we2-key" data-optical-cad aria-pressed="false">CAD 剖扫</button>
        </div>
      </div>`;

    const wrap = auxLayer.querySelector('[data-optical-wrap]');
    opticalEyeSvg = buildOpticalEyeSvg(doc, { idPrefix: 'stage-eye' });
    wrap.insertBefore(opticalEyeSvg, wrap.querySelector('.we2-stage-vert'));
    tofRateEl = wrap.querySelector('[data-tof-rate]');
    tofFovEl = wrap.querySelector('[data-tof-fov]');
    tofTargetsEl = wrap.querySelector('[data-tof-targets]');
    applyPhaseToOptical();

    wrap.addEventListener('pointermove', (ev) => {
      const r = wrap.getBoundingClientRect();
      if (!r.width || !r.height) return;
      opticalPointer.active = true;
      opticalPointer.nx = clamp(((ev.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      opticalPointer.ny = clamp(((ev.clientY - r.top) / r.height) * 2 - 1, -1, 1);
      if (isFrozen && !opticalRaf) runOpticalFrame(performance.now());
    });
    wrap.addEventListener('pointerleave', () => {
      opticalPointer.active = false;
    });

    opticalAngle.lastTs = 0;
    opticalRaf = requestAnimationFrame(runOpticalFrame);

    auxLayer.querySelector('[data-optical-cad]')?.addEventListener('click', () => {
      opticalCadActive = true;
      mountOptical();
    });
  }

  function mountOpticalCad() {
    opticalEyeSvg = null;
    tofRateEl = tofFovEl = tofTargetsEl = null;

    auxLayer.innerHTML = `
      <div class="we2-stage-canvas-box">
        <canvas class="we2-stage-canvas" data-wire-canvas aria-label="MOSS 悬挂终端 CAD 剖扫线框"></canvas>
        <div class="we2-stage-wire-hud">
          <span>QUANTUM550W · CAD SECTION</span>
          <span class="we2-stage-wire-part" data-wire-part>拖拽旋转 · 点击构件检视</span>
        </div>
      </div>
      <div class="we2-stage-subbar">
        <div class="we2-stage-subbar-row">
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key" data-wire-scan aria-pressed="false">剖扫 SCAN</button>
            <button type="button" class="we2-key" data-wire-build>重构 BUILD</button>
            <button type="button" class="we2-key" data-wire-spin aria-pressed="false">自转 SPIN</button>
            <button type="button" class="we2-key" data-wire-reset>复位 RESET</button>
          </div>
          <button type="button" class="we2-key" data-optical-cad aria-pressed="true">CAD 剖扫</button>
        </div>
      </div>`;

    const canvas = auxLayer.querySelector('[data-wire-canvas]');
    wirePartEl = auxLayer.querySelector('[data-wire-part]');
    const scanBtn = auxLayer.querySelector('[data-wire-scan]');
    const buildBtn = auxLayer.querySelector('[data-wire-build]');
    const spinBtn = auxLayer.querySelector('[data-wire-spin]');
    const resetBtn = auxLayer.querySelector('[data-wire-reset]');
    const cadToggleBtn = auxLayer.querySelector('[data-optical-cad]');

    const entry = catalogue.find((row) => row.id === 'quantum550w');
    const baseView = entry?.view || { yaw: -25, pitch: -8 };
    const model = models.quantum550w();
    const canAnimate = !isFrozen && !reducedQuery.matches;
    wireScanActive = false;
    wireBuildSpin = false;

    wireViewer = new Wire(canvas, {
      model,
      yaw: baseView.yaw,
      pitch: baseView.pitch,
      zoom: baseView.zoom || 1.05,
      build: canAnimate,
      spin: false,
      interactive: true,
      onSelect(partId) {
        wireViewer?.select(partId);
        if (!wirePartEl) return;
        if (!partId) {
          wirePartEl.textContent = '拖拽旋转 · 点击构件检视';
          return;
        }
        const info = model.parts.find((p) => p.id === partId);
        wirePartEl.textContent = info ? `${info.zh} · ${info.en}` : partId;
      },
    });

    scanBtn.addEventListener('click', () => {
      if (!wireViewer) return;
      wireScanActive = !wireScanActive;
      scanBtn.setAttribute('aria-pressed', String(wireScanActive));
      if (wireScanActive) {
        if (isFrozen || reducedQuery.matches) wireViewer.setInspection('scan', 0.5);
        else wireViewer.playInspection('scan', { from: 0.05, to: 0.95, duration: 2800 });
        if (wirePartEl) wirePartEl.textContent = `剖扫检视 · ${wireViewer.inspection.axis || 'X'} 轴`;
      } else {
        wireViewer.setInspection('off', 0);
        if (wirePartEl) wirePartEl.textContent = '剖扫关闭 · 消隐线框';
      }
    });

    buildBtn.addEventListener('click', () => {
      if (!wireViewer) return;
      wireScanActive = false;
      scanBtn.setAttribute('aria-pressed', 'false');
      wireViewer.replayBuild();
      if (wirePartEl) wirePartEl.textContent = '构造顺序重放 · BUILD ORDER';
    });

    spinBtn.addEventListener('click', () => {
      if (!wireViewer) return;
      wireBuildSpin = !wireBuildSpin;
      spinBtn.setAttribute('aria-pressed', String(wireBuildSpin));
      wireViewer.setSpin(wireBuildSpin && !isFrozen && !reducedQuery.matches);
    });

    resetBtn.addEventListener('click', () => {
      if (!wireViewer) return;
      wireScanActive = false;
      scanBtn.setAttribute('aria-pressed', 'false');
      wireViewer.select(null);
      wireViewer.setInspection('off', 0);
      wireViewer.setView({ yaw: baseView.yaw, pitch: baseView.pitch, zoom: baseView.zoom || 1.05 });
      if (wirePartEl) wirePartEl.textContent = '视图复位 · NOMINAL';
    });

    cadToggleBtn.addEventListener('click', () => {
      opticalCadActive = false;
      mountOptical();
    });
  }

  // ── Optional Webcam Hand Gestures & Snapshot Capture (Strict track.stop()) ──
  function stopGestureEngine(silent = false) {
    gestureActive = false;
    if (gestureRaf) {
      cancelAnimationFrame(gestureRaf);
      gestureRaf = 0;
    }
    if (gestureStream) {
      for (const track of gestureStream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      gestureStream = null;
    }
    if (gestureVideoEl) {
      try { gestureVideoEl.pause(); } catch { /* ignore */ }
      gestureVideoEl.srcObject = null;
    }
    if (gestureCanvasEl) {
      const ctx = gestureCanvasEl.getContext('2d');
      ctx?.clearRect(0, 0, gestureCanvasEl.width, gestureCanvasEl.height);
    }
    if (gestureLandmarker) {
      try { gestureLandmarker.close?.(); } catch { /* ignore */ }
      gestureLandmarker = null;
    }
    gestureHold = { name: 'none', since: 0, fired: false };
    gesturePalm = null;
    gesturePinch = null;
    gestureRail = null;
    gestureVideoLastTime = -1;
    if (gestureHudEl) gestureHudEl.hidden = true;
    if (gestureBtn) gestureBtn.setAttribute('aria-pressed', 'false');
    if (gestureStatusEl) gestureStatusEl.textContent = '手势已关闭';
    if (!silent) logStage('Webcam hand gesture stopped (tracks released)', 'info');
  }

  function drawGestureSkeleton(points, gesture) {
    const ctx = gestureCanvasEl?.getContext('2d');
    if (!ctx) return;
    const w = gestureCanvasEl.width;
    const h = gestureCanvasEl.height;
    ctx.clearRect(0, 0, w, h);
    if (!points?.length) return;
    const cs = getComputedStyle(doc.documentElement);
    const stroke = gesture === 'rail'
      ? (cs.getPropertyValue('--we2-ok').trim() || '#46d99a')
      : gesture === 'fist'
        ? (cs.getPropertyValue('--we2-alert').trim() || '#ff4f45')
        : (cs.getPropertyValue('--we2-focus').trim() || '#5ad7f5');
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = stroke;
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      const pa = points[a], pb = points[b];
      if (!pa || !pb) continue;
      ctx.moveTo((1 - pa.x) * w, pa.y * h);
      ctx.lineTo((1 - pb.x) * w, pb.y * h);
    }
    ctx.stroke();
  }

  function applyHandControl(hand, gesture, now) {
    if (gesture !== 'palm') gesturePalm = null;
    if (gesture !== 'pinch') gesturePinch = null;
    if (gesture !== 'rail') gestureRail = null;

    if (gesture === 'point' || gesture === 'peace' || gesture === 'fist') {
      if (gestureHold.name !== gesture) {
        gestureHold = { name: gesture, since: now, fired: false };
      } else if (!gestureHold.fired && now - gestureHold.since >= (gesture === 'fist' ? 420 : 320)) {
        gestureHold.fired = true;
        if (gesture === 'point') cycleCamera(1);
        else if (gesture === 'peace') cycleCamera(-1);
        else setCamera('interview');
      }
      return;
    }
    gestureHold = { name: 'none', since: 0, fired: false };

    if (!entityCanvas || entityCanvas.dataset.ready !== 'true') return;
    if (gesture === 'palm') {
      const x = 1 - hand[9].x, y = hand[9].y;
      if (!gesturePalm) {
        gesturePalm = { x, y };
        return;
      }
      const dx = (x - gesturePalm.x) * 420;
      const dy = (y - gesturePalm.y) * 900;
      gesturePalm = { x, y };
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        entityCanvas.dispatchEvent(new CustomEvent('moss-palm-drag', {
          detail: { dx: clamp(dx, -80, 80), dy: clamp(dy, -70, 70) },
        }));
      }
    } else if (gesture === 'pinch') {
      const py = (hand[4].y + hand[8].y) * 0.5;
      if (gesturePinch === null) {
        gesturePinch = py;
        return;
      }
      const dy = py - gesturePinch;
      gesturePinch = py;
      if (Math.abs(dy) > 0.005) {
        entityCanvas.dispatchEvent(new CustomEvent('moss-pinch-zoom', {
          detail: { deltaY: clamp(dy * 1400, -160, 160) },
        }));
      }
    } else if (gesture === 'rail') {
      const hx = 1 - hand[9].x;
      if (!gestureRail) {
        gestureRail = { x: hx, travel: clamp(Number(lastOptics.x) || 0.5, 0.08, 0.92) };
        return;
      }
      const dx = hx - gestureRail.x;
      gestureRail.x = hx;
      if (Math.abs(dx) > 0.002) {
        gestureRail.travel = clamp(gestureRail.travel + dx * 1.6, 0.08, 0.92);
        entityCanvas.dispatchEvent(new CustomEvent('moss-rail-slide', { detail: { x: gestureRail.travel } }));
      }
    }
  }

  async function setGestureEnabled(on) {
    const target = Boolean(on);
    if (!target) {
      stopGestureEngine(false);
      return false;
    }
    if (gestureActive) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      onToast?.('当前浏览器不支持摄像头采集。', 'warn');
      return false;
    }
    try {
      gestureActive = true;
      if (gestureBtn) gestureBtn.setAttribute('aria-pressed', 'true');
      if (gestureHudEl) gestureHudEl.hidden = false;
      if (gestureStatusEl) gestureStatusEl.textContent = '正在请求摄像头…';

      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: 'user' },
        audio: false,
      });
      if (!gestureActive || destroyed) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      gestureStream = stream;
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => stopGestureEngine(false), { once: true });
      }
      if (gestureVideoEl) {
        gestureVideoEl.srcObject = stream;
        await gestureVideoEl.play();
      }
      if (gestureStatusEl) gestureStatusEl.textContent = '加载手势引擎…';

      // Lazy-load MediaPipe HandLandmarker only when user enabled gesture control
      try {
        const vision = await import('/conversation-assets/hand-gesture/vision_bundle.mjs');
        if (!gestureActive || destroyed) return false;
        const fileset = await vision.FilesetResolver.forVisionTasks('/conversation-assets/hand-gesture/wasm');
        gestureLandmarker = await vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: '/conversation-assets/hand-gesture/hand_landmarker.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numHands: 1,
        });
        if (!gestureActive || destroyed) {
          gestureLandmarker?.close?.();
          gestureLandmarker = null;
          return false;
        }
        if (gestureStatusEl) gestureStatusEl.textContent = '手势控机就绪';
      } catch {
        if (gestureStatusEl) gestureStatusEl.textContent = '摄像头预览就绪';
      }

      const loop = () => {
        if (!gestureActive || destroyed) return;
        if (gestureLandmarker && gestureVideoEl && gestureVideoEl.readyState >= 2) {
          const vt = gestureVideoEl.currentTime;
          if (vt !== gestureVideoLastTime) {
            gestureVideoLastTime = vt;
            try {
              const now = performance.now();
              const result = gestureLandmarker.detectForVideo(gestureVideoEl, now);
              const hand = result?.landmarks?.[0] || null;
              const gesture = hand ? classifyHandGesture(hand) : 'none';
              drawGestureSkeleton(hand, gesture);
              applyHandControl(hand, gesture, now);
              if (gestureStatusEl) {
                gestureStatusEl.textContent = gesture === 'none' ? '等待手势' : `手势 · ${gesture.toUpperCase()}`;
              }
            } catch {
              // Ignore single-frame detection glitches
            }
          }
        }
        gestureRaf = requestAnimationFrame(loop);
      };
      gestureRaf = requestAnimationFrame(loop);
      logStage('Webcam hand gesture enabled', 'ok');
      return true;
    } catch (err) {
      stopGestureEngine(true);
      onToast?.(`摄像头启动失败：${err?.message || '权限被拒绝'}`, 'warn');
      return false;
    }
  }

  async function captureCameraFrame() {
    // Path 1: grab directly from live gesture video without opening a second camera
    if (gestureActive && gestureVideoEl && gestureVideoEl.readyState >= 2 && gestureVideoEl.videoWidth > 0) {
      const c = doc.createElement('canvas');
      c.width = gestureVideoEl.videoWidth;
      c.height = gestureVideoEl.videoHeight;
      c.getContext('2d')?.drawImage(gestureVideoEl, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/jpeg', 0.86);
      onCameraCapture?.(dataUrl);
      return dataUrl;
    }

    // Path 2: one-shot capture with immediate strict track.stop() in finally
    if (!navigator.mediaDevices?.getUserMedia) {
      onToast?.('当前环境不支持摄像头拍照。', 'warn');
      return null;
    }
    let tempStream = null;
    try {
      tempStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      const video = doc.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = tempStream;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('camera frame timeout')), 5000);
        video.onloadeddata = () => { clearTimeout(timer); resolve(); };
        video.onerror = () => { clearTimeout(timer); reject(new Error('camera video error')); };
        video.play().catch((e) => { clearTimeout(timer); reject(e); });
      });
      const c = doc.createElement('canvas');
      c.width = Math.max(1, video.videoWidth || 640);
      c.height = Math.max(1, video.videoHeight || 480);
      c.getContext('2d')?.drawImage(video, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/jpeg', 0.86);
      video.pause();
      video.srcObject = null;
      onCameraCapture?.(dataUrl);
      logStage('Single-frame camera snapshot captured', 'ok');
      return dataUrl;
    } catch (err) {
      onToast?.(`摄像头抓拍失败：${err?.message || '权限拒绝'}`, 'warn');
      return null;
    } finally {
      if (tempStream) {
        for (const track of tempStream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
      }
    }
  }

  // ── Public Controller Methods ──
  function setMode(nextMode) {
    // Map legacy 'wire' alias cleanly to 'entity' in wire reveal mode or 'optical' CAD
    const target = STAGE_MODES.includes(nextMode) ? nextMode : 'entity';
    if (destroyed) return;
    if (target === mode && (target === 'entity' || auxLayer.childElementCount > 0)) return;

    mode = target;
    modeBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.stageMode === mode));
    });

    if (mode === 'entity') {
      // Zero-reload restore: unhide persistent entity layer & unpause worker
      stopNeuralLoop();
      stopOpticalLoop();
      destroyCadWire();
      auxLayer.hidden = true;
      auxLayer.replaceChildren();
      entityLayer.classList.remove('is-offscreen');
      postWorkerCommand({ type: 'we2-pause', paused: isFrozen });
      if (!entityMounted) mountEntityOnce();
      dispatchEntitySignal(currentPhase);
    } else {
      // NEVER destroyEntity! Move offscreen & pause WebGL draw calls (0% GPU)
      entityLayer.classList.add('is-offscreen');
      postWorkerCommand({ type: 'we2-pause', paused: true });
      auxLayer.hidden = false;
      if (mode === 'neural') mountNeural();
      else mountOptical();
    }

    onModeChange?.(mode);
    logStage(`Viewport mode → ${mode.toUpperCase()}`, 'info');
  }

  function setPhase(phase) {
    currentPhase = normalizePhase(phase);
    const chEl = entityLayer.querySelector('[data-stage-chamber]');
    if (chEl) chEl.dataset.phase = currentPhase;
    applyPhaseToOptical();
    dispatchEntitySignal(currentPhase);
  }

  function setThinking(thinking, activeTools) {
    const tObj = thinking && typeof thinking === 'object' ? thinking : null;
    const mergedTools = mergeActiveTools(tObj?.active_tools, activeTools ?? currentLiveOps?.active_tools);
    const runningTool = mergedTools.find((item) => item.status === 'running') || null;
    const lastTool = runningTool || mergedTools.at(-1) || null;
    const isError = Boolean(tObj?.error || String(tObj?.route || '').toLowerCase().includes('error'));
    const isActive = Boolean(tObj && (tObj.phase || tObj.turn_id || tObj.active || runningTool));

    thinkBar.dataset.running = String(Boolean(runningTool));
    thinkBar.dataset.active = String(Boolean(isActive || runningTool || isError));
    thinkBar.dataset.error = String(isError);

    if (!isActive && !mergedTools.length) {
      thinkingState = { active: false, phaseIdx: 0, isError: false, memoryHits: 0, label: 'STANDBY' };
      if (thinkMetaEl) thinkMetaEl.textContent = '认知链路 · 待命 IDLE';
      if (thinkToolEl) thinkToolEl.textContent = 'NO ACTIVE TOOLS';
      thinkStepEls.forEach((el) => { el.dataset.state = 'idle'; });
      return;
    }

    const phaseId = normalizeThinkPhase(tObj?.phase || (runningTool ? 'tools' : 'perceive'));
    const activeIdx = Math.max(0, THINK_STAGES.findIndex((s) => s.id === phaseId));
    const memHits = Number(tObj?.memory_hits) > 0 ? Math.round(Number(tObj.memory_hits)) : 0;

    const metaParts = [];
    if (tObj?.route) metaParts.push(String(tObj.route).toUpperCase());
    if (memHits > 0) metaParts.push(`MEM:${memHits}`);
    if (tObj?.detail) metaParts.push(String(tObj.detail));
    const metaLabel = metaParts.join(' · ') || `STAGE ${THINK_STAGES[activeIdx].code} · ${THINK_STAGES[activeIdx].short}`;
    thinkingState = { active: true, phaseIdx: activeIdx, isError, memoryHits: memHits, label: metaLabel };

    if (thinkMetaEl) thinkMetaEl.textContent = metaLabel;
    if (thinkToolEl) {
      if (lastTool) {
        const prefix = lastTool.status === 'running' ? 'RUN' : lastTool.status === 'error' ? 'ERR' : 'TOOL';
        const msSuffix = lastTool.ms != null ? ` ${lastTool.ms}ms` : '';
        thinkToolEl.textContent = `${prefix}: ${lastTool.label}${msSuffix}`;
      } else {
        thinkToolEl.textContent = 'COGNITION STREAM';
      }
    }

    THINK_STAGES.forEach((stageItem, idx) => {
      const el = thinkStepEls.get(stageItem.id);
      if (!el) return;
      if (idx < activeIdx) el.dataset.state = 'done';
      else if (idx === activeIdx) el.dataset.state = isError ? 'crit' : 'active';
      else el.dataset.state = 'idle';
    });
  }

  function setLiveOps(liveOps) {
    const nextOps = liveOps && typeof liveOps === 'object' ? liveOps : null;
    const sig = nextOps ? JSON.stringify(nextOps) : '';
    if (sig === lastLiveOpsSig) return;
    lastLiveOpsSig = sig;
    currentLiveOps = nextOps;
    if (nextOps?.hardware_frame && mode === 'entity' && entityCanvas?.dataset.ready === 'true') {
      digitalTwin.update(nextOps.hardware_frame);
    }
    dispatchEntitySignal(currentPhase);
  }

  function setEmotionResonance(emotion) {
    const raw = typeof emotion === 'string'
      ? { id: emotion }
      : (emotion && typeof emotion === 'object' ? emotion : null);
    const id = raw?.id ? String(raw.id).trim().toLowerCase() : '';
    const famRaw = raw?.family ? String(raw.family).trim().toLowerCase() : (EMO_FAMILY_MAP[id] || '');
    const family = Object.hasOwn(EMOTION_RESONANCE, famRaw) ? famRaw : (id || famRaw ? 'core' : '');

    if (!family) {
      emotionResonance = null;
      if (emotionChipEl) emotionChipEl.hidden = true;
    } else {
      const meta = EMOTION_RESONANCE[family];
      const rawInt = Number(raw?.intensity);
      const intensity = Number.isFinite(rawInt) ? clamp(rawInt, 0.35, 0.98) : 0.68;
      emotionResonance = {
        id: id || family,
        family,
        intensity,
        color: meta.color,
        label_zh: String(raw?.label_zh || meta.zh),
        label_en: String(raw?.label_en || id || family).toUpperCase(),
      };
      if (emotionChipEl) {
        emotionChipEl.hidden = false;
        emotionChipEl.dataset.tone = meta.tone;
        emotionChipEl.textContent = `${emotionResonance.label_zh} · ${emotionResonance.label_en}`;
      }
    }

    const themeColor = emotionResonance ? emotionResonance.color : '#e5281b';
    if (themeColor !== lastResonanceTheme) {
      lastResonanceTheme = themeColor;
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('moss-theme', {
          detail: {
            color: themeColor,
            family: emotionResonance?.family || null,
            intensity: emotionResonance?.intensity || 0,
          },
        }));
      }
    }
    dispatchEntitySignal(currentPhase);
  }

  function setMemoryFragments(fragments) {
    memoryFragments = Array.isArray(fragments) ? fragments.slice(0, 24) : [];
    if (mode === 'neural' && !neuralRaf && neuralCanvas) {
      neuralRaf = requestAnimationFrame(drawNeuralFrame);
    }
  }

  function setOledPreset(preset, { persist = true } = {}) {
    const next = OLED_PRESETS.includes(preset) ? preset : 'mono-white';
    oledPreset = next;
    if (persist) writeStorage(OLED_STORAGE_KEY, oledPreset);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('moss-oled-preset', { detail: oledPreset }));
    }
    logStage(`550W OLED preset → ${oledPreset}`, 'info');
    return oledPreset;
  }

  function setRevealMode(nextReveal, { forceSoftware = true } = {}) {
    const normalized = REVEAL_MODES.includes(nextReveal) ? nextReveal : 'solid';
    activeRevealMode = normalized;
    activeRevealPhase = normalized === 'solid' ? 'solid' : 'wireframe';
    if (normalized === 'pulse' || normalized === 'assembly') {
      bootRevealMode = normalized;
      writeStorage(REVEAL_STORAGE_KEY, normalized);
    }
    if (mode !== 'entity') setMode('entity');
    if (!bootHandoffCompleted && entityCanvas?.dataset?.ready === 'true') {
      bootHandoffCompleted = true;
      stopBootWirePreview();
      entityCanvas.dataset.bootHidden = 'false';
    }
    syncRevealButtonsUI();
    postWorkerCommand({
      type: 'we2-reveal',
      mode: normalized,
      color: activeWireColor,
      forceSoftware: Boolean(forceSoftware),
      hold: false,
    });
    logStage(`550W reveal mode → ${normalized.toUpperCase()}`, 'info');
  }

  function setRailHidden(hidden, { explicit = true } = {}) {
    railHidden = Boolean(hidden);
    if (explicit) {
      userExplicitRail = true;
      writeStorage(RAIL_STORAGE_KEY, String(railHidden));
    }
    syncRevealButtonsUI();
    postWorkerCommand({
      type: 'we2-rail',
      hidden: effectiveRailHiddenForCamera(activeCamera),
      explicit: Boolean(explicit),
    });
    logStage(`Overhead rail → ${railHidden ? 'HIDDEN (-51k tris)' : 'VISIBLE'}`, 'info');
  }

  function setCamera(id) {
    const cam = CAMERAS.find((c) => c.id === id) || CAMERAS[0];
    activeCamera = cam.id;
    if (gimbalCamEl) gimbalCamEl.textContent = cam.code.replace(/^\d+\s*/, '');
    camButtons.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.camId === activeCamera));
    });
    // Auto-show overhead rail in 'whole' camera unless user explicitly pinned it
    if (!userExplicitRail) {
      postWorkerCommand({
        type: 'we2-rail',
        hidden: effectiveRailHiddenForCamera(activeCamera),
        explicit: false,
      });
      syncRevealButtonsUI();
    }
    if (entityCanvas?.dataset?.ready === 'true') {
      pendingCamera = null;
      entityCanvas.dispatchEvent(new CustomEvent('moss-view-preset', { detail: activeCamera }));
    } else {
      pendingCamera = activeCamera;
    }
    if (mode === 'optical' && opticalCadActive && wireViewer) {
      wireViewer.setView(cam.wire);
      if (wirePartEl) wirePartEl.textContent = `机位 · ${cam.code} (${cam.short})`;
    }
  }

  function cycleCamera(step = 1) {
    const idx = Math.max(0, CAMERAS.findIndex((c) => c.id === activeCamera));
    const delta = Number.isFinite(Number(step)) ? Math.trunc(Number(step)) : 1;
    const nextIdx = ((idx + delta) % CAMERAS.length + CAMERAS.length) % CAMERAS.length;
    setCamera(CAMERAS[nextIdx].id);
  }

  function setFrozen(on) {
    isFrozen = Boolean(on);
    shell.dataset.frozen = isFrozen ? 'true' : 'false';
    digitalTwin.setFrozen(isFrozen);
    postWorkerCommand({ type: 'we2-pause', paused: mode !== 'entity' || isFrozen });
    if (bootWireViewer) {
      bootWireViewer.setFrozen(isFrozen);
    }
    if (mode === 'optical' && !opticalCadActive && opticalEyeSvg) {
      if (isFrozen) stopOpticalLoop();
      else if (!opticalRaf) {
        opticalAngle.lastTs = 0;
        opticalRaf = requestAnimationFrame(runOpticalFrame);
      }
    }
    if (wireViewer) {
      wireViewer.setSpin(wireBuildSpin && !isFrozen && !reducedQuery.matches);
      wireViewer.render();
    }
    if (mode === 'neural' && neuralCanvas) {
      if (isFrozen && neuralRaf) {
        cancelAnimationFrame(neuralRaf);
        neuralRaf = 0;
      } else if (!isFrozen && !neuralRaf) {
        neuralLastTs = 0;
        neuralRaf = requestAnimationFrame(drawNeuralFrame);
      }
    }
  }

  function setScene(sceneId) {
    const key = String(sceneId || doc.documentElement.dataset.scene || '550w').toLowerCase();
    activeSceneId = key;
    activeWireColor = SCENE_WIRE_HEX[key] || SCENE_WIRE_HEX['550w'];
    postWorkerCommand({ type: 'we2-wire-color', color: activeWireColor });
    if (bootWireViewer) {
      requestAnimationFrame(() => bootWireViewer?.refreshColors?.());
    }
    if (wireViewer) {
      requestAnimationFrame(() => {
        if (!wireViewer) return;
        wireViewer._colors?.();
        wireViewer.render();
      });
    }
  }

  function triggerDigitalTwin(gesture) {
    const g = String(gesture || 'nod').trim().toLowerCase();
    if (mode !== 'entity') setMode('entity');
    const frame = {
      seq: ++localTwinSeq,
      boot_id: 'we2-local-twin',
      ts: Date.now(),
      digital_twin: true,
      mode: g === 'reset' ? 'standby' : 'thinking',
      servo: { gesture: g, speed: 0.72 },
    };
    digitalTwin.update(frame);
    logStage(`Digital Twin gesture → ${g.toUpperCase()}`, 'info');
  }

  // ── Bind Controls & Lifecycle ──
  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.stageMode));
  });
  revealBtns.forEach((btn) => {
    btn.addEventListener('click', () => setRevealMode(btn.dataset.revealBtn, { forceSoftware: true }));
  });
  railBtn?.addEventListener('click', () => {
    const currentlyHidden = effectiveRailHiddenForCamera(activeCamera);
    setRailHidden(!currentlyHidden, { explicit: true });
  });
  gestureBtn?.addEventListener('click', () => {
    void setGestureEnabled(!gestureActive);
  });
  gestureStopBtn?.addEventListener('click', () => stopGestureEngine(false));
  camButtons.forEach((btn) => {
    btn.addEventListener('click', () => setCamera(btn.dataset.camId));
  });
  camResetBtn?.addEventListener('click', () => setCamera('interview'));
  entityRetryBtn?.addEventListener('click', () => {
    entityMounted = false;
    mountEntityOnce();
  });
  entityLayer.querySelectorAll('[data-fallback-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.fallbackMode));
  });

  const onFreezeEvent = (ev) => setFrozen(Boolean(ev.detail));
  const onMotionChange = () => {
    if (wireViewer) wireViewer.setSpin(wireBuildSpin && !isFrozen && !reducedQuery.matches);
  };
  const onVisibilityChange = () => {
    if (doc.hidden) {
      if (gestureActive) stopGestureEngine(true);
      postWorkerCommand({ type: 'we2-pause', paused: true });
    } else if (mode === 'entity' && !isFrozen) {
      postWorkerCommand({ type: 'we2-pause', paused: false });
    }
  };
  const onStorageSync = (ev) => {
    if (ev.key === OLED_STORAGE_KEY) {
      setOledPreset(ev.newValue || 'mono-white', { persist: false });
    }
  };
  const onPageHide = () => {
    setOpeningStartupLock(false);
    cancelNeuralPrewarm();
    stopBootWirePreview();
    stopOpticalLoop();
    stopGestureEngine(true);
    stopNeuralLoop();
    destroyCadWire();
    destroyEntityOnTeardown();
  };

  doc.documentElement.addEventListener('we2:freeze', onFreezeEvent);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  reducedQuery.addEventListener('change', onMotionChange);
  window.addEventListener('storage', onStorageSync);
  window.addEventListener('pagehide', onPageHide);

  // Sync OLED preset on boot & mount unified 550W 3D stage as default!
  setOledPreset(oledPreset, { persist: false });
  syncRevealButtonsUI();
  mountEntityOnce();

  return {
    setPhase,
    setThinking,
    setLiveOps,
    setEmotionResonance,
    setMemoryFragments,
    setOledPreset,
    setRevealMode,
    setRailHidden,
    setMode,
    getMode: () => mode,
    setCamera,
    cycleCamera,
    prevCamera: () => cycleCamera(-1),
    resetCamera: () => setCamera('interview'),
    setFrozen,
    setScene,
    triggerDigitalTwin,
    setGestureEnabled,
    captureCameraFrame,
    getRevealMode: () => activeRevealMode,
    getRailHidden: () => effectiveRailHiddenForCamera(activeCamera),
    getOledPreset: () => oledPreset,
    getEmotionResonance: () => (emotionResonance ? { ...emotionResonance } : null),
    isGestureEnabled: () => gestureActive,
    getStatus: () => ({
      mode,
      camera: activeCamera,
      revealMode: activeRevealMode,
      revealPhase: activeRevealPhase,
      railHidden: effectiveRailHiddenForCamera(activeCamera),
      ready: entityCanvas?.dataset?.ready === 'true',
      oledPreset,
      gestureActive,
      openViewerAvailable: typeof onOpenViewer === 'function',
    }),
    destroy() {
      destroyed = true;
      setOpeningStartupLock(false);
      cancelNeuralPrewarm();
      stopBootWirePreview();
      stopOpticalLoop();
      stopGestureEngine(true);
      digitalTwin.destroy();
      stopNeuralLoop();
      destroyCadWire();
      destroyEntityOnTeardown();
      disposeGpuRenderer('we2-neural-stage');
      try { stageChannel?.close?.(); } catch { /* ignore */ }
      stageChannel = null;
      doc.documentElement.removeEventListener('we2:freeze', onFreezeEvent);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      reducedQuery.removeEventListener('change', onMotionChange);
      window.removeEventListener('storage', onStorageSync);
      window.removeEventListener('pagehide', onPageHide);
      rootEl.replaceChildren();
    },
  };
}
