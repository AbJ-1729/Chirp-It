// Sends microphone audio to the page in blocks of 2048 samples, one array per channel.
class MicTap extends AudioWorkletProcessor {
  constructor() { super(); this.bufs = null; this.n = 0; }
  process([input]) {
    if (!input || !input.length) return true;
    if (!this.bufs || this.bufs.length !== input.length) { this.bufs = input.map(() => new Float32Array(2048)); this.n = 0; }
    for (let i = 0; i < input[0].length; i++) {
      for (let c = 0; c < input.length; c++) this.bufs[c][this.n] = input[c][i];
      if (++this.n === 2048) {
        this.port.postMessage(this.bufs, this.bufs.map(b => b.buffer));
        this.bufs = input.map(() => new Float32Array(2048));
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic-tap', MicTap);
