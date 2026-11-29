(() => {
  globalThis.laserwebSupplyTrace?.stop();
  const OriginalWorker = globalThis.Worker;
  const prototype = OriginalWorker?.prototype;
  const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, "postMessage");
  if (typeof descriptor?.value !== "function") return {recording: false, reason: "Worker unavailable"};
  const media = [], transport = [], listeners = [];
  const observed = new WeakSet();
  const lastSample = {media: -Infinity, transport: -Infinity};
  let stopped = false;
  const scalars = (value, names) => Object.fromEntries(names
    .filter(name => Number.isFinite(value?.[name]))
    .map(name => [name, value[name]]));
  const readNames = ["readCommands", "readBytes", "readMilliseconds", "waitMilliseconds",
    "serviceMilliseconds", "maximumReadMilliseconds", "prefetchHits", "prefetchDiscards"];
  const pumpNames = ["pumpCalls", "pumpMilliseconds", "maximumPumpMilliseconds",
    "outputFrames", "outputMilliseconds", "maximumOutputMilliseconds"];
  const bufferingNames = ["targetSeconds", "targetBytes", "maximumBytes",
    "bufferedBytes", "pendingBytes", "byteRate"];
  function observe(worker) {
    if (observed.has(worker)) return;
    observed.add(worker);
    const listener = event => {
      const message = event.data;
      const source = message?.source;
      if (stopped || message?.type !== "debug-metrics" ||
          (source !== "media" && source !== "transport")) return;
      const at = performance.now();
      if (at - lastSample[source] < 1000) return;
      lastSample[source] = at;
      const metrics = message.metrics;
      const video = document.querySelector("#native-video");
      const sample = {at, fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen),
        button: document.querySelector("#play-dvd")?.dataset.state};
      if (source === "media") {
        sample.read = scalars(metrics?.readPerformance, readNames);
        sample.pump = scalars(metrics?.pumpPerformance, pumpNames);
        sample.buffer = scalars(metrics?.buffering, bufferingNames);
        sample.frames = scalars(metrics, ["videoFramesDecoded", "audioFramesDecoded",
          "videoDemuxQueueSize", "videoDemuxBytesQueued", "videoDecodeQueueSize",
          "videoFramesPending", "videoFramesOutstanding"]);
        sample.packaging = scalars(metrics?.packaging, ["audioPackets", "audioSamples",
          "audioClippedSamples", "maximumAudioPeak", "maximumAudioGapSamples",
          "maximumAudioOverlapSamples", "videoSamplesPending", "audioSamplesPending",
          "fragments", "repairedVideoTimestamps"]);
        media.push(sample); if (media.length > 240) media.shift();
      } else {
        sample.read = scalars(metrics?.readTiming, ["commands", "bytes", "roundTripMilliseconds",
          "refillGapMilliseconds", "publishMilliseconds"]);
        transport.push(sample); if (transport.length > 240) transport.shift();
      }
    };
    worker.addEventListener("message", listener);
    listeners.push(() => worker.removeEventListener("message", listener));
  }
  function postMessage(...args) {
    observe(this);
    return descriptor.value.apply(this, args);
  }
  Object.defineProperty(prototype, "postMessage", {...descriptor, value: postMessage});
  const trace = {media, transport, stop() {
    if (stopped) return;
    stopped = true;
    for (const remove of listeners) remove();
    if (prototype.postMessage === postMessage) Object.defineProperty(prototype, "postMessage", descriptor);
  }};
  globalThis.laserwebSupplyTrace = trace;
  return {recording: prototype.postMessage === postMessage, capacityPerSource: 240,
    intervalMS: 1000, observes: "Existing and new Workers after their next postMessage; scalar debug metrics only"};
})()
