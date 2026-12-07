/**
 * Pure audio encoding, speech segmentation, silence trimming, caption timing,
 * and OmniVoice HTTP/warm-lease helpers extracted from voice.js.
 *
 * Strictly zero DOM queries and zero circular dependencies.
 */
import {
  conversationSpeech, explicitRecitation, expressiveText, isVerseCategory, speechSegments,
} from '/static/speech-delivery.js?v=v5-erhua';
import { safeUuid } from './safe-web.js';

export const SPEECH_ROOM_KEY = 'moss.speech.space.percent';
export const SPEECH_SPEED_KEY = 'moss.speech.speed';
export const DEFAULT_SPEECH_SPEED = 1.05;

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

export function encodePcmWav(chunks, sampleRate) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    samples.set(c, offset);
    offset += c.length;
  }
  const targetRate = 16000;
  const count = Math.floor((total * targetRate) / sampleRate);
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const writeStr = (pos, s) => { for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i)); };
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

  for (let i = 0; i < count; i++) {
    const a = Math.floor((i * sampleRate) / targetRate);
    const b = Math.min(total, Math.max(a + 1, Math.floor(((i + 1) * sampleRate) / targetRate)));
    let acc = 0;
    for (let j = a; j < b; j++) acc += samples[j];
    const v = Math.max(-1, Math.min(1, acc / (b - a)));
    view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export function splitInlineCues(text) {
  const cues = [];
  const regex = /\[pause(?:\s+(\d+(?:\.\d+)?)(ms|s))?\]/gi;
  let last = 0;
  for (const m of text.matchAll(regex)) {
    const before = text.slice(last, m.index).trim();
    if (before) cues.push({ text: before });
    const num = m[1] ? Number(m[1]) : 350;
    const ms = m[2]?.toLowerCase() === 's' ? num * 1000 : num;
    cues.push({ pause_ms: Math.min(4000, Math.max(50, ms)) });
    last = m.index + m[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail) cues.push({ text: tail });
  return cues;
}

export function playbackPlan(text, category, narration) {
  const cues = narration || (/\[pause(?:\s+\d+(?:\.\d+)?(?:ms|s))?\]/i.test(text) ? splitInlineCues(text) : null);
  if (!cues) return { sentences: speechSegments(text, category), finalPause: 0 };
  const sentences = [];
  let pause = 0;
  for (const cue of cues) {
    if (cue.pause_ms) {
      pause += cue.pause_ms;
      continue;
    }
    const spoken = speechSegments(cue.text || '', category);
    if (!spoken.length) continue;
    spoken[0].pauseBefore = pause;
    pause = 0;
    sentences.push(...spoken);
  }
  return { sentences, finalPause: pause };
}

export function waitForPause(ms, signal) {
  return new Promise((resolve) => {
    let timer;
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    if (signal.aborted) finish();
    else {
      signal.addEventListener('abort', finish, { once: true });
      timer = setTimeout(finish, ms);
    }
  });
}

export function leadingReplySilence(audio) {
  const rate = audio.sampleRate;
  let silentFrames = Math.min(audio.length, Math.floor(rate * 0.12));
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const pcm = audio.getChannelData(channel);
    for (let frame = 0; frame < silentFrames; frame++) {
      if (pcm[frame] === 0) continue;
      silentFrames = frame;
      break;
    }
  }
  // Retain 12 ms exact silence for the 4 ms gain attack ramp.
  const skipped = silentFrames - Math.ceil(rate * 0.012);
  return skipped >= rate * 0.02 ? skipped / rate : 0;
}

export function quietEdges(audio) {
  const rate = audio.sampleRate;
  const win = Math.max(1, Math.round(rate * 0.01));
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const blocks = Math.ceil(audio.length / win);
  const blockRms = new Float32Array(blocks);
  let peakRms = 0;
  for (let b = 0; b < blocks; b++) {
    const start = b * win;
    const end = Math.min(start + win, audio.length);
    const len = end - start;
    let maxRms = 0;
    for (const pcm of channels) {
      let power = 0;
      for (let i = start; i < end; i++) power += pcm[i] * pcm[i];
      const rms = Math.sqrt(power / len);
      if (rms > maxRms) maxRms = rms;
    }
    blockRms[b] = maxRms;
    if (maxRms > peakRms) peakRms = maxRms;
  }
  const rmsGate = Math.max(0.0012, peakRms * 0.03);
  function quiet(block) {
    return blockRms[block] < rmsGate;
  }
  let first = 0;
  let last = blocks - 1;
  while (first < blocks && quiet(first)) first++;
  while (last > first && quiet(last)) last--;
  if (first >= last) return { head: 0, tail: 0 };
  // Keep 35ms natural attack head and 95ms room decay tail so consecutive segments flow seamlessly.
  const head = Math.min(0.24, (first * win) / rate - 0.035);
  const tail = Math.min(0.45, (audio.length - (last + 1) * win) / rate - 0.095);
  return { head: head >= 0.02 ? head : 0, tail: tail >= 0.02 ? tail : 0 };
}

export function timedCaptions(text, category, audio, offset) {
  const boundaries = isVerseCategory(category)
    ? /(?:[，,。！？!?；;]+|\.(?=\s|$)|\r?\n+)[”’」』）)]*\s*/gu
    : /(?:[。！？!?；;]+|\.(?=\s|$)|\r?\n+)[”’」』）)]*\s*/gu;
  const parts = [];
  let cursor = 0;
  for (const end of text.matchAll(boundaries)) {
    const next = end.index + end[0].length;
    if (/[\p{L}\p{N}]/u.test(text.slice(cursor, next))) {
      parts.push(text.slice(cursor, next));
      cursor = next;
    }
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  if (parts.length < 2) return [{ at: 0, text }];

  const rate = audio.sampleRate;
  const pcm = audio.getChannelData(0).subarray(Math.round(offset * rate));
  const frame = Math.max(1, Math.round(rate * 0.02));
  const stride = Math.max(1, Math.floor(rate / 6000));
  const levels = [];
  for (let from = 0; from < pcm.length; from += frame) {
    const to = Math.min(from + frame, pcm.length);
    let power = 0;
    let count = 0;
    for (let i = from; i < to; i += stride) {
      power += pcm[i] * pcm[i];
      count++;
    }
    levels.push(Math.sqrt(power / count));
  }
  const ordered = [...levels].sort((a, b) => a - b);
  const gate = Math.max(0.0002, Math.min(0.014, ordered[Math.floor(ordered.length * 0.9)] * 0.10));
  const first = levels.findIndex((value) => value > gate);
  const last = levels.findLastIndex((value) => value > gate);
  if (first < 0 || first === last) return [{ at: 0, text }];
  const frameSeconds = frame / rate;
  const pauses = [];
  let voiced = first;
  for (let i = first + 1; i <= last; i++) {
    if (levels[i] <= gate) continue;
    const duration = (i - voiced - 1) * frameSeconds;
    if (duration >= 0.08) pauses.push({ mid: ((voiced + 1 + i) * frameSeconds) / 2, at: i * frameSeconds - 0.04 });
    voiced = i;
  }
  const weights = parts.map((part) => Math.max(1, [...part.replace(/[^\p{L}\p{N}]/gu, '')].length));
  const secondsPerUnit = ((last + 1 - first) * frameSeconds) / weights.reduce((sum, n) => sum + n, 0);
  let target = first * frameSeconds;
  let startAt = 0;
  let group = 0;
  const cues = [];
  for (let i = 0; i < parts.length - 1; i++) {
    target += weights[i] * secondsPerUnit;
    const radius = Math.min(1.5, 0.5 * Math.min(weights[i], weights[i + 1]) * secondsPerUnit);
    let distance = radius;
    let nearest;
    for (const pause of pauses) {
      const delta = Math.abs(pause.mid - target);
      if (pause.at > startAt && delta <= distance) {
        nearest = pause;
        distance = delta;
      }
    }
    if (!nearest) continue;
    cues.push({ at: startAt, text: parts.slice(group, i + 1).join('').trim() });
    startAt = nearest.at;
    group = i + 1;
  }
  cues.push({ at: startAt, text: parts.slice(group).join('').trim() });
  return cues;
}

export function prepareForReading(text) {
  const input = (text || '').trimStart();
  return explicitRecitation(input) ||
    /^(?:(?:请(?:你|您)?|帮我|麻烦(?:你|您)?)[\s，,]*)*(?:(?:朗读|朗诵|念|读出|读)(?:一下)?(?:(?:以下|下面)的?(?:这段)?|这段)(?:文字|内容|正文|话)?|把(?:(?:以下|下面)的?(?:这段)?|这段)(?:文字|内容|正文|话)?(?:朗读|朗诵|念|读)给我听)\s*[：:]\s*\S/u.test(input);
}

export function prepareForDeviceQuery(text) {
  const parts = (text || '').normalize('NFKC').split(/[,、;。!?\n]+/u).map((part) => part.trim()).filter(Boolean);
  const clock = /^(?:(?:现在|这会儿|此刻)(?:几点(?:钟)?(?:了|啦)?|的?时间)|(?:今天|今日)(?:是)?(?:几号|几月几[日号]|星期几|周几))[啊呀呢吗么]?$/u;
  const battery = /^(?:(?:我的?|这台)?(?:笔记本(?:电脑)?|电脑)的?)?(?:当前|现在|目前|这会儿)?(?:(?:(?:电池)?电量|电池状态)(?:还有多少|是多少|多少|多大)?|(?:还有|还剩|剩余|剩|有)?多少电(?:量)?|(?:有没有|是否)在充电)[啊呀呢吗么]?$/u;
  const volume = /^(?:(?:当前|现在|目前)的?)?(?:(?:本机|电脑|系统)(?:上|的)?|总)?(?:音量(?:是|有|为)?(?:多大|多少)|声音(?:有)?多大)[啊呀呢吗么]?$/u;
  return parts.length > 0 && parts.every((part) => {
    const query = part.replace(/^(?:(?:请你?|帮我|告诉我|顺便|查一下|看看|查看)\s*)+/u, '');
    return clock.test(query) || battery.test(query) || volume.test(query);
  });
}

export function validRoomAmount(amount) {
  return Number.isInteger(amount) && amount >= 0 && amount <= 150 && amount % 5 === 0;
}

export function computePcmRms(input) {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
  return Math.sqrt(sum / input.length);
}

export function stripWakePrefix(rawText, wakeEnabled) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  if (!wakeEnabled) return text;
  const wakeMatch = /^(?:你好[,，\s]*)?(?:莫斯|moss)[,，\s]*(.*)$/i.exec(text);
  return wakeMatch ? wakeMatch[1].trim() : '';
}

export function buildActiveMicInfo(track = null, meta = null, micDeviceId = '') {
  if (meta) {
    return {
      deviceId: meta.deviceId || '',
      label: track?.label || meta.label || '',
      tier: meta.tier || '',
      autoSelected: Boolean(meta.autoSelected),
      fallbackFromPreferred: Boolean(meta.fallbackFromPreferred),
    };
  }
  if (track) {
    return {
      deviceId: '',
      label: track.label || '',
      tier: '',
      autoSelected: !micDeviceId,
      fallbackFromPreferred: false,
    };
  }
  return null;
}

export function voiceBody(fields, space) {
  const speed = fields?.speed !== undefined ? clampSpeechSpeed(fields.speed) : readSpeechSpeed();
  const base = space === 100 ? { ...fields } : { ...fields, room_amount: space };
  return JSON.stringify({ ...base, speed });
}

export function requestVoiceStream(text, category, signal, space, emotion = undefined) {
  const body = { text, category };
  if (emotion) body.emotion = emotion;
  return fetch('/api/speak-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: voiceBody(body, space),
    signal,
  });
}

export function requestVoice(text, category, preferCached, signal, space, emotion = undefined, localMatchaTurn = undefined) {
  const body = preferCached === undefined ? { text, category } : { text, category, prefer_cached: preferCached };
  if (emotion) body.emotion = emotion;
  if (localMatchaTurn) body.local_matcha_turn = localMatchaTurn;
  return fetch('/api/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: voiceBody(body, space),
    signal,
  });
}

const VALID_VOICE_HEADERS = new Set(['OmniVoice', 'CPU-ONNX', 'StreamingLocal', 'CloudTTS']);

export async function fetchWavResponse(text, category, space, signal, preferCached = undefined, emotion = undefined) {
  const resp = await requestVoice(text, category, preferCached, signal, space, emotion);
  if (!resp.ok || resp.status === 204 ||
      !VALID_VOICE_HEADERS.has(resp.headers.get('X-MOSS-Voice')) ||
      !resp.headers.get('Content-Type')?.startsWith('audio/wav')) {
    await resp.body?.cancel();
    throw new Error('Speech backend did not return WAV audio');
  }
  return resp;
}

export async function fetchGreetingClips(sentences, space, signal) {
  const clips = [];
  for (const { spoken } of sentences) {
    if (signal?.aborted) return null;
    const resp = await fetchWavResponse(spoken, 'reply', space, signal);
    const clip = await resp.blob();
    const header = await clip.slice(0, 12).text();
    if (clip.size <= 44 || !header.startsWith('RIFF') || header.slice(8) !== 'WAVE') {
      throw new Error('The greeting clip is not WAV audio');
    }
    clips.push(clip);
  }
  return signal?.aborted ? null : clips;
}

export async function fetchSpeakBatch(parts, { category, space, signal, decodeAudioData, emotion = undefined }) {
  const payload = { category, texts: parts.map((p) => p.spoken) };
  if (emotion) payload.emotion = emotion;
  const resp = await fetch('/api/speak-batch', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: voiceBody(payload, space),
  });
  if ([404, 405, 503].includes(resp.status)) {
    if (signal.aborted) throw signal.reason;
    return { ok: false };
  }
  if (!resp.ok) throw new Error('MOSS 后续段落合成失败');
  try {
    const files = await resp.formData();
    const waves = parts.map((_, i) => files.get(String(i)));
    if (!waves.every((wav) => wav instanceof Blob && wav.size)) {
      if (signal.aborted) throw signal.reason;
      return { ok: false };
    }
    const decoded = await Promise.all(waves.map(async (wav, i) => ({
      audio: await decodeAudioData(await wav.arrayBuffer()),
      caption: parts[i].caption,
      shortCue: false,
    })));
    return {
      ok: true,
      decoded,
      batchAvailable: resp.headers.get('X-MOSS-Batch-Capable') === '1',
    };
  } catch {
    if (signal.aborted) throw signal.reason;
    return { ok: false };
  }
}

export function prefetchSlot(promise) {
  const slot = { ready: false };
  slot.done = promise.then(
    (value) => { slot.value = value; },
    (error) => { slot.error = error; },
  ).finally(() => { slot.ready = true; });
  return slot;
}

export function canBatchSentencePair(parts, playingSeconds) {
  return parts.length === 2 && playingSeconds >= 2.5 &&
    parts.every((p) => p.spoken.length <= 120) &&
    parts[0].spoken.length + parts[1].spoken.length <= 160;
}

const _EMO_IDS = new Set([
  'calm', 'focused', 'analytical', 'whisper',
  'warm', 'empathetic', 'encouraging', 'proud',
  'happy', 'amused', 'playful', 'sarcastic',
  'curious', 'surprised', 'awe',
  'somber', 'alert', 'urgent',
]);
const _EMO_ALIASES = {
  neutral: 'calm', idle: 'calm', thinking: 'analytical', gentle: 'warm',
  comfort: 'empathetic', empathy: 'empathetic', encourage: 'encouraging',
  cheerful: 'happy', joy: 'happy', deadpan: 'sarcastic', ironic: 'sarcastic',
  grieved: 'somber', solemn: 'somber', serious: 'alert', critical: 'urgent',
};
const _EMO_CODE_TO_ID = Object.fromEntries(
  [..._EMO_IDS].map((id, idx) => [`emo-${String(idx + 1).padStart(2, '0')}`, id]),
);
const _EMO_CODE_SPLIT = /(```[\s\S]*?```|`[^`\n]+`)/g;
const _EMO_PREFIXED_RE = /\[(?:emo|emotion)\s*[:=]\s*([A-Za-z0-9_-]{2,24})\s*\](?!\s*[\(\[])/gi;
const _EMO_BARE_RE = new RegExp(`\\[(${[..._EMO_IDS].join('|')})\\](?!\\s*[\\(\\[])`, 'gi');

function _normalizeEmotionTag(raw) {
  const token = String(raw || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!token) return null;
  if (_EMO_IDS.has(token)) return token;
  return _EMO_CODE_TO_ID[token] || _EMO_ALIASES[token] || null;
}

export function stripInlineEmotionMarkup(text, { streaming = false } = {}) {
  if (typeof text !== 'string' || !text.includes('[')) {
    return { text: typeof text === 'string' ? text : '', emotion: null };
  }
  const parts = text.split(_EMO_CODE_SPLIT);
  let tag = null;
  let changed = false;
  const out = parts.map((rawPart, idx) => {
    if (idx % 2 === 1) return rawPart;
    let part = rawPart;
    if (streaming && idx === parts.length - 1) {
      const opening = part.lastIndexOf('[');
      if (opening > part.lastIndexOf(']')) part = part.slice(0, opening);
    }
    const stripRe = (seg, rx) => seg.split('\n').map((line) => {
      let hit = false;
      const next = line.replace(rx, (full, token) => {
        const nid = _normalizeEmotionTag(token);
        if (!nid) return full;
        if (!tag) tag = nid;
        changed = true;
        hit = true;
        return '';
      });
      if (!hit) return next;
      const leadWs = line.length - line.replace(/^[ \t]+/, '').length;
      let cleaned = next.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([，。！？；：、,.!?;:])/g, '$1');
      if (leadWs === 0) cleaned = cleaned.replace(/^[ \t]+/, '');
      return cleaned.replace(/[ \t]+$/, '');
    }).join('\n');
    return stripRe(stripRe(part, _EMO_PREFIXED_RE), _EMO_BARE_RE);
  });
  if (!changed) return { text: streaming ? out.join('') : text, emotion: null };
  return { text: out.join('').trim(), emotion: tag };
}

export function selectLeadingSpeechCandidate(turn, reading) {
  let cleanPartial = turn.partial_reply || '';
  let explicitEmotion = turn.emotion?.id || turn.partial_emotion || null;
  if (!reading) {
    const parsed = stripInlineEmotionMarkup(cleanPartial, { streaming: true });
    cleanPartial = parsed.text;
    if (!explicitEmotion && parsed.emotion) explicitEmotion = parsed.emotion;
    if (!cleanPartial) return null;
  }
  const speechTurn = reading ? {
    ...turn, status: 'replied', local_overview: [reading],
  } : {
    ...turn, reply: cleanPartial,
    ...(explicitEmotion && !turn.emotion?.id ? { emotion: { id: explicitEmotion } } : {}),
  };
  const { category, text, expression, emotion } = conversationSpeech(speechTurn, []);
  if (category !== 'reply' && category !== 'warm') return null;
  if (reading && text === reading.reply) return null;
  const segments = speechSegments(reading ? text : cleanPartial, category);
  const closedParagraph = Boolean(reading) || /\r?\n[ \t]*\r?\n[ \t]*$/u.test(cleanPartial);
  let leading = segments[0];
  let sentenceLead = false;
  if (!closedParagraph && segments.length < 2 && !reading) {
    // Early sentence pre-synthesis: start OmniVoice as soon as sentence 1 closes (>= 8 chars)
    // while the LLM is still streaming, cutting spoken first-audio wait by ~1.0-2.0s.
    const raw = cleanPartial.trim();
    if (raw.length >= 8 && !/^\s*\d+[.、]/u.test(raw)) {
      const m = raw.match(/^([^。！？!?\n]{6,72}[。！？!?]["”’」』）】》]*)/u);
      if (m) {
        const firstSeg = speechSegments(m[1], category)[0];
        if (firstSeg && firstSeg.spoken.length >= 6) {
          leading = firstSeg;
          sentenceLead = true;
        }
      }
    }
  }
  if (!leading || (!closedParagraph && segments.length < 2 && !sentenceLead) ||
      !/[。！？!?；;.…]["”’」』）】》]*\s*$/u.test(leading.spoken)) return null;
  return { category, first: expressiveText(leading.spoken, expression, emotion), sentenceLead, emotion };
}

export function resolvePreparedLead(plannedSentences, prepared, {
  turnId, category, space, expression, emotion, narration, replaying, useGreetingCache,
}) {
  const sentences = [...plannedSentences];
  let firstSpoken = expressiveText(sentences[0].spoken, expression, emotion);
  // Pre-synthesis during `thinking` often runs before final emotion classification arrives;
  // reuse that freshly rendered WAV instead of discarding and re-rendering Sentence 1 from scratch.
  const sameEmotion = !prepared?.emotion || !emotion || prepared.emotion === emotion;
  const canReusePrepared = !narration && !replaying && !useGreetingCache && prepared?.id && prepared.id === turnId &&
    prepared.category === category && prepared.roomAmount === space && sameEmotion;
  const rawFirst = sentences[0].spoken;
  let lead = canReusePrepared && (prepared.first === firstSpoken || (!prepared.emotion && prepared.first === rawFirst))
    ? prepared : null;
  const matchTarget = firstSpoken.startsWith(prepared?.first || '\0') ? firstSpoken : rawFirst;
  if (!lead && canReusePrepared && prepared.sentenceLead && sentences.length === 1 && !expression &&
      matchTarget.startsWith(prepared.first) && matchTarget.length > prepared.first.length) {
    const tail = matchTarget.slice(prepared.first.length).trim();
    if (tail.length >= 2) {
      sentences.splice(0, 1,
        { ...sentences[0], spoken: prepared.first, caption: prepared.first },
        { spoken: tail, caption: tail, pauseBefore: 0 },
      );
      firstSpoken = prepared.first;
      lead = prepared;
    }
  }
  return { sentences, firstSpoken, lead };
}

export function createSessionWarmManager({
  initialStatus = 'idle',
  isVisitor,
  isEnabled,
  isLive,
  isHidden,
  isSpeechSessionWarm,
  getCurrentModelId,
  onStatusChange,
}) {
  let sessionLease = null;
  let sessionWarmStatus = initialStatus;
  let sessionWarmRetryAt = 0;
  let sessionWarmRenewAt = 0;

  function setStatus(next) {
    if (sessionWarmStatus === next) return;
    sessionWarmStatus = next;
    onStatusChange?.(next);
  }

  function release(nextStatus = isEnabled?.() ? 'idle' : 'off') {
    const lease = sessionLease;
    sessionLease = null;
    sessionWarmRenewAt = 0;
    if (lease && !isVisitor?.()) {
      void fetch('/api/prepare-speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: lease.key, release: true }),
        keepalive: true,
      }).catch(() => {});
    }
    setStatus(nextStatus);
  }

  function sync({ force = false } = {}) {
    if (isVisitor?.()) {
      release('off');
      return false;
    }
    if (!isEnabled?.()) {
      release('off');
      return false;
    }
    if (!isLive?.() || !isSpeechSessionWarm?.()) {
      release('idle');
      return false;
    }
    if (getCurrentModelId?.() === 'local') {
      release('local');
      return false;
    }
    if (isHidden?.()) {
      release('idle');
      return false;
    }
    const now = performance.now();
    if (sessionLease?.status === 'warming') return true;
    if (sessionLease?.status === 'ready') {
      if (force || now >= sessionWarmRenewAt) {
        sessionWarmRenewAt = now + 240000;
        const active = sessionLease;
        void fetch('/api/prepare-speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: active.key }),
        }).then((resp) => {
          if (sessionLease !== active) return;
          if (!resp.ok || resp.headers.get('X-MOSS-Session-Prepared') !== '1') {
            sessionLease = null;
            sessionWarmRetryAt = performance.now() + 30000;
            setStatus('refused');
          }
        }).catch(() => {});
      }
      return true;
    }
    if (!force && now < sessionWarmRetryAt) return false;
    const lease = { key: safeUuid().replaceAll('-', ''), status: 'warming' };
    sessionLease = lease;
    setStatus('warming');
    void fetch('/api/prepare-speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: lease.key }),
    }).then((resp) => {
      const preparedOk = resp.ok && resp.headers.get('X-MOSS-Session-Prepared') === '1';
      if (sessionLease !== lease) {
        if (preparedOk) {
          void fetch('/api/prepare-speech', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: lease.key, release: true }),
            keepalive: true,
          }).catch(() => {});
        }
        return;
      }
      if (preparedOk) {
        lease.status = 'ready';
        sessionWarmRenewAt = performance.now() + 240000;
        setStatus('ready');
      } else {
        sessionLease = null;
        sessionWarmRetryAt = performance.now() + 30000;
        setStatus('refused');
      }
    }).catch(() => {
      if (sessionLease === lease) {
        sessionLease = null;
        sessionWarmRetryAt = performance.now() + 30000;
        setStatus('refused');
      }
    });
    return true;
  }

  return {
    release,
    sync,
    getStatus: () => sessionWarmStatus,
    resetRetry: () => { sessionWarmRetryAt = 0; },
  };
}
