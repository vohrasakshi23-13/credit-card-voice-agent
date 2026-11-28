// Runs on the browser's audio thread: converts microphone audio to 16 kHz, 16-bit PCM
// and hands it over in 100 ms frames.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.carry = 0;
    this.frame = new Int16Array(1600);
    this.fill = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    // Average each group of source samples down to one 16 kHz sample.
    let pos = this.carry;
    while (pos < input.length) {
      const start = Math.floor(pos);
      const end = Math.min(input.length, Math.floor(pos + this.ratio));
      let sum = 0;
      for (let i = start; i < end; i++) sum += input[i];
      const v = end > start ? sum / (end - start) : input[start];
      this.frame[this.fill++] = Math.max(-1, Math.min(1, v)) * 0x7fff;
      if (this.fill === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(1600);
        this.fill = 0;
      }
      pos += this.ratio;
    }
    this.carry = pos - input.length;
    return true;
  }
}
registerProcessor("mic-processor", MicProcessor);
