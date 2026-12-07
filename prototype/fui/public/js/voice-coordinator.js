/**
 * MOSS 550W Voice & Acoustic Coordinator.
 * Owns opening greeting pre-warm, room acoustics audition, duplex voice I/O wiring,
 * mic ducking, microphone/speaker UI sync, and the global meeting mute kill-switch.
 * Pure factory injection — all DOM nodes supplied via els.
 */
import { isExplicitPlaybackControl } from './dialogue.js';
import { createDeferredSpeakQueue } from './duplex-policy.js';
import { createDuplexVoice } from './duplex-voice.js';
import { t } from './i18n.js';
import { createRealtimeLiveClient } from './realtime-live-client.js';
import { createVoiceEngine } from './voice.js';
import { createVoiceSettingsAudio } from './voice-settings-audio.js';

export function createVoiceCoordinator({
  els = {},
  api,
  badge,
  stage,
  telemetry,
  hudPopups,
  opening,
  statusDeck,
  getDialogue,
  getBenBen,
  getAuthPrefs,
  isWorking,
  onVoiceTelemetry,
  reportFailure,
}) {
  const {
    muteStripBtn,
    stageZenMicBtn,
    voiceLiveBtn,
  } = els;

  const liveBtn = voiceLiveBtn || null;
  const deferredQueue = createDeferredSpeakQueue({ maxRemainingMs: 20 });
  const prevDelegatedStates = new Map();
  let deferredPollTimer = 0;
  let realtimeActive = false;
  let connectGen = 0;
  let realtimeInfo = { available: false, model: '', host: '', reason: '' };
  let backendsProbed = false;
  let backendsFetching = false;
  let voiceBackend = 'omnivoice';
  let cpuStreamingCapable = false;
  let residentGpuBackend = null;
  let smartTurnReady = false;
  let realtimeEpoch = 0;
  let lastDuplexStatus = '';
  let lastTelemetrySig = '';
  let voiceprintHintTimer = 0;

  let voiceMicActive = false;
  let voiceSpeaking = false;
  let speechPaused = false;
  let activeEmotion = null;
  let meetingMuted = false;
  let preMuteTts = true;
  let micDuckedEls = [];

  const settingsAudio = createVoiceSettingsAudio({
    doc: document, api, badge, opening, hudPopups, isWorking, els,
    getVoice: () => voice,
  });

  function normalizeEmotionMeta(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
      const id = raw.trim().toLowerCase();
      return id ? { id, label_zh: '', label_en: '', state: 'data' } : null;
    }
    if (typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim().toLowerCase();
    if (!id) return null;
    return {
      id,
      label_zh: String(raw.label_zh || '').trim(),
      label_en: String(raw.label_en || '').trim(),
      state: String(raw.state || 'data').trim().toLowerCase() || 'data',
    };
  }

  /* ── Mic Ducking, Audio Frames & Duplex Voice Engine ── */
  function buildVoiceTelemetry() {
    const queueCount = deferredQueue.size();
    const paused = Boolean(speechPaused || voice?.isPaused?.());
    const live = Boolean(realtimeActive);
    const speaking = Boolean(voiceSpeaking);
    const listening = Boolean(voiceMicActive);
    const backchannel = !paused && lastDuplexStatus === 'voice.resumed';
    const bargeIn = lastDuplexStatus === 'voice.interrupted' && (speaking || listening || live);
    const localEpoch = Number(voice?.getOutputEpoch?.() || 0);
    const epoch = live ? Math.max(realtimeEpoch, localEpoch) : localEpoch;
    let phase = 'idle';
    if (live) phase = speaking ? 'speaking' : 'live';
    else if (paused) phase = 'paused';
    else if (backchannel) phase = 'backchannel';
    else if (bargeIn) phase = 'barge_in';
    else if (speaking) phase = 'speaking';
    else if (listening) phase = 'listening';
    else if (queueCount > 0) phase = 'queued';
    const active = speaking || listening || live || paused || backchannel || bargeIn || queueCount > 0;
    return {
      active,
      speaking,
      listening,
      live,
      paused,
      backchannel,
      bargeIn,
      phase,
      epoch,
      queueCount,
      emotion: activeEmotion,
      backend: voiceBackend || 'omnivoice',
      residentGpuBackend,
      smartTurnReady,
      realtimeAvailable: Boolean(realtimeInfo.available),
      realtimeModel: realtimeInfo.model || '',
    };
  }

  function emitVoiceTelemetry() {
    if (typeof onVoiceTelemetry !== 'function') return;
    const snap = buildVoiceTelemetry();
    const sig = JSON.stringify(snap);
    if (sig === lastTelemetrySig) return;
    lastTelemetrySig = sig;
    onVoiceTelemetry(snap);
  }

  function syncVoiceUi(statusKey, extra = '') {
    if (statusKey && voiceprintHintTimer) {
      clearTimeout(voiceprintHintTimer);
      voiceprintHintTimer = 0;
    }
    if (statusKey === 'voice.voiceprint_ignored') {
      voiceprintHintTimer = setTimeout(() => {
        voiceprintHintTimer = 0;
        syncVoiceUi();
      }, 2600);
    }
    statusKey ??= voiceprintHintTimer ? 'voice.voiceprint_ignored'
      : voiceSpeaking ? 'voice.speaking' : realtimeActive ? 'voice.live_active' : voiceMicActive ? 'voice.listening' : 'voice.ready';
    const canInterrupt = voiceMicActive || realtimeActive || voice.isBusy?.() || voiceSpeaking || Boolean(isWorking?.()) || hudPopups.hasPlayingMedia();
    getDialogue()?.setVoiceUi({ micActive: voiceMicActive, canInterrupt, statusKey, extra });
    if (stageZenMicBtn) stageZenMicBtn.setAttribute('aria-pressed', String(voiceMicActive));
  }

  function onMicState({ active }) {
    if (active) settingsAudio.pauseActiveGreeting();
    voiceMicActive = active;
    for (const el of micDuckedEls) {
      if (el && typeof el.dataset?.mossPreDuckVol === 'string') {
        el.volume = Number(el.dataset.mossPreDuckVol) || 1;
        delete el.dataset.mossPreDuckVol;
      }
    }
    micDuckedEls = [];
    if (active) {
      for (const el of (hudPopups.getMediaElements?.() || [])) {
        if (el && !el.paused && el.volume > 0.28) {
          el.dataset.mossPreDuckVol = String(el.volume);
          el.volume = 0.25;
          micDuckedEls.push(el);
        }
      }
    }
    getBenBen()?.updateContext({ micActive: active });
    syncVoiceUi();
    statusDeck.updateBannerAndStage();
    emitVoiceTelemetry();
  }

  function onMicFrame(frame) {
    telemetry.updateAudioChannel('mic', frame);
    stage.pushAudioFrame('listening', frame);
    if (frame?.rms != null) getBenBen()?.setAudioLevel(frame.rms * 3.2);
  }

  const voiceOutput = createVoiceEngine({
    getMode: () => api.getMode(),
    canStartOptionalSpeech: () => !isWorking?.() && !hudPopups.hasPlayingMedia(),
    getMediaElements: () => hudPopups.getMediaElements?.() || [],
    onMicState,
    onMicFrame,
    onSpeechState({ active, emotion }) {
      voiceSpeaking = active;
      if (active && emotion) activeEmotion = normalizeEmotionMeta(emotion) || activeEmotion;
      if (!active) {
        speechPaused = false;
        if (lastDuplexStatus === 'voice.resumed') lastDuplexStatus = '';
      }
      if (active && lastDuplexStatus === 'voice.interrupted') lastDuplexStatus = '';
      hudPopups.notifySpeechState?.({ active });
      getBenBen()?.updateContext({ speaking: active });
      syncVoiceUi();
      statusDeck.updateBannerAndStage();
      emitVoiceTelemetry();
    },
    onSpeechFrame(frame) {
      telemetry.updateAudioChannel('moss', frame);
      stage.pushAudioFrame('speaking', frame);
      if (frame?.rms != null) getBenBen()?.setAudioLevel(frame.rms * 3.0);
    },
    onCaptionMeta(meta) {
      stage.setCaption(meta);
    },
    onTranscribed(text) {
      void getDialogue()?.submitText(text, { spoken: true });
    },
    onStatus(key, extra = '') {
      if (key === 'voice.preparing') hudPopups.notifySpeechState?.({ active: false, preparing: true });
      else if (key === 'voice.ready' || key === 'voice.unavailable' || key === 'voice.disabled' || key === 'voice.interrupted') {
        hudPopups.notifySpeechState?.({ active: voiceSpeaking, preparing: false });
      }
      if (key === 'voice.resumed' || key === 'voice.interrupted') lastDuplexStatus = key;
      else if (key === 'voice.ready') lastDuplexStatus = '';
      let displayExtra = extra;
      if (key === 'voice.speaking' && extra) {
        if (!activeEmotion || activeEmotion.id !== extra) activeEmotion = normalizeEmotionMeta(extra);
        const emoKey = `emotion.${extra}`;
        const translated = t(emoKey);
        displayExtra = extra === 'calm' ? '' : (translated !== emoKey ? translated : extra);
      }
      syncVoiceUi(key, displayExtra);
      emitVoiceTelemetry();
    },
  });

  const voice = createDuplexVoice(voiceOutput, {
    getMode: () => api.getMode(),
    getState: () => api.getState(),
    onTranscript: (text, context) => getDialogue()?.submitText(text, context),
    onMicState,
    onMicFrame,
    onStatus: (key, extra = '') => {
      if (key === 'voice.resumed' || key === 'voice.interrupted') lastDuplexStatus = key;
      else if (key === 'voice.ready') lastDuplexStatus = '';
      syncVoiceUi(key, extra);
      emitVoiceTelemetry();
    },
    focusComposer: () => getDialogue()?.focusInput(),
    targetsPlayback: (instruction) => isExplicitPlaybackControl(instruction) && hudPopups.hasPlayingMedia(),
  });

  /* ── Cloud Realtime LIVE Full-Duplex Channel (/ws/realtime-duplex) ── */
  const realtimeClient = createRealtimeLiveClient({
    getMicDeviceId: () => voice.getMicDevice(),
    getSpeakerDeviceId: () => voice.getSpeakerDevice?.() || '',
    onActiveMicInfo: (track, meta) => voice.setActiveMicInfo?.(track, meta),
    onMicFrame,
    onAudioFrame(frame) {
      telemetry.updateAudioChannel('moss', frame);
      stage.pushAudioFrame('speaking', frame);
      if (frame?.rms != null) getBenBen()?.setAudioLevel(frame.rms * 3.0);
    },
    onCaption(text) {
      stage.setCaption(text ? { text, progress: 1, cueIndex: 0, cueCount: 1, category: 'reply' } : null);
    },
    onVoiceprintRejected: () => syncVoiceUi('voice.voiceprint_ignored'),
    onTool(toolMsg) {
      const name = toolMsg?.name || toolMsg?.tool || 'tool';
      const detail = toolMsg?.status ? `${name} · ${toolMsg.status}` : name;
      telemetry.addLog({ time: Date.now(), source: 'LIVE', text: `Realtime tool · ${detail}`, level: 'info' });
    },
    onState(info) {
      realtimeActive = Boolean(info.active);
      voiceSpeaking = Boolean(info.speaking);
      voiceMicActive = Boolean(info.active);
      if ((info.state === 'idle' || info.state === 'error') && info.reason !== 'pagehide') voice.resumeLocalVoice?.();
      if (Number.isFinite(info.epoch)) realtimeEpoch = Math.max(0, Math.round(info.epoch));
      hudPopups.notifySpeechState?.({ active: voiceSpeaking });
      getBenBen()?.updateContext({ speaking: voiceSpeaking, micActive: voiceMicActive });
      syncLiveBtn();
      if (info.state === 'connecting') syncVoiceUi('voice.live_connecting');
      else if (info.state === 'speaking') syncVoiceUi('voice.speaking', info.model || '');
      else if (info.state === 'live') syncVoiceUi('voice.live_active', info.model || '');
      else if (info.state === 'error') syncVoiceUi('voice.live_error', info.error || '');
      else syncVoiceUi('voice.ready');
      statusDeck.updateBannerAndStage();
      emitVoiceTelemetry();
    },
  });

  function syncLiveBtn() {
    if (!liveBtn) return;
    const isLiveBackend = api.getMode() === 'live';
    const avail = isLiveBackend && Boolean(realtimeInfo.available);
    liveBtn.setAttribute('aria-pressed', String(realtimeActive));
    if (realtimeActive) {
      liveBtn.dataset.state = 'ok';
      liveBtn.dataset.liveAvail = 'active';
    } else if (avail) {
      liveBtn.dataset.state = 'data';
      liveBtn.dataset.liveAvail = 'ready';
    } else {
      liveBtn.removeAttribute('data-state');
      liveBtn.dataset.liveAvail = isLiveBackend ? 'unavailable' : 'offline';
    }
    const labelSpan = liveBtn.querySelector('[data-i18n]');
    const key = realtimeActive ? 'voice.live_on' : 'voice.live_btn';
    if (labelSpan) {
      labelSpan.dataset.i18n = key;
      labelSpan.textContent = t(key);
    }
    liveBtn.title = avail
      ? t('voice.live_title_ready', { model: realtimeInfo.model || 'qwen-audio-3.0-realtime-plus' })
      : t('voice.live_title');
  }

  async function refreshVoiceBackends() {
    if (backendsFetching || api.getMode() !== 'live') {
      syncLiveBtn();
      return realtimeInfo;
    }
    backendsFetching = true;
    try {
      const resp = await fetch('/api/voice/backends', { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (typeof data?.active === 'string' && data.active.trim()) {
        voiceBackend = data.active.trim().toLowerCase();
      }
      if (data && 'resident_gpu_backend' in data) {
        residentGpuBackend = data.resident_gpu_backend ? String(data.resident_gpu_backend).trim().toLowerCase() : null;
      }
      if (data?.smart_turn && typeof data.smart_turn.ready === 'boolean') {
        smartTurnReady = data.smart_turn.ready;
      }
      const rt = data?.realtime_live || {};
      realtimeInfo = {
        available: Boolean(rt.available),
        model: String(rt.model || ''),
        host: String(rt.host || ''),
        reason: String(rt.reason || ''),
      };
      backendsProbed = true;
      syncStreamCapability(data?.backends);
    } catch {
      realtimeInfo = { available: false, model: '', host: '', reason: '' };
    } finally {
      backendsFetching = false;
      syncLiveBtn();
      emitVoiceTelemetry();
    }
    return realtimeInfo;
  }

  async function toggleRealtimeLive() {
    const generation = ++connectGen;
    if (realtimeClient.isActive()) {
      realtimeClient.stop({ reason: 'user_toggle' });
      syncLiveBtn();
      return false;
    }
    if (api.getMode() !== 'live') {
      syncVoiceUi('voice.live_unavailable', t('strip.offline'));
      return false;
    }
    if (!backendsProbed) await refreshVoiceBackends();
    if (generation !== connectGen || api.getMode() !== 'live') return false;
    if (!realtimeInfo.available) {
      syncVoiceUi('voice.live_unavailable', realtimeInfo.reason || t('voice.live_need_key'));
      return false;
    }
    if (meetingMuted) setMeetingMute(false);
    voice.stopMic();
    voice.interrupt();
    voice.suspendLocalVoice?.();
    return realtimeClient.start();
  }

  liveBtn?.addEventListener('click', () => { void toggleRealtimeLive(); });

  async function selectVoiceBackend(mode) {
    const target = String(mode || '').trim();
    if (!target) return { ok: false, error: 'invalid_backend' };
    if (api.getMode() !== 'live') {
      const msg = t('voice.backend_offline');
      telemetry.addLog({ time: Date.now(), source: 'VOX', text: msg, level: 'warn' });
      return { ok: false, error: msg };
    }
    const isAdmin = getAuthPrefs?.()?.isAdmin?.() ?? (document.body?.dataset?.authRole !== 'C');
    if (!isAdmin) {
      const msg = t('voice.backend_cs_only');
      telemetry.addLog({ time: Date.now(), source: 'VOX', text: msg, level: 'warn' });
      return { ok: false, error: msg };
    }
    try {
      const resp = await fetch('/api/voice/backends', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: target }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const errMsg = data.error || t('console.request_error', { code: resp.status });
        telemetry.addLog({ time: Date.now(), source: 'VOX', text: errMsg, level: 'warn' });
        reportFailure?.(new Error(errMsg));
        return { ok: false, error: errMsg };
      }
      if (typeof data?.active === 'string' && data.active.trim()) {
        voiceBackend = data.active.trim().toLowerCase();
      }
      if (data && 'resident_gpu_backend' in data) {
        residentGpuBackend = data.resident_gpu_backend ? String(data.resident_gpu_backend).trim().toLowerCase() : null;
      }
      if (data?.smart_turn && typeof data.smart_turn.ready === 'boolean') {
        smartTurnReady = data.smart_turn.ready;
      }
      const rt = data?.realtime_live;
      if (rt && typeof rt === 'object') {
        realtimeInfo = {
          available: Boolean(rt.available),
          model: String(rt.model || ''),
          host: String(rt.host || ''),
          reason: String(rt.reason || ''),
        };
        backendsProbed = true;
        syncLiveBtn();
      }
      emitVoiceTelemetry();
      syncStreamCapability(data?.backends);
      window.dispatchEvent(new CustomEvent('moss-voice-backend-changed', { detail: data }));
      telemetry.addLog({
        time: Date.now(),
        source: 'VOX',
        text: t('voice.backend_switched', { mode: String(data.active || target).toUpperCase() }),
        level: 'ok',
      });
      return { ok: true, data };
    } catch (error) {
      const errMsg = error?.message || t('voice.backend_offline');
      telemetry.addLog({ time: Date.now(), source: 'VOX', text: errMsg, level: 'warn' });
      reportFailure?.(error);
      return { ok: false, error: errMsg };
    }
  }

  function syncStreamCapability(backendsList = null) {
    if (Array.isArray(backendsList)) {
      const cpuEntry = backendsList.find((b) => b?.id === 'cpu_onnx');
      cpuStreamingCapable = Boolean(cpuEntry?.available && cpuEntry?.streaming);
    }
    voice.setStreamSpeechReady?.(cpuStreamingCapable && ['auto', 'cpu_onnx'].includes(voiceBackend));
  }

  function syncBackendFromState(vb) {
    if (!vb || typeof vb !== 'object') return;
    const nextActive = String(vb.active || voiceBackend || 'omnivoice').trim().toLowerCase() || 'omnivoice';
    const nextGpu = vb.resident_gpu_backend !== undefined
      ? (vb.resident_gpu_backend ? String(vb.resident_gpu_backend).trim().toLowerCase() : null)
      : residentGpuBackend;
    const nextSmartTurn = typeof vb.smart_turn_ready === 'boolean'
      ? vb.smart_turn_ready
      : (vb.smart_turn && typeof vb.smart_turn.ready === 'boolean' ? vb.smart_turn.ready : smartTurnReady);
    const changed = nextActive !== voiceBackend || nextGpu !== residentGpuBackend || Boolean(nextSmartTurn) !== smartTurnReady;
    voiceBackend = nextActive;
    residentGpuBackend = nextGpu;
    smartTurnReady = Boolean(nextSmartTurn);
    syncStreamCapability(vb.backends);
    if (!changed) return;
    emitVoiceTelemetry();
    window.dispatchEvent(new CustomEvent('moss-voice-backend-changed', {
      detail: {
        active: voiceBackend,
        resident_gpu_backend: residentGpuBackend,
        smart_turn_ready: smartTurnReady,
        smart_turn: { ready: smartTurnReady },
        fromSse: true,
      },
    }));
  }

  window.addEventListener('moss-providers-changed', () => { void refreshVoiceBackends(); });
  window.addEventListener('moss-voice-backend-changed', (ev) => {
    const detail = ev.detail;
    if (!detail || typeof detail !== 'object') {
      void refreshVoiceBackends();
      return;
    }
    if (typeof detail.active === 'string' && detail.active.trim()) {
      voiceBackend = detail.active.trim().toLowerCase();
    }
    syncStreamCapability(detail.backends);
    if ('resident_gpu_backend' in detail) {
      residentGpuBackend = detail.resident_gpu_backend ? String(detail.resident_gpu_backend).trim().toLowerCase() : null;
    }
    if (typeof detail.smart_turn_ready === 'boolean') {
      smartTurnReady = detail.smart_turn_ready;
    } else if (detail.smart_turn && typeof detail.smart_turn.ready === 'boolean') {
      smartTurnReady = detail.smart_turn.ready;
    }
    const rt = detail.realtime_live;
    if (rt && typeof rt === 'object') {
      realtimeInfo = {
        available: Boolean(rt.available),
        model: String(rt.model || ''),
        host: String(rt.host || ''),
        reason: String(rt.reason || ''),
      };
      backendsProbed = true;
      syncLiveBtn();
    } else if (!detail.fromSse) {
      void refreshVoiceBackends();
    }
    emitVoiceTelemetry();
  });
  syncLiveBtn();

  /* ── Sage-Style Two-Phase Deferred Delegation Speak Queue ── */
  function stopDeferredPoll() {
    clearInterval(deferredPollTimer);
    deferredPollTimer = 0;
  }

  function maybeFlushDeferred() {
    if (deferredQueue.size() === 0) {
      stopDeferredPoll();
      return;
    }
    if (meetingMuted || !voice.getTtsEnabled() || api.getMode() !== 'live' || realtimeActive || document.hidden) return;
    const idle = !voice.isSpeaking() && !voice.isBusy?.() && !voiceMicActive && !hudPopups.hasPlayingMedia();
    const remainingMs = voice.getRemainingMs ? voice.getRemainingMs() : (idle ? 0 : 999);
    const nextItem = deferredQueue.flushIfReady({ idle, remainingMs, now: Date.now() });
    if (nextItem) {
      if (deferredQueue.size() === 0) stopDeferredPoll();
      emitVoiceTelemetry();
      voice.prepareOutput();
      void voice.speakText(nextItem.text, { category: nextItem.category || 'reply', optional: true });
    }
  }

  function armDeferredPoll() {
    if (deferredPollTimer || deferredQueue.size() === 0) return;
    deferredPollTimer = setInterval(maybeFlushDeferred, 120); // fui-lint-ignore: R15 active only while deferred delegation queue is non-empty
  }

  for (const evName of ['moss-speech-end', 'moss-speech-stop']) {
    window.addEventListener(evName, () => {
      speechPaused = false;
      maybeFlushDeferred();
      emitVoiceTelemetry();
    });
  }
  window.addEventListener('moss-speech-pause', () => {
    speechPaused = true;
    emitVoiceTelemetry();
  });
  window.addEventListener('moss-speech-resume', () => {
    speechPaused = false;
    emitVoiceTelemetry();
  });
  window.addEventListener('moss-speech-start', (ev) => {
    const emo = ev.detail?.emotion;
    if (emo && (!activeEmotion || activeEmotion.id !== emo)) {
      activeEmotion = normalizeEmotionMeta(emo);
      emitVoiceTelemetry();
    }
  });

  settingsAudio.bindRoomControls(window);
  window.addEventListener('pagehide', () => {
    clearTimeout(voiceprintHintTimer);
    voiceprintHintTimer = 0;
    settingsAudio.pauseGreetingPreparation();
    stopDeferredPoll();
    realtimeClient.stop({ reason: 'pagehide' });
  });

  /* ── Global Meeting Mute Kill-Switch & Turn Speech Coordination ── */
  function syncMuteBtn() {
    if (!muteStripBtn) return;
    muteStripBtn.setAttribute('aria-pressed', String(meetingMuted));
    muteStripBtn.textContent = t(meetingMuted ? 'strip.muted' : 'strip.mute');
    if (meetingMuted) muteStripBtn.dataset.state = 'warn';
    else muteStripBtn.removeAttribute('data-state');
  }

  function setMeetingMute(on, { persist = true } = {}) {
    const next = Boolean(on);
    if (next === meetingMuted) return;
    meetingMuted = next;
    connectGen += 1;
    document.body.dataset.meetingMuted = String(meetingMuted);
    if (meetingMuted) {
      preMuteTts = voice.getTtsEnabled();
      if (realtimeClient.isActive()) realtimeClient.stop({ reason: 'meeting_mute' });
      voice.interrupt();
      voice.setTtsEnabled(false, { persist: false });
      hudPopups.pauseActiveMedia();
    } else {
      const restore = persist ? true : preMuteTts;
      voice.setTtsEnabled(restore, { persist: Boolean(persist && !preMuteTts) });
      maybeFlushDeferred();
    }
    syncMuteBtn();
    statusDeck.syncAuthorityDeck();
    if (persist) getAuthPrefs()?.savePrefs({ meeting_mute: meetingMuted });
  }

  muteStripBtn?.addEventListener('click', () => setMeetingMute(!meetingMuted));
  stageZenMicBtn?.addEventListener('click', () => voice.toggleMic());

  function observeState(state, meta = {}) {
    if (isWorking?.()) settingsAudio.pauseActiveGreeting();
    const turns = state.turns || [];
    const latestTurn = turns.at(-1) || null;
    if (latestTurn?.emotion?.id) activeEmotion = normalizeEmotionMeta(latestTurn.emotion);
    else if (!turns.length) activeEmotion = null;
    for (const tr of turns) {
      const job = tr?.delegated_job || tr?.weather_job;
      if (!job || !tr?.id) continue;
      const prevStatus = prevDelegatedStates.get(tr.id);
      prevDelegatedStates.set(tr.id, job.status);
      if (tr.status === 'cancelled' || job.status === 'cancelled') {
        deferredQueue.cancel(tr.id);
        emitVoiceTelemetry();
        continue;
      }
      const becameDone = !meta.initial && prevStatus === 'pending' && job.status === 'completed';
      if (becameDone && (tr !== latestTurn || voice.isSpeaking() || voice.isBusy?.())) {
        const notice = tr.weather?.city
          ? t('voice.delegated_weather_ready', { city: tr.weather.city })
          : t('voice.delegated_ready');
        if (deferredQueue.enqueue({ id: tr.id, text: notice, category: 'reply', readyAt: Date.now() })) {
          emitVoiceTelemetry();
          armDeferredPoll();
          maybeFlushDeferred();
        }
      }
    }
    const voiceState = latestTurn?.delegated_job && !latestTurn.weather_job
      ? { ...state, turns: [...turns.slice(0, -1), { ...latestTurn, weather_job: latestTurn.delegated_job }] }
      : state;
    voice.observeState(voiceState, { initial: meta.initial });
    syncVoiceUi();
  }

  function onLinkChange(info, wasLive) {
    if (wasLive && (info.mode !== 'live' || !info.online)) {
      connectGen += 1;
      voice.connectionInterrupted?.();
      if (realtimeClient.isActive()) realtimeClient.stop({ reason: 'link_lost' });
      syncLiveBtn();
    } else if (info.mode === 'live' && info.online && !wasLive) {
      voice.connectionRestored?.();
      void refreshVoiceBackends();
    }
  }

  function stopSpeech() {
    if (realtimeActive) realtimeClient.interrupt();
    voice.interrupt();
    lastDuplexStatus = 'voice.interrupted';
    syncVoiceUi('voice.interrupted');
    emitVoiceTelemetry();
  }

  function interruptOrCancel() {
    if (realtimeActive) {
      realtimeClient.interrupt();
      lastDuplexStatus = 'voice.interrupted';
      syncVoiceUi('voice.interrupted');
      emitVoiceTelemetry();
      return;
    }
    const wasSpeaking = voice.isSpeaking() || voice.isBusy?.();
    voice.interrupt();
    if (wasSpeaking) {
      lastDuplexStatus = 'voice.interrupted';
      syncVoiceUi('voice.interrupted');
      emitVoiceTelemetry();
      return;
    }
    hudPopups.pauseMedia();
    const active = (api.getState().turns || []).find((tr) => tr.status === 'thinking' || tr.status === 'saving');
    if (active) api.postAction('cancel', { turn_id: active.id }).catch(reportFailure);
    syncVoiceUi('voice.interrupted');
    emitVoiceTelemetry();
  }

  function speakTurn(turn) {
    if (!turn?.reply) return;
    if (meetingMuted) setMeetingMute(false);
    if (!voice.getTtsEnabled()) voice.setTtsEnabled(true);
    if (turn.emotion?.id) {
      activeEmotion = normalizeEmotionMeta(turn.emotion);
      emitVoiceTelemetry();
    }
    voice.prepareOutput();
    void voice.speakText(turn.reply, {
      category: 'reply',
      optional: false,
      emotion: turn.emotion?.id || undefined,
      emotionMeta: turn.emotion || null,
    });
  }

  function speakBriefing(text) {
    if (!meetingMuted && voice.getTtsEnabled() && text) {
      voice.prepareOutput();
      void voice.speakText(text, { category: 'reply', optional: true });
    }
  }

  return {
    voice,
    isMicActive: () => voiceMicActive,
    isSpeaking: () => voiceSpeaking,
    isMeetingMuted: () => meetingMuted,
    getTtsEnabled: () => voice.getTtsEnabled(),
    setTtsEnabled: (on) => voice.setTtsEnabled(on),
    toggleTts: () => voice.setTtsEnabled(!voice.getTtsEnabled()),
    toggleMic: () => {
      connectGen += 1;
      if (realtimeClient.isActive()) realtimeClient.stop({ reason: 'switch_to_local' });
      return voice.toggleMic();
    },
    toggleRealtimeLive,
    selectVoiceBackend,
    syncBackendFromState,
    isRealtimeActive: () => realtimeActive,
    refreshVoiceBackends,
    prepareOutput: () => voice.prepareOutput(),
    userAction: (verb, payload, state, opts) => {
      if (verb === 'cancel' && payload?.turn_id) deferredQueue.cancel(payload.turn_id);
      if (verb === 'new-chat' || verb === 'switch-chat') {
        connectGen += 1;
        deferredQueue.clear();
        stopDeferredPoll();
        if (realtimeClient.isActive()) realtimeClient.stop({ reason: verb });
      }
      emitVoiceTelemetry();
      return voice.userAction(verb, payload, state, opts);
    },
    silenceWeather: (turnId) => {
      if (turnId) deferredQueue.cancel(turnId);
      emitVoiceTelemetry();
      return voice.silenceWeather(turnId);
    },
    acceptWake: (ticket) => voice.acceptWake(ticket),
    speakBadgeGreeting: settingsAudio.speakBadgeGreeting,
    pauseGreetingPreparation: settingsAudio.pauseGreetingPreparation,
    prepareGreetingAfterSettings: settingsAudio.prepareGreetingAfterSettings,
    observeState,
    onLinkChange,
    stopSpeech,
    interruptOrCancel,
    speakTurn,
    speakBriefing,
    setMeetingMute,
    toggleMeetingMute: () => setMeetingMute(!meetingMuted),
    setActiveEmotion(emotionObj) {
      activeEmotion = normalizeEmotionMeta(emotionObj);
      emitVoiceTelemetry();
    },
    syncVoiceUi,
    refreshI18n() {
      syncMuteBtn();
      syncLiveBtn();
      syncVoiceUi();
    },
  };
}
