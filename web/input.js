class Mono extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.filled = 0;
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
      this.flush();
      this.port.postMessage(null);
    };
  }
  flush() {
    if (!this.filled) return;
    const block = this.buffer.subarray(0, this.filled);
    this.port.postMessage(block, [block.buffer]);
    this.buffer = new Float32Array(2048);
    this.filled = 0;
  }
  process(inputs) {
    if (this.done) return false;
    const samples = inputs[0]?.[0];
    if (samples) {
      let offset = 0;
      while (offset < samples.length) {
        const size = Math.min(
          samples.length - offset,
          this.buffer.length - this.filled,
        );
        this.buffer.set(samples.subarray(offset, offset + size), this.filled);
        this.filled += size;
        offset += size;
        if (this.filled === this.buffer.length) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("mono", Mono);
