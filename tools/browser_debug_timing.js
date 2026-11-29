(() => {
  globalThis.laserwebTimingTrace?.stop();
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  const audioPrototype = Context?.prototype;
  const writerPrototype = globalThis.WritableStreamDefaultWriter?.prototype;
  const originalTimestamp = audioPrototype?.getOutputTimestamp;
  const originalWrite = writerPrototype?.write;
  const timestampDescriptor = audioPrototype && Object.getOwnPropertyDescriptor(audioPrototype, "getOutputTimestamp");
  const writeDescriptor = writerPrototype && Object.getOwnPropertyDescriptor(writerPrototype, "write");
  const audio = [], writes = [], presentations = [];
  const writeLimitsMS = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
  const writeSummary = Object.fromEntries(["inline", "fullscreen"].map(name => [name,
    {count: 0, failed: 0, totalMilliseconds: 0, maxMilliseconds: 0,
      histogram: Array(writeLimitsMS.length + 1).fill(0)}]));
  let stopped = false, lastAudio = -Infinity;
  const video = document.querySelector("#native-video");
  let presentationCallback = null, presentationTimer = null;
  const phase = () => ({at: performance.now(), fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen)});
  const trace = {audio, writes, presentations, writeLimitsMS, writeSummary, context: null, stop() {
    if (stopped) return;
    stopped = true;
    if (presentationCallback !== null) video?.cancelVideoFrameCallback?.(presentationCallback);
    if (presentationTimer !== null) clearTimeout(presentationTimer);
    if (audioPrototype?.getOutputTimestamp === timestamp) {
      if (timestampDescriptor) Object.defineProperty(audioPrototype, "getOutputTimestamp", timestampDescriptor);
      else delete audioPrototype.getOutputTimestamp;
    }
    if (writerPrototype?.write === write) {
      if (writeDescriptor) Object.defineProperty(writerPrototype, "write", writeDescriptor);
      else delete writerPrototype.write;
    }
  }};
  function timestamp(...args) {
    const output = originalTimestamp.apply(this, args);
    trace.context = this;
    const at = performance.now();
    if (at - lastAudio >= 1000) {
      lastAudio = at;
      audio.push({...phase(), contextTime: this.currentTime, state: this.state,
        outputContextTime: output.contextTime, outputPerformanceTime: output.performanceTime,
        baseLatency: this.baseLatency, outputLatency: this.outputLatency});
      if (audio.length > 360) audio.shift();
    }
    return output;
  }
  function write(chunk) {
    const isVideo = typeof VideoFrame === "function" && chunk instanceof VideoFrame;
    const frameTimestamp = isVideo ? chunk.timestamp : undefined;
    const result = originalWrite.call(this, chunk);
    if (!isVideo) return result;
    const started = phase(), desiredSize = this.desiredSize;
    const settle = ok => {
      if (stopped) return;
      const milliseconds = performance.now() - started.at;
      const summary = writeSummary[started.fullscreen ? "fullscreen" : "inline"];
      summary.count += 1;
      if (!ok) summary.failed += 1;
      summary.totalMilliseconds += milliseconds;
      summary.maxMilliseconds = Math.max(summary.maxMilliseconds, milliseconds);
      const bucket = writeLimitsMS.findIndex(limit => milliseconds <= limit);
      summary.histogram[bucket < 0 ? writeLimitsMS.length : bucket] += 1;
      writes.push({...started, frameTimestamp, milliseconds, desiredSize, ok});
      if (writes.length > 256) writes.shift();
    };
    result.then(() => settle(true), () => settle(false));
    return result;
  }
  function observePresentation() {
    if (stopped || typeof video?.requestVideoFrameCallback !== "function") return;
    presentationCallback = video.requestVideoFrameCallback((callbackTime, metadata) => {
      presentationCallback = null;
      if (stopped) return;
      presentations.push({...phase(), callbackTime, mediaTime: metadata.mediaTime,
        presentedFrames: metadata.presentedFrames, expectedDisplayTime: metadata.expectedDisplayTime});
      if (presentations.length > 360) presentations.shift();
      presentationTimer = setTimeout(observePresentation, 1000);
    });
  }
  if (typeof originalTimestamp === "function") audioPrototype.getOutputTimestamp = timestamp;
  if (typeof originalWrite === "function") writerPrototype.write = write;
  globalThis.laserwebTimingTrace = trace;
  observePresentation();
  return {audioClock: audioPrototype?.getOutputTimestamp === timestamp, videoWrites: writerPrototype?.write === write};
})()
