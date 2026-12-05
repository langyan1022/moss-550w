/**
 * Speech output playback runner for MOSS 550W Console.
 *
 * Handles sentence-pair and incremental playback queues, media ducking,
 * quiet-edge crossfades, timed captions, and live AnalyserNode FFT pumping.
 *
 * Pure factory-injected — zero bare DOM queries and zero circular imports.
 */
import { expressiveText, isVerseCategory } from '/static/speech-delivery.js?v=v5-erhua';
import { isStatementSpeech } from './duplex-policy.js';
import {
  canBatchSentencePair,
  fetchSpeakBatch,
  fetchWavResponse,
  leadingReplySilence,
  playbackPlan,
  prefetchSlot,
  quietEdges,
  requestVoice,
  resolvePreparedLead,
  timedCaptions,
  waitForPause,
} from './voice-audio-utils.js';

export function createVoicePlayback(deps) {
  const {
    tts, outputEpoch, greetingCache, getMode, getTtsEnabled, getRoomAmount,
    isMicActive, canStartOptionalSpeech, getActiveMediaNodes, openSpeechOutput,
    interruptSpeech, emitSpeech, onSpeechState, onSpeechFrame, onCaption, onCaptionMeta, onStatus,
  } = deps;

  async function speakText(text, {
    category = 'reply', turnId = null, optional = false, signal,
    space = getRoomAmount(), useGreetingCache = false, expression = undefined,
    emotion = undefined, emotionMeta = null,
    narration = undefined, allowEdgeTrim = true, replaying = false, incremental = null,
  } = {}) {
    if (category === 'greeting') { category = 'reply'; optional = true; }
    if (!getTtsEnabled()) {
      if (optional) onStatus?.('voice.disabled');
      return 'disabled';
    }
    if ((!incremental && !text?.trim()) || signal?.aborted) return 'stopped';
    if (getMode?.() !== 'live') {
      onStatus?.('voice.unavailable');
      return 'unavailable';
    }
    if (optional && (tts.active || isMicActive() || canStartOptionalSpeech?.() === false)) {
      onStatus?.('voice.busy');
      return 'busy';
    }

    const plan = incremental ? null : playbackPlan(text, category, narration);
    if (plan && !plan.sentences.length) return 'unavailable';
    const { sentences = [], firstSpoken, lead } = plan ? resolvePreparedLead(plan.sentences, tts.prepared, {
      turnId, category, space, expression, emotion, narration, replaying, useGreetingCache,
    }) : {};
    const trim = allowEdgeTrim && ['reply', 'warm'].includes(category) && !expression &&
      sentences.length > 1 && firstSpoken === sentences[0].spoken;
    const trimLead = !incremental && allowEdgeTrim && ['reply', 'warm'].includes(category) && !expression && !narration && !replaying && !useGreetingCache;
    if (lead) tts.prepared = null;

    interruptSpeech();
    const myEpoch = outputEpoch.currentEpoch();
    const id = turnId || `fui-voice-${++tts.counter}`;
    const controller = lead?.aborter ?? new AbortController();
    const cancel = () => {
      if (tts.abort === controller) interruptSpeech();
    };
    tts.id = id;
    tts.abort = controller;
    tts.active = true;
    signal?.addEventListener('abort', cancel, { once: true });
    emitSpeech('pending', emotion ? { id, emotion } : { id });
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
    const restoreMusic = () => { for (const restore of ducked.values()) restore(); };
    const onLateMediaStart = (ev) => {
      if (controller.signal.aborted || !tts.active) return;
      const el = ev.detail?.element;
      if (el && !el.paused) duckMusic(el);
      else for (const node of getActiveMediaNodes()) if (!node.paused) duckMusic(node);
    };
    window.addEventListener('moss-media-start', onLateMediaStart, { signal: controller.signal });
    controller.signal.addEventListener('abort', restoreMusic, { once: true });

    let outcome = 'stopped';
    let savedGreeting = null;
    let resolveFinish;
    const finishedPromise = new Promise((resolve) => { resolveFinish = resolve; });
    tts.held = { id, promise: finishedPromise };

    try {
      await openSpeechOutput(controller.signal);
      if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
      if (incremental) {
        await incremental.bind({
          signal: controller.signal,
          decodeAudioData: (bytes) => tts.ctx.decodeAudioData(bytes),
        });
      } else if (useGreetingCache) {
        const clips = await greetingCache.read(text, space);
        if (clips?.length === sentences.length) savedGreeting = clips;
      }
      if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';

      const allowsPair = !useGreetingCache && (isVerseCategory(category) || ['reply', 'warm'].includes(category));
      let batchAvailable = false;
      let batchFailed = false;

      async function prepareOne(index) {
        const { spoken, caption } = sentences[index];
        const voiceText = index === 0 && !isVerseCategory(category) ? expressiveText(spoken, expression, emotion) : spoken;
        if (savedGreeting?.[index]) {
          const audio = await tts.ctx.decodeAudioData(await savedGreeting[index].arrayBuffer());
          return { audio, caption, shortCue: false };
        }
        const automatic = category === 'media' && !replaying && sentences.length === 1;
        const earlyResp = index === 0 ? await lead?.response : null;
        if (controller.signal.aborted) throw controller.signal.reason;
        const resp = earlyResp ?? await fetchWavResponse(voiceText, category, space, controller.signal, automatic, emotion);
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
                return requestVoice(voiceText, category, false, undefined, space, emotion)
                  .then((r) => r.body?.cancel()).catch(() => {});
              }
            }).catch(() => {});
          };
          if (getActiveMediaNodes().some((n) => !n.paused && !n.ended)) warm({ detail: { turnId } });
          else {
            window.addEventListener('moss-media-start', warm);
            warmTimer = setTimeout(() => window.removeEventListener('moss-media-start', warm), 12000);
          }
        }
        const audio = await tts.ctx.decodeAudioData(await resp.arrayBuffer());
        if (!outputEpoch.isCurrent(myEpoch)) throw new DOMException('Stale output epoch', 'AbortError');
        return { audio, caption, shortCue };
      }

      async function preparePair(index) {
        const parts = sentences.slice(index, index + 2);
        const res = await fetchSpeakBatch(parts, {
          category, space, emotion, signal: controller.signal, decodeAudioData: (buf) => tts.ctx.decodeAudioData(buf),
        });
        if (!res.ok) {
          batchFailed = true;
          return null;
        }
        batchAvailable = res.batchAvailable;
        return res.decoded;
      }

      const queue = [];
      let audioEnd = null;
      let stopIncrementalClip;

      async function pauseIfNeeded(ms) {
        const elapsed = audioEnd === null ? 0 : Math.max(0, (tts.ctx.currentTime - audioEnd) * 1000);
        if (ms <= elapsed) return;
        await waitForPause(ms - elapsed, controller.signal);
      }

      function fillQueue(index, playingSeconds) {
        if (queue.length) return;
        if (incremental) {
          const next = prefetchSlot(Promise.resolve().then(() => incremental.take()));
          queue.push(next);
          void next.done.then(() => {
            if (next.error && !controller.signal.aborted && outputEpoch.isCurrent(myEpoch)) stopIncrementalClip?.();
          });
          return;
        }
        if (index >= sentences.length) return;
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

      fillQueue(0, 0);
      for (let index = 0; incremental || index < sentences.length; index++) {
        const sentence = index + 1;
        const count = incremental ? sentence : sentences.length;
        const next = queue.shift();
        if (index && !next.ready) emitSpeech('pending', { id, sentence, count });
        await next.done;
        if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
        if (next.error) throw next.error;
        if (incremental && next.value === null) break;

        const { audio, caption, shortCue } = next.value;
        fillQueue(index + 1, audio.duration);
        const pauseBefore = sentences[index]?.pauseBefore;
        if (pauseBefore) {
          await pauseIfNeeded(pauseBefore);
          if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
        }

        const src = tts.ctx.createBufferSource();
        src.buffer = audio;
        const edges = trim && !shortCue ? quietEdges(audio) : { head: 0, tail: 0 };
        const nextSentence = sentences[index + 1];
        const offset = pauseBefore ? 0
          : index ? edges.head : (trimLead && !shortCue ? leadingReplySilence(audio) : 0);
        const tail = nextSentence && !nextSentence.pauseBefore ? edges.tail : 0;
        const gain = offset || tail ? tts.ctx.createGain() : null;
        if (gain) src.connect(gain).connect(tts.analyser);
        else src.connect(tts.analyser);
        tts.source = src;

        for (const mediaNode of getActiveMediaNodes()) if (!mediaNode.paused) duckMusic(mediaNode);

        const clock = tts.ctx.currentTime;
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
          id, text: fullCaption, category, sentence, count, seconds: duration, shortCue,
          ...(emotion ? { emotion } : {}),
        };
        const buildCaptionMeta = (pos) => {
          const cue = cues[cueIdx];
          const startAt = cue?.at || 0;
          const endAt = cueIdx + 1 < cues.length ? cues[cueIdx + 1].at : Math.max(startAt + 0.05, timing.seconds);
          const progress = Math.min(1, Math.max(0, (pos - startAt) / Math.max(0.05, endAt - startAt)));
          const sentenceCue = incremental || count > 1;
          const cueCount = sentenceCue ? count : cues.length;
          const cueIndex = sentenceCue ? index : cueIdx;
          return { text: cue?.text || '', progress, cueIndex, cueCount, category };
        };
        const emitProgress = (position, meta) => emitSpeech('progress', {
          ...timing, position, progress: meta.progress, cueIndex: meta.cueIndex, cueCount: meta.cueCount, caption: meta.text,
        });

        const successor = queue[0];
        if (tail && successor) {
          void successor.done.then(() => {
            if (successor.error || controller.signal.aborted || tts.source !== src) return;
            const tailFade = 0.018;
            const stopAt = Math.max(clock + duration - tail, tts.ctx.currentTime + tailFade + 0.006);
            if (stopAt >= audioEnd - 0.015) return;
            gain.gain.setValueAtTime(1, stopAt - tailFade);
            gain.gain.linearRampToValueAtTime(0, stopAt);
            src.stop(stopAt);
            audioEnd = stopAt;
            timing.seconds = stopAt - clock;
          });
        }

        await new Promise((resolve, reject) => {
          const freq = new Uint8Array(tts.analyser.frequencyBinCount);
          const time = new Float32Array(tts.analyser.fftSize);
          let lastSpeechFrameAt = 0;
          const pump = (now) => {
            if (!tts.active || tts.source !== src || !tts.analyser) return;
            if (!document.hidden && now - lastSpeechFrameAt >= 42) {
              lastSpeechFrameAt = now;
              tts.analyser.getByteFrequencyData(freq);
              tts.analyser.getFloatTimeDomainData(time);
              if (!tts.paused) {
                let energy = 0;
                for (let i = 0; i < time.length; i += 1) energy += time[i] * time[i];
                const rms = Math.sqrt(energy / time.length);
                tts.speakerRms = rms > tts.speakerRms
                  ? tts.speakerRms * 0.45 + rms * 0.55
                  : tts.speakerRms * 0.8 + rms * 0.2;
                tts.speakerRmsAt = now;
                const recent = tts.recentSpoken.at(-1);
                if (recent?.text === fullCaption) recent.at = now;
              }
              onSpeechFrame?.({ freq, time, sampleRate: tts.ctx.sampleRate });
            }
            const position = Math.min(timing.seconds, Math.max(0, tts.ctx.currentTime - clock));
            const prevCue = cueIdx;
            while (cueIdx + 1 < cues.length && position >= cues[cueIdx + 1].at) cueIdx++;
            if (cueIdx !== prevCue) {
              const meta = buildCaptionMeta(position);
              onCaption?.(meta.text);
              onCaptionMeta?.(meta);
              emitProgress(position, meta);
              lastProgress = position;
              lastMetaAt = position;
            } else {
              if (position - lastMetaAt >= 0.075) {
                onCaptionMeta?.(buildCaptionMeta(position));
                lastMetaAt = position;
              }
              if (position - lastProgress >= 0.24) {
                emitProgress(position, buildCaptionMeta(position));
                lastProgress = position;
              }
            }
            tts.raf = requestAnimationFrame(pump); // fui-lint-ignore: R15 active only while TTS buffer is playing
          };

          let finished = false;
          const finish = (error) => {
            if (finished) return;
            finished = true;
            if (stopIncrementalClip === abort) stopIncrementalClip = undefined;
            controller.signal.removeEventListener('abort', abort);
            try { src.disconnect(); } catch { /* ignore */ }
            try { gain?.disconnect(); } catch { /* ignore */ }
            if (tts.source === src) {
              tts.source = null;
              tts.speakerRmsAt = performance.now();
              cancelAnimationFrame(tts.raf);
              tts.raf = 0;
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
          if (incremental) stopIncrementalClip = abort;

          try {
            if (offset) src.start(0, offset);
            else src.start();
          } catch (error) {
            finish(error);
            return;
          }
          tts.audioEnd = audioEnd;
          tts.spokenText = fullCaption;
          tts.recentSpoken.push({ text: fullCaption, at: performance.now() });
          if (tts.recentSpoken.length > 8) tts.recentSpoken.shift();
          const activeEmo = emotionMeta || (emotion ? { id: emotion } : null);
          onSpeechState?.({ active: true, turnId: id, ...(activeEmo ? { emotion: activeEmo } : {}) });
          onStatus?.('voice.speaking', emotion ? String(emotion) : '');
          const startMeta = buildCaptionMeta(0);
          onCaption?.(startMeta.text);
          onCaptionMeta?.(startMeta);
          emitSpeech('start', {
            ...timing, epoch: myEpoch, statement: isStatementSpeech(fullCaption), position: 0,
            progress: startMeta.progress, cueIndex: startMeta.cueIndex, cueCount: startMeta.cueCount, caption: startMeta.text,
          });
          pump(performance.now());
        });
        if (controller.signal.aborted || !outputEpoch.isCurrent(myEpoch)) return 'stopped';
      }

      if (plan?.finalPause) {
        await pauseIfNeeded(plan.finalPause);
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
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      if (tts.abort === controller) {
        tts.id = null;
        tts.abort = null;
        tts.active = false;
        tts.paused = false;
        tts.audioEnd = 0;
        tts.spokenText = '';
        tts.speakerRmsAt = performance.now();
        tts.held = null;
        onSpeechFrame?.(null);
        onSpeechState?.({ active: false });
        onCaption?.('');
        onCaptionMeta?.(null);
        onStatus?.(outcome === 'unavailable' ? 'voice.unavailable' : 'voice.ready');
      }
    }
  }

  return { speakText };
}
