// Collects mono float32 frames from the audio graph and posts them in ~256 ms batches.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096); this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') { this.port.postMessage(this.buf.slice(0, this.n)); this.n = 0; this.port.postMessage('flushed'); }
    };
  }
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const a = ch[0];
      for (let i = 0; i < a.length; i++) {
        let v = a[i];
        for (let c = 1; c < ch.length; c++) v += ch[c][i];
        this.buf[this.n++] = v / ch.length;
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(4096); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('recorder', Recorder);
