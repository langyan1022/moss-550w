/**
 * MOSS 550W Quantum Particle Pulse Circuits & Information Stream Canvas Renderer.
 * Pure 2D Canvas module: zero bare DOM queries, crisp 1px Wandering Earth FUI on #010305 void.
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
  bg: '#010305', grid: 'rgba(92, 230, 255, 0.065)', tick: 'rgba(92, 230, 255, 0.16)',
  sCyan: 'rgba(92, 230, 255, 0.24)', sGreen: 'rgba(82, 229, 140, 0.22)', sDim: 'rgba(92, 230, 255, 0.16)',
  bDone: 'rgba(82, 229, 140, 0.32)', bAct: 'rgba(255, 180, 68, 0.36)', bIdle: 'rgba(36, 73, 91, 0.55)',
  rail: '#173240', dim: '#24495b', textDim: '#7fa1b2', hi: '#dfeaf0',
  cyan: '#5ce6ff', amber: '#ffb444', green: '#52e58c', crit: '#ff5c4d', labelBg: 'rgba(1, 3, 5, 0.82)',
};
const HEX_FRAMES = ['0x5F', '::PKT', '0xA4', '1011·01', '0x7E', 'Q-BUS'];

const cleanTag = (raw, max = 10) => String(raw || '').trim().replace(/\s+/g, '_').toUpperCase().slice(0, max);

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
  tokens.push(`CRC:0x${crc.toString(16).toUpperCase().padStart(2, '0')}`);
  tokens.push(HEX_FRAMES[idx % HEX_FRAMES.length], HEX_FRAMES[(idx + 2) % HEX_FRAMES.length]);
  return tokens;
}

function pointAlongOrthogonal(x0, y0, x1, y1, frac, off = 0) {
  const mx = Math.round((x0 + x1) * 0.5) + off;
  const pts = [{ x: x0, y: y0 + off }, { x: mx, y: y0 + off }, { x: mx, y: y1 + off }, { x: x1, y: y1 + off }];
  let total = 0;
  const segs = [];
  for (let i = 0; i < 3; i += 1) {
    const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    segs.push({ a: pts[i], b: pts[i + 1], len });
    total += len;
  }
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

function drawReticle(ctx, x, y, r, angle, color, dash) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash(dash);
  ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}

function drawSubstrate(ctx, w, h, stage, state, frozen, reduced) {
  ctx.fillStyle = PAL.bg; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = PAL.grid; ctx.lineWidth = 1;
  for (let gx = 16; gx < w; gx += 24) { ctx.beginPath(); ctx.moveTo(gx + 0.5, 15); ctx.lineTo(gx + 0.5, h - 14); ctx.stroke(); }
  for (let gy = 26; gy < h - 16; gy += 22) { ctx.beginPath(); ctx.moveTo(6, gy + 0.5); ctx.lineTo(w - 6, gy + 0.5); ctx.stroke(); }
  ctx.fillStyle = PAL.tick;
  for (let gx = 16; gx < w; gx += 48) {
    for (let gy = 26; gy < h - 16; gy += 22) { ctx.fillRect(gx - 1, gy, 3, 1); ctx.fillRect(gx, gy - 1, 1, 3); }
  }
  ctx.strokeStyle = PAL.rail;
  ctx.beginPath(); ctx.moveTo(6, 14.5); ctx.lineTo(w - 6, 14.5); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(6, h - 14.5); ctx.lineTo(w - 6, h - 14.5); ctx.stroke();
  ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = PAL.textDim;
  ctx.fillText('QUANTUM PULSE BUS // 6-STAGE', 8, 8);
  const tag = state.isError ? 'ERR' : (frozen || reduced ? 'HOLD' : 'FLOW');
  ctx.textAlign = 'right'; ctx.fillStyle = state.isError ? PAL.crit : PAL.cyan;
  ctx.fillText(`${stage.code}/06 · ${tag}`, w - 8, 8);
}

function drawInfoStream(ctx, w, h, tokens, sec) {
  const lanes = [
    { y: 23, speed: 26, color: PAL.sCyan, off: 0 },
    { y: Math.round(h * 0.51), speed: -19, color: PAL.sGreen, off: 2 },
    { y: h - 22, speed: 32, color: PAL.sDim, off: 4 },
  ];
  ctx.save();
  ctx.beginPath(); ctx.rect(6, 16, Math.max(10, w - 12), Math.max(10, h - 32)); ctx.clip();
  ctx.font = '500 7.5px "JetBrains Mono", ui-monospace, monospace';
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  for (let li = 0; li < lanes.length; li += 1) {
    const ln = lanes[li];
    const seq = tokens.map((_, k) => tokens[(k + ln.off) % tokens.length]).join('  ·  ');
    const unit = `${seq}  ·  ${HEX_FRAMES[li % HEX_FRAMES.length]}  ·  `;
    const span = Math.max(240, unit.length * 4.8);
    const shift = ((sec * ln.speed) % span + span) % span;
    ctx.fillStyle = ln.color;
    for (let x = 6 - shift; x < w + 40; x += span) ctx.fillText(unit, Math.round(x), ln.y);
    const tx = Math.round(8 + (((sec * Math.abs(ln.speed) * 1.6) + li * 73) % Math.max(40, w - 24)));
    ctx.fillRect(tx, ln.y + 4, 8, 1);
  }
  ctx.restore();
}

function drawComet(ctx, a, b, frac, laneOff, accent, isCrit) {
  const mid = isCrit ? PAL.crit : accent;
  const steps = [0.16, 0.11, 0.06, 0.025, 0];
  const widths = [1, 1.15, 1.4, 1.7];
  const colors = [PAL.rail, PAL.dim, mid, PAL.hi];
  for (let s = 0; s < 4; s += 1) {
    const f0 = Math.max(0, frac - steps[s]);
    const f1 = Math.max(0, frac - steps[s + 1]);
    if (f1 <= f0 + 0.001) continue;
    const p0 = pointAlongOrthogonal(a.x, a.y, b.x, b.y, f0, laneOff);
    const p1 = pointAlongOrthogonal(a.x, a.y, b.x, b.y, f1, laneOff);
    ctx.strokeStyle = colors[s]; ctx.lineWidth = widths[s];
    ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
  }
  const tip = pointAlongOrthogonal(a.x, a.y, b.x, b.y, frac, laneOff);
  ctx.fillStyle = mid; ctx.fillRect(Math.round(tip.x - 2), Math.round(tip.y - 2), 4, 4);
  ctx.fillStyle = PAL.hi; ctx.fillRect(Math.round(tip.x - 1), Math.round(tip.y - 1), 2, 2);
}

function drawCircuits(ctx, nodes, state, sec) {
  const phaseIdx = state.phaseIdx;
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const a = nodes[i], b = nodes[i + 1], mx = Math.round((a.x + b.x) * 0.5);
    const done = i < phaseIdx, inc = i === phaseIdx - 1, out = i === phaseIdx;
    const off = i % 2 === 0 ? -3 : 3;
    const tone = done ? (inc ? (state.isError ? PAL.crit : PAL.amber) : PAL.green) : (out ? PAL.cyan : PAL.dim);
    ctx.save();
    ctx.lineWidth = 1; ctx.strokeStyle = done ? (inc ? PAL.bAct : PAL.bDone) : PAL.bIdle;
    ctx.beginPath();
    ctx.moveTo(a.x + 0.5, a.y + off + 0.5); ctx.lineTo(mx + off + 0.5, a.y + off + 0.5);
    ctx.lineTo(mx + off + 0.5, b.y + off + 0.5); ctx.lineTo(b.x + 0.5, b.y + off + 0.5);
    ctx.stroke();
    ctx.lineWidth = done ? 1.35 : 1; ctx.strokeStyle = tone; ctx.setLineDash(done ? [] : [3, 3]);
    ctx.beginPath();
    ctx.moveTo(a.x + 0.5, a.y + 0.5); ctx.lineTo(mx + 0.5, a.y + 0.5);
    ctx.lineTo(mx + 0.5, b.y + 0.5); ctx.lineTo(b.x + 0.5, b.y + 0.5);
    ctx.stroke();
    ctx.restore();
    for (const [vx, vy] of [[mx, a.y], [mx, b.y]]) {
      ctx.fillStyle = PAL.bg; ctx.fillRect(vx - 1.5, vy - 1.5, 3, 3);
      ctx.strokeStyle = done ? tone : PAL.dim; ctx.lineWidth = 1; ctx.strokeRect(vx - 1.5, vy - 1.5, 3, 3);
    }
    if (done) {
      const count = inc ? 3 : 2, vel = inc ? 1.45 : 0.85, accent = inc ? PAL.amber : PAL.cyan;
      for (let p = 0; p < count; p += 1) {
        drawComet(ctx, a, b, (sec * vel + i * 0.17 + p / count) % 1, p === 2 ? off : 0, accent, state.isError && inc);
      }
    } else if (out) {
      drawComet(ctx, a, b, (sec * 0.72 + i * 0.13) % 1, off, PAL.cyan, state.isError);
    }
  }
}

function drawNodes(ctx, nodes, state, sec) {
  for (const nd of nodes) {
    const done = nd.idx < state.phaseIdx;
    const active = nd.idx === state.phaseIdx;
    const tone = state.isError && active ? PAL.crit : (active ? PAL.amber : (done ? PAL.green : PAL.dim));
    if (active) {
      for (let r = 0; r < 2; r += 1) {
        const life = (sec * 0.92 + r * 0.5) % 1;
        const alpha = ((1 - life) * 0.65).toFixed(2);
        ctx.strokeStyle = state.isError ? `rgba(255, 92, 77, ${alpha})` : (r ? `rgba(255, 180, 68, ${alpha})` : `rgba(92, 230, 255, ${alpha})`);
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(nd.x, nd.y, 7.5 + life * 16, 0, Math.PI * 2); ctx.stroke();
      }
      for (let s = 0; s < 8; s += 1) {
        const ang = (Math.PI * 2 * s) / 8 + sec * 0.55;
        const burst = (sec * 1.65 + s * 0.21) % 1;
        const r0 = 8 + burst * 9.5;
        const r1 = r0 + (3.8 - burst * 2.2);
        const x1 = nd.x + Math.cos(ang) * r1;
        const y1 = nd.y + Math.sin(ang) * r1;
        ctx.strokeStyle = s % 2 === 0 ? (state.isError ? PAL.crit : PAL.cyan) : PAL.amber;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(nd.x + Math.cos(ang) * r0, nd.y + Math.sin(ang) * r0); ctx.lineTo(x1, y1); ctx.stroke();
        ctx.fillStyle = PAL.hi; ctx.fillRect(Math.round(x1), Math.round(y1), 1.5, 1.5);
      }
      drawReticle(ctx, nd.x, nd.y, 11.5, sec * 1.5, state.isError ? PAL.crit : PAL.cyan, [4, 3]);
      drawReticle(ctx, nd.x, nd.y, 15, -sec * 0.95, PAL.amber, [2, 4]);
    }
    ctx.fillStyle = PAL.bg; ctx.fillRect(nd.x - 5, nd.y - 5, 10, 10);
    ctx.strokeStyle = tone; ctx.lineWidth = active ? 1.5 : 1; ctx.strokeRect(nd.x - 5.5, nd.y - 5.5, 11, 11);
    if (done || active) { ctx.fillStyle = active ? PAL.hi : tone; ctx.fillRect(nd.x - 2, nd.y - 2, 4, 4); }
    const ly = nd.idx % 2 === 0 ? nd.y - 9 : nd.y + 9;
    ctx.font = `${active ? '700' : '600'} 8px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = nd.idx % 2 === 0 ? 'bottom' : 'top';
    ctx.fillStyle = PAL.labelBg; ctx.fillRect(nd.x - 22, nd.idx % 2 === 0 ? ly - 9 : ly, 44, 9);
    ctx.fillStyle = active ? PAL.hi : (done ? PAL.cyan : PAL.textDim);
    ctx.fillText(nd.short, nd.x, ly);
  }
}

function drawOscilloscope(ctx, w, h, state, sec) {
  const count = Math.max(22, Math.floor((w - 16) / 9));
  const step = (w - 16) / count;
  const energy = 0.38 + (state.phaseIdx / 5) * 0.36 + Math.min(0.26, (state.toolCount + state.memoryHits) * 0.055);
  for (let b = 0; b < count; b += 1) {
    const wave = 0.5 + 0.5 * Math.sin(sec * 5.6 + b * 0.52 + state.phaseIdx * 0.85);
    const spike = 0.5 + 0.5 * Math.cos(sec * 3.1 - b * 0.37);
    const bh = Math.max(2, Math.round(2 + (wave * 0.72 + spike * 0.28) * 10 * energy));
    const bx = Math.round(8 + b * step);
    const peak = b % 6 === state.phaseIdx;
    ctx.fillStyle = peak ? (state.isError ? PAL.crit : PAL.amber) : (wave > 0.68 ? PAL.cyan : PAL.dim);
    ctx.fillRect(bx, h - 3 - bh, 2, bh);
    if (peak || wave > 0.82) { ctx.fillStyle = PAL.hi; ctx.fillRect(bx, h - 5 - bh, 2, 1); }
  }
}

export function drawQuantumPulseMatrix(ctx, canvasEl, state, nowMs, { dpr = 1, reduced = false, frozen = false } = {}) {
  if (!ctx || !state) return;
  const rect = canvasEl?.getBoundingClientRect?.() || {};
  const w = Math.max(220, Math.round(rect.width || canvasEl?.width || 336));
  const h = Math.max(96, Math.round(rect.height || canvasEl?.height || 124));
  const safeDpr = Math.max(1, Math.min(Number(dpr) || 1, 2));
  const pw = Math.round(w * safeDpr);
  const ph = Math.round(h * safeDpr);
  if (canvasEl && (canvasEl.width !== pw || canvasEl.height !== ph)) { canvasEl.width = pw; canvasEl.height = ph; }

  const phaseIdx = Math.max(0, Math.min(THINK_STAGES.length - 1, Math.round(Number(state.phaseIdx) || 0)));
  const norm = {
    ...state, phaseIdx,
    toolCount: Math.max(0, Math.round(Number(state.toolCount) || 0)),
    memoryHits: Math.max(0, Math.round(Number(state.memoryHits) || 0)),
  };
  const stage = THINK_STAGES[phaseIdx] || THINK_STAGES[0];
  const sec = reduced || frozen ? 0.42 : (Number(nowMs) || 0) / 1000;
  const padX = 28;
  const stepX = (w - padX * 2) / (THINK_STAGES.length - 1);
  const nodes = THINK_STAGES.map((st, idx) => ({
    ...st, idx, x: Math.round(padX + idx * stepX), y: Math.round(idx % 2 === 0 ? h * 0.35 : h * 0.63),
  }));

  ctx.save();
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  drawSubstrate(ctx, w, h, stage, norm, frozen, reduced);
  drawInfoStream(ctx, w, h, buildStreamTokens(norm), sec);
  drawCircuits(ctx, nodes, norm, sec);
  drawNodes(ctx, nodes, norm, sec);
  drawOscilloscope(ctx, w, h, norm, sec);
  ctx.restore();
}
