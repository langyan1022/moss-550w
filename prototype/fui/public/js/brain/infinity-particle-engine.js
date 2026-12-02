/** Shared, DOM-free Ma Zhao infinity particle brain for both 550W canvases. */
const TAU = Math.PI * 2;
const PAL = Object.freeze({
  void: '#010305', cyan: '#5ce6ff', white: '#dfeaf0', green: '#52e58c',
  amber: '#ffb444', red: '#ff5c4d', redHi: '#ff9a8b', rail: '#173240',
});
const DEFAULT_SHAPE = Object.freeze({ a: 2.15, b: 1.7, cDepth: 0.65, ribbonW: 0.16 });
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
  const h = hex.replace('#', '');
  return `rgba(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)}, ${clamp(alpha, 0, 1).toFixed(3)})`;
};

function centerline(u, shape) {
  const s = Math.sin(u), c = Math.cos(u), den = 1 + s * s;
  return { x: shape.a * c / den, y: shape.b * s * c / den, z: shape.cDepth * s };
}

/** Bernoulli centerline with a continuously half-twisted three-dimensional ribbon. */
export function sampleInfinityPoint(u, v = 0, opts = {}) {
  const angle = finite(u, 0), cross = clamp(finite(v, 0), -1, 1);
  const shape = {
    a: finite(opts.a, DEFAULT_SHAPE.a), b: finite(opts.b, DEFAULT_SHAPE.b),
    cDepth: finite(opts.cDepth, DEFAULT_SHAPE.cDepth),
    ribbonW: finite(opts.ribbonW, DEFAULT_SHAPE.ribbonW),
  };
  const p = centerline(angle, shape);
  if (cross === 0 || shape.ribbonW === 0) return p;
  const eps = 0.0001;
  const before = centerline(angle - eps, shape), after = centerline(angle + eps, shape);
  let tx = after.x - before.x, ty = after.y - before.y, tz = after.z - before.z;
  const tLen = Math.hypot(tx, ty, tz) || 1;
  tx /= tLen; ty /= tLen; tz /= tLen;
  let nx = -ty, ny = tx;
  const nLen = Math.hypot(nx, ny) || 1;
  nx /= nLen; ny /= nLen;
  const bx = -tz * ny, by = tz * nx, bz = tx * ny - ty * nx;
  const twist = angle * 0.5, co = Math.cos(twist), si = Math.sin(twist);
  const offset = cross * shape.ribbonW;
  return {
    x: p.x + offset * (co * nx + si * bx),
    y: p.y + offset * (co * ny + si * by),
    z: p.z + offset * si * bz,
  };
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
export function createInfinityParticles(count = 300) {
  const total = clamp(Math.floor(finite(count, 300)), 0, 2000), random = prng(0x5500c0de);
  return Array.from({ length: total }, (_, idx) => {
    const u0 = TAU * (idx + random() * 0.74) / Math.max(1, total);
    const v = random() * 2 - 1, speed = 0.035 + random() * 0.12;
    const size = 0.55 + random() * 1.15, phase = random() * TAU;
    const nexus = Math.abs(Math.cos(u0)) < 0.31;
    const roll = random();
    const tone = nexus && roll > 0.92 ? (roll > 0.975 ? PAL.red : PAL.amber)
      : (roll > 0.87 ? PAL.white : PAL.cyan);
    return { u0, v, speed, size, phase, tone };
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

function strokeCircle(ctx, x, y, r, tone, alpha = 1) {
  ctx.strokeStyle = rgba(tone, alpha); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
}
function fillCircle(ctx, x, y, r, tone, alpha = 1) {
  ctx.fillStyle = rgba(tone, alpha);
  ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
}
function strokeSegment(ctx, x0, y0, x1, y1, tone, alpha = 1) {
  ctx.strokeStyle = rgba(tone, alpha); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
}
function drawHex(ctx, x, y, r, tone, alpha) {
  ctx.strokeStyle = rgba(tone, alpha); ctx.lineWidth = 1; ctx.beginPath();
  for (let i = 0; i < 6; i += 1) {
    const a = i * TAU / 6 - Math.PI / 6;
    const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r;
    if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py);
  }
  ctx.closePath(); ctx.stroke();
}

function drawGuideRails(ctx, camera, alpha) {
  for (const side of [-1, 1]) {
    let prev = projectPoint3D(sampleInfinityPoint(0, side), camera);
    for (let i = 1; i <= 128; i += 1) {
      const next = projectPoint3D(sampleInfinityPoint(i * TAU / 128, side), camera);
      const depth = (prev.depthNorm + next.depthNorm) * 0.5;
      strokeSegment(ctx, prev.sx, prev.sy, next.sx, next.sy, PAL.cyan, alpha * (0.15 + depth * 0.29));
      prev = next;
    }
  }
}

function drawOrb(ctx, orb, p, compact, fullStage) {
  const r = (compact ? 2.5 : fullStage ? 3.7 : 3.3) * (0.72 + p.depthNorm * 0.56);
  const baseAlpha = orb.ghost ? 0.28 : (orb.hit ? 0.95 : 0.64);
  strokeCircle(ctx, p.sx, p.sy, r + (orb.hit ? 4 : 2), orb.tone, baseAlpha * 0.58);
  if (orb.hit) strokeCircle(ctx, p.sx, p.sy, r + 6, PAL.white, 0.34);
  fillCircle(ctx, p.sx, p.sy, r, orb.tone, baseAlpha);
  fillCircle(ctx, p.sx - r * 0.25, p.sy - r * 0.25, Math.max(0.7, r * 0.36), PAL.white, baseAlpha);
  ctx.fillStyle = rgba(PAL.white, baseAlpha);
  ctx.fillRect(Math.round(p.sx - r * 0.45), Math.round(p.sy - r * 0.55), 1, 1);
  return r;
}

function drawStageNode(ctx, node, p, compact, fullStage, sec, midline, width) {
  const r = (compact ? 6.2 : fullStage ? 8.2 : 8.5) * (0.82 + p.depthNorm * 0.34);
  const tone = node.state === 'error' ? PAL.red : node.state === 'active' ? PAL.amber
    : node.state === 'done' ? PAL.green : PAL.cyan;
  const alpha = node.state === 'active' || node.state === 'error' ? 0.96 : (node.state === 'done' ? 0.73 : 0.43);
  if (node.state === 'active' || node.state === 'error') {
    strokeCircle(ctx, p.sx, p.sy, r + 4, tone, 0.52);
    const mark = ((sec * 0.35) % 1) * TAU;
    strokeSegment(ctx, p.sx + Math.cos(mark) * (r + 3), p.sy + Math.sin(mark) * (r + 3),
      p.sx + Math.cos(mark) * (r + 7), p.sy + Math.sin(mark) * (r + 7), tone, 0.9);
  }
  drawHex(ctx, p.sx, p.sy, r, tone, alpha);
  fillCircle(ctx, p.sx, p.sy, compact ? 1.6 : 2, tone, alpha);
  ctx.font = `${compact ? 8 : fullStage ? 10 : 9}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.textAlign = 'center'; ctx.textBaseline = p.sy > midline ? 'bottom' : 'top';
  ctx.fillStyle = rgba(node.state === 'active' ? PAL.white : PAL.cyan, alpha);
  const fontPx = compact ? 8 : fullStage ? 10 : 9;
  const labelWidth = ctx.measureText?.(node.label)?.width || node.label.length * fontPx * 0.62;
  const labelX = clamp(p.sx, 8 + labelWidth * 0.5, width - 8 - labelWidth * 0.5);
  ctx.fillText(node.label, labelX, p.sy + (p.sy > midline ? -r - 5 : r + 5));
  return r;
}

function drawBrainCore(ctx, p, compact, fullStage, sec, width) {
  const alpha = fullStage ? 0.46 : 1;
  const r = compact ? 6.7 : fullStage ? 8.3 : 10.5;
  strokeCircle(ctx, p.sx, p.sy, r + 8, PAL.red, alpha * 0.61);
  strokeCircle(ctx, p.sx, p.sy, r + 14, PAL.cyan, alpha * 0.38);
  const a = sec * 0.29, b = -sec * 0.19 + Math.PI / 4;
  for (const angle of [a, a + Math.PI, b, b + Math.PI]) {
    const rr = angle === a || angle === a + Math.PI ? r + 8 : r + 14;
    strokeSegment(ctx, p.sx + Math.cos(angle) * (rr - 3), p.sy + Math.sin(angle) * (rr - 3),
      p.sx + Math.cos(angle) * (rr + 3), p.sy + Math.sin(angle) * (rr + 3),
      rr === r + 8 ? PAL.red : PAL.cyan, alpha * 0.75);
  }
  fillCircle(ctx, p.sx, p.sy, r, PAL.red, alpha * 0.88);
  strokeCircle(ctx, p.sx, p.sy, r, PAL.redHi, alpha * 0.85);
  fillCircle(ctx, p.sx - r * 0.24, p.sy - r * 0.28, r * 0.38, PAL.redHi, alpha);
  ctx.font = `${compact ? 8 : fullStage ? 10 : 9}px "JetBrains Mono", ui-monospace, monospace`;
  const narrow = width < 420 && !fullStage;
  ctx.textAlign = 'center'; ctx.textBaseline = narrow ? 'bottom' : 'top';
  ctx.fillStyle = rgba(PAL.redHi, alpha);
  ctx.fillText('550W BRAIN', p.sx, narrow ? p.sy - r - 17 : p.sy + r + 17);
  return r + 14;
}

function drawComet(ctx, camera, u, compact, tone) {
  const tip = projectPoint3D(sampleInfinityPoint(u, 0), camera);
  for (let i = 5; i >= 1; i -= 1) {
    const a = projectPoint3D(sampleInfinityPoint(u - i * 0.037, 0), camera);
    const b = projectPoint3D(sampleInfinityPoint(u - (i - 1) * 0.037, 0), camera);
    strokeSegment(ctx, a.sx, a.sy, b.sx, b.sy, tone, (6 - i) * 0.13);
  }
  fillCircle(ctx, tip.sx, tip.sy, compact ? 2.2 : 3, PAL.white, 0.96);
  return tip;
}

/** Draws one high-DPI-ready CSS-pixel frame and returns pointer targets. */
export function renderInfinityBrain(ctx, width, height, opts = {}) {
  const w = Math.max(1, finite(width, 640)), h = Math.max(1, finite(height, 224));
  if (!ctx) return { hitTargets: [] };
  const compact = Boolean(opts.compact), fullStage = Boolean(opts.fullStage);
  const sec = opts.reducedMotion ? 0.42 : finite(opts.timeSec, 0);
  const baseScale = Math.min(w * (compact ? 0.20 : fullStage ? 0.19 : 0.195),
    h * (compact ? 0.495 : fullStage ? 0.42 : 0.528), Math.max(1, h - 16) / (fullStage ? 1.3 : 1.75));
  const camera = {
    yaw: finite(opts.yaw, 0.28), pitch: finite(opts.pitch, 0.26), cx: w * 0.5,
    cy: h * (compact ? 0.445 : fullStage ? 0.49 : 0.443), distance: 5.2, scale: baseScale, depthRange: 2.4,
  };
  const hitTargets = [], drawList = [];
  ctx.save();
  if (opts.transparentBg) ctx.clearRect(0, 0, w, h);
  else {
    ctx.fillStyle = PAL.void; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = rgba(PAL.cyan, 0.055);
    for (let x = 20; x < w; x += 44) for (let y = 18; y < h; y += 34) {
      ctx.fillRect(Math.round(x), Math.round(y - 2), 1, 5);
      ctx.fillRect(Math.round(x - 2), Math.round(y), 5, 1);
    }
  }
  drawGuideRails(ctx, camera, fullStage ? 0.49 : 1);
  const core = projectPoint3D({ x: 0, y: 0, z: 0 }, camera);
  const particles = Array.isArray(opts.particles) ? opts.particles : createInfinityParticles(compact ? 180 : 300);
  particles.forEach((particle) => {
    const u = finite(particle.u0, 0) + sec * finite(particle.speed, 0);
    const p = projectPoint3D(sampleInfinityPoint(u, particle.v), camera);
    const tone = particle.tone || PAL.cyan;
    const radius = clamp(finite(particle.size, 1) * (0.55 + p.depthNorm * 0.88), 0.5, 2.6);
    const alpha = (fullStage ? 0.58 : 1) * (0.22 + p.depthNorm * 0.56);
    drawList.push({ z: p.z, draw: () => {
      ctx.fillStyle = rgba(tone, alpha);
      ctx.fillRect(Math.round(p.sx - radius * 0.5), Math.round(p.sy - radius * 0.5), radius, radius);
    } });
  });
  const orbs = Array.isArray(opts.memoryOrbs) ? opts.memoryOrbs : buildMemoryOrbs();
  orbs.forEach((orb, orbIdx) => {
    const p = projectPoint3D(sampleInfinityPoint(finite(orb.u, 0), finite(orb.v, 0)), camera);
    const tone = orb.tone || KIND_TONE[orb.kind] || PAL.cyan;
    const target = {
      id: String(orb.id), kind: orb.kind || 'memory', label: String(orb.label || 'MEMORY'),
      detail: String(orb.detail || ''), sx: p.sx, sy: p.sy,
      r: (compact ? 5 : 6.5) * (0.8 + p.depthNorm * 0.4), hit: Boolean(orb.hit),
    };
    hitTargets.push(target);
    if (orb.hit) drawList.push({ z: Math.min(p.z, core.z) - 0.01, draw: () => {
      strokeSegment(ctx, p.sx, p.sy, core.sx, core.sy, tone, fullStage ? 0.19 : 0.31);
      const travel = opts.reducedMotion ? 0.56 : (sec * 0.72 + orbIdx * 0.17) % 1;
      const bx = p.sx + (core.sx - p.sx) * travel;
      const by = p.sy + (core.sy - p.sy) * travel;
      ctx.fillStyle = rgba(PAL.white, fullStage ? 0.46 : 0.82);
      ctx.fillRect(Math.round(bx) - 1, Math.round(by) - 1, 2, 2);
    } });
    drawList.push({ z: p.z, draw: () => drawOrb(ctx, { ...orb, tone }, p, compact, fullStage) });
  });
  const nodes = buildMajorNodes(opts.stages, opts);
  nodes.forEach((node) => {
    const p = projectPoint3D(node, camera);
    const r = node.id === 'brain' ? (compact ? 16 : fullStage ? 18 : 21) : (compact ? 9 : 12);
    hitTargets.push({ id: node.id, kind: node.id === 'brain' ? 'brain' : 'node',
      label: node.label, detail: node.detail, sx: p.sx, sy: p.sy, r, hit: node.state === 'active' });
    drawList.push({ z: p.z + (node.id === 'brain' ? 0.002 : 0.001), draw: () => {
      if (node.id === 'brain') drawBrainCore(ctx, p, compact, fullStage, sec, w);
      else drawStageNode(ctx, node, p, compact, fullStage, sec, camera.cy, w);
    } });
  });
  const inReplay = Number.isFinite(Number(opts.replayProgress)) && Number(opts.replayProgress) < 1;
  const baseU = (inReplay ? Number(opts.replayProgress) * 1.45 : sec * 0.34) * TAU;
  for (let i = 0; i < 3; i += 1) {
    const u = baseU + i * TAU / 3;
    const p = projectPoint3D(sampleInfinityPoint(u), camera);
    const tone = opts.isError && i === 0 ? PAL.red : i === 1 ? PAL.amber : PAL.cyan;
    drawList.push({ z: p.z + 0.001, draw: () => drawComet(ctx, camera, u, compact, tone) });
  }
  drawList.sort((a, b) => a.z - b.z).forEach((entry) => entry.draw());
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
