/* global AudioWorkletProcessor, registerProcessor */
// The microphone as raw audio (recorder.ts): 16-bit mono in tenths of a
// second, at the audio context's rate. Any message asks for what is left.
class Pcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(1600);
    this.n = 0;
    this.port.onmessage = () => {
      this.flush();
      this.port.postMessage(null);
    };
  }
  flush() {
    if (!this.n) return;
    const pcm = this.buf.slice(0, this.n);
    this.n = 0;
    this.port.postMessage(pcm, [pcm.buffer]);
  }
  process([channels]) {
    const length = channels[0]?.length ?? 0;
    for (let i = 0; i < length; i++) {
      let v = 0;
      for (const c of channels) v += c[i];
      this.buf[this.n++] = Math.max(-1, Math.min(1, v / channels.length)) * 32767;
      if (this.n === this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor("pcm", Pcm);
