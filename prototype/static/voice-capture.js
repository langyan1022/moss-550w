function downsampleCarryTo16kPcm16(samples, carry, phase, sampleRate, flush = false) {
  const srcRate = Number(sampleRate) || 48000;
  const combined = carry && carry.length ? (() => {
    const buf = new Float32Array(carry.length + samples.length);
    buf.set(carry, 0);
    buf.set(samples, carry.length);
    return buf;
  })() : samples;
  if (!combined.length) {
    return { pcm16: new Uint8Array(0), nextCarry: new Float32Array(0), nextPhase: 0 };
  }
  const step = srcRate / 16000;
  let outCount = 0;
  if (flush) {
    outCount = combined.length > phase ? Math.max(1, Math.ceil((combined.length - phase) / step)) : 0;
  } else if (combined.length > phase + step - 1e-6) {
    outCount = Math.floor((combined.length - phase + 1e-6) / step);
  }
  if (outCount <= 0) {
    return {
      pcm16: new Uint8Array(0),
      nextCarry: flush ? new Float32Array(0) : new Float32Array(combined),
      nextPhase: flush ? 0 : phase,
    };
  }
  const out = new Int16Array(outCount);
  for (let i = 0; i < outCount; i++) {
    const a = Math.min(combined.length - 1, Math.max(0, Math.floor(phase + i * step)));
    const b = Math.min(combined.length, Math.max(a + 1, Math.floor(phase + (i + 1) * step)));
    let total = 0;
    for (let j = a; j < b; j++) total += combined[j];
    const v = Math.max(-1, Math.min(1, total / (b - a)));
    out[i] = Math.round(v * (v < 0 ? 32768 : 32767));
  }
  if (flush) {
    return {
      pcm16: new Uint8Array(out.buffer),
      nextCarry: new Float32Array(0),
      nextPhase: 0,
    };
  }
  const endPos = phase + outCount * step;
  const consumed = Math.min(combined.length, Math.floor(endPos));
  return {
    pcm16: new Uint8Array(out.buffer),
    nextCarry: new Float32Array(combined.subarray(consumed)),
    nextPhase: endPos - consumed,
  };
}

class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.emitPcm16 = Boolean(options?.processorOptions?.emitPcm16);
    this.block = new Float32Array(1920);
    this.count = 0;
    this.pcmCarry = new Float32Array(0);
    this.pcmPhase = 0;
    this.port.onmessage = () => {
      if (this.count) {
        const tail = this.block.slice(0, this.count);
        this.count = 0;
        this._emit(tail, true);
      } else if (this.emitPcm16 && this.pcmCarry.length) {
        this._emit(new Float32Array(0), true);
      }
      this.pcmCarry = new Float32Array(0);
      this.pcmPhase = 0;
      this.port.postMessage("flushed");
    };
  }
  _emit(floatSlice, flush = false) {
    if (this.emitPcm16) {
      const { pcm16, nextCarry, nextPhase } = downsampleCarryTo16kPcm16(
        floatSlice,
        this.pcmCarry,
        this.pcmPhase,
        globalThis.sampleRate,
        flush,
      );
      this.pcmCarry = nextCarry;
      this.pcmPhase = nextPhase;
      if (!floatSlice.length && !pcm16.length) return;
      this.port.postMessage({ f32: floatSlice, pcm16 }, [floatSlice.buffer, pcm16.buffer]);
      return;
    }
    if (!floatSlice.length) return;
    this.port.postMessage(floatSlice, [floatSlice.buffer]);
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input) for (const value of input) {
      this.block[this.count++] = value;
      if (this.count === this.block.length) {
        this._emit(this.block, false);
        this.block = new Float32Array(1920);
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor("moss-voice-capture", VoiceCapture);
