import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  sampleInfinityPoint, sampleCoupledRibbonPoint, projectPoint3D, createInfinityParticles,
  buildMemoryOrbs, buildMajorNodes, renderInfinityBrain, findHitTarget, getParticleSprite,
  BRAIN_OUTER_SHELL, BRAIN_INNER_CORE, MAJOR_SPHERE,
  BRAIN_FIREFLIES, sampleBrainFireflyPosition,
} from './fui/public/js/brain/infinity-particle-engine.js';
import { THINK_STAGES, buildStreamTokens, drawQuantumPulseMatrix } from './fui/public/js/stage-think-canvas.js';

let assertions = 0;
const ok = (value, message) => { assertions += 1; assert.ok(value, message); };
const eq = (actual, expected, message) => { assertions += 1; assert.equal(actual, expected, message); };
const deep = (actual, expected, message) => { assertions += 1; assert.deepEqual(actual, expected, message); };
const near = (actual, expected, message, epsilon = 1e-8) => {
  assertions += 1;
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: ${actual} vs ${expected}`);
};
const rgbMarks = (stats, r, g, b) => stats.marks.filter((mark) =>
  mark.tone.startsWith(`rgba(${r},${g},${b},`));
const angularDist = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
function addedMarks(withMarks, baselineMarks) {
  const counts = new Map();
  for (const mark of baselineMarks) {
    const key = JSON.stringify(mark);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return withMarks.filter((mark) => {
    const key = JSON.stringify(mark), left = counts.get(key) || 0;
    if (left) { counts.set(key, left - 1); return false; }
    return true;
  });
}

function mockContext(width, height, withDrawImage = false) {
  const stats = { fills: 0, fullFills: 0, clears: 0, strokes: 0, arcs: 0, lines: 0,
    marks: [], images: [], rings: [], largeDiscs: 0, texts: [], textMarks: [], tones: new Set(), shadowViolations: 0 };
  let fillStyle = '#000';
  let shadowBlur = 0;
  let arcMark = null;
  const savedAlpha = [];
  const effectiveAlpha = () => {
    const match = String(fillStyle).match(/,([\d.]+)\)$/);
    return (match ? Number(match[1]) : 1) * ctx.globalAlpha;
  };
  const ctx = {
    lineWidth: 1, strokeStyle: '#fff', globalAlpha: 1,
    font: '', textAlign: 'left', textBaseline: 'alphabetic',
    save() { savedAlpha.push(ctx.globalAlpha); },
    restore() { ctx.globalAlpha = savedAlpha.pop() ?? 1; },
    setTransform() {}, translate() {}, rotate() {}, setLineDash() {},
    beginPath() { arcMark = null; }, closePath() {}, rect() {}, clip() {}, moveTo() {},
    lineTo() { stats.lines += 1; },
    arc(x, y, r) { stats.arcs += 1; arcMark = { x, y, r }; },
    stroke() {
      stats.strokes += 1;
      if (arcMark) stats.rings.push({ ...arcMark, tone: ctx.strokeStyle });
    },
    fill() {
      stats.fills += 1;
      if (arcMark?.r > 3) stats.largeDiscs += 1;
      else if (arcMark) stats.marks.push({ ...arcMark, tone: fillStyle, alpha: effectiveAlpha() });
    },
    strokeRect() { stats.strokes += 1; },
    fillRect(x, y, w, h) {
      stats.fills += 1;
      if (x <= 0 && y <= 0 && w >= width && h >= height) stats.fullFills += 1;
      if (w <= 20 && h <= 20) stats.marks.push({ x: x + w / 2, y: y + h / 2,
        r: Math.max(w, h) / 2, tone: fillStyle, alpha: effectiveAlpha() });
    },
    clearRect(x, y, w, h) {
      if (x === 0 && y === 0 && w >= width && h >= height) stats.clears += 1;
    },
    fillText(value) {
      stats.texts.push(String(value));
      stats.textMarks.push({ label: String(value), alpha: effectiveAlpha() });
    },
    measureText(value) { return { width: String(value).length * 6 }; },
  };
  Object.defineProperty(ctx, 'fillStyle', {
    get: () => fillStyle,
    set(value) { fillStyle = value; stats.tones.add(String(value)); },
  });
  Object.defineProperty(ctx, 'shadowBlur', {
    get: () => shadowBlur,
    set(value) { shadowBlur = value; if (Number(value) > 0) stats.shadowViolations += 1; },
  });
  if (withDrawImage) ctx.drawImage = (sprite, sx, sy, sw, sh, x, y, w, h) => {
    stats.images.push({ sprite, sx, x: x + w / 2, y: y + h / 2, size: w, alpha: ctx.globalAlpha });
  };
  return { ctx, stats };
}

eq(BRAIN_OUTER_SHELL.length, 128, 'outer brain shell has 96 Fibonacci and 32 ring points');
eq(BRAIN_INNER_CORE.length, 36, 'inner quantum sphere has 36 points');
eq(MAJOR_SPHERE.length, 36, 'each major node has 36 sphere points');
ok(BRAIN_FIREFLIES.length >= 24, '24 independent brain fireflies are precomputed');
ok(BRAIN_FIREFLIES.every((fly) => Object.isFrozen(fly) && fly.radius >= 0.35
  && fly.radius <= 0.54 && fly.ecc >= 0.08 && fly.ecc <= 0.24
  && fly.speed >= 0.75 && fly.speed <= 1.55), 'firefly orbital geometry is deterministic and bounded');
const flyStart = BRAIN_FIREFLIES.map((fly) => sampleBrainFireflyPosition(fly, 1.25));
const flyLater = BRAIN_FIREFLIES.map((fly) => sampleBrainFireflyPosition(fly, 2.25));
ok(flyStart.every((point, idx) => Math.hypot(point.x - flyLater[idx].x,
  point.y - flyLater[idx].y, point.z - flyLater[idx].z) > 0.05),
  'all 24 brain fireflies dance independently between frames');
ok(flyStart.some((point) => point.z > 0.1) && flyStart.some((point) => point.z < -0.1),
  'brain fireflies orbit both front and back hemispheres');
for (const shell of [BRAIN_OUTER_SHELL, BRAIN_INNER_CORE, MAJOR_SPHERE]) {
  ok(shell.every((point) => Math.abs(Math.hypot(point.x, point.y, point.z) - 1) < 1e-9),
    'all precomputed shell points lie on a true unit sphere');
}

// Bernoulli centerline, depth-separated crossing, and Möbius ribbon closure.
const shape = { a: 2.4, b: 1.3, cDepth: 0.75, ribbonW: 0.28 };
const p0 = sampleInfinityPoint(0, 0, shape);
const pPi = sampleInfinityPoint(Math.PI, 0, shape);
const up = sampleInfinityPoint(Math.PI / 2, 0, shape);
const down = sampleInfinityPoint(3 * Math.PI / 2, 0, shape);
near(p0.x, 2.4, 'right apex');
near(pPi.x, -2.4, 'left apex');
near(p0.y, 0, 'right apex y');
near(up.x, 0, 'center crossing x');
near(up.y, 0, 'center crossing y');
ok(up.z > 0 && down.z < 0, 'crossing strands must separate in depth');
near(up.z, -down.z, 'symmetric crossing depth');
near(sampleInfinityPoint(0.7, 0, shape).x, -sampleInfinityPoint(Math.PI - 0.7, 0, shape).x, 'loop symmetry');
const ribbonA = sampleInfinityPoint(0.8, 1, shape);
const ribbonB = sampleInfinityPoint(0.8, -1, shape);
ok(Math.hypot(ribbonA.x - ribbonB.x, ribbonA.y - ribbonB.y, ribbonA.z - ribbonB.z) > 0.1, 'ribbon has visible width');
const twistA = sampleInfinityPoint(0.8, 0.6, shape);
const twistB = sampleInfinityPoint(0.8 + Math.PI * 2, -0.6, shape);
near(twistA.x, twistB.x, 'Möbius closure x');
near(twistA.y, twistB.y, 'Möbius closure y');
near(twistA.z, twistB.z, 'Möbius closure z');
for (let i = 0; i < 24; i += 1) {
  const pt = sampleInfinityPoint(i * Math.PI / 6, (i % 5 - 2) / 2, shape);
  ok(Object.values(pt).every(Number.isFinite), `finite ribbon coordinate ${i}`);
}

const camera = { yaw: 0, pitch: 0, width: 640, height: 224 };
const farther = projectPoint3D({ x: 0, y: 0, z: -1 }, camera);
const closer = projectPoint3D({ x: 0, y: 0, z: 1 }, camera);
ok(closer.scale > farther.scale, 'closer z must project larger');
ok(Number.isFinite(closer.depthNorm), 'finite depth normalization');
ok(Number.isFinite(closer.sx) && Number.isFinite(closer.sy), 'finite projected coordinates');
const yaw0 = projectPoint3D({ x: 1, y: 0, z: 0 }, camera);
const yaw1 = projectPoint3D({ x: 1, y: 0, z: 0 }, { ...camera, yaw: 0.45 });
const pitch0 = projectPoint3D({ x: 0, y: 1, z: 0 }, camera);
const pitch1 = projectPoint3D({ x: 0, y: 1, z: 0 }, { ...camera, pitch: 0.45 });
ok(Math.abs(yaw0.sx - yaw1.sx) > 1e-4 || Math.abs(yaw0.z - yaw1.z) > 1e-4, 'yaw changes projection');
ok(Math.abs(pitch0.sy - pitch1.sy) > 1e-4 || Math.abs(pitch0.z - pitch1.z) > 1e-4, 'pitch changes projection');

const cloudA = createInfinityParticles(300);
const cloudB = createInfinityParticles(300);
eq(cloudA.length, 300, 'particle count');
deep(cloudA, cloudB, 'particle seeding is deterministic');
ok(cloudA.every((p) => ['u0', 'v', 'speed', 'size', 'phase', 'tone'].every((key) => key in p)), 'particle fields');
ok(new Set(cloudA.map((p) => p.tone)).size >= 2, 'starlight tone variation');
const cloud540 = createInfinityParticles(540);
eq(cloud540.length, 540, 'desktop stardust count');
ok(cloud540.every((p) => p.speed >= 0.35), 'all ribbon particles advance at least 0.35 rad/s');
const carriers = cloud540.filter((p) => p.speed >= 0.95);
ok(carriers.length / cloud540.length >= 0.17 && carriers.length / cloud540.length <= 0.23,
  'roughly one fifth of ribbon particles are fast luminous carriers');
ok(carriers.every((p) => p.speed <= 1.35), 'carrier speed remains in the 0.95..1.35 rad/s range');
ok(cloud540.filter((p) => p.speed < 0.95).every((p) => p.speed >= 0.38 && p.speed <= 0.84),
  'ordinary ribbon speed is 0.38..0.84 rad/s');
ok(cloud540.every((p) => p.v >= -1 && p.v <= 1 && p.size >= 0.85 && p.size <= 2.25
  && p.alpha >= 0.42 && p.alpha <= 0.98), 'bright, crisp stardust bounds');
ok(cloud540.reduce((sum, p) => sum + Math.abs(p.v), 0) / cloud540.length < 0.4,
  'Gaussian-like stardust concentrates toward ribbon center');
const cyanShare = cloud540.filter((p) => p.tone === '#6bf2ff').length / cloud540.length;
const whiteShare = cloud540.filter((p) => p.tone === '#f2f9ff').length / cloud540.length;
ok(cyanShare > 0.7 && cyanShare < 0.85 && whiteShare > 0.1 && whiteShare < 0.25,
  'ribbon palette remains mostly ice cyan with starlight white');

const fragments = [
  { id: 'soul-1', kind: 'soul', label: 'Profile', detail: 'Soul fact' },
  { id: 'sag-1', kind: 'sag', label: 'Graph', detail: 'SAG edge' },
  { id: 'rsi-1', kind: 'rsi', label: 'Rule', detail: 'Applied rule' },
  { id: 'blocked-1', kind: 'blocked', label: 'Guard', detail: 'Suppressed rule' },
];
const traceRec = {
  soulHits: [{ id: 'soul-1' }], sagHits: ['sag-1'],
  rsiApplied: [{ id: 'rsi-1' }], rsiSuppressed: ['blocked-1'],
};
const orbs = buildMemoryOrbs(fragments, traceRec);
eq(orbs.length, 4, 'real fragments retained');
for (const kind of ['soul', 'sag', 'rsi', 'blocked']) ok(orbs.some((orb) => orb.kind === kind), `${kind} orb mapped`);
ok(orbs.every((orb) => orb.hit), 'turn hit records light matching fragments');
ok(orbs.every((orb) => Number.isFinite(orb.u) && Number.isFinite(orb.v)), 'orbs lie on ribbon');
ok(orbs.find((orb) => orb.kind === 'sag').tone === '#62f29c', 'SAG emerald');
ok(orbs.find((orb) => orb.kind === 'rsi').tone === '#ffc05c', 'RSI amber');
ok(orbs.find((orb) => orb.kind === 'blocked').tone === '#ff6454', 'blocked red');
const formattedHits = buildMemoryOrbs([
  { id: 'soul-profile:favorite', kind: 'soul', label: 'favorite', detail: 'favorite=tea' },
  { id: 'sag-entity:Europa', kind: 'sag', label: 'Europa', detail: 'PLANET' },
  { id: 'rsi:17', kind: 'rsi', label: 'Rule 17', detail: 'Prefer local context' },
], { soulHits: ['favorite=tea'], sagHits: ['Europa'], rsiApplied: ['L#17 Prefer local context'] });
ok(formattedHits.every((orb) => orb.hit), 'formatted UI trace hits match real fragments');
const ghosts = buildMemoryOrbs();
eq(ghosts.length, 14, 'standby ghost count');
ok(ghosts.every((orb) => orb.ghost), 'standby orbs marked ghost');
const nodes = buildMajorNodes(THINK_STAGES);
eq(nodes.length, 7, 'center plus six cognitive nodes');
ok(nodes.some((node) => node.id === 'brain' && node.label === '550W BRAIN'), 'center brain node');
for (const stage of THINK_STAGES) ok(nodes.some((node) => node.id === stage.id), `${stage.id} major node`);
const farRibbon = sampleCoupledRibbonPoint(0.5, 0.8, 0, 0);
const crossingRibbon = sampleCoupledRibbonPoint(Math.PI / 2, 0.8, 0, 0);
near(farRibbon.brainProximity, 0, 'outer-wing particles have no brain gravity');
near(crossingRibbon.brainProximity, 1, 'brain gravity peaks at the center crossing');
near(crossingRibbon.vLive, 0.8, 'undrifted cross-ribbon offset');
near(crossingRibbon.vEffective, 0.8 * 0.32, 'ribbon contracts 68 percent at the brain');
ok(Math.hypot(crossingRibbon.x, crossingRibbon.y, crossingRibbon.z) < 0.29,
  'crossing particles physically enter the 550W brain sphere');
const driftingRibbon = sampleCoupledRibbonPoint(0.5, 0.2, 0.7, 0.3);
near(driftingRibbon.vLive, 0.2 + Math.sin(0.7 * 1.7 + 0.3) * 0.14,
  'continuous cross-ribbon wave drift');
const perceiveU = nodes.find((node) => node.id === 'perceive').u;
const threaded = sampleCoupledRibbonPoint(perceiveU, 0.8, 0, 0);
near(threaded.vEffective, 0.8 * 0.82, 'major node gravity threads the ribbon through its sphere', 0.02);
near(sampleCoupledRibbonPoint(perceiveU + Math.PI * 2, 0.8, 0, 0).nodeProximity,
  threaded.nodeProximity, 'node coupling wraps around the full infinity loop');

const renderOpts = {
  timeSec: 1.25, yaw: 0.28, pitch: 0.26, stages: THINK_STAGES,
  activeStageIdx: 3, replayProgress: 0.5, memoryOrbs: orbs, particles: cloudA,
};
const deck = mockContext(640, 224);
const deckResult = renderInfinityBrain(deck.ctx, 640, 224, renderOpts);
ok(deck.stats.fullFills >= 1, 'Brain Deck fills dark void');
ok(deck.stats.strokes < 48 && deck.stats.lines < 40, 'no continuous guide rail stroke segments');
eq(deck.stats.lines, 0, 'particle brain contains no border or rail segments');
eq(deck.stats.strokes, 0, 'particle brain has no hard outline strokes');
eq(deck.stats.largeDiscs, 0, 'Brain Deck has no solid opaque discs or marbles');
ok(deck.stats.marks.length > 400 && deck.stats.fills > 50, 'stardust, sphere points, and pulses drawn');
ok(deck.stats.marks.some((mark) => mark.tone.startsWith('rgba(107,242,255,') && mark.alpha >= 0.70),
  'cyan ribbon contains brilliant, legible stardust');
const hitHaloTarget = deckResult.hitTargets.find((target) => target.id === 'soul-1');
ok(deck.stats.marks.some((mark) => Math.hypot(mark.x - hitHaloTarget.sx, mark.y - hitHaloTarget.sy) < 0.1
  && mark.r >= 5 && mark.r <= 9 && /^rgba\(107,242,255,0\.[4-6]\d\)$/.test(mark.tone)),
  'hit memory orbs use soft luminous sprite halos');
near(deck.stats.textMarks.find((mark) => mark.label === '550W BRAIN')?.alpha, 0.94,
  'brain label has 94 percent opacity', 0.01);
near(deck.stats.textMarks.find((mark) => mark.label === 'TOOLS')?.alpha, 1,
  'active knot label reaches full opacity');
near(deck.stats.textMarks.find((mark) => mark.label === 'PERCEIVE')?.alpha, 0.78,
  'standby knot label remains legible');
eq(deck.stats.shadowViolations, 0, 'Brain Deck never blurs');
ok(deckResult.hitTargets.some((target) => target.id === 'brain'), 'brain core hit target');
ok(deckResult.hitTargets.some((target) => target.id === 'soul-1'), 'memory orb hit target');
ok(deckResult.hitTargets.every((target) => Number.isFinite(target.sx) && Number.isFinite(target.sy) && target.r > 0), 'finite hit targets');
const ribbonOnlyOpts = { ...renderOpts, timeSec: 0, replayProgress: 0,
  memoryOrbs: [], particles: [], transparentBg: true };
const ribbonBaseline = mockContext(640, 224);
renderInfinityBrain(ribbonBaseline.ctx, 640, 224, ribbonOnlyOpts);
const fireflyCamera = { yaw: 0.28, pitch: 0.26, cx: 320, cy: 224 * 0.443,
  distance: 5.2, focalLength: Math.min(640 * 0.195, 224 * 0.528, (224 - 16) / 1.75) * 5.2 };
const fireflyRgb = { '#ffb0a3': '255,176,163', '#ffc05c': '255,192,92',
  '#6bf2ff': '107,242,255', '#f2f9ff': '242,249,255' };
for (const fly of BRAIN_FIREFLIES) {
  const point = projectPoint3D(sampleBrainFireflyPosition(fly, 0), fireflyCamera);
  ok(ribbonBaseline.stats.marks.some((mark) => Math.abs(mark.x - point.sx) < 1e-6
    && Math.abs(mark.y - point.sy) < 1e-6 && mark.r >= 2.15
    && mark.tone.startsWith(`rgba(${fireflyRgb[fly.tone]},`)),
  'each precomputed firefly head is rendered at its live 3D position');
}
const farParticleFrame = mockContext(640, 224);
renderInfinityBrain(farParticleFrame.ctx, 640, 224, { ...ribbonOnlyOpts,
  particles: [{ u0: 0.5, v: 0.8, speed: 0, size: 1.5, phase: 0, alpha: 0.5, tone: '#6bf2ff' }] });
const crossingParticleFrame = mockContext(640, 224);
renderInfinityBrain(crossingParticleFrame.ctx, 640, 224, { ...ribbonOnlyOpts,
  particles: [{ u0: Math.PI / 2, v: 0.8, speed: 0, size: 1.5, phase: 0,
    alpha: 0.5, tone: '#6bf2ff' }] });
const farMark = addedMarks(farParticleFrame.stats.marks, ribbonBaseline.stats.marks);
const ignitedMark = addedMarks(crossingParticleFrame.stats.marks, ribbonBaseline.stats.marks);
eq(farMark.length, 1, 'one isolated ribbon particle draws one micro-mark');
eq(ignitedMark.length, 1, 'one center-crossing particle draws one micro-mark');
ok(farMark[0].tone.startsWith('rgba(107,242,255,'), 'outer ribbon retains its cyan tone');
ok(/rgba\((242,249,255|255,176,163|255,100,84),/.test(ignitedMark[0].tone),
  'center-crossing ribbon particle ignites rose-crimson or white-hot');
ok(ignitedMark[0].alpha > farMark[0].alpha + 0.2,
  'center-crossing ribbon particle brightens dramatically');
ok(ignitedMark[0].r > farMark[0].r * 1.12,
  'center-crossing ribbon particle swells visibly');
const isolated = mockContext(640, 224);
const isolatedResult = renderInfinityBrain(isolated.ctx, 640, 224,
  { ...renderOpts, particles: [], memoryOrbs: [], transparentBg: true });
ok(isolated.stats.strokes <= 12 && isolated.stats.lines <= 8,
  'isolated spheres and comets have no guide rails');
eq(isolated.stats.largeDiscs, 0, 'Brain and major nodes have no solid discs');
eq(isolated.stats.lines, 0, 'isolated particle spheres use no line segments');
eq(isolated.stats.strokes, 0, 'isolated particle spheres use no hard circular outlines');
eq(isolated.stats.shadowViolations, 0, 'isolated particles never use shadow blur');
const ambientNodes = buildMajorNodes(THINK_STAGES, { ambient: true, activeStageIdx: 3 });
ok(ambientNodes.slice(1).every((node) => node.state === 'idle' || node.state === 'done'),
  'all six ambient cognitive knots remain calm');
const ambient = mockContext(640, 224);
renderInfinityBrain(ambient.ctx, 640, 224,
  { ...renderOpts, particles: [], memoryOrbs: [], transparentBg: true, ambient: true });
ok(ambient.stats.marks.length > 150, 'ambient keeps its particle spheres and traveling comets alive');
ok(rgbMarks(ambient.stats, 255, 192, 92).length >= 12,
  'ambient keeps amber brain fireflies dancing without an active stage beacon');
ok(Math.max(...ambient.stats.marks.map((mark) => mark.alpha)) <= 0.88,
  'ambient luminance stays at 88 percent');
ok(Math.max(...isolated.stats.marks.map((mark) => mark.alpha)) > 0.88,
  'active luminance reaches full brilliance');
eq(ambient.stats.largeDiscs, 0, 'ambient stays pure particle with no solid discs');
eq(ambient.stats.shadowViolations, 0, 'ambient never uses shadow blur');
const pulseBaseOpts = { ...renderOpts, particles: [], memoryOrbs: [], transparentBg: true,
  timeSec: 1.25, replayProgress: 0 };
const coreCalm = mockContext(640, 224);
const calmCoreResult = renderInfinityBrain(coreCalm.ctx, 640, 224, pulseBaseOpts);
const calmBrainRadius = calmCoreResult.hitTargets.find((target) => target.id === 'brain').r;
const coreCross = mockContext(640, 224);
const crossCoreResult = renderInfinityBrain(coreCross.ctx, 640, 224,
  { ...pulseBaseOpts, replayProgress: 0.25 / 1.45 });
const excitedBrainRadius = crossCoreResult.hitTargets.find((target) => target.id === 'brain').r;
ok(excitedBrainRadius > calmBrainRadius + 3,
  'comet crossing expands both shells of the 550W brain sphere');
const shockwaveMarks = rgbMarks(coreCross.stats, 255, 176, 163).filter((mark) =>
  mark.alpha >= 0.71 && mark.alpha <= 0.73 && mark.r >= 1.5 && mark.r < 2);
eq(shockwaveMarks.length, 16,
  'comet crossing emits a 16-particle crimson brain shockwave');
for (const node of nodes.slice(1)) {
  const baselineU = node.u + Math.PI / 3;
  ok(angularDist(baselineU, node.u) > 0.34, `${node.id} baseline comet is clear of its node`);
  const baselineFrame = mockContext(640, 224);
  const baselineResult = renderInfinityBrain(baselineFrame.ctx, 640, 224,
    { ...pulseBaseOpts, replayProgress: baselineU / (1.45 * Math.PI * 2) });
  const baselineRadius = baselineResult.hitTargets.find((target) => target.id === node.id).r;
  const igniteFrame = mockContext(640, 224);
  const igniteResult = renderInfinityBrain(igniteFrame.ctx, 640, 224,
    { ...pulseBaseOpts, replayProgress: node.u / (1.45 * Math.PI * 2) });
  const igniteRadius = igniteResult.hitTargets.find((target) => target.id === node.id).r;
  if (node.id === 'tools') near(igniteRadius, baselineRadius,
    'already-active TOOLS orb stays at its 0.155 world-unit radius');
  else ok(igniteRadius > baselineRadius + 1.5,
    `${node.id} particle sphere expands when the comet passes through`);
  if (node.id === 'memory') {
    const center = igniteResult.hitTargets.find((target) => target.id === node.id);
    const around = (stats) => rgbMarks(stats, 98, 242, 156).filter((mark) =>
      Math.hypot(mark.x - center.sx, mark.y - center.sy) < 48);
    ok(around(igniteFrame.stats).length >= around(baselineFrame.stats).length + 6,
      'MEMORY ignition emits six green radial spark particles');
  }
}
const streamOrbs = [0.15, 0.85, Math.PI + 0.15, Math.PI + 0.85].map((u, idx) => ({
  id: `recall-${idx}`, kind: 'soul', label: `RECALL ${idx}`, detail: '',
  u, v: 0.2, tone: '#a355ee', hit: false, ghost: false,
}));
const emptyMemoryFrame = mockContext(640, 224);
renderInfinityBrain(emptyMemoryFrame.ctx, 640, 224,
  { ...pulseBaseOpts, ambient: true, memoryOrbs: [] });
const idleRecallFrame = mockContext(640, 224);
const idleRecallResult = renderInfinityBrain(idleRecallFrame.ctx, 640, 224,
  { ...pulseBaseOpts, ambient: true, memoryOrbs: streamOrbs });
const quietMemoryFrame = mockContext(640, 224);
renderInfinityBrain(quietMemoryFrame.ctx, 640, 224,
  { ...pulseBaseOpts, ambient: false, memoryOrbs: streamOrbs });
const memoryTint = (stats) => rgbMarks(stats, 163, 85, 238);
eq(memoryTint(emptyMemoryFrame.stats).length, 0, 'empty memory frame has no recall-colored particles');
ok(memoryTint(idleRecallFrame.stats).length >= memoryTint(quietMemoryFrame.stats).length + 16,
  'ambient mode runs two eight-droplet recall streams from non-hit star-orbs');
const brainTarget = idleRecallResult.hitTargets.find((target) => target.id === 'brain');
const orbTargets = idleRecallResult.hitTargets.filter((target) => target.id.startsWith('recall-'));
const streamPathMarks = memoryTint(idleRecallFrame.stats).filter((mark) => orbTargets.some((orb) => {
  const dx = brainTarget.sx - orb.sx, dy = brainTarget.sy - orb.sy;
  const fraction = ((mark.x - orb.sx) * dx + (mark.y - orb.sy) * dy) / (dx * dx + dy * dy);
  const side = Math.abs((mark.x - orb.sx) * dy - (mark.y - orb.sy) * dx) / Math.hypot(dx, dy);
  return mark.r >= 1 && mark.r <= 1.5 && fraction > 0.12 && fraction < 0.88 && side < 1;
}));
ok(streamPathMarks.length >= 6, 'idle memory micro-particles visibly travel toward the brain');
const hitMemoryFrame = mockContext(640, 224);
renderInfinityBrain(hitMemoryFrame.ctx, 640, 224,
  { ...pulseBaseOpts, ambient: false, memoryOrbs: streamOrbs.map((orb) => ({ ...orb, hit: true })) });
ok(memoryTint(hitMemoryFrame.stats).length >= memoryTint(quietMemoryFrame.stats).length + 32,
  'active mode fires an eight-droplet stream from every hit memory orb');
for (const target of isolatedResult.hitTargets) {
  const nearby = isolated.stats.marks.filter((mark) => Math.hypot(mark.x - target.sx, mark.y - target.sy)
    < (target.kind === 'brain' ? 42 : 23));
  ok(nearby.length >= (target.kind === 'brain' ? 164 : 36), `${target.id} is sculpted from a dense sphere`);
}
const stageCompact = mockContext(352, 124);
const compactResult = renderInfinityBrain(stageCompact.ctx, 352, 124, { ...renderOpts, transparentBg: true, compact: true });
ok(stageCompact.stats.clears >= 1, 'compact stage clears transparent frame');
eq(stageCompact.stats.fullFills, 0, 'compact stage never paints opaque backdrop');
ok(compactResult.hitTargets.length >= 7, 'compact stage exposes nodes');
const stageFull = mockContext(900, 560);
const fullResult = renderInfinityBrain(stageFull.ctx, 900, 560, { ...renderOpts, transparentBg: true, fullStage: true });
ok(stageFull.stats.clears >= 1, 'full stage clears transparent frame');
eq(stageFull.stats.fullFills, 0, 'full stage never paints opaque backdrop');
ok(fullResult.hitTargets.length >= 7, 'full stage exposes nodes');
eq(stageFull.stats.shadowViolations, 0, 'full stage never blurs');

const brain = deckResult.hitTargets.find((target) => target.id === 'brain');
const soul = deckResult.hitTargets.find((target) => target.id === 'soul-1');
eq(findHitTarget([brain], brain.sx, brain.sy)?.id, 'brain', 'brain center hover');
eq(findHitTarget([soul], soul.sx, soul.sy)?.id, 'soul-1', 'star-orb center hover');
eq(findHitTarget([brain], brain.sx + brain.r + 2, brain.sy, 3)?.id, 'brain', 'hover pad');
eq(findHitTarget(deckResult.hitTargets, -10000, -10000), null, 'far hover miss');
const hoveredFrame = mockContext(640, 224);
renderInfinityBrain(hoveredFrame.ctx, 640, 224, { ...ribbonOnlyOpts, hoveredId: 'brain' });
eq(hoveredFrame.stats.strokes, 0, 'hover feedback remains a sparse soft-sprite constellation');

// A fake OffscreenCanvas exercises the browser blit path without requiring a DOM in Node.
eq(getParticleSprite(deck.ctx, '#ff6454'), null, 'mock context without drawImage uses DOM-free fallback');
const hadOffscreen = Object.hasOwn(globalThis, 'OffscreenCanvas');
const originalOffscreen = globalThis.OffscreenCanvas;
const gradients = [];
let spritesCreated = 0;
globalThis.OffscreenCanvas = class {
  constructor(width, height) { this.width = width; this.height = height; spritesCreated += 1; }
  getContext() {
    return {
      createRadialGradient(...args) {
        const gradient = { args, stops: [], addColorStop(at, color) { this.stops.push([at, color]); } };
        gradients.push(gradient);
        return gradient;
      },
      fillRect() {},
    };
  }
};
try {
  const gpu = mockContext(640, 224, true);
  gpu.ctx.globalAlpha = 0.73;
  renderInfinityBrain(gpu.ctx, 640, 224, ribbonOnlyOpts);
  ok(gpu.stats.images.length > 400, 'browser path blits every shell and comet particle');
  eq(new Set(gpu.stats.images.map((mark) => mark.sprite)).size, 1,
    'browser path samples one shared atlas texture');
  eq(new Set(gpu.stats.images.map((mark) => mark.sx)).size, 6,
    'browser path uses all six atlas color tiles');
  eq(gpu.stats.fills, 0, 'browser particle rendering uses no square fallback fills');
  eq(gpu.ctx.globalAlpha, 0.73, 'canvas alpha is restored after browser rendering');
  eq(spritesCreated, 1, 'all six palette sprites share one atlas canvas');
  const redSprite = getParticleSprite(gpu.ctx, '#ff6454');
  eq(redSprite, getParticleSprite(gpu.ctx, '#ff6454'), 'sprite cache reuses one canvas per tone');
  eq(redSprite, getParticleSprite(gpu.ctx, '#6bf2ff'), 'six tones use the same GPU texture');
  eq(redSprite.width, 96, 'atlas width holds six 16-pixel tiles');
  eq(redSprite.height, 16, 'atlas height is 16 pixels');
  eq(spritesCreated, 1, 'reusing a palette tone does not redraw the atlas');
  deep(gradients[0].args, [8, 8, 0, 8, 8, 8], 'sprite uses centered radial gradient');
  deep(gradients[0].stops.map(([at]) => at), [0, 0.24, 0.55, 1],
    'sprite has bright core, saturated middle, soft halo, transparent edge');
  ok(gradients.every((gradient) => gradient.stops[0][1] === 'rgba(255,255,255,1.0)'),
    'every palette sprite has a white-hot pinpoint');
} finally {
  if (hadOffscreen) globalThis.OffscreenCanvas = originalOffscreen;
  else delete globalThis.OffscreenCanvas;
}

// The legacy canvas signature and stream token contract remain callable.
eq(THINK_STAGES.length, 6, 'six thinking stages');
const state = { phaseIdx: 3, memoryHits: 4, toolCount: 1, activeToolLabel: 'SAG search', route: 'LOCAL', model: 'MOSS' };
const tokens = buildStreamTokens(state);
ok(tokens.includes('0x550W'), 'legacy stream prefix');
ok(tokens.some((token) => token.includes('MEM:04')), 'legacy memory count');
ok(tokens.some((token) => token.startsWith('CRC:')), 'legacy CRC token');
const legacyCtx = mockContext(352, 124);
const canvas = { width: 352, height: 124, getBoundingClientRect: () => ({ width: 352, height: 124 }) };
let emittedTargets = null;
drawQuantumPulseMatrix(legacyCtx.ctx, canvas, state, 1250, {
  dpr: 1, reduced: false, onHitTargets(targets) { emittedTargets = targets; },
});
ok(legacyCtx.stats.clears >= 1, 'legacy stage canvas clears');
eq(legacyCtx.stats.fullFills, 0, 'legacy stage canvas stays transparent');
eq(legacyCtx.stats.shadowViolations, 0, 'legacy stage canvas never blurs');
ok(Array.isArray(emittedTargets) && emittedTargets.some((target) => target.id === 'brain'), 'stage hover targets callback');
const directCtx = mockContext(352, 124);
const directResult = drawQuantumPulseMatrix(directCtx.ctx, 352, 124, { ...state, memoryHits: 2 }, {
  dpr: 1, full: false, yaw: 0, pitch: 0, timeSec: 1.25,
  memoryFragments: fragments,
});
ok(directCtx.stats.clears >= 1, 'direct size signature clears transparent stage');
eq(directCtx.stats.fullFills, 0, 'direct size signature stays transparent');
ok(directResult.hitTargets.some((target) => target.id === 'soul-1'), 'live stage retains real fragments');
ok(directResult.hitTargets.filter((target) => target.id.startsWith('live-memory-') && target.hit).length === 2,
  'live memory count lights count-only signal orbs');
const defaultAngle = drawQuantumPulseMatrix(mockContext(352, 124).ctx, 352, 124, state, { full: false, timeSec: 1.25 });
const directPerceive = directResult.hitTargets.find((target) => target.id === 'perceive');
const defaultPerceive = defaultAngle.hitTargets.find((target) => target.id === 'perceive');
ok(Math.abs(directPerceive.sx - defaultPerceive.sx) > 1e-3 || Math.abs(directPerceive.sy - defaultPerceive.sy) > 1e-3,
  'explicit zero yaw and pitch remain valid');

const engineSource = readFileSync(new URL('./fui/public/js/brain/infinity-particle-engine.js', import.meta.url), 'utf8');
ok(!/\.\s*shadowBlur\s*=/.test(engineSource), 'particle engine never sets ctx.shadowBlur');
ok(!/\bfillCircle\s*\(/.test(engineSource), 'no solid painted circular core');
ok(!/\bstrokeCircle\s*\(/.test(engineSource), 'no continuous circular border rails');

console.log(`INFINITY_BRAIN_OK · ${assertions} deterministic assertions`);
