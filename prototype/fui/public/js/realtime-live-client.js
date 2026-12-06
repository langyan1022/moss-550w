/**
 * MOSS v9.1 Cloud Realtime LIVE Full-Duplex Client (/ws/realtime-duplex).
 *
 * Bridges browser 16kHz PCM16 uplink (via mic-selector.js) with 24kHz PCM streaming
 * downlink playback, instant epoch-guarded barge-in stop across all in-flight
 * AudioBufferSourceNodes, live caption/tool callbacks, and guaranteed pagehide cleanup.
 * Pure factory — zero bare DOM queries, zero dynamic code execution.
 */
import { computeRealtimeUplinkGain, createOutputEpoch } from './duplex-policy.js';
import { applySinkIdToTarget, openBestMicStream } from './mic-selector.js';

const DEFAULT_OUTPUT_RATE = 24000;
const UPLINK_SAMPLE_RATE = 16000;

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
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function computeRms(samples) {
  if (!samples?.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

function decodeServerMessage(rawData) {
  if (typeof rawData !== 'string') return null;
  try {
    const message = JSON.parse(rawData);
    return message && typeof message === 'object' ? message : null;
  } catch {
    return null;
  }
}

function serverErrorMessage(message) {
  return String(message.error || message.message || 'Realtime error');
}

export function createRealtimeLiveClient({
  wsPath = '/ws/realtime-duplex',
  getMicDeviceId = () => '',
  getSpeakerDeviceId = () => '',
  onActiveMicInfo,
  onCaption,
  onTranscript,
  onAudioFrame,
  onMicFrame,
  onState,
  onTool,
  onVoiceprintRejected,
} = {}) {
  const epochGuard = createOutputEpoch(0);
  let responseId = null;
  let ws = null;
  let active = false;
  let connecting = false;
  let speaking = false;
  let modelName = '';
  let captionBuffer = '';
  let connectGen = 0;
  let connectController = null;

  // Uplink capture resources
  let micStream = null;
  let micCtx = null;
  let micSource = null;
  let micAnalyser = null;
  let micProcessor = null;
  let micSilentGain = null;
  let micRaf = 0;

  // Downlink 24kHz PCM streaming playback resources
  let playCtx = null;
  let playAnalyser = null;
  let playRaf = 0;
  let nextPlayAt = 0;
  let playSpeakerRms = 0;
  let lastDownlinkAt = 0;
  const activeSources = new Set();

  function effectiveDownlinkRms(now) {
    if (activeSources.size) {
      lastDownlinkAt = now;
      return playSpeakerRms;
    }
    const elapsed = now - lastDownlinkAt;
    return elapsed >= 0 && elapsed < 350 ? playSpeakerRms * (1 - elapsed / 350) : 0;
  }

  function sendUplinkFrame(samples) {
    const now = performance.now();
    const gain = computeRealtimeUplinkGain({
      micRms: computeRms(samples),
      speakerRms: effectiveDownlinkRms(now),
      now,
      lastSpeakerAt: lastDownlinkAt,
    });
    sendPcmChunk(resampleFloat32ToPcm16(samples, micCtx?.sampleRate, gain));
  }

  function emitState(state, extra = {}) {
    onState?.({
      state,
      active,
      connecting,
      speaking,
      epoch: epochGuard.currentEpoch(),
      model: modelName,
      ...extra,
    });
  }

  function stopPlaybackSources({ resetCaption = true } = {}) {
    for (const src of activeSources) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      try { src.disconnect(); } catch { /* already disconnected */ }
    }
    activeSources.clear();
    nextPlayAt = 0;
    playSpeakerRms = 0;
    lastDownlinkAt = 0;
    cancelAnimationFrame(playRaf);
    playRaf = 0;
    if (speaking) {
      speaking = false;
      onAudioFrame?.(null);
    }
    if (resetCaption) {
      captionBuffer = '';
      onCaption?.('', { epoch: epochGuard.currentEpoch(), final: true });
    }
  }

  function startPlaybackPump() {
    if (playRaf || !playAnalyser || !playCtx) return;
    const freq = new Uint8Array(playAnalyser.frequencyBinCount);
    const time = new Float32Array(playAnalyser.fftSize);
    let lastPlayFrameAt = 0;
    const pump = (now) => {
      if (!active || activeSources.size === 0 || !playAnalyser || !playCtx) {
        playRaf = 0;
        onAudioFrame?.(null);
        return;
      }
      if (!document.hidden && now - lastPlayFrameAt >= 42) {
        lastPlayFrameAt = now;
        playAnalyser.getByteFrequencyData(freq);
        playAnalyser.getFloatTimeDomainData(time);
        const rms = computeRms(time);
        playSpeakerRms = playSpeakerRms * 0.65 + rms * 0.35;
        lastDownlinkAt = now;
        onAudioFrame?.({ freq, time, rms, sampleRate: playCtx.sampleRate });
      }
      playRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 active only while realtime audio buffers are playing
    };
    pump(performance.now());
  }

  function ensurePlayContext() {
    if (!playCtx || playCtx.state === 'closed') {
      playCtx = new AudioContext();
      playAnalyser = playCtx.createAnalyser();
      playAnalyser.fftSize = 512;
      playAnalyser.smoothingTimeConstant = 0.72;
      playAnalyser.connect(playCtx.destination);
      const sinkId = String(getSpeakerDeviceId() || '').trim();
      if (sinkId) void applySinkIdToTarget(playCtx, sinkId);
    }
    if (playCtx.state === 'suspended') {
      void playCtx.resume().catch(() => {});
    }
    return playCtx;
  }

  function enqueuePcm16(bytes, sampleRate = DEFAULT_OUTPUT_RATE, msgEpoch = null) {
    if (!active || !bytes?.byteLength) return;
    if (Number.isInteger(msgEpoch) && !epochGuard.isCurrent(msgEpoch)) return;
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

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, nextPlayAt);
    nextPlayAt = startAt + audioBuf.duration;
    activeSources.add(src);

    if (!speaking) {
      speaking = true;
      emitState('speaking');
    }
    src.onended = () => {
      activeSources.delete(src);
      try { src.disconnect(); } catch { /* ignore */ }
      if (activeSources.size === 0 && speaking) {
        speaking = false;
        lastDownlinkAt = performance.now();
        cancelAnimationFrame(playRaf);
        playRaf = 0;
        onAudioFrame?.(null);
        if (active) emitState('live');
      }
    };
    try {
      src.start(startAt);
      startPlaybackPump();
    } catch {
      activeSources.delete(src);
    }
  }

  function handleEpochAdvance(nextEpoch) {
    if (!Number.isInteger(nextEpoch) || nextEpoch <= epochGuard.currentEpoch()) return;
    epochGuard.syncEpoch(nextEpoch);
    responseId = null;
    stopPlaybackSources({ resetCaption: true });
    if (active) emitState('live');
  }

  function handleServerMessage(rawData) {
    if (!active && !connecting) return;
    const msg = decodeServerMessage(rawData);
    if (!msg) return;
    const type = String(msg.type || '');
    const msgEpoch = Number.isInteger(msg.epoch) ? msg.epoch : null;

    if (type === 'epoch') {
      handleEpochAdvance(msgEpoch);
      return;
    }
    if (type === 'response_started') {
      if (!epochGuard.isCurrent(msgEpoch) || typeof msg.response_id !== 'string' || !msg.response_id) return;
      responseId = msg.response_id;
      captionBuffer = '';
      return;
    }
    const belongsToResponse = responseId !== null && msg.response_id === responseId && epochGuard.isCurrent(msgEpoch);
    if (type === 'response_ended') {
      if (belongsToResponse) responseId = null;
      return;
    }
    if (type === 'audio') {
      if (!belongsToResponse) return;
      const b64 = msg.audio || msg.pcm || msg.data || msg.delta || '';
      const bytes = decodeBase64ToBytes(b64);
      const rate = Number(msg.sample_rate || msg.sampleRate || DEFAULT_OUTPUT_RATE);
      enqueuePcm16(bytes, rate, msgEpoch);
      return;
    }
    if (type === 'caption') {
      if (!belongsToResponse) return;
      if (typeof msg.delta === 'string' && msg.delta) {
        captionBuffer += msg.delta;
      } else if (typeof msg.text === 'string') {
        captionBuffer = msg.text;
      }
      onCaption?.(captionBuffer, { ...msg, epoch: epochGuard.currentEpoch() });
      if (msg.final) captionBuffer = '';
      return;
    }
    if (type === 'transcript') {
      onTranscript?.(msg);
      return;
    }
    if (type === 'tool') {
      if (belongsToResponse) onTool?.(msg);
      return;
    }
    if (type === 'voiceprint_rejected') {
      onVoiceprintRejected?.(msg.reason);
      return;
    }
    if (type === 'error') {
      const errText = serverErrorMessage(msg);
      stop({ reason: errText, error: errText });
    }
  }

  function releaseMicResources() {
    cancelAnimationFrame(micRaf);
    micRaf = 0;
    if (micProcessor) {
      if (micProcessor.port) micProcessor.port.onmessage = null;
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
      micStream.getTracks().forEach((tr) => tr.stop());
      micStream = null;
    }
    if (micCtx) {
      if (micCtx.state !== 'closed') micCtx.close().catch(() => {});
      micCtx = null;
      micAnalyser = null;
    }
    onActiveMicInfo?.(null, null);
    onMicFrame?.(null);
  }

  function releasePlayContext() {
    stopPlaybackSources({ resetCaption: true });
    if (playCtx) {
      if (playCtx.state !== 'closed') playCtx.close().catch(() => {});
      playCtx = null;
      playAnalyser = null;
    }
  }

  function sendPcmChunk(pcmBytes) {
    if (!active || !pcmBytes?.byteLength) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(pcmBytes); } catch { /* ignore transient close */ }
    }
  }

  async function openMicUplink(runGen, signal) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API unavailable');
    }
    const { stream, track, meta } = await openBestMicStream({
      preferredId: getMicDeviceId() || '',
      signal,
      baseAudio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (runGen !== connectGen) {
      stream.getTracks().forEach((tr) => tr.stop());
      return;
    }
    micStream = stream;
    onActiveMicInfo?.(track, meta);
    if (runGen !== connectGen) return;
    if (track) {
      track.addEventListener('ended', () => {
        if (runGen === connectGen && (active || connecting)) {
          stop({ reason: 'mic_ended' });
        }
      }, { once: true });
    }

    micCtx = new AudioContext();
    micSource = micCtx.createMediaStreamSource(stream);
    micAnalyser = micCtx.createAnalyser();
    micAnalyser.fftSize = 512;
    micAnalyser.smoothingTimeConstant = 0.72;
    micSource.connect(micAnalyser);

    if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      await micCtx.audioWorklet.addModule('/static/voice-capture.js');
      if (runGen !== connectGen) return;
      const worklet = new AudioWorkletNode(micCtx, 'moss-voice-capture', {
        processorOptions: { emitPcm16: false },
      });
      micSilentGain = micCtx.createGain();
      micSilentGain.gain.value = 0;
      worklet.port.onmessage = ({ data }) => {
        if (runGen !== connectGen || !active) return;
        const samples = data instanceof Float32Array ? data : data?.f32;
        if (samples instanceof Float32Array) sendUplinkFrame(samples);
      };
      micSource.connect(worklet);
      worklet.connect(micSilentGain);
      micSilentGain.connect(micCtx.destination);
      micProcessor = worklet;
    } else {
      const proc = micCtx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (ev) => {
        if (runGen !== connectGen || !active) return;
        sendUplinkFrame(ev.inputBuffer.getChannelData(0));
      };
      micSource.connect(proc);
      proc.connect(micCtx.destination);
      micProcessor = proc;
    }

    await micCtx.resume();
    if (runGen !== connectGen) return;

    const freq = new Uint8Array(micAnalyser.frequencyBinCount);
    const time = new Float32Array(micAnalyser.fftSize);
    let lastMicFrameAt = 0;
    const pumpMic = (now) => {
      if (runGen !== connectGen) return;
      if ((!active && !connecting) || !micAnalyser || !micCtx) {
        micRaf = 0;
        return;
      }
      if (!document.hidden && now - lastMicFrameAt >= 42) {
        lastMicFrameAt = now;
        micAnalyser.getByteFrequencyData(freq);
        micAnalyser.getFloatTimeDomainData(time);
        onMicFrame?.({ freq, time, rms: computeRms(time), sampleRate: micCtx.sampleRate });
      }
      micRaf = requestAnimationFrame(pumpMic); // fui-lint-ignore: R15 active only while realtime mic stream is live
    };
    pumpMic(performance.now());
  }

  async function start() {
    if (active || connecting) return true;
    const runGen = ++connectGen;
    const controller = new AbortController();
    connectController = controller;
    const { signal } = controller;
    connecting = true;
    active = false;
    epochGuard.reset();
    responseId = null;
    captionBuffer = '';
    emitState('connecting');

    try {
      signal.throwIfAborted();
      ensurePlayContext();
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = wsPath.startsWith('ws://') || wsPath.startsWith('wss://')
        ? wsPath
        : `${proto}//${location.host}${wsPath}`;
      const sock = new WebSocket(url);
      sock.binaryType = 'arraybuffer';
      ws = sock;

      const ready = await new Promise((resolve, reject) => {
        function complete(error, message) {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (error) reject(error);
          else resolve(message);
        }
        const abort = () => complete(signal.reason);
        const timer = setTimeout(() => complete(new Error('Realtime session setup timeout')), 8000);
        signal.addEventListener('abort', abort, { once: true });
        sock.onmessage = ({ data }) => {
          const message = decodeServerMessage(data);
          if (message?.type === 'error') complete(new Error(serverErrorMessage(message)));
          else if (message?.type === 'ready' && Number.isInteger(message.epoch) && message.epoch > 0) complete(null, message);
        };
        sock.onerror = () => complete(new Error('Realtime WebSocket connection failed'));
        sock.onclose = (ev) => complete(new Error(ev.reason || `WebSocket closed (${ev.code})`));
      });

      if (runGen !== connectGen || ws !== sock) {
        try { sock.close(); } catch { /* ignore */ }
        return false;
      }
      epochGuard.syncEpoch(ready.epoch);
      modelName = String(ready.model || '');

      sock.onmessage = (ev) => {
        if (runGen !== connectGen || ws !== sock) return;
        handleServerMessage(ev.data);
      };
      sock.onerror = () => {
        if (runGen !== connectGen || ws !== sock) return;
        stop({ reason: 'ws_error', error: 'Realtime channel error' });
      };
      sock.onclose = () => {
        if (runGen !== connectGen || ws !== sock) return;
        stop({ reason: 'ws_closed' });
      };

      active = true;
      await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        openMicUplink(runGen, signal).then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort));
      });
      if (runGen !== connectGen) return false;
      connecting = false;
      emitState('live');
      return true;
    } catch (err) {
      if (runGen === connectGen) {
        stop({ reason: 'start_failed', error: err?.message || 'Realtime failed to start' });
      }
      return false;
    } finally {
      if (connectController === controller) connectController = null;
    }
  }

  function interrupt() {
    if (!active) return false;
    const next = epochGuard.nextEpoch();
    responseId = null;
    stopPlaybackSources({ resetCaption: true });
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'interrupt', op: 'interrupt', epoch: next }));
      } catch { /* ignore */ }
    }
    emitState('live');
    return true;
  }

  function stop({ reason = 'stopped', error = '' } = {}) {
    connectGen += 1;
    connectController?.abort();
    connectController = null;
    const wasOn = active || connecting;
    active = false;
    connecting = false;
    responseId = null;
    const sock = ws;
    ws = null;
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try { sock.close(); } catch { /* ignore */ }
    }
    releaseMicResources();
    releasePlayContext();
    if (wasOn || error) {
      emitState(error ? 'error' : 'idle', { reason, error });
    }
  }

  const onPageHide = () => stop({ reason: 'pagehide' });
  const onSpeakerChanged = (ev) => {
    if (playCtx && playCtx.state !== 'closed') {
      const nextSink = String(ev?.detail?.deviceId ?? getSpeakerDeviceId() ?? '').trim();
      void applySinkIdToTarget(playCtx, nextSink);
    }
  };
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('moss-speaker-changed', onSpeakerChanged);

  return {
    start,
    stop,
    interrupt,
    isActive: () => active || connecting,
    isSpeaking: () => speaking,
    getEpoch: () => epochGuard.currentEpoch(),
    getModel: () => modelName,
    dispose() {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('moss-speaker-changed', onSpeakerChanged);
      stop({ reason: 'disposed' });
    },
  };
}
