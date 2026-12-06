/**
 * WE2 Full-Duplex Voice Coordinator & Audio Device Router.
 *
 * Manages:
 *  - Cloud Realtime LIVE (/ws/realtime-duplex): 16kHz PCM16 uplink with 450ms echo-tail
 *    gating + 24kHz PCM16 streaming downlink with epoch-guarded barge-in & setSinkId.
 *  - Local Continuous Duplex (/ws/voice): binary PCM16 upload + 8/10 sliding-window VAD
 *    with 450ms echo tail + Smart-Turn completion probe + barge-in interrupt.
 *  - Meeting Global Mute (Ctrl+Shift+M): stops LIVE/Duplex/TTS and notifies media slot.
 *  - Smart Mic/Speaker ranking & dual-path setSinkId (AudioContext + HTMLMediaElement).
 *  - Pure stripEmoTags() helper removing [EMO:*] markup outside code spans.
 */

const MIC_STORAGE_KEY = 'moss-fui.mic';
const SPEAKER_STORAGE_KEY = 'moss-fui.speaker';
const DEFAULT_OUTPUT_RATE = 24000;
const UPLINK_SAMPLE_RATE = 16000;
const ECHO_TAIL_MS = 450;

const VIRTUAL_MIC_RE = /stereo\s*mix|立体声混音|what u hear|vb-?audio|cable\s*(?:output|input|a|b)|voicemeeter|virtual\s*audio|虚拟(?:音频|麦克风|声卡|设备|线路)|网易虚拟|内录|steam\s*streaming|blackhole|soundflower|loopback|obs\s*(?:audio|virtual)|scream|line[\s-]*in|线路输入/i;
const DEDICATED_MIC_RE = /usb.*(?:mic|audio|headset|condenser|dac)|blue\s*(?:yeti|snowball)|shure|rode|elgato|hyperx|razer|sennheiser|audio-?technica|fifine|maono|dji\s*mic|logitech.*(?:pro|g\d|headset|zone)|jabra|poly|plantronics|steelseries|sony.*wh|airpods|耳麦|头戴式|外接麦克风|独立麦克风|桌面麦克风|领夹/i;
const BT_HANDSFREE_RE = /hands-?free|hf\s*audio|\bhfp\b|\bhsp\b|ag\s*audio|蓝牙免提/i;
const ARRAY_MIC_RE = /microphone\s*array|realtek|intel.*smart\s*sound|amd\s*audio|conexant|synaptics|cirrus|macbook|internal|built-?in|麦克风阵列|内置麦克风/i;
const WEBCAM_MIC_RE = /webcam|camera|brio|c920|c922|c930|streamcam|摄像头|display\s*audio/i;
const DEDICATED_SPEAKER_RE = /usb.*(?:audio|dac|headset|speaker|sound)|headphone|headset|earphone|airpods|sony.*wh|bose|sennheiser|beyer|audio-?technica|focusrite|scarlett|fiio|shure|jabra|steelseries|logitech.*(?:pro|g\d|headset|zone)|hyperx|razer|耳机|头戴|耳麦|外接音箱|外置声卡/i;
const BUILTIN_SPEAKER_RE = /speakers?|realtek|intel.*smart\s*sound|amd\s*audio|conexant|synaptics|macbook|internal|built-?in|hdmi|displayport|monitor|nvidia\s*high\s*definition|扬声器|内置扬声器|显示器/i;
const DEFAULT_PREFIX_RE = /^(?:default|默认(?:值|设备)?|communications|通信)\s*[-–:]\s*(.+)$/i;

const EMOTION_IDS_PAT = 'calm|focused|analytical|whisper|warm|empathetic|encouraging|proud|happy|amused|playful|sarcastic|curious|surprised|awe|somber|alert|urgent';
const CODE_SPLIT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
const PREFIXED_EMO_RE = /\[(?:emo|emotion)\s*[:=]\s*[A-Za-z0-9_-]{1,24}\s*\](?!\s*[\(\[])/gi;
const BARE_EMO_RE = new RegExp(`\\[(?:${EMOTION_IDS_PAT})\\](?!\\s*[\\(\\[])`, 'gi');

const HARD_STOP_RE = /^(?:(?:嗯{1,2}|好|行|对)[，,、\s]*)?(?:等一下|等一等|等等|停|停下|停一下|先停|先停一下|停止|停止播报|(?:先)?别(?:继续)?(?:说|讲|播|播报)了|不用(?:继续)?(?:说|讲|播|播报)了|不要(?:继续)?(?:说|讲|播|播报)了|打住|暂停(?:播报)?|闭嘴|stop|wait|hold\s+on|pause)$/iu;
const BACKCHANNEL_RE = /^(?:(?:嗯[，,、\s]*){1,3}|嗯哼|(?:嗯{1,2}[，,、\s]*)?(?:对(?:对|的)?|好(?:好|的)?|行(?:行)?|明白(?:了)?|知道了|了解了?|懂了|收到|没错|是的|哦{1,2}|噢{1,2}|(?:你)?继续(?:说|讲|播|播报)?(?:吧)?)|ok|okay|got\s+it|go\s+on|continue)$/iu;

/** Strip [EMO:*] and canonical [emotion] tags before speech or caption display, keeping code intact. */
export function stripEmoTags(text) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const parts = raw.split(CODE_SPLIT_RE);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(PREFIXED_EMO_RE, '')
      .replace(BARE_EMO_RE, '')
      .replace(/[ \t]{2,}/g, ' ');
  }
  return parts.join('').replace(/^[ \t]+/gm, '').trim();
}

function readStorage(key) {
  try { return String(localStorage.getItem(key) || '').trim(); } catch { return ''; }
}

function writeStorage(key, val) {
  try {
    if (val) localStorage.setItem(key, val);
    else localStorage.removeItem(key);
  } catch { /* storage unavailable */ }
}

function extractDefaultSuffix(devices = [], kind = 'audioinput') {
  for (const d of devices) {
    if (d?.kind === kind && d.deviceId === 'default' && d.label) {
      const m = DEFAULT_PREFIX_RE.exec(String(d.label).trim());
      if (m && m[1]) return m[1].trim().toLowerCase();
    }
  }
  return '';
}

export function isSpeakerSinkSupported(AudioCtx = globalThis.AudioContext, AudioEl = globalThis.HTMLMediaElement) {
  return Boolean(typeof AudioCtx?.prototype?.setSinkId === 'function' || typeof AudioEl?.prototype?.setSinkId === 'function');
}

export function scoreMicDevice(device, index = 0, { defaultSuffix = '' } = {}) {
  const label = String(device?.label || '').trim();
  const id = String(device?.deviceId || '');
  if (!id || id === 'default' || id === 'communications') {
    return { score: -10, tier: 'system', virtual: false, isSystemDefault: false };
  }
  let score = 16;
  let tier = 'standard';
  let virtual = false;
  if (!label) { score = 5; tier = 'unknown'; }
  else if (VIRTUAL_MIC_RE.test(label)) { score = -80; tier = 'virtual'; virtual = true; }
  else if (BT_HANDSFREE_RE.test(label)) { score = -18; tier = 'bluetooth_hf'; }
  else if (DEDICATED_MIC_RE.test(label)) { score = 40; tier = 'dedicated'; }
  else if (ARRAY_MIC_RE.test(label)) { score = 24; tier = 'array'; }
  else if (WEBCAM_MIC_RE.test(label)) { score = 10; tier = 'webcam'; }
  const isSystemDefault = Boolean(defaultSuffix && label && label.toLowerCase() === defaultSuffix);
  if (isSystemDefault && !virtual) score += 8;
  score -= index * 0.05;
  return { score: Math.round(score * 100) / 100, tier, virtual, isSystemDefault };
}

export function rankMicDevices(devices = []) {
  const defaultSuffix = extractDefaultSuffix(devices, 'audioinput');
  const seen = new Set();
  const ranked = [];
  let idx = 0;
  for (const d of devices) {
    if (!d || d.kind !== 'audioinput') continue;
    const id = String(d.deviceId || '');
    if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue;
    seen.add(id);
    const meta = scoreMicDevice(d, idx++, { defaultSuffix });
    ranked.push({ id, deviceId: id, groupId: d.groupId || '', label: String(d.label || '').trim(), ...meta });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((item, pos) => ({ ...item, recommended: pos === 0 && !item.virtual }));
}

export function scoreSpeakerDevice(device, index = 0, { defaultSuffix = '' } = {}) {
  const label = String(device?.label || '').trim();
  const id = String(device?.deviceId || '');
  if (!id || id === 'default' || id === 'communications') {
    return { score: -10, tier: 'system', virtual: false, isSystemDefault: false };
  }
  let score = 16;
  let tier = 'standard';
  let virtual = false;
  if (!label) { score = 5; tier = 'unknown'; }
  else if (VIRTUAL_MIC_RE.test(label)) { score = -80; tier = 'virtual'; virtual = true; }
  else if (BT_HANDSFREE_RE.test(label)) { score = -18; tier = 'bluetooth_hf'; }
  else if (DEDICATED_SPEAKER_RE.test(label)) { score = 40; tier = 'dedicated'; }
  else if (BUILTIN_SPEAKER_RE.test(label)) { score = 24; tier = 'builtin'; }
  const isSystemDefault = Boolean(defaultSuffix && label && label.toLowerCase() === defaultSuffix);
  if (isSystemDefault && !virtual) score += 8;
  score -= index * 0.05;
  return { score: Math.round(score * 100) / 100, tier, virtual, isSystemDefault };
}

export function rankSpeakerDevices(devices = []) {
  const defaultSuffix = extractDefaultSuffix(devices, 'audiooutput');
  const seen = new Set();
  const ranked = [];
  let idx = 0;
  for (const d of devices) {
    if (!d || d.kind !== 'audiooutput') continue;
    const id = String(d.deviceId || '');
    if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue;
    seen.add(id);
    const meta = scoreSpeakerDevice(d, idx++, { defaultSuffix });
    ranked.push({ id, deviceId: id, groupId: d.groupId || '', label: String(d.label || '').trim(), ...meta });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((item, pos) => ({ ...item, recommended: pos === 0 && !item.virtual }));
}

export async function applySinkIdToTarget(target, sinkId = '') {
  if (!target || typeof target.setSinkId !== 'function') {
    return { ok: false, supported: false, applied: false, sinkId: '' };
  }
  const desired = String(sinkId || '').trim();
  try {
    await target.setSinkId(desired);
    return { ok: true, supported: true, applied: true, sinkId: desired };
  } catch (err) {
    if (desired) {
      try { await target.setSinkId(''); } catch { /* ignore fallback */ }
    }
    return { ok: false, supported: true, applied: false, fallback: Boolean(desired), sinkId: '', reason: err?.name || err?.message || 'sink_error' };
  }
}

export async function openBestMicStream({ preferredId = '', baseAudio = {}, signal } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前浏览器不支持麦克风采集。');
  }
  const audioBase = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...baseAudio,
  };
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()) || [];
  } catch {
    devices = [];
  }
  const ranked = rankMicDevices(devices);
  const candidates = [];
  if (preferredId) {
    const known = ranked.find((d) => d.id === preferredId);
    candidates.push({ id: preferredId, label: known?.label || '', constraints: { ...audioBase, deviceId: { exact: preferredId } } });
  }
  for (const d of ranked) {
    if (d.id === preferredId) continue;
    if (d.virtual && ranked.some((other) => !other.virtual)) continue;
    candidates.push({ id: d.id, label: d.label, constraints: { ...audioBase, deviceId: { exact: d.id } } });
  }
  candidates.push({ id: '', label: '', constraints: { ...audioBase } });

  let lastErr = null;
  for (const cand of candidates) {
    signal?.throwIfAborted?.();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: cand.constraints, video: false });
      if (signal?.aborted) {
        stream.getTracks().forEach((tr) => tr.stop());
        signal.throwIfAborted();
      }
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== 'live') {
        stream.getTracks().forEach((tr) => tr.stop());
        continue;
      }
      const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
      return {
        stream,
        track,
        meta: {
          deviceId: settings.deviceId || cand.id || '',
          label: track.label || cand.label || 'Hardware Input',
        },
      };
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError' || err?.name === 'SecurityError') {
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr || new Error('没有可用的麦克风输入设备。');
}

function resampleFloat32ToPcm16(input, sourceRate, gain = 1) {
  if (!input?.length) return new Uint8Array(0);
  const srcRate = Number(sourceRate) || 48000;
  const outLen = Math.max(1, Math.floor((input.length * UPLINK_SAMPLE_RATE) / srcRate));
  const buffer = new ArrayBuffer(outLen * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < outLen; i += 1) {
    const start = Math.floor((i * srcRate) / UPLINK_SAMPLE_RATE);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor(((i + 1) * srcRate) / UPLINK_SAMPLE_RATE)));
    let acc = 0;
    for (let j = start; j < end; j += 1) acc += input[j];
    const sample = Math.max(-1, Math.min(1, (acc / (end - start)) * gain));
    view.setInt16(i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Uint8Array(buffer);
}

function decodeBase64ToBytes(b64) {
  const clean = String(b64 || '').trim();
  if (!clean) return new Uint8Array(0);
  const raw = atob(clean);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function pcm16BytesToFloat32(bytes) {
  const count = Math.floor((bytes?.byteLength || 0) / 2);
  if (count <= 0) return new Float32Array(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

function computeRms(samples) {
  if (!samples?.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export function createVoiceDuplex({
  api,
  onStateChange,
  onTranscript,
  onAudioChunk,
  onCaption,
  onPhase,
  onToast,
  onLog,
  onBargeIn,
  onMeetingMuteChange,
  isSpeaking,
  getSpeakerRms,
} = {}) {
  let destroyed = false;
  let selectedMicId = readStorage(MIC_STORAGE_KEY);
  let selectedSpeakerId = readStorage(SPEAKER_STORAGE_KEY);
  let meetingMuted = false;

  // Cloud LIVE (/ws/realtime-duplex) state
  let liveActive = false;
  let liveConnecting = false;
  let liveSpeaking = false;
  let liveWs = null;
  let liveEpoch = 0;
  let liveResponseId = null;
  let liveModel = '';
  let liveCaptionBuf = '';
  let liveGen = 0;
  let liveAbort = null;
  let liveSimTimer = 0;

  // Local Continuous Duplex (/ws/voice) state
  let duplexActive = false;
  let duplexConnecting = false;
  let duplexWs = null;
  let duplexSeq = 0;
  let duplexGen = 0;
  let duplexAbort = null;
  let duplexUtteranceActive = false;
  let duplexSpeechLastAt = 0;
  let duplexAdaptiveSilenceMs = 750;
  let duplexTurnProbedAt = 0;
  let duplexCommitPending = false;
  let duplexLastSpeakerAt = -Infinity;
  let duplexLastSpeakerRms = 0;
  const vadRing = [];
  let vadHits = 0;

  // Shared Mic capture pipeline
  let micStream = null;
  let micCtx = null;
  let micSource = null;
  let micAnalyser = null;
  let micProcessor = null;
  let micSilentGain = null;
  let micRaf = 0;
  let activeMicLabel = '';

  // Shared Downlink 24kHz PCM playback pipeline (Cloud LIVE)
  let playCtx = null;
  let playAnalyser = null;
  let playRaf = 0;
  let nextPlayAt = 0;
  let playSpeakerRms = 0;
  let lastDownlinkAt = 0;
  const activeSources = new Set();

  // Registered external audio targets for sink routing
  const registeredTargets = new Set();

  const log = (text, level = 'info', source = 'VOICE') => {
    onLog?.({ time: Date.now(), source, text, level });
  };

  function getState() {
    return {
      liveActive,
      liveConnecting,
      duplexActive,
      duplexConnecting,
      meetingMuted,
      speaking: liveSpeaking || Boolean(isSpeaking?.()),
      micId: selectedMicId,
      speakerId: selectedSpeakerId,
      activeMicLabel,
      epoch: liveEpoch,
      model: liveModel,
    };
  }

  function notifyState(extra = {}) {
    onStateChange?.({ ...getState(), ...extra });
  }

  function releaseMicPipeline() {
    cancelAnimationFrame(micRaf);
    micRaf = 0;
    if (micProcessor) {
      if (micProcessor.port) micProcessor.port.onmessage = null;
      try { micProcessor.onaudioprocess = null; } catch { /* ignore */ }
      try { micProcessor.disconnect(); } catch { /* ignore */ }
      micProcessor = null;
    }
    if (micSilentGain) {
      try { micSilentGain.disconnect(); } catch { /* ignore */ }
      micSilentGain = null;
    }
    if (micSource) {
      try { micSource.disconnect(); } catch { /* ignore */ }
      micSource = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((tr) => {
        try { tr.stop(); } catch { /* ignore */ }
      });
      micStream = null;
    }
    if (micCtx) {
      const ctx = micCtx;
      micCtx = null;
      micAnalyser = null;
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }
    activeMicLabel = '';
    onAudioChunk?.(null);
  }

  function stopPlaybackSources({ resetCaption = true } = {}) {
    for (const src of activeSources) {
      src.onended = null;
      try { src.stop(); } catch { /* ignore */ }
      try { src.disconnect(); } catch { /* ignore */ }
    }
    activeSources.clear();
    nextPlayAt = 0;
    playSpeakerRms = 0;
    lastDownlinkAt = 0;
    cancelAnimationFrame(playRaf);
    playRaf = 0;
    if (liveSpeaking) {
      liveSpeaking = false;
      onAudioChunk?.(null);
    }
    if (resetCaption) {
      liveCaptionBuf = '';
      onCaption?.(null);
    }
  }

  function releasePlayContext() {
    stopPlaybackSources({ resetCaption: true });
    if (playCtx) {
      const ctx = playCtx;
      playCtx = null;
      playAnalyser = null;
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }
  }

  function ensurePlayContext() {
    if (!playCtx || playCtx.state === 'closed') {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      playCtx = new Ctx();
      playAnalyser = playCtx.createAnalyser();
      playAnalyser.fftSize = 512;
      playAnalyser.smoothingTimeConstant = 0.72;
      playAnalyser.connect(playCtx.destination);
      if (selectedSpeakerId) void applySinkIdToTarget(playCtx, selectedSpeakerId);
    }
    if (playCtx.state === 'suspended') {
      void playCtx.resume().catch(() => {});
    }
    return playCtx;
  }

  function startPlaybackPump() {
    if (playRaf || !playAnalyser || !playCtx) return;
    const freq = new Uint8Array(playAnalyser.frequencyBinCount);
    const time = new Float32Array(playAnalyser.fftSize);
    let lastAt = 0;
    const pump = (now) => {
      if (!liveActive || activeSources.size === 0 || !playAnalyser || !playCtx) {
        playRaf = 0;
        onAudioChunk?.(null);
        return;
      }
      if (!document.hidden && now - lastAt >= 42) {
        lastAt = now;
        playAnalyser.getByteFrequencyData(freq);
        playAnalyser.getFloatTimeDomainData(time);
        const rms = computeRms(time);
        playSpeakerRms = playSpeakerRms * 0.65 + rms * 0.35;
        lastDownlinkAt = now;
        onAudioChunk?.({ freq, time, rms, sampleRate: playCtx.sampleRate, source: 'live' });
      }
      playRaf = requestAnimationFrame(pump);
    };
    pump(performance.now());
  }

  function enqueueLivePcm16(bytes, sampleRate = DEFAULT_OUTPUT_RATE, msgEpoch = null) {
    if (!liveActive || meetingMuted || !bytes?.byteLength) return;
    if (Number.isInteger(msgEpoch) && msgEpoch !== liveEpoch) return;
    const floatSamples = pcm16BytesToFloat32(bytes);
    if (!floatSamples.length) return;
    playSpeakerRms = Math.max(playSpeakerRms * 0.65, computeRms(floatSamples));
    lastDownlinkAt = performance.now();
    const ctx = ensurePlayContext();
    const rate = Number(sampleRate) > 0 ? Number(sampleRate) : DEFAULT_OUTPUT_RATE;
    const audioBuf = ctx.createBuffer(1, floatSamples.length, rate);
    audioBuf.copyToChannel(floatSamples, 0);

    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(playAnalyser);
    const startAt = Math.max(ctx.currentTime + 0.015, nextPlayAt);
    nextPlayAt = startAt + audioBuf.duration;
    activeSources.add(src);

    if (!liveSpeaking) {
      liveSpeaking = true;
      onPhase?.('speaking');
      notifyState();
    }
    src.onended = () => {
      activeSources.delete(src);
      try { src.disconnect(); } catch { /* ignore */ }
      if (activeSources.size === 0 && liveSpeaking) {
        liveSpeaking = false;
        lastDownlinkAt = performance.now();
        cancelAnimationFrame(playRaf);
        playRaf = 0;
        onAudioChunk?.(null);
        onPhase?.(liveActive ? 'listening' : 'standby');
        notifyState();
      }
    };
    try {
      src.start(startAt);
      startPlaybackPump();
    } catch {
      activeSources.delete(src);
    }
  }

  async function openMicPipeline({ signal, onSamples, onEnded }) {
    const { stream, track, meta } = await openBestMicStream({
      preferredId: selectedMicId,
      signal,
    });
    micStream = stream;
    activeMicLabel = meta.label || 'Hardware Input';
    track?.addEventListener('ended', () => onEnded?.(), { once: true });

    const Ctx = window.AudioContext || window.webkitAudioContext;
    micCtx = new Ctx();
    micSource = micCtx.createMediaStreamSource(stream);
    micAnalyser = micCtx.createAnalyser();
    micAnalyser.fftSize = 512;
    micAnalyser.smoothingTimeConstant = 0.72;
    micSource.connect(micAnalyser);

    micSilentGain = micCtx.createGain();
    micSilentGain.gain.value = 0;

    let workletReady = false;
    if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        await micCtx.audioWorklet.addModule('/static/voice-capture.js');
        if (signal?.aborted || !micCtx) return;
        const worklet = new AudioWorkletNode(micCtx, 'moss-voice-capture', {
          processorOptions: { emitPcm16: false },
        });
        worklet.port.onmessage = ({ data }) => {
          const samples = data instanceof Float32Array ? data : data?.f32;
          if (samples instanceof Float32Array) onSamples(samples, micCtx?.sampleRate || 48000);
        };
        micSource.connect(worklet);
        worklet.connect(micSilentGain);
        micSilentGain.connect(micCtx.destination);
        micProcessor = worklet;
        workletReady = true;
      } catch {
        workletReady = false;
      }
    }

    if (!workletReady && typeof micCtx.createScriptProcessor === 'function') {
      const proc = micCtx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (ev) => {
        onSamples(ev.inputBuffer.getChannelData(0), micCtx?.sampleRate || 48000);
      };
      micSource.connect(proc);
      proc.connect(micSilentGain);
      micSilentGain.connect(micCtx.destination);
      micProcessor = proc;
    }

    if (micCtx.state === 'suspended') await micCtx.resume().catch(() => {});

    const freq = new Uint8Array(micAnalyser.frequencyBinCount);
    const time = new Float32Array(micAnalyser.fftSize);
    let lastAt = 0;
    const pumpMic = (now) => {
      if ((!liveActive && !duplexActive) || !micAnalyser || !micCtx) {
        micRaf = 0;
        return;
      }
      if (!document.hidden && now - lastAt >= 42) {
        lastAt = now;
        micAnalyser.getByteFrequencyData(freq);
        micAnalyser.getFloatTimeDomainData(time);
        onAudioChunk?.({ freq, time, rms: computeRms(time), sampleRate: micCtx.sampleRate, source: 'mic' });
      }
      micRaf = requestAnimationFrame(pumpMic);
    };
    pumpMic(performance.now());
  }

  /* ── 1. Cloud Realtime LIVE (/ws/realtime-duplex) ── */
  function stopLive({ reason = 'stopped', error = '' } = {}) {
    liveGen += 1;
    liveAbort?.abort();
    liveAbort = null;
    clearTimeout(liveSimTimer);
    liveSimTimer = 0;
    const wasOn = liveActive || liveConnecting;
    liveActive = false;
    liveConnecting = false;
    liveResponseId = null;
    if (liveWs) {
      liveWs.onopen = liveWs.onmessage = liveWs.onerror = liveWs.onclose = null;
      try { liveWs.close(); } catch { /* ignore */ }
      liveWs = null;
    }
    if (!duplexActive && !duplexConnecting) releaseMicPipeline();
    releasePlayContext();
    if (wasOn) {
      onPhase?.('standby');
      notifyState({ reason, error });
      if (error) onToast?.(error, 'alert');
      log(`Cloud LIVE stopped (${reason})`, error ? 'warn' : 'info', 'LIVE');
    }
  }

  function handleLiveMessage(rawData) {
    if (!liveActive && !liveConnecting) return;
    if (typeof rawData !== 'string') return;
    let msg;
    try { msg = JSON.parse(rawData); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');
    const msgEpoch = Number.isInteger(msg.epoch) ? msg.epoch : null;

    if (type === 'epoch') {
      if (msgEpoch !== null && msgEpoch > liveEpoch) {
        liveEpoch = msgEpoch;
        liveResponseId = null;
        stopPlaybackSources({ resetCaption: true });
        notifyState();
      }
      return;
    }
    if (type === 'response_started') {
      if (msgEpoch === liveEpoch && typeof msg.response_id === 'string' && msg.response_id) {
        liveResponseId = msg.response_id;
        liveCaptionBuf = '';
      }
      return;
    }
    const matches = liveResponseId !== null && msg.response_id === liveResponseId && msgEpoch === liveEpoch;
    if (type === 'response_ended') {
      if (matches) liveResponseId = null;
      return;
    }
    if (type === 'audio') {
      if (!matches) return;
      const b64 = msg.audio || msg.pcm || msg.data || msg.delta || '';
      const bytes = decodeBase64ToBytes(b64);
      const rate = Number(msg.sample_rate || msg.sampleRate || DEFAULT_OUTPUT_RATE);
      enqueueLivePcm16(bytes, rate, msgEpoch);
      return;
    }
    if (type === 'caption') {
      if (!matches) return;
      if (typeof msg.delta === 'string' && msg.delta) liveCaptionBuf += msg.delta;
      else if (typeof msg.text === 'string') liveCaptionBuf = msg.text;
      const clean = stripEmoTags(liveCaptionBuf);
      if (clean) onCaption?.({ text: clean, progress: msg.final ? 1 : 0.65, category: 'live', final: Boolean(msg.final) });
      if (msg.final) liveCaptionBuf = '';
      return;
    }
    if (type === 'transcript') {
      const txt = stripEmoTags(msg.text || msg.transcript || '');
      if (txt) onTranscript?.(txt, { source: 'live', final: msg.final !== false, ...msg });
      return;
    }
    if (type === 'voiceprint_rejected') {
      onToast?.('声纹门禁未通过，已忽略非授权人声。', 'signal');
      return;
    }
    if (type === 'error') {
      stopLive({ reason: 'server_error', error: String(msg.error || msg.message || 'LIVE 通道异常') });
    }
  }

  async function startLive() {
    if (destroyed || liveActive || liveConnecting) return true;
    if (meetingMuted) {
      onToast?.('当前处于静音状态 (Ctrl+Shift+M)，请先解除静音。', 'signal');
      return false;
    }
    if (duplexActive || duplexConnecting) stopDuplex({ reason: 'switch_to_live' });

    if (api?.getMode?.() === 'simulated') {
      liveActive = true;
      liveModel = 'qwen-audio-3.0-realtime-plus (SIM)';
      liveEpoch += 1;
      onPhase?.('listening');
      notifyState();
      onCaption?.({ text: 'Cloud LIVE 全双工演练通道已就绪，请直接说话。', progress: 1, category: 'live' });
      log('Cloud LIVE active (SIM)', 'ok', 'LIVE');
      return true;
    }

    const gen = ++liveGen;
    const ctrl = new AbortController();
    liveAbort = ctrl;
    liveConnecting = true;
    liveEpoch = 0;
    liveResponseId = null;
    liveCaptionBuf = '';
    notifyState();

    try {
      ensurePlayContext();
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(`${proto}//${location.host}/ws/realtime-duplex`);
      sock.binaryType = 'arraybuffer';
      liveWs = sock;

      const ready = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Cloud LIVE 握手超时')), 8000);
        const onAbort = () => {
          clearTimeout(timer);
          reject(ctrl.signal.reason || new Error('Aborted'));
        };
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
        sock.onmessage = ({ data }) => {
          try {
            const m = typeof data === 'string' ? JSON.parse(data) : null;
            if (m?.type === 'error') {
              clearTimeout(timer);
              ctrl.signal.removeEventListener('abort', onAbort);
              reject(new Error(m.error || m.message || 'LIVE error'));
            } else if (m?.type === 'ready' && Number.isInteger(m.epoch)) {
              clearTimeout(timer);
              ctrl.signal.removeEventListener('abort', onAbort);
              resolve(m);
            }
          } catch { /* ignore */ }
        };
        sock.onerror = () => {
          clearTimeout(timer);
          ctrl.signal.removeEventListener('abort', onAbort);
          reject(new Error('Cloud LIVE WebSocket 连接失败'));
        };
        sock.onclose = (ev) => {
          clearTimeout(timer);
          ctrl.signal.removeEventListener('abort', onAbort);
          reject(new Error(ev.reason || `LIVE 通道关闭 (${ev.code})`));
        };
      });

      if (gen !== liveGen || liveWs !== sock) {
        try { sock.close(); } catch { /* ignore */ }
        return false;
      }
      liveEpoch = ready.epoch;
      liveModel = String(ready.model || 'qwen-audio-3.0-realtime-plus');
      sock.onmessage = (ev) => {
        if (gen === liveGen && liveWs === sock) handleLiveMessage(ev.data);
      };
      sock.onerror = () => {
        if (gen === liveGen) stopLive({ reason: 'ws_error', error: 'Cloud LIVE 链路错误' });
      };
      sock.onclose = () => {
        if (gen === liveGen) stopLive({ reason: 'ws_closed' });
      };

      liveActive = true;
      await openMicPipeline({
        signal: ctrl.signal,
        onEnded: () => { if (gen === liveGen) stopLive({ reason: 'mic_ended' }); },
        onSamples: (samples, srcRate) => {
          if (gen !== liveGen || !liveActive || meetingMuted) return;
          const now = performance.now();
          const elapsed = now - lastDownlinkAt;
          const speakerRms = activeSources.size
            ? playSpeakerRms
            : (elapsed >= 0 && elapsed < ECHO_TAIL_MS ? playSpeakerRms * (1 - elapsed / ECHO_TAIL_MS) : 0);
          const floor = Math.min(0.14, Math.max(0.014, speakerRms * 0.95 + 0.008));
          const gain = (elapsed >= 0 && elapsed <= ECHO_TAIL_MS && computeRms(samples) < floor) ? 0.15 : 1;
          const pcm16 = resampleFloat32ToPcm16(samples, srcRate, gain);
          if (pcm16.byteLength && liveWs?.readyState === WebSocket.OPEN) {
            try { liveWs.send(pcm16); } catch { /* ignore */ }
          }
        },
      });
      if (gen !== liveGen) return false;
      liveConnecting = false;
      onPhase?.('listening');
      notifyState();
      log(`Cloud LIVE active (${liveModel})`, 'ok', 'LIVE');
      return true;
    } catch (err) {
      if (gen === liveGen) stopLive({ reason: 'start_failed', error: err?.message || 'Cloud LIVE 启动失败' });
      return false;
    } finally {
      if (liveAbort === ctrl) liveAbort = null;
    }
  }

  function interruptLive() {
    if (!liveActive) return false;
    liveEpoch += 1;
    liveResponseId = null;
    stopPlaybackSources({ resetCaption: true });
    if (liveWs?.readyState === WebSocket.OPEN) {
      try { liveWs.send(JSON.stringify({ type: 'interrupt', op: 'interrupt', epoch: liveEpoch })); } catch { /* ignore */ }
    }
    onPhase?.('listening');
    notifyState();
    return true;
  }

  async function toggleLive() {
    if (liveActive || liveConnecting) {
      stopLive({ reason: 'user_toggle' });
      return false;
    }
    return startLive();
  }

  /* ── 2. Local Continuous Duplex (/ws/voice + VAD + Smart-Turn + Barge-in) ── */
  function resetVadState() {
    vadRing.length = 0;
    vadHits = 0;
    duplexUtteranceActive = false;
    duplexSpeechLastAt = 0;
    duplexAdaptiveSilenceMs = 750;
    duplexTurnProbedAt = 0;
    duplexCommitPending = false;
  }

  function stopDuplex({ reason = 'stopped', error = '' } = {}) {
    duplexGen += 1;
    duplexAbort?.abort();
    duplexAbort = null;
    const wasOn = duplexActive || duplexConnecting;
    duplexActive = false;
    duplexConnecting = false;
    resetVadState();
    if (duplexWs) {
      duplexWs.onopen = duplexWs.onmessage = duplexWs.onerror = duplexWs.onclose = null;
      try { duplexWs.close(); } catch { /* ignore */ }
      duplexWs = null;
    }
    if (!liveActive && !liveConnecting) releaseMicPipeline();
    if (wasOn) {
      onPhase?.('standby');
      notifyState({ reason, error });
      if (error) onToast?.(error, 'alert');
      log(`Local Duplex stopped (${reason})`, error ? 'warn' : 'info', 'DUPLEX');
    }
  }

  function handleDuplexMessage(rawData) {
    if (!duplexActive && !duplexConnecting) return;
    if (typeof rawData !== 'string') return;
    let msg;
    try { msg = JSON.parse(rawData); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');

    if (type === 'turn_check') {
      if (msg.available) {
        if (typeof msg.suggested_silence_ms === 'number' && Number.isFinite(msg.suggested_silence_ms)) {
          duplexAdaptiveSilenceMs = Math.max(320, Math.min(2200, msg.suggested_silence_ms));
        } else if (msg.complete && Number(msg.probability ?? 0) >= 0.52) {
          duplexAdaptiveSilenceMs = 400;
        } else if (Number(msg.probability ?? 0.5) < 0.42) {
          duplexAdaptiveSilenceMs = 1900;
        }
      }
      return;
    }
    if (type === 'final' || type === 'preview') {
      duplexCommitPending = false;
      if (msg.voiceprint_rejected) {
        onToast?.('声纹门禁已拦截非授权声源。', 'signal');
        return;
      }
      const text = stripEmoTags(msg.text || '');
      if (!text) return;
      if (type === 'final') {
        const cleanNorm = text.replace(/[。．.!！~～…，,、\s]+/g, '');
        if (isSpeaking?.() && HARD_STOP_RE.test(cleanNorm)) {
          onBargeIn?.({ kind: 'stop', text });
          return;
        }
        if (isSpeaking?.() && BACKCHANNEL_RE.test(cleanNorm)) {
          onBargeIn?.({ kind: 'backchannel', text });
          return;
        }
        if (isSpeaking?.()) onBargeIn?.({ kind: 'interrupt', text });
        onTranscript?.(text, { source: 'duplex', final: true });
      }
      return;
    }
    if (type === 'error') {
      duplexCommitPending = false;
      log(`Duplex error: ${msg.error || 'unknown'}`, 'warn', 'DUPLEX');
    }
  }

  async function startDuplex() {
    if (destroyed || duplexActive || duplexConnecting) return true;
    if (meetingMuted) {
      onToast?.('当前处于静音状态 (Ctrl+Shift+M)，请先解除静音。', 'signal');
      return false;
    }
    if (liveActive || liveConnecting) stopLive({ reason: 'switch_to_duplex' });

    if (api?.getMode?.() === 'simulated') {
      duplexActive = true;
      onPhase?.('listening');
      notifyState();
      log('Local Duplex active (SIM)', 'ok', 'DUPLEX');
      return true;
    }

    const gen = ++duplexGen;
    const ctrl = new AbortController();
    duplexAbort = ctrl;
    duplexConnecting = true;
    resetVadState();
    notifyState();

    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(`${proto}//${location.host}/ws/voice`);
      sock.binaryType = 'arraybuffer';
      duplexWs = sock;

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Local Duplex 连接超时')), 6000);
        const onAbort = () => {
          clearTimeout(timer);
          reject(ctrl.signal.reason || new Error('Aborted'));
        };
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
        sock.onopen = () => {
          clearTimeout(timer);
          ctrl.signal.removeEventListener('abort', onAbort);
          resolve();
        };
        sock.onerror = () => {
          clearTimeout(timer);
          ctrl.signal.removeEventListener('abort', onAbort);
          reject(new Error('Local Duplex WebSocket 连接失败'));
        };
      });

      if (gen !== duplexGen || duplexWs !== sock) {
        try { sock.close(); } catch { /* ignore */ }
        return false;
      }

      sock.onmessage = (ev) => {
        if (gen === duplexGen && duplexWs === sock) handleDuplexMessage(ev.data);
      };
      sock.onerror = () => {
        if (gen === duplexGen) stopDuplex({ reason: 'ws_error', error: '本地双工通道异常' });
      };
      sock.onclose = () => {
        if (gen === duplexGen) stopDuplex({ reason: 'ws_closed' });
      };

      duplexActive = true;
      await openMicPipeline({
        signal: ctrl.signal,
        onEnded: () => { if (gen === duplexGen) stopDuplex({ reason: 'mic_ended' }); },
        onSamples: (samples, srcRate) => {
          if (gen !== duplexGen || !duplexActive || meetingMuted) return;
          const now = performance.now();
          const rms = computeRms(samples);
          const spRms = Number(getSpeakerRms?.() || 0);
          if (spRms > 0.012) {
            duplexLastSpeakerRms = spRms;
            duplexLastSpeakerAt = now;
          }
          const echoElapsed = Math.max(0, now - duplexLastSpeakerAt);
          const effSpeaker = spRms > 0.012 ? spRms : (echoElapsed < ECHO_TAIL_MS ? duplexLastSpeakerRms * (1 - echoElapsed / ECHO_TAIL_MS) : 0);
          const threshold = effSpeaker > 0.012 ? Math.min(0.18, Math.max(0.024, effSpeaker * 1.35 + 0.015)) : 0.024;
          const bit = rms >= threshold ? 1 : 0;
          vadRing.push(bit);
          vadHits += bit;
          if (vadRing.length > 10) vadHits -= vadRing.shift();

          if (vadHits >= 8) {
            duplexSpeechLastAt = now;
            if (!duplexUtteranceActive) {
              duplexUtteranceActive = true;
              if (isSpeaking?.()) onBargeIn?.({ kind: 'barge_in_pause' });
            }
          }

          const pcm16 = resampleFloat32ToPcm16(samples, srcRate, 1);
          if (pcm16.byteLength && duplexWs?.readyState === WebSocket.OPEN && duplexWs.bufferedAmount < 524288) {
            try { duplexWs.send(pcm16); } catch { /* ignore */ }
          }

          if (duplexUtteranceActive && !duplexCommitPending && duplexSpeechLastAt > 0) {
            const silenceMs = now - duplexSpeechLastAt;
            if (silenceMs >= 240 && duplexTurnProbedAt !== duplexSpeechLastAt && duplexWs?.readyState === WebSocket.OPEN) {
              duplexTurnProbedAt = duplexSpeechLastAt;
              duplexSeq += 1;
              try { duplexWs.send(JSON.stringify({ op: 'turn_check', seq: duplexSeq })); } catch { /* ignore */ }
            }
            if (silenceMs >= duplexAdaptiveSilenceMs && duplexWs?.readyState === WebSocket.OPEN) {
              duplexCommitPending = true;
              duplexUtteranceActive = false;
              vadRing.length = 0;
              vadHits = 0;
              duplexSeq += 1;
              try { duplexWs.send(JSON.stringify({ op: 'commit', seq: duplexSeq, preview: false })); } catch { duplexCommitPending = false; }
            }
          }
        },
      });
      if (gen !== duplexGen) return false;
      duplexConnecting = false;
      onPhase?.('listening');
      notifyState();
      log('Local Duplex active (/ws/voice)', 'ok', 'DUPLEX');
      return true;
    } catch (err) {
      if (gen === duplexGen) stopDuplex({ reason: 'start_failed', error: err?.message || '本地双工启动失败' });
      return false;
    } finally {
      if (duplexAbort === ctrl) duplexAbort = null;
    }
  }

  async function toggleDuplex() {
    if (duplexActive || duplexConnecting) {
      stopDuplex({ reason: 'user_toggle' });
      return false;
    }
    return startDuplex();
  }

  /* ── 3. Meeting Global Mute (Ctrl+Shift+M) ── */
  function setMeetingMute(on) {
    const next = Boolean(on);
    if (meetingMuted === next) return meetingMuted;
    meetingMuted = next;
    if (meetingMuted) {
      if (liveActive || liveConnecting) stopLive({ reason: 'meeting_mute' });
      if (duplexActive || duplexConnecting) stopDuplex({ reason: 'meeting_mute' });
      log('Meeting mute ENABLED', 'warn', 'MUTE');
    } else {
      log('Meeting mute DISABLED', 'ok', 'MUTE');
    }
    onMeetingMuteChange?.(meetingMuted);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-meeting-mute-changed', { detail: { muted: meetingMuted } }));
    }
    notifyState();
    return meetingMuted;
  }

  /* ── 4. Audio Device Management & Dual-Path setSinkId ── */
  async function listAudioDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return { mics: [], speakers: [], speakerSinkSupported: isSpeakerSinkSupported() };
    }
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    return {
      mics: rankMicDevices(devices),
      speakers: rankSpeakerDevices(devices),
      speakerSinkSupported: isSpeakerSinkSupported(),
    };
  }

  function setSelectedMicId(id) {
    selectedMicId = String(id || '').trim();
    writeStorage(MIC_STORAGE_KEY, selectedMicId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-mic-changed', { detail: { deviceId: selectedMicId } }));
    }
    notifyState();
    return selectedMicId;
  }

  async function applySinkId(target, sinkId = selectedSpeakerId) {
    if (!target) return { ok: false, supported: false, applied: false, sinkId: '' };
    registeredTargets.add(target);
    return applySinkIdToTarget(target, sinkId);
  }

  async function setSelectedSpeakerId(id) {
    selectedSpeakerId = String(id || '').trim();
    writeStorage(SPEAKER_STORAGE_KEY, selectedSpeakerId);
    if (playCtx && playCtx.state !== 'closed') {
      await applySinkIdToTarget(playCtx, selectedSpeakerId);
    }
    for (const tgt of [...registeredTargets]) {
      if (tgt?.state === 'closed' || (tgt instanceof Element && !tgt.isConnected)) {
        registeredTargets.delete(tgt);
        continue;
      }
      void applySinkIdToTarget(tgt, selectedSpeakerId);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-speaker-changed', { detail: { deviceId: selectedSpeakerId } }));
    }
    notifyState();
    return selectedSpeakerId;
  }

  const onSpeakerChangedEvent = (ev) => {
    const nextSink = String(ev?.detail?.deviceId ?? readStorage(SPEAKER_STORAGE_KEY) ?? '').trim();
    selectedSpeakerId = nextSink;
    if (playCtx && playCtx.state !== 'closed') {
      void applySinkIdToTarget(playCtx, nextSink);
    }
    for (const tgt of [...registeredTargets]) {
      if (tgt?.state === 'closed') {
        registeredTargets.delete(tgt);
        continue;
      }
      void applySinkIdToTarget(tgt, nextSink);
    }
  };

  const onPageHide = () => {
    stopLive({ reason: 'pagehide' });
    stopDuplex({ reason: 'pagehide' });
    releaseMicPipeline();
    releasePlayContext();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('moss-speaker-changed', onSpeakerChangedEvent);
    window.addEventListener('pagehide', onPageHide);
  }

  return {
    toggleLive,
    startLive,
    stopLive: () => stopLive({ reason: 'manual' }),
    interruptLive,
    isLiveActive: () => liveActive || liveConnecting,
    toggleDuplex,
    startDuplex,
    stopDuplex: () => stopDuplex({ reason: 'manual' }),
    isDuplexActive: () => duplexActive || duplexConnecting,
    setMeetingMute,
    toggleMeetingMute: () => setMeetingMute(!meetingMuted),
    isMeetingMuted: () => meetingMuted,
    listAudioDevices,
    getSelectedMicId: () => selectedMicId,
    setSelectedMicId,
    getSelectedSpeakerId: () => selectedSpeakerId,
    setSelectedSpeakerId,
    applySinkId,
    getState,
    stripEmoTags,
    destroy() {
      destroyed = true;
      onPageHide();
      registeredTargets.clear();
      if (typeof window !== 'undefined') {
        window.removeEventListener('moss-speaker-changed', onSpeakerChangedEvent);
        window.removeEventListener('pagehide', onPageHide);
      }
    },
  };
}
