/** Small Canvas2D fallback for the WebGL2 infinity brain. Pure model exports remain public. */
import {
  PAL, KIND_TONE, buildMajorNodes, buildMemoryOrbs, createInfinityParticles,
  projectPoint3D, sampleCoupledRibbonPoint, sampleInfinityPoint,
} from './infinity-brain-model.js';

export {
  PAL, KIND_TONE, BRAIN_OUTER_SHELL, BRAIN_INNER_CORE, MAJOR_SPHERE,
  BRAIN_FIREFLIES, sampleBrainFireflyPosition, sampleCoupledRibbonPoint,
  angularDist, sampleInfinityPoint, projectPoint3D, createInfinityParticles,
  buildMemoryOrbs, buildMajorNodes,
} from './infinity-brain-model.js';

const TAU = Math.PI * 2;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const finite = (n, fallback) => Number.isFinite(Number(n)) ? Number(n) : fallback;
const DEFAULT_PARTICLES = createInfinityParticles(120);
const STANDBY_ORBS = buildMemoryOrbs();

/** Kept as a callable export; the removed sprite atlas has no Canvas2D replacement. */
export function getParticleSprite() { return null; }

function dot(ctx, x, y, size, tone, alpha = 1) {
  ctx.globalAlpha = clamp(alpha, 0, 1);
  ctx.fillStyle = tone;
  ctx.fillRect(x - size * 0.5, y - size * 0.5, size, size);
}

function cameraFor(width, height, opts) {
  const compact = Boolean(opts.compact), full = Boolean(opts.fullStage);
  const scale = Math.min(width * (compact ? 0.20 : full ? 0.19 : 0.195),
    height * (compact ? 0.495 : full ? 0.42 : 0.528),
    Math.max(1, height - 16) / (full ? 1.3 : 1.75));
  return {
    yaw: finite(opts.yaw, 0.28), pitch: finite(opts.pitch, 0.26),
    cx: width * 0.5, cy: height * (compact ? 0.445 : full ? 0.49 : 0.443),
    distance: 5.2, scale,
  };
}

function targetFor(item, point, radius, kind, hit = false) {
  return {
    id: String(item.id), kind, label: String(item.label || item.id),
    detail: String(item.detail || ''), sx: point.sx, sy: point.sy, r: radius, hit,
  };
}

/** Draws a bounded number of simple marks, even when a caller supplies a dense GPU particle set. */
function drawRibbon(ctx, camera, particles, sec, opts) {
  const count = Math.min(120, particles.length);
  const progress = finite(opts.replayProgress, 1);
  const motion = progress < 1 ? progress * TAU * 0.75 : sec * 0.45;
  for (let i = 0; i < count; i += 1) {
    const particle = particles[Math.floor(i * particles.length / count)];
    const world = sampleCoupledRibbonPoint(finite(particle.u0, 0) + motion
      + sec * finite(particle.speed, 0) * 0.12,
    finite(particle.v, 0), sec, finite(particle.phase, 0));
    const point = projectPoint3D(world, camera);
    const tone = world.brainProximity > 0.6 ? PAL.redHi : particle.tone || PAL.cyan;
    dot(ctx, point.sx, point.sy, clamp(finite(particle.size, 1.5), 1, 2.5),
      tone, clamp(finite(particle.alpha, 0.7) * (0.55 + point.depthNorm * 0.4), 0.25, 1));
  }
}

function drawMemory(ctx, camera, orbs, compact, targets, hoveredId) {
  for (const orb of orbs) {
    const point = projectPoint3D(sampleInfinityPoint(finite(orb.u, 0), finite(orb.v, 0)), camera);
    const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
    const radius = (compact ? 5 : 6.5) * (0.8 + point.depthNorm * 0.4);
    const hit = Boolean(orb.hit);
    dot(ctx, point.sx, point.sy, hit ? 5 : 3, tone, hit ? 1 : orb.ghost ? 0.5 : 0.75);
    if (hit) dot(ctx, point.sx, point.sy, 1.8, PAL.white);
    const target = targetFor(orb, point, radius, orb.kind || 'memory', hit);
    targets.push(target);
    if (target.id === hoveredId) drawSelection(ctx, target, tone);
  }
}

function drawSelection(ctx, target, tone) {
  for (let i = 0; i < 8; i += 1) {
    const a = i * TAU / 8;
    dot(ctx, target.sx + Math.cos(a) * (target.r + 5),
      target.sy + Math.sin(a) * (target.r + 5), 2, tone, 0.9);
  }
}

function drawNodes(ctx, camera, opts, width, height, targets) {
  const nodes = buildMajorNodes(opts.stages, opts);
  const compact = Boolean(opts.compact);
  for (const node of nodes) {
    const point = projectPoint3D(node, camera);
    const brain = node.id === 'brain';
    const active = node.state === 'active' || node.state === 'error';
    const tone = brain ? PAL.redHi : node.state === 'error' ? PAL.red
      : active ? PAL.amber : node.state === 'done' ? PAL.green : PAL.cyan;
    const radius = brain ? Math.max(9, camera.scale * 0.18) : compact ? 6 : 7;
    dot(ctx, point.sx, point.sy, brain ? 7 : active ? 5 : 4, tone, brain || active ? 1 : 0.8);
    if (brain) dot(ctx, point.sx, point.sy, 2.2, PAL.white);
    const target = targetFor(node, point, radius, brain ? 'brain' : 'stage');
    targets.push(target);
    if (target.id === opts.hoveredId) drawSelection(ctx, target, tone);
    ctx.globalAlpha = brain || active ? 0.95 : 0.72;
    ctx.fillStyle = tone;
    ctx.font = compact ? '8px ui-monospace, monospace' : '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(node.label,
      clamp(point.sx, 40, width - 40), clamp(point.sy + radius + 5, 9, height - 12));
  }
}

/** Draws one CSS-pixel fallback frame and returns stable pointer metadata. */
export function renderInfinityBrain(ctx, width, height, opts = {}) {
  const w = Math.max(1, finite(width, 640)), h = Math.max(1, finite(height, 224));
  if (!ctx) return { rendered: false, hitTargets: [] };
  const sec = opts.reducedMotion ? 0.42 : finite(opts.timeSec, 0);
  const camera = cameraFor(w, h, opts);
  const targets = [];
  ctx.save();
  if (opts.transparentBg) ctx.clearRect(0, 0, w, h);
  else { ctx.globalAlpha = 1; ctx.fillStyle = PAL.void; ctx.fillRect(0, 0, w, h); }
  drawRibbon(ctx, camera,
    Array.isArray(opts.particles) ? opts.particles : DEFAULT_PARTICLES, sec, opts);
  drawMemory(ctx, camera,
    Array.isArray(opts.memoryOrbs) ? opts.memoryOrbs : STANDBY_ORBS,
    Boolean(opts.compact), targets, opts.hoveredId);
  drawNodes(ctx, camera, opts, w, h, targets);
  if (opts.headerLeft || opts.headerRight) {
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = PAL.cyan;
    ctx.font = opts.compact ? '8px ui-monospace, monospace' : '10px ui-monospace, monospace';
    ctx.textBaseline = 'top';
    if (opts.headerLeft) { ctx.textAlign = 'left'; ctx.fillText(String(opts.headerLeft), 8, 7); }
    if (opts.headerRight) { ctx.textAlign = 'right'; ctx.fillText(String(opts.headerRight), w - 8, 7); }
  }
  ctx.restore();
  return { rendered: true, hitTargets: targets };
}

export function findHitTarget(hitTargets, x, y, pad = 6) {
  if (!Array.isArray(hitTargets)) return null;
  const px = finite(x, NaN), py = finite(y, NaN), extra = Math.max(0, finite(pad, 6));
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  let best = null, score = Infinity;
  for (const target of hitTargets) {
    const radius = Math.max(0, finite(target.r, 0)) + extra;
    const dist = Math.hypot(px - finite(target.sx, Infinity), py - finite(target.sy, Infinity));
    if (dist <= radius) {
      const nextScore = dist / Math.max(radius, 1) - (target.kind === 'brain' ? 0.08 : 0);
      if (nextScore < score) { score = nextScore; best = target; }
    }
  }
  return best;
}
