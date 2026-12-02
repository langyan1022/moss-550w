/** Shared, DOM-free Ma Zhao infinity particle brain for both 550W canvases. */
const TAU = Math.PI * 2;
const PAL = Object.freeze({
  void: '#010305', cyan: '#5ce6ff', white: '#dfeaf0', green: '#52e58c',
  amber: '#ffb444', red: '#ff5c4d', redHi: '#ff9a8b',
});
const PAL_RGB = Object.freeze({
  [PAL.cyan]: [92, 230, 255], [PAL.white]: [223, 234, 240],
  [PAL.green]: [82, 229, 140], [PAL.amber]: [255, 180, 68],
  [PAL.red]: [255, 92, 77], [PAL.redHi]: [255, 154, 139],
});
const COLOR_STYLES = new Map(Object.entries(PAL_RGB).map(([tone, rgb]) => [tone,
  Array.from({ length: 101 }, (_, alpha) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(alpha / 100).toFixed(2)})`)]));
const DEFAULT_SHAPE = Object.freeze({ a: 2.15, b: 1.7, cDepth: 0.65, ribbonW: 0.24 });
const STAGE_SPECS = Object.freeze([
  ['perceive', 0.68 * Math.PI, 'PERCEIVE'],
  ['memory', 1.0 * Math.PI, 'MEMORY'],
  ['route', 1.32 * Math.PI, 'ROUTE'],
  ['tools', 1.68 * Math.PI, 'TOOLS'],
  ['synthesize', 0, 'SYNTH'],
  ['affect', 0.32 * Math.PI, 'AFFECT'],
]);
const KIND_TONE = Object.freeze({ soul: PAL.cyan, sag: PAL.green, rsi: PAL.amber, blocked: PAL.red });
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const rgba = (hex, alpha) => {
  let styles = COLOR_STYLES.get(hex);
  if (!styles) {
    const h = String(hex).replace('#', '');
    const rgb = [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0,
      parseInt(h.slice(4, 6), 16) || 0];
    styles = Array.from({ length: 101 }, (_, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(a / 100).toFixed(2)})`);
    COLOR_STYLES.set(hex, styles);
  }
  return styles[Math.round(clamp(alpha, 0, 1) * 100)];
};

function makeFibonacciSphere(count) {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Object.freeze(Array.from({ length: count }, (_, idx) => {
    const y = 1 - (idx + 0.5) * 2 / count;
    const radius = Math.sqrt(1 - y * y), angle = idx * golden;
    return Object.freeze({ x: Math.cos(angle) * radius, y, z: Math.sin(angle) * radius });
  }));
}
const BRAIN_SPHERE = makeFibonacciSphere(48);
const MAJOR_SPHERE = makeFibonacciSphere(16);
const ORB_CLUSTER = makeFibonacciSphere(6);

function samplePointInto(angle, cross, a, b, cDepth, ribbonW, out) {
  const s = Math.sin(angle), c = Math.cos(angle), s2 = s * s, den = 1 + s2;
  const px = a * c / den, py = b * s * c / den, pz = cDepth * s;
  if (cross === 0 || ribbonW === 0) {
    out.x = px; out.y = py; out.z = pz;
    return out;
  }
  // Analytic tangent avoids two extra centerline samples for every stardust point.
  const den2 = den * den;
  let tx = -a * s * (3 - s2) / den2;
  let ty = b * (1 - 3 * s2) / den2;
  let tz = cDepth * c;
  const tLen = Math.hypot(tx, ty, tz) || 1;
  tx /= tLen; ty /= tLen; tz /= tLen;
  let nx = -ty, ny = tx;
  const nLen = Math.hypot(nx, ny) || 1;
  nx /= nLen; ny /= nLen;
  const bx = -tz * ny, by = tz * nx, bz = tx * ny - ty * nx;
  const twist = angle * 0.5, co = Math.cos(twist), si = Math.sin(twist);
  const offset = cross * ribbonW;
  out.x = px + offset * (co * nx + si * bx);
  out.y = py + offset * (co * ny + si * by);
  out.z = pz + offset * si * bz;
  return out;
}

/** Bernoulli centerline with a continuously half-twisted three-dimensional ribbon. */
export function sampleInfinityPoint(u, v = 0, opts = {}) {
  return samplePointInto(finite(u, 0), clamp(finite(v, 0), -1, 1),
    finite(opts.a, DEFAULT_SHAPE.a), finite(opts.b, DEFAULT_SHAPE.b),
    finite(opts.cDepth, DEFAULT_SHAPE.cDepth), finite(opts.ribbonW, DEFAULT_SHAPE.ribbonW), {});
}

/** Positive rotated z is closer to the camera. Camera coordinates are CSS pixels. */
export function projectPoint3D(pt, camera = {}) {
  const yaw = finite(camera.yaw, 0), pitch = finite(camera.pitch, 0);
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const x0 = finite(pt?.x, 0), y0 = finite(pt?.y, 0), z0 = finite(pt?.z, 0);
  const x1 = cy * x0 + sy * z0, z1 = -sy * x0 + cy * z0;
  const y1 = cp * y0 - sp * z1, z = sp * y0 + cp * z1;
  const distance = Math.max(0.1, finite(camera.distance, 5.2));
  const focalLength = finite(camera.focalLength, finite(camera.scale, 1) * distance);
  const scale = focalLength / Math.max(0.1, distance - z);
  const depthRange = Math.max(0.1, finite(camera.depthRange, 2.4));
  return {
    sx: finite(camera.cx, 0) + x1 * scale,
    sy: finite(camera.cy, 0) - y1 * scale,
    z, scale, depthNorm: clamp(0.5 + z / (2 * depthRange), 0, 1),
  };
}

function projectRenderPoint(pt, camera, out) {
  const x1 = camera.cyaw * pt.x + camera.syaw * pt.z;
  const z1 = -camera.syaw * pt.x + camera.cyaw * pt.z;
  const y1 = camera.cpitch * pt.y - camera.spitch * z1;
  const z = camera.spitch * pt.y + camera.cpitch * z1;
  const scale = camera.focalLength / Math.max(0.1, camera.distance - z);
  out.sx = camera.cx + x1 * scale;
  out.sy = camera.cy - y1 * scale;
  out.z = z;
  out.scale = scale;
  out.depthNorm = clamp(0.5 + z / 4.8, 0, 1);
  return out;
}

function prng(seed) {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let x = value;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seed once and reuse across frames; u alone advances during animation. */
export function createInfinityParticles(count = 560) {
  const total = clamp(Math.floor(finite(count, 560)), 0, 2000), random = prng(0x5500c0de);
  return Array.from({ length: total }, (_, idx) => {
    const u0 = TAU * (idx + random() * 0.74) / Math.max(1, total);
    const v = (random() + random() + random()) / 1.5 - 1;
    const speed = 0.035 + random() * 0.12;
    const size = 0.6 + random() * 1.3, phase = random() * TAU;
    const alpha = 0.14 + random() * 0.74;
    const nexus = Math.abs(Math.cos(u0)) < 0.55;
    const roll = random();
    const tone = nexus ? (roll < 0.11 ? (roll < 0.03 ? PAL.redHi : PAL.amber)
      : roll < 0.89 ? PAL.cyan : PAL.white) : (roll < 0.78 ? PAL.cyan : PAL.white);
    return { u0, v, speed, size, phase, tone, alpha };
  });
}

const normalizeKey = (value) => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, '');
const itemKeys = (value) => {
  if (value && typeof value === 'object') {
    return [value.id, value.label, value.name, value.title, value.rule_id, value.entity_id,
      value.rule, value.statement, value.detail, value.key, value.value]
      .map(normalizeKey).filter(Boolean);
  }
  const raw = String(value ?? '');
  const taggedId = raw.match(/\b[LE]#(\d+)\b/i)?.[1];
  const keyValue = raw.includes('=') ? raw.split('=', 2) : [];
  return [raw, taggedId, ...keyValue].map(normalizeKey).filter(Boolean);
};
const itemLabel = (value) => value && typeof value === 'object'
  ? String(value.label || value.name || value.title || value.id || value.rule_id || value.entity_id || 'MEMORY')
  : String(value ?? 'MEMORY');
const TRACE_FIELDS = Object.freeze([
  ['soulHits', 'soul'], ['sagHits', 'sag'], ['rsiApplied', 'rsi'], ['rsiSuppressed', 'blocked'],
]);

/** Real fragments plus unmatched turn hits; 14 quiet ghosts only when there is no memory. */
export function buildMemoryOrbs(fragments = [], traceRec = null) {
  const entries = Array.isArray(fragments) ? fragments.filter((f) => f && typeof f === 'object') : [];
  const hits = TRACE_FIELDS.flatMap(([field, kind]) => {
    const values = traceRec?.[field] ?? traceRec?.[field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
    return (Array.isArray(values) ? values : []).map((value) => ({ kind, value, keys: itemKeys(value) }));
  });
  const matched = new Set();
  const actual = entries.map((f, idx) => {
    const kind = KIND_TONE[f.kind] ? f.kind : 'soul';
    const keys = [f.id, f.label, f.detail].map(normalizeKey).filter(Boolean);
    const hit = hits.some((entry, hitIdx) => {
      const same = entry.kind === kind && entry.keys.some((key) => keys.some((own) =>
        key === own || (key.length >= 5 && own.includes(key)) || (own.length >= 5 && key.includes(own))
        || (/^\d{2,}$/.test(key) && own.endsWith(key))));
      if (same) matched.add(hitIdx);
      return same;
    });
    return {
      id: String(f.id ?? `${kind}-${idx}`), kind, label: String(f.label || f.id || kind.toUpperCase()),
      detail: String(f.detail || ''), hit: Boolean(f.hit || hit), tone: KIND_TONE[kind], ghost: false,
    };
  });
  hits.forEach((entry, idx) => {
    if (matched.has(idx)) return;
    const label = itemLabel(entry.value);
    const key = entry.keys[0] || String(idx);
    if (actual.some((f) => f.kind === entry.kind && itemKeys(f).includes(key))) return;
    actual.push({
      id: String(entry.value?.id || `${entry.kind}-hit-${idx}`), kind: entry.kind,
      label, detail: 'TURN HIT', hit: true, tone: KIND_TONE[entry.kind], ghost: false,
    });
  });
  if (!actual.length) {
    for (let i = 0; i < 14; i += 1) {
      const kind = i < 7 ? 'soul' : 'sag';
      actual.push({ id: `standby-${i + 1}`, kind, label: 'STANDBY MEMORY', detail: '',
        hit: false, tone: i % 4 === 0 ? PAL.white : KIND_TONE[kind], ghost: true });
    }
  }
  const left = actual.filter((f) => f.kind === 'soul');
  const right = actual.filter((f) => f.kind !== 'soul');
  const place = (group, start) => group.forEach((orb, idx) => {
    orb.u = (start + ((idx + 0.5) / group.length) * 0.84 * Math.PI) % TAU;
    orb.v = [-0.58, 0.34, 0.72, -0.12][idx % 4];
  });
  place(left, 0.58 * Math.PI);
  place(right, 1.58 * Math.PI);
  return actual;
}

export function buildMajorNodes(stages = [], opts = {}) {
  const source = Array.isArray(stages) ? stages : [];
  const active = clamp(Math.round(finite(opts.activeStageIdx, 0)), 0, STAGE_SPECS.length - 1);
  return [
    { id: 'brain', label: '550W BRAIN', detail: 'RED OPTICAL CORE', x: 0, y: 0, z: 0, idx: -1, state: 'core' },
    ...STAGE_SPECS.map(([id, u, label], idx) => {
      const input = source.find((stage) => stage?.id === id) || source[idx] || {};
      const point = sampleInfinityPoint(u);
      return {
        id, u, ...point, idx, label: String(input.name || input.short || label),
        detail: String(input.sub || input.detail || input.short || label),
        state: opts.isError && idx === active ? 'error' : (idx === active ? 'active' : (idx < active || input.fired ? 'done' : 'idle')),
      };
    }),
  ];
}

function strokeCircle(ctx, x, y, r, tone, alpha = 1, lineWidth = 0.65) {
  ctx.strokeStyle = rgba(tone, alpha); ctx.lineWidth = lineWidth;
  ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
}
function fillCircle(ctx, x, y, r, tone, alpha = 1) {
  ctx.fillStyle = rgba(tone, alpha);
  ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
}
function drawDot(ctx, x, y, size, tone, alpha) {
  ctx.fillStyle = rgba(tone, alpha);
  ctx.fillRect(x - size * 0.5, y - size * 0.5, size, size);
}
function strokeSegment(ctx, x0, y0, x1, y1, tone, alpha = 1, lineWidth = 0.65) {
  ctx.strokeStyle = rgba(tone, alpha); ctx.lineWidth = lineWidth;
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
}
function drawOrb(ctx, orb, world, p, camera, sec) {
  const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
  const alpha = orb.hit ? 0.90 : (orb.ghost ? 0.35 : 0.52);
  const hazeR = (orb.hit ? 5.4 : 3.7) * (0.8 + p.depthNorm * 0.4);
  strokeCircle(ctx, p.sx, p.sy, hazeR, tone, orb.hit ? 0.24 : 0.14);
  const spin = sec * 0.58 + finite(orb.u, 0), co = Math.cos(spin), si = Math.sin(spin);
  const satelliteWorld = { x: 0, y: 0, z: 0 }, satellite = {};
  ORB_CLUSTER.forEach((offset, idx) => {
    satelliteWorld.x = world.x + (offset.x * co + offset.z * si) * 0.038;
    satelliteWorld.y = world.y + offset.y * 0.038;
    satelliteWorld.z = world.z + (-offset.x * si + offset.z * co) * 0.038;
    projectRenderPoint(satelliteWorld, camera, satellite);
    drawDot(ctx, satellite.sx, satellite.sy, 0.8 + (idx % 3) * 0.2,
      idx % 3 === 0 ? PAL.white : tone, alpha * (0.55 + satellite.depthNorm * 0.3));
  });
  drawDot(ctx, p.sx, p.sy, orb.hit ? 1.8 : 1.2, PAL.white, alpha);
  if (orb.hit) {
    strokeSegment(ctx, p.sx - 3, p.sy, p.sx + 3, p.sy, PAL.white, 0.45, 0.5);
    strokeSegment(ctx, p.sx, p.sy - 3, p.sx, p.sy + 3, PAL.white, 0.45, 0.5);
  }
}

function drawStageNode(ctx, node, p, compact, fullStage, sec, midline, width, height) {
  const marked = node.state === 'active' || node.state === 'error';
  const r = (marked ? 0.14 : 0.10) * p.scale;
  const tone = node.state === 'error' ? PAL.red : node.state === 'active' ? PAL.amber
    : node.state === 'done' ? PAL.green : PAL.cyan;
  if (marked) strokeCircle(ctx, p.sx, p.sy, r + 3 + Math.sin(sec * 2.2) * 1.1, tone, 0.26);
  drawDot(ctx, p.sx, p.sy, 1.6, marked ? PAL.white : tone, marked ? 0.92 : 0.62);
  ctx.font = `${compact ? 8.5 : 9}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = p.sy > midline ? 'bottom' : 'top';
  ctx.fillStyle = rgba(node.state === 'error' ? PAL.amber : marked ? PAL.white : PAL.cyan,
    marked ? 0.92 : (node.state === 'done' ? 0.68 : 0.55));
  const fontPx = compact ? 8.5 : 9;
  const labelWidth = ctx.measureText?.(node.label)?.width || node.label.length * fontPx * 0.62;
  const labelX = clamp(p.sx, 8 + labelWidth * 0.5, width - 8 - labelWidth * 0.5);
  const labelY = clamp(p.sy + (p.sy > midline ? -r - 7 : r + 7), 13, height - 12);
  ctx.fillText(node.label, labelX, labelY);
  return r;
}

function drawBrainCore(ctx, p, compact, width, height) {
  fillCircle(ctx, p.sx, p.sy, 1.1, PAL.redHi, 0.42);
  drawDot(ctx, p.sx, p.sy, 1.1, PAL.white, 0.96);
  for (let i = 0; i < 4; i += 1) {
    const a = i * Math.PI / 2;
    strokeSegment(ctx, p.sx + Math.cos(a) * 5, p.sy + Math.sin(a) * 5,
      p.sx + Math.cos(a) * 8, p.sy + Math.sin(a) * 8, PAL.redHi, 0.35, 0.5);
  }
  ctx.font = `${compact ? 8.5 : 9}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillStyle = rgba(PAL.redHi, 0.82);
  const labelWidth = ctx.measureText?.('550W BRAIN')?.width || 61;
  ctx.fillText('550W BRAIN', clamp(p.sx, 8 + labelWidth * 0.5, width - 8 - labelWidth * 0.5),
    clamp(p.sy + p.scale * 0.29 + 11, 13, height - 12));
}

function drawHitStream(ctx, p, core, tone, sec, orbIdx) {
  const travel = (sec * 0.48 + orbIdx * 0.17) % 1;
  for (let i = 0; i < 8; i += 1) {
    const fraction = (travel + i * 0.095) % 1;
    drawDot(ctx, p.sx + (core.sx - p.sx) * fraction,
      p.sy + (core.sy - p.sy) * fraction, 0.55 + 0.35 * (1 - i / 8), tone,
      0.24 * (1 - i / 8) * (0.45 + 0.55 * fraction));
  }
}

const DRAW_POOL = [];
function addEntry(drawList, kind, z = 0) {
  const idx = drawList.length;
  const entry = DRAW_POOL[idx] || (DRAW_POOL[idx] = {});
  entry.kind = kind; entry.z = z;
  drawList.push(entry);
  return entry;
}

function addSphereParticles(drawList, camera, world, points, radius, spin, tone, alpha, isBrain) {
  const co = Math.cos(spin), si = Math.sin(spin);
  const location = { x: 0, y: 0, z: 0 };
  points.forEach((unit, idx) => {
    const x = unit.x * co + unit.z * si, z = -unit.x * si + unit.z * co;
    location.x = world.x + x * radius;
    location.y = world.y + unit.y * radius;
    location.z = world.z + z * radius;
    const entry = addEntry(drawList, 0);
    projectRenderPoint(location, camera, entry);
    const color = isBrain ? (idx % 9 === 0 ? PAL.white : idx % 3 === 0 ? PAL.redHi : PAL.red)
      : (idx % 5 === 0 ? PAL.white : tone);
    const size = isBrain ? 1.1 + (idx % 5) * 0.25 : 0.9 + (idx % 4) * 0.18;
    entry.x = entry.sx; entry.y = entry.sy;
    entry.size = size; entry.tone = color;
    entry.alpha = alpha * (0.46 + entry.depthNorm * 0.54);
  });
}

const DEFAULT_PARTICLES = Object.freeze({
  desktop: createInfinityParticles(560), compact: createInfinityParticles(320), fullStage: createInfinityParticles(460),
});
const STANDBY_ORBS = buildMemoryOrbs();

/** Draws one high-DPI-ready CSS-pixel frame and returns pointer targets. */
export function renderInfinityBrain(ctx, width, height, opts = {}) {
  const w = Math.max(1, finite(width, 640)), h = Math.max(1, finite(height, 224));
  if (!ctx) return { hitTargets: [] };
  const compact = Boolean(opts.compact), fullStage = Boolean(opts.fullStage);
  const sec = opts.reducedMotion ? 0.42 : finite(opts.timeSec, 0);
  const baseScale = Math.min(w * (compact ? 0.20 : fullStage ? 0.19 : 0.195),
    h * (compact ? 0.495 : fullStage ? 0.42 : 0.528), Math.max(1, h - 16) / (fullStage ? 1.3 : 1.75));
  const yaw = finite(opts.yaw, 0.28), pitch = finite(opts.pitch, 0.26);
  const camera = {
    cx: w * 0.5, cy: h * (compact ? 0.445 : fullStage ? 0.49 : 0.443),
    distance: 5.2, focalLength: baseScale * 5.2,
    cyaw: Math.cos(yaw), syaw: Math.sin(yaw), cpitch: Math.cos(pitch), spitch: Math.sin(pitch),
  };
  const hitTargets = [], drawList = [];
  ctx.save();
  if (opts.transparentBg) ctx.clearRect(0, 0, w, h);
  else {
    ctx.fillStyle = PAL.void; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = rgba(PAL.cyan, 0.08);
    for (let x = 20; x < w; x += 44) for (let y = 18; y < h; y += 34) {
      ctx.fillRect(x, y, 1, 1);
    }
  }
  const core = projectRenderPoint({ x: 0, y: 0, z: 0 }, camera, {});
  const particles = Array.isArray(opts.particles) ? opts.particles
    : DEFAULT_PARTICLES[compact ? 'compact' : fullStage ? 'fullStage' : 'desktop'];
  const ribbonWorld = { x: 0, y: 0, z: 0 };
  particles.forEach((particle) => {
    const u = finite(particle.u0, 0) + sec * finite(particle.speed, 0);
    const v = clamp(finite(particle.v, 0), -1, 1);
    samplePointInto(u, v, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, ribbonWorld);
    const entry = addEntry(drawList, 0);
    projectRenderPoint(ribbonWorld, camera, entry);
    const tone = particle.tone || PAL.cyan;
    entry.x = entry.sx; entry.y = entry.sy;
    entry.size = clamp(finite(particle.size, 1) * (0.8 + entry.depthNorm * 0.4), 0.6, 1.9);
    entry.alpha = finite(particle.alpha, 0.65) * (0.36 + entry.depthNorm * 0.64)
      * (1 - 0.55 * Math.abs(v));
    entry.tone = tone;
  });
  const orbs = Array.isArray(opts.memoryOrbs) ? opts.memoryOrbs : STANDBY_ORBS;
  orbs.forEach((orb, orbIdx) => {
    const world = sampleInfinityPoint(finite(orb.u, 0), finite(orb.v, 0));
    const p = projectRenderPoint(world, camera, {});
    const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
    const target = {
      id: String(orb.id), kind: orb.kind || 'memory', label: String(orb.label || 'MEMORY'),
      detail: String(orb.detail || ''), sx: p.sx, sy: p.sy,
      r: (compact ? 5 : 6.5) * (0.8 + p.depthNorm * 0.4), hit: Boolean(orb.hit),
    };
    hitTargets.push(target);
    if (orb.hit) {
      const stream = addEntry(drawList, 4, Math.min(p.z, core.z) - 0.01);
      stream.p = p; stream.core = core; stream.tone = tone; stream.sec = sec; stream.orbIdx = orbIdx;
    }
    const star = addEntry(drawList, 1, p.z);
    star.orb = orb; star.world = world; star.p = p; star.camera = camera; star.sec = sec;
  });
  const nodes = buildMajorNodes(opts.stages, opts);
  nodes.forEach((node) => {
    const p = projectRenderPoint(node, camera, {});
    const marked = node.state === 'active' || node.state === 'error';
    const r = node.id === 'brain' ? p.scale * 0.29 + 4 : p.scale * (marked ? 0.14 : 0.10) + 4;
    hitTargets.push({ id: node.id, kind: node.id === 'brain' ? 'brain' : 'node',
      label: node.label, detail: node.detail, sx: p.sx, sy: p.sy, r, hit: node.state === 'active' });
    if (node.id === 'brain') {
      addSphereParticles(drawList, camera, node, BRAIN_SPHERE, 0.29, sec * 0.45,
        PAL.red, 0.96, true);
      addEntry(drawList, 3, p.z + 0.002).p = p;
    } else {
      const tone = node.state === 'error' ? PAL.red : node.state === 'active' ? PAL.amber
        : node.state === 'done' ? PAL.green : PAL.cyan;
      addSphereParticles(drawList, camera, node, MAJOR_SPHERE, marked ? 0.14 : 0.10,
        sec * 0.6 + node.idx * 0.38, tone, marked ? 0.94 : node.state === 'done' ? 0.70 : 0.55, false);
      const knot = addEntry(drawList, 2, p.z + 0.001);
      knot.node = node; knot.p = p;
    }
  });
  const inReplay = Number.isFinite(Number(opts.replayProgress)) && Number(opts.replayProgress) < 1;
  const baseU = (inReplay ? Number(opts.replayProgress) * 1.45 : sec * 0.34) * TAU;
  for (let i = 0; i < 3; i += 1) {
    const u = baseU + i * TAU / 3;
    const tone = opts.isError && i === 0 ? PAL.red : i === 1 ? PAL.amber : PAL.cyan;
    for (let trail = 9; trail >= 0; trail -= 1) {
      samplePointInto(u - trail * 0.027, 0, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
        DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, ribbonWorld);
      const entry = addEntry(drawList, 0);
      projectRenderPoint(ribbonWorld, camera, entry);
      entry.z += 0.001; entry.x = entry.sx; entry.y = entry.sy;
      entry.size = 2.2 - trail * (1.6 / 9);
      entry.alpha = 0.92 - trail * (0.84 / 9);
      entry.tone = trail === 0 ? PAL.white : tone;
    }
  }
  drawList.sort((a, b) => a.z - b.z);
  for (const entry of drawList) {
    if (entry.kind === 0) drawDot(ctx, entry.x, entry.y, entry.size, entry.tone, entry.alpha);
    else if (entry.kind === 1) drawOrb(ctx, entry.orb, entry.world, entry.p, entry.camera, entry.sec);
    else if (entry.kind === 2) drawStageNode(ctx, entry.node, entry.p, compact, fullStage, sec, camera.cy, w, h);
    else if (entry.kind === 3) drawBrainCore(ctx, entry.p, compact, w, h);
    else drawHitStream(ctx, entry.p, entry.core, entry.tone, entry.sec, entry.orbIdx);
  }
  const hovered = hitTargets.find((target) => target.id === opts.hoveredId);
  if (hovered) {
    const tone = hovered.kind === 'brain' || hovered.kind === 'blocked' ? PAL.red : PAL.white;
    strokeCircle(ctx, hovered.sx, hovered.sy, hovered.r + 4, tone, 0.84);
    for (let i = 0; i < 4; i += 1) {
      const a = (i + 0.5) * Math.PI / 2, r0 = hovered.r + 7, r1 = r0 + 5;
      strokeSegment(ctx, hovered.sx + Math.cos(a) * r0, hovered.sy + Math.sin(a) * r0,
        hovered.sx + Math.cos(a) * r1, hovered.sy + Math.sin(a) * r1, tone, 0.9);
    }
  }
  if (opts.headerLeft || opts.headerRight) {
    ctx.font = `${compact ? 8 : 10}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textBaseline = 'top'; ctx.fillStyle = rgba(PAL.cyan, 0.7);
    if (opts.headerLeft) { ctx.textAlign = 'left'; ctx.fillText(String(opts.headerLeft), 8, 7); }
    if (opts.headerRight) { ctx.textAlign = 'right'; ctx.fillText(String(opts.headerRight), w - 8, 7); }
  }
  ctx.restore();
  return { hitTargets };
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
