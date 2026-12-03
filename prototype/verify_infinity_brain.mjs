import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BRAIN_FIREFLIES, BRAIN_INNER_CORE, BRAIN_OUTER_SHELL, MAJOR_SPHERE,
  buildMajorNodes, buildMemoryOrbs, createInfinityParticles, findHitTarget,
  getParticleSprite, projectPoint3D, renderInfinityBrain,
  sampleBrainFireflyPosition, sampleCoupledRibbonPoint, sampleInfinityPoint,
} from './fui/public/js/brain/infinity-particle-engine.js';
import {
  INFINITY_STYLES, disposeGpuRenderer, getInfinityGpuDiagnostics,
  getInfinityStyle, renderInfinityGpu, setInfinityStyle,
} from './fui/public/js/brain/infinity-gpu-renderer.js';
import { THINK_STAGES, buildStreamTokens, drawQuantumPulseMatrix } from './fui/public/js/stage-think-canvas.js';

let assertions = 0;
const ok = (value, message) => { assertions += 1; assert.ok(value, message); };
const eq = (actual, expected, message) => { assertions += 1; assert.equal(actual, expected, message); };
const deep = (actual, expected, message) => { assertions += 1; assert.deepEqual(actual, expected, message); };
const near = (actual, expected, message, epsilon = 1e-8) => {
  assertions += 1;
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: ${actual} vs ${expected}`);
};

function mockContext(width, height) {
  const stats = { fills: 0, fullFills: 0, clears: 0, marks: 0, lines: 0,
    strokes: 0, arcs: 0, texts: [], shadowViolations: 0 };
  const saved = [];
  let shadowBlur = 0;
  const ctx = {
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
    textAlign: 'left', textBaseline: 'alphabetic',
    save() { saved.push(ctx.globalAlpha); },
    restore() { ctx.globalAlpha = saved.pop() ?? 1; },
    setTransform() {}, translate() {}, rotate() {}, setLineDash() {},
    beginPath() {}, closePath() {}, moveTo() {}, rect() {}, clip() {},
    lineTo() { stats.lines += 1; },
    arc() { stats.arcs += 1; },
    stroke() { stats.strokes += 1; },
    fill() { stats.fills += 1; },
    strokeRect() { stats.strokes += 1; },
    fillRect(x, y, w, h) {
      stats.fills += 1;
      if (x <= 0 && y <= 0 && w >= width && h >= height) stats.fullFills += 1;
      else stats.marks += 1;
    },
    clearRect(x, y, w, h) {
      if (x === 0 && y === 0 && w >= width && h >= height) stats.clears += 1;
    },
    fillText(value) { stats.texts.push(String(value)); },
    measureText(value) { return { width: String(value).length * 6 }; },
    get shadowBlur() { return shadowBlur; },
    set shadowBlur(value) { shadowBlur = value; if (Number(value) > 0) stats.shadowViolations += 1; },
  };
  return { ctx, stats };
}

// Public geometry and model exports remain deterministic after the renderer split.
eq(BRAIN_OUTER_SHELL.length, 128, 'outer shell export');
eq(BRAIN_INNER_CORE.length, 36, 'inner core export');
eq(MAJOR_SPHERE.length, 36, 'major sphere export');
eq(BRAIN_FIREFLIES.length, 24, 'firefly export');
ok(BRAIN_OUTER_SHELL.every((p) => Math.abs(Math.hypot(p.x, p.y, p.z) - 1) < 1e-9),
  'shell geometry stays on the unit sphere');
const fly = BRAIN_FIREFLIES[0];
ok(Math.hypot(...Object.values(sampleBrainFireflyPosition(fly, 1))) > 0,
  'firefly position remains callable');
const shape = { a: 2.4, b: 1.3, cDepth: 0.75, ribbonW: 0.28 };
near(sampleInfinityPoint(0, 0, shape).x, 2.4, 'right apex');
near(sampleInfinityPoint(Math.PI, 0, shape).x, -2.4, 'left apex');
ok(sampleInfinityPoint(Math.PI / 2, 0, shape).z > 0
  && sampleInfinityPoint(3 * Math.PI / 2, 0, shape).z < 0, 'crossing depth');
const twistA = sampleInfinityPoint(0.8, 0.6, shape);
const twistB = sampleInfinityPoint(0.8 + Math.PI * 2, -0.6, shape);
near(twistA.x, twistB.x, 'half twist closes in x');
near(twistA.y, twistB.y, 'half twist closes in y');
near(twistA.z, twistB.z, 'half twist closes in z');
ok(projectPoint3D({ x: 0, y: 0, z: 1 }, { distance: 5.2 }).scale
  > projectPoint3D({ x: 0, y: 0, z: -1 }, { distance: 5.2 }).scale,
  'nearer points project larger');
const crossing = sampleCoupledRibbonPoint(Math.PI / 2, 0.8, 0);
near(crossing.brainProximity, 1, 'ribbon coupling peaks at core');
near(crossing.vEffective, 0.8 * 0.32, 'ribbon contracts at core');
const particles = createInfinityParticles(540);
eq(particles.length, 540, 'particle input count remains public');
deep(particles, createInfinityParticles(540), 'particle inputs remain seeded');
ok(particles.every((p) => Number.isFinite(p.u0) && Number.isFinite(p.v)),
  'particle inputs remain finite');
eq(getParticleSprite(), null, 'retired atlas export stays callable');

const fragments = [
  { id: 'soul-1', kind: 'soul', label: 'Profile', detail: 'Soul fact' },
  { id: 'sag-1', kind: 'sag', label: 'Graph', detail: 'SAG edge' },
  { id: 'rsi-1', kind: 'rsi', label: 'Rule', detail: 'Applied rule' },
  { id: 'blocked-1', kind: 'blocked', label: 'Guard', detail: 'Suppressed rule' },
];
const trace = { soulHits: [{ id: 'soul-1' }], sagHits: ['sag-1'],
  rsiApplied: [{ id: 'rsi-1' }], rsiSuppressed: ['blocked-1'] };
const orbs = buildMemoryOrbs(fragments, trace);
eq(orbs.length, 4, 'real fragments retained');
ok(orbs.every((orb) => orb.hit && Number.isFinite(orb.u) && Number.isFinite(orb.v)),
  'turn hits map to ribbon positions');
eq(buildMemoryOrbs().length, 14, 'standby memory model retained');
eq(buildMajorNodes(THINK_STAGES).length, 7, 'core and six stage nodes retained');

// Canvas2D fallback paints bounded marks, preserving transparency and pointer targets.
const renderOpts = {
  timeSec: 1.25, yaw: 0.28, pitch: 0.26, stages: THINK_STAGES,
  particles, memoryOrbs: orbs, activeStageIdx: 3,
  headerLeft: '550W INFINITY', headerRight: 'TRACE',
};
const deck = mockContext(640, 224);
const rendered = renderInfinityBrain(deck.ctx, 640, 224, renderOpts);
eq(rendered.rendered, true, 'Canvas2D fallback reports a rendered frame');
eq(deck.stats.fullFills, 1, 'opaque deck paints its background');
ok(deck.stats.marks >= 120 && deck.stats.marks < 200, 'fallback uses bounded particle marks');
eq(deck.stats.lines + deck.stats.strokes + deck.stats.arcs + deck.stats.shadowViolations, 0,
  'fallback has no rails, rings, or blur');
ok(deck.stats.texts.includes('550W INFINITY'), 'header renders');
eq(rendered.hitTargets.length, 11, 'memory, brain, and stage pointer targets');
const brain = rendered.hitTargets.find((target) => target.id === 'brain');
const soul = rendered.hitTargets.find((target) => target.id === 'soul-1');
eq(findHitTarget(rendered.hitTargets, brain.sx, brain.sy)?.id, 'brain', 'brain hit target');
eq(findHitTarget([soul], soul.sx, soul.sy)?.id, 'soul-1', 'memory hit target');
eq(findHitTarget(rendered.hitTargets, -100, -100), null, 'outside hit target');
const compact = mockContext(352, 124);
compact.ctx.globalAlpha = 0.73;
const compactResult = renderInfinityBrain(compact.ctx, 352, 124,
  { ...renderOpts, compact: true, transparentBg: true, hoveredId: 'soul-1' });
eq(compact.stats.clears, 1, 'transparent stage clears the frame');
eq(compact.stats.fullFills, 0, 'transparent stage stays transparent');
ok(compact.stats.marks > deck.stats.marks, 'hover selection adds local marks');
eq(compact.ctx.globalAlpha, 0.73, 'Canvas2D state is restored');
ok(compactResult.hitTargets.some((target) => target.id === 'soul-1'), 'compact stage keeps memory hits');
eq(renderInfinityBrain(null, 352, 124).rendered, false, 'missing canvas context fails gracefully');

// WebGL style persistence and Node fallback stay independent of Canvas2D.
deep(INFINITY_STYLES, ['beam', 'aura'], 'both GPU styles stay public');
eq(getInfinityStyle(), 'beam', 'Node defaults to beam without storage');
const stored = new Map();
const events = [];
globalThis.localStorage = {
  getItem: (key) => stored.get(key) ?? null,
  setItem: (key, value) => stored.set(key, value),
};
globalThis.window = { dispatchEvent: (event) => events.push(event.detail.style) };
globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts.detail; } };
eq(setInfinityStyle('aura'), 'aura', 'aura selected');
eq(getInfinityStyle(), 'aura', 'aura persisted');
eq(setInfinityStyle('invalid'), 'beam', 'invalid style normalizes to beam');
deep(events, ['aura', 'beam'], 'style changes notify the view');
const gpu = renderInfinityGpu(mockContext(640, 224).ctx, 640, 224, { key: 'node-test', style: 'aura' });
deep(gpu, { rendered: false, hitTargets: [] }, 'Node gracefully returns the Canvas2D fallback signal');
eq(getInfinityGpuDiagnostics('node-test'), null, 'Node creates no GPU renderer');
disposeGpuRenderer('node-test');

// Both stage signatures still return the fallback's hit targets.
eq(THINK_STAGES.length, 6, 'six thinking stages');
const tokens = buildStreamTokens({ phaseIdx: 3, memoryHits: 4, route: 'LOCAL', model: 'MOSS' });
ok(tokens.some((token) => token.includes('MEM:04')), 'stage stream memory token');
const stageState = { phaseIdx: 3, memoryHits: 2, route: 'LOCAL', model: 'MOSS' };
const stage = mockContext(352, 124);
const stageCanvas = { width: 352, height: 124,
  getBoundingClientRect: () => ({ width: 352, height: 124 }) };
let emittedTargets;
drawQuantumPulseMatrix(stage.ctx, stageCanvas, stageState, 1250,
  { dpr: 1, onHitTargets(targets) { emittedTargets = targets; } });
ok(stage.stats.clears >= 1, 'legacy canvas signature clears the stage');
ok(emittedTargets.some((target) => target.id === 'brain'), 'legacy signature emits pointer targets');
const direct = drawQuantumPulseMatrix(mockContext(352, 124).ctx, 352, 124, stageState,
  { dpr: 1, yaw: 0, pitch: 0, timeSec: 1.25, memoryFragments: fragments });
ok(direct.hitTargets.some((target) => target.id === 'soul-1'), 'direct signature retains real memory');
ok(direct.hitTargets.filter((target) => target.id.startsWith('live-memory-') && target.hit).length === 2,
  'direct signature retains count-only memory signals');

const source = readFileSync(new URL('./fui/public/js/brain/infinity-particle-engine.js', import.meta.url), 'utf8');
ok(!/\.\s*shadowBlur\s*=/.test(source), 'fallback never sets shadowBlur');
console.log(`INFINITY_BRAIN_OK · ${assertions} deterministic assertions`);
