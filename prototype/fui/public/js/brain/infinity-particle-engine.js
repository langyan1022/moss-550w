/** Shared, DOM-free Ma Zhao infinity particle brain for both 550W canvases. */
const TAU = Math.PI * 2;
const PAL = Object.freeze({
  void: '#010305', cyan: '#6bf2ff', white: '#f2f9ff', green: '#62f29c',
  amber: '#ffc05c', red: '#ff6454', redHi: '#ffb0a3',
});
const PAL_RGB = Object.freeze({
  [PAL.cyan]: [107, 242, 255], [PAL.white]: [242, 249, 255],
  [PAL.green]: [98, 242, 156], [PAL.amber]: [255, 192, 92],
  [PAL.red]: [255, 100, 84], [PAL.redHi]: [255, 176, 163],
});
const COLOR_STYLES = new Map(Object.entries(PAL_RGB).map(([tone, rgb]) => [tone,
  Array.from({ length: 101 }, (_, alpha) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(alpha / 100).toFixed(2)})`)]));
const NODE_FONT = '9px "JetBrains Mono", ui-monospace, monospace';
const NODE_FONT_COMPACT = '8.5px "JetBrains Mono", ui-monospace, monospace';
const HEADER_FONT = '10px "JetBrains Mono", ui-monospace, monospace';
const HEADER_FONT_COMPACT = '8px "JetBrains Mono", ui-monospace, monospace';
const DEFAULT_SHAPE = Object.freeze({ a: 2.15, b: 1.7, cDepth: 0.65, ribbonW: 0.24 });
const STAGE_SPECS = Object.freeze([
  ['perceive', 0.68 * Math.PI, 'PERCEIVE'],
  ['memory', 1.0 * Math.PI, 'MEMORY'],
  ['route', 1.32 * Math.PI, 'ROUTE'],
  ['tools', 1.68 * Math.PI, 'TOOLS'],
  ['synthesize', 0, 'SYNTH'],
  ['affect', 0.32 * Math.PI, 'AFFECT'],
]);
const ORDERED_NODE_U = Object.freeze([0, 0.32 * Math.PI, 0.68 * Math.PI,
  Math.PI, 1.32 * Math.PI, 1.68 * Math.PI]);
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

function samplePointInto(angle, cross, a, b, cDepth, ribbonW, out,
  s = Math.sin(angle), c = Math.cos(angle)) {
  const s2 = s * s, den = 1 + s2;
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
  const tLen = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
  tx /= tLen; ty /= tLen; tz /= tLen;
  let nx = -ty, ny = tx;
  const nLen = Math.sqrt(nx * nx + ny * ny) || 1;
  nx /= nLen; ny /= nLen;
  const bx = -tz * ny, by = tz * nx, bz = tx * ny - ty * nx;
  const twist = angle * 0.5, co = Math.cos(twist), si = Math.sin(twist);
  const offset = cross * ribbonW;
  out.x = px + offset * (co * nx + si * bx);
  out.y = py + offset * (co * ny + si * by);
  out.z = pz + offset * si * bz;
  return out;
}

// One-time 4π basis keeps the Möbius side vector's sign change at each 2π loop.
const RIBBON_SAMPLES = 4096;
const RIBBON_PERIOD = TAU * 2;
const RIBBON_BASIS = (() => {
  const table = new Float32Array((RIBBON_SAMPLES + 1) * 6);
  const center = {}, edge = {};
  for (let i = 0; i <= RIBBON_SAMPLES; i += 1) {
    const angle = i * RIBBON_PERIOD / RIBBON_SAMPLES;
    samplePointInto(angle, 0, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, center);
    samplePointInto(angle, 1, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, edge);
    const offset = i * 6;
    table[offset] = center.x; table[offset + 1] = center.y; table[offset + 2] = center.z;
    table[offset + 3] = edge.x - center.x;
    table[offset + 4] = edge.y - center.y;
    table[offset + 5] = edge.z - center.z;
  }
  return table;
})();
function sampleDisplayPointInto(angle, cross, out) {
  let position = (angle % RIBBON_PERIOD) * (RIBBON_SAMPLES / RIBBON_PERIOD);
  if (position < 0) position += RIBBON_SAMPLES;
  const index = position | 0, fraction = position - index;
  const left = index * 6, right = left + 6;
  const x = RIBBON_BASIS[left] + (RIBBON_BASIS[right] - RIBBON_BASIS[left]) * fraction;
  const y = RIBBON_BASIS[left + 1] + (RIBBON_BASIS[right + 1] - RIBBON_BASIS[left + 1]) * fraction;
  const z = RIBBON_BASIS[left + 2] + (RIBBON_BASIS[right + 2] - RIBBON_BASIS[left + 2]) * fraction;
  out.x = x + cross * (RIBBON_BASIS[left + 3]
    + (RIBBON_BASIS[right + 3] - RIBBON_BASIS[left + 3]) * fraction);
  out.y = y + cross * (RIBBON_BASIS[left + 4]
    + (RIBBON_BASIS[right + 4] - RIBBON_BASIS[left + 4]) * fraction);
  out.z = z + cross * (RIBBON_BASIS[left + 5]
    + (RIBBON_BASIS[right + 5] - RIBBON_BASIS[left + 5]) * fraction);
  return out;
}

/** Motion sample used by both the river and its packets; out is reusable per frame. */
export function sampleCoupledRibbonPoint(u, v, sec, phase = 0, out = {}) {
  const c = Math.cos(u);
  const brainProximity = Math.max(0, 1 - Math.abs(c) / 0.36);
  let wrapped = u % TAU;
  if (wrapped < 0) wrapped += TAU;
  let nearestIdx = Math.round(wrapped * 3 / Math.PI);
  if (nearestIdx === 6) nearestIdx = 0;
  const delta = Math.abs(wrapped - ORDERED_NODE_U[nearestIdx]);
  const nearest = Math.min(delta, TAU - delta);
  const nodeProximity = Math.max(0, 1 - nearest / 0.22);
  const vLive = clamp(v + Math.sin(sec * 1.7 + phase) * 0.14, -1, 1);
  const vEffective = vLive * (1 - 0.68 * brainProximity) * (1 - 0.18 * nodeProximity);
  sampleDisplayPointInto(u, vEffective, out);
  // The display ribbon crosses the core, while the exported base geometry keeps its depth-separated strands.
  out.z *= 1 - 0.87 * brainProximity;
  out.vLive = vLive; out.vEffective = vEffective;
  out.brainProximity = brainProximity; out.nodeProximity = nodeProximity;
  return out;
}

export function angularDist(a, b) {
  const delta = Math.abs(a - b) % TAU;
  return Math.min(delta, TAU - delta);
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

/** Seed once and reuse across frames; u flows while v receives a small live wave. */
export function createInfinityParticles(count = 560) {
  const total = clamp(Math.floor(finite(count, 560)), 0, 2000), random = prng(0x5500c0de);
  return Array.from({ length: total }, (_, idx) => {
    const u0 = TAU * (idx + random() * 0.74) / Math.max(1, total);
    const v = (random() + random() + random()) / 1.5 - 1;
    const speed = idx % 5 === 0 ? 0.95 + random() * 0.40 : 0.38 + random() * 0.46;
    const size = 0.85 + random() * 1.4, phase = random() * TAU;
    const alpha = 0.42 + random() * 0.56;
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
        state: opts.ambient ? (idx % 2 ? 'done' : 'idle')
          : opts.isError && idx === active ? 'error' : (idx === active ? 'active' : (idx < active || input.fired ? 'done' : 'idle')),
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
const ORB_WORLD = { x: 0, y: 0, z: 0 }, ORB_PROJECTED = {};
function drawOrb(ctx, orb, world, p, camera, sec, streamPower) {
  const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
  const pulse = streamPower * (0.55 + 0.45 * Math.sin(sec * 5.2 + orb.u) ** 2);
  const alpha = clamp((orb.hit ? 0.98 : (orb.ghost ? 0.52 : 0.66)) + pulse * 0.24, 0, 1);
  const hazeR = (orb.hit ? 5.4 : 3.7) * (0.8 + p.depthNorm * 0.4) * (1 + pulse * 0.22);
  strokeCircle(ctx, p.sx, p.sy, hazeR, tone,
    clamp((orb.hit ? 0.40 : orb.ghost ? 0.24 : 0.30) + pulse * 0.18, 0, 0.6));
  const spin = sec * 0.58 + finite(orb.u, 0), co = Math.cos(spin), si = Math.sin(spin);
  const spread = 0.038 * (1 + pulse * 0.2);
  for (let idx = 0; idx < ORB_CLUSTER.length; idx += 1) {
    const offset = ORB_CLUSTER[idx];
    ORB_WORLD.x = world.x + (offset.x * co + offset.z * si) * spread;
    ORB_WORLD.y = world.y + offset.y * spread;
    ORB_WORLD.z = world.z + (-offset.x * si + offset.z * co) * spread;
    projectRenderPoint(ORB_WORLD, camera, ORB_PROJECTED);
    drawDot(ctx, ORB_PROJECTED.sx, ORB_PROJECTED.sy, 0.95 + (idx % 3) * 0.18,
      idx % 3 === 0 ? PAL.white : tone, alpha * (0.55 + ORB_PROJECTED.depthNorm * 0.3));
  }
  drawDot(ctx, p.sx, p.sy, (orb.hit ? 2.1 : 1.3) * (1 + pulse * 0.15), PAL.white, alpha);
  if (orb.hit) {
    for (let i = 0; i < 4; i += 1) {
      const angle = i * Math.PI / 2;
      drawDot(ctx, p.sx + Math.cos(angle) * 3.3, p.sy + Math.sin(angle) * 3.3,
        0.85, PAL.white, 0.44);
    }
  }
}

function drawStageNode(ctx, node, p, compact, fullStage, sec, midline, width, height) {
  const marked = node.state === 'active' || node.state === 'error';
  const r = node.renderRadius * p.scale;
  const tone = node.state === 'error' ? PAL.red : node.state === 'active' ? PAL.amber
    : node.state === 'done' ? PAL.green : PAL.cyan;
  drawDot(ctx, p.sx, p.sy, 1.85, marked ? PAL.white : tone, marked ? 1 : 0.78);
  ctx.font = compact ? NODE_FONT_COMPACT : NODE_FONT;
  ctx.textAlign = 'center'; ctx.textBaseline = p.sy > midline ? 'bottom' : 'top';
  ctx.fillStyle = rgba(node.state === 'error' ? PAL.amber : marked ? PAL.white : PAL.cyan,
    marked ? 1 : 0.78);
  const fontPx = compact ? 8.5 : 9;
  const labelWidth = node.label.length * fontPx * 0.62;
  const labelX = clamp(p.sx, 8 + labelWidth * 0.5, width - 8 - labelWidth * 0.5);
  const labelY = clamp(p.sy + (p.sy > midline ? -r - 7 : r + 7), 13, height - 12);
  ctx.fillText(node.label, labelX, labelY);
  return r;
}

function drawBrainCore(ctx, p, compact, width, height, brainExcite, brainRadius) {
  fillCircle(ctx, p.sx, p.sy, 1.6, PAL.redHi, 0.65 + brainExcite * 0.3);
  drawDot(ctx, p.sx, p.sy, 1.3, PAL.white, 1);
  for (let i = 0; i < 4; i += 1) {
    const a = i * Math.PI / 2;
    drawDot(ctx, p.sx + Math.cos(a) * 6.5, p.sy + Math.sin(a) * 6.5,
      0.85, PAL.redHi, 0.48 + brainExcite * 0.38);
  }
  ctx.font = compact ? NODE_FONT_COMPACT : NODE_FONT;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillStyle = rgba(PAL.redHi, 0.94);
  const labelWidth = 61;
  ctx.fillText('550W BRAIN', clamp(p.sx, 8 + labelWidth * 0.5, width - 8 - labelWidth * 0.5),
    clamp(p.sy + p.scale * brainRadius + 11, 13, height - 12));
}

function drawHitStream(ctx, p, core, tone, sec, orbIdx, strength) {
  const travel = (sec * 0.48 + orbIdx * 0.17) % 1;
  for (let i = 0; i < 8; i += 1) {
    const fraction = (travel + i * 0.095) % 1;
    drawDot(ctx, p.sx + (core.sx - p.sx) * fraction,
      p.sy + (core.sy - p.sy) * fraction, 0.55 + 0.35 * (1 - i / 8), tone,
      strength * 0.44 * (1 - i / 8) * (0.45 + 0.55 * fraction));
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

function addSphereParticles(drawList, camera, world, points, radius, spin, tone, isBrain, excite, location) {
  const co = Math.cos(spin), si = Math.sin(spin);
  for (let idx = 0; idx < points.length; idx += 1) {
    const unit = points[idx];
    const x = unit.x * co + unit.z * si, z = -unit.x * si + unit.z * co;
    location.x = world.x + x * radius;
    location.y = world.y + unit.y * radius;
    location.z = world.z + z * radius;
    const entry = addEntry(drawList, 0);
    projectRenderPoint(location, camera, entry);
    const color = isBrain ? (idx % 9 === 0 ? PAL.white : idx % 3 === 0 ? PAL.redHi : PAL.red)
      : (idx % 5 === 0 ? PAL.white : tone);
    const size = isBrain ? 1.3 + (idx % 5) * 0.275 : 1.05 + (idx % 4) * (0.8 / 3);
    entry.x = entry.sx; entry.y = entry.sy;
    entry.size = size; entry.tone = color;
    entry.alpha = clamp((isBrain ? 0.72 + entry.depthNorm * 0.24
      : 0.64 + entry.depthNorm * 0.24) + excite * (isBrain ? 0.2 : 0.24), 0, 1);
  }
}

const DEFAULT_PARTICLES = Object.freeze({
  desktop: createInfinityParticles(560), compact: createInfinityParticles(320), fullStage: createInfinityParticles(460),
});
const STANDBY_ORBS = buildMemoryOrbs();
const EMPTY_STAGE = Object.freeze({});
const FRAME_STATES = new WeakMap();
const byDepth = (a, b) => a.z - b.z;
function getFrameState(ctx) {
  let state = FRAME_STATES.get(ctx);
  if (state) return state;
  const hitTargets = [];
  state = {
    camera: {}, core: {}, ribbonWorld: {}, point: {}, drawList: [], hitTargets,
    hitPool: [], nodes: Array.from({ length: 7 }, () => ({})),
    nodePoints: Array.from({ length: 7 }, () => ({})),
    cometU: [0, 0, 0], preparedOrbs: null, result: { hitTargets },
  };
  FRAME_STATES.set(ctx, state);
  return state;
}
function addHitTarget(state) {
  const index = state.hitTargets.length;
  const target = state.hitPool[index] || (state.hitPool[index] = {});
  state.hitTargets.push(target);
  return target;
}

/** Draws one high-DPI-ready CSS-pixel frame and returns pointer targets. */
export function renderInfinityBrain(ctx, width, height, opts = {}) {
  const w = Math.max(1, finite(width, 640)), h = Math.max(1, finite(height, 224));
  if (!ctx) return { hitTargets: [] };
  const compact = Boolean(opts.compact), fullStage = Boolean(opts.fullStage), ambient = Boolean(opts.ambient);
  const sec = opts.reducedMotion ? 0.42 : finite(opts.timeSec, 0);
  const baseScale = Math.min(w * (compact ? 0.20 : fullStage ? 0.19 : 0.195),
    h * (compact ? 0.495 : fullStage ? 0.42 : 0.528), Math.max(1, h - 16) / (fullStage ? 1.3 : 1.75));
  const yaw = finite(opts.yaw, 0.28), pitch = finite(opts.pitch, 0.26);
  const state = getFrameState(ctx), camera = state.camera;
  camera.cx = w * 0.5; camera.cy = h * (compact ? 0.445 : fullStage ? 0.49 : 0.443);
  camera.distance = 5.2; camera.focalLength = baseScale * 5.2;
  camera.cyaw = Math.cos(yaw); camera.syaw = Math.sin(yaw);
  camera.cpitch = Math.cos(pitch); camera.spitch = Math.sin(pitch);
  const { hitTargets, drawList, ribbonWorld, cometU } = state;
  hitTargets.length = 0; drawList.length = 0;
  const cometCount = ambient ? 2 : 3;
  const progress = Number(opts.replayProgress);
  const inReplay = !ambient && Number.isFinite(progress) && progress < 1;
  const baseU = (inReplay ? progress * 1.45 : sec * 0.52 + finite(opts.cometPhaseOffset, 0)) * TAU;
  let brainExcite = 0, shockAge = 0;
  for (let i = 0; i < cometCount; i += 1) {
    const u = baseU + i * TAU / cometCount;
    cometU[i] = u;
    const excite = Math.max(0, 1 - Math.abs(Math.cos(u)) / 0.28);
    if (excite > brainExcite) {
      brainExcite = excite;
      const afterTop = ((u - Math.PI * 0.5) % TAU + TAU) % TAU;
      const afterBottom = ((u - Math.PI * 1.5) % TAU + TAU) % TAU;
      const age = Math.min(afterTop, afterBottom);
      shockAge = age < 0.28 ? age : 0;
    }
  }
  ctx.save();
  if (opts.transparentBg) ctx.clearRect(0, 0, w, h);
  else {
    ctx.fillStyle = PAL.void; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = rgba(PAL.cyan, 0.08);
    for (let x = 20; x < w; x += 44) for (let y = 18; y < h; y += 34) {
      ctx.fillRect(x, y, 1, 1);
    }
  }
  ctx.globalAlpha = ambient ? 0.88 : 1;
  const core = state.core;
  core.x = 0; core.y = 0; core.z = 0;
  projectRenderPoint(core, camera, core);
  const particles = Array.isArray(opts.particles) ? opts.particles
    : DEFAULT_PARTICLES[compact ? 'compact' : fullStage ? 'fullStage' : 'desktop'];
  for (let i = 0; i < particles.length; i += 1) {
    const particle = particles[i];
    const u = (Number.isFinite(particle.u0) ? particle.u0 : 0)
      + sec * (Number.isFinite(particle.speed) ? particle.speed : 0);
    sampleCoupledRibbonPoint(u, Number.isFinite(particle.v) ? particle.v : 0,
      sec, Number.isFinite(particle.phase) ? particle.phase : 0, ribbonWorld);
    const entry = addEntry(drawList, 0);
    projectRenderPoint(ribbonWorld, camera, entry);
    const brainProximity = ribbonWorld.brainProximity;
    const nodeProximity = ribbonWorld.nodeProximity;
    entry.x = entry.sx; entry.y = entry.sy;
    entry.size = clamp((Number.isFinite(particle.size) ? particle.size : 1)
      * (0.8 + entry.depthNorm * 0.4)
      * (1 + 0.42 * brainProximity), 0.85, 3.15);
    const baseAlpha = clamp(Number.isFinite(particle.alpha) ? particle.alpha : 0.70, 0.42, 0.98);
    entry.alpha = clamp(0.42 + (baseAlpha - 0.42) * (0.70 + entry.depthNorm * 0.30)
      * (1 - 0.20 * Math.abs(ribbonWorld.vEffective))
      + 0.42 * brainProximity + 0.18 * nodeProximity, 0.42, 1);
    entry.tone = brainProximity > 0.72 ? PAL.white
      : brainProximity > 0.55 ? PAL.redHi
        : brainProximity > 0.35 ? PAL.red : (particle.tone || PAL.cyan);
  }
  const orbs = Array.isArray(opts.memoryOrbs) ? opts.memoryOrbs : STANDBY_ORBS;
  if (state.preparedOrbs !== orbs) {
    for (let i = 0; i < orbs.length; i += 1) rgba(orbs[i].tone || KIND_TONE[orbs[i].kind] || PAL.cyan, 0);
    state.preparedOrbs = orbs;
  }
  const streamCycle = sec * 0.36;
  const streamA = orbs.length ? Math.floor(streamCycle) % orbs.length : -1;
  const streamB = orbs.length
    ? orbs.length <= 2 ? (streamA + 1) % orbs.length
      : (Math.floor(streamCycle + 0.5) + Math.floor(orbs.length / 2)) % orbs.length : -1;
  const streamAlphaA = 0.06 + Math.sin(Math.PI * (streamCycle % 1)) * 0.62;
  const streamAlphaB = 0.06 + Math.sin(Math.PI * ((streamCycle + 0.5) % 1)) * 0.62;
  for (let orbIdx = 0; orbIdx < orbs.length; orbIdx += 1) {
    const orb = orbs[orbIdx];
    const star = addEntry(drawList, 1);
    const world = star.world || (star.world = {}), p = star.p || (star.p = {});
    samplePointInto(finite(orb.u, 0), finite(orb.v, 0), DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, world);
    projectRenderPoint(world, camera, p);
    const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
    const target = addHitTarget(state);
    target.id = String(orb.id); target.kind = orb.kind || 'memory';
    target.label = String(orb.label || 'MEMORY'); target.detail = String(orb.detail || '');
    target.sx = p.sx; target.sy = p.sy;
    target.r = (compact ? 5 : 6.5) * (0.8 + p.depthNorm * 0.4);
    target.hit = Boolean(orb.hit);
    const streamPower = ambient
      ? Math.max(orbIdx === streamA ? streamAlphaA : 0, orbIdx === streamB ? streamAlphaB : 0)
      : orb.hit ? 1 : 0;
    if (streamPower > 0) {
      const stream = addEntry(drawList, 4, Math.min(p.z, core.z) - 0.01);
      stream.p = p; stream.core = core; stream.tone = tone; stream.sec = sec;
      stream.orbIdx = orbIdx; stream.strength = streamPower;
    }
    star.z = p.z; star.orb = orb; star.camera = camera; star.sec = sec;
    star.streamPower = streamPower;
  }
  const stageSource = Array.isArray(opts.stages) ? opts.stages : [];
  const active = clamp(Math.round(finite(opts.activeStageIdx, 0)), 0, STAGE_SPECS.length - 1);
  const brainRadius = 0.29 * (1 + 0.18 * brainExcite + 0.04 * Math.sin(sec * 2.4));
  const nodes = state.nodes;
  for (let nodeIdx = 0; nodeIdx < nodes.length; nodeIdx += 1) {
    const node = nodes[nodeIdx];
    if (nodeIdx === 0) {
      node.id = 'brain'; node.label = '550W BRAIN'; node.detail = 'RED OPTICAL CORE';
      node.x = 0; node.y = 0; node.z = 0; node.idx = -1; node.state = 'core';
    } else {
      const idx = nodeIdx - 1, spec = STAGE_SPECS[idx];
      let input = stageSource[idx];
      if (input?.id !== spec[0]) {
        for (let j = 0; j < stageSource.length; j += 1) {
          if (stageSource[j]?.id === spec[0]) { input = stageSource[j]; break; }
        }
      }
      input ||= EMPTY_STAGE;
      node.id = spec[0]; node.u = spec[1]; node.idx = idx;
      samplePointInto(spec[1], 0, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
        DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, node);
      node.label = String(input.name || input.short || spec[2]);
      node.detail = String(input.sub || input.detail || input.short || spec[2]);
      node.state = ambient ? (idx % 2 ? 'done' : 'idle')
        : opts.isError && idx === active ? 'error'
          : idx === active ? 'active' : (idx < active || input.fired ? 'done' : 'idle');
    }
    const p = state.nodePoints[nodeIdx];
    projectRenderPoint(node, camera, p);
    const marked = node.state === 'active' || node.state === 'error';
    let nodeExcite = 0;
    if (nodeIdx > 0) {
      for (let i = 0; i < cometCount; i += 1) {
        nodeExcite = Math.max(nodeExcite, 1 - angularDist(cometU[i], node.u) / 0.34);
      }
      nodeExcite = clamp(nodeExcite + 0.05 + 0.035 * Math.sin(sec * 1.6 + node.idx), 0, 1);
    }
    node.renderRadius = nodeIdx === 0 ? brainRadius
      : (marked ? 0.14 : 0.10) * (1 + 0.34 * nodeExcite);
    const target = addHitTarget(state);
    target.id = node.id; target.kind = nodeIdx === 0 ? 'brain' : 'node';
    target.label = node.label; target.detail = node.detail;
    target.sx = p.sx; target.sy = p.sy; target.r = p.scale * node.renderRadius + 4;
    target.hit = node.state === 'active';
    if (node.id === 'brain') {
      addSphereParticles(drawList, camera, node, BRAIN_SPHERE, brainRadius,
        sec * (0.45 + 0.85 * brainExcite), PAL.red, true, brainExcite, state.point);
      const label = addEntry(drawList, 3, p.z + 0.002);
      label.p = p; label.excite = brainExcite; label.radius = brainRadius;
      if (brainExcite > 0.15) {
        const shockRadius = 0.31 + 1.5 * shockAge;
        for (let spark = 0; spark < 14; spark += 1) {
          const angle = spark * TAU / 14 + sec * 0.6;
          state.point.x = Math.cos(angle) * shockRadius;
          state.point.y = Math.sin(angle) * shockRadius;
          state.point.z = Math.sin(angle * 2 + sec) * 0.035;
          const entry = addEntry(drawList, 0);
          projectRenderPoint(state.point, camera, entry);
          entry.x = entry.sx; entry.y = entry.sy; entry.size = 0.9 + (spark % 3) * 0.14;
          entry.tone = PAL.redHi;
          entry.alpha = 0.72 * brainExcite * (1 - shockAge / 0.33);
        }
      }
    } else {
      const tone = node.state === 'error' ? PAL.red : node.state === 'active' ? PAL.amber
        : node.state === 'done' ? PAL.green : PAL.cyan;
      addSphereParticles(drawList, camera, node, MAJOR_SPHERE, node.renderRadius,
        sec * (0.6 + 0.55 * nodeExcite) + node.idx * 0.38, tone, false, nodeExcite, state.point);
      if (nodeExcite > 0.25) {
        for (let spark = 0; spark < 6; spark += 1) {
          const angle = spark * TAU / 6 + sec * 0.7;
          const radius = node.renderRadius * (1.35 + 0.75 * (1 - nodeExcite));
          state.point.x = node.x + Math.cos(angle) * radius;
          state.point.y = node.y + Math.sin(angle) * radius * 0.72;
          state.point.z = node.z + Math.sin(angle * 1.7 + sec) * 0.035;
          const entry = addEntry(drawList, 0);
          projectRenderPoint(state.point, camera, entry);
          entry.x = entry.sx; entry.y = entry.sy;
          entry.size = 0.8 + (spark % 3) * 0.12; entry.tone = tone;
          entry.alpha = 0.70 * nodeExcite;
        }
      }
      const knot = addEntry(drawList, 2, p.z + 0.001);
      knot.node = node; knot.p = p;
    }
  }
  for (let i = 0; i < cometCount; i += 1) {
    const u = cometU[i];
    const tone = ambient ? (i === 0 ? PAL.cyan : PAL.green)
      : opts.isError && i === 0 ? PAL.red : i === 1 ? PAL.amber : PAL.cyan;
    for (let trail = 13; trail >= 0; trail -= 1) {
      const wake = Math.sin(sec * 5.4 + trail * 0.66 + i) * (trail / 13) * 0.16;
      sampleCoupledRibbonPoint(u - trail * 0.032, wake, sec, i * 1.7, ribbonWorld);
      const entry = addEntry(drawList, 0);
      projectRenderPoint(ribbonWorld, camera, entry);
      entry.z += 0.001; entry.x = entry.sx; entry.y = entry.sy;
      entry.size = 2.35 - trail * (1.68 / 13);
      entry.alpha = 0.98 - trail * (0.86 / 13);
      entry.tone = trail === 0 || trail % 5 === 0 ? PAL.white : tone;
    }
  }
  drawList.sort(byDepth);
  for (const entry of drawList) {
    if (entry.kind === 0) drawDot(ctx, entry.x, entry.y, entry.size, entry.tone, entry.alpha);
    else if (entry.kind === 1) drawOrb(ctx, entry.orb, entry.world, entry.p, entry.camera, entry.sec, entry.streamPower);
    else if (entry.kind === 2) drawStageNode(ctx, entry.node, entry.p, compact, fullStage, sec, camera.cy, w, h);
    else if (entry.kind === 3) drawBrainCore(ctx, entry.p, compact, w, h, entry.excite, entry.radius);
    else drawHitStream(ctx, entry.p, entry.core, entry.tone, entry.sec, entry.orbIdx, entry.strength);
  }
  let hovered = null;
  for (let i = 0; i < hitTargets.length; i += 1) {
    if (hitTargets[i].id === opts.hoveredId) { hovered = hitTargets[i]; break; }
  }
  if (hovered) {
    const tone = hovered.kind === 'brain' || hovered.kind === 'blocked' ? PAL.red : PAL.white;
    strokeCircle(ctx, hovered.sx, hovered.sy, hovered.r + 4, tone, 0.84);
    for (let i = 0; i < 4; i += 1) {
      const a = (i + 0.5) * Math.PI / 2, r = hovered.r + 9;
      drawDot(ctx, hovered.sx + Math.cos(a) * r, hovered.sy + Math.sin(a) * r,
        1, tone, 0.9);
    }
  }
  if (opts.headerLeft || opts.headerRight) {
    ctx.font = compact ? HEADER_FONT_COMPACT : HEADER_FONT;
    ctx.textBaseline = 'top'; ctx.fillStyle = rgba(PAL.cyan, 0.7);
    if (opts.headerLeft) { ctx.textAlign = 'left'; ctx.fillText(String(opts.headerLeft), 8, 7); }
    if (opts.headerRight) { ctx.textAlign = 'right'; ctx.fillText(String(opts.headerRight), w - 8, 7); }
  }
  ctx.restore();
  return state.result;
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
