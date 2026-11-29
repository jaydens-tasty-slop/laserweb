class PulseObserver extends AudioWorkletProcessor {
  constructor() { super(); this.lastPulse = -Infinity; this.lastHeartbeat = -Infinity; this.blocks = 0; this.maximumRMS = 0; }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    for (let channel = 0; channel < output.length; channel++) {
      if (input?.[channel]) output[channel].set(input[channel]);
    }
    const samples = input?.[0];
    this.blocks++;
    if (samples) {
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / samples.length);
      this.maximumRMS = Math.max(this.maximumRMS, rms);
      if (rms > 0.003 && currentTime - this.lastPulse > 0.5) {
        this.lastPulse = currentTime;
        this.port.postMessage({ kind: 'pulse', audioTime: currentFrame / sampleRate });
      }
    }
    if (currentTime - this.lastHeartbeat >= 0.5) {
      this.lastHeartbeat = currentTime;
      this.port.postMessage({kind: 'heartbeat', blocks: this.blocks, channels: input?.length ?? 0,
        audioTime: currentFrame / sampleRate, maximumRMS: this.maximumRMS});
    }
    return true;
  }
}
registerProcessor('pulse-observer', PulseObserver);
