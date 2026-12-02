/**
 * MOSS 550W Brain Deck Affective Resonance Waveform & 5-Family Bar Matrix (#brain-emotion-arc).
 *
 * Pure factory-injected DOM controller (no bare DOM lookups, no blur/shadow),
 * strict 1px #010305 Wandering Earth FUI canvas rendering.
 */
import { getLocale, t } from '../i18n.js';

const FAMILIES = ['core', 'warmth', 'joy', 'wonder', 'gravity'];
const FAMILY_SHORT = { core: 'CORE', warmth: 'WARM', joy: 'JOY', wonder: 'WNDR', gravity: 'GRAV' };
const FAMILY_COLOR = { core: '#4ad8f5', warmth: '#ffbe4f', joy: '#52e58c', wonder: '#5ce6ff', gravity: '#ff4d3d' };
const FAMILY_VALENCE = { core: 0.05, warmth: 0.55, joy: 0.75, wonder: 0.35, gravity: -0.68 };
const EMO_FAM = {
  calm: 'core', focused: 'core', analytical: 'core', whisper: 'core',
  warm: 'warmth', empathetic: 'warmth', encouraging: 'warmth', proud: 'warmth',
  happy: 'joy', amused: 'joy', playful: 'joy', sarcastic: 'joy',
  curious: 'wonder', surprised: 'wonder', awe: 'wonder', somber: 'gravity', alert: 'gravity', urgent: 'gravity',
};
const PAL = {
  bg: '#010305', grid: 'rgba(92, 230, 255, 0.06)', rail: '#173240',
  dimLine: '#1d3c4d', dimText: '#557280', text: '#a9c0cc', hi: '#dfeaf0', act: '#ff9a2e',
};

const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };

function normalizeFamily(rawFam, id) {
  const f = String(rawFam || EMO_FAM[id] || '').trim().toLowerCase();
  return f in FAMILY_COLOR ? f : 'core';
}

function localizedEmotionLabel(emo) {
  if (!emo) return '—';
  const id = typeof emo === 'string' ? emo.trim().toLowerCase() : String(emo.id || '').trim().toLowerCase();
  if (!id) return '—';
  const loc = t(`emotion.${id}`);
  if (loc && loc !== `emotion.${id}`) return loc;
  if (typeof emo === 'object') {
    return getLocale().startsWith('zh') ? (emo.label_zh || emo.label_en || id.toUpperCase()) : (emo.label_en || emo.label_zh || id.toUpperCase());
  }
  return id.toUpperCase();
}

function normalizeTimeline(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawPts = Array.isArray(src.points) ? src.points : [];
  const points = rawPts.map((pt, idx) => {
    const id = String(pt?.id || 'calm').trim().toLowerCase();
    const family = normalizeFamily(pt?.family, id);
    const rawInt = Number(pt?.intensity);
    const intensity = Number.isFinite(rawInt) ? Math.max(0.35, Math.min(0.98, rawInt)) : 0.62;
    const rawVal = Number(pt?.valence);
    const valence = Number.isFinite(rawVal) ? Math.max(-1, Math.min(1, rawVal)) : FAMILY_VALENCE[family];
    return {
      idx, turn_id: String(pt?.turn_id || pt?.turnId || ''), created_at: String(pt?.created_at || pt?.createdAt || ''),
      id, code: String(pt?.code || '').trim(), family,
      label_zh: String(pt?.label_zh || '').trim(), label_en: String(pt?.label_en || '').trim(),
      state: String(pt?.state || 'data').trim().toLowerCase() || 'data', intensity, valence,
      energy: Number.isFinite(Number(pt?.energy)) ? Math.max(0, Math.min(1, Number(pt.energy))) : intensity,
    };
  });

  const rawDist = src.family_distribution && typeof src.family_distribution === 'object' ? src.family_distribution : {};
  const distVals = FAMILIES.map((f) => Math.max(0, Number(rawDist[f]) || 0));
  const distSum = distVals.reduce((a, b) => a + b, 0);
  const familyPct = Object.fromEntries(FAMILIES.map((f) => [f, 0]));
  if (distSum > 0) {
    FAMILIES.forEach((f, i) => { familyPct[f] = Math.round((distVals[i] / distSum) * 100); });
  } else if (points.length > 0) {
    const counts = Object.fromEntries(FAMILIES.map((f) => [f, 0]));
    for (const p of points) counts[p.family] += 1;
    for (const f of FAMILIES) familyPct[f] = Math.round((counts[f] / points.length) * 100);
  }

  const rawShift = String(src.mood_shift || 'steady').trim().toLowerCase();
  return {
    count: Math.max(points.length, Math.round(Number(src.count) || 0)),
    points,
    dominant: src.dominant_emotion || (points.length ? points[points.length - 1] : null),
    familyPct,
    moodShift: ['calming', 'energizing', 'stressed', 'steady'].includes(rawShift) ? rawShift : 'steady',
    stressStreak: Math.max(0, Math.round(Number(src.stress_streak) || 0)),
  };
}

export function createEmotionArcView({ containerEl, canvasEl, metaEl, summaryEl, onSelectTurn } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || metaEl?.ownerDocument || summaryEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);

  let model = normalizeTimeline(null);
  let selectedTurnId = '';
  let hoveredIdx = -1;
  let nodeCoords = [];
  let plotRightEdge = 0;
  let destroyed = false;

  const makeBadge = (text, state) => {
    const span = doc.createElement('span');
    span.className = 'fui-badge fui-num';
    if (state) span.dataset.state = state;
    span.textContent = text;
    return span;
  };

  function syncDom() {
    if (containerEl?.dataset) containerEl.dataset.hasPoints = model.points.length ? 'true' : 'false';
    const emptyText = tr('brain.emotion_arc_empty', 'No affective telemetry recorded yet.');

    if (metaEl) {
      if (!model.points.length) {
        metaEl.textContent = emptyText;
      } else if (doc?.createElement) {
        const shiftState = model.moodShift === 'stressed' ? (model.stressStreak >= 2 ? 'crit' : 'warn') : (model.moodShift === 'steady' ? 'data' : 'ok');
        const shiftTxt = tr(`brain.emotion_shift_${model.moodShift}`, model.moodShift.toUpperCase());
        const domObj = typeof model.dominant === 'object' ? model.dominant : { id: model.dominant };
        const countSpan = doc.createElement('span');
        countSpan.className = 'moss-card__meta fui-num';
        countSpan.textContent = model.stressStreak >= 2 ? `${model.points.length}T · S${model.stressStreak}` : `${model.points.length}T`;
        metaEl.replaceChildren(makeBadge(shiftTxt, shiftState), makeBadge(localizedEmotionLabel(model.dominant), String(domObj?.state || 'data')), countSpan);
      } else {
        metaEl.textContent = `${tr(`brain.emotion_shift_${model.moodShift}`, model.moodShift.toUpperCase())} · ${localizedEmotionLabel(model.dominant)} · ${model.points.length}T`;
      }
    }

    if (summaryEl) {
      if (!model.points.length) {
        summaryEl.textContent = emptyText;
      } else if (doc?.createElement) {
        summaryEl.replaceChildren(...FAMILIES.map((fam) => {
          const item = doc.createElement('span');
          item.className = 'moss-emotion-arc__fam fui-num';
          item.dataset.emotionFamily = fam;
          item.textContent = `${FAMILY_SHORT[fam]} ${model.familyPct[fam]}%`;
          return item;
        }));
      } else {
        summaryEl.textContent = FAMILIES.map((f) => `${FAMILY_SHORT[f]} ${model.familyPct[f]}%`).join(' · ');
      }
    }
  }

  function draw() {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx) return;
    const rect = canvasEl.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || canvasEl.width || 640));
    const h = Math.max(72, Math.round(rect.height || canvasEl.height || 84));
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
    for (let gx = 24; gx < w; gx += 32) { ctx.beginPath(); ctx.moveTo(gx + 0.5, 0); ctx.lineTo(gx + 0.5, h); ctx.stroke(); }
    ctx.strokeStyle = PAL.rail;
    ctx.beginPath(); ctx.moveTo(8, 15.5); ctx.lineTo(w - 8, 15.5); ctx.moveTo(8, h - 8.5); ctx.lineTo(w - 8, h - 8.5); ctx.stroke();

    const plotX0 = 10;
    const plotX1 = Math.max(150, Math.round(w * 0.72));
    plotRightEdge = plotX1;
    const plotTop = 18;
    const plotBottom = h - 11;
    const plotH = Math.max(24, plotBottom - plotTop);
    const midY = Math.round(plotTop + plotH * 0.5) + 0.5;

    ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = PAL.dimText;
    ctx.fillText('AFFECTIVE WAVEFORM // 550W', 10, 8.5);
    ctx.textAlign = 'right';
    ctx.fillStyle = model.points.length ? PAL.text : PAL.dimText;
    ctx.fillText('5-FAMILY MATRIX', w - 10, 8.5);

    ctx.strokeStyle = PAL.rail;
    ctx.beginPath(); ctx.moveTo(plotX1 + 6.5, 16); ctx.lineTo(plotX1 + 6.5, h - 9); ctx.stroke();

    ctx.save();
    ctx.strokeStyle = PAL.dimLine;
    ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(plotX0, midY); ctx.lineTo(plotX1, midY); ctx.stroke();
    ctx.restore();

    nodeCoords = [];
    const pts = model.points;
    if (!pts.length) {
      ctx.textAlign = 'center';
      ctx.fillStyle = PAL.dimText;
      ctx.font = '600 9.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(tr('brain.emotion_arc_empty', 'STANDBY // NO AFFECTIVE TELEMETRY'), Math.round((plotX0 + plotX1) * 0.5), midY);
    } else {
      const innerW = Math.max(20, plotX1 - plotX0 - 16);
      nodeCoords = pts.map((pt, i) => {
        const x = pts.length === 1 ? Math.round((plotX0 + plotX1) * 0.5) : Math.round(plotX0 + 8 + (i / (pts.length - 1)) * innerW);
        const norm = Math.max(0.08, Math.min(0.94, 0.5 + pt.valence * 0.42 * (0.6 + pt.intensity * 0.4)));
        return { x, y: Math.round(plotBottom - 3 - norm * (plotH - 6)), turnId: pt.turn_id, point: pt };
      });

      for (let i = 0; i < nodeCoords.length; i += 1) {
        const cur = nodeCoords[i];
        ctx.strokeStyle = PAL.dimLine;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(cur.x + 0.5, midY); ctx.lineTo(cur.x + 0.5, cur.y); ctx.stroke();
        if (i > 0) {
          ctx.strokeStyle = FAMILY_COLOR[cur.point.family] || FAMILY_COLOR.core;
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(nodeCoords[i - 1].x, nodeCoords[i - 1].y); ctx.lineTo(cur.x, cur.y); ctx.stroke();
        }
      }

      for (let i = 0; i < nodeCoords.length; i += 1) {
        const n = nodeCoords[i];
        const selected = Boolean(selectedTurnId) && n.turnId === selectedTurnId;
        if (selected) {
          ctx.strokeStyle = PAL.dimLine;
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(n.x + 0.5, plotTop); ctx.lineTo(n.x + 0.5, plotBottom); ctx.stroke();
        }
        ctx.fillStyle = FAMILY_COLOR[n.point.family] || FAMILY_COLOR.core;
        ctx.fillRect(n.x - 1.5, n.y - 1.5, 3, 3);
        if (selected || i === hoveredIdx) {
          ctx.strokeStyle = selected ? PAL.act : PAL.hi;
          ctx.lineWidth = 1;
          ctx.strokeRect(n.x - 4.5, n.y - 4.5, 9, 9);
          ctx.beginPath();
          ctx.moveTo(n.x + 0.5, n.y - 8); ctx.lineTo(n.x + 0.5, n.y - 5);
          ctx.moveTo(n.x + 0.5, n.y + 5); ctx.lineTo(n.x + 0.5, n.y + 8);
          ctx.moveTo(n.x - 8, n.y + 0.5); ctx.lineTo(n.x - 5, n.y + 0.5);
          ctx.moveTo(n.x + 5, n.y + 0.5); ctx.lineTo(n.x + 8, n.y + 0.5);
          ctx.stroke();
        }
      }
    }

    const barX0 = plotX1 + 14;
    const barX1 = w - 10;
    const trackX = barX0 + 32;
    const trackW = Math.max(18, barX1 - trackX - 28);
    const rowStep = Math.floor((plotBottom - plotTop) / FAMILIES.length);
    ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
    FAMILIES.forEach((fam, idx) => {
      const cy = plotTop + 2 + idx * rowStep + Math.round(rowStep * 0.5);
      const pct = model.familyPct[fam] || 0;
      const col = FAMILY_COLOR[fam];
      ctx.textAlign = 'left'; ctx.fillStyle = pct > 0 ? col : PAL.dimText; ctx.fillText(FAMILY_SHORT[fam], barX0, cy);
      ctx.fillStyle = PAL.dimLine; ctx.fillRect(trackX, cy - 2, trackW, 4);
      if (pct > 0) { ctx.fillStyle = col; ctx.fillRect(trackX, cy - 2, Math.max(2, Math.round((pct / 100) * trackW)), 4); }
      ctx.textAlign = 'right'; ctx.fillStyle = pct > 0 ? PAL.hi : PAL.dimText; ctx.fillText(`${pct}%`, barX1, cy);
    });
    ctx.restore();
  }

  function findNearestNode(clientX, clientY, maxDist = 16) {
    if (!canvasEl || !nodeCoords.length) return -1;
    const rect = canvasEl.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x > plotRightEdge + 6) return -1;
    let bestIdx = -1;
    let bestDist = maxDist;
    for (let i = 0; i < nodeCoords.length; i += 1) {
      const d = Math.hypot(x - nodeCoords[i].x, y - nodeCoords[i].y);
      if (d <= bestDist) { bestDist = d; bestIdx = i; }
    }
    return bestIdx;
  }

  function onPointerMove(ev) {
    const idx = findNearestNode(ev.clientX, ev.clientY, 16);
    if (idx !== hoveredIdx) {
      hoveredIdx = idx;
      if (canvasEl) canvasEl.style.cursor = idx >= 0 && nodeCoords[idx]?.turnId ? 'pointer' : 'default';
      draw();
    }
  }
  function onPointerLeave() {
    if (hoveredIdx !== -1) { hoveredIdx = -1; if (canvasEl) canvasEl.style.cursor = 'default'; draw(); }
  }
  function onClick(ev) {
    const hit = nodeCoords[findNearestNode(ev.clientX, ev.clientY, 20)];
    if (!hit?.turnId) return;
    selectedTurnId = hit.turnId;
    draw();
    onSelectTurn?.(hit.turnId, hit.point);
  }

  canvasEl?.addEventListener('pointermove', onPointerMove);
  canvasEl?.addEventListener('pointerleave', onPointerLeave);
  canvasEl?.addEventListener('click', onClick);
  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(() => { if (!destroyed) draw(); });
    resizeObs.observe(canvasEl);
  }
  syncDom();
  draw();

  return {
    render(timelineData) { model = normalizeTimeline(timelineData); syncDom(); draw(); },
    setSelectedTurn(turnId) { const next = String(turnId || ''); if (next !== selectedTurnId) { selectedTurnId = next; draw(); } },
    refreshI18n() { syncDom(); draw(); },
    destroy() {
      destroyed = true;
      resizeObs?.disconnect();
      canvasEl?.removeEventListener('pointermove', onPointerMove);
      canvasEl?.removeEventListener('pointerleave', onPointerLeave);
      canvasEl?.removeEventListener('click', onClick);
    },
  };
}
