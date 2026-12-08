/**
 * MOSS 550W Shared Headless Speech, Emotion Markup, LRC & PCM WAV Utilities.
 *
 * Single source of truth consumed by WE1 (fui/public/js/*), WE2 (fui-we2/js/*),
 * and Mobile PWA. Strictly zero DOM queries and zero circular dependencies.
 */

export const SPEECH_ROOM_KEY = 'moss.speech.space.percent';
export const SPEECH_SPACE_KEY = SPEECH_ROOM_KEY;
export const LEGACY_SPATIAL_KEY = 'moss-fui.voice-spatial';
export const SPEECH_SPEED_KEY = 'moss.speech.speed';
export const SPEAKER_KEY = 'moss-fui.speaker';
export const AUTOSPEAK_KEY = 'moss-fui.tts';
export const LEGACY_AUTOSPEAK_KEYS = Object.freeze(['moss.we2.autospeak', 'moss.voice.enabled']);
export const DEFAULT_SPEECH_SPEED = 1.0;
export const DEFAULT_SPEECH_ROOM = 100;

export const EMOTION_IDS = Object.freeze([
  'calm', 'focused', 'analytical', 'whisper',
  'warm', 'empathetic', 'encouraging', 'proud',
  'happy', 'amused', 'playful', 'sarcastic',
  'curious', 'surprised', 'awe',
  'somber', 'alert', 'urgent',
]);

const CODE_SPLIT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
const PREFIXED_EMO_RE = /\[(?:emo|emotion)\s*[:=]\s*[A-Za-z0-9_-]{1,24}\s*\](?!\s*[\(\[])/gi;
const BARE_EMO_RE = new RegExp(`\\[(?:${EMOTION_IDS.join('|')})\\](?!\\s*[\\(\\[])`, 'gi');
const PARTIAL_EMO_TAIL_RE = /\[(?:emo|emotion)\s*[:=][A-Za-z0-9_-]{0,24}$/i;

/**
 * Strip inline [emo:*] / [emotion:*] and bare canonical emotion tags outside code spans
 * and Markdown links. When `streaming` is true, also trims an incomplete trailing `[emo:...`.
 */
export function stripEmoTags(text, { streaming = false } = {}) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const parts = raw.split(CODE_SPLIT_RE);
  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i]
      .replace(PREFIXED_EMO_RE, '')
      .replace(BARE_EMO_RE, '')
      .replace(/[ \t]{2,}/g, ' ');
    if (streaming && i === parts.length - 1) {
      seg = seg.replace(PARTIAL_EMO_TAIL_RE, '');
    }
    parts[i] = seg;
  }
  return parts.join('').replace(/^[ \t]+/gm, '').trim();
}

export function clampSpeechSpeed(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SPEECH_SPEED;
  return Math.max(0.85, Math.min(1.25, Math.round(n * 20) / 20));
}

export function readSpeechSpeed() {
  try {
    const raw = localStorage.getItem(SPEECH_SPEED_KEY);
    return raw === null || raw === '' ? DEFAULT_SPEECH_SPEED : clampSpeechSpeed(raw);
  } catch {
    return DEFAULT_SPEECH_SPEED;
  }
}

export function writeSpeechSpeed(value) {
  const clamped = clampSpeechSpeed(value);
  try { localStorage.setItem(SPEECH_SPEED_KEY, String(clamped)); } catch { /* ignore */ }
  return clamped;
}

export function clampSpeechRoom(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SPEECH_ROOM;
  return Math.max(0, Math.min(150, Math.round(n / 5) * 5));
}

export function readSpeechRoom() {
  try {
    const raw = localStorage.getItem(SPEECH_SPACE_KEY) ?? localStorage.getItem(LEGACY_SPATIAL_KEY);
    return raw === null || raw === '' ? DEFAULT_SPEECH_ROOM : clampSpeechRoom(raw);
  } catch {
    return DEFAULT_SPEECH_ROOM;
  }
}

export function readSpeakerId() {
  try { return String(localStorage.getItem(SPEAKER_KEY) || '').trim(); } catch { return ''; }
}

export function readAutoSpeak(defaultOn = true) {
  try {
    const primary = localStorage.getItem(AUTOSPEAK_KEY);
    if (primary === 'on' || primary === 'off') return primary === 'on';
    for (const k of LEGACY_AUTOSPEAK_KEYS) {
      const val = localStorage.getItem(k);
      if (val === 'on' || val === 'off') return val === 'on';
    }
  } catch { /* ignore */ }
  return Boolean(defaultOn);
}

export function writeAutoSpeak(on) {
  const val = on ? 'on' : 'off';
  try {
    localStorage.setItem(AUTOSPEAK_KEY, val);
    for (const k of LEGACY_AUTOSPEAK_KEYS) localStorage.setItem(k, val);
  } catch { /* ignore */ }
  return Boolean(on);
}

/** Resolve unified TTS `{ emotion, category }` from a completed turn snapshot. */
export function resolveTurnSpeakOpts(turn) {
  if (!turn || typeof turn !== 'object') return { emotion: '', category: 'reply' };
  const emotion = typeof turn.emotion === 'object'
    ? String(turn.emotion?.id || '')
    : String(turn.emotion || '');
  const category = String(turn.narration?.category || turn.emotion?.voice_category || 'reply');
  return { emotion, category };
}

/** Format seconds into zero-padded MM:SS. */
export function formatMmSs(sec) {
  if (!Number.isFinite(Number(sec))) return '00:00';
  const s = Math.max(0, Math.floor(Number(sec)));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Parse raw LRC string or normalized array into sorted [{ time, text }]. */
export function parseLrc(raw, { keepEmpty = false } = {}) {
  if (Array.isArray(raw)) {
    const mapped = raw
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        time: Number.isFinite(Number(item.time)) ? Number(item.time) : (Number(item.time_s) || 0),
        text: String(item.text ?? '').trim(),
      }));
    return (keepEmpty ? mapped : mapped.filter((item) => item.text))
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
    if (!keepEmpty && !text) continue;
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
