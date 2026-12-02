/**
 * MOSS 550W Brain Deck Cognitive Trace Topology & Replay Visualizer (#brain-neural-deck).
 *
 * Pure factory-injected DOM controller — zero bare document.getElementById/querySelector.
 * Draws an interactive high-DPI 1px 6-stage cognitive execution topology on #010305 void
 * with 1.8s traveling signal pulse replay, respecting visibility & prefers-reduced-motion.
 */
import { formatClock, getLocale, t } from '../i18n.js';

const REPLAY_MS = 1800;
const PAL = {
  bg: '#010305', grid: 'rgba(92, 230, 255, 0.06)', rail: '#173240', dimLine: '#1d3c4d',
  dimText: '#557280', text: '#a9c0cc', hi: '#dfeaf0',
  ok: '#52e58c', data: '#5ce6ff', warn: '#ffb444', crit: '#ff5c4d',
};

const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };
const stateTone = (s) => (s === 'ok' ? PAL.ok : s === 'warn' ? PAL.warn : s === 'crit' ? PAL.crit : s === 'idle' ? PAL.dimText : PAL.data);

function routeState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  return (r === 'local' || r === 'direct_rule' || r === 'direct') ? 'ok' : 'data';
}

function localizedEmotionLabel(emo) {
  if (!emo?.id) return '';
  const key = `emotion.${emo.id}`;
  const loc = t(key);
  if (loc !== key) return loc;
  return getLocale().startsWith('zh') ? (emo.label_zh || emo.label_en || emo.id) : (emo.label_en || emo.label_zh || emo.id);
}

function buildStageModel(rec) {
  if (!rec) return [];
  const rawStages = rec.stages && typeof rec.stages === 'object' ? rec.stages : {};
  const soulN = rec.soulHits?.length || 0;
  const sagN = rec.sagHits?.length || 0;
  const rsiN = rec.rsiApplied?.length || 0;
  const blkN = rec.rsiSuppressed?.length || 0;
  const memTotal = soulN + sagN + rsiN + blkN;
  const toolN = rec.tools?.length || 0;
  const rSt = routeState(rec.route);
  const emo = rec.emotion?.id ? rec.emotion : null;
  const memSub = memTotal > 0
    ? [soulN ? `S${soulN}` : '', sagN ? `G${sagN}` : '', rsiN ? `R+${rsiN}` : '', blkN ? `B${blkN}` : ''].filter(Boolean).join(' ')
    : tr('trace.none', 'NONE');
  const routeSub = [rec.model ? rec.model.slice(0, 10) : String(rec.route || 'local').toUpperCase(), rec.replyMs != null ? `${rec.replyMs}ms` : ''].filter(Boolean).join(' · ');

  return [
    { id: 'perceive', idx: 0, code: '01', name: 'PERCEIVE', sub: tr('think.stage_perceive', 'PERCEIVE'), fired: rawStages.perceive !== false, state: 'ok' },
    { id: 'memory', idx: 1, code: '02', name: 'MEMORY', sub: memSub, fired: rawStages.memory !== undefined ? Boolean(rawStages.memory) : memTotal > 0, state: blkN > 0 ? 'warn' : 'data' },
    { id: 'route', idx: 2, code: '03', name: 'ROUTE', sub: routeSub, fired: rawStages.route !== undefined ? Boolean(rawStages.route) : Boolean(rec.route || rec.model), state: rSt },
    { id: 'tools', idx: 3, code: '04', name: 'TOOLS', sub: toolN > 0 ? `${toolN} TOOLS` : 'DIRECT', fired: rawStages.tools !== undefined ? Boolean(rawStages.tools) : toolN > 0, state: toolN > 0 ? 'ok' : 'idle' },
    { id: 'synthesize', idx: 4, code: '05', name: 'SYNTH', sub: tr('think.stage_synthesize', 'SYNTH'), fired: rawStages.synthesize !== undefined ? Boolean(rawStages.synthesize) : true, state: rSt === 'warn' ? 'warn' : 'ok' },
    { id: 'affect', idx: 5, code: '06', name: 'AFFECT', sub: emo ? (emo.code || localizedEmotionLabel(emo).slice(0, 10).toUpperCase()) : 'CALM', fired: rawStages.affect !== undefined ? Boolean(rawStages.affect) : Boolean(emo), state: emo?.state || 'data' },
  ];
}

export function createNeuralVisualizer({ containerEl, canvasEl, replayBtn, metaEl, stageBarEl } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const reducedQuery = win?.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  let currentRec = null;
  let visible = false;
  let rafId = 0;
  let replayStartMs = 0;
  let replayProgress = 1;
  let replayActive = false;
  let hoveredIdx = -1;
  let blockBounds = [];
  let destroyed = false;

  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);
  const stopRaf = () => { if (rafId && win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId); rafId = 0; };

  function makeChip(label, value, state) {
    const chip = doc.createElement('span');
    chip.className = 'fui-badge fui-num';
    if (state) chip.dataset.state = state;
    chip.textContent = label ? `${label} ${value}` : String(value);
    return chip;
  }

  function syncDom() {
    if (replayBtn) {
      replayBtn.disabled = !currentRec;
      replayBtn.textContent = tr('think.replay', 'Replay');
    }
    if (!currentRec) {
      if (metaEl) metaEl.textContent = tr('think.topology_empty', 'Select a turn trace to inspect cognitive topology.');
      if (stageBarEl) stageBarEl.replaceChildren();
      return;
    }
    if (metaEl) {
      const stamp = currentRec.createdAt ? formatClock(currentRec.createdAt) : '--:--:--';
      const preview = currentRec.userPreview
        ? currentRec.userPreview.slice(0, 44)
        : (currentRec.turnId ? `#${String(currentRec.turnId).slice(0, 10)}` : 'TURN');
      metaEl.textContent = `${stamp} · ${preview}`;
    }
    if (stageBarEl && doc) {
      const rSt = routeState(currentRec.route);
      const memN = (currentRec.soulHits?.length || 0) + (currentRec.sagHits?.length || 0) + (currentRec.rsiApplied?.length || 0);
      const toolN = currentRec.tools?.length || 0;
      const chips = [
        makeChip('', [currentRec.route.toUpperCase(), currentRec.model].filter(Boolean).join(' / '), rSt),
        makeChip('LAT', currentRec.replyMs != null ? `${currentRec.replyMs}ms` : '—', 'data'),
        makeChip('MEM', memN, memN > 0 ? 'data' : 'idle'),
        makeChip('TOOLS', toolN, toolN > 0 ? 'ok' : 'idle'),
      ];
      if (currentRec.emotion?.id) {
        chips.push(makeChip(currentRec.emotion.code || 'EMO', localizedEmotionLabel(currentRec.emotion), currentRec.emotion.state || 'data'));
      }
      stageBarEl.replaceChildren(...chips);
    }
  }

  function drawFrame(progress = 1) {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx) return;
    const rect = canvasEl.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || canvasEl.width || 640));
    const h = Math.max(116, Math.round(rect.height || canvasEl.height || 144));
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
    for (let gx = 24; gx < w; gx += 32) {
      ctx.beginPath(); ctx.moveTo(gx + 0.5, 0); ctx.lineTo(gx + 0.5, h); ctx.stroke();
    }
    ctx.strokeStyle = PAL.rail;
    ctx.beginPath();
    ctx.moveTo(8, 17.5); ctx.lineTo(w - 8, 17.5);
    ctx.moveTo(8, h - 14.5); ctx.lineTo(w - 8, h - 14.5);
    ctx.stroke();

    ctx.font = '600 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = PAL.dimText;
    ctx.fillText('550W COGNITIVE TOPOLOGY // 6-STAGE TRACE', 10, 9.5);
    ctx.textAlign = 'right';
    ctx.fillStyle = currentRec ? PAL.data : PAL.dimText;
    ctx.fillText(currentRec ? `${Math.round(progress * 100)}%` : 'STANDBY', w - 10, 9.5);

    const stages = buildStageModel(currentRec || { route: '', tools: [], soulHits: [], sagHits: [], rsiApplied: [] });
    const padX = 14;
    const gap = Math.max(10, Math.round(w * 0.025));
    const boxW = Math.max(42, Math.floor((w - padX * 2 - gap * 5) / 6));
    const boxH = Math.max(54, h - 54);
    const topY = Math.round((h - boxH) * 0.5) + 2;
    const cy = topY + Math.round(boxH * 0.5);

    blockBounds = stages.map((_, idx) => ({ idx, x: Math.round(padX + idx * (boxW + gap)), y: topY, w: boxW, h: boxH }));
    const firedIndices = stages.filter((s) => s.fired).map((s) => s.idx);
    const maxFired = firedIndices.length ? firedIndices[firedIndices.length - 1] : 0;
    const wavePos = progress * Math.max(1, maxFired);

    for (let i = 0; i < blockBounds.length - 1; i += 1) {
      const x0 = blockBounds[i].x + blockBounds[i].w;
      const x1 = blockBounds[i + 1].x;
      const edgeLit = Boolean(currentRec) && stages[i + 1].fired && wavePos >= i + 0.5;
      ctx.save();
      ctx.strokeStyle = edgeLit ? stateTone(stages[i + 1].state) : PAL.dimLine;
      ctx.lineWidth = edgeLit ? 1.5 : 1;
      if (!edgeLit) ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(x0, cy + 0.5); ctx.lineTo(x1, cy + 0.5); ctx.stroke();
      ctx.restore();

      const mx = Math.round((x0 + x1) * 0.5);
      ctx.strokeStyle = edgeLit ? PAL.hi : PAL.dimLine;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(mx - 2, cy - 2.5); ctx.lineTo(mx + 1, cy + 0.5); ctx.lineTo(mx - 2, cy + 3.5); ctx.stroke();
    }

    if (currentRec && replayActive && progress < 1 && firedIndices.length > 0) {
      const idxFloat = Math.min(maxFired, wavePos);
      const segIdx = Math.min(blockBounds.length - 1, Math.floor(idxFloat));
      const frac = idxFloat - segIdx;
      const curBox = blockBounds[segIdx];
      const nxtBox = blockBounds[Math.min(blockBounds.length - 1, segIdx + 1)];
      const px = Math.round((curBox.x + curBox.w * 0.5) + ((nxtBox.x + nxtBox.w * 0.5) - (curBox.x + curBox.w * 0.5)) * frac);
      ctx.fillStyle = PAL.hi;
      ctx.fillRect(px - 3, cy - 2, 6, 4);
      ctx.fillStyle = PAL.data;
      ctx.fillRect(px - 8, cy - 1, 5, 2);
    }

    for (let i = 0; i < stages.length; i += 1) {
      const st = stages[i];
      const b = blockBounds[i];
      const reached = Boolean(currentRec) && st.fired && (progress >= 1 || wavePos >= i - 0.15);
      const pulseHit = Boolean(currentRec) && replayActive && st.fired && Math.abs(wavePos - i) < 0.45;
      const hovered = i === hoveredIdx;
      const tone = reached ? stateTone(st.state) : PAL.dimLine;

      ctx.fillStyle = PAL.bg;
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeStyle = hovered ? PAL.hi : tone;
      ctx.lineWidth = pulseHit || hovered ? 1.5 : 1;
      ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1);
      ctx.fillStyle = reached ? tone : PAL.dimLine;
      ctx.fillRect(b.x + 1, b.y + 1, b.w - 2, reached ? 2 : 1);
      if (pulseHit) {
        ctx.strokeStyle = PAL.hi;
        ctx.lineWidth = 1;
        ctx.strokeRect(b.x - 2.5, b.y - 2.5, b.w + 5, b.h + 5);
      }

      ctx.textAlign = 'center';
      ctx.fillStyle = reached ? tone : PAL.dimText;
      ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(st.code, b.x + b.w * 0.5, b.y + 12);
      ctx.fillStyle = reached ? PAL.hi : PAL.dimText;
      ctx.font = `${reached ? '700' : '600'} 10px "JetBrains Mono", ui-monospace, monospace`;
      ctx.fillText(st.name, b.x + b.w * 0.5, b.y + Math.round(b.h * 0.5));
      ctx.fillStyle = reached ? PAL.text : PAL.dimText;
      ctx.font = '500 8.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(st.sub.slice(0, 12), b.x + b.w * 0.5, b.y + b.h - 11);
    }

    ctx.textAlign = currentRec ? 'left' : 'center';
    ctx.fillStyle = PAL.dimText;
    ctx.font = `${currentRec ? '500 8.5px' : '600 10px'} "JetBrains Mono", ui-monospace, monospace`;
    ctx.fillText(
      currentRec ? `SYNAPSES LIT ${firedIndices.length}/6 · ${currentRec.route.toUpperCase()}` : tr('think.topology_empty', 'NO TRACE SELECTED'),
      currentRec ? 10 : w * 0.5,
      h - 7,
    );
    ctx.restore();
  }

  function stepReplay(nowMs) {
    rafId = 0;
    if (destroyed || !visible || isDocHidden() || !currentRec) { replayActive = false; return; }
    replayProgress = Math.min(1, Math.max(0, nowMs - replayStartMs) / REPLAY_MS);
    drawFrame(replayProgress);
    if (replayProgress < 1 && !isReduced() && win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(stepReplay); // fui-lint-ignore: R15 550W cognitive trace replay wave; stops after 1.8s or when hidden/reduced-motion
    } else {
      replayActive = false;
      replayProgress = 1;
      drawFrame(1);
    }
  }

  function replay() {
    if (destroyed || !currentRec) return;
    stopRaf();
    if (!visible || isDocHidden() || isReduced()) {
      replayActive = false;
      replayProgress = 1;
      if (visible) drawFrame(1);
      return;
    }
    replayActive = true;
    replayProgress = 0;
    replayStartMs = win?.performance?.now?.() ?? Date.now();
    drawFrame(0);
    if (win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(stepReplay); // fui-lint-ignore: R15 550W cognitive trace replay wave; stops after 1.8s or when hidden/reduced-motion
    }
  }

  function onPointerMove(ev) {
    if (!canvasEl || !blockBounds.length) return;
    const rect = canvasEl.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    const hit = blockBounds.findIndex((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    if (hit !== hoveredIdx) {
      hoveredIdx = hit;
      canvasEl.style.cursor = hit >= 0 && currentRec ? 'pointer' : 'default';
      if (visible && !replayActive) drawFrame(replayProgress);
    }
  }

  function onPointerLeave() {
    if (hoveredIdx !== -1) {
      hoveredIdx = -1;
      if (canvasEl) canvasEl.style.cursor = 'default';
      if (visible && !replayActive) drawFrame(replayProgress);
    }
  }

  const onCanvasClick = () => { if (currentRec && hoveredIdx >= 0) replay(); };
  const onVisibility = () => {
    if (isDocHidden()) { stopRaf(); replayActive = false; }
    else if (visible) drawFrame(replayProgress);
  };

  replayBtn?.addEventListener('click', replay);
  canvasEl?.addEventListener('pointermove', onPointerMove);
  canvasEl?.addEventListener('pointerleave', onPointerLeave);
  canvasEl?.addEventListener('click', onCanvasClick);
  doc?.addEventListener?.('visibilitychange', onVisibility);

  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(() => { if (visible) drawFrame(replayProgress); });
    resizeObs.observe(canvasEl);
  }
  syncDom();

  return {
    selectTrace(rec, { replay: shouldReplay = true } = {}) {
      currentRec = rec || null;
      syncDom();
      if (!currentRec || !shouldReplay || !visible || isReduced() || isDocHidden()) {
        stopRaf();
        replayActive = false;
        replayProgress = 1;
        if (visible) drawFrame(1);
        return;
      }
      replay();
    },
    replay,
    setVisible(nextVisible) {
      visible = Boolean(nextVisible);
      if (!visible) { stopRaf(); replayActive = false; replayProgress = 1; return; }
      syncDom();
      drawFrame(replayProgress);
    },
    refreshI18n() { syncDom(); if (visible) drawFrame(replayProgress); },
    destroy() {
      destroyed = true;
      stopRaf();
      resizeObs?.disconnect();
      replayBtn?.removeEventListener('click', replay);
      canvasEl?.removeEventListener('pointermove', onPointerMove);
      canvasEl?.removeEventListener('pointerleave', onPointerLeave);
      canvasEl?.removeEventListener('click', onCanvasClick);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },
  };
}
