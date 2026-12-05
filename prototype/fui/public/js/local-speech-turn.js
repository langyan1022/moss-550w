import { planLocalSpeech } from './local-speech-plan.js';

// A single producer follows stable text units. The player consumes decoded buffers in order.
export function createLocalSpeechTurn(load) {
  const controller = new AbortController();
  const planned = [];
  const ready = [];
  let cursor = 0;
  let decode;
  let busy = false;
  let final = false;
  let released = false;
  let failure;
  let sampleRate;
  let frames = 0;
  let wake;

  function notify() {
    wake?.();
    wake = undefined;
  }

  function cancel() {
    ready.length = 0;
    controller.abort();
    notify();
  }

  async function produce() {
    if (busy || !decode || controller.signal.aborted || failure) return;
    busy = true;
    try {
      while (cursor < planned.length && (!released || ready.length < 4)) {
        const clips = await load(planned[cursor], controller.signal, decode);
        if (controller.signal.aborted) return;
        cursor++;
        for (const clip of clips) {
          sampleRate ??= clip.audio.sampleRate;
          if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate !== clip.audio.sampleRate ||
              !Number.isInteger(clip.audio.length) || clip.audio.length <= 0) {
            throw new Error('Invalid decoded PCM buffer');
          }
          ready.push(clip);
          frames += clip.audio.length;
        }
        released ||= planned[0].kind !== 'comma' || sampleRate !== undefined && frames >= sampleRate;
        notify();
      }
      if (final && cursor === planned.length) {
        released = true;
        notify();
      }
    } catch (error) {
      failure = error;
      ready.length = 0;
      notify();
    } finally {
      busy = false;
    }
  }

  return {
    signal: controller.signal,
    cancel,
    update(text, isFinal = false) {
      if (controller.signal.aborted || failure || final) return;
      const next = planLocalSpeech(text.trimStart(), { final: isFinal });
      if (planned.some((unit, i) => unit.kind !== next[i]?.kind || unit.text !== next[i]?.text)) {
        cancel();
        return;
      }
      planned.push(...next.slice(planned.length));
      final = isFinal;
      void produce();
    },
    bind({ signal, decodeAudioData }) {
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
      decode = decodeAudioData;
      void produce();
    },
    async take() {
      for (;;) {
        controller.signal.throwIfAborted();
        if (failure) throw failure;
        if (released && ready.length) {
          const clip = ready.shift();
          void produce();
          return clip;
        }
        if (final && cursor === planned.length) return null;
        await new Promise(resolve => { wake = resolve; });
      }
    },
  };
}
