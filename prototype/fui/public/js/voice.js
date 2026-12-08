import { conversationSpeech, explicitRecitation } from '/static/speech-delivery.js?v=v5-erhua';
import { createGreetingAudioCache } from './prepared-greeting.js';
import {
  applySinkIdToTarget,
  isSpeakerSinkSupported,
  openBestMicStream,
  rankMicDevices,
  rankSpeakerDevices,
  watchBestMicChange,
} from './mic-selector.js';
import {
  resolveEffectiveSpeakerSink,
  watchAudioDeviceChanges,
} from '../../../fui-core/audio-routing.js';
import { readAutoSpeak, writeAutoSpeak } from '../../../fui-core/speech-utils.js';
import { createVoxArbiter } from '../../../fui-core/vox-arbiter.js';
import { createOutputEpoch, isStatementSpeech } from './duplex-policy.js';
import {
  SPEECH_ROOM_KEY,
  buildActiveMicInfo,
  computePcmRms,
  createSessionWarmManager,
  encodePcmWav,
  fetchGreetingClips,
  playbackPlan,
  prepareForDeviceQuery,
  prepareForReading,
  requestVoice,
  selectLeadingSpeechCandidate,
  stripWakePrefix,
  validRoomAmount,
} from './voice-audio-utils.js';
import { createVoicePlayback } from './voice-playback.js';
import { createLocalMatchaPlayback } from './local-matcha-playback.js';

/**
 * Voice I/O Engine for MOSS 550W Console.
 *
 * - Microphone input (simulated fallback): 16 kHz mono PCM WAV capture with Web Audio AnalyserNode.
 *   (Live duplex capture is orchestrated by duplex-voice.js / agent-voice.moss.js.)
 * - Speech output: delegated to ./voice-playback.js (OmniVoice TTS playback, batch prefetch,
 *   media ducking, timed captions, live AnalyserNode FFT feed, and instant interrupt).
 */

export function createVoiceEngine({
  onMicState,
  onMicFrame,
  onSpeechState,
  onSpeechFrame,
  onCaption,
  onCaptionMeta,
  onTranscribed,
  onStatus,
  getMode,
  canStartOptionalSpeech,
  getMediaElements,
  composerEl = document.getElementById('comms-input'),
}) {
  const greetingCache = createGreetingAudioCache();
  let ttsEnabled = true;
  let voiceResident = true;
  let roomAmount = 100;
  try {
    ttsEnabled = readAutoSpeak(true);
    voiceResident = localStorage.getItem('moss-fui.voice-resident') !== 'off';
    const saved = localStorage.getItem(SPEECH_ROOM_KEY);
    if (saved !== null && /^\d{1,3}$/.test(saved) && validRoomAmount(Number(saved))) roomAmount = Number(saved);
  } catch { /* ignore */ }
  let micDeviceId = '';
  try { micDeviceId = localStorage.getItem('moss-fui.mic') || ''; } catch { /* ignore */ }
  let speakerDeviceId = '';
  try { speakerDeviceId = localStorage.getItem('moss-fui.speaker') || ''; } catch { /* ignore */ }
  let activeMicInfo = null;
  let wakeEnabled = false;
  let bargeInEnabled = false;

  // Simulated mic capture state
  let micStream = null;
  let micCtx = null;
  let micAnalyser = null;
  let micProcessor = null;
  let micChunks = [];
  let micActive = false;
  let micOpening = false;
  let micOpenAborted = false;
  let micRaf = 0;
  let micSpokeAt = 0;
  let micStartedAt = 0;
  let micHasVoice = false;
  let simFailedMicIds = new Set();

  // TTS output & pre-preparation state (shared with voice-playback.js)
  const outputEpoch = createOutputEpoch(0);
  const tts = {
    ctx: null, analyser: null, resuming: null, openingOutput: null,
    source: null, abort: null, id: null, counter: 0, active: false,
    raf: 0, paused: false, audioEnd: 0, spokenText: '', held: null, prepared: null,
    speakerRms: 0, speakerRmsAt: 0, recentSpoken: [],
  };
  let lastSpeechState = null;
  let lastImportRequest = -Infinity;
  let speechPrepare = false;
  let speechSessionWarm = false;
  let streamSpeechReady = false;
  let currentModelId = null;
  let draftChat = null;
  let draftBusy = false;
  let draftPrepared = false;
  let draftTimer = 0;
  let composingDraft;
  let owner = null;
  const observed = new Set();

  function setActiveMicInfo(track = null, meta = null) {
    activeMicInfo = buildActiveMicInfo(track, meta, micDeviceId);
    window.dispatchEvent(new CustomEvent('moss-mic-changed', { detail: activeMicInfo }));
  }

  async function listMicDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return rankMicDevices(devices);
    } catch {
      return [];
    }
  }

  async function listSpeakerDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return rankSpeakerDevices(devices);
    } catch {
      return [];
    }
  }

  async function resolveSpeakerSink() {
    if (navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      return resolveEffectiveSpeakerSink({ pinnedId: speakerDeviceId, devices }).sinkId;
    }
    return speakerDeviceId;
  }

  async function applySpeakerSink(target) {
    const effective = await resolveSpeakerSink();
    return applySinkIdToTarget(target, effective);
  }

  function stopMicCapture({ transcribe = false } = {}) {
    cancelAnimationFrame(micRaf);
    micRaf = 0;
    const chunks = micChunks;
    const rate = micCtx?.sampleRate || 48000;
    micChunks = [];
    if (micOpening) micOpenAborted = true;
    micActive = false;
    micHasVoice = false;
    setActiveMicInfo(null, null);

    if (micProcessor) {
      try { micProcessor.port?.postMessage('flush'); } catch { /* ignore */ }
      if (micProcessor.port) micProcessor.port.onmessage = null;
      try { micProcessor.disconnect(); } catch { /* ignore */ }
      micProcessor = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((tr) => tr.stop());
      micStream = null;
    }
    if (micCtx) {
      micCtx.close().catch(() => {});
      micCtx = null;
      micAnalyser = null;
    }
    onMicFrame?.(null);
    onMicState?.({ active: false });

    if (transcribe && chunks.length) {
      submitWavForTranscription(encodePcmWav(chunks, rate));
    }
  }

  async function submitWavForTranscription(blob) {
    if (getMode?.() === 'simulated') {
      onStatus?.('voice.ready');
      onTranscribed?.('现在几点、电脑还有多少电、音量多大？');
      return;
    }
    onStatus?.('voice.transcribing');
    try {
      const resp = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: blob,
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      if (data.voiceprint_rejected === true) {
        onStatus?.('voice.voiceprint_ignored');
        return;
      }
      const text = stripWakePrefix(data.text, wakeEnabled);
      onStatus?.('voice.ready');
      if (!text) return;
      onTranscribed?.(text);
    } catch (err) {
      onStatus?.('voice.ready', err.message);
    }
  }

  async function startMic() {
    if (getMode?.() !== 'simulated') {
      onStatus?.('voice.unavailable');
      return;
    }
    if (micActive) {
      stopMicCapture({ transcribe: micHasVoice });
      return;
    }
    if (micOpening) return;
    if (tts.active && !bargeInEnabled) interruptSpeech();
    if (!navigator.mediaDevices?.getUserMedia) {
      onStatus?.('voice.no_mic');
      return;
    }
    micOpening = true;
    micOpenAborted = false;
    try {
      const { stream, track, meta, failedIds = [] } = await openBestMicStream({
        preferredId: micDeviceId,
        skipIds: [...simFailedMicIds],
        baseAudio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        onSelected: (info) => setActiveMicInfo(null, info),
      });
      for (const badId of failedIds) simFailedMicIds.add(badId);
      if (meta?.deviceId) simFailedMicIds.delete(meta.deviceId);
      if (micOpenAborted) {
        stream.getTracks().forEach((tr) => tr.stop());
        setActiveMicInfo(null, null);
        return;
      }
      micStream = stream;
      setActiveMicInfo(track, meta);
      if (track) {
        track.addEventListener('ended', async () => {
          if (!micActive) return;
          const prevId = activeMicInfo?.deviceId || '';
          const avail = await listMicDevices();
          if (!micActive) return;
          const hasNext = avail.some((d) => !d.virtual && d.id !== prevId)
            || avail.some((d) => d.id !== prevId);
          if (hasNext) {
            stopMicCapture({ transcribe: false });
            void startMic();
          } else {
            stopMicCapture({ transcribe: false });
            onStatus?.('voice.no_mic');
          }
        }, { once: true });
      }
      micCtx = new AudioContext();
      if (micOpenAborted) {
        stopMicCapture({ transcribe: false });
        return;
      }
      const source = micCtx.createMediaStreamSource(micStream);
      micAnalyser = micCtx.createAnalyser();
      micAnalyser.fftSize = 512;
      micAnalyser.smoothingTimeConstant = 0.75;
      source.connect(micAnalyser);

      micChunks = [];
      micStartedAt = performance.now();
      micSpokeAt = micStartedAt;
      micHasVoice = false;
      let micVoiceStreak = 0;

      const MAX_MIC_CHUNKS = 750;
      const handlePcmFrame = (input) => {
        if (!micActive || !input?.length) return;
        micChunks.push(new Float32Array(input));
        if (micChunks.length > MAX_MIC_CHUNKS) micChunks.splice(0, micChunks.length - MAX_MIC_CHUNKS);
        const rms = computePcmRms(input);
        const now = performance.now();
        if (rms > 0.022) {
          micHasVoice = true;
          micVoiceStreak += 1;
          micSpokeAt = now;
          if (tts.active && micVoiceStreak >= 3) interruptSpeech();
        } else {
          micVoiceStreak = 0;
          if (micHasVoice && now - micSpokeAt > 1250 && now - micStartedAt > 900) {
            // Keep full-duplex stream continuously open across turns; flush only the finished utterance.
            const batch = micChunks;
            micChunks = [];
            micHasVoice = false;
            micStartedAt = now;
            if (batch.length) submitWavForTranscription(encodePcmWav(batch, micCtx?.sampleRate || 48000));
          } else if (!micHasVoice && micChunks.length > 24) {
            micChunks.splice(0, micChunks.length - 12);
          }
        }
      };

      if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        await micCtx.audioWorklet.addModule('/static/voice-capture.js');
        if (micOpenAborted || !micCtx) {
          stopMicCapture({ transcribe: false });
          return;
        }
        const worklet = new AudioWorkletNode(micCtx, 'moss-voice-capture');
        const silentGain = micCtx.createGain();
        silentGain.gain.value = 0;
        worklet.port.onmessage = (ev) => {
          if (ev.data instanceof Float32Array) handlePcmFrame(ev.data);
        };
        source.connect(worklet);
        worklet.connect(silentGain);
        silentGain.connect(micCtx.destination);
        micProcessor = worklet;
      } else {
        const proc = micCtx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (ev) => handlePcmFrame(ev.inputBuffer.getChannelData(0));
        source.connect(proc);
        proc.connect(micCtx.destination);
        micProcessor = proc;
      }
      micActive = true;
      onMicState?.({ active: true });
      onStatus?.('voice.listening');

      const freq = new Uint8Array(micAnalyser.frequencyBinCount);
      const time = new Float32Array(micAnalyser.fftSize);
      let lastMicFrameAt = 0;
      const pump = (now) => {
        if (!micActive || !micAnalyser) return;
        if (!document.hidden && now - lastMicFrameAt >= 42) {
          lastMicFrameAt = now;
          micAnalyser.getByteFrequencyData(freq);
          micAnalyser.getFloatTimeDomainData(time);
          onMicFrame?.({ freq, time, sampleRate: micCtx.sampleRate });
        }
        micRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 active only while microphone stream is live
      };
      pump(performance.now());
    } catch (err) {
      stopMicCapture({ transcribe: false });
      onStatus?.('voice.no_mic', err.message);
    } finally {
      micOpening = false;
      micOpenAborted = false;
    }
  }

  function emitSpeech(event, detail) {
    window.dispatchEvent(new CustomEvent('moss-speech-' + event, { detail }));
  }

  const sessionWarm = createSessionWarmManager({
    initialStatus: voiceResident ? 'idle' : 'off',
    isVisitor: () => document.body?.dataset?.authRole === 'C',
    isEnabled: () => voiceResident && ttsEnabled,
    isLive: () => getMode?.() === 'live',
    isHidden: () => document.hidden,
    isSpeechSessionWarm: () => speechSessionWarm,
    getCurrentModelId: () => currentModelId,
    onStatusChange: (status) => {
      window.dispatchEvent(new CustomEvent('moss-speech-warm-state', {
        detail: { status, enabled: voiceResident },
      }));
    },
  });
  const releaseSessionWarm = (nextStatus) => sessionWarm.release(nextStatus);
  const syncSessionWarm = (opts) => sessionWarm.sync(opts);

  function discardPrepared() {
    tts.prepared?.aborter.abort();
    tts.prepared = null;
  }

  function interruptSpeech() {
    const epoch = outputEpoch.nextEpoch();
    const hadOutput = Boolean(tts.source);
    discardPrepared();
    const id = tts.id;
    tts.id = null;
    if (tts.abort) {
      tts.abort.abort();
      tts.abort = null;
    }
    tts.held = null;
    tts.audioEnd = 0;
    tts.spokenText = '';
    tts.speakerRmsAt = performance.now();
    if (!hadOutput) tts.speakerRms = 0;
    if (tts.paused) {
      tts.paused = false;
      tts.ctx?.resume?.().catch(() => {});
    }
    if (tts.source) {
      try { tts.source.stop(); } catch { /* ignore */ }
      try { tts.source.disconnect(); } catch { /* ignore */ }
      tts.source = null;
    }
    cancelAnimationFrame(tts.raf);
    tts.raf = 0;
    const wasActive = tts.active;
    tts.active = false;
    onSpeechFrame?.(null);
    onSpeechState?.({ active: false });
    onCaption?.('');
    onCaptionMeta?.(null);
    if (id) emitSpeech('stop', { id, epoch });
    if (wasActive) onStatus?.('voice.interrupted');
  }

  function pauseSpeech() {
    if (!tts.active || !tts.ctx || tts.ctx.state !== 'running') return false;
    tts.paused = true;
    void tts.ctx.suspend().catch(() => {});
    emitSpeech('pause', { id: tts.id, epoch: outputEpoch.currentEpoch() });
    return true;
  }
  function resumeSpeech() {
    if (!tts.paused || !tts.active || !tts.ctx) return false;
    tts.paused = false;
    void tts.ctx.resume().catch(() => {});
    emitSpeech('resume', { id: tts.id, epoch: outputEpoch.currentEpoch() });
    return true;
  }
  function getRemainingMs() {
    return (!tts.active || !tts.ctx || !tts.audioEnd) ? 0 : Math.max(0, (tts.audioEnd - tts.ctx.currentTime) * 1000);
  }

  function getSpeakerRms() {
    const elapsed = Math.max(0, performance.now() - tts.speakerRmsAt);
    if (tts.source && !tts.paused && elapsed < 100) return tts.speakerRms;
    return elapsed < 450 ? tts.speakerRms * (1 - elapsed / 450) : 0;
  }

  function getRecentSpokenTexts(windowMs = 6000) {
    const now = performance.now();
    const span = Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : 6000;
    return tts.recentSpoken.filter(({ at }) => now - at <= span).map(({ text }) => text);
  }

  function prepareImports() {
    if (document.body?.dataset?.authRole === 'C' || !ttsEnabled || getMode?.() !== 'live' || document.hidden || !document.hasFocus()) return false;
    const now = performance.now();
    if (now - lastImportRequest < 8000) return true;
    lastImportRequest = now;
    void fetch('/api/prepare-speech', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .catch(() => { if (lastImportRequest === now) lastImportRequest = -Infinity; });
    return true;
  }

  function canPrepareDraft() {
    return speechPrepare && ttsEnabled && !tts.active && !draftBusy && draftChat &&
      getMode?.() === 'live' && !document.hidden && document.hasFocus() &&
      document.activeElement === composerEl;
  }

  function clearDraftPreparation() {
    clearTimeout(draftTimer);
    composingDraft = undefined;
  }

  function scheduleDraftPreparation(event) {
    clearTimeout(draftTimer);
    const text = composerEl?.value || '';
    if (!text.trim()) draftPrepared = false;
    if (event.isComposing) {
      if (event.isTrusted) composingDraft = text;
      return;
    }
    const committed = event.type === 'compositionend' && composingDraft === text;
    composingDraft = undefined;
    const chat = draftChat;
    if ((!event.isTrusted && !committed) || draftPrepared || !canPrepareDraft() ||
        !(prepareForReading(text) || prepareForDeviceQuery(text))) return;
    draftTimer = setTimeout(() => {
      if (chat !== draftChat || text !== composerEl?.value || !canPrepareDraft()) return;
      draftPrepared = true;
      prepareImports();
    }, 550);
  }

  composerEl?.addEventListener('input', scheduleDraftPreparation);
  composerEl?.addEventListener('compositionend', scheduleDraftPreparation);
  composerEl?.addEventListener('blur', clearDraftPreparation);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearDraftPreparation();
      if (tts.prepared?.localReading) discardPrepared();
      releaseSessionWarm('idle');
      return;
    }
    syncSessionWarm();
  });
  window.addEventListener('focus', () => syncSessionWarm());
  window.addEventListener('pagehide', () => releaseSessionWarm('idle'));

  function speechContext() {
    if (!tts.ctx || tts.ctx.state === 'closed') {
      tts.ctx = new AudioContext();
      tts.analyser = tts.ctx.createAnalyser();
      tts.analyser.fftSize = 512;
      tts.analyser.smoothingTimeConstant = 0.75;
      tts.analyser.connect(tts.ctx.destination);
      if (speakerDeviceId) void applySpeakerSink(tts.ctx);
    }
    return tts.ctx;
  }

  function unlock() {
    const ctx = speechContext();
    if (ctx.state === 'running') return;
    const resume = ctx.resume().catch(() => {});
    tts.resuming = resume;
    void resume.then(() => { if (tts.resuming === resume) tts.resuming = null; });
  }

  function prepareOutput({ deferred = false } = {}) {
    if (!ttsEnabled || getMode?.() !== 'live') return;
    if (deferred && !tts.ctx) {
      tts.openingOutput ??= new Promise((resolve) => setTimeout(() => {
        prepareOutput();
        tts.openingOutput = null;
        resolve();
      }, 0));
      return;
    }
    try { unlock(); } catch { /* No output device available. */ }
  }

  function activeMediaNodes() {
    const fromCallback = getMediaElements?.() || [];
    const fromDom = [...document.querySelectorAll('#hud-layer audio, #hud-layer video.moss-fui-video, .media-audio')];
    return [...new Set([...fromCallback, ...fromDom])].filter((el) => el?.isConnected);
  }

  async function openSpeechOutput(signal) {
    if (tts.openingOutput) await tts.openingOutput;
    if (signal.aborted) return;
    const ctx = speechContext();
    if (ctx.state === 'running') return;
    await new Promise((resolve, reject) => {
      function finish(error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve();
      }
      function abort() { finish(signal.reason); }
      const timer = setTimeout(() => finish(new Error('Audio output is unavailable')), 1800);
      signal.addEventListener('abort', abort, { once: true });
      (tts.resuming || ctx.resume()).then(() => finish(), finish);
    });
    if (tts.ctx.state !== 'running') throw new Error('Audio output is unavailable');
  }

  async function prepareGreeting(text, { space = roomAmount, signal } = {}) {
    const { sentences } = playbackPlan(text, 'reply');
    if (!sentences.length || signal?.aborted || getMode?.() !== 'live') return 'deferred';
    try {
      const saved = await greetingCache.read(text, space);
      if (saved?.length === sentences.length) return 'ready';
      const clips = await fetchGreetingClips(sentences, space, signal);
      if (!clips) return 'deferred';
      await greetingCache.write(text, space, clips);
      return 'ready';
    } catch {
      return 'deferred';
    }
  }

  const { speakText } = createVoicePlayback({
    tts,
    outputEpoch,
    greetingCache,
    getMode,
    getTtsEnabled: () => ttsEnabled,
    getRoomAmount: () => roomAmount,
    isStreamSpeechReady: () => streamSpeechReady,
    isMicActive: () => micActive,
    canStartOptionalSpeech,
    getActiveMediaNodes: activeMediaNodes,
    openSpeechOutput,
    interruptSpeech,
    emitSpeech,
    onSpeechState,
    onSpeechFrame,
    onCaption,
    onCaptionMeta,
    onStatus,
  });
  const voxArbiter = createVoxArbiter({
    onPreempt() {
      if (tts.active) interruptSpeech();
    },
  });
  const localMatcha = createLocalMatchaPlayback(speakText);

  function userAction(action, payload = {}, state = null, { deferOutput = false, keepSpeech = false } = {}) {
    clearDraftPreparation();
    draftPrepared = false;
    if (['cancel', 'new-chat', 'switch-chat'].includes(action)) {
      if (!keepSpeech) {
        owner = null;
        interruptSpeech();
      }
      return;
    }
    if (action !== 'message' && action !== 'approve') return;
    if (keepSpeech) {
      silenceWeather();
      return;
    }
    interruptSpeech();
    prepareOutput({ deferred: deferOutput });
    if (state) {
      owner = {
        chat: state.chat_id,
        ownerCode: state.owner_code,
        id: payload.turn_id || null,
        text: payload.text,
        weatherRequestId: payload.weatherRequestId,
        previous: new Set((state.turns || []).map((t) => t.id)),
        importsRequested: false,
        prepared: false,
      };
      if (action === 'message' && ttsEnabled && state.speech_prepare === true && prepareForReading(payload.text)) {
        owner.importsRequested = true;
        prepareImports();
      }
    }
  }

  function prepareLeadingSpeech(turn) {
    if (!turn.partial_reply) {
      discardPrepared();
      return;
    }
    if (streamSpeechReady || tts.prepared?.id === turn.id || !ttsEnabled || getMode?.() !== 'live' ||
        turn.narration || explicitRecitation(turn.user)) return;
    if (!tts.ctx && !tts.openingOutput) return;
    const reading = turn.source === 'context' ? turn.local_overview_speech_lead : null;
    if (reading && (document.hidden || !document.hasFocus())) return;
    if (!reading && turn.source !== 'holo') return;
    const candidate = selectLeadingSpeechCandidate(turn, reading);
    if (!candidate) return;
    const { category, first, sentenceLead, emotion } = candidate;
    const aborter = new AbortController();
    const space = roomAmount;
    const response = requestVoice(first, category, false, aborter.signal, space, emotion).then(async (value) => {
      if (value.status === 200 && value.headers.get('Content-Type')?.startsWith('audio/wav')) return value;
      await value.body?.cancel();
      return null;
    }).catch(() => null);
    if (owner && owner.id === turn.id) owner.prepared = true;
    tts.prepared = { id: turn.id, category, first, aborter, response, roomAmount: space, localReading: Boolean(reading), sentenceLead, emotion };
  }

  function silenceWeather(turnId) {
    if (owner && (!turnId || owner.weatherRequestId === turnId)) owner.quietWeather = true;
  }

  function observeState(state, { initial = false, inputBusy = false } = {}) {
    if (draftChat !== state?.chat_id) {
      clearDraftPreparation();
      draftPrepared = false;
      draftChat = state?.chat_id || null;
    }
    draftBusy = (state?.turns || []).some((turn) => ['thinking', 'pending', 'saving'].includes(turn.status));
    speechPrepare = state?.speech_prepare === true;
    speechSessionWarm = state?.speech_session_warm === true;
    currentModelId = state?.model_id || null;
    syncSessionWarm();

    const latest = state?.turns?.at(-1);
    const key = latest ? `${latest.id}:${latest.status}` : null;
    if (initial || !latest) {
      localMatcha.cancel();
      lastSpeechState = key;
      if (tts.prepared && tts.prepared.id !== latest?.id) discardPrepared();
      return;
    }
    if (owner && owner.chat === state.chat_id && !owner.id &&
        latest.user === owner.text && !owner.previous.has(latest.id)) {
      owner.id = latest.id;
    }
    if (tts.prepared && (tts.prepared.id !== latest.id || (owner && owner.chat !== state.chat_id))) {
      discardPrepared();
    }
    const onlineStream = Boolean(currentModelId && currentModelId !== 'local' && !latest.delegated_job
      && !(state.live_ops?.active_tools || []).some((t) => !t?.status || t.status === 'running'));
    const handledByMatcha = localMatcha.observe(latest, state.turns, {
      allowed: owner?.id === latest.id && owner.chat === state.chat_id && owner.ownerCode === state.owner_code &&
        ((currentModelId === 'local' && state.voice_backend?.active === 'cpu_onnx') || onlineStream) &&
        ttsEnabled && getMode?.() === 'live' && !document.hidden &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname),
      onlineStream, canSpeak: () => voxArbiter.canAutoSpeakTurn(latest.id, { doc: document }),
      hasOutput: Boolean(tts.ctx || tts.openingOutput), space: roomAmount,
    });
    if (handledByMatcha) {
      lastSpeechState = key;
      return;
    }
    if (latest.status === 'cancelled') {
      if (tts.id === latest.id || tts.prepared?.id === latest.id) interruptSpeech();
      lastSpeechState = key;
      return;
    }
    if (latest.status === 'thinking') {
      if (speechPrepare && ttsEnabled && !document.hidden && latest.source === 'holo' &&
          (!owner || (owner.id === latest.id && !owner.importsRequested))) {
        if (owner && owner.id === latest.id) owner.importsRequested = true;
        prepareImports();
      }
      prepareLeadingSpeech(latest);
      return;
    }
    if (key === lastSpeechState) return;
    if (!['pending', 'replied', 'saved', 'error'].includes(latest.status)) return;
    if (latest.weather_job && (latest.weather_job.status !== 'completed' || latest.weather_job.late
        || owner?.weatherRequestId !== latest.id || owner.chat !== state.chat_id || owner.ownerCode !== state.owner_code || owner.quietWeather
        || inputBusy || tts.active || document.hidden
        || canStartOptionalSpeech?.() === false)) {
      lastSpeechState = key;
      return;
    }

    const { text, category, expression, narration, emotion } = conversationSpeech(latest, state.turns);
    const words = text || (latest.status === 'saved' && latest.receipt ? '已保存。' : '');
    const obsKey = [latest.id, category, words, expression, emotion, narration && JSON.stringify(narration)].join('\n');
    lastSpeechState = key;
    if (!words) {
      discardPrepared();
      return;
    }
    if (observed.has(obsKey)) return;
    observed.add(obsKey);
    if (observed.size > 64) {
      const oldest = observed.values().next().value;
      observed.delete(oldest);
    }
    const allowEdgeTrim = !latest.media && !latest.transport && !['media', 'transport'].includes(latest.source);
    if (ttsEnabled && getMode?.() === 'live' && voxArbiter.canAutoSpeakTurn(latest.id, { doc: document })) {
      voxArbiter.announceSpeakingStart('vox');
      void speakText(words, {
        category, turnId: latest.id, expression, narration, emotion, emotionMeta: latest.emotion || null, allowEdgeTrim,
      });
    }
  }

  const stopSimMicWatch = watchBestMicChange({
    getPreferredId: () => micDeviceId,
    getActiveDeviceId: () => (micActive ? (activeMicInfo?.deviceId || '') : ''),
    getSkipIds: () => [...simFailedMicIds],
    isTrackLive: () => micStream?.getAudioTracks?.()[0]?.readyState === 'live',
    onDevicesChanged: () => { simFailedMicIds.clear(); },
    onUpgradeOrFailover: ({ reason }) => {
      if (micOpening || !micActive || micHasVoice) return;
      if (reason === 'better_device' || reason === 'unplugged') {
        stopMicCapture({ transcribe: false });
        void startMic();
      }
    },
  });
  const stopSpeakerDeviceWatch = watchAudioDeviceChanges(() => {
    void resolveSpeakerSink().then((effectiveSinkId) => {
      if (!speakerDeviceId && !tts.active && tts.ctx && tts.ctx.state !== 'closed') {
        const oldCtx = tts.ctx;
        tts.ctx = null;
        tts.analyser = null;
        oldCtx.close().catch(() => {});
      } else if (tts.ctx && tts.ctx.state !== 'closed') {
        void applySinkIdToTarget(tts.ctx, effectiveSinkId);
      }
      for (const node of activeMediaNodes()) void applySinkIdToTarget(node, effectiveSinkId);
      window.dispatchEvent(new CustomEvent('moss-speaker-changed', {
        detail: { deviceId: speakerDeviceId, effectiveSinkId },
      }));
    });
  }, { debounceMs: 160 });
  window.addEventListener('pagehide', () => {
    localMatcha.cancel();
    stopSimMicWatch();
    stopSpeakerDeviceWatch();
    voxArbiter.destroy();
  });

  return {
    toggleMic: startMic,
    stopMic: () => stopMicCapture({ transcribe: false }),
    cancelLocalMatchaSpeech: localMatcha.cancel,
    interrupt: () => {
      if (micActive) stopMicCapture({ transcribe: false });
      interruptSpeech();
    },
    stopFor(id) {
      if (tts.id === id) interruptSpeech();
      else if (tts.prepared?.id === id) discardPrepared();
    },
    userAction,
    silenceWeather,
    speakText,
    prepareGreeting,
    prepareOutput,
    prepareImports,
    isOutputReady: () => tts.ctx?.state === 'running',
    isBusy: () => tts.active,
    observeState,
    listMicDevices,
    listSpeakerDevices,
    isSpeakerSinkSupported,
    setSpeakerDevice(id) {
      speakerDeviceId = String(id || '').trim();
      try { localStorage.setItem('moss-fui.speaker', speakerDeviceId); } catch { /* ignore */ }
      if (tts.ctx && tts.ctx.state !== 'closed') void applySpeakerSink(tts.ctx);
      for (const node of activeMediaNodes()) void applySpeakerSink(node);
      window.dispatchEvent(new CustomEvent('moss-speaker-changed', { detail: { deviceId: speakerDeviceId } }));
    },
    getSpeakerDevice: () => speakerDeviceId,
    setActiveMicInfo,
    getActiveMicInfo: () => activeMicInfo,
    isMicActive: () => micActive,
    isSpeaking: () => tts.active,
    getSpeakerRms,
    getRecentSpokenTexts,
    getOutputEpoch: () => outputEpoch.currentEpoch(),
    bumpOutputEpoch: () => outputEpoch.nextEpoch(),
    pauseSpeech,
    resumeSpeech,
    isPaused: () => tts.paused,
    isSpeakingStatement: () => tts.active && isStatementSpeech(tts.spokenText),
    getRemainingMs,
    setTtsEnabled(on, { persist = true } = {}) {
      ttsEnabled = Boolean(on);
      if (persist) writeAutoSpeak(ttsEnabled);
      clearDraftPreparation();
      draftPrepared = false;
      if (!ttsEnabled) interruptSpeech();
      syncSessionWarm({ force: true });
    },
    getTtsEnabled: () => ttsEnabled,
    setVoiceResident(on) {
      voiceResident = Boolean(on);
      try { localStorage.setItem('moss-fui.voice-resident', voiceResident ? 'on' : 'off'); } catch { /* ignore */ }
      sessionWarm.resetRetry();
      syncSessionWarm({ force: true });
    },
    getVoiceResident: () => voiceResident,
    getSessionWarmStatus: () => sessionWarm.getStatus(),
    releaseSessionWarm,
    setSpeechRoomAmount(amount) {
      if (!validRoomAmount(amount)) return;
      roomAmount = amount;
      if (tts.prepared && tts.prepared.roomAmount !== amount) discardPrepared();
      try { localStorage.setItem(SPEECH_ROOM_KEY, String(amount)); } catch { /* ignore */ }
    },
    getSpeechRoomAmount: () => roomAmount,
    setMicDevice(id) {
      micDeviceId = id || '';
      try { localStorage.setItem('moss-fui.mic', micDeviceId); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('moss-mic-changed', { detail: activeMicInfo }));
    },
    getMicDevice: () => micDeviceId,
    setWakeEnabled(on) { wakeEnabled = Boolean(on); },
    setBargeInEnabled(on) { bargeInEnabled = Boolean(on); },
    setStreamSpeechReady(on) { streamSpeechReady = Boolean(on); },
  };
}
