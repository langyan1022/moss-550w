/**
 * MOSS 550W Full-Stage Quantum Particle Pulse Circuits & Information Stream Renderer.
 * Pure 2D Canvas module: zero bare DOM queries, zero shadowBlur, transparent holo-backdrop.
 */
export const THINK_STAGES = [
  { id: 'perceive', code: '01', short: 'PERCEIVE' },
  { id: 'memory', code: '02', short: 'MEMORY' },
  { id: 'route', code: '03', short: 'ROUTE' },
  { id: 'tools', code: '04', short: 'TOOLS' },
  { id: 'synthesize', code: '05', short: 'SYNTH' },
  { id: 'affect', code: '06', short: 'AFFECT' },
];

const PAL = {
  nodeBg: 'rgba(1, 3, 5, 0.78)', tick: 'rgba(92, 230, 255, 0.16)', halo: 'rgba(92, 230, 255, 0.14)',
  sCyan: 'rgba(92, 230, 255, 0.28)', sGreen: 'rgba(82, 229, 140, 0.24)', sDim: 'rgba(92, 230, 255, 0.18)',
  bDone: 'rgba(82, 229, 140, 0.36)', bAct: 'rgba(255, 180, 68, 0.48)', bIdle: 'rgba(36, 73, 91, 0.52)',
  rail: '#173240', dim: '#24495b', textDim: '#7fa1b2', hi: '#dfeaf0',
  cyan: '#5ce6ff', amber: '#ffb444', green: '#52e58c', crit: '#ff5c4d', labelBg: 'rgba(1, 3, 5, 0.76)',
};
const HEX_FRAMES = ['0x5F', '::PKT', '0xA4', '1011·01', '0x7E', 'Q-BUS', 'SYN::FF', '550W//RX'];
const FULL_POS = [[0.13, 0.26], [0.20, 0.49], [0.14, 0.71], [0.86, 0.71], [0.80, 0.49], [0.87, 0.26]];
const cleanTag = (raw, max = 12) => String(raw || '').trim().replace(/\s+/g, '_').toUpperCase().slice(0, max);

export function buildStreamTokens(state) {
  const s = state && typeof state === 'object' ? state : {};
  const idx = Math.max(0, Math.min(THINK_STAGES.length - 1, Math.round(Number(s.phaseIdx) || 0)));
  const stage = THINK_STAGES[idx] || THINK_STAGES[0];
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

function pointAlongOrthogonal(x0, y0, x1, y1, frac, off = 0) {
  const mx = Math.round((x0 + x1) * 0.5) + off;
  const pts = [{ x: x0, y: y0 + off }, { x: mx, y: y0 + off }, { x: mx, y: y1 + off }, { x: x1, y: y1 + off }];
  let total = 0;
  const segs = [0, 1, 2].map((i) => {
    const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    total += len;
    return { a: pts[i], b: pts[i + 1], len };
  });
  let dist = Math.max(0, Math.min(1, frac)) * total;
  for (const seg of segs) {
    if (dist <= seg.len || seg === segs[2]) {
      const u = seg.len > 0 ? dist / seg.len : 0;
      return { x: seg.a.x + (seg.b.x - seg.a.x) * u, y: seg.a.y + (seg.b.y - seg.a.y) * u };
    }
    dist -= seg.len;
  }
  return pts[3];
}

function drawReticle(ctx, x, y, r, angle, color, dash, lw = 1) {
  ctx.save(); ctx.translate(x, y); ctx.rotate(angle);
  ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.setLineDash(dash);
  ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}

function drawBackdropAndHalo(ctx, w, h, stage, state, sec, full, frozen, reduced) {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = PAL.tick;
  for (let gx = full ? 36 : 16; gx < w - 16; gx += full ? 72 : 48) {
    for (let gy = full ? 56 : 26; gy < h - (full ? 72 : 16); gy += full ? 56 : 22) {
      ctx.fillRect(gx - 2, gy, 5, 1); ctx.fillRect(gx, gy - 2, 1, 5);
    }
  }
  if (full) {
    const cx = Math.round(w * 0.5), cy = Math.round(h * 0.49), r0 = Math.round(Math.min(w, h) * 0.27);
    drawReticle(ctx, cx, cy, r0, sec * 0.14, PAL.halo, [10, 12], 1);
    drawReticle(ctx, cx, cy, Math.round(r0 * 1.18), -sec * 0.09, 'rgba(82, 229, 140, 0.12)', [4, 14], 1);
    const life = (sec * 0.45) % 1;
    ctx.strokeStyle = state.isError
      ? `rgba(255, 92, 77, ${((1 - life) * 0.24).toFixed(2)})`
      : `rgba(92, 230, 255, ${((1 - life) * 0.22).toFixed(2)})`;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(cx, cy, r0 * 0.72 + life * r0 * 0.78, 0, Math.PI * 2); ctx.stroke();
    return;
  }
  ctx.strokeStyle = PAL.rail; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(6, 14.5); ctx.lineTo(w - 6, 14.5); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(6, h - 14.5); ctx.lineTo(w - 6, h - 14.5); ctx.stroke();
  ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = PAL.textDim;
  ctx.fillText('QUANTUM PULSE BUS // 6-STAGE', 8, 8);
  const tag = state.isError ? 'ERR' : (frozen || reduced ? 'HOLD' : 'FLOW');
  ctx.textAlign = 'right'; ctx.fillStyle = state.isError ? PAL.crit : PAL.cyan;
  ctx.fillText(`${stage.code}/06 · ${tag}`, w - 8, 8);
}

function drawInfoStream(ctx, w, h, tokens, sec, full) {
  const lanes = full
    ? [[0.16, 34, PAL.sCyan, 0], [0.34, -24, PAL.sGreen, 2], [0.51, 42, PAL.sDim, 4], [0.67, -30, PAL.sCyan, 1], [0.81, 26, PAL.sGreen, 3]]
    : [[23 / h, 26, PAL.sCyan, 0], [0.51, -19, PAL.sGreen, 2], [(h - 22) / h, 32, PAL.sDim, 4]];
  ctx.save();
  ctx.beginPath(); ctx.rect(full ? 16 : 6, full ? 42 : 16, Math.max(10, w - (full ? 32 : 12)), Math.max(10, h - (full ? 110 : 32))); ctx.clip();
  ctx.font = `${full ? '500 9.5px' : '500 7.5px'} "JetBrains Mono", ui-monospace, monospace`;
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  lanes.forEach(([yf, speed, color, off], li) => {
    const y = Math.round(h * yf);
    const seq = tokens.map((_, k) => tokens[(k + off) % tokens.length]).join('   ·   ');
    const unit = `${seq}   ·   ${HEX_FRAMES[li % HEX_FRAMES.length]}   ·   `;
    const span = Math.max(full ? 380 : 240, unit.length * (full ? 6.1 : 4.8));
    const shift = ((sec * speed) % span + span) % span;
    ctx.fillStyle = color;
    for (let x = 8 - shift; x < w + 60; x += span) ctx.fillText(unit, Math.round(x), y);
    const tx = Math.round(16 + (((sec * Math.abs(speed) * 2.1) + li * 117) % Math.max(60, w - 40)));
    ctx.fillStyle = li % 2 === 0 ? PAL.cyan : PAL.green;
    ctx.fillRect(tx, y + (full ? 6 : 4), full ? 18 : 8, 1);
  });
  ctx.restore();
}

function drawComet(ctx, a, b, frac, laneOff, accent, isCrit, full) {
  const mid = isCrit ? PAL.crit : accent;
  const steps = full ? [0.22, 0.14, 0.08, 0.03, 0] : [0.16, 0.11, 0.06, 0.025, 0];
  const widths = full ? [1, 1.4, 1.8, 2.3] : [1, 1.15, 1.4, 1.7];
  const colors = [PAL.rail, PAL.dim, mid, PAL.hi];
  for (let s = 0; s < 4; s += 1) {
    const f0 = Math.max(0, frac - steps[s]), f1 = Math.max(0, frac - steps[s + 1]);
    if (f1 <= f0 + 0.001) continue;
    const p0 = pointAlongOrthogonal(a.x, a.y, b.x, b.y, f0, laneOff);
    const p1 = pointAlongOrthogonal(a.x, a.y, b.x, b.y, f1, laneOff);
    ctx.strokeStyle = colors[s]; ctx.lineWidth = widths[s];
    ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
  }
  const tip = pointAlongOrthogonal(a.x, a.y, b.x, b.y, frac, laneOff);
  const sz = full ? 5 : 4;
  ctx.fillStyle = mid; ctx.fillRect(Math.round(tip.x - sz * 0.5), Math.round(tip.y - sz * 0.5), sz, sz);
  ctx.fillStyle = PAL.hi; ctx.fillRect(Math.round(tip.x - 1), Math.round(tip.y - 1), 2, 2);
}

function drawCircuits(ctx, nodes, state, sec, w, h, full) {
  const phaseIdx = state.phaseIdx;
  const center = { x: Math.round(w * 0.5), y: Math.round(h * 0.49) };
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const a = nodes[i], b = nodes[i + 1], mx = Math.round((a.x + b.x) * 0.5);
    const done = i < phaseIdx, inc = i === phaseIdx - 1, out = i === phaseIdx;
    const off = (i % 2 === 0 ? -1 : 1) * (full ? 6 : 3);
    const tone = done ? (inc ? (state.isError ? PAL.crit : PAL.amber) : PAL.green) : (out ? PAL.cyan : PAL.dim);
    ctx.save();
    for (const lane of (full ? [off, -off] : [off])) {
      ctx.lineWidth = 1; ctx.strokeStyle = done ? (inc ? PAL.bAct : PAL.bDone) : PAL.bIdle;
      ctx.beginPath();
      ctx.moveTo(a.x + 0.5, a.y + lane + 0.5); ctx.lineTo(mx + lane + 0.5, a.y + lane + 0.5);
      ctx.lineTo(mx + lane + 0.5, b.y + lane + 0.5); ctx.lineTo(b.x + 0.5, b.y + lane + 0.5);
      ctx.stroke();
    }
    ctx.lineWidth = done ? (full ? 1.8 : 1.35) : 1; ctx.strokeStyle = tone; ctx.setLineDash(done ? [] : [4, 4]);
    ctx.beginPath();
    ctx.moveTo(a.x + 0.5, a.y + 0.5); ctx.lineTo(mx + 0.5, a.y + 0.5);
    ctx.lineTo(mx + 0.5, b.y + 0.5); ctx.lineTo(b.x + 0.5, b.y + 0.5);
    ctx.stroke();
    ctx.restore();
    const vs = full ? 5 : 3;
    for (const [vx, vy] of [[mx, a.y], [mx, b.y]]) {
      ctx.fillStyle = PAL.nodeBg; ctx.fillRect(vx - vs * 0.5, vy - vs * 0.5, vs, vs);
      ctx.strokeStyle = done ? tone : PAL.dim; ctx.lineWidth = 1; ctx.strokeRect(vx - vs * 0.5, vy - vs * 0.5, vs, vs);
    }
    if (done) {
      const count = inc ? (full ? 4 : 3) : (full ? 3 : 2), vel = inc ? 1.15 : 0.72, accent = inc ? PAL.amber : PAL.cyan;
      for (let p = 0; p < count; p += 1) {
        drawComet(ctx, a, b, (sec * vel + i * 0.17 + p / count) % 1, p % 2 === 1 ? off : 0, accent, state.isError && inc, full);
      }
    } else if (out) {
      drawComet(ctx, a, b, (sec * 0.65 + i * 0.13) % 1, off, PAL.cyan, state.isError, full);
    }
  }
  if (full) {
    const actNode = nodes[phaseIdx];
    ctx.save();
    for (const nd of nodes) {
      const isAct = nd === actNode;
      ctx.strokeStyle = isAct ? 'rgba(255, 180, 68, 0.34)' : 'rgba(92, 230, 255, 0.11)';
      ctx.lineWidth = isAct ? 1.2 : 1; ctx.setLineDash(isAct ? [6, 4] : [2, 6]);
      ctx.beginPath(); ctx.moveTo(nd.x, nd.y); ctx.lineTo(center.x, center.y); ctx.stroke();
    }
    ctx.restore();
    if (actNode) drawComet(ctx, center, actNode, (sec * 0.95) % 1, 0, PAL.amber, state.isError, true);
  }
}

function drawNodes(ctx, nodes, state, sec, full) {
  for (const nd of nodes) {
    const done = nd.idx < state.phaseIdx, active = nd.idx === state.phaseIdx;
    const tone = state.isError && active ? PAL.crit : (active ? PAL.amber : (done ? PAL.green : PAL.dim));
    if (active) {
      const rings = full ? 3 : 2, maxR = full ? 34 : 16;
      for (let r = 0; r < rings; r += 1) {
        const life = (sec * 0.85 + r / rings) % 1, alpha = ((1 - life) * 0.68).toFixed(2);
        ctx.strokeStyle = state.isError ? `rgba(255, 92, 77, ${alpha})` : (r % 2 ? `rgba(255, 180, 68, ${alpha})` : `rgba(92, 230, 255, ${alpha})`);
        ctx.lineWidth = full ? 1.2 : 1;
        ctx.beginPath(); ctx.arc(nd.x, nd.y, (full ? 11 : 7.5) + life * maxR, 0, Math.PI * 2); ctx.stroke();
      }
      const sparks = full ? 12 : 8;
      for (let s = 0; s < sparks; s += 1) {
        const ang = (Math.PI * 2 * s) / sparks + sec * 0.55, burst = (sec * 1.55 + s * 0.19) % 1;
        const r0 = (full ? 13 : 8) + burst * (full ? 18 : 9.5), r1 = r0 + (full ? 7 : 3.8) - burst * 2.4;
        const x1 = nd.x + Math.cos(ang) * r1, y1 = nd.y + Math.sin(ang) * r1;
        ctx.strokeStyle = s % 2 === 0 ? (state.isError ? PAL.crit : PAL.cyan) : PAL.amber; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(nd.x + Math.cos(ang) * r0, nd.y + Math.sin(ang) * r0); ctx.lineTo(x1, y1); ctx.stroke();
        ctx.fillStyle = PAL.hi; ctx.fillRect(Math.round(x1), Math.round(y1), 2, 2);
      }
      drawReticle(ctx, nd.x, nd.y, full ? 18 : 11.5, sec * 1.4, state.isError ? PAL.crit : PAL.cyan, [5, 4], 1.2);
      drawReticle(ctx, nd.x, nd.y, full ? 25 : 15, -sec * 0.9, PAL.amber, [3, 5], 1);
    }
    const half = full ? 7 : 5;
    ctx.fillStyle = PAL.nodeBg; ctx.fillRect(nd.x - half, nd.y - half, half * 2, half * 2);
    ctx.strokeStyle = tone; ctx.lineWidth = active ? 1.8 : 1.1; ctx.strokeRect(nd.x - half - 0.5, nd.y - half - 0.5, half * 2 + 1, half * 2 + 1);
    if (done || active) { ctx.fillStyle = active ? PAL.hi : tone; ctx.fillRect(nd.x - (full ? 3 : 2), nd.y - (full ? 3 : 2), full ? 6 : 4, full ? 6 : 4); }
    const above = full ? (nd.idx === 0 || nd.idx === 5) : (nd.idx % 2 === 0);
    const ly = above ? nd.y - (full ? 13 : 9) : nd.y + (full ? 13 : 9);
    const label = full ? `${nd.code} · ${nd.short}` : nd.short;
    ctx.font = `${active ? '700' : '600'} ${full ? 9.5 : 8}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textAlign = 'center'; ctx.textBaseline = above ? 'bottom' : 'top';
    const bw = full ? 72 : 44, bh = full ? 12 : 9;
    ctx.fillStyle = PAL.labelBg; ctx.fillRect(nd.x - bw * 0.5, above ? ly - bh : ly, bw, bh);
    ctx.fillStyle = active ? PAL.hi : (done ? PAL.cyan : PAL.textDim);
    ctx.fillText(label, nd.x, ly);
  }
}

function drawOscilloscope(ctx, w, h, state, sec, full) {
  const pad = full ? 28 : 8, baseY = full ? h - 54 : h - 3;
  const count = Math.max(22, Math.floor((w - pad * 2) / (full ? 12 : 9))), step = (w - pad * 2) / count;
  const energy = 0.38 + (state.phaseIdx / 5) * 0.36 + Math.min(0.26, (state.toolCount + state.memoryHits) * 0.055);
  for (let b = 0; b < count; b += 1) {
    const wave = 0.5 + 0.5 * Math.sin(sec * 5.6 + b * 0.48 + state.phaseIdx * 0.85);
    const spike = 0.5 + 0.5 * Math.cos(sec * 3.1 - b * 0.35);
    const bh = Math.max(2, Math.round(2 + (wave * 0.72 + spike * 0.28) * (full ? 18 : 10) * energy));
    const bx = Math.round(pad + b * step), peak = b % 6 === state.phaseIdx;
    ctx.fillStyle = peak ? (state.isError ? PAL.crit : PAL.amber) : (wave > 0.68 ? PAL.cyan : PAL.dim);
    ctx.fillRect(bx, baseY - bh, 2, bh);
    if (peak || wave > 0.82) { ctx.fillStyle = PAL.hi; ctx.fillRect(bx, baseY - 2 - bh, 2, 1); }
  }
}

export function drawQuantumPulseMatrix(ctx, canvasEl, state, nowMs, { dpr = 1, reduced = false, frozen = false } = {}) {
  if (!ctx || !state) return;
  const rect = canvasEl?.getBoundingClientRect?.() || {};
  const w = Math.max(220, Math.round(rect.width || canvasEl?.width || 336));
  const h = Math.max(96, Math.round(rect.height || canvasEl?.height || 124));
  const full = w >= 460 && h >= 260;
  const safeDpr = Math.max(1, Math.min(Number(dpr) || 1, 2));
  const pw = Math.round(w * safeDpr), ph = Math.round(h * safeDpr);
  if (canvasEl && (canvasEl.width !== pw || canvasEl.height !== ph)) { canvasEl.width = pw; canvasEl.height = ph; }
  const phaseIdx = Math.max(0, Math.min(THINK_STAGES.length - 1, Math.round(Number(state.phaseIdx) || 0)));
  const norm = { ...state, phaseIdx, toolCount: Math.max(0, Math.round(Number(state.toolCount) || 0)), memoryHits: Math.max(0, Math.round(Number(state.memoryHits) || 0)) };
  const stage = THINK_STAGES[phaseIdx] || THINK_STAGES[0];
  const sec = reduced || frozen ? 0.42 : (Number(nowMs) || 0) / 1000;
  const padX = 28, stepX = (w - padX * 2) / (THINK_STAGES.length - 1);
  const nodes = THINK_STAGES.map((st, idx) => ({
    ...st, idx,
    x: Math.round(full ? w * FULL_POS[idx][0] : padX + idx * stepX),
    y: Math.round(full ? h * FULL_POS[idx][1] : (idx % 2 === 0 ? h * 0.35 : h * 0.63)),
  }));
  ctx.save(); ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  drawBackdropAndHalo(ctx, w, h, stage, norm, sec, full, frozen, reduced);
  drawInfoStream(ctx, w, h, buildStreamTokens(norm), sec, full);
  drawCircuits(ctx, nodes, norm, sec, w, h, full);
  drawNodes(ctx, nodes, norm, sec, full);
  drawOscilloscope(ctx, w, h, norm, sec, full);
  ctx.restore();
}
