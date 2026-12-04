/** Transparent Stage Think Matrix renderer sharing the 550W Infinity particle brain. */
import { buildMemoryOrbs, createInfinityParticles, renderInfinityBrain } from './brain/infinity-particle-engine.js';
import { getInfinityStyle, renderInfinityGpu } from './brain/infinity-gpu-renderer.js';

export const THINK_STAGES = [
  { id: 'perceive', code: '01', short: 'PERCEIVE' },
  { id: 'memory', code: '02', short: 'MEMORY' },
  { id: 'route', code: '03', short: 'ROUTE' },
  { id: 'tools', code: '04', short: 'TOOLS' },
  { id: 'synthesize', code: '05', short: 'SYNTH' },
  { id: 'affect', code: '06', short: 'AFFECT' },
];

const HEX_FRAMES = ['0x5F', '::PKT', '0xA4', '1011·01', '0x7E', 'Q-BUS', 'SYN::FF', '550W//RX'];
const COMPACT_PARTICLES = createInfinityParticles(320);
const FULL_PARTICLES = createInfinityParticles(460);
const cleanTag = (raw, max = 12) => String(raw || '').trim().replace(/\s+/g, '_').toUpperCase().slice(0, max);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function buildStreamTokens(state) {
  const s = state && typeof state === 'object' ? state : {};
  const idx = clamp(Math.round(Number(s.phaseIdx) || 0), 0, THINK_STAGES.length - 1);
  const stage = THINK_STAGES[idx];
  const memHits = Math.max(0, Math.round(Number(s.memoryHits) || 0));
  const toolCount = Math.max(0, Math.round(Number(s.toolCount) || 0));
  const tokens = ['0x550W', `${stage.short.slice(0, 3)}::${stage.code}`, `MEM:${String(memHits).padStart(2, '0')}`];
  const toolTag = cleanTag(s.activeToolLabel);
  if (toolTag) tokens.push(`TOOL:${toolTag}`);
  else if (toolCount > 0) tokens.push(`TOOL:X${toolCount}`);
  const routeTag = cleanTag(s.route);
  if (routeTag) tokens.push(`RTE:${routeTag}`);
  const modelTag = cleanTag(s.model);
  if (modelTag) tokens.push(`MDL:${modelTag}`);
  const crc = ((idx + 1) * 0x29 + memHits * 7 + toolCount * 13) & 0xff;
  tokens.push(`CRC:0x${crc.toString(16).toUpperCase().padStart(2, '0')}`, HEX_FRAMES[idx % HEX_FRAMES.length], HEX_FRAMES[(idx + 2) % HEX_FRAMES.length]);
  return tokens;
}

function memoryOrbsFor(state, opts) {
  if (Array.isArray(opts.memoryOrbs)) return opts.memoryOrbs;
  const real = Array.isArray(opts.memoryFragments) ? opts.memoryFragments
    : (Array.isArray(state.memoryFragments) ? state.memoryFragments : []);
  const hits = clamp(Math.round(Number(state.memoryHits) || 0), 0, 8);
  const traceRec = opts.traceRec || state.traceRec || null;
  const knownHits = real.filter((item) => item?.hit).length;
  const signalCount = traceRec ? 0 : Math.max(0, hits - knownHits);
  const signals = Array.from({ length: signalCount }, (_, i) => ({
    id: `live-memory-${i + 1}`, kind: 'soul', label: `MEMORY MATCH ${String(i + 1).padStart(2, '0')}`,
    detail: 'Live turn memory signal', hit: true,
  }));
  return buildMemoryOrbs([...real, ...signals], traceRec);
}

function drawStreamAccents(ctx, w, h, tokens, sec, full) {
  const max = full ? Math.min(7, tokens.length) : Math.min(5, tokens.length);
  const x = full ? 25 : 9;
  const y = full ? 118 : 11;
  const step = full ? 17 : 11;
  ctx.save();
  ctx.font = `${full ? 10 : 8}px "JetBrains Mono", ui-monospace, monospace`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  for (let i = 0; i < max; i += 1) {
    const shift = full ? ((sec * 7 + i * 11) % 18) : 0;
    const py = y + i * step;
    if (py > h - 12) break;
    ctx.fillStyle = i === 1 ? 'rgba(255, 180, 68, 0.84)' : 'rgba(150, 209, 223, 0.68)';
    ctx.fillText(tokens[i], x + (full ? 19 : 9) + shift, py);
    ctx.fillRect(x + (full ? 2 : 1), py + 4, 1, 1);
  }
  if (full) {
    const baseY = h - 28;
    ctx.fillStyle = 'rgba(92, 230, 255, 0.52)';
    ctx.fillText('550W // MEMORY · COGNITION · ACTION', 27, baseY + 5);
  }
  ctx.restore();
}

/** Supports both (ctx, canvasEl, state, nowMs, opts) and (ctx, width, height, state, opts). */
export function drawQuantumPulseMatrix(ctx, canvasOrW, stateOrH, nowOrState, suppliedOpts = {}) {
  if (!ctx) return { hitTargets: [] };
  const directSize = typeof canvasOrW === 'number';
  const canvasEl = directSize ? null : canvasOrW;
  const state = directSize ? nowOrState : stateOrH;
  if (!state) return { hitTargets: [] };
  const opts = suppliedOpts && typeof suppliedOpts === 'object' ? suppliedOpts : {};
  const rect = canvasEl?.getBoundingClientRect?.() || {};
  if (rect.width < 2 || rect.height < 2) return { hitTargets: [] };
  const w = Math.max(1, Math.round(directSize ? canvasOrW : (rect.width || canvasEl?.width || 336)));
  const h = Math.max(1, Math.round(directSize ? stateOrH : (rect.height || canvasEl?.height || 124)));
  const full = typeof opts.full === 'boolean' ? opts.full : (w >= 460 && h >= 260);
  const dpr = clamp(Number(opts.dpr) || 1, 1, 2);
  const pw = Math.min(2048, Math.round(w * dpr)), ph = Math.min(2048, Math.round(h * dpr));
  if (canvasEl) {
    if (canvasEl.width !== pw || canvasEl.height !== ph) { canvasEl.width = pw; canvasEl.height = ph; }
  }
  const phaseIdx = clamp(Math.round(Number(state.phaseIdx) || 0), 0, THINK_STAGES.length - 1);
  const reduced = Boolean(opts.reduced || opts.frozen);
  const nowMs = directSize ? (Number(opts.nowMs) || Number(opts.timeSec) * 1000 || 0) : Number(nowOrState) || 0;
  const sec = reduced ? 0.42 : nowMs / 1000;
  const norm = { ...state, phaseIdx, memoryHits: Math.max(0, Number(state.memoryHits) || 0) };
  const memoryOrbs = memoryOrbsFor(norm, opts);
  const tokens = state.isAmbient ? null : buildStreamTokens(norm);
  ctx.save();
  ctx.setTransform(canvasEl ? pw / w : dpr, 0, 0, canvasEl ? ph / h : dpr, 0, 0);
  const renderOpts = {
    timeSec: sec,
    dtSec: Number(opts.dtSec) || 0,
    yaw: Number.isFinite(Number(opts.yaw)) ? Number(opts.yaw) : 0.28,
    pitch: Number.isFinite(Number(opts.pitch)) ? Number(opts.pitch) : 0.26,
    zoom: Number(opts.zoom) || 9.2,
    stages: THINK_STAGES, activeStageIdx: phaseIdx, memoryOrbs,
    particles: opts.particles || (full ? FULL_PARTICLES : COMPACT_PARTICLES),
    transparentBg: true, compact: !full, fullStage: full, ambient: Boolean(state.isAmbient),
    isError: Boolean(state.isError), hoveredId: opts.hoveredId || null, reducedMotion: reduced,
    replayProgress: Number(state.replayProgress ?? opts.replayProgress ?? 0),
    headerLeft: '', headerRight: '',
  };
  let result = renderInfinityGpu(ctx, w, h, { ...renderOpts, key: 'stage', style: getInfinityStyle() });
  if (!result.rendered) {
    result = renderInfinityBrain(ctx, w, h, renderOpts);
    if (!state.isAmbient) drawStreamAccents(ctx, w, h, tokens, sec, full);
  }
  ctx.restore();
  opts.onHitTargets?.(result.hitTargets);
  return result;
}
