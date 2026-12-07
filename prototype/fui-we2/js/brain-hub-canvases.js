/**
 * WE2 Brain Hub Pure 2D Canvas Telemetry Renderers (Gimbal Radar, SAG Bar Chart, Affective Waveform).
 *
 * Extracted from fui-we2/js/brain-hub.js. Zero blur, zero shadowBlur.
 */
import { EMO_FAM, FAMILIES, FAMILY_SHORT, FAMILY_VALENCE, readThemePalette } from './brain-hub-shell.js';

export function drawGimbalRadarCanvas(hwGimbalCanvas, { yaw = 0, pitch = 0 } = {}) {
  if (!hwGimbalCanvas) return;
  const ctx = hwGimbalCanvas.getContext('2d');
  if (!ctx) return;
  const pal = readThemePalette();
  const rect = hwGimbalCanvas.getBoundingClientRect();
  const w = Math.max(180, Math.round(rect.width || 240));
  const h = 156;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (hwGimbalCanvas.width !== Math.round(w * dpr) || hwGimbalCanvas.height !== Math.round(h * dpr)) {
    hwGimbalCanvas.width = Math.round(w * dpr);
    hwGimbalCanvas.height = Math.round(h * dpr);
  }
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const cx = Math.round(w / 2) + 0.5;
  const cy = Math.round(h / 2) + 0.5;
  const rx = Math.max(46, w * 0.42);
  const ry = Math.max(42, h * 0.39);

  // Grid axes & range ellipses
  ctx.strokeStyle = pal.dimLine;
  ctx.lineWidth = 1;
  [0.35, 0.7, 1.0].forEach((f) => {
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx * f, ry * f, 0, 0, Math.PI * 2);
    ctx.stroke();
  });
  ctx.strokeStyle = pal.rail;
  ctx.beginPath();
  ctx.moveTo(cx - rx - 8, cy); ctx.lineTo(cx + rx + 8, cy);
  ctx.moveTo(cx, cy - ry - 8); ctx.lineTo(cx, cy + ry + 8);
  ctx.stroke();

  // Axis annotations
  ctx.font = '600 9px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.dimText;
  ctx.textAlign = 'center';
  ctx.fillText('+45° UP', cx, 11);
  ctx.fillText('-45° DN', cx, h - 4);
  ctx.textAlign = 'left';
  ctx.fillText('-90°', 6, cy - 4);
  ctx.textAlign = 'right';
  ctx.fillText('+90°', w - 6, cy - 4);

  // Target dot
  const tx = cx + (yaw / 90) * rx;
  const ty = cy - (pitch / 45) * ry;
  ctx.strokeStyle = pal.core;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(tx, ty);
  ctx.stroke();

  ctx.strokeStyle = pal.gravity;
  ctx.lineWidth = 1.4;
  ctx.strokeRect(Math.round(tx - 6) + 0.5, Math.round(ty - 6) + 0.5, 12, 12);
  ctx.fillStyle = pal.joy;
  ctx.fillRect(Math.round(tx - 2), Math.round(ty - 2), 4, 4);

  ctx.textAlign = 'left';
  ctx.fillStyle = pal.hi;
  ctx.fillText(`AZ ${yaw >= 0 ? '+' : ''}${yaw}° · EL ${pitch >= 0 ? '+' : ''}${pitch}°`, 8, 12);
  ctx.restore();
}

export function drawSagChartCanvas(sagChartCanvas, topEntities = []) {
  if (!sagChartCanvas) return;
  const ctx = sagChartCanvas.getContext('2d');
  if (!ctx) return;
  const pal = readThemePalette();
  const rect = sagChartCanvas.getBoundingClientRect();
  const w = Math.max(260, Math.round(rect.width || 520));
  const h = 136;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (sagChartCanvas.width !== Math.round(w * dpr) || sagChartCanvas.height !== Math.round(h * dpr)) {
    sagChartCanvas.width = Math.round(w * dpr);
    sagChartCanvas.height = Math.round(h * dpr);
  }
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  const ents = (topEntities || []).slice(0, 6);
  if (!ents.length) {
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.fillStyle = pal.dimText;
    ctx.textAlign = 'center';
    ctx.fillText('STANDBY // AWAITING SAG ENTITIES', w / 2, h / 2);
    ctx.restore();
    return;
  }

  const maxDeg = Math.max(1, ...ents.map((e) => Number(e.degree) || 1));
  const rowH = Math.floor((h - 14) / ents.length);
  const labelW = 132;
  const trackX = labelW + 10;
  const trackW = Math.max(40, w - trackX - 38);
  ctx.font = '600 10.5px "Source Han Sans SC", "JetBrains Mono", monospace';
  ctx.textBaseline = 'middle';

  ents.forEach((e, idx) => {
    const cy = 10 + idx * rowH + rowH / 2;
    const deg = Number(e.degree) || 0;
    const name = String(e.name || '').slice(0, 12);
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.fillText(name, 8, cy);
    ctx.fillStyle = pal.dimLine;
    ctx.fillRect(trackX, cy - 3.5, trackW, 7);
    const fillW = Math.max(3, Math.round((deg / maxDeg) * trackW));
    ctx.fillStyle = idx === 0 ? pal.joy : pal.core;
    ctx.fillRect(trackX, cy - 3.5, fillW, 7);
    ctx.textAlign = 'right';
    ctx.fillStyle = pal.hi;
    ctx.fillText(`${deg}`, w - 8, cy);
  });
  ctx.restore();
}

export function drawEmotionTimelineCanvas({ emoCanvas, emoMetaEl, emoSummaryEl, cachedTimeline, emoHoverIdx = -1 }) {
  if (!emoCanvas) return [];
  const ctx = emoCanvas.getContext('2d');
  if (!ctx) return [];
  const pal = readThemePalette();
  const rect = emoCanvas.getBoundingClientRect();
  const w = Math.max(300, Math.round(rect.width || 680));
  const h = 122;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (emoCanvas.width !== Math.round(w * dpr) || emoCanvas.height !== Math.round(h * dpr)) {
    emoCanvas.width = Math.round(w * dpr);
    emoCanvas.height = Math.round(h * dpr);
  }

  const tl = cachedTimeline || { points: [] };
  const pts = (Array.isArray(tl.points) ? tl.points : []).map((pt) => {
    const id = String(pt?.id || 'calm').toLowerCase();
    const fam = FAMILIES.includes(pt?.family) ? pt.family : (EMO_FAM[id] || 'core');
    const intensity = Number.isFinite(Number(pt?.intensity)) ? Math.max(0.35, Math.min(0.98, Number(pt.intensity))) : 0.65;
    const valence = Number.isFinite(Number(pt?.valence)) ? Math.max(-1, Math.min(1, Number(pt.valence))) : FAMILY_VALENCE[fam];
    return { ...pt, id, family: fam, intensity, valence };
  });

  const famCounts = Object.fromEntries(FAMILIES.map((f) => [f, 0]));
  pts.forEach((p) => { famCounts[p.family] += 1; });
  const famPct = Object.fromEntries(FAMILIES.map((f) => [f, pts.length ? Math.round((famCounts[f] / pts.length) * 100) : 0]));

  if (emoMetaEl) {
    const dom = tl.dominant_emotion?.label_zh || tl.dominant_emotion?.id || 'STEADY';
    emoMetaEl.textContent = `${String(tl.mood_shift || 'steady').toUpperCase()} · ${dom} · ${pts.length}T`;
  }
  if (emoSummaryEl) {
    emoSummaryEl.innerHTML = FAMILIES.map((f) => (
      `<span class="we2-tag we2-emo-fam-tag" data-fam="${f}" data-state="${famPct[f] > 0 ? 'live' : 'idle'}">${FAMILY_SHORT[f]} ${famPct[f]}%</span>`
    )).join('');
  }

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = pal.dimLine;
  ctx.lineWidth = 1;
  for (let x = 32; x < w; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
    ctx.stroke();
  }

  const plotX0 = 12;
  const plotX1 = Math.max(180, Math.round(w * 0.7));
  const plotTop = 18;
  const plotBot = h - 12;
  const midY = Math.round((plotTop + plotBot) / 2) + 0.5;

  ctx.strokeStyle = pal.rail;
  ctx.beginPath();
  ctx.moveTo(plotX0, midY);
  ctx.lineTo(plotX1, midY);
  ctx.moveTo(plotX1 + 8.5, 10);
  ctx.lineTo(plotX1 + 8.5, h - 10);
  ctx.stroke();

  ctx.font = '600 10px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.dimText;
  ctx.textAlign = 'left';
  ctx.fillText('AFFECTIVE WAVEFORM // 550W', 12, 11);

  let emoNodeCoords = [];
  if (!pts.length) {
    ctx.textAlign = 'center';
    ctx.fillText('STANDBY // NO AFFECTIVE TELEMETRY', (plotX0 + plotX1) / 2, midY - 6);
  } else {
    const innerW = Math.max(20, plotX1 - plotX0 - 16);
    emoNodeCoords = pts.map((p, idx) => {
      const x = pts.length === 1 ? (plotX0 + plotX1) / 2 : plotX0 + 8 + (idx / (pts.length - 1)) * innerW;
      const norm = Math.max(0.08, Math.min(0.94, 0.5 + p.valence * 0.42 * (0.6 + p.intensity * 0.4)));
      const y = plotBot - norm * (plotBot - plotTop);
      return { x, y, p };
    });
    for (let i = 0; i < emoNodeCoords.length; i += 1) {
      const cur = emoNodeCoords[i];
      ctx.strokeStyle = pal.rail;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cur.x, midY);
      ctx.lineTo(cur.x, cur.y);
      ctx.stroke();
      if (i > 0) {
        ctx.strokeStyle = pal[cur.p.family] || pal.core;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(emoNodeCoords[i - 1].x, emoNodeCoords[i - 1].y);
        ctx.lineTo(cur.x, cur.y);
        ctx.stroke();
      }
      ctx.fillStyle = pal[cur.p.family] || pal.core;
      ctx.fillRect(cur.x - 2, cur.y - 2, 4, 4);
      if (i === emoHoverIdx) {
        ctx.strokeStyle = pal.hi;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(Math.round(cur.x - 5) + 0.5, Math.round(cur.y - 5) + 0.5, 10, 10);
      }
    }
  }

  // 5-family bars on right
  const barX0 = plotX1 + 18;
  const barX1 = w - 12;
  const trackX = barX0 + 36;
  const trackW = Math.max(20, barX1 - trackX - 30);
  const step = Math.floor((plotBot - plotTop) / FAMILIES.length);
  FAMILIES.forEach((fam, idx) => {
    const cy = plotTop + idx * step + Math.round(step / 2);
    const pct = famPct[fam];
    const col = pal[fam] || pal.core;
    ctx.textAlign = 'left';
    ctx.fillStyle = pct > 0 ? col : pal.dimText;
    ctx.fillText(FAMILY_SHORT[fam], barX0, cy + 3);
    ctx.fillStyle = pal.dimLine;
    ctx.fillRect(trackX, cy - 2, trackW, 4);
    if (pct > 0) {
      ctx.fillStyle = col;
      ctx.fillRect(trackX, cy - 2, Math.max(2, Math.round((pct / 100) * trackW)), 4);
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = pct > 0 ? pal.hi : pal.dimText;
    ctx.fillText(`${pct}%`, barX1, cy + 3);
  });
  ctx.restore();
  return emoNodeCoords;
}
