/** Pure geometry and memory model for the Canvas2D infinity fallback. */
const TAU = Math.PI * 2;
export const PAL = Object.freeze({
  void: '#010305', cyan: '#6bf2ff', white: '#f2f9ff', green: '#62f29c',
  amber: '#ffc05c', red: '#ff6454', redHi: '#ffb0a3',
});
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
export const KIND_TONE = Object.freeze({ soul: PAL.cyan, sag: PAL.green, rsi: PAL.amber, blocked: PAL.red });
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;

function makeFibonacciSphere(count) {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Object.freeze(Array.from({ length: count }, (_, idx) => {
    const y = 1 - (idx + 0.5) * 2 / count;
    const radius = Math.sqrt(1 - y * y), angle = idx * golden;
    return Object.freeze({ x: Math.cos(angle) * radius, y, z: Math.sin(angle) * radius });
  }));
}
const BRAIN_RING = Object.freeze(Array.from({ length: 32 }, (_, idx) => {
  const a = (idx % 16 + 0.5) * TAU / 16;
  const x = idx < 16 ? Math.cos(a) : 0.22 * Math.sin(a);
  const y = idx < 16 ? 0.22 * Math.sin(a) : Math.cos(a);
  const z = Math.sqrt(1 - 0.22 ** 2) * Math.sin(a);
  const length = Math.hypot(x, y, z);
  return Object.freeze({ x: x / length, y: y / length, z: z / length });
}));
export const BRAIN_OUTER_SHELL = Object.freeze([...makeFibonacciSphere(96), ...BRAIN_RING]);
export const BRAIN_INNER_CORE = makeFibonacciSphere(36);
export const MAJOR_SPHERE = makeFibonacciSphere(36);
const ORB_CLUSTER = makeFibonacciSphere(6);
const FIREFLY_RANDOM = prng(0x5500f17e);
export const BRAIN_FIREFLIES = Object.freeze(Array.from({ length: 24 }, (_, idx) => Object.freeze({
  inc: 0.22 + FIREFLY_RANDOM() * 1.18,
  ascNode: idx * TAU / 24 + FIREFLY_RANDOM() * 0.32,
  radius: 0.35 + FIREFLY_RANDOM() * 0.19,
  ecc: 0.08 + FIREFLY_RANDOM() * 0.16,
  speed: 0.75 + FIREFLY_RANDOM() * 0.80,
  phase: FIREFLY_RANDOM() * TAU,
  bobFreq: 1.3 + FIREFLY_RANDOM() * 2.7,
  tone: [PAL.redHi, PAL.amber, PAL.cyan, PAL.white][idx % 4],
})));

export function sampleBrainFireflyPosition(firefly, sec, excite = 0, out = {}) {
  const angle = firefly.phase + sec * firefly.speed * (1 + 0.18 * excite);
  const radius = firefly.radius * (1 - firefly.ecc * Math.cos(angle));
  const a = radius * Math.cos(angle), b = radius * Math.sin(angle);
  const ca = Math.cos(firefly.ascNode), sa = Math.sin(firefly.ascNode);
  const ci = Math.cos(firefly.inc), si = Math.sin(firefly.inc);
  const bob = 0.014 * Math.sin(sec * firefly.bobFreq + firefly.phase);
  out.x = ca * a - sa * ci * b;
  out.y = sa * a + ca * ci * b + bob;
  out.z = si * b + 0.5 * bob;
  return out;
}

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
  const table = new Float32Array((RIBBON_SAMPLES + 1) * 8);
  const center = {}, edge = {};
  for (let i = 0; i <= RIBBON_SAMPLES; i += 1) {
    const angle = i * RIBBON_PERIOD / RIBBON_SAMPLES;
    samplePointInto(angle, 0, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, center);
    samplePointInto(angle, 1, DEFAULT_SHAPE.a, DEFAULT_SHAPE.b,
      DEFAULT_SHAPE.cDepth, DEFAULT_SHAPE.ribbonW, edge);
    const offset = i * 8;
    table[offset] = center.x; table[offset + 1] = center.y; table[offset + 2] = center.z;
    table[offset + 3] = edge.x - center.x;
    table[offset + 4] = edge.y - center.y;
    table[offset + 5] = edge.z - center.z;
    const wrapped = angle % TAU;
    let nearestIdx = Math.round(wrapped * 3 / Math.PI);
    if (nearestIdx === 6) nearestIdx = 0;
    const delta = Math.abs(wrapped - ORDERED_NODE_U[nearestIdx]);
    table[offset + 6] = Math.max(0, 1 - Math.abs(Math.cos(angle)) / 0.36);
    table[offset + 7] = Math.max(0, 1 - Math.min(delta, TAU - delta) / 0.22);
  }
  return table;
})();

/** Motion sample used by both the river and its packets; out is reusable per frame. */
export function sampleCoupledRibbonPoint(u, v, sec, phase = 0, out = {}) {
  let position = (u % RIBBON_PERIOD) * (RIBBON_SAMPLES / RIBBON_PERIOD);
  if (position < 0) position += RIBBON_SAMPLES;
  const index = position | 0, fraction = position - index;
  const left = index * 8, right = left + 8;
  const brainProximity = RIBBON_BASIS[left + 6]
    + (RIBBON_BASIS[right + 6] - RIBBON_BASIS[left + 6]) * fraction;
  const nodeProximity = RIBBON_BASIS[left + 7]
    + (RIBBON_BASIS[right + 7] - RIBBON_BASIS[left + 7]) * fraction;
  const vLive = clamp(v + Math.sin(sec * 1.7 + phase) * 0.14, -1, 1);
  const vEffective = vLive * (1 - 0.68 * brainProximity) * (1 - 0.18 * nodeProximity);
  out.x = RIBBON_BASIS[left] + (RIBBON_BASIS[right] - RIBBON_BASIS[left]) * fraction
    + vEffective * (RIBBON_BASIS[left + 3]
      + (RIBBON_BASIS[right + 3] - RIBBON_BASIS[left + 3]) * fraction);
  out.y = RIBBON_BASIS[left + 1] + (RIBBON_BASIS[right + 1] - RIBBON_BASIS[left + 1]) * fraction
    + vEffective * (RIBBON_BASIS[left + 4]
      + (RIBBON_BASIS[right + 4] - RIBBON_BASIS[left + 4]) * fraction);
  out.z = RIBBON_BASIS[left + 2] + (RIBBON_BASIS[right + 2] - RIBBON_BASIS[left + 2]) * fraction
    + vEffective * (RIBBON_BASIS[left + 5]
      + (RIBBON_BASIS[right + 5] - RIBBON_BASIS[left + 5]) * fraction);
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
