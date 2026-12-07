/**
 * WE2 4-Channel Hardware Telemetry + Single Inline VOX / Mic / Media / Spectrum Slot.
 *
 * Strictly enforces:
 *  - Zero value (0% + unit) != Missing sample (缺样 + empty segs) != Stale (last value + STALE + timestamp)
 *  - Single bottom slot: VOX speech, 16kHz PCM WAV mic capture, LIVE/Duplex toggles,
 *    hairline Audio Spectrum Canvas, LRC synced lyrics, and Media/Bilibili controls share
 *    one slot without ever stacking dual bars; VOX pauses active media on speech start.
 *  - Truthful /api/media-event receipts ONLY on genuine playing/ended/error events.
 *  - Dual-path setSinkId routing (both AudioContext.setSinkId and <audio>.setSinkId).
 *  - 100% hardware release: track.stop() + AudioContext.close() on stop, error, destroy, and pagehide.
 */
import { segs } from '../vendor/we2/we2.js';
import { speechSegments } from '/static/speech-delivery.js?v=v5-erhua';
import { escapeHtml, isTrustedBilibiliUrl } from './markdown.js';
import { renderLeftGeoHtml } from './weather-geo-we2.js';
import {
  applySinkIdToTarget,
  openBestMicStream,
  stripEmoTags,
} from './voice-duplex.js';

const GIB = 1024 ** 3;
const SEG_COUNT = 20;
const MIC_SEG_COUNT = 16;
const AUTOSPEAK_KEY = 'moss.we2.autospeak';
const SPEAKER_KEY = 'moss-fui.speaker';
const SPEECH_SPACE_KEY = 'moss.speech.space.percent';
const LEGACY_SPATIAL_KEY = 'moss-fui.voice-spatial';
const SPEECH_SPEED_KEY = 'moss.speech.speed';
const DEFAULT_SPEECH_SPEED = 1.0;
const DEFAULT_SPEECH_ROOM = 100;
const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
const SLEEP_STEPS = [0, 15, 30, 60];

const DEFAULT_PREFIX_RE = /^(?:默认(?:值|设备)?|通信设备|default(?:\s*-\s*|\s*device\s*-\s*)?)\s*[-–—:]\s*/i;

function fmtClock(isoOrMs) {
  if (!isoOrMs) return '--:--:--';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtMmSs(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function stripMicPrefix(label) {
  return String(label || '').replace(DEFAULT_PREFIX_RE, '').trim();
}

function readSpeakerId() {
  try { return String(localStorage.getItem(SPEAKER_KEY) || '').trim(); } catch { return ''; }
}

function clampSpeechSpeed(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SPEECH_SPEED;
  return Math.max(0.85, Math.min(1.25, Math.round(n * 20) / 20));
}

function clampSpeechRoom(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SPEECH_ROOM;
  return Math.max(0, Math.min(150, Math.round(n / 5) * 5));
}

function readSpeechRoom() {
  try {
    const raw = localStorage.getItem(SPEECH_SPACE_KEY) ?? localStorage.getItem(LEGACY_SPATIAL_KEY);
    return raw === null || raw === '' ? DEFAULT_SPEECH_ROOM : clampSpeechRoom(raw);
  } catch {
    return DEFAULT_SPEECH_ROOM;
  }
}

function readSpeechSpeed() {
  try {
    const raw = localStorage.getItem(SPEECH_SPEED_KEY);
    return raw === null || raw === '' ? DEFAULT_SPEECH_SPEED : clampSpeechSpeed(raw);
  } catch {
    return DEFAULT_SPEECH_SPEED;
  }
}

function makePlayId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `we2-${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
}

/** Parse raw LRC string or normalized array into sorted [{ time, text }]. */
export function parseLrc(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        time: Number.isFinite(Number(item.time)) ? Number(item.time) : (Number(item.time_s) || 0),
        text: String(item.text ?? '').trim(),
      }))
      .filter((item) => item.text)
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
    if (!text) continue;
    for (const time of times) out.push({ time, text });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** Locate active & next LRC lyric lines for playback timestamp `sec`. */
export function findLrcLine(lines, sec) {
  if (!Array.isArray(lines) || !lines.length) {
    return { index: -1, line: '', nextLine: '' };
  }
  const tSec = Number.isFinite(Number(sec)) ? Number(sec) : 0;
  let idx = -1;
  for (let i = 0; i < lines.length; i += 1) {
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

/** Pure JS 16 kHz mono 16-bit PCM WAV encoder. */
export function encodePcmWav(chunks, sampleRate = 48000) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  const targetRate = 16000;
  const srcRate = Math.max(8000, Number(sampleRate) || 48000);
  const count = Math.floor((total * targetRate) / srcRate);
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const writeStr = (pos, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(pos + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + count * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, count * 2, true);

  for (let i = 0; i < count; i += 1) {
    const a = Math.floor((i * srcRate) / targetRate);
    const b = Math.min(total, Math.max(a + 1, Math.floor(((i + 1) * srcRate) / targetRate)));
    let acc = 0;
    for (let j = a; j < b; j += 1) acc += samples[j];
    const v = Math.max(-1, Math.min(1, acc / (b - a)));
    view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function resolveBvid(item) {
  const direct = String(item?.bvid || '').trim();
  if (BVID_RE.test(direct)) return direct;
  const candidate = String(item?.embed_url || item?.url || '').trim();
  if (candidate && isTrustedBilibiliUrl(candidate)) {
    try {
      const bvid = (new URL(candidate).searchParams.get('bvid') || '').trim();
      return BVID_RE.test(bvid) ? bvid : '';
    } catch { return ''; }
  }
  return '';
}

function buildBilibiliSrc(bvid, { autoplay = true, page = 1, startS = 0 } = {}) {
  if (!BVID_RE.test(bvid)) return '';
  const p = Math.max(1, Math.floor(Number(page) || 1));
  const t = Math.max(0, Math.floor(Number(startS) || 0));
  const params = new URLSearchParams({
    bvid,
    p: String(p),
    autoplay: autoplay ? '1' : '0',
    danmaku: '0',
    high_quality: '1',
    as_wide: '1',
  });
  if (t > 0) params.set('t', String(t));
  const u = `https://player.bilibili.com/player.html?${params.toString()}`;
  return isTrustedBilibiliUrl(u) ? u : '';
}

function resolveMediaUrl(item) {
  if (!item) return '';
  const direct = String(item.url || item.stream_url || '').trim();
  if (direct) return direct;
  if (item.media_id) return `/media/${encodeURIComponent(item.media_id)}`;
  return '';
}

function splitLongPiece(piece, maxLen = 120) {
  const clean = String(piece || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const clauses = clean.split(/(?<=[，,、：:])/u).map((s) => s.trim()).filter(Boolean);
  const out = [];
  let buf = '';
  const flushHard = (text) => {
    let rem = text.trim();
    while (rem.length > maxLen) {
      let cut = maxLen;
      const spaceAt = rem.lastIndexOf(' ', maxLen);
      if (spaceAt >= Math.floor(maxLen * 0.6)) cut = spaceAt;
      out.push(rem.slice(0, cut).trim());
      rem = rem.slice(cut).trim();
    }
    if (rem) out.push(rem);
  };
  for (const cl of clauses) {
    if (cl.length > maxLen) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      flushHard(cl);
    } else if (buf && buf.length + cl.length > maxLen) {
      out.push(buf);
      buf = cl;
    } else {
      buf = buf ? `${buf}${cl}` : cl;
    }
  }
  if (buf) out.push(buf);
  return out.filter(Boolean);
}

function splitSpeechSentences(text, maxLen = 120, category = 'reply') {
  const clean = stripEmoTags(text).trim();
  if (!clean) return [];
  try {
    const delivered = speechSegments(clean, category)
      .map((item) => String(item?.spoken || item?.caption || '').trim())
      .filter(Boolean);
    if (delivered.length) {
      return delivered.flatMap((part) => splitLongPiece(part, maxLen));
    }
  } catch { /* fallback to regex split */ }
  const normalized = clean.replace(/\s+/g, ' ').trim();
  const raw = normalized.split(/(?<=[。！？!?；;\n])/u).map((s) => s.trim()).filter(Boolean);
  const bounded = (raw.length ? raw : [normalized]).flatMap((part) => splitLongPiece(part, maxLen));
  const merged = [];
  for (const part of bounded) {
    if (merged.length && merged[merged.length - 1].length + part.length <= 80) {
      merged[merged.length - 1] += part;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function injectTvoxStyles(doc) {
  if (!doc?.head || doc.getElementById('we2-telemetry-vox-css')) return;
  const style = doc.createElement('style');
  style.id = 'we2-telemetry-vox-css';
  style.textContent = `
    .we2-tvox-dev {
      display: flex; flex-direction: column; gap: 4px;
      padding: var(--we2-s2) var(--we2-s3);
      background: var(--we2-base);
      min-width: 0;
    }
    .we2-tvox-dev .we2-section { margin-bottom: 4px; min-height: 22px; gap: 6px; flex-wrap: wrap; row-gap: 5px; }
    .we2-tvox-geo-pill {
      min-height: 22px; padding: 0 7px; font-family: var(--we2-font-code);
      font-size: var(--we2-t-micro); color: var(--we2-ueg); background: var(--we2-void);
      border: 1px solid var(--we2-line-2); border-radius: var(--we2-r-ctl);
      cursor: pointer; white-space: nowrap; max-width: 170px; overflow: hidden; text-overflow: ellipsis;
    }
    .we2-tvox-geo-pill.we2-wx-mini {
      order: 10; flex: 1 0 100%; width: 100%; max-width: none;
      display: flex; flex-direction: column; gap: 3px;
      padding: 6px 8px; white-space: normal; text-align: left;
      border-left: 2px solid var(--we2-ueg);
      background: color-mix(in srgb, var(--we2-base) 80%, transparent);
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__top {
      display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__loc {
      display: inline-flex; align-items: center; gap: 5px; min-width: 0;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__loc strong { font-size: 12px; color: var(--we2-ink); flex: none; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__cond { font-size: 11px; color: var(--we2-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__vals { display: inline-flex; align-items: center; gap: 5px; flex: none; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__temp { font-family: var(--we2-font-num); font-size: 15px; color: var(--we2-ink); font-variant-numeric: tabular-nums; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__aqi {
      font-style: normal; font-family: var(--we2-font-code); font-size: 9.5px;
      padding: 1px 4px; border: 1px solid var(--we2-ok); color: var(--we2-ok);
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__aqi[data-state="warn"] { border-color: var(--we2-signal); color: var(--we2-signal); }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__sub {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-family: var(--we2-font-code); font-size: 9.5px; color: var(--we2-dim); width: 100%;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__sub > span:first-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__cue { color: var(--we2-ueg); flex: none; }
    .we2-tvox-geo-pill:hover { border-color: var(--we2-focus); color: var(--we2-ink); }
    .we2-tvox-dev__grid {
      display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-width: 0;
    }
    .we2-tvox-spark-wrap {
      position: relative;
      border: 1px solid var(--we2-line-1);
      background: var(--we2-void);
      height: 30px;
      margin-bottom: 2px;
      overflow: hidden;
    }
    .we2-tvox-spark {
      display: block;
      width: 100%;
      height: 100%;
    }
    .we2-tvox-spark__legend {
      position: absolute;
      top: 2px;
      left: 5px;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      pointer-events: none;
      font-family: var(--we2-font-code);
      font-size: 9px;
      letter-spacing: 0.08em;
    }
    .we2-tvox-spark__cpu { color: var(--we2-ueg); }
    .we2-tvox-spark__gpu { color: var(--we2-signal); }
    .we2-tvox-spark__cap {
      position: absolute;
      top: 2px;
      right: 5px;
      pointer-events: none;
      font-family: var(--we2-font-code);
      font-size: 9px;
      color: var(--we2-faint);
      letter-spacing: 0.06em;
    }
    .we2-tvox-chan {
      padding: 4px 0; border-bottom: 1px solid var(--we2-line-1); min-width: 0;
    }
    .we2-tvox-chan:last-child { border-bottom: 0; }
    .we2-tvox-chan__right {
      display: inline-flex; align-items: center; gap: 8px; min-width: 0;
    }
    .we2-tvox-chan__val {
      font-family: var(--we2-font-code); font-size: var(--we2-t-micro);
      color: var(--we2-ink); white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .we2-tvox-chan[data-missing="true"] .we2-tvox-chan__val { color: var(--we2-faint); }
    .we2-tvox-chan[data-stale="true"] .we2-tvox-chan__val { color: var(--we2-signal); }
    .we2-tvox-slot {
      display: flex; flex-direction: column; gap: 5px;
      padding: var(--we2-s2) var(--we2-s3);
      background: var(--we2-void);
      min-width: 0;
    }
    .we2-tvox-slot__bar {
      display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 6px;
      min-width: 0;
    }
    .we2-tvox-slot__text {
      min-width: 0; font-size: var(--we2-t-label); color: var(--we2-text);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .we2-tvox-slot__read { color: var(--we2-ink); font-weight: 600; }
    .we2-tvox-slot__unread { color: var(--we2-dim); }
    .we2-tvox-slot__actions {
      display: inline-flex; align-items: center; gap: 4px; flex: none; min-width: 0; flex-wrap: wrap; justify-content: flex-end;
    }
    .we2-tvox-slot__actions .we2-key {
      min-height: 24px; padding: 0 7px; font-size: var(--we2-t-micro); letter-spacing: 0.05em;
    }
    .we2-tvox-slot__actions .we2-key:hover:not([aria-pressed="true"]):not(:disabled) {
      background: var(--we2-raise); border-color: var(--we2-line-hi);
    }
    .we2-tvox-spectrum {
      display: block; width: 100%; height: 24px; background: var(--we2-void);
      border-top: 1px solid var(--we2-line-1); border-bottom: 1px solid var(--we2-line-1);
    }
    .we2-tvox-lrc {
      display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0;
      font-size: var(--we2-t-micro); line-height: 1.3; padding: 2px 0;
    }
    .we2-tvox-lrc__cur {
      color: var(--we2-ok); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
    }
    .we2-tvox-lrc__nxt {
      color: var(--we2-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; max-width: 44%;
    }
    .we2-tvox-rail {
      position: relative; height: 4px; background: var(--we2-line-1); overflow: hidden; cursor: pointer;
    }
    .we2-tvox-rail__fill {
      height: 100%; width: 0%; background: var(--we2-focus);
    }
    .we2-tvox-slot[data-slot-mode="vox"] .we2-tvox-rail__fill { background: var(--we2-eye); }
    .we2-tvox-slot[data-slot-mode="media"] .we2-tvox-rail__fill { background: var(--we2-ok); }
    .we2-tvox-mic-row {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; min-width: 0;
    }
    .we2-tvox-bili-pages {
      display: flex; flex-wrap: wrap; gap: 4px; padding: 2px 0;
    }
    .we2-tvox-embed {
      width: 100%; aspect-ratio: 16 / 9; border: 1px solid var(--we2-line-2); background: var(--we2-void);
    }
    .we2-tvox-embed iframe { width: 100%; height: 100%; border: 0; display: block; }
  `;
  doc.head.append(style);
}

export function createTelemetryVox({
  deviceRoot,
  voxRoot,
  api,
  voiceDuplex,
  onLog,
  onCaption,
  onTranscript,
  onPhaseHint,
  onPhaseChange,
  onOpenViewer,
  onOpenCityPicker,
  onToast,
} = {}) {
  const doc = (deviceRoot || voxRoot || document).ownerDocument;
  injectTvoxStyles(doc);
  const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const qs = new URLSearchParams(location.search);

  let destroyed = false;
  let isFrozen = qs.get('paused') === '1' || doc.documentElement.dataset.frozen === 'true';
  let autoSpeak = true;
  let meetingMuted = Boolean(voiceDuplex?.isMeetingMuted?.());
  try {
    autoSpeak = localStorage.getItem(AUTOSPEAK_KEY) !== 'off';
  } catch { /* ignore */ }

  let lastValidDevice = null;
  let lastSampleAt = '';
  let lastGeoSig = '';
  let currentGeo = null;
  let currentWeather = null;

  const logEvent = (text, level = 'info', source = 'TELEM') => {
    onLog?.({ time: Date.now(), source, text, level });
  };

  const emitPhase = (phase) => {
    onPhaseHint?.(phase);
    onPhaseChange?.(phase);
  };

  /* ── 1. 4-Channel Device Telemetry + Live Dual-Trace Oscilloscope + GEO Pill ── */
  const chanEls = {};
  const SPARK_POINTS = 36;
  const cpuHistory = [];
  const gpuHistory = [];
  let devMetaEl = null;
  let devBadgeEl = null;
  let devGeoBtn = null;
  let devSparkCanvas = null;
  let sparkRaf = 0;
  let sparkLastTick = 0;
  let sparkPhase = 0;

  function drawSparkline(phaseShift = sparkPhase) {
    if (!devSparkCanvas || destroyed) return;
    const rect = devSparkCanvas.getBoundingClientRect();
    const width = Math.max(120, Math.round(rect.width || devSparkCanvas.clientWidth || 320));
    const height = Math.max(24, Math.round(rect.height || devSparkCanvas.clientHeight || 30));
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(width * dpr);
    const ch = Math.round(height * dpr);
    if (devSparkCanvas.width !== cw || devSparkCanvas.height !== ch) {
      devSparkCanvas.width = cw;
      devSparkCanvas.height = ch;
    }
    const ctx = devSparkCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(devSparkCanvas);
    const tok = (name) => cs.getPropertyValue(name).trim() || 'currentColor';
    const cVoid = tok('--we2-void');
    const cLine1 = tok('--we2-line-1');
    const cLine2 = tok('--we2-line-2');
    const cUeg = tok('--we2-ueg');
    const cSig = tok('--we2-signal');
    const cInk = tok('--we2-ink');

    ctx.fillStyle = cVoid;
    ctx.fillRect(0, 0, width, height);

    // Subtle 40px vertical time-division grid
    ctx.strokeStyle = cLine1;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = 40; gx < width; gx += 40) {
      const x = Math.round(gx) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    ctx.stroke();

    // 80% thermal ceiling dashed guide
    const limitY = Math.round(height * 0.22) + 0.5;
    ctx.save();
    ctx.strokeStyle = cLine2;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(0, limitY);
    ctx.lineTo(width, limitY);
    ctx.stroke();
    ctx.restore();

    const plotTrace = (series, strokeColor, capColor) => {
      if (!series.length) return;
      const n = series.length;
      const stepX = width / Math.max(1, SPARK_POINTS - 1);
      const startX = width - (n - 1) * stepX;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      let lastX = startX;
      let lastY = height - 4;
      for (let i = 0; i < n; i += 1) {
        const val = Math.max(0, Math.min(100, Number(series[i]) || 0));
        const x = startX + i * stepX;
        const y = height - 3 - (val / 100) * (height - 8);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        lastX = x;
        lastY = y;
      }
      ctx.stroke();
      // Razor-sharp 3x3 leading sample cap
      ctx.fillStyle = capColor;
      ctx.fillRect(Math.round(lastX) - 2, Math.round(lastY) - 1, 3, 3);
    };

    plotTrace(gpuHistory, cSig, cSig);
    plotTrace(cpuHistory, cUeg, cInk);

    // Subtle traveling calibration hairline synced to live sampling heartbeat
    if (!isFrozen && !reducedQuery.matches) {
      const sweepX = Math.round((phaseShift % 1) * width) + 0.5;
      ctx.strokeStyle = cUeg;
      ctx.globalAlpha = 0.22;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sweepX, 0);
      ctx.lineTo(sweepX, height);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  function stopSparkTicker() {
    if (sparkRaf) {
      cancelAnimationFrame(sparkRaf);
      sparkRaf = 0;
    }
  }

  function tickSparkline(now) {
    sparkRaf = 0;
    if (destroyed || isFrozen || reducedQuery.matches || doc.hidden) return;
    if (now - sparkLastTick >= 120) {
      sparkLastTick = now;
      sparkPhase = (sparkPhase + 0.018) % 1;
      drawSparkline(sparkPhase);
    }
    sparkRaf = requestAnimationFrame(tickSparkline);
  }

  function startSparkTicker() {
    if (destroyed || isFrozen || reducedQuery.matches || sparkRaf || !devSparkCanvas) return;
    sparkRaf = requestAnimationFrame(tickSparkline);
  }

  if (deviceRoot) {
    const devPanel = doc.createElement('div');
    devPanel.className = 'we2-tvox-dev';
    const channels = [
      { id: 'cpu', short: 'CPU', label: 'CPU 算力 · COMPUTE' },
      { id: 'ram', short: 'RAM', label: 'RAM 内存 · MEMORY' },
      { id: 'vram', short: 'GPU', label: 'GPU / VRAM · 显存' },
      { id: 'pwr', short: 'PWR', label: '电源 / 链路 · PWR/LINK' },
    ];
    devPanel.innerHTML = `
      <div class="we2-section" data-tone="ueg">
        <span class="we2-section__idx">02</span>
        <span class="we2-section__title"><b>硬件遥测</b><span>TELEMETRY</span></span>
        <span class="we2-section__rule"></span>
        <button type="button" class="we2-tvox-geo-pill" data-dev-geo-pill title="点击切换城市或查看 5 日预报">GEO · --</button>
        <span class="we2-section__meta" data-dev-meta>待采样</span>
        <span class="we2-tag" data-dev-badge data-state="idle">INIT</span>
      </div>
      <div class="we2-tvox-spark-wrap" aria-hidden="true">
        <canvas class="we2-tvox-spark" data-dev-spark></canvas>
        <div class="we2-tvox-spark__legend">
          <span class="we2-tvox-spark__cpu">■ CPU</span>
          <span class="we2-tvox-spark__gpu">■ GPU</span>
        </div>
        <span class="we2-tvox-spark__cap">80% LIM</span>
      </div>
      <div class="we2-tvox-dev__grid">
        ${channels.map((ch) => `
          <div class="we2-meter we2-tvox-chan" data-chan="${ch.id}" data-missing="true" data-stale="false">
            <span class="we2-label"><span class="we2-tvox-chan__full">${ch.label}</span><span class="we2-tvox-chan__short">${ch.short}</span></span>
            <span class="we2-tvox-chan__right">
              <span class="we2-tvox-chan__val" data-chan-val>缺样</span>
              <span class="we2-tvox-chan__hero we2-num" data-chan-hero>--</span>
              <span class="we2-tvox-chan__sub" data-chan-sub>缺样</span>
              <span class="we2-tag" data-chan-tag data-state="idle">NO SAMPLE</span>
            </span>
            <div class="we2-seg" data-chan-seg style="--n:${SEG_COUNT}"></div>
          </div>
        `).join('')}
      </div>`;
    deviceRoot.replaceChildren(devPanel);
    devMetaEl = devPanel.querySelector('[data-dev-meta]');
    devBadgeEl = devPanel.querySelector('[data-dev-badge]');
    devGeoBtn = devPanel.querySelector('[data-dev-geo-pill]');
    devSparkCanvas = devPanel.querySelector('[data-dev-spark]');
    devGeoBtn?.addEventListener('click', () => {
      if (typeof onOpenCityPicker === 'function') {
        onOpenCityPicker({ geo: currentGeo, weather: currentWeather });
      } else if (typeof onOpenViewer === 'function' && currentWeather) {
        const city = currentGeo?.city || currentWeather?.city || 'LOCAL';
        const lines = [
          `城市：${city}`,
          `当前：${currentWeather.current?.condition || currentWeather.condition || '--'} · ${currentWeather.current?.temperature ?? '--'}°C`,
          ...(Array.isArray(currentWeather.days) ? currentWeather.days.map((d) => `${d.date}: ${d.condition || '--'} ${d.temperature_min ?? '--'}~${d.temperature_max ?? '--'}°C`) : []),
        ];
        onOpenViewer({ kind: 'weather', title: `${city} · 气象预报`, content: lines.join('\n') });
      }
    });
    channels.forEach((ch) => {
      const row = devPanel.querySelector(`[data-chan="${ch.id}"]`);
      const valEl = row.querySelector('[data-chan-val]');
      const heroEl = row.querySelector('[data-chan-hero]');
      const subEl = row.querySelector('[data-chan-sub]');
      const tagEl = row.querySelector('[data-chan-tag]');
      const segEl = row.querySelector('[data-chan-seg]');
      segs(segEl, 0, SEG_COUNT);
      chanEls[ch.id] = { row, valEl, heroEl, subEl, tagEl, segEl };
    });
  }

  function updateGeoWeather(geo, weather) {
    currentGeo = geo || currentGeo;
    currentWeather = weather || currentWeather;
    if (!devGeoBtn || destroyed) return;
    const isEn = String(document.documentElement?.lang || '').toLowerCase().startsWith('en');
    const cur = currentWeather?.current || {};
    const city = String(currentGeo?.city || currentGeo?.name || currentWeather?.city || '').trim();
    const curTemp = cur.temperature ?? currentWeather?.temperature;
    const cond = String(cur.condition || currentWeather?.condition || '').trim();
    const sig = `${isEn ? 'en' : 'zh'}|${city}|${curTemp ?? ''}|${cond}|${cur.humidity ?? ''}|${cur.aqi ?? ''}|${currentGeo?.latitude ?? ''}|${currentGeo?.longitude ?? ''}`;
    if (sig === lastGeoSig) return;
    lastGeoSig = sig;
    devGeoBtn.innerHTML = renderLeftGeoHtml(currentGeo, currentWeather, isEn);
    devGeoBtn.classList.add('we2-wx-mini');
    devGeoBtn.title = isEn ? 'Open Meteorological Telemetry & Station Picker' : '点击打开气象遥测详报与城市定位';
  }

  function applyChannel(id, { missing = false, stale = false, valueText = '缺样', heroText = '', subText = '', ratio = 0, tone = '', tag = 'NO SAMPLE', tagState = 'idle', title = '' }) {
    const ch = chanEls[id];
    if (!ch) return;
    ch.row.dataset.missing = String(Boolean(missing));
    ch.row.dataset.stale = String(Boolean(stale && !missing));
    ch.row.dataset.state = missing ? 'idle' : (stale ? 'warn' : tagState);
    if (title) ch.row.title = title;
    else ch.row.removeAttribute('title');

    ch.valEl.textContent = valueText;
    if (ch.heroEl) {
      if (missing) ch.heroEl.textContent = '--';
      else ch.heroEl.textContent = heroText || valueText.split('·')[0].trim();
    }
    if (ch.subEl) {
      if (missing) ch.subEl.textContent = '缺样';
      else if (subText) ch.subEl.textContent = subText;
      else {
        const parts = valueText.split('·').map((s) => s.trim()).filter(Boolean);
        ch.subEl.textContent = parts.slice(1).join(' · ') || tag;
      }
    }
    ch.tagEl.textContent = stale && !missing ? 'STALE' : tag;
    ch.tagEl.dataset.state = stale && !missing ? 'warn' : tagState;

    if (tone) ch.segEl.dataset.tone = tone;
    else ch.segEl.removeAttribute('data-tone');

    const cells = missing ? 0 : Math.round(Math.max(0, Math.min(1, ratio)) * SEG_COUNT);
    segs(ch.segEl, cells, SEG_COUNT);
    if (missing) {
      ch.segEl.removeAttribute('aria-valuenow');
      ch.segEl.setAttribute('aria-valuetext', '缺样');
    } else if (stale) {
      ch.segEl.setAttribute('aria-valuetext', `失联末次 · ${valueText}`);
    } else {
      ch.segEl.setAttribute('aria-valuetext', valueText);
    }
  }

  function updateDevice(dev, meta = {}) {
    if (!deviceRoot || destroyed) return;
    const stale = Boolean(meta?.stale);
    const simulated = Boolean(meta?.simulated);
    const online = meta?.online !== false;

    if (dev && typeof dev === 'object' && !stale) {
      lastValidDevice = dev;
      lastSampleAt = dev.sampled_at || new Date().toISOString();
    } else if (dev && typeof dev === 'object' && dev.sampled_at) {
      lastSampleAt = dev.sampled_at;
    }

    const d = (dev && typeof dev === 'object') ? dev : (stale ? lastValidDevice : null);
    const stamp = fmtClock(d?.sampled_at || lastSampleAt);

    if (!d) {
      ['cpu', 'ram', 'vram', 'pwr'].forEach((id) => applyChannel(id, { missing: true, stale }));
      if (devBadgeEl) {
        devBadgeEl.dataset.state = stale ? 'crit' : 'idle';
        devBadgeEl.textContent = stale ? 'OFFLINE' : 'NO SAMPLE';
      }
      if (devMetaEl) devMetaEl.textContent = stale ? '失联 · 无采样' : '待采样';
      return;
    }

    const cpuVal = d.cpu_percent;
    if (Number.isFinite(cpuVal)) {
      const pct = Math.max(0, Math.min(100, cpuVal));
      const temp = Number.isFinite(d.cpu?.temperature_c) ? ` · ${Math.round(d.cpu.temperature_c)}°C` : '';
      const tone = pct >= 90 ? 'alert' : pct >= 80 ? 'signal' : pct >= 40 ? 'ueg' : '';
      const tag = pct >= 90 ? 'CRIT' : pct >= 80 ? 'HIGH' : 'NOMINAL';
      const tagState = pct >= 90 ? 'crit' : pct >= 80 ? 'warn' : 'ok';
      applyChannel('cpu', { missing: false, stale, valueText: `${Math.round(pct)} %${temp}`, ratio: pct / 100, tone, tag, tagState });
    } else {
      applyChannel('cpu', { missing: true, stale });
    }

    const memAvail = d.memory?.available;
    const memTotal = d.memory?.total;
    if (Number.isFinite(memAvail) && Number.isFinite(memTotal) && memTotal > 0) {
      const usedRatio = Math.max(0, Math.min(1, 1 - memAvail / memTotal));
      const availGb = memAvail / GIB;
      const pct = Math.round(usedRatio * 100);
      const tone = (availGb <= 2 || pct >= 90) ? 'alert' : (availGb <= 4 || pct >= 80) ? 'signal' : 'ueg';
      const tag = (availGb <= 2 || pct >= 90) ? 'CRIT' : (availGb <= 4 || pct >= 80) ? 'HIGH' : 'NOMINAL';
      const tagState = (availGb <= 2 || pct >= 90) ? 'crit' : (availGb <= 4 || pct >= 80) ? 'warn' : 'ok';
      applyChannel('ram', { missing: false, stale, valueText: `${pct}% · ${availGb.toFixed(1)}G 余`, ratio: usedRatio, tone, tag, tagState });
    } else {
      applyChannel('ram', { missing: true, stale });
    }

    const gpu = d.gpu;
    const gpuPct = gpu?.percent;
    const vramUsedMib = Number.isFinite(gpu?.vram_used_mib) ? gpu.vram_used_mib : (Number.isFinite(gpu?.memory_used_mb) ? gpu.memory_used_mb : null);
    const vramTotalMib = Number.isFinite(gpu?.vram_total_mib) ? gpu.vram_total_mib : (Number.isFinite(gpu?.memory_total_mb) ? gpu.memory_total_mb : null);
    const vramFreeMib = Number.isFinite(gpu?.free_vram_mib)
      ? gpu.free_vram_mib
      : (Number.isFinite(vramTotalMib) && Number.isFinite(vramUsedMib) ? Math.max(0, vramTotalMib - vramUsedMib) : null);
    if (gpu && (Number.isFinite(gpuPct) || Number.isFinite(vramFreeMib))) {
      const pct = Number.isFinite(gpuPct)
        ? Math.max(0, Math.min(100, gpuPct))
        : (Number.isFinite(vramTotalMib) && vramTotalMib > 0 && Number.isFinite(vramUsedMib)
          ? Math.max(0, Math.min(100, (vramUsedMib / vramTotalMib) * 100))
          : 0);
      const vramTxt = Number.isFinite(vramFreeMib) ? ` · ${(vramFreeMib / 1024).toFixed(1)}G 余` : '';
      const tempTxt = Number.isFinite(gpu.temperature_c) ? ` · ${Math.round(gpu.temperature_c)}°C` : '';
      const tone = pct >= 90 ? 'alert' : pct >= 80 ? 'signal' : 'ueg';
      const tag = pct >= 90 ? 'CRIT' : pct >= 80 ? 'HIGH' : 'ACTIVE';
      const tagState = pct >= 90 ? 'crit' : pct >= 80 ? 'warn' : 'live';
      const vramShort = Number.isFinite(vramFreeMib) ? `${(vramFreeMib / 1024).toFixed(1)}G` : '';
      const tempShort = Number.isFinite(gpu.temperature_c) ? `${Math.round(gpu.temperature_c)}°C` : '';
      applyChannel('vram', {
        missing: false, stale,
        valueText: Number.isFinite(gpuPct) ? `${Math.round(pct)}%${vramTxt}${tempTxt}` : `${(vramFreeMib / 1024).toFixed(1)}G 余`,
        heroText: Number.isFinite(gpuPct) ? `${Math.round(pct)}%` : vramShort,
        subText: [vramShort ? `${vramShort}余` : '', tempShort].filter(Boolean).join(' · ') || 'GPU',
        ratio: pct / 100, tone, tag, tagState, title: gpu.name || '',
      });
    } else {
      applyChannel('vram', { missing: true, stale });
    }

    // Push real measured CPU & GPU samples into live dual-trace oscilloscope
    const pushTraceSample = (arr, rawVal) => {
      if (!Number.isFinite(rawVal)) return;
      const clamped = Math.max(0, Math.min(100, rawVal));
      if (!arr.length) {
        // Seed crisp flat historical baseline from first genuine sample
        for (let k = 0; k < 12; k += 1) arr.push(clamped);
      } else {
        arr.push(clamped);
        if (arr.length > SPARK_POINTS) arr.shift();
      }
    };
    if (Number.isFinite(cpuVal)) pushTraceSample(cpuHistory, cpuVal);
    if (gpu && Number.isFinite(gpuPct)) {
      pushTraceSample(gpuHistory, gpuPct);
    } else if (gpu && Number.isFinite(vramTotalMib) && vramTotalMib > 0 && Number.isFinite(vramUsedMib)) {
      pushTraceSample(gpuHistory, (vramUsedMib / vramTotalMib) * 100);
    }
    drawSparkline(sparkPhase);
    startSparkTicker();

    const bat = d.battery;
    if (!online) {
      applyChannel('pwr', {
        missing: false, stale: true,
        valueText: Number.isFinite(bat?.percent) ? `${Math.round(bat.percent)}% · 失联` : '链路中断',
        ratio: Number.isFinite(bat?.percent) ? bat.percent / 100 : 0,
        tone: 'alert', tag: 'OFFLINE', tagState: 'crit',
      });
    } else if (bat && bat.present === false) {
      applyChannel('pwr', { missing: false, stale, valueText: 'AC 直供 · 在线', ratio: 1, tone: 'ok', tag: 'AC LINE', tagState: 'ok' });
    } else if (bat && Number.isFinite(bat.percent)) {
      const pct = Math.max(0, Math.min(100, bat.percent));
      const modeStr = bat.charging ? '充电' : bat.ac ? 'AC' : '电池';
      const crit = !bat.ac && pct <= 10;
      const warn = !bat.ac && pct <= 20;
      const tone = crit ? 'alert' : warn ? 'signal' : 'ok';
      const tag = crit ? 'LOW BAT' : warn ? 'WARN' : (bat.ac ? 'AC OK' : 'BAT OK');
      const tagState = crit ? 'crit' : warn ? 'warn' : 'ok';
      applyChannel('pwr', { missing: false, stale, valueText: `${Math.round(pct)}% · ${modeStr}`, ratio: pct / 100, tone, tag, tagState });
    } else {
      applyChannel('pwr', { missing: true, stale });
    }

    if (devBadgeEl) {
      devBadgeEl.dataset.state = stale ? 'warn' : simulated ? 'live' : 'ok';
      devBadgeEl.textContent = stale ? 'STALE' : simulated ? 'SIM' : 'LIVE';
    }
    if (devMetaEl) {
      devMetaEl.textContent = stale ? `末次 ${stamp}` : stamp;
    }
  }

  /* ── 2. Single Bottom VOX / Mic / Media / Spectrum Inline Slot ── */
  let slotEl = null;
  let slotBadgeEl = null;
  let slotTextEl = null;
  let slotActionsEl = null;
  let slotSpecCanvas = null;
  let slotLrcEl = null;
  let slotLrcCurEl = null;
  let slotLrcNxtEl = null;
  let slotExtraEl = null;
  let slotRailEl = null;
  let slotRailFillEl = null;

  // Speech state
  let speaking = false;
  let voxAbort = null;
  let voxAudio = null;
  let voxObjectUrl = '';
  let voxSimTimer = 0;
  let currentVoxText = '';
  let currentVoxProgress = 0;
  let ttsAudioCtx = null;
  let ttsAnalyser = null;
  let ttsSource = null;
  let ttsVizRaf = 0;
  const activeStreamSources = new Set();

  // Mic capture state
  let micActive = false;
  let micOpening = false;
  let micAbortPending = false;
  let micStream = null;
  let micCtx = null;
  let micSource = null;
  let micAnalyser = null;
  let micProcessor = null;
  let micSilentGain = null;
  let micChunks = [];
  let micRaf = 0;
  let micStartedAt = 0;
  let micSegEl = null;
  let micTimeEl = null;

  // Media state
  let activeMedia = null;
  let mediaEl = null;
  let mediaPausedByVox = false;
  let mediaEmbedOpen = false;
  let mediaAudioCtx = null;
  let mediaAnalyser = null;
  let mediaVizRaf = 0;
  let mediaSpeedIdx = 0;
  let mediaLrcLines = [];
  let mediaLrcIndex = -1;
  let mediaLrcCur = '';
  let mediaLrcNxt = '';
  let mediaLrcAbort = null;
  let mediaPlayId = '';
  let mediaStartedReported = false;
  let mediaDraggingRail = false;
  let sleepTimerEnd = 0;
  let sleepTimerTick = 0;
  let sleepFadeTimer = 0;
  let bayMediaVisible = false;
  const mediaSubscribers = new Set();

  function getMediaSnapshot() {
    const sel = activeMedia?.selected || null;
    const cur = mediaEl && Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
    const dur = mediaEl && Number.isFinite(mediaEl.duration)
      ? mediaEl.duration
      : (Number(sel?.duration_s || sel?.duration_sec) || 0);
    const remSleep = sleepTimerEnd ? Math.max(0, Math.ceil((sleepTimerEnd - Date.now()) / 60000)) : 0;
    return {
      active: Boolean(activeMedia),
      playing: Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended),
      speaking,
      muted: meetingMuted,
      title: sel?.title || activeMedia?.title || '',
      artist: sel?.artist || sel?.source_label || '',
      sourceLabel: sel?.source_label || sel?.source || (activeMedia?.isBili ? 'BILIBILI' : 'AUDIO'),
      coverUrl: sel?.cover_url || sel?.album_art || sel?.cover || sel?.thumbnail || '',
      currentTime: cur,
      duration: dur,
      volume: mediaEl ? mediaEl.volume : 1,
      playbackRate: SPEEDS[mediaSpeedIdx] || 1,
      sleepRemainingMin: remSleep,
      isBili: Boolean(activeMedia?.isBili),
      bvid: activeMedia?.bvid || '',
      biliSrc: activeMedia?.biliSrc || '',
      biliPage: activeMedia?.biliPage || 1,
      biliStartS: activeMedia?.biliStartS || 0,
      biliPages: Array.isArray(activeMedia?.biliPages) ? activeMedia.biliPages : [],
      items: Array.isArray(activeMedia?.items) ? activeMedia.items : [],
      selIdx: activeMedia?.selIdx ?? -1,
      selected: sel,
      lrcLines: mediaLrcLines,
      lrcIndex: mediaLrcIndex,
      lrcCur: mediaLrcCur,
      lrcNxt: mediaLrcNxt,
      spectrum: specLevels,
    };
  }

  function notifyMediaSubscribers() {
    if (!mediaSubscribers.size) return;
    const snap = getMediaSnapshot();
    mediaSubscribers.forEach((fn) => {
      try { fn(snap); } catch { /* ignore */ }
    });
  }

  // WE2 Fine-Band 72-Needle Symmetrical Optical Acoustic Comb (instrument-motion 00:44-00:45.5)
  const SPEC_BARS = 72;
  const specLevels = new Float32Array(SPEC_BARS);
  const specPeaks = new Float32Array(SPEC_BARS);
  let idleSpecRaf = 0;
  let idleSpecLast = 0;

  function stopIdleCarrier() {
    if (idleSpecRaf) {
      cancelAnimationFrame(idleSpecRaf);
      idleSpecRaf = 0;
    }
  }

  function tickIdleCarrier(now) {
    idleSpecRaf = 0;
    if (destroyed || isFrozen || reducedQuery.matches || doc.hidden) return;
    const isMediaActive = Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended);
    const isIdleMode = slotEl?.dataset?.slotMode === 'idle' && !speaking && !micActive && !isMediaActive;
    if (!isIdleMode) return;
    if (now - idleSpecLast >= 75) {
      idleSpecLast = now;
      const t = now * 0.0018;
      const scanPos = ((t * 14) % (SPEC_BARS + 16)) - 8;
      for (let i = 0; i < SPEC_BARS; i += 1) {
        const u = (i / (SPEC_BARS - 1)) - 0.5;
        const centerBell = Math.exp(-(u * u) * 7.5);
        const dist = Math.abs(i - scanPos);
        const crest = dist < 5.5 ? (1 - dist / 5.5) * 0.48 : 0;
        const hum = 0.05 + centerBell * (0.14 + 0.08 * Math.abs(Math.sin(t * 1.4 + i * 0.24)));
        specLevels[i] = Math.min(0.68, hum + crest);
      }
      drawSpectrum(specLevels, 'ueg');
    }
    idleSpecRaf = requestAnimationFrame(tickIdleCarrier);
  }

  function startIdleCarrier() {
    if (destroyed || isFrozen || reducedQuery.matches || idleSpecRaf) return;
    const isMediaActive = Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended);
    if (slotEl?.dataset?.slotMode === 'idle' && !speaking && !micActive && !isMediaActive) {
      idleSpecRaf = requestAnimationFrame(tickIdleCarrier);
    }
  }

  function drawSpectrum(levels = specLevels, tone = 'focus') {
    if (!slotSpecCanvas || destroyed) return;
    const rect = slotSpecCanvas.getBoundingClientRect();
    const width = Math.max(120, Math.round(rect.width || slotSpecCanvas.clientWidth || 320));
    const height = Math.max(20, Math.round(rect.height || slotSpecCanvas.clientHeight || 24));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (slotSpecCanvas.width !== w || slotSpecCanvas.height !== h) {
      slotSpecCanvas.width = w;
      slotSpecCanvas.height = h;
    }
    const ctx = slotSpecCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(slotSpecCanvas);
    const tok = (name, fb = 'currentColor') => cs.getPropertyValue(name).trim() || fb;
    const cVoid = tok('--we2-void');
    const cLine1 = tok('--we2-line-1');
    const cLine2 = tok('--we2-line-2');
    const cLine3 = tok('--we2-line-3');
    const cUeg = tok('--we2-ueg');
    const cEye = tok('--we2-eye');
    const cInk = tok('--we2-ink');
    const cFaint = tok('--we2-faint');

    ctx.fillStyle = cVoid;
    ctx.fillRect(0, 0, width, height);

    const padL = 6;
    const padR = 44;
    const plotW = Math.max(40, width - padL - padR);
    const midY = Math.round(height * 0.5) + 0.5;
    const maxHalf = Math.max(6, Math.floor((height - 4) * 0.5));

    // Zero-datum centerline + subtle quarter calibration marks
    ctx.strokeStyle = cLine1;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, midY);
    ctx.lineTo(padL + plotW, midY);
    for (let q = 0; q <= 4; q += 1) {
      const qx = Math.round(padL + (plotW * q) / 4) + 0.5;
      ctx.moveTo(qx, 1);
      ctx.lineTo(qx, 3);
      ctx.moveTo(qx, height - 3);
      ctx.lineTo(qx, height - 1);
    }
    ctx.stroke();

    // Locate dominant peak & update stepped mechanical peak-hold dots
    let peakIdx = -1;
    let peakVal = 0;
    const isVox = tone === 'vox';
    const isMic = tone === 'focus' || tone === 'mic';
    const isMedia = tone === 'media';
    const active = isVox || isMic || isMedia;

    for (let i = 0; i < SPEC_BARS; i += 1) {
      const v = Math.max(0, Math.min(1, levels[i] || 0));
      if (v > peakVal) { peakVal = v; peakIdx = i; }
      specPeaks[i] = v >= specPeaks[i] ? v : Math.max(0, specPeaks[i] - 0.025);
    }

    // 72 razor-sharp 1px vertical symmetrical optical needles
    for (let i = 0; i < SPEC_BARS; i += 1) {
      const u = i / (SPEC_BARS - 1);
      const x = Math.round(padL + u * plotW);
      const amp = Math.max(0.05, Math.min(1, levels[i] || 0));
      const halfH = Math.max(1, Math.round(amp * maxHalf));
      const centerDist = Math.abs(u - 0.5) * 2;
      let col = cLine3;
      if (isVox) {
        col = amp > 0.58 || centerDist < 0.2 ? cInk : amp > 0.22 ? cEye : cLine3;
      } else if (isMic || isMedia) {
        col = amp > 0.55 || centerDist < 0.18 ? cInk : amp > 0.18 ? cUeg : cLine3;
      } else {
        col = amp > 0.34 ? cInk : amp > 0.16 ? cUeg : cLine3;
      }
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.32 + amp * 0.68;
      ctx.fillRect(x, Math.round(midY - halfH), 1, halfH * 2 + 1);

      const pkH = Math.round(specPeaks[i] * maxHalf);
      if (active && pkH > halfH + 2) {
        ctx.fillStyle = isVox ? cEye : cUeg;
        ctx.globalAlpha = 0.72;
        ctx.fillRect(x, Math.round(midY - pkH), 1, 1);
        ctx.fillRect(x, Math.round(midY + pkH), 1, 1);
      }
    }
    ctx.globalAlpha = 1;

    // Single surgical crimson resonance-lock vertical tick on active dominant peak
    if (active && peakIdx >= 0 && peakVal > 0.16) {
      const px = Math.round(padL + (peakIdx / (SPEC_BARS - 1)) * plotW);
      ctx.fillStyle = cEye;
      ctx.fillRect(px, 2, 1, height - 4);
      ctx.fillRect(px - 1, Math.round(midY - peakVal * maxHalf) - 1, 3, 3);
    }

    // Crisp right-edge channel mode datum label
    ctx.strokeStyle = cLine2;
    ctx.beginPath();
    ctx.moveTo(width - padR + 5.5, 4);
    ctx.lineTo(width - padR + 5.5, height - 4);
    ctx.stroke();
    ctx.font = '700 8px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = isVox ? cEye : (isMic || isMedia) ? cUeg : cFaint;
    const tag = isVox ? 'VOX·TX' : isMic ? 'MIC·RX' : isMedia ? 'AUD·CH' : 'CARRIER';
    ctx.fillText(tag, width - 5, midY);
  }

  function pushAudioFrame(frame, tone = 'focus') {
    if (!frame || !frame.freq || !frame.freq.length) {
      specLevels.fill(0);
      drawSpectrum(specLevels, tone);
      return;
    }
    const freq = frame.freq;
    const maxBin = Math.max(4, Math.floor(freq.length * 0.45));
    const half = (SPEC_BARS - 1) * 0.5;
    for (let i = 0; i < SPEC_BARS; i += 1) {
      // Center-symmetric logarithmic frequency mapping: rich vocal/bass core at center, crisp harmonics radiating symmetrically
      const distNorm = Math.abs(i - half) / half; // 0 at center -> 1 at edges
      const logPos = (Math.pow(maxBin, distNorm) - 1) / Math.max(1, maxBin - 1) * (maxBin - 1);
      const b0 = Math.min(maxBin - 1, Math.max(0, Math.floor(logPos)));
      const b1 = Math.min(maxBin - 1, b0 + 1);
      const f = logPos - b0;
      const sideBias = i < half ? 1 : (0.92 + 0.08 * Math.sin(i * 0.7));
      const rawNorm = ((freq[b0] * (1 - f) + freq[b1] * f) / 255) * sideBias;
      // Mild perceptual lift for upper harmonics so edges remain crisp and alive
      const lifted = Math.min(1, rawNorm * (1 + distNorm * 0.45));
      specLevels[i] = specLevels[i] * 0.42 + lifted * 0.58;
    }
    drawSpectrum(specLevels, tone);
  }

  function pushSyntheticSpectrum(phaseStep, tone = 'vox') {
    if (isFrozen || reducedQuery.matches) {
      specLevels.fill(0.08);
      drawSpectrum(specLevels, tone);
      return;
    }
    for (let i = 0; i < SPEC_BARS; i += 1) {
      const u = (i / (SPEC_BARS - 1)) - 0.5;
      const env = Math.exp(-(u * u) * 7.2);
      const wave = 0.30 + 0.70 * Math.abs(Math.sin(phaseStep * 0.44 + i * 0.25)) * (0.6 + 0.4 * Math.cos(phaseStep * 0.27 - i * 0.17));
      specLevels[i] = Math.min(1, env * wave);
    }
    drawSpectrum(specLevels, tone);
  }

  if (voxRoot) {
    slotEl = doc.createElement('div');
    slotEl.className = 'we2-tvox-slot';
    slotEl.dataset.slotMode = 'idle';
    slotEl.innerHTML = `
      <div class="we2-tvox-slot__bar">
        <span class="we2-tag" data-slot-badge data-state="idle">VOX</span>
        <div class="we2-tvox-slot__text" data-slot-text>语音待命 · IDLE</div>
        <div class="we2-tvox-slot__actions" data-slot-actions></div>
      </div>
      <canvas class="we2-tvox-spectrum" data-slot-spectrum role="img" aria-label="音频频谱监测"></canvas>
      <div class="we2-tvox-lrc" data-slot-lrc hidden>
        <span class="we2-tvox-lrc__cur" data-slot-lrc-cur></span>
        <span class="we2-tvox-lrc__nxt" data-slot-lrc-nxt></span>
      </div>
      <div data-slot-extra hidden></div>
      <div class="we2-tvox-rail" data-slot-rail hidden>
        <div class="we2-tvox-rail__fill" data-slot-rail-fill></div>
      </div>`;
    voxRoot.replaceChildren(slotEl);

    slotBadgeEl = slotEl.querySelector('[data-slot-badge]');
    slotTextEl = slotEl.querySelector('[data-slot-text]');
    slotActionsEl = slotEl.querySelector('[data-slot-actions]');
    slotSpecCanvas = slotEl.querySelector('[data-slot-spectrum]');
    slotLrcEl = slotEl.querySelector('[data-slot-lrc]');
    slotLrcCurEl = slotEl.querySelector('[data-slot-lrc-cur]');
    slotLrcNxtEl = slotEl.querySelector('[data-slot-lrc-nxt]');
    slotExtraEl = slotEl.querySelector('[data-slot-extra]');
    slotRailEl = slotEl.querySelector('[data-slot-rail]');
    slotRailFillEl = slotEl.querySelector('[data-slot-rail-fill]');

    const seekByPointer = (ev) => {
      if (slotEl.dataset.slotMode !== 'media' || !mediaEl || !Number.isFinite(mediaEl.duration) || mediaEl.duration <= 0) return;
      const rect = slotRailEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      mediaEl.currentTime = ratio * mediaEl.duration;
      syncLrcDisplay(mediaEl.currentTime);
    };
    slotRailEl.addEventListener('pointerdown', (ev) => {
      mediaDraggingRail = true;
      slotRailEl.setPointerCapture?.(ev.pointerId);
      seekByPointer(ev);
    });
    slotRailEl.addEventListener('pointermove', (ev) => { if (mediaDraggingRail) seekByPointer(ev); });
    slotRailEl.addEventListener('pointerup', () => { mediaDraggingRail = false; });
    slotRailEl.addEventListener('pointercancel', () => { mediaDraggingRail = false; });
    slotRailEl.addEventListener('click', seekByPointer);
  }

  function makeKey(label, onClick, { pressed = null, tone = '', disabled = false, title = '' } = {}) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'we2-key';
    btn.textContent = label;
    if (title) btn.title = title;
    if (pressed !== null) btn.setAttribute('aria-pressed', String(Boolean(pressed)));
    if (tone) btn.dataset.tone = tone;
    if (disabled) btn.disabled = true;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function makeDuplexButtons() {
    const list = [];
    if (voiceDuplex) {
      const dpxOn = Boolean(voiceDuplex.isDuplexActive?.());
      list.push(makeKey('DPX', () => { void voiceDuplex.toggleDuplex?.().then(() => renderSlot()); }, {
        pressed: dpxOn, tone: dpxOn ? 'focus' : '', title: '本地连续双工',
      }));
    }
    return list;
  }

  function renderSlot() {
    if (!slotEl || destroyed) return;

    if (speaking) {
      slotEl.dataset.slotMode = 'vox';
      slotBadgeEl.dataset.state = 'crit';
      slotBadgeEl.textContent = 'VOX';
      const chars = Array.from(currentVoxText);
      const splitAt = Math.min(chars.length, Math.max(0, Math.round(chars.length * currentVoxProgress)));
      slotTextEl.innerHTML = `<span class="we2-tvox-slot__read">${escapeHtml(chars.slice(0, splitAt).join(''))}</span><span class="we2-tvox-slot__unread">${escapeHtml(chars.slice(splitAt).join(''))}</span>`;
      if (slotLrcEl) slotLrcEl.hidden = true;
      slotExtraEl.hidden = true;
      slotExtraEl.replaceChildren();
      slotRailEl.hidden = false;
      slotRailFillEl.style.width = `${(currentVoxProgress * 100).toFixed(1)}%`;
      slotActionsEl.replaceChildren(
        makeKey('停播 STOP', () => stopSpeak(), { tone: 'alert' }),
        ...makeDuplexButtons(),
      );
      return;
    }

    if (micActive || micOpening) {
      slotEl.dataset.slotMode = 'mic';
      slotBadgeEl.dataset.state = 'live';
      slotBadgeEl.textContent = 'MIC';
      slotTextEl.textContent = micOpening ? '正在开启麦克风…' : '正在采集 16kHz PCM 语音…';
      if (slotLrcEl) slotLrcEl.hidden = true;
      slotRailEl.hidden = true;
      slotExtraEl.hidden = false;
      const row = doc.createElement('div');
      row.className = 'we2-tvox-mic-row';
      micSegEl = doc.createElement('div');
      micSegEl.className = 'we2-seg';
      micSegEl.dataset.tone = 'focus';
      micSegEl.style.setProperty('--n', String(MIC_SEG_COUNT));
      segs(micSegEl, 0, MIC_SEG_COUNT);
      micTimeEl = doc.createElement('span');
      micTimeEl.className = 'we2-num';
      micTimeEl.textContent = '00:00';
      row.append(micSegEl, micTimeEl);
      slotExtraEl.replaceChildren(row);
      slotActionsEl.replaceChildren(
        makeKey('完成转写', () => stopMic({ transcribe: true }), { tone: 'focus', disabled: micOpening }),
        makeKey('取消', () => stopMic({ transcribe: false })),
      );
      return;
    }

    micSegEl = null;
    micTimeEl = null;

    if (activeMedia && !bayMediaVisible) {
      slotEl.dataset.slotMode = 'media';
      const sel = activeMedia.selected;
      const title = sel?.title || activeMedia.title || '550W MEDIA';
      const artist = sel?.artist || sel?.source_label || '';
      const label = artist ? `${title} · ${artist}` : title;
      const hasPrev = activeMedia.selIdx > 0;
      const hasNext = activeMedia.selIdx >= 0 && activeMedia.selIdx < activeMedia.items.length - 1;

      slotBadgeEl.dataset.state = activeMedia.isBili ? 'live' : 'ok';
      slotBadgeEl.textContent = activeMedia.isBili ? 'BILI' : 'AUD';
      slotTextEl.title = label;

      if (activeMedia.isBili && activeMedia.biliSrc) {
        if (slotLrcEl) slotLrcEl.hidden = true;
        slotRailEl.hidden = true;
        slotTextEl.textContent = label;
        const extraNodes = [];
        const pages = Array.isArray(activeMedia.biliPages) ? activeMedia.biliPages : [];
        if (pages.length > 1) {
          const pWrap = doc.createElement('div');
          pWrap.className = 'we2-tvox-bili-pages';
          pages.forEach((pg, idx) => {
            const pNum = Math.max(1, Math.floor(Number(pg?.page || idx + 1)));
            pWrap.append(makeKey(`P${pNum}`, () => {
              activeMedia.biliPage = pNum;
              activeMedia.biliStartS = 0;
              activeMedia.biliSrc = buildBilibiliSrc(activeMedia.bvid, { autoplay: true, page: pNum, startS: 0 });
              renderSlot();
  startIdleCarrier();
            }, { pressed: pNum === (activeMedia.biliPage || 1), title: pg?.part || `P${pNum}` }));
          });
          extraNodes.push(pWrap);
        }
        if (mediaEmbedOpen) {
          const wrap = doc.createElement('div');
          wrap.className = 'we2-tvox-embed';
          const iframe = doc.createElement('iframe');
          iframe.src = activeMedia.biliSrc;
          iframe.title = title;
          iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture');
          iframe.setAttribute('allowfullscreen', '');
          iframe.setAttribute('referrerpolicy', 'no-referrer');
          iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-presentation');
          wrap.append(iframe);
          extraNodes.push(wrap);
        }
        slotExtraEl.hidden = extraNodes.length === 0;
        slotExtraEl.replaceChildren(...extraNodes);

        const actions = [];
        if (activeMedia.items.length > 1) {
          actions.push(makeKey('‹', () => stepMedia(-1), { disabled: !hasPrev, title: '上一首/个' }));
          actions.push(makeKey('›', () => stepMedia(1), { disabled: !hasNext, title: '下一首/个' }));
        }
        actions.push(makeKey('+30s', () => {
          activeMedia.biliStartS = (activeMedia.biliStartS || 0) + 30;
          activeMedia.biliSrc = buildBilibiliSrc(activeMedia.bvid, { autoplay: true, page: activeMedia.biliPage || 1, startS: activeMedia.biliStartS });
          mediaEmbedOpen = true;
          renderSlot();
  startIdleCarrier();
        }));
        actions.push(makeKey('00:00', () => {
          activeMedia.biliStartS = 0;
          activeMedia.biliSrc = buildBilibiliSrc(activeMedia.bvid, { autoplay: true, page: activeMedia.biliPage || 1, startS: 0 });
          renderSlot();
  startIdleCarrier();
        }));
        actions.push(makeKey(mediaEmbedOpen ? '收起' : '展开', () => {
          mediaEmbedOpen = !mediaEmbedOpen;
          renderSlot();
  startIdleCarrier();
        }, { pressed: mediaEmbedOpen }));
        if (typeof onOpenViewer === 'function') {
          actions.push(makeKey('POP', () => onOpenViewer({ kind: 'bilibili', url: activeMedia.biliSrc, title }), { title: '大窗检视器播放' }));
        }
        actions.push(makeKey('关闭', () => clearMedia()));
        slotActionsEl.replaceChildren(...actions);
        return;
      }

      slotExtraEl.hidden = true;
      slotExtraEl.replaceChildren();
      slotRailEl.hidden = false;
      const cur = mediaEl && Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
      const dur = mediaEl && Number.isFinite(mediaEl.duration) ? mediaEl.duration : (Number(sel?.duration_s || sel?.duration_sec) || 0);
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      slotRailFillEl.style.width = `${pct.toFixed(1)}%`;
      const isPlaying = Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended);
      slotTextEl.textContent = `${label} · ${fmtMmSs(cur)}/${dur > 0 ? fmtMmSs(dur) : '--:--'}`;

      if (slotLrcEl) {
        const hasLrc = Boolean(mediaLrcLines.length && (mediaLrcCur || mediaLrcNxt));
        slotLrcEl.hidden = !hasLrc;
        if (hasLrc) {
          slotLrcCurEl.textContent = mediaLrcCur;
          slotLrcNxtEl.textContent = mediaLrcNxt;
        }
      }

      const remSleep = sleepTimerEnd ? Math.max(0, Math.ceil((sleepTimerEnd - Date.now()) / 60000)) : 0;
      const actions = [];
      if (activeMedia.items.length > 1) {
        actions.push(makeKey('‹', () => stepMedia(-1), { disabled: !hasPrev, title: '上一首' }));
        actions.push(makeKey('›', () => stepMedia(1), { disabled: !hasNext, title: '下一首' }));
      }
      actions.push(makeKey(isPlaying ? '暂停' : '播放', () => toggleMediaPlay(), { pressed: isPlaying, tone: 'focus' }));
      actions.push(makeKey(`${SPEEDS[mediaSpeedIdx]}x`, () => {
        mediaSpeedIdx = (mediaSpeedIdx + 1) % SPEEDS.length;
        if (mediaEl) mediaEl.playbackRate = SPEEDS[mediaSpeedIdx];
        renderSlot();
  startIdleCarrier();
      }, { title: '切换倍速' }));
      actions.push(makeKey(remSleep > 0 ? `${remSleep}m` : '定时', () => {
        const nextMin = SLEEP_STEPS.find((m) => m > remSleep) ?? 0;
        setSleepTimer(nextMin);
      }, { pressed: remSleep > 0, title: '睡眠定时淡出 (15/30/60m)' }));
      actions.push(makeKey('麦采', () => toggleMic()));
      if (typeof onOpenViewer === 'function') {
        actions.push(makeKey('播放舱', () => onOpenViewer({ kind: 'media-bay' }), { tone: 'focus', title: '在独立光学媒体舱中展开' }));
      }
      actions.push(makeKey('关闭', () => clearMedia()));
      slotActionsEl.replaceChildren(...actions);
      notifyMediaSubscribers();
      return;
    }

    // Idle mode
    const isEn = String(document.documentElement?.lang || '').toLowerCase().startsWith('en');
    const liveOn = Boolean(voiceDuplex?.isLiveActive?.());
    const dpxOn = Boolean(voiceDuplex?.isDuplexActive?.());
    slotEl.dataset.slotMode = liveOn || dpxOn ? 'mic' : 'idle';
    slotBadgeEl.dataset.state = meetingMuted ? 'crit' : liveOn || dpxOn ? 'live' : 'idle';
    slotBadgeEl.textContent = meetingMuted ? 'MUTE' : liveOn ? 'LIVE' : dpxOn ? 'DPX' : 'VOX';
    slotTextEl.textContent = meetingMuted
      ? (isEn ? 'MUTED · Ctrl+Shift+M' : '静音中 · Ctrl+Shift+M 恢复')
      : liveOn
        ? (isEn ? 'Cloud LIVE Full-Duplex' : 'Cloud LIVE 全双工对话中')
        : dpxOn
          ? (isEn ? 'Local Duplex Listening' : '本地连续双工聆听中')
          : activeMedia && bayMediaVisible
            ? (isEn ? `BAY MEDIA · ${activeMedia.selected?.title || activeMedia.title || 'MEDIA'}` : `播放舱运行 · ${activeMedia.selected?.title || activeMedia.title || 'MEDIA'}`)
            : (isEn ? 'VOX READY' : '语音待命');
    slotTextEl.removeAttribute('title');
    if (slotLrcEl) slotLrcEl.hidden = true;
    slotExtraEl.hidden = true;
    slotExtraEl.replaceChildren();
    slotRailEl.hidden = true;
    slotRailFillEl.style.width = '0%';
    slotActionsEl.replaceChildren(
      makeKey(isEn ? 'MIC' : '麦采', () => toggleMic(), { title: isEn ? 'Voice Capture (16kHz PCM)' : '语音采音转写' }),
      makeKey(isEn ? 'AUTO' : '自动播报', () => setAutoSpeak(!autoSpeak), { pressed: autoSpeak }),
      ...makeDuplexButtons(),
    );
    drawSpectrum(specLevels, liveOn || dpxOn ? 'focus' : 'idle');
    notifyMediaSubscribers();
  }

  /* ── 3. TTS Speech Output (Streaming PCM16 + Fallback WAV + setSinkId + Analyser) ── */
  function stopStreamSources() {
    for (const node of activeStreamSources) {
      try { node.stop(); } catch { /* ignore */ }
      try { node.disconnect(); } catch { /* ignore */ }
    }
    activeStreamSources.clear();
  }

  function releaseTtsAudioGraph() {
    cancelAnimationFrame(ttsVizRaf);
    ttsVizRaf = 0;
    stopStreamSources();
    if (ttsSource) {
      try { ttsSource.disconnect(); } catch { /* ignore */ }
      ttsSource = null;
    }
    if (ttsAnalyser) {
      try { ttsAnalyser.disconnect(); } catch { /* ignore */ }
      ttsAnalyser = null;
    }
    if (ttsAudioCtx) {
      const ctx = ttsAudioCtx;
      ttsAudioCtx = null;
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }
  }

  function cleanupVoxResources() {
    if (voxSimTimer) {
      clearInterval(voxSimTimer);
      voxSimTimer = 0;
    }
    if (voxAbort) {
      try { voxAbort.abort(); } catch { /* ignore */ }
      voxAbort = null;
    }
    cancelAnimationFrame(ttsVizRaf);
    ttsVizRaf = 0;
    stopStreamSources();
    if (ttsSource) {
      try { ttsSource.disconnect(); } catch { /* ignore */ }
      ttsSource = null;
    }
    if (voxAudio) {
      voxAudio.pause();
      voxAudio.removeAttribute('src');
      try { voxAudio.load(); } catch { /* ignore */ }
      voxAudio = null;
    }
    if (voxObjectUrl) {
      try { URL.revokeObjectURL(voxObjectUrl); } catch { /* ignore */ }
      voxObjectUrl = '';
    }
    specLevels.fill(0);
    drawSpectrum(specLevels, 'idle');
    startIdleCarrier();
  }

  function stopSpeak({ restoreMedia = true } = {}) {
    const wasSpeaking = speaking;
    cleanupVoxResources();
    speaking = false;
    currentVoxText = '';
    currentVoxProgress = 0;
    if (wasSpeaking) {
      onCaption?.(null);
      emitPhase('standby');
    }
    if (restoreMedia && !meetingMuted && mediaPausedByVox && mediaEl && activeMedia && !activeMedia.isBili) {
      mediaPausedByVox = false;
      mediaEl.play().catch(() => {});
    } else {
      mediaPausedByVox = false;
    }
    renderSlot();
    startIdleCarrier();
  }

  function prepareOutput() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!ttsAudioCtx || ttsAudioCtx.state === 'closed') {
        ttsAudioCtx = new Ctx();
        ttsAnalyser = ttsAudioCtx.createAnalyser();
        ttsAnalyser.fftSize = 256;
        ttsAnalyser.connect(ttsAudioCtx.destination);
        const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
        if (sinkId) void applySinkIdToTarget(ttsAudioCtx, sinkId);
      }
      if (ttsAudioCtx.state === 'suspended') {
        void ttsAudioCtx.resume().catch(() => {});
      }
    } catch { /* ignore */ }
  }

  async function openTtsStreamContext() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!ttsAudioCtx || ttsAudioCtx.state === 'closed') {
        ttsAudioCtx = new Ctx();
        ttsAnalyser = ttsAudioCtx.createAnalyser();
        ttsAnalyser.fftSize = 256;
        ttsAnalyser.connect(ttsAudioCtx.destination);
        const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
        if (sinkId) void applySinkIdToTarget(ttsAudioCtx, sinkId);
      }
      if (ttsAudioCtx.state === 'suspended') {
        await Promise.race([
          ttsAudioCtx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 150)),
        ]);
      }
      return ttsAudioCtx && ttsAudioCtx.state === 'running' && ttsAnalyser ? ttsAudioCtx : null;
    } catch {
      return null;
    }
  }

  async function attachVoxSpectrum(audio) {
    try {
      const ctx = await openTtsStreamContext();
      // CRITICAL: Only hijack <audio> through WebAudio when AudioContext is actively running;
      // otherwise let native <audio> output directly to speakers so speech is never silenced!
      if (!ctx) {
        const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
        if (sinkId) void applySinkIdToTarget(audio, sinkId);
        return false;
      }
      ttsSource = ctx.createMediaElementSource(audio);
      ttsSource.connect(ttsAnalyser);
      const freq = new Uint8Array(ttsAnalyser.frequencyBinCount);
      const pump = () => {
        if (!speaking || voxAudio !== audio || !ttsAnalyser || destroyed) {
          ttsVizRaf = 0;
          return;
        }
        if (!isFrozen && !document.hidden) {
          ttsAnalyser.getByteFrequencyData(freq);
          pushAudioFrame({ freq }, 'vox');
        }
        ttsVizRaf = requestAnimationFrame(pump);
      };
      pump();
      return true;
    } catch {
      const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
      if (sinkId) void applySinkIdToTarget(audio, sinkId);
      return false;
    }
  }

  async function playStreamedSegment(segText, fullText, opts, myAbort, segIdx = 0, segTotal = 1) {
    if (typeof api?.speakStream !== 'function') return 'fallback';
    const ctx = await openTtsStreamContext();
    if (!ctx || !ttsAnalyser) return 'fallback';
    if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';

    const category = opts.category || 'reply';
    const resp = await api.speakStream(segText, { ...opts, category, signal: myAbort.signal });
    if (myAbort.signal.aborted || voxAbort !== myAbort) {
      await resp?.body?.cancel().catch(() => {});
      return 'stopped';
    }
    if (!resp || !resp.body) return 'fallback';

    const sampleRate = Math.max(8000, Number(resp.headers.get('X-MOSS-Sample-Rate')) || 24000);
    const baseProg = segIdx / segTotal;
    const spanProg = 1 / segTotal;
    const segSources = new Set();
    let carryByte = null;
    let nextPlayAt = 0;
    let startedClock = 0;
    let started = false;
    let streamDone = false;
    let finished = false;
    let resolvePlay;
    const playDone = new Promise((resolve) => { resolvePlay = resolve; });

    const stopViz = () => {
      cancelAnimationFrame(ttsVizRaf);
      ttsVizRaf = 0;
    };
    const abortSeg = () => {
      for (const node of segSources) {
        try { node.stop(); } catch { /* ignore */ }
        try { node.disconnect(); } catch { /* ignore */ }
        activeStreamSources.delete(node);
      }
      segSources.clear();
      stopViz();
      if (!finished) {
        finished = true;
        resolvePlay('stopped');
      }
    };
    const maybeFinish = () => {
      if (streamDone && segSources.size === 0 && !finished) {
        finished = true;
        stopViz();
        resolvePlay(started ? 'ended' : 'fallback');
      }
    };
    myAbort.signal.addEventListener('abort', abortSeg, { once: true });

    const freq = new Uint8Array(ttsAnalyser.frequencyBinCount);
    let lastProgAt = 0;
    const pump = (now) => {
      if (finished || !speaking || voxAbort !== myAbort || !ttsAnalyser || destroyed) {
        ttsVizRaf = 0;
        return;
      }
      if (!isFrozen && !document.hidden) {
        ttsAnalyser.getByteFrequencyData(freq);
        pushAudioFrame({ freq }, 'vox');
      }
      if (started && now - lastProgAt >= 120) {
        lastProgAt = now;
        const elapsed = Math.max(0, ctx.currentTime - startedClock);
        const total = Math.max(0.25, nextPlayAt - startedClock);
        const localP = Math.min(0.99, elapsed / total);
        currentVoxProgress = Math.min(1, baseProg + localP * spanProg);
        onCaption?.({ text: fullText, progress: currentVoxProgress, category });
        renderSlot();
      }
      ttsVizRaf = requestAnimationFrame(pump);
    };

    const reader = resp.body.getReader();
    const minChunkBytes = Math.round(sampleRate * 0.08) * 2;
    const preRollBytes = Math.round(sampleRate * 0.18) * 2;
    let pendingChunks = [];
    let pendingBytes = 0;

    const flushPending = async (force = false) => {
      if (!pendingBytes) return true;
      if (!started && !force && pendingBytes < preRollBytes) return true;
      if (started && !force && pendingBytes < minChunkBytes) return true;
      const merged = new Uint8Array(pendingBytes);
      let off = 0;
      for (const piece of pendingChunks) {
        merged.set(piece, off);
        off += piece.byteLength;
      }
      pendingChunks = [];
      pendingBytes = 0;
      const sampleCount = merged.byteLength >> 1;
      if (!sampleCount) return true;
      if (ctx.state !== 'running') {
        await ctx.resume().catch(() => {});
        if (ctx.state !== 'running') {
          abortSeg();
          return false;
        }
      }
      const view = new DataView(merged.buffer, merged.byteOffset, sampleCount * 2);
      const audioBuf = ctx.createBuffer(1, sampleCount, sampleRate);
      const ch = audioBuf.getChannelData(0);
      for (let i = 0; i < sampleCount; i += 1) {
        ch[i] = view.getInt16(i * 2, true) / 32768;
      }
      if (!started) {
        started = true;
        startedClock = ctx.currentTime + 0.06;
        nextPlayAt = startedClock;
        pump(performance.now());
      }
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ttsAnalyser);
      const startAt = Math.max(ctx.currentTime + 0.02, nextPlayAt);
      segSources.add(src);
      activeStreamSources.add(src);
      src.onended = () => {
        try { src.disconnect(); } catch { /* ignore */ }
        segSources.delete(src);
        activeStreamSources.delete(src);
        maybeFinish();
      };
      src.start(startAt);
      nextPlayAt = startAt + audioBuf.duration;
      return true;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (myAbort.signal.aborted || voxAbort !== myAbort) {
          abortSeg();
          return 'stopped';
        }
        if (done) break;
        if (!value?.byteLength) continue;
        let bytes = value;
        if (carryByte !== null) {
          const merged = new Uint8Array(1 + value.byteLength);
          merged[0] = carryByte;
          merged.set(value, 1);
          bytes = merged;
          carryByte = null;
        }
        if (bytes.byteLength % 2 === 1) {
          carryByte = bytes[bytes.byteLength - 1];
          bytes = bytes.subarray(0, bytes.byteLength - 1);
        }
        if (!bytes.byteLength) continue;
        pendingChunks.push(bytes);
        pendingBytes += bytes.byteLength;
        if (!(await flushPending(false))) return 'fallback';
      }
      if (!(await flushPending(true))) return 'fallback';
      streamDone = true;
      maybeFinish();
      return await playDone;
    } catch (err) {
      abortSeg();
      if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
      throw err;
    } finally {
      myAbort.signal.removeEventListener('abort', abortSeg);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  async function playWavBlob(blob, cleanText, category, myAbort, segIdx = 0, segTotal = 1) {
    voxObjectUrl = URL.createObjectURL(blob);
    voxAudio = new Audio(voxObjectUrl);
    const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
    if (sinkId) void applySinkIdToTarget(voxAudio, sinkId);
    const hasWebAudioViz = await attachVoxSpectrum(voxAudio);
    if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';

    return new Promise((resolve) => {
      const baseProg = segIdx / segTotal;
      const spanProg = 1 / segTotal;
      let synthStep = 0;
      voxAudio.addEventListener('timeupdate', () => {
        if (!voxAudio || voxAbort !== myAbort) return;
        const dur = Number.isFinite(voxAudio.duration) && voxAudio.duration > 0 ? voxAudio.duration : 0;
        const localP = dur > 0 ? Math.min(1, voxAudio.currentTime / dur) : 0.5;
        currentVoxProgress = Math.min(1, baseProg + localP * spanProg);
        if (!hasWebAudioViz) {
          synthStep += 1;
          pushSyntheticSpectrum(synthStep, 'vox');
        }
        onCaption?.({ text: cleanText, progress: currentVoxProgress, category });
        renderSlot();
      });
      voxAudio.addEventListener('ended', () => resolve('ended'), { once: true });
      voxAudio.addEventListener('error', () => resolve('error'), { once: true });
      voxAudio.play().catch(() => resolve('autoplay_blocked'));
    });
  }

  async function speakSegments(rawSegs, opts = {}) {
    if (destroyed) return 'stopped';
    if (meetingMuted) {
      if (opts.explicit) {
        setMeetingMute(false);
      } else {
        return 'muted';
      }
    }
    const category = opts.category || 'reply';
    const speed = opts.speed !== undefined ? clampSpeechSpeed(opts.speed) : readSpeechSpeed();
    const roomAmount = opts.room_amount !== undefined ? clampSpeechRoom(opts.room_amount) : readSpeechRoom();
    const isLive = api?.getMode?.() === 'live';
    let useStream = isLive && typeof api?.speakStream === 'function';
    const rawParts = rawSegs.flatMap((s) => splitSpeechSentences(typeof s === 'string' ? s : (s?.spoken || s?.text || ''), 120, category));
    if (!rawParts.length) return 'empty';
    const segs = [];
    if (useStream) {
      for (const p of rawParts) {
        if (segs.length && segs[segs.length - 1].length + p.length <= 480) {
          segs[segs.length - 1] += p;
        } else {
          segs.push(p);
        }
      }
    } else {
      segs.push(...rawParts);
    }
    if (opts.optional && !autoSpeak) return 'disabled';

    stopSpeak({ restoreMedia: false });

    if (mediaEl && !mediaEl.paused) {
      mediaPausedByVox = true;
      mediaEl.pause();
    }

    const fullText = segs.join('');
    const reqOpts = { ...opts, category, speed, room_amount: roomAmount };
    speaking = true;
    currentVoxText = fullText;
    currentVoxProgress = 0;
    voxAbort = new AbortController();
    const myAbort = voxAbort;
    emitPhase('speaking');
    onCaption?.({ text: fullText, progress: 0, category });
    renderSlot();

    const finishSuccess = () => {
      if (myAbort.signal.aborted || voxAbort !== myAbort) return;
      currentVoxProgress = 1;
      onCaption?.({ text: fullText, progress: 1, category });
      stopSpeak({ restoreMedia: true });
    };

    const runCaptionSweep = () => {
      const totalSteps = Math.max(4, Math.min(24, Math.ceil(fullText.length / 8)));
      let step = 0;
      voxSimTimer = setInterval(() => {
        if (myAbort.signal.aborted || voxAbort !== myAbort) return;
        step += 1;
        currentVoxProgress = Math.min(1, step / totalSteps);
        pushSyntheticSpectrum(step, 'vox');
        onCaption?.({ text: fullText, progress: currentVoxProgress, category });
        renderSlot();
        if (step >= totalSteps) finishSuccess();
      }, 250);
    };

    try {
      for (let i = 0; i < segs.length; i += 1) {
        if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
        const seg = segs[i];

        if (useStream) {
          let streamRes = 'fallback';
          try {
            streamRes = await playStreamedSegment(seg, fullText, reqOpts, myAbort, i, segs.length);
          } catch (err) {
            if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
            logEvent(`VOX stream fallback: ${err?.message || 'error'}`, 'warn', 'VOX');
            streamRes = 'fallback';
          }
          if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
          if (streamRes === 'ended') {
            currentVoxProgress = Math.min(1, (i + 1) / segs.length);
            onCaption?.({ text: fullText, progress: currentVoxProgress, category });
            renderSlot();
            continue;
          }
          useStream = false;
        }

        if (typeof api?.speakText !== 'function') {
          runCaptionSweep();
          return 'simulated';
        }
        const wavPieces = splitLongPiece(seg, 180);
        let res = 'ended';
        for (const piece of wavPieces) {
          const blob = await api.speakText(piece, { ...reqOpts, signal: myAbort.signal });
          if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
          if (!(blob instanceof Blob) || blob.size <= 0) {
            runCaptionSweep();
            return 'simulated';
          }
          res = await playWavBlob(blob, fullText, category, myAbort, i, segs.length);
          if (myAbort.signal.aborted || voxAbort !== myAbort) return 'stopped';
          if (voxObjectUrl) {
            try { URL.revokeObjectURL(voxObjectUrl); } catch { /* ignore */ }
            voxObjectUrl = '';
          }
          if (res !== 'ended') break;
        }
        if (res === 'autoplay_blocked') {
          cleanupVoxResources();
          voxAbort = myAbort;
          runCaptionSweep();
          return 'simulated';
        }
        if (res === 'error') {
          logEvent('VOX audio decode error', 'warn', 'VOX');
          stopSpeak({ restoreMedia: true });
          return 'error';
        }
      }

      finishSuccess();
      return 'playing';
    } catch (err) {
      if (myAbort.signal.aborted) return 'stopped';
      logEvent(`VOX speak failed: ${err?.message || 'error'}`, 'warn', 'VOX');
      stopSpeak({ restoreMedia: true });
      return 'error';
    }
  }

  async function speak(text, opts = {}) {
    return speakSegments([text], opts);
  }

  async function speakBatch(textOrSegments, opts = {}) {
    const list = Array.isArray(textOrSegments) ? textOrSegments : [textOrSegments];
    return speakSegments(list, opts);
  }

  /* ── 4. 16 kHz Mono PCM WAV Mic Capture (100% release guarantee) ── */
  function releaseMicHardware() {
    cancelAnimationFrame(micRaf);
    micRaf = 0;
    if (micProcessor) {
      try { micProcessor.onaudioprocess = null; } catch { /* ignore */ }
      if (micProcessor.port) micProcessor.port.onmessage = null;
      try { micProcessor.disconnect(); } catch { /* ignore */ }
      micProcessor = null;
    }
    if (micSource) {
      try { micSource.disconnect(); } catch { /* ignore */ }
      micSource = null;
    }
    if (micAnalyser) {
      try { micAnalyser.disconnect(); } catch { /* ignore */ }
      micAnalyser = null;
    }
    if (micSilentGain) {
      try { micSilentGain.disconnect(); } catch { /* ignore */ }
      micSilentGain = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((tr) => {
        try { tr.stop(); } catch { /* ignore */ }
      });
      micStream = null;
    }
    if (micCtx) {
      const ctxToClose = micCtx;
      micCtx = null;
      if (ctxToClose.state !== 'closed') ctxToClose.close().catch(() => {});
    }
    specLevels.fill(0);
    drawSpectrum(specLevels, 'idle');
    startIdleCarrier();
  }

  async function stopMic({ transcribe = false } = {}) {
    if (micOpening) micAbortPending = true;
    const wasActive = micActive;
    const chunks = micChunks;
    const sampleRate = micCtx?.sampleRate || 48000;
    micChunks = [];
    micActive = false;
    micOpening = false;

    releaseMicHardware();
    if (wasActive) emitPhase('standby');
    renderSlot();
  startIdleCarrier();

    if (transcribe && chunks.length && typeof api?.transcribeWav === 'function') {
      const wavBlob = encodePcmWav(chunks, sampleRate);
      try {
        logEvent('Uploading 16kHz WAV for transcription…', 'info', 'ASR');
        const res = await api.transcribeWav(wavBlob);
        if (res?.voiceprint_rejected) {
          onToast?.('声纹门禁未通过，已忽略非授权语音。', 'signal');
          return;
        }
        const text = stripEmoTags(res?.text || '');
        if (text) {
          logEvent(`Transcript: ${text.slice(0, 40)}`, 'ok', 'ASR');
          onTranscript?.(text);
        } else {
          logEvent('ASR returned empty text', 'warn', 'ASR');
        }
      } catch (err) {
        logEvent(`ASR error: ${err?.message || 'failed'}`, 'warn', 'ASR');
      }
    }
  }

  function pumpMicMeter() {
    if (!micActive || !micAnalyser || destroyed) return;
    if (!isFrozen && !reducedQuery.matches) {
      const timeBuf = new Float32Array(micAnalyser.fftSize);
      const freqBuf = new Uint8Array(micAnalyser.frequencyBinCount);
      micAnalyser.getFloatTimeDomainData(timeBuf);
      micAnalyser.getByteFrequencyData(freqBuf);
      let acc = 0;
      for (let i = 0; i < timeBuf.length; i += 1) acc += timeBuf[i] * timeBuf[i];
      const rms = Math.sqrt(acc / timeBuf.length);
      if (micSegEl) {
        const lit = Math.round(Math.min(1, rms * 6.5) * MIC_SEG_COUNT);
        segs(micSegEl, lit, MIC_SEG_COUNT);
      }
      pushAudioFrame({ freq: freqBuf, time: timeBuf, rms }, 'focus');
    }
    if (micTimeEl) {
      micTimeEl.textContent = fmtMmSs((performance.now() - micStartedAt) / 1000);
    }
    micRaf = requestAnimationFrame(pumpMicMeter);
  }

  async function toggleMic() {
    if (destroyed) return;
    if (micActive) {
      await stopMic({ transcribe: true });
      return;
    }
    if (micOpening) {
      micAbortPending = true;
      return;
    }
    if (speaking) stopSpeak({ restoreMedia: false });

    if (api?.getMode?.() === 'simulated' && !navigator.mediaDevices?.getUserMedia) {
      try {
        const res = await api.transcribeWav?.(new Blob());
        if (res?.text) onTranscript?.(stripEmoTags(res.text));
      } catch { /* ignore */ }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      logEvent('Microphone API unavailable in this browser context', 'warn', 'ASR');
      return;
    }

    micOpening = true;
    micAbortPending = false;
    renderSlot();
  startIdleCarrier();

    try {
      const preferredId = voiceDuplex?.getSelectedMicId?.() || '';
      const { stream, track, meta } = await openBestMicStream({ preferredId });
      if (micAbortPending || destroyed) {
        stream.getTracks().forEach((tr) => tr.stop());
        micOpening = false;
        renderSlot();
  startIdleCarrier();
        return;
      }

      micStream = stream;
      if (track) {
        logEvent(`Mic active: ${stripMicPrefix(meta.label || track.label) || 'Hardware Input'}`, 'info', 'ASR');
        track.addEventListener('ended', () => {
          if (micActive) void stopMic({ transcribe: false });
        }, { once: true });
      }

      const Ctx = window.AudioContext || window.webkitAudioContext;
      micCtx = new Ctx();
      if (micCtx.state === 'suspended') await micCtx.resume().catch(() => {});
      if (micAbortPending || destroyed) {
        releaseMicHardware();
        micOpening = false;
        renderSlot();
  startIdleCarrier();
        return;
      }

      micSource = micCtx.createMediaStreamSource(micStream);
      micAnalyser = micCtx.createAnalyser();
      micAnalyser.fftSize = 256;
      micSource.connect(micAnalyser);

      micChunks = [];
      micStartedAt = performance.now();
      const pushSamples = (arr) => {
        if (!micActive || !arr?.length) return;
        micChunks.push(new Float32Array(arr));
        if (micChunks.length > 900) micChunks.shift();
      };

      micSilentGain = micCtx.createGain();
      micSilentGain.gain.value = 0;

      if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          await micCtx.audioWorklet.addModule('/static/voice-capture.js');
          if (micAbortPending || destroyed || !micCtx) {
            releaseMicHardware();
            micOpening = false;
            renderSlot();
  startIdleCarrier();
            return;
          }
          const worklet = new AudioWorkletNode(micCtx, 'moss-voice-capture');
          worklet.port.onmessage = (ev) => {
            if (ev.data instanceof Float32Array) pushSamples(ev.data);
            else if (ev.data?.pcm instanceof Float32Array) pushSamples(ev.data.pcm);
          };
          micSource.connect(worklet);
          worklet.connect(micSilentGain);
          micSilentGain.connect(micCtx.destination);
          micProcessor = worklet;
        } catch {
          micProcessor = null;
        }
      }

      if (!micProcessor && typeof micCtx.createScriptProcessor === 'function') {
        const proc = micCtx.createScriptProcessor(2048, 1, 1);
        proc.onaudioprocess = (ev) => {
          pushSamples(ev.inputBuffer.getChannelData(0));
        };
        micSource.connect(proc);
        proc.connect(micSilentGain);
        micSilentGain.connect(micCtx.destination);
        micProcessor = proc;
      }

      micOpening = false;
      micActive = true;
      emitPhase('listening');
      renderSlot();
  startIdleCarrier();
      micRaf = requestAnimationFrame(pumpMicMeter);
    } catch (err) {
      micOpening = false;
      micActive = false;
      releaseMicHardware();
      emitPhase('standby');
      renderSlot();
  startIdleCarrier();
      logEvent(`Mic open failed: ${err?.message || 'denied'}`, 'warn', 'ASR');
    }
  }

  /* ── 5. Media Inline Controls + LRC + Spectrum + Sleep Timer + Bilibili Multi-P ── */
  function clearSleepTimer() {
    if (sleepTimerTick) {
      clearInterval(sleepTimerTick);
      sleepTimerTick = 0;
    }
    if (sleepFadeTimer) {
      clearInterval(sleepFadeTimer);
      sleepFadeTimer = 0;
    }
    sleepTimerEnd = 0;
  }

  function setSleepTimer(minutes) {
    clearSleepTimer();
    const mins = Math.max(0, Math.min(240, Number(minutes) || 0));
    if (mins <= 0) {
      renderSlot();
  startIdleCarrier();
      return;
    }
    sleepTimerEnd = Date.now() + mins * 60000;
    renderSlot();
  startIdleCarrier();
    sleepTimerTick = setInterval(() => {
      if (destroyed) { clearSleepTimer(); return; }
      if (sleepTimerEnd - Date.now() > 0) {
        renderSlot();
  startIdleCarrier();
        return;
      }
      clearInterval(sleepTimerTick);
      sleepTimerTick = 0;
      sleepTimerEnd = 0;
      const el = mediaEl;
      if (!el || el.paused) { renderSlot(); return; }
      const origVol = el.volume;
      let step = 0;
      sleepFadeTimer = setInterval(() => {
        step += 1;
        if (!mediaEl || mediaEl !== el) {
          clearInterval(sleepFadeTimer);
          sleepFadeTimer = 0;
          return;
        }
        el.volume = Math.max(0, origVol * (1 - step / 6));
        if (step >= 6) {
          clearInterval(sleepFadeTimer);
          sleepFadeTimer = 0;
          el.pause();
          el.volume = origVol;
          renderSlot();
  startIdleCarrier();
        }
      }, 200);
    }, 5000);
  }

  function releaseMediaAudioGraph() {
    cancelAnimationFrame(mediaVizRaf);
    mediaVizRaf = 0;
    if (mediaEl?._we2Source) {
      try { mediaEl._we2Source.disconnect(); } catch { /* ignore */ }
      mediaEl._we2Source = null;
    }
    if (mediaAnalyser) {
      try { mediaAnalyser.disconnect(); } catch { /* ignore */ }
      mediaAnalyser = null;
    }
    if (mediaAudioCtx) {
      const ctx = mediaAudioCtx;
      mediaAudioCtx = null;
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }
  }

  function releaseMediaEl() {
    cancelAnimationFrame(mediaVizRaf);
    mediaVizRaf = 0;
    if (mediaLrcAbort) {
      try { mediaLrcAbort.abort(); } catch { /* ignore */ }
      mediaLrcAbort = null;
    }
    if (mediaEl) {
      if (mediaEl._we2Source) {
        try { mediaEl._we2Source.disconnect(); } catch { /* ignore */ }
        mediaEl._we2Source = null;
      }
      mediaEl.pause();
      mediaEl.removeAttribute('src');
      try { mediaEl.load(); } catch { /* ignore */ }
      mediaEl = null;
    }
    mediaLrcLines = [];
    mediaLrcIndex = -1;
    mediaLrcCur = '';
    mediaLrcNxt = '';
    mediaStartedReported = false;
    mediaPlayId = '';
    specLevels.fill(0);
    drawSpectrum(specLevels, 'idle');
    startIdleCarrier();
  }

  function clearMedia() {
    clearSleepTimer();
    releaseMediaEl();
    activeMedia = null;
    mediaPausedByVox = false;
    mediaEmbedOpen = false;
    renderSlot();
  startIdleCarrier();
  }

  function pauseMedia() {
    if (mediaEl && !mediaEl.paused) {
      mediaEl.pause();
      renderSlot();
  startIdleCarrier();
      return true;
    }
    return false;
  }

  function reportMediaEvent(eventName, extra = {}) {
    const ctx = activeMedia?.turnContext;
    const sel = activeMedia?.selected;
    if (!ctx?.chat_id || !ctx?.turn_id || !sel?.media_id) return;
    const payload = {
      chat_id: ctx.chat_id,
      turn_id: ctx.turn_id,
      media_id: sel.media_id,
      event: eventName,
      ...(mediaPlayId ? { play_id: mediaPlayId } : {}),
      ...extra,
    };
    const sender = typeof api?.postMediaEvent === 'function'
      ? api.postMediaEvent(payload)
      : api?.postAction?.('media-event', payload);
    Promise.resolve(sender).catch(() => {});
  }

  function syncLrcDisplay(sec) {
    if (!mediaLrcLines.length) return;
    const found = findLrcLine(mediaLrcLines, sec);
    mediaLrcIndex = found.index;
    mediaLrcCur = found.line;
    mediaLrcNxt = found.nextLine;
    if (slotLrcEl && !slotLrcEl.hidden) {
      slotLrcCurEl.textContent = mediaLrcCur;
      slotLrcNxtEl.textContent = mediaLrcNxt;
    }
    notifyMediaSubscribers();
  }

  function attachMediaSpectrum(el, mediaSrc) {
    cancelAnimationFrame(mediaVizRaf);
    mediaVizRaf = 0;
    let sameOrigin = false;
    try {
      sameOrigin = mediaSrc.startsWith('blob:') || mediaSrc.startsWith('data:')
        || new URL(mediaSrc, location.href).origin === location.origin;
    } catch { sameOrigin = false; }

    const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
    if (!sameOrigin) {
      if (sinkId) void applySinkIdToTarget(el, sinkId);
      return;
    }

    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!mediaAudioCtx || mediaAudioCtx.state === 'closed') {
        mediaAudioCtx = new Ctx();
        mediaAnalyser = mediaAudioCtx.createAnalyser();
        mediaAnalyser.fftSize = 256;
        mediaAnalyser.connect(mediaAudioCtx.destination);
        if (sinkId) void applySinkIdToTarget(mediaAudioCtx, sinkId);
      }
      if (mediaAudioCtx.state === 'suspended') void mediaAudioCtx.resume().catch(() => {});
      if (!el._we2Source) {
        el._we2Source = mediaAudioCtx.createMediaElementSource(el);
        el._we2Source.connect(mediaAnalyser);
      }
      const freq = new Uint8Array(mediaAnalyser.frequencyBinCount);
      const pump = () => {
        if (mediaEl !== el || el.paused || el.ended || destroyed) {
          mediaVizRaf = 0;
          specLevels.fill(0);
          drawSpectrum(specLevels, 'idle');
    startIdleCarrier();
          return;
        }
        if (!isFrozen && !document.hidden) {
          mediaAnalyser.getByteFrequencyData(freq);
          pushAudioFrame({ freq }, 'media');
        }
        mediaVizRaf = requestAnimationFrame(pump);
      };
      pump();
    } catch {
      if (sinkId) void applySinkIdToTarget(el, sinkId);
    }
  }

  function mountSelectedTrack({ autoplay = false } = {}) {
    releaseMediaEl();
    if (!activeMedia) return;
    const sel = activeMedia.selected;
    const bvid = resolveBvid(sel);
    const biliSrc = bvid
      ? buildBilibiliSrc(bvid, { autoplay: Boolean(autoplay), page: Number(sel?.page || 1), startS: Number(sel?.start_s || 0) })
      : '';
    activeMedia.isBili = Boolean(biliSrc);
    activeMedia.bvid = bvid;
    activeMedia.biliSrc = biliSrc;
    activeMedia.biliPage = Number(sel?.page || 1);
    activeMedia.biliStartS = Number(sel?.start_s || 0);
    activeMedia.biliPages = Array.isArray(sel?.pages) ? sel.pages : [];

    if (activeMedia.isBili) {
      mediaEmbedOpen = Boolean(autoplay);
      if (bvid && !activeMedia.biliPages.length && typeof api?.getBilibiliPages === 'function') {
        api.getBilibiliPages(bvid).then((res) => {
          if (!destroyed && activeMedia?.bvid === bvid && Array.isArray(res?.pages) && res.pages.length > 1) {
            activeMedia.biliPages = res.pages;
            renderSlot();
  startIdleCarrier();
          }
        }).catch(() => {});
      }
      renderSlot();
  startIdleCarrier();
      return;
    }

    const src = resolveMediaUrl(sel);
    if (!src) {
      renderSlot();
  startIdleCarrier();
      return;
    }

    const audio = new Audio(src);
    audio.preload = 'metadata';
    audio.playbackRate = SPEEDS[mediaSpeedIdx] || 1;
    const sinkId = voiceDuplex?.getSelectedSpeakerId?.() ?? readSpeakerId();
    if (sinkId) void applySinkIdToTarget(audio, sinkId);

    mediaPlayId = makePlayId();
    mediaStartedReported = false;

    audio.addEventListener('timeupdate', () => {
      if (mediaEl !== audio) return;
      syncLrcDisplay(audio.currentTime);
      renderSlot();
  startIdleCarrier();
    });
    audio.addEventListener('play', () => {
      if (mediaEl !== audio) return;
      attachMediaSpectrum(audio, src);
      renderSlot();
  startIdleCarrier();
    });
    audio.addEventListener('playing', (ev) => {
      if (mediaEl !== audio || audio.paused) return;
      if (!mediaStartedReported) {
        mediaStartedReported = true;
        const startedAtUs = Math.round((performance.timeOrigin + ev.timeStamp) * 1000);
        reportMediaEvent('started', { started_at_us: startedAtUs });
      }
      renderSlot();
  startIdleCarrier();
    });
    audio.addEventListener('pause', () => {
      if (mediaEl !== audio) return;
      cancelAnimationFrame(mediaVizRaf);
      mediaVizRaf = 0;
      renderSlot();
  startIdleCarrier();
    });
    audio.addEventListener('ended', () => {
      if (mediaEl !== audio) return;
      reportMediaEvent('ended');
      if (activeMedia && activeMedia.selIdx < activeMedia.items.length - 1) {
        stepMedia(1);
      } else {
        renderSlot();
  startIdleCarrier();
      }
    });
    audio.addEventListener('error', () => {
      if (mediaEl !== audio) return;
      if (audio.error?.code !== 1) {
        reportMediaEvent('failed', { reason: 'media_error' });
        logEvent(`Media playback failed: ${sel?.title || src}`, 'warn', 'MEDIA');
      }
      renderSlot();
  startIdleCarrier();
    });

    if (sel?.media_id && typeof api?.getMediaLyrics === 'function') {
      mediaLrcAbort = new AbortController();
      api.getMediaLyrics(sel.media_id, {
        title: sel.title || '',
        artist: sel.artist || '',
        signal: mediaLrcAbort.signal,
      }).then((res) => {
        if (destroyed || mediaEl !== audio || !res?.lines?.length) return;
        mediaLrcLines = parseLrc(res.lines);
        if (mediaLrcLines.length) {
          syncLrcDisplay(audio.currentTime || 0);
          renderSlot();
  startIdleCarrier();
        }
      }).catch(() => {});
    }

    mediaEl = audio;
    if (autoplay && !speaking && !meetingMuted) {
      audio.play().catch(() => {});
    }
    renderSlot();
  startIdleCarrier();
  }

  function toggleMediaPlay() {
    if (!mediaEl || activeMedia?.isBili) return;
    if (meetingMuted) {
      onToast?.('当前处于静音状态，请先解除静音再播放媒体。', 'signal');
      return;
    }
    if (speaking) stopSpeak({ restoreMedia: false });
    if (mediaEl.paused) mediaEl.play().catch(() => {});
    else mediaEl.pause();
    renderSlot();
  startIdleCarrier();
  }

  function stepMedia(delta) {
    if (!activeMedia?.items?.length) return;
    const nextIdx = activeMedia.selIdx + delta;
    if (nextIdx < 0 || nextIdx >= activeMedia.items.length) return;
    activeMedia.selIdx = nextIdx;
    activeMedia.selected = activeMedia.items[nextIdx];
    const ctx = activeMedia.turnContext;
    if (ctx?.chat_id && ctx?.turn_id && activeMedia.selected?.media_id) {
      api?.postAction?.('media-select', {
        chat_id: ctx.chat_id,
        turn_id: ctx.turn_id,
        media_id: activeMedia.selected.media_id,
      }).catch(() => {});
    }
    mountSelectedTrack({ autoplay: true });
  }

  function selectMediaIndex(idx) {
    if (!activeMedia?.items?.length) return;
    const clamped = Math.max(0, Math.min(activeMedia.items.length - 1, Math.floor(Number(idx) || 0)));
    activeMedia.selIdx = clamped;
    activeMedia.selected = activeMedia.items[clamped];
    const ctx = activeMedia.turnContext;
    if (ctx?.chat_id && ctx?.turn_id && activeMedia.selected?.media_id) {
      api?.postAction?.('media-select', {
        chat_id: ctx.chat_id,
        turn_id: ctx.turn_id,
        media_id: activeMedia.selected.media_id,
      }).catch(() => {});
    }
    mountSelectedTrack({ autoplay: true });
    notifyMediaSubscribers();
  }

  function seekMedia(seconds) {
    if (!mediaEl || activeMedia?.isBili) return;
    const target = Math.max(0, Number(seconds) || 0);
    const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
    mediaEl.currentTime = dur > 0 ? Math.min(dur, target) : target;
    syncLrcDisplay(mediaEl.currentTime);
    renderSlot();
    notifyMediaSubscribers();
  }

  function setMediaVolume(vol) {
    const v = Math.max(0, Math.min(1, Number(vol)));
    if (mediaEl && Number.isFinite(v)) mediaEl.volume = v;
    notifyMediaSubscribers();
  }

  function cycleMediaSpeed() {
    mediaSpeedIdx = (mediaSpeedIdx + 1) % SPEEDS.length;
    if (mediaEl) mediaEl.playbackRate = SPEEDS[mediaSpeedIdx];
    renderSlot();
    notifyMediaSubscribers();
    return SPEEDS[mediaSpeedIdx];
  }

  function cycleSleepTimer() {
    const remSleep = sleepTimerEnd ? Math.max(0, Math.ceil((sleepTimerEnd - Date.now()) / 60000)) : 0;
    const nextMin = SLEEP_STEPS.find((m) => m > remSleep) ?? 0;
    setSleepTimer(nextMin);
    notifyMediaSubscribers();
    return nextMin;
  }

  function setBiliOptions({ page, startS } = {}) {
    if (!activeMedia?.isBili || !activeMedia.bvid) return;
    if (page != null) activeMedia.biliPage = Math.max(1, Math.floor(Number(page) || 1));
    if (startS != null) activeMedia.biliStartS = Math.max(0, Math.floor(Number(startS) || 0));
    activeMedia.biliSrc = buildBilibiliSrc(activeMedia.bvid, {
      autoplay: true,
      page: activeMedia.biliPage || 1,
      startS: activeMedia.biliStartS || 0,
    });
    mediaEmbedOpen = true;
    renderSlot();
    notifyMediaSubscribers();
  }

  function setBayMediaVisible(vis) {
    const next = Boolean(vis);
    if (bayMediaVisible === next) return;
    bayMediaVisible = next;
    renderSlot();
  }

  function showMedia(media, turnContext = {}) {
    if (destroyed || !media) return;
    const items = Array.isArray(media.items) && media.items.length
      ? media.items
      : (media.selected ? [media.selected] : [media]);
    const selId = media.selected?.media_id || media.selected?.bvid || media.selected?.url;
    let selIdx = items.findIndex((it) => (it?.media_id && it.media_id === selId) || (it?.bvid && it.bvid === selId) || (it?.url && it.url === selId));
    if (selIdx < 0) selIdx = 0;
    const selected = media.selected || items[selIdx] || null;
    if (!selected) return;

    activeMedia = {
      title: media.title || selected.title || '550W MEDIA',
      items,
      selIdx,
      selected,
      turnContext,
      isBili: false,
      bvid: '',
      biliSrc: '',
      biliPage: 1,
      biliStartS: 0,
      biliPages: [],
    };
    mountSelectedTrack({ autoplay: Boolean(media.autoplay && !speaking && !meetingMuted) });
  }

  function setAutoSpeak(on) {
    autoSpeak = Boolean(on);
    try { localStorage.setItem(AUTOSPEAK_KEY, autoSpeak ? 'on' : 'off'); } catch { /* ignore */ }
    renderSlot();
  startIdleCarrier();
  }

  function setMeetingMute(on) {
    meetingMuted = Boolean(on);
    if (voiceDuplex?.isMeetingMuted?.() !== meetingMuted) {
      voiceDuplex?.setMeetingMute?.(meetingMuted);
    }
    if (meetingMuted) {
      stopSpeak({ restoreMedia: false });
      pauseMedia();
    }
    renderSlot();
  startIdleCarrier();
    return meetingMuted;
  }

  function setFrozen(on) {
    isFrozen = Boolean(on);
    if (slotEl) slotEl.dataset.frozen = isFrozen ? 'true' : 'false';
    if (isFrozen) {
      stopIdleCarrier();
      stopSparkTicker();
      specLevels.fill(0);
      drawSpectrum(specLevels, 'ueg');
      drawSparkline(sparkPhase);
    } else {
      startIdleCarrier();
      startSparkTicker();
    }
  }

  async function setMediaSink(sinkId = readSpeakerId()) {
    const id = String(sinkId || '').trim();
    if (mediaAudioCtx && mediaAudioCtx.state !== 'closed') {
      await applySinkIdToTarget(mediaAudioCtx, id);
    }
    if (ttsAudioCtx && ttsAudioCtx.state !== 'closed') {
      await applySinkIdToTarget(ttsAudioCtx, id);
    }
    if (mediaEl) {
      await applySinkIdToTarget(mediaEl, id);
    }
    if (voxAudio) {
      await applySinkIdToTarget(voxAudio, id);
    }
  }

  const onFreezeEvent = (ev) => setFrozen(Boolean(ev.detail));
  const onSpeakerChanged = (ev) => {
    void setMediaSink(String(ev?.detail?.deviceId ?? readSpeakerId() ?? '').trim());
  };
  const onMeetingMuteEvent = (ev) => {
    const next = Boolean(ev?.detail?.muted);
    if (next !== meetingMuted) {
      meetingMuted = next;
      if (meetingMuted) {
        stopSpeak({ restoreMedia: false });
        pauseMedia();
      }
      renderSlot();
  startIdleCarrier();
    }
  };
  const onPageHide = () => {
    stopIdleCarrier();
    stopSparkTicker();
    clearSleepTimer();
    stopSpeak({ restoreMedia: false });
    releaseMicHardware();
    releaseMediaEl();
    releaseMediaAudioGraph();
    releaseTtsAudioGraph();
  };

  const onUserGestureUnlock = () => {
    if (ttsAudioCtx && ttsAudioCtx.state === 'suspended') {
      void ttsAudioCtx.resume().catch(() => {});
    }
  };
  doc.documentElement.addEventListener('we2:freeze', onFreezeEvent);
  window.addEventListener('moss-speaker-changed', onSpeakerChanged);
  window.addEventListener('moss-meeting-mute-changed', onMeetingMuteEvent);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pointerdown', onUserGestureUnlock, { passive: true });
  window.addEventListener('keydown', onUserGestureUnlock, { passive: true });
  renderSlot();
  startIdleCarrier();

  return {
    updateDevice,
    updateGeoWeather,
    refreshLocale() {
      lastGeoSig = '';
      if (currentGeo || currentWeather) updateGeoWeather(currentGeo, currentWeather);
      renderSlot();
    },
    prepareOutput,
    speak,
    speakBatch,
    stopSpeak: () => stopSpeak({ restoreMedia: true }),
    stopSpeech: () => stopSpeak({ restoreMedia: true }),
    isSpeaking: () => speaking,
    isMicActive: () => micActive || micOpening,
    showMedia,
    clearMedia,
    pauseMedia,
    toggleMediaPlay,
    stepMedia,
    selectMediaIndex,
    seekMedia,
    setMediaVolume,
    cycleMediaSpeed,
    cycleSleepTimer,
    setBiliOptions,
    setBayMediaVisible,
    getMediaSnapshot,
    subscribeMedia(fn) {
      if (typeof fn !== 'function') return () => {};
      mediaSubscribers.add(fn);
      return () => mediaSubscribers.delete(fn);
    },
    setSleepTimer,
    toggleMic,
    setAutoSpeak,
    getAutoSpeak: () => autoSpeak,
    getSpeechSpeed: readSpeechSpeed,
    setSpeechSpeed(nextSpeed) {
      const clamped = clampSpeechSpeed(nextSpeed);
      try { localStorage.setItem(SPEECH_SPEED_KEY, String(clamped)); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('moss-speech-speed-changed', { detail: { speed: clamped } }));
      return clamped;
    },
    setMeetingMute,
    setMediaSink,
    pushAudioFrame,
    setFrozen,
    getMediaState: () => ({
      active: Boolean(activeMedia),
      playing: Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended),
      title: activeMedia?.selected?.title || activeMedia?.title || '',
      bili: Boolean(activeMedia?.isBili),
    }),
    destroy() {
      destroyed = true;
      onPageHide();
      doc.documentElement.removeEventListener('we2:freeze', onFreezeEvent);
      window.removeEventListener('moss-speaker-changed', onSpeakerChanged);
      window.removeEventListener('moss-meeting-mute-changed', onMeetingMuteEvent);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pointerdown', onUserGestureUnlock);
      window.removeEventListener('keydown', onUserGestureUnlock);
      deviceRoot?.replaceChildren();
      voxRoot?.replaceChildren();
    },
  };
}
