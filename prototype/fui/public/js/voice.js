import {
  conversationSpeech, explicitRecitation, expressiveText, isVerseCategory,
} from '/static/speech-delivery.js?v=v5-erhua';
import { createGreetingAudioCache } from './prepared-greeting.js';
import { openBestMicStream, rankMicDevices, watchBestMicChange } from './mic-selector.js';
import { createOutputEpoch, isStatementSpeech } from './duplex-policy.js';
import {
  SPEECH_ROOM_KEY,
  buildActiveMicInfo,
  canBatchSentencePair,
  computePcmRms,
  createSessionWarmManager,
  encodePcmWav,
  fetchGreetingClips,
  fetchSpeakBatch,
  fetchWavResponse,
  leadingReplySilence,
  playbackPlan,
  prefetchSlot,
  prepareForDeviceQuery,
  prepareForReading,
  quietEdges,
  requestVoice,
  resolvePreparedLead,
  selectLeadingSpeechCandidate,
  stripWakePrefix,
  timedCaptions,
  validRoomAmount,
  waitForPause,
} from './voice-audio-utils.js';

/**
 * Voice I/O Engine for MOSS 550W Console.
 *
 * - Microphone input (simulated fallback): 16 kHz mono PCM WAV capture with Web Audio AnalyserNode.
 *   (Live duplex capture is orchestrated by duplex-voice.js / agent-voice.moss.js.)
 * - Speech output: OmniVoice TTS playback via POST /api/speak & /api/speak-batch with
 *   Chinese/verse segmentation, explicit narration & inline [pause] cues, leading zero-silence
 *   skip, inter-segment quiet-edge trimming, early lead/first-paragraph pre-synthesis,
 *   draft/thinking pre-import, cached short music cues with background full-title warming,
 *   automatic media ducking, audio-synced timed captions, live AnalyserNode FFT feed,
 *   and instant interrupt.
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
    ttsEnabled = (localStorage.getItem('moss-fui.tts') ?? localStorage.getItem('moss.voice.enabled')) !== 'off';
    voiceResident = localStorage.getItem('moss-fui.voice-resident') !== 'off';
    const saved = localStorage.getItem(SPEECH_ROOM_KEY);
    if (saved !== null && /^\d{1,3}$/.test(saved) && validRoomAmount(Number(saved))) roomAmount = Number(saved);
  } catch { /* ignore */ }
  let micDeviceId = '';
  try { micDeviceId = localStorage.getItem('moss-fui.mic') || ''; } catch { /* ignore */ }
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

  // TTS output & pre-preparation state
  let ttsCtx = null;
  let ttsAnalyser = null;
  let ttsResuming = null;
  let openingOutput = null;
  let ttsSource = null;
  let ttsAbort = null;
  let ttsId = null;
  let speechCounter = 0;
  let ttsActive = false;
  let ttsRaf = 0;
  const outputEpoch = createOutputEpoch(0);
  let speechPaused = false;
  let currentAudioEnd = 0;
  let currentSpokenText = '';
  let lastSpeechState = null;
  let lastImportRequest = -Infinity;
  let speechPrepare = false;
  let speechSessionWarm = false;
  let currentModelId = null;
  let draftChat = null;
  let draftBusy = false;
  let draftPrepared = false;
  let draftTimer = 0;
  let composingDraft;
  let owner = null;
  let prepared = null;
  let held = null;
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
    if (ttsActive && !bargeInEnabled) interruptSpeech();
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

      const handlePcmFrame = (input) => {
        if (!micActive || !input?.length) return;
        micChunks.push(new Float32Array(input));
        const rms = computePcmRms(input);
        const now = performance.now();
        if (rms > 0.022) {
          micHasVoice = true;
          micVoiceStreak += 1;
          micSpokeAt = now;
          if (ttsActive && micVoiceStreak >= 3) interruptSpeech();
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
      const pump = () => {
        if (!micActive || !micAnalyser) return;
        micAnalyser.getByteFrequencyData(freq);
        micAnalyser.getFloatTimeDomainData(time);
        onMicFrame?.({ freq, time, sampleRate: micCtx.sampleRate });
        micRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 active only while microphone stream is live
      };
      pump();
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
    prepared?.aborter.abort();
    prepared = null;
  }

  function interruptSpeech() {
    const epoch = outputEpoch.nextEpoch();
    discardPrepared();
    const id = ttsId;
    ttsId = null;
    if (ttsAbort) {
      ttsAbort.abort();
      ttsAbort = null;
    }
    held = null;
    currentAudioEnd = 0;
    currentSpokenText = '';
    if (speechPaused) {
      speechPaused = false;
      ttsCtx?.resume?.().catch(() => {});
    }
    if (ttsSource) {
      try { ttsSource.stop(); } catch { /* ignore */ }
      try { ttsSource.disconnect(); } catch { /* ignore */ }
      ttsSource = null;
    }
    cancelAnimationFrame(ttsRaf);
    ttsRaf = 0;
    const wasActive = ttsActive;
    ttsActive = false;
    onSpeechFrame?.(null);
    onSpeechState?.({ active: false });
    onCaption?.('');
    onCaptionMeta?.(null);
    if (id) emitSpeech('stop', { id, epoch });
    if (wasActive) onStatus?.('voice.interrupted');
  }

  function pauseSpeech() {
    if (!ttsActive || !ttsCtx || ttsCtx.state !== 'running') return false;
    speechPaused = true;
    void ttsCtx.suspend().catch(() => {});
    emitSpeech('pause', { id: ttsId, epoch: outputEpoch.currentEpoch() });
    return true;
  }
  function resumeSpeech() {
    if (!speechPaused || !ttsActive || !ttsCtx) return false;
    speechPaused = false;
    void ttsCtx.resume().catch(() => {});
    emitSpeech('resume', { id: ttsId, epoch: outputEpoch.currentEpoch() });
    return true;
  }
  function getRemainingMs() {
    return (!ttsActive || !ttsCtx || !currentAudioEnd) ? 0 : Math.max(0, (currentAudioEnd - ttsCtx.currentTime) * 1000);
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
    return speechPrepare && ttsEnabled && !ttsActive && !draftBusy && draftChat &&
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
      if (prepared?.localReading) discardPrepared();
      releaseSessionWarm('idle');
      return;
    }
    syncSessionWarm();
  });
  window.addEventListener('focus', () => syncSessionWarm());
  window.addEventListener('pagehide', () => releaseSessionWarm('idle'));

  function speechContext() {
    if (!ttsCtx || ttsCtx.state === 'closed') {
      ttsCtx = new AudioContext();
      ttsAnalyser = ttsCtx.createAnalyser();
      ttsAnalyser.fftSize = 512;
      ttsAnalyser.smoothingTimeConstant = 0.75;
      ttsAnalyser.connect(ttsCtx.destination);
    }
    return ttsCtx;
  }

  function unlock() {
    const ctx = speechContext();
    if (ctx.state === 'running') return;
    const resume = ctx.resume().catch(() => {});
    ttsResuming = resume;
    void resume.then(() => { if (ttsResuming === resume) ttsResuming = null; });
  }

  function prepareOutput({ deferred = false } = {}) {
    if (!ttsEnabled || getMode?.() !== 'live') return;
    if (deferred && !ttsCtx) {
      openingOutput ??= new Promise((resolve) => setTimeout(() => {
        prepareOutput();
        openingOutput = null;
        resolve();
      }, 0));
      return;
    }
    try { unlock(); } catch { /* No output device available. */ }
  }

  async function openSpeechOutput(signal) {
    if (openingOutput) await openingOutput;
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
      (ttsResuming || ctx.resume()).then(() => finish(), finish);
    });
    if (ttsCtx.state !== 'running') throw new Error('Audio output is unavailable');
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

  function activeMediaNodes() {
    const fromCallback = getMediaElements?.() || [];
    const fromDom = [...document.querySelectorAll('#hud-layer audio, #hud-layer video.moss-fui-video, .media-audio')];
    return [...new Set([...fromCallback, ...fromDom])].filter((el) => el?.isConnected);
  }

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
    if (prepared?.id === turn.id || !ttsEnabled || getMode?.() !== 'live' ||
        turn.narration || explicitRecitation(turn.user)) return;
    if (!ttsCtx && !openingOutput) return;
    const reading = turn.source === 'context' ? turn.local_overview_speech_lead : null;
    if (reading && (document.hidden || !document.hasFocus())) return;
    if (!reading && turn.source !== 'holo') return;
    const candidate = selectLeadingSpeechCandidate(turn, reading);
    if (!candidate) return;
    const { category, first, sentenceLead } = candidate;
    const aborter = new AbortController();
    const space = roomAmount;
    const response = requestVoice(first, category, false, aborter.signal, space).then(async (value) => {
      if (value.status === 200 && value.headers.get('Content-Type')?.startsWith('audio/wav')) return value;
      await value.body?.cancel();
      return null;
    }).catch(() => null);
    if (owner && owner.id === turn.id) owner.prepared = true;
    prepared = { id: turn.id, category, first, aborter, response, roomAmount: space, localReading: Boolean(reading), sentenceLead };
  }

  async function speakText(text, {
    category = 'reply',
    turnId = null,
    optional = false,
    signal,
    space = roomAmount,
    useGreetingCache = false,
    expression = undefined,
    narration = undefined,
    allowEdgeTrim = true,
    replaying = false,
  } = {}) {
    if (category === 'greeting') { category = 'reply'; optional = true; }
    if (!ttsEnabled) {
      if (optional) onStatus?.('voice.disabled');
      return 'disabled';
    }
    if (!text?.trim() || signal?.aborted) return 'stopped';
    if (getMode?.() !== 'live') {
      onStatus?.('voice.unavailable');
      return 'unavailable';
    }
    if (optional && (ttsActive || micActive || canStartOptionalSpeech?.() === false)) {
      onStatus?.('voice.busy');
      return 'busy';
    }

    const { sentences: plannedSentences, finalPause } = playbackPlan(text, category, narration);
    if (!plannedSentences.length) return 'unavailable';
    const { sentences, firstSpoken, lead } = resolvePreparedLead(plannedSentences, prepared, {
      turnId, category, space, expression, narration, replaying, useGreetingCache,
    });
    const trim = allowEdgeTrim && ['reply', 'warm'].includes(category) && !expression &&
      sentences.length > 1 && firstSpoken === sentences[0].spoken;
    const trimLead = allowEdgeTrim && ['reply', 'warm'].includes(category) && !expression && !narration && !replaying && !useGreetingCache;
    if (lead) prepared = null;

    interruptSpeech();
    const myEpoch = outputEpoch.currentEpoch();
    const id = turnId || `fui-voice-${++speechCounter}`;
    const controller = lead?.aborter ?? new AbortController();
    const cancel = () => {
      if (ttsAbort === controller) interruptSpeech();
    };
    ttsId = id;
    ttsAbort = controller;
    ttsActive = true;
    signal?.addEventListener('abort', cancel, { once: true });
    emitSpeech('pending', { id });
    onStatus?.('voice.preparing');

    const ducked = new Map();
    function duckMusic(mediaEl) {
      if (!mediaEl || ducked.has(mediaEl)) return;
      const original = mediaEl.volume;
      const level = Math.min(original, 0.15);
      let adjusted = false;
      const observeVolume = () => { if (mediaEl.volume !== level) adjusted = true; };
      const restore = () => {
        if (ducked.get(mediaEl) !== restore) return;
        ducked.delete(mediaEl);
        mediaEl.removeEventListener('volumechange', observeVolume);
        if (!adjusted && mediaEl.volume === level) mediaEl.volume = original;
      };
      mediaEl.addEventListener('volumechange', observeVolume);
      ducked.set(mediaEl, restore);
      mediaEl.volume = level;
    }
    function restoreMusic() {
      for (const restore of ducked.values()) restore();
    }
    const onLateMediaStart = (ev) => {
      if (controller.signal.aborted || !ttsActive) return;
      const el = ev.detail?.element;
      if (el && !el.paused) duckMusic(el);
      else {
        for (const node of activeMediaNodes()) if (!node.paused) duckMusic(node);
      }
    };
    window.addEventListener('moss-media-start', onLateMediaStart, { signal: controller.signal });
    controller.signal.addEventListener('abort', restoreMusic, { once: true });

    let outcome = 'stopped';
    let savedGreeting = null;
    let resolveFinish;
    const finishedPromise = new Promise((resolve) => { resolveFinish = resolve; });
    held = { id, promise: finishedPromise };

    try {
      await openSpeechOutput(controller.signal);
      if (useGreetingCache) {
        const clips = await greetingCache.read(text, space);
        if (clips?.length === sentences.length) savedGreeting = clips;
      }
      if (controller.signal.aborted) return 'stopped';

      const allowsPair = !useGreetingCache && (isVerseCategory(category) || ['reply', 'warm'].includes(category));
      let batchAvailable = false;
      let batchFailed = false;

      async function prepareOne(index) {
        const { spoken, caption } = sentences[index];
        const voiceText = index === 0 && !isVerseCategory(category) ? expressiveText(spoken, expression) : spoken;
        if (savedGreeting?.[index]) {
          const audio = await ttsCtx.decodeAudioData(await savedGreeting[index].arrayBuffer());
          return { audio, caption, shortCue: false };
        }
        const automatic = category === 'media' && !replaying && sentences.length === 1;
        const earlyResp = index === 0 ? await lead?.response : null;
        if (controller.signal.aborted) throw controller.signal.reason;
        const resp = earlyResp ?? await fetchWavResponse(voiceText, category, space, controller.signal, automatic);
        batchAvailable = allowsPair && resp.headers.get('X-MOSS-Batch-Capable') === '1';
        const shortCue = resp.headers.get('X-MOSS-Announcement') === 'short';
        if (shortCue && turnId) {
          let warmed = false;
          let warmTimer = 0;
          const warm = (ev) => {
            if (warmed || ev.detail?.turnId !== turnId) return;
            warmed = true;
            clearTimeout(warmTimer);
            window.removeEventListener('moss-media-start', warm);
            void finishedPromise.then(() => {
              if (outcome === true) {
                return requestVoice(voiceText, category, false, undefined, space)
                  .then((r) => r.body?.cancel()).catch(() => {});
              }
            }).catch(() => {});
          };
          const alreadyPlaying = activeMediaNodes().some((n) => !n.paused && !n.ended);
          if (alreadyPlaying) {
            warm({ detail: { turnId } });
          } else {
            window.addEventListener('moss-media-start', warm);
            warmTimer = setTimeout(() => window.removeEventListener('moss-media-start', warm), 12000);
          }
        }
        const audio = await ttsCtx.decodeAudioData(await resp.arrayBuffer());
        if (!outputEpoch.isCurrent(myEpoch)) throw new DOMException('Stale output epoch', 'AbortError');
        return { audio, caption, shortCue };
      }

      async function preparePair(index) {
        const parts = sentences.slice(index, index + 2);
        const res = await fetchSpeakBatch(parts, {
          category, space, signal: controller.signal, decodeAudioData: (buf) => ttsCtx.decodeAudioData(buf),
        });
        if (!res.ok) {
          batchFailed = true;
          return null;
        }
        batchAvailable = res.batchAvailable;
        return res.decoded;
      }

      const queue = [prefetchSlot(prepareOne(0))];
      let audioEnd = null;

      async function pauseIfNeeded(ms) {
        const elapsed = audioEnd === null ? 0 : Math.max(0, (ttsCtx.currentTime - audioEnd) * 1000);
        if (ms <= elapsed) return;
        await waitForPause(ms - elapsed, controller.signal);
      }

      function fillQueue(index, playingSeconds) {
        if (queue.length || index >= sentences.length) return;
        const parts = sentences.slice(index, index + 2);
        if (batchAvailable && !batchFailed && canBatchSentencePair(parts, playingSeconds)) {
          const pair = preparePair(index);
          const first = pair.then((value) => (value ? value[0] : prepareOne(index)));
          const second = pair.then((value) => (value ? value[1] : first.then(() => prepareOne(index + 1))));
          queue.push(prefetchSlot(first), prefetchSlot(second));
        } else {
          queue.push(prefetchSlot(prepareOne(index)));
        }
      }

      for (let index = 0; index < sentences.length; index++) {
        const next = queue.shift();
        if (index && !next.ready) {
          emitSpeech('pending', { id, sentence: index + 1, count: sentences.length });
        }
        await next.done;
        if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
        if (next.error) throw next.error;

        const { audio, caption, shortCue } = next.value;
        fillQueue(index + 1, audio.duration);
        if (sentences[index].pauseBefore) {
          await pauseIfNeeded(sentences[index].pauseBefore);
          if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
        }

        const src = ttsCtx.createBufferSource();
        src.buffer = audio;
        const edges = trim && !shortCue ? quietEdges(audio) : { head: 0, tail: 0 };
        const nextSentence = sentences[index + 1];
        const offset = sentences[index].pauseBefore ? 0
          : index ? edges.head : (trimLead && !shortCue ? leadingReplySilence(audio) : 0);
        const tail = nextSentence && !nextSentence.pauseBefore ? edges.tail : 0;
        const gain = offset || tail ? ttsCtx.createGain() : null;
        if (gain) src.connect(gain).connect(ttsAnalyser);
        else src.connect(ttsAnalyser);
        ttsSource = src;

        for (const mediaNode of activeMediaNodes()) {
          if (!mediaNode.paused) duckMusic(mediaNode);
        }

        const clock = ttsCtx.currentTime;
        const fade = 0.004;
        if (offset) {
          gain.gain.setValueAtTime(0, clock);
          gain.gain.linearRampToValueAtTime(1, clock + fade);
        }
        const duration = audio.duration - offset;
        audioEnd = clock + duration;
        const fullCaption = shortCue ? '为你播放。' : caption;
        const cues = timedCaptions(fullCaption, category, audio, offset);
        let cueIdx = 0;
        let lastProgress = -1;
        let lastMetaAt = -1;
        const timing = {
          id,
          text: fullCaption,
          category,
          sentence: index + 1,
          count: sentences.length,
          seconds: duration,
          shortCue,
        };
        const buildCaptionMeta = (pos) => {
          const cue = cues[cueIdx];
          const startAt = cue?.at || 0;
          const endAt = cueIdx + 1 < cues.length ? cues[cueIdx + 1].at : Math.max(startAt + 0.05, timing.seconds);
          const progress = Math.min(1, Math.max(0, (pos - startAt) / Math.max(0.05, endAt - startAt)));
          const cueCount = sentences.length > 1 ? sentences.length : cues.length;
          const cueIndex = sentences.length > 1 ? index : cueIdx;
          return { text: cue?.text || '', progress, cueIndex, cueCount, category };
        };

        const successor = queue[0];
        if (tail && successor) {
          void successor.done.then(() => {
            if (successor.error || controller.signal.aborted || ttsSource !== src) return;
            const tailFade = 0.018;
            const stopAt = Math.max(clock + duration - tail, ttsCtx.currentTime + tailFade + 0.006);
            if (stopAt >= audioEnd - 0.015) return;
            gain.gain.setValueAtTime(1, stopAt - tailFade);
            gain.gain.linearRampToValueAtTime(0, stopAt);
            src.stop(stopAt);
            audioEnd = stopAt;
            timing.seconds = stopAt - clock;
          });
        }

        await new Promise((resolve, reject) => {
          const freq = new Uint8Array(ttsAnalyser.frequencyBinCount);
          const time = new Float32Array(ttsAnalyser.fftSize);
          const pump = () => {
            if (!ttsActive || ttsSource !== src || !ttsAnalyser) return;
            ttsAnalyser.getByteFrequencyData(freq);
            ttsAnalyser.getFloatTimeDomainData(time);
            onSpeechFrame?.({ freq, time, sampleRate: ttsCtx.sampleRate });
            const position = Math.min(timing.seconds, Math.max(0, ttsCtx.currentTime - clock));
            const prevCue = cueIdx;
            while (cueIdx + 1 < cues.length && position >= cues[cueIdx + 1].at) cueIdx++;
            if (cueIdx !== prevCue) {
              const meta = buildCaptionMeta(position);
              onCaption?.(meta.text);
              onCaptionMeta?.(meta);
              emitSpeech('progress', { ...timing, position, progress: meta.progress, cueIndex: meta.cueIndex, cueCount: meta.cueCount, caption: meta.text });
              lastProgress = position;
              lastMetaAt = position;
            } else {
              if (position - lastMetaAt >= 0.075) {
                onCaptionMeta?.(buildCaptionMeta(position));
                lastMetaAt = position;
              }
              if (position - lastProgress >= 0.24) {
                const meta = buildCaptionMeta(position);
                emitSpeech('progress', { ...timing, position, progress: meta.progress, cueIndex: meta.cueIndex, cueCount: meta.cueCount, caption: meta.text });
                lastProgress = position;
              }
            }
            ttsRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 active only while TTS buffer is playing
          };

          let finished = false;
          const finish = (error) => {
            if (finished) return;
            finished = true;
            controller.signal.removeEventListener('abort', abort);
            try { src.disconnect(); } catch { /* ignore */ }
            try { gain?.disconnect(); } catch { /* ignore */ }
            if (ttsSource === src) {
              ttsSource = null;
              cancelAnimationFrame(ttsRaf);
              ttsRaf = 0;
              onSpeechFrame?.(null);
            }
            if (error) reject(error);
            else resolve();
          };
          const abort = () => {
            try { src.stop(); } catch { /* ignore */ }
            finish();
          };
          src.onended = () => finish();
          controller.signal.addEventListener('abort', abort, { once: true });

          try {
            if (offset) src.start(0, offset);
            else src.start();
          } catch (error) {
            finish(error);
            return;
          }
          currentAudioEnd = audioEnd;
          currentSpokenText = fullCaption;
          onSpeechState?.({ active: true, turnId: id });
          onStatus?.('voice.speaking');
          const startMeta = buildCaptionMeta(0);
          onCaption?.(startMeta.text);
          onCaptionMeta?.(startMeta);
          emitSpeech('start', { ...timing, epoch: myEpoch, statement: isStatementSpeech(fullCaption), position: 0, progress: startMeta.progress, cueIndex: startMeta.cueIndex, cueCount: startMeta.cueCount, caption: startMeta.text });
          pump();
        });
        if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
      }

      if (finalPause) {
        await pauseIfNeeded(finalPause);
        if (controller.signal.aborted) return 'stopped';
      }
      emitSpeech('end', { id });
      outcome = true;
      return outcome;
    } catch {
      if (controller.signal.aborted) return 'stopped';
      emitSpeech('error', { id });
      outcome = 'unavailable';
      return outcome;
    } finally {
      window.removeEventListener('moss-media-start', onLateMediaStart);
      controller.signal.removeEventListener('abort', restoreMusic);
      restoreMusic();
      resolveFinish?.();
      controller.abort();
      signal?.removeEventListener('abort', cancel);
      if (ttsAbort === controller) {
        ttsId = null;
        ttsAbort = null;
        ttsActive = false;
        speechPaused = false;
        currentAudioEnd = 0;
        currentSpokenText = '';
        held = null;
        onSpeechFrame?.(null);
        onSpeechState?.({ active: false });
        onCaption?.('');
        onCaptionMeta?.(null);
        onStatus?.(outcome === 'unavailable' ? 'voice.unavailable' : 'voice.ready');
      }
    }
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
      lastSpeechState = key;
      if (prepared && prepared.id !== latest?.id) discardPrepared();
      return;
    }
    if (owner && owner.chat === state.chat_id && !owner.id &&
        latest.user === owner.text && !owner.previous.has(latest.id)) {
      owner.id = latest.id;
    }
    if (prepared && (prepared.id !== latest.id || (owner && owner.chat !== state.chat_id))) {
      discardPrepared();
    }
    if (latest.status === 'cancelled') {
      if (ttsId === latest.id || prepared?.id === latest.id) interruptSpeech();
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
        || inputBusy || ttsActive || document.hidden
        || canStartOptionalSpeech?.() === false)) {
      lastSpeechState = key;
      return;
    }

    const { text, category, expression, narration } = conversationSpeech(latest, state.turns);
    const words = text || (latest.status === 'saved' && latest.receipt ? '已保存。' : '');
    const obsKey = [latest.id, category, words, expression, narration && JSON.stringify(narration)].join('\n');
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
    if (ttsEnabled && getMode?.() === 'live') {
      void speakText(words, { category, turnId: latest.id, expression, narration, allowEdgeTrim });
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
  window.addEventListener('pagehide', stopSimMicWatch);

  return {
    toggleMic: startMic,
    stopMic: () => stopMicCapture({ transcribe: false }),
    interrupt: () => {
      if (micActive) stopMicCapture({ transcribe: false });
      interruptSpeech();
    },
    stopFor(id) {
      if (ttsId === id) interruptSpeech();
      else if (prepared?.id === id) discardPrepared();
    },
    userAction,
    silenceWeather,
    speakText,
    prepareGreeting,
    prepareOutput,
    prepareImports,
    isOutputReady: () => ttsCtx?.state === 'running',
    isBusy: () => ttsActive,
    observeState,
    listMicDevices,
    setActiveMicInfo,
    getActiveMicInfo: () => activeMicInfo,
    isMicActive: () => micActive,
    isSpeaking: () => ttsActive,
    getOutputEpoch: () => outputEpoch.currentEpoch(),
    bumpOutputEpoch: () => outputEpoch.nextEpoch(),
    pauseSpeech,
    resumeSpeech,
    isPaused: () => speechPaused,
    isSpeakingStatement: () => ttsActive && isStatementSpeech(currentSpokenText),
    getRemainingMs,
    setTtsEnabled(on) {
      ttsEnabled = Boolean(on);
      try {
        localStorage.setItem('moss-fui.tts', ttsEnabled ? 'on' : 'off');
        localStorage.setItem('moss.voice.enabled', ttsEnabled ? 'on' : 'off');
      } catch { /* ignore */ }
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
      if (prepared && prepared.roomAmount !== amount) discardPrepared();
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
  };
}
