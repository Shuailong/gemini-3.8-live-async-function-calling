class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.buffer = [];
    this.chunkSamples = 512; // 32ms @ 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }
    const ch0 = input[0];
    const ratio = sampleRate / this.targetRate;

    let sumSq = 0;
    for (let i = 0; i < ch0.length; i++) {
      sumSq += ch0[i] * ch0[i];
    }
    const rms = Math.sqrt(sumSq / ch0.length);

    if (Math.abs(ratio - 1.0) < 0.001) {
      for (let i = 0; i < ch0.length; i++) {
        this.buffer.push(ch0[i]);
      }
    } else {
      const outLen = Math.floor(ch0.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const srcIdx = i * ratio;
        const idx0 = Math.floor(srcIdx);
        const idx1 = Math.min(idx0 + 1, ch0.length - 1);
        const frac = srcIdx - idx0;
        const sample = ch0[idx0] * (1 - frac) + ch0[idx1] * frac;
        this.buffer.push(sample);
      }
    }

    while (this.buffer.length >= this.chunkSamples) {
      const slice = this.buffer.splice(0, this.chunkSamples);
      const pcm16 = new Int16Array(this.chunkSamples);
      for (let i = 0; i < this.chunkSamples; i++) {
        const clamped = Math.max(-1, Math.min(1, slice[i]));
        pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      }
      this.port.postMessage(
        { pcmBuffer: pcm16.buffer, rms },
        [pcm16.buffer]
      );
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
