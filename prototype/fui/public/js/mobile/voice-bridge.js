/**
 * Mobile Voice Bridge: streaming WebSocket/HTTP ASR, PCM16 resampling/WAV encoding,
 * microphone lifecycle, and segmented TTS playback.
 */
import { openBestMicStream } from '../mic-selector.js';

export function resamplePcm16(floatBuf, inRate) {
  const srcRate = Number(inRate) || 48000;
  const outLen = Math.max(1, Math.floor((floatBuf.length * 16000) / srcRate));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const a = Math.floor((i * srcRate) / 16000);
    const b = Math.min(floatBuf.length, Math.max(a + 1, Math.floor(((i + 1) * srcRate) / 16000)));
    let total = 0;
    for (let j = a; j < b; j++) total += floatBuf[j] || 0;
    const s = Math.max(-1, Math.min(1, total / (b - a)));
    pcm[i] = Math.round(s * (s < 0 ? 32768 : 32767));
  }
  return pcm;
}

export function encodeWav16k(floatBuf, inRate) {
  const pcm = resamplePcm16(floatBuf, inRate);
  const wav = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(wav);
  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + pcm.byteLength, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, pcm.byteLength, true);
  new Int16Array(wav, 44).set(pcm);
  return wav;
}

const VOICE_BACKEND_TAGS = {
  auto: 'VOX:AUTO',
  omnivoice: 'VOX:OMNI',
  streaming_local: 'VOX:STRM',
  cpu_onnx: 'VOX:CPU',
  cloud_tts: 'VOX:CLD',
};

export function formatVoiceBackendTag(active) {
  const key = String(active || 'omnivoice').trim().toLowerCase();
  return VOICE_BACKEND_TAGS[key] || `VOX:${(key || 'OMNI').toUpperCase().slice(0, 4)}`;
}

export function createMobileVoiceBridge({
  micBtn,
  ttsBtn,
  audioEl,
  onSendText,
  onFlashError,
  onVoiceprintRejected,
  onAuthRequired,
  onCaptionState,
  onIdle,
  onVoiceBackendChange,
}) {
  let ttsOn = (() => { try { return localStorage.getItem('moss-mobile.tts') === '1'; } catch { return false; } })();
  if (ttsBtn) {
    ttsBtn.setAttribute('aria-pressed', String(ttsOn));
    ttsBtn.textContent = ttsOn ? '播报 开' : '播报 关';
  }

  let micStream = null;
  let micCtx = null;
  let micNodeSrc = null;
  let micNodeProc = null;
  let micNodeGain = null;
  let micChunks = [];
  let openingMic = false;
  let stoppingMic = false;
  let micOpenGen = 0;
  let preMicAudioVol = null;
  let activeSpeakAudio = null;
  let activeSpeakUrl = '';
  let activeSpeakAbort = null;
  let outputEpoch = 0;
  let idleTimer = 0;
  let tearingDown = false;
  const idleListeners = new Set();

  let liveStreamSession = null;
  let liveStreamChain = Promise.resolve();
  let liveStreamFailed = false;
  let liveVoiceWs = null;
  let liveVoiceWsReady = false;
  let liveVoiceWsChunkErrored = false;
  let liveVoiceWsPending = [];
  const liveVoiceWaiters = new Map();
  let liveVoiceSeq = 1;
  let micLockRelease = null;
  let voiceBackendInfo = null;
  let voiceBackendAbort = null;

  function applyVoiceBackendInfo(nextInfo) {
    if (!nextInfo || tearingDown) return null;
    const prev = voiceBackendInfo;
    if (
      prev
      && prev.active === nextInfo.active
      && prev.tag === nextInfo.tag
      && prev.residentGpuBackend === nextInfo.residentGpuBackend
      && prev.smartTurnReady === nextInfo.smartTurnReady
      && prev.realtimeAvailable === nextInfo.realtimeAvailable
    ) {
      return voiceBackendInfo;
    }
    voiceBackendInfo = nextInfo;
    try { onVoiceBackendChange?.(nextInfo); } catch { /* ignore */ }
    return nextInfo;
  }

  function syncVoiceBackendFromState(vb) {
    if (!vb || typeof vb !== 'object' || tearingDown) return null;
    const active = String(vb.active || voiceBackendInfo?.active || 'omnivoice').trim().toLowerCase() || 'omnivoice';
    const smartTurnReady = typeof vb.smart_turn_ready === 'boolean'
      ? vb.smart_turn_ready
      : Boolean(vb.smart_turn?.ready ?? voiceBackendInfo?.smartTurnReady);
    const residentGpuBackend = vb.resident_gpu_backend !== undefined
      ? (vb.resident_gpu_backend ? String(vb.resident_gpu_backend).trim().toLowerCase() : null)
      : (voiceBackendInfo?.residentGpuBackend ?? null);
    return applyVoiceBackendInfo({
      active,
      tag: formatVoiceBackendTag(active),
      residentGpuBackend,
      smartTurnReady,
      realtimeAvailable: Boolean(voiceBackendInfo?.realtimeAvailable),
    });
  }

  async function refreshVoiceBackend() {
    if (tearingDown || typeof fetch !== 'function') return null;
    if (voiceBackendAbort) {
      voiceBackendAbort.abort();
      voiceBackendAbort = null;
    }
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    voiceBackendAbort = ac;
    try {
      const resp = await fetch('/api/voice/backends', { cache: 'no-store', signal: ac?.signal });
      if (!resp.ok) return null;
      const data = await resp.json().catch(() => null);
      if (!data || typeof data !== 'object' || tearingDown) return null;
      const active = String(data.active || 'omnivoice').trim().toLowerCase() || 'omnivoice';
      const residentGpuBackend = data.resident_gpu_backend
        ? String(data.resident_gpu_backend).trim().toLowerCase()
        : null;
      return applyVoiceBackendInfo({
        active,
        tag: formatVoiceBackendTag(active),
        residentGpuBackend,
        smartTurnReady: Boolean(data.smart_turn?.ready),
        realtimeAvailable: Boolean(data.realtime_live?.available),
      });
    } catch {
      return null;
    } finally {
      if (voiceBackendAbort === ac) voiceBackendAbort = null;
    }
  }

  function emitCaptionInactive() {
    onCaptionState?.({ active: false, text: '', index: 0, total: 0, progress: 0 });
  }

  function isSpeaking() {
    return Boolean(activeSpeakAudio || activeSpeakAbort);
  }

  function cancelIdleSchedule() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = 0;
    }
  }

  function scheduleIdleEmit(reason = 'idle') {
    cancelIdleSchedule();
    if (tearingDown) return;
    const scheduledEpoch = outputEpoch;
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (tearingDown || scheduledEpoch !== outputEpoch || isSpeaking() || micStream || openingMic) return;
      const payload = { epoch: outputEpoch, reason, ts: Date.now() };
      if (typeof onIdle === 'function') {
        try { onIdle(payload); } catch { /* ignore */ }
      }
      for (const fn of [...idleListeners]) {
        try { fn(payload); } catch { /* ignore */ }
      }
    }, 0);
  }

  function stopSpeakAudio({ scheduleIdle = true } = {}) {
    outputEpoch += 1;
    cancelIdleSchedule();
    if (activeSpeakAbort) {
      activeSpeakAbort.abort();
      activeSpeakAbort = null;
    }
    if (activeSpeakAudio) {
      activeSpeakAudio.pause();
      activeSpeakAudio = null;
    }
    if (activeSpeakUrl) {
      URL.revokeObjectURL(activeSpeakUrl);
      activeSpeakUrl = '';
    }
    emitCaptionInactive();
    if (scheduleIdle && !tearingDown && !micStream && !openingMic) {
      scheduleIdleEmit('stopped');
    }
  }

  function splitSpeakSegments(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= 140) return [clean];
    const parts = clean.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) || [clean];
    const segs = [];
    let buf = '';
    for (const part of parts) {
      const piece = part.trim();
      if (!piece) continue;
      if (buf && buf.length + piece.length > 135) {
        segs.push(buf.slice(0, 145).trim());
        buf = piece;
        if (segs.length >= 5) break;
      } else {
        buf = buf ? `${buf} ${piece}` : piece;
      }
    }
    if (buf && segs.length < 6) {
      let rem = buf.trim();
      while (rem && segs.length < 6) {
        segs.push(rem.slice(0, 145).trim());
        rem = rem.slice(145).trim();
      }
    }
    return segs.filter(Boolean);
  }

  async function playSpeakBlob(blob, signal, meta = {}) {
    const expectedEpoch = meta.epoch;
    const isBlobStale = () => (
      tearingDown
      || signal.aborted
      || (expectedEpoch !== undefined && expectedEpoch !== outputEpoch)
    );
    if (isBlobStale() || !blob || !blob.size) return;
    const url = URL.createObjectURL(blob);
    const player = new Audio(url);
    activeSpeakAudio = player;
    activeSpeakUrl = url;
    const capText = String(meta.text || '').trim();
    const capTotal = Math.max(1, Number(meta.total) || 1);
    const capIndex = Math.min(capTotal, Math.max(1, Number(meta.index) || 1));
    const emitCaption = (progress) => {
      if (isBlobStale() || activeSpeakAudio !== player) return;
      onCaptionState?.({
        active: true,
        text: capText,
        index: capIndex,
        total: capTotal,
        progress: Math.max(0, Math.min(1, Number(progress) || 0)),
      });
    };
    await new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', onAbort);
        player.removeEventListener('timeupdate', onTimeUpdate);
        player.removeEventListener('loadedmetadata', onMeta);
        player.removeEventListener('ended', onEnded);
        player.removeEventListener('error', finish);
        URL.revokeObjectURL(url);
        if (activeSpeakUrl === url) activeSpeakUrl = '';
        if (activeSpeakAudio === player) activeSpeakAudio = null;
        resolve();
      };
      const onTimeUpdate = () => {
        const dur = Number(player.duration);
        const cur = Number(player.currentTime) || 0;
        const pct = Number.isFinite(dur) && dur > 0 ? cur / dur : 0;
        emitCaption(pct);
      };
      const onMeta = () => emitCaption(0);
      const onEnded = () => {
        emitCaption(1);
        finish();
      };
      const onAbort = () => {
        try { player.pause(); } catch { /* ignore */ }
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      player.addEventListener('timeupdate', onTimeUpdate);
      player.addEventListener('loadedmetadata', onMeta, { once: true });
      player.addEventListener('ended', onEnded, { once: true });
      player.addEventListener('error', finish, { once: true });
      if (isBlobStale()) {
        finish();
        return;
      }
      emitCaption(0);
      player.play().catch(finish);
    });
  }

  async function speakReply(text, { force = false, emotion = '' } = {}) {
    if ((!ttsOn && !force) || !text || micStream || openingMic || tearingDown) return false;
    stopSpeakAudio({ scheduleIdle: false });
    const myEpoch = outputEpoch;
    const emotionId = typeof emotion === 'string' ? emotion.trim().toLowerCase() : String(emotion?.id || '').trim().toLowerCase();
    const emotionField = emotionId ? { emotion: emotionId } : {};
    const segs = splitSpeakSegments(text);
    if (!segs.length) {
      scheduleIdleEmit('empty');
      return false;
    }
    const aborter = new AbortController();
    activeSpeakAbort = aborter;
    const isStale = () => (
      tearingDown
      || aborter.signal.aborted
      || myEpoch !== outputEpoch
      || (!ttsOn && !force)
      || Boolean(micStream)
      || openingMic
    );
    let played = false;
    try {
      for (let i = 0; i < segs.length; i += 2) {
        if (isStale()) break;
        const pair = segs.slice(i, i + 2);
        if (pair.length === 2) {
          const resp = await fetch('/api/speak-batch', {
            method: 'POST',
            signal: aborter.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ texts: pair, category: 'reply', room_amount: 100, ...emotionField }),
          });
          if (isStale()) {
            void resp.body?.cancel?.().catch(() => {});
            break;
          }
          if (resp.ok) {
            const form = await resp.formData();
            if (isStale()) break;
            const b0 = form.get('0');
            const b1 = form.get('1');
            if (b0 instanceof Blob && b1 instanceof Blob && b0.size > 44 && b1.size > 44) {
              await playSpeakBlob(b0, aborter.signal, { text: pair[0], index: i + 1, total: segs.length, epoch: myEpoch });
              if (isStale()) break;
              await playSpeakBlob(b1, aborter.signal, { text: pair[1], index: i + 2, total: segs.length, epoch: myEpoch });
              if (!isStale()) played = true;
              continue;
            }
          }
        }
        for (let j = 0; j < pair.length; j++) {
          const seg = pair[j];
          if (isStale()) break;
          const resp = await fetch('/api/speak', {
            method: 'POST',
            signal: aborter.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: seg, category: 'reply', room_amount: 100, ...emotionField }),
          });
          if (isStale()) {
            void resp.body?.cancel?.().catch(() => {});
            break;
          }
          if (!resp.ok) break;
          const blob = await resp.blob();
          if (isStale()) break;
          await playSpeakBlob(blob, aborter.signal, { text: seg, index: i + j + 1, total: segs.length, epoch: myEpoch });
          if (!isStale()) played = true;
        }
      }
    } catch { /* ignore */ } finally {
      if (activeSpeakAbort === aborter) {
        activeSpeakAbort = null;
        emitCaptionInactive();
        if (myEpoch === outputEpoch && !tearingDown && !micStream && !openingMic) {
          scheduleIdleEmit(played ? 'completed' : 'ended');
        }
      }
    }
    return played && myEpoch === outputEpoch;
  }

  function closeMobileVoiceWs() {
    liveVoiceWsReady = false;
    liveVoiceWsChunkErrored = false;
    liveVoiceWsPending = [];
    for (const [, w] of liveVoiceWaiters) w.reject(new Error('ws closed'));
    liveVoiceWaiters.clear();
    if (liveVoiceWs) {
      try { liveVoiceWs.close(); } catch { /* ignore */ }
      liveVoiceWs = null;
    }
  }

  function startMobileStreamSession() {
    const generation = micOpenGen;
    liveStreamSession = null;
    liveStreamFailed = false;
    closeMobileVoiceWs();
    if (typeof WebSocket !== 'undefined') {
      try {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = liveVoiceWs = new WebSocket(`${proto}//${location.host}/ws/voice`);
        ws.binaryType = 'arraybuffer';
        liveStreamChain = Promise.resolve();
        ws.onopen = () => {
          if (liveVoiceWs !== ws) return;
          liveVoiceWsReady = true;
          const queued = liveVoiceWsPending;
          liveVoiceWsPending = [];
          for (const chunk of queued) ws.send(chunk);
        };
        ws.onmessage = (ev) => {
          if (liveVoiceWs !== ws || typeof ev.data !== 'string') return;
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch { return; }
          const w = msg?.seq != null ? liveVoiceWaiters.get(msg.seq) : null;
          if (w) {
            liveVoiceWaiters.delete(msg.seq);
            if (msg?.type === 'error') {
              w.reject(new Error(msg.error || 'ws error'));
            } else {
              w.resolve(msg);
            }
          } else if (msg?.type === 'error') {
            liveVoiceWsChunkErrored = true;
          }
        };
        ws.onerror = () => { if (liveVoiceWs === ws) liveVoiceWsReady = false; };
        ws.onclose = () => {
          if (liveVoiceWs === ws) {
            liveVoiceWsReady = false;
            for (const [, w] of liveVoiceWaiters) w.reject(new Error('ws closed'));
            liveVoiceWaiters.clear();
            liveVoiceWs = null;
          }
        };
        return;
      } catch {
        liveVoiceWs = null;
      }
    }
    liveStreamChain = fetch('/api/transcribe/stream/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (generation !== micOpenGen) return;
        if (d?.session) liveStreamSession = d.session;
        else liveStreamFailed = true;
      })
      .catch(() => { if (generation === micOpenGen) liveStreamFailed = true; });
  }

  function enqueueMobileStreamChunk(floatChunk, rate, preEncodedPcm16 = null) {
    const raw = preEncodedPcm16 instanceof Uint8Array
      ? preEncodedPcm16
      : (() => {
          const pcm = resamplePcm16(floatChunk, rate);
          return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        })();
    if (!raw.byteLength) return;
    if (liveVoiceWs) {
      if (liveVoiceWsReady && liveVoiceWs.readyState === WebSocket.OPEN) {
        liveVoiceWs.send(raw);
        return;
      }
      if (liveVoiceWs.readyState === WebSocket.CONNECTING) {
        liveVoiceWsPending.push(raw);
        if (liveVoiceWsPending.length > 96) liveVoiceWsPending.shift();
        return;
      }
    }
    if (liveStreamFailed) return;
    const generation = micOpenGen;
    liveStreamChain = liveStreamChain.then(async () => {
      if (generation !== micOpenGen || liveStreamFailed || !liveStreamSession) return;
      const resp = await fetch(`/api/transcribe/stream/chunk?session=${encodeURIComponent(liveStreamSession)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: raw,
      });
      if (generation === micOpenGen && !resp.ok) liveStreamFailed = true;
    }).catch(() => { if (generation === micOpenGen) liveStreamFailed = true; });
  }

  async function resetMobileStreamSession(sid) {
    if (!sid) return;
    await fetch('/api/transcribe/stream/reset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: sid }),
    }).catch(() => {});
  }

  async function transcribeMobileAudio(merged, rate, generation) {
    const activeWs = liveVoiceWs;
    if (activeWs && activeWs.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(done, 600);
        activeWs.addEventListener('open', () => setTimeout(done, 20), { once: true });
        activeWs.addEventListener('close', done, { once: true });
        activeWs.addEventListener('error', done, { once: true });
      });
    }
    if (generation !== micOpenGen) return null;
    const srcRate = Number(rate) || 48000;
    let peak = 0;
    for (let i = 0; i < merged.length; i += 64) {
      const a = Math.abs(merged[i]);
      if (a > peak) peak = a;
    }
    const hadSpeech = merged.length >= Math.floor(srcRate * 0.2) && peak >= 0.01;
    if (!liveVoiceWsChunkErrored && liveVoiceWs && liveVoiceWs.readyState === WebSocket.OPEN) {
      try {
        const seq = liveVoiceSeq++;
        const res = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { liveVoiceWaiters.delete(seq); reject(new Error('ws timeout')); }, 15000);
          liveVoiceWaiters.set(seq, {
            resolve: (msg) => { clearTimeout(timer); resolve(msg); },
            reject: (err) => { clearTimeout(timer); reject(err); },
          });
          liveVoiceWs.send(JSON.stringify({ op: 'commit', seq, preview: false }));
        });
        if (generation !== micOpenGen) return null;
        closeMobileVoiceWs();
        if (res?.voiceprint_rejected === true) return { status: 200, data: res };
        if (res?.type !== 'final') throw new Error('ws incomplete');
        const wsText = String(res?.text || '').trim();
        if (!wsText && hadSpeech) throw new Error('ws empty speech');
        return { status: 200, data: { text: wsText } };
      } catch {
        if (generation !== micOpenGen) return null;
        closeMobileVoiceWs();
      }
    } else {
      closeMobileVoiceWs();
    }
    try {
      await liveStreamChain;
    } catch { /* ignore */ }
    if (generation !== micOpenGen) return null;
    const sid = liveStreamSession;
    liveStreamSession = null;
    if (sid && !liveStreamFailed) {
      try {
        const fin = await fetch('/api/transcribe/stream/commit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: sid }),
        });
        if (fin.status === 401) {
          await resetMobileStreamSession(sid);
          return { status: 401 };
        }
        if (fin.ok) return { status: 200, data: await fin.json() };
      } catch { /* fallback below */ }
      await resetMobileStreamSession(sid);
    } else if (sid) {
      await resetMobileStreamSession(sid);
    }
    if (generation !== micOpenGen) return null;
    const maxHttpSamples = Math.floor(30 * srcRate);
    const httpClip = merged.length > maxHttpSamples ? merged.subarray(merged.length - maxHttpSamples) : merged;
    const resp = await fetch('/api/transcribe', {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: encodeWav16k(httpClip, srcRate),
    });
    if (resp.status === 401) return { status: 401 };
    if (!resp.ok) return { status: resp.status };
    return { status: 200, data: await resp.json() };
  }

  async function releaseMicResources() {
    if (preMicAudioVol !== null && audioEl) {
      audioEl.volume = preMicAudioVol;
      preMicAudioVol = null;
    }
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
    try { micNodeSrc?.disconnect(); } catch { /* ignore */ }
    try { micNodeGain?.disconnect(); } catch { /* ignore */ }
    const proc = micNodeProc;
    const ctx = micCtx;
    const releaseLock = micLockRelease;
    micNodeSrc = null; micNodeProc = null; micNodeGain = null;
    micCtx = null;
    micLockRelease = null;
    if (proc) {
      if (proc.port) {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(done, 150);
          const prev = proc.port.onmessage;
          proc.port.onmessage = (ev) => {
            if (ev.data === 'flushed') { done(); return; }
            prev?.(ev);
          };
          try { proc.port.postMessage('flush'); } catch { done(); }
        });
        proc.port.onmessage = null;
      }
      proc.onaudioprocess = null;
      try { proc.disconnect(); } catch { /* ignore */ }
    }
    if (ctx) await ctx.close?.().catch(() => {});
    try { releaseLock?.(); } catch { /* ignore */ }
  }

  function discardCapture() {
    micOpenGen += 1;
    const sid = liveStreamSession;
    liveStreamSession = null;
    liveStreamFailed = true;
    micChunks = [];
    closeMobileVoiceWs();
    void resetMobileStreamSession(sid);
    void releaseMicResources();
    if (micBtn) micBtn.textContent = '语音';
  }

  ttsBtn?.addEventListener('click', () => {
    ttsOn = !ttsOn;
    try { localStorage.setItem('moss-mobile.tts', ttsOn ? '1' : '0'); } catch { /* ignore */ }
    if (!ttsOn) stopSpeakAudio();
    ttsBtn.setAttribute('aria-pressed', String(ttsOn));
    ttsBtn.textContent = ttsOn ? '播报 开' : '播报 关';
  });

  micBtn?.addEventListener('click', async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      const httpsPort = Number(location.port) === 18221 ? 18443 : location.port;
      const hint = !window.isSecureContext
        ? `手机/局域网访问麦克风需要 HTTPS 安全上下文：请改用 https://${location.hostname}:${httpsPort}/mobile 并在浏览器中信任自签名证书。`
        : '当前浏览器环境暂不支持麦克风采集。';
      onFlashError?.(!window.isSecureContext ? 'HTTPS REQ' : 'NO MIC');
      micBtn.title = hint;
      micBtn.textContent = !window.isSecureContext ? '需HTTPS' : '无麦';
      return;
    }
    if (openingMic || stoppingMic) return;
    if (micStream) {
      stoppingMic = true;
      micBtn.disabled = true;
      micBtn.textContent = '识别中';
      const generation = micOpenGen;
      const rate = micCtx?.sampleRate || 48000;
      try {
        await releaseMicResources();
        if (generation !== micOpenGen) return;
        const total = micChunks.reduce((n, b) => n + b.length, 0);
        const merged = new Float32Array(total);
        let off = 0;
        for (const c of micChunks) { merged.set(c, off); off += c.length; }
        micChunks = [];
        const res = await transcribeMobileAudio(merged, rate, generation);
        if (!res || generation !== micOpenGen) return;
        if (res.status === 401) {
          onAuthRequired?.('需要重新验证 4 位授权码');
        } else if (res.status === 200) {
          if (res.data?.voiceprint_rejected === true) onVoiceprintRejected?.();
          else if (res.data?.text) await onSendText?.(res.data.text);
        } else {
          onFlashError?.(`HTTP ${res.status}`);
        }
      } catch {
        if (generation === micOpenGen) onFlashError?.('ASR ERR');
      } finally {
        stoppingMic = false;
        micBtn.disabled = false;
        micBtn.textContent = '语音';
        if (!isSpeaking() && !micStream && !openingMic) scheduleIdleEmit('mic_ended');
      }
      return;
    }
    openingMic = true;
    const myGen = ++micOpenGen;
    stopSpeakAudio({ scheduleIdle: false });
    if (audioEl && !audioEl.paused && audioEl.volume > 0.25) {
      preMicAudioVol = audioEl.volume;
      audioEl.volume = 0.2;
    }
    try {
      if (navigator.locks?.request) {
        let acquired = false;
        await new Promise((resolve) => {
          void navigator.locks.request('moss-microphone', { ifAvailable: true }, (lock) => {
            if (!lock) {
              resolve();
              return;
            }
            acquired = true;
            return new Promise((relLock) => {
              micLockRelease = relLock;
              resolve();
            });
          });
        });
        if (!acquired || myGen !== micOpenGen) {
          if (myGen !== micOpenGen) await releaseMicResources();
          else onFlashError?.('MIC BUSY');
          openingMic = false;
          return;
        }
      }
      const { stream } = await openBestMicStream({
        baseAudio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (myGen !== micOpenGen) {
        stream?.getTracks().forEach((t) => t.stop());
        await releaseMicResources();
        return;
      }
      micStream = stream;
      micCtx = new AudioContext();
      await micCtx.resume().catch(() => {});
      if (myGen !== micOpenGen) return;
      micNodeSrc = micCtx.createMediaStreamSource(micStream);
      micChunks = [];
      startMobileStreamSession();
      const rate = micCtx.sampleRate || 48000;
      const silentGain = micCtx.createGain();
      silentGain.gain.value = 0;
      if (micCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        await micCtx.audioWorklet.addModule('/static/voice-capture.js');
        if (myGen !== micOpenGen || !micCtx) {
          await releaseMicResources();
          return;
        }
        const worklet = new AudioWorkletNode(micCtx, 'moss-voice-capture', { processorOptions: { emitPcm16: true } });
        worklet.port.onmessage = (ev) => {
          if (myGen !== micOpenGen) return;
          const d = ev.data;
          const rawFloat = d instanceof Float32Array ? d : d?.f32;
          if (rawFloat instanceof Float32Array && rawFloat.length) {
            micChunks.push(rawFloat);
            enqueueMobileStreamChunk(rawFloat, rate, d?.pcm16 ?? null);
          } else if (d?.pcm16 instanceof Uint8Array && d.pcm16.byteLength) {
            enqueueMobileStreamChunk(new Float32Array(0), rate, d.pcm16);
          }
        };
        micNodeSrc.connect(worklet);
        worklet.connect(silentGain);
        silentGain.connect(micCtx.destination);
        micNodeProc = worklet;
        micNodeGain = silentGain;
      } else {
        const proc = micCtx.createScriptProcessor(4096, 1, 1);
        let spCarry = new Float32Array(0);
        let spPhase = 0;
        const step = (Number(rate) || 48000) / 16000;
        proc.onaudioprocess = (ev) => {
          if (myGen !== micOpenGen) return;
          const copy = new Float32Array(ev.inputBuffer.getChannelData(0));
          if (!copy.length) return;
          micChunks.push(copy);
          const comb = spCarry.length ? (() => {
            const b = new Float32Array(spCarry.length + copy.length);
            b.set(spCarry, 0);
            b.set(copy, spCarry.length);
            return b;
          })() : copy;
          const nOut = comb.length > spPhase + step - 1e-6 ? Math.floor((comb.length - spPhase + 1e-6) / step) : 0;
          if (nOut > 0) {
            const out = new Int16Array(nOut);
            for (let i = 0; i < nOut; i++) {
              const a = Math.min(comb.length - 1, Math.max(0, Math.floor(spPhase + i * step)));
              const b = Math.min(comb.length, Math.max(a + 1, Math.floor(spPhase + (i + 1) * step)));
              let tot = 0;
              for (let j = a; j < b; j++) tot += comb[j];
              const v = Math.max(-1, Math.min(1, tot / (b - a)));
              out[i] = Math.round(v * (v < 0 ? 32768 : 32767));
            }
            const endPos = spPhase + nOut * step;
            const consumed = Math.min(comb.length, Math.floor(endPos));
            spCarry = new Float32Array(comb.subarray(consumed));
            spPhase = endPos - consumed;
            enqueueMobileStreamChunk(copy, rate, new Uint8Array(out.buffer));
          } else {
            spCarry = new Float32Array(comb);
          }
        };
        micNodeSrc.connect(proc);
        proc.connect(silentGain);
        silentGain.connect(micCtx.destination);
        micNodeProc = proc;
        micNodeGain = silentGain;
      }
      micBtn.textContent = '结束';
    } catch {
      if (myGen !== micOpenGen) return;
      closeMobileVoiceWs();
      await resetMobileStreamSession(liveStreamSession);
      liveStreamSession = null;
      micChunks = [];
      await releaseMicResources();
      micBtn.textContent = '无麦';
    } finally {
      openingMic = false;
      if (!isSpeaking() && !micStream) scheduleIdleEmit('mic_aborted');
    }
  });

  return {
    speakReply,
    discardCapture,
    stopSpeakAudio: () => stopSpeakAudio({ scheduleIdle: true }),
    shouldAutoSpeak: () => Boolean(ttsOn && !micStream && !openingMic),
    isTtsEnabled: () => ttsOn,
    isMicActive: () => Boolean(micStream),
    isSpeaking,
    getOutputEpoch: () => outputEpoch,
    refreshVoiceBackend,
    syncVoiceBackendFromState,
    getVoiceBackendInfo: () => voiceBackendInfo,
    onIdle(cb) {
      if (typeof cb !== 'function') return () => {};
      idleListeners.add(cb);
      return () => idleListeners.delete(cb);
    },
    teardown() {
      tearingDown = true;
      cancelIdleSchedule();
      idleListeners.clear();
      if (voiceBackendAbort) {
        voiceBackendAbort.abort();
        voiceBackendAbort = null;
      }
      discardCapture();
      stopSpeakAudio({ scheduleIdle: false });
    },
  };
}
