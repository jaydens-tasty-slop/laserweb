(() => {
  globalThis.laserwebPlaybackTrace?.stop();
  const video = document.querySelector("#native-video");
  const samples = [], events = [], transitions = [], handlers = [];
  const compact = snapshot => snapshot ? {
    playback: snapshot.states?.playback, audioContext: snapshot.states?.audioContext,
    decoded: snapshot.counters?.videoFramesDecoded,
    rendered: snapshot.counters?.videoFramesRendered,
    dropped: snapshot.counters?.videoFramesMainDropped,
    workerDropped: snapshot.counters?.videoFramesWorkerDropped,
    audioDecoded: snapshot.counters?.audioFramesDecoded,
    audioUnderruns: snapshot.counters?.audioUnderruns,
    bytes: snapshot.counters?.dataInBytes,
    reads: snapshot.counters?.scsiExecSent, readReplies: snapshot.counters?.scsiResultsReceived,
    decodeQueue: snapshot.gauges?.videoDecodeQueueSize,
    videoPending: snapshot.gauges?.videoFramesPending,
    videoOutstanding: snapshot.gauges?.videoFramesOutstanding,
    mainQueue: snapshot.gauges?.videoMainQueueSize,
    audioBufferedMS: snapshot.gauges?.audioBufferedMilliseconds,
    demuxQueue: snapshot.gauges?.videoDemuxQueueSize,
    demuxBytes: snapshot.gauges?.videoDemuxBytesQueued,
    skewMS: snapshot.presentation?.videoAudioSkewMilliseconds,
    nativeAheadSeconds: snapshot.presentation?.bufferedAheadSeconds,
    audioClock: snapshot.presentation?.audioClock,
    audioCodec: snapshot.presentation?.audioCodec,
    packaging: snapshot.packaging,
  } : null;
  const sample = () => {
    const quality = video?.getVideoPlaybackQuality?.();
    const snapshot = JSON.parse(document.querySelector("#debug-overlay")?.dataset.snapshot ?? "null");
    samples.push({at: performance.now(), visible: !document.hidden,
      button: document.querySelector("#play-dvd")?.dataset.state,
      fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen),
      paused: video?.paused, readyState: video?.readyState, time: video?.currentTime,
      buffered: video?.buffered ? Array.from({length: Math.min(8, video.buffered.length)}, (_, i) =>
        [video.buffered.start(i), video.buffered.end(i)]) : [],
      frames: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames,
      snapshot: compact(snapshot)});
    if (samples.length > 320) samples.shift();
  };
  for (const [target, names] of [[document, ["visibilitychange", "fullscreenchange"]],
    [video, ["webkitbeginfullscreen", "webkitendfullscreen", "pause", "play", "playing", "waiting", "stalled", "error"]]]) {
    for (const name of names) {
      const handler = () => {
        // Media waiting/play/pause can flood during recovery. Keep fullscreen
        // and visibility transitions independently of that bounded history.
        const event = {at: performance.now(), name, visible: !document.hidden, paused: video?.paused,
          time: video?.currentTime, readyState: video?.readyState};
        if (name.includes("fullscreen") || name === "visibilitychange") {
          transitions.push(event); if (transitions.length > 32) transitions.shift(); sample();
        } else {events.push(event); if (events.length > 64) events.shift();}
      };
      target?.addEventListener(name, handler);
      handlers.push(() => target?.removeEventListener(name, handler));
    }
  }
  const timer = setInterval(sample, 1000);
  const started = performance.now();
  const trace = {started, samples, events, transitions, stop() {
    clearInterval(timer); for (const remove of handlers) remove();
  }};
  globalThis.laserwebPlaybackTrace = trace;
  sample();
  return {recording: true, started, capacity: 320, intervalMS: 1000};
})()
