/**
 * MOSS 550W 3D Stage Quantum Thinking Matrix Overlay (#stage-think-matrix).
 *
 * Pure factory-injected DOM controller — zero bare document.getElementById/querySelector.
 * Draws a crisp 1px high-DPI 6-node Quantum Synaptic Topology on #010305 void and stops
 * requestAnimationFrame immediately when hidden, frozen, document.hidden, or reduced-motion.
 */
import { t } from './i18n.js';

const STAGES = [
  { id: 'perceive', code: '01', short: 'PERCEIVE' },
  { id: 'memory', code: '02', short: 'MEMORY' },
  { id: 'route', code: '03', short: 'ROUTE' },
  { id: 'tools', code: '04', short: 'TOOLS' },
  { id: 'synthesize', code: '05', short: 'SYNTH' },
  { id: 'affect', code: '06', short: 'AFFECT' },
];
const STAGE_IDX = Object.fromEntries(STAGES.map((s, i) => [s.id, i]));
const PAL = {
  bg: '#010305', grid: 'rgba(92, 230, 255, 0.08)', rail: '#173240', dim: '#24495b',
  textDim: '#7fa1b2', hi: '#dfeaf0', cyan: '#5ce6ff', amber: '#ffb444', green: '#52e58c', crit: '#ff5c4d',
};

const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };

function normalizePhase(raw) {
  const p = String(raw || '').trim().toLowerCase();
  return p === 'synth' ? 'synthesize' : (p in STAGE_IDX ? p : 'perceive');
}

function parseStartMs(payload, nowWall) {
  if (Number.isFinite(Number(payload.elapsed_ms)) && Number(payload.elapsed_ms) >= 0) {
    return nowWall - Number(payload.elapsed_ms);
  }
  const raw = payload.started_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e11 ? raw : raw * 1000;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return nowWall;
}

function normalizePayload(raw, nowWall) {
  if (!raw || typeof raw !== 'object') return null;
  const phase = normalizePhase(raw.phase);
  const tools = Array.isArray(raw.active_tools)
    ? raw.active_tools.map((x) => (typeof x === 'string' ? x : (x?.label || x?.name || ''))).filter(Boolean)
    : [];
  const toolCount = Number.isFinite(Number(raw.active_tools)) ? Math.max(0, Math.round(Number(raw.active_tools))) : tools.length;
  return {
    turnId: String(raw.turn_id || raw.id || '__live__'),
    phase,
    phaseIdx: STAGE_IDX[phase] ?? 0,
    startedAtMs: parseStartMs(raw, nowWall),
    route: String(raw.route || '').trim(),
    model: String(raw.model || '').trim(),
    toolCount,
    memoryHits: Math.max(0, Math.round(Number(raw.memory_hits) || 0)),
    detail: String(raw.detail || '').trim(),
    isError: Boolean(raw.error || String(raw.route || '').toLowerCase().includes('error')),
  };
}

function pointAlongOrthogonal(x0, y0, x1, y1, frac) {
  const mx = Math.round((x0 + x1) * 0.5);
  const pts = [{ x: x0, y: y0 }, { x: mx, y: y0 }, { x: mx, y: y1 }, { x: x1, y: y1 }];
  const segs = [];
  let total = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    segs.push({ a: pts[i], b: pts[i + 1], len });
    total += len;
  }
  let target = Math.max(0, Math.min(1, frac)) * total;
  for (const s of segs) {
    if (target <= s.len || s === segs[segs.length - 1]) {
      const u = s.len > 0 ? target / s.len : 0;
      return { x: s.a.x + (s.b.x - s.a.x) * u, y: s.a.y + (s.b.y - s.a.y) * u };
    }
    target -= s.len;
  }
  return pts[pts.length - 1];
}

export function createStageThinkMatrix({ containerEl, canvasEl, phaseEl, elapsedEl, metaEl, closeBtn } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const reducedQuery = win?.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  let liveState = null;
  let closedTurnId = null;
  let previewUntil = 0;
  let previewStartedAt = 0;
  let previewTimer = 0;
  let frozen = false;
  let rafId = 0;
  let lastDomKey = '';
  let lastElapsedTxt = '';
  let destroyed = false;

  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);

  function effectiveState(nowWall) {
    if (liveState && liveState.turnId !== closedTurnId) return { ...liveState, isPreview: false };
    if (previewUntil > nowWall) {
      const stepIdx = Math.min(STAGES.length - 1, Math.floor((Math.max(0, nowWall - previewStartedAt) / 750) % STAGES.length));
      const st = STAGES[stepIdx];
      return {
        turnId: '__preview__', phase: st.id, phaseIdx: stepIdx, startedAtMs: previewStartedAt,
        route: '550W-CORE', model: 'QUANTUM-SYNAPSE', toolCount: stepIdx >= 3 ? 1 : 0,
        memoryHits: stepIdx >= 1 ? 3 : 0, detail: tr('think.active_hint', '6-stage cognitive telemetry'),
        isError: false, isPreview: true,
      };
    }
    return null;
  }

  function makeBadge(text, state) {
    const span = doc.createElement('span');
    span.className = 'fui-badge fui-num';
    if (state) span.dataset.state = state;
    span.textContent = text;
    return span;
  }

  function syncDomReadouts(state, nowWall, force = false) {
    if (!state) return;
    if (elapsedEl) {
      const sec = Math.max(0, (nowWall - state.startedAtMs) / 1000).toFixed(2).padStart(5, '0');
      const txt = t('think.elapsed', { sec });
      if (txt !== lastElapsedTxt || force) { lastElapsedTxt = txt; elapsedEl.textContent = txt; }
    }
    const stage = STAGES[state.phaseIdx] || STAGES[0];
    const phaseLabel = tr(`think.stage_${stage.id}`, stage.short);
    const domKey = `${state.isPreview}|${stage.id}|${state.route}|${state.model}|${state.memoryHits}|${state.toolCount}|${state.detail}|${phaseLabel}`;
    if (!force && domKey === lastDomKey) return;
    lastDomKey = domKey;

    if (phaseEl) {
      phaseEl.textContent = `${stage.code} · ${phaseLabel}`;
      phaseEl.dataset.state = state.isError ? 'crit' : (state.isPreview ? 'data' : (stage.id === 'affect' ? 'ok' : 'warn'));
    }
    if (metaEl && doc) {
      const nodes = [];
      if (state.isPreview) nodes.push(makeBadge(tr('think.preview_badge', 'PREVIEW'), 'data'));
      if (state.route) nodes.push(makeBadge(state.route.toUpperCase(), state.isError ? 'crit' : 'ok'));
      if (state.model) nodes.push(makeBadge(state.model.slice(0, 18), 'data'));
      if (state.memoryHits > 0) nodes.push(makeBadge(`MEM ${state.memoryHits}`, 'data'));
      if (state.toolCount > 0) nodes.push(makeBadge(`TOOLS ${state.toolCount}`, 'warn'));
      if (state.detail) {
        const det = doc.createElement('span');
        det.className = 'moss-think-matrix__detail fui-num';
        det.textContent = state.detail.slice(0, 44);
        nodes.push(det);
      }
      metaEl.replaceChildren(...nodes);
    }
    if (closeBtn) {
      const closeLabel = tr('think.close', 'Close');
      closeBtn.setAttribute('aria-label', closeLabel);
      closeBtn.title = closeLabel;
    }
  }

  function drawReticle(ctx, x, y, radius, angle, color, dash) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function drawCanvas(state, nowMs) {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx || !state) return;
    const rect = canvasEl.getBoundingClientRect();
    const w = Math.max(220, Math.round(rect.width || canvasEl.width || 320));
    const h = Math.max(88, Math.round(rect.height || canvasEl.height || 108));
    const dpr = Math.min(win?.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvasEl.width !== pw || canvasEl.height !== ph) { canvasEl.width = pw; canvasEl.height = ph; }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = PAL.bg;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = PAL.grid;
    ctx.lineWidth = 1;
    for (let gx = 16; gx < w; gx += 24) {
      ctx.beginPath(); ctx.moveTo(gx + 0.5, 0); ctx.lineTo(gx + 0.5, h); ctx.stroke();
    }
    ctx.strokeStyle = PAL.rail;
    ctx.beginPath(); ctx.moveTo(6, 13.5); ctx.lineTo(w - 6, 13.5); ctx.stroke();

    ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = PAL.textDim;
    ctx.fillText('SYNAPSE MATRIX // 6-STAGE', 8, 7.5);
    ctx.textAlign = 'right';
    ctx.fillStyle = state.isError ? PAL.crit : PAL.cyan;
    ctx.fillText(`${STAGES[state.phaseIdx].code}/06`, w - 8, 7.5);

    const padX = 28;
    const stepX = (w - padX * 2) / (STAGES.length - 1);
    const nodes = STAGES.map((st, idx) => ({
      ...st, idx, x: Math.round(padX + idx * stepX), y: Math.round(idx % 2 === 0 ? h * 0.36 : h * 0.62),
    }));
    const sec = isReduced() || frozen ? 0.35 : nowMs / 1000;

    for (let i = 0; i < nodes.length - 1; i += 1) {
      const a = nodes[i];
      const b = nodes[i + 1];
      const mx = Math.round((a.x + b.x) * 0.5);
      const completed = i < state.phaseIdx;
      const incoming = i === state.phaseIdx - 1;

      ctx.save();
      ctx.lineWidth = completed ? 1.25 : 1;
      ctx.strokeStyle = completed ? (incoming ? (state.isError ? PAL.crit : PAL.amber) : PAL.green) : PAL.dim;
      ctx.setLineDash(completed ? [] : [3, 3]);
      ctx.beginPath();
      ctx.moveTo(a.x + 0.5, a.y + 0.5);
      ctx.lineTo(mx + 0.5, a.y + 0.5);
      ctx.lineTo(mx + 0.5, b.y + 0.5);
      ctx.lineTo(b.x + 0.5, b.y + 0.5);
      ctx.stroke();
      ctx.restore();

      if (completed) {
        const frac = (sec * (incoming ? 1.35 : 0.75) + i * 0.19) % 1;
        const p = pointAlongOrthogonal(a.x, a.y, b.x, b.y, frac);
        const tail = pointAlongOrthogonal(a.x, a.y, b.x, b.y, Math.max(0, frac - 0.12));
        ctx.strokeStyle = incoming ? PAL.hi : PAL.cyan;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(tail.x, tail.y); ctx.lineTo(p.x, p.y); ctx.stroke();
        ctx.fillStyle = incoming ? PAL.amber : PAL.cyan;
        ctx.fillRect(Math.round(p.x - 1.5), Math.round(p.y - 1.5), 3, 3);
      }
    }

    for (const nd of nodes) {
      const done = nd.idx < state.phaseIdx;
      const active = nd.idx === state.phaseIdx;
      const tone = state.isError && active ? PAL.crit : (active ? PAL.amber : (done ? PAL.green : PAL.dim));
      if (active) {
        drawReticle(ctx, nd.x, nd.y, 12, sec * 1.45, state.isError ? PAL.crit : PAL.cyan, [4, 3]);
        drawReticle(ctx, nd.x, nd.y, 15.5, -sec * 0.9, PAL.amber, [2, 4]);
      }
      ctx.fillStyle = PAL.bg;
      ctx.fillRect(nd.x - 5, nd.y - 5, 10, 10);
      ctx.strokeStyle = tone;
      ctx.lineWidth = active ? 1.5 : 1;
      ctx.strokeRect(nd.x - 5.5, nd.y - 5.5, 11, 11);
      if (done || active) {
        ctx.fillStyle = active ? PAL.hi : tone;
        ctx.fillRect(nd.x - 2, nd.y - 2, 4, 4);
      }
      ctx.fillStyle = active ? PAL.hi : (done ? PAL.cyan : PAL.textDim);
      ctx.font = `${active ? '700' : '600'} 8.5px "JetBrains Mono", ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = nd.idx % 2 === 0 ? 'bottom' : 'top';
      ctx.fillText(nd.short, nd.x, nd.idx % 2 === 0 ? nd.y - 9 : nd.y + 9);
    }

    const barCount = Math.max(18, Math.floor((w - 16) / 10));
    const barStep = (w - 16) / barCount;
    const energy = 0.35 + (state.phaseIdx / 5) * 0.4 + Math.min(0.25, (state.toolCount + state.memoryHits) * 0.05);
    for (let b = 0; b < barCount; b += 1) {
      const wave = 0.5 + 0.5 * Math.sin(sec * 5.2 + b * 0.55 + state.phaseIdx * 0.9);
      const bh = Math.max(2, Math.round(2 + wave * 10 * energy));
      ctx.fillStyle = b % 6 === state.phaseIdx ? PAL.amber : (wave > 0.7 ? PAL.cyan : PAL.dim);
      ctx.fillRect(Math.round(8 + b * barStep), h - 4 - bh, 2, bh);
    }
    ctx.restore();
  }

  function stopRaf() {
    if (rafId && win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function tick() {
    rafId = 0;
    if (destroyed) return;
    const nowWall = Date.now();
    const state = effectiveState(nowWall);
    if (!state || frozen || isDocHidden()) {
      if (containerEl) containerEl.hidden = !state;
      if (state) { syncDomReadouts(state, nowWall); drawCanvas(state, win?.performance?.now?.() ?? nowWall); }
      return;
    }
    if (containerEl) containerEl.hidden = false;
    syncDomReadouts(state, nowWall);
    drawCanvas(state, win?.performance?.now?.() ?? nowWall);
    if (!isReduced() && win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 550W quantum thinking synaptic canvas; pauses when hidden/frozen/reduced-motion
    }
  }

  function syncLoop(forceDom = false) {
    if (destroyed) return;
    const nowWall = Date.now();
    const state = effectiveState(nowWall);
    if (!state) {
      stopRaf();
      if (containerEl) containerEl.hidden = true;
      lastDomKey = '';
      lastElapsedTxt = '';
      return;
    }
    if (containerEl) containerEl.hidden = false;
    syncDomReadouts(state, nowWall, forceDom);
    drawCanvas(state, win?.performance?.now?.() ?? nowWall);
    if (frozen || isDocHidden() || isReduced()) { stopRaf(); return; }
    if (!rafId && win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 550W quantum thinking synaptic canvas; pauses when hidden/frozen/reduced-motion
    }
  }

  const clearPreviewTimer = () => { if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; } };
  const closeOverlay = () => {
    clearPreviewTimer();
    previewUntil = 0;
    if (liveState) closedTurnId = liveState.turnId;
    syncLoop();
  };
  const onSync = () => syncLoop();

  doc?.addEventListener?.('visibilitychange', onSync);
  reducedQuery?.addEventListener?.('change', onSync);
  closeBtn?.addEventListener?.('click', closeOverlay);
  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(() => {
      const state = effectiveState(Date.now());
      if (state && containerEl && !containerEl.hidden) drawCanvas(state, win?.performance?.now?.() ?? Date.now());
    });
    resizeObs.observe(canvasEl);
  }

  return {
    update(thinkingPayload) {
      const next = normalizePayload(thinkingPayload, Date.now());
      if (!next) { liveState = null; closedTurnId = null; }
      else { if (closedTurnId && next.turnId !== closedTurnId) closedTurnId = null; liveState = next; }
      syncLoop();
    },
    preview(durationMs = 5200) {
      const ms = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 5200;
      const nowWall = Date.now();
      closedTurnId = null;
      previewStartedAt = nowWall;
      previewUntil = nowWall + ms;
      clearPreviewTimer();
      previewTimer = setTimeout(() => { previewTimer = 0; previewUntil = 0; syncLoop(); }, ms + 25);
      syncLoop(true);
    },
    setFrozen(nextFrozen) { frozen = Boolean(nextFrozen); syncLoop(); },
    refreshI18n() { syncLoop(true); },
    destroy() {
      destroyed = true;
      stopRaf();
      clearPreviewTimer();
      resizeObs?.disconnect();
      doc?.removeEventListener?.('visibilitychange', onSync);
      reducedQuery?.removeEventListener?.('change', onSync);
      closeBtn?.removeEventListener?.('click', closeOverlay);
    },
  };
}
