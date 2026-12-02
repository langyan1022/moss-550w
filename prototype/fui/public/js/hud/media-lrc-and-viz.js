/**
 * LRC synced-lyric helpers, mm:ss time formatting, and 550W tactical audio visualizer.
 * Pure helper module: zero bare DOM queries, zero canvas blur, zero solid-white blobs.
 */
import { drawOrbit, drawSpectrum } from '../../vendor/fui-audio.js';

/** Format seconds into zero-padded MM:SS. */
export function formatMmSs(sec) {
  if (!Number.isFinite(sec)) return '00:00';
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Parse raw LRC text or normalize an array of `{ time, text }` lyric entries.
 * Returns sorted `[{ time, text }]` entries.
 */
export function parseLrc(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        time: Number.isFinite(Number(item.time)) ? Number(item.time) : (Number(item.time_s) || 0),
        text: String(item.text ?? '').trim(),
      }))
      .sort((a, b) => a.time - b.time);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];

  const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    tagRe.lastIndex = 0;
    const times = [];
    let match;
    while ((match = tagRe.exec(line)) !== null) {
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      const fracRaw = match[3] || '';
      const frac = fracRaw ? Number(fracRaw) / (10 ** fracRaw.length) : 0;
      times.push(mins * 60 + secs + frac);
    }
    if (!times.length) continue;
    const text = line.replace(tagRe, '').trim();
    for (const time of times) out.push({ time, text });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** Locate the active lyric line and next line for playback timestamp `sec`. */
export function findLrcLine(lines, sec) {
  if (!Array.isArray(lines) || !lines.length) {
    return { index: -1, line: '', nextLine: '' };
  }
  const tSec = Number.isFinite(Number(sec)) ? Number(sec) : 0;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((Number(lines[i]?.time) || 0) <= tSec + 0.15) idx = i;
    else break;
  }
  if (idx < 0) idx = 0;
  return {
    index: idx,
    line: String(lines[idx]?.text || ''),
    nextLine: String(lines[idx + 1]?.text || ''),
  };
}

function drawPlayhead(ctx, width, height, progress) {
  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  if (p <= 0) return;
  const x = Math.min(width - 0.5, Math.max(0.5, Math.round(p * width) + 0.5));
  ctx.save();
  ctx.strokeStyle = '#7ce8ff';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, height);
  ctx.stroke();
  ctx.fillStyle = '#35e1a3';
  ctx.fillRect(Math.round(x - 1.5), 0, 3, 2);
  ctx.fillRect(Math.round(x - 1.5), Math.max(0, height - 2), 3, 2);
  ctx.restore();
}

function drawTacticalOscilloscope(canvas, bands, hist, { playing = false, progress = 0 } = {}) {
  const ctx = canvas?.getContext?.('2d');
  if (!ctx) return;
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const rect = canvas.getBoundingClientRect?.() || {};
  const width = rect.width || canvas.clientWidth || canvas.width || 0;
  const height = rect.height || canvas.clientHeight || canvas.height || 0;
  if (width <= 0 || height <= 0) return;

  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Pure void backdrop + subtle center axis hairline
  ctx.fillStyle = '#010305';
  ctx.fillRect(0, 0, width, height);

  const mid = Math.round(height / 2) + 0.5;
  ctx.strokeStyle = '#0f2a36';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(width, mid);
  ctx.stroke();

  const count = hist?.length || 0;
  if (count < 2) {
    drawPlayhead(ctx, width, height, progress);
    return;
  }

  const padX = 2;
  const innerW = Math.max(1, width - padX * 2);
  const span = innerW / (count - 1);
  const headroom = Math.max(2, height * 0.5 - 3);
  const bandLen = bands?.length || 0;
  const ampAt = (idx) => {
    const hVal = Number.isFinite(hist[idx]) ? Math.min(1, Math.max(0, hist[idx])) : 0;
    const bIdx = bandLen ? Math.min(bandLen - 1, Math.floor((idx / count) * bandLen)) : 0;
    const bVal = playing && bandLen && Number.isFinite(bands[bIdx]) ? Math.min(1, Math.max(0, bands[bIdx])) : 0;
    const level = playing ? Math.max(hVal, bVal * 0.72) : hVal;
    return level > 0.005 ? 1.2 + level * headroom : 0.75;
  };

  const traceEnvelope = () => {
    ctx.beginPath();
    ctx.moveTo(padX, mid - ampAt(0));
    for (let i = 1; i < count; i++) ctx.lineTo(padX + i * span, mid - ampAt(i));
    for (let i = count - 1; i >= 0; i--) ctx.lineTo(padX + i * span, mid + ampAt(i));
    ctx.closePath();
  };

  const traceContours = () => {
    ctx.beginPath();
    ctx.moveTo(padX, mid - ampAt(0));
    for (let i = 1; i < count; i++) ctx.lineTo(padX + i * span, mid - ampAt(i));
    ctx.moveTo(padX, mid + ampAt(0));
    for (let i = 1; i < count; i++) ctx.lineTo(padX + i * span, mid + ampAt(i));
  };

  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  const playX = p > 0 ? p * width : 0;

  traceEnvelope();
  ctx.fillStyle = 'rgba(79, 208, 230, 0.22)';
  ctx.fill();
  traceContours();
  ctx.strokeStyle = '#4fd0e6';
  ctx.lineWidth = 1;
  ctx.stroke();

  if (playX > 0.5) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, playX, height);
    ctx.clip();
    traceEnvelope();
    ctx.fillStyle = 'rgba(53, 225, 163, 0.28)';
    ctx.fill();
    traceContours();
    ctx.strokeStyle = '#35e1a3';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  for (let x = padX + 2; x < width - padX; x += 4) {
    const idx = Math.min(count - 1, Math.max(0, Math.round(((x - padX) / innerW) * (count - 1))));
    const a = ampAt(idx);
    if (a < 2) continue;
    ctx.fillStyle = x <= playX ? 'rgba(53, 225, 163, 0.65)' : 'rgba(79, 208, 230, 0.45)';
    ctx.fillRect(Math.round(x), Math.round(mid - a), 1, Math.max(2, Math.round(a * 2)));
  }

  drawPlayhead(ctx, width, height, p);
}

/** Bind horizontal pointer drag, click, and keyboard scrubbing on a rail or waveform canvas. */
export function bindScrubRail(railEl, onFraction) {
  if (!railEl) return;
  let dragging = false;
  const apply = (ev) => {
    const rect = railEl.getBoundingClientRect();
    if (rect.width <= 0 || !Number.isFinite(ev.clientX)) return;
    onFraction(Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width)));
  };
  railEl.addEventListener('pointerdown', (ev) => {
    dragging = true;
    railEl.setPointerCapture?.(ev.pointerId);
    apply(ev);
  });
  railEl.addEventListener('pointermove', (ev) => { if (dragging) apply(ev); });
  railEl.addEventListener('pointerup', () => { dragging = false; });
  railEl.addEventListener('pointercancel', () => { dragging = false; });
  railEl.addEventListener('click', (ev) => {
    if (ev.clientX > 0 || ev.offsetX > 0) apply(ev);
  });
  railEl.addEventListener('keydown', (event) => {
    const rawVal = railEl.getAttribute('aria-valuenow');
    if (rawVal === null) return;
    const position = Number(rawVal) / 100;
    const values = {
      Home: 0, End: 1, ArrowLeft: position - 0.05, ArrowDown: position - 0.05,
      ArrowRight: position + 0.05, ArrowUp: position + 0.05,
    };
    if (!(event.key in values)) return;
    event.preventDefault();
    onFraction(Math.max(0, Math.min(1, values[event.key])));
  });
}

/**
 * Render the HUD media player visualizer in `'fui'`, `'bars'`, or `'orbit'` mode,
 * always overlaying a crisp 1px vertical playhead cursor when `progress > 0`.
 */
export function drawMediaPlayerViz(
  canvas,
  bands,
  hist,
  orbitState,
  { style = 'bars', playing = false, dt = 0.032, progress = 0 } = {},
) {
  if (!canvas) return;
  if (style === 'fui') {
    if (!playing && hist?.fill) hist.fill(0);
    drawTacticalOscilloscope(canvas, bands, hist, { playing, progress });
    return;
  }

  const safeBands = bands || new Float32Array(20);
  if (style === 'bars') {
    drawSpectrum(canvas, playing ? safeBands : new Float32Array(safeBands.length).fill(0.08), {
      style: 'bars',
      segments: 8,
      gap: 2,
      ink: 'data',
    });
  } else {
    drawOrbit(canvas, orbitState, {
      bands: playing ? safeBands : new Float32Array(safeBands.length),
      dt: playing ? dt : 0,
      layout: 'line',
      waves: 3,
      glow: true,
      particles: true,
      ambient: true,
      ink: 'data',
    });
  }

  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  if (p > 0) {
    const ctx = canvas.getContext?.('2d');
    const rect = canvas.getBoundingClientRect?.() || {};
    const width = rect.width || canvas.clientWidth || canvas.width || 0;
    const height = rect.height || canvas.clientHeight || canvas.height || 0;
    if (ctx && width > 0 && height > 0) {
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPlayhead(ctx, width, height, p);
      ctx.restore();
    }
  }
}
