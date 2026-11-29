// Run through browser_debug_cdp.mjs or browser_debug.py. Scalar observations only.
(async () => {
  const settings = globalThis.laserwebPhaseSettings ?? {};
  const seconds = settings.seconds ?? 30;
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 35) throw Error('Phase duration must be 5..35 seconds');
  const video = document.querySelector('#native-video');
  const sample = () => {
    const snapshot = JSON.parse(document.querySelector('#debug-overlay')?.dataset.snapshot ?? 'null');
    const quality = video?.getVideoPlaybackQuality?.();
    const ranges = video?.buffered;
    return {at: performance.now(), visible: !document.hidden,
      button: document.querySelector('#play-dvd')?.dataset.state,
      title: document.querySelector('#title-select')?.value,
      fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen),
      time: video?.currentTime, paused: video?.paused, readyState: video?.readyState,
      totalFrames: quality?.totalVideoFrames, droppedFrames: quality?.droppedVideoFrames,
      rendered: snapshot?.counters?.videoFramesRendered,
      buffered: ranges ? Array.from({length: Math.min(8, ranges.length)}, (_, i) => [ranges.start(i), ranges.end(i)]) : [],
      audioClock: snapshot?.presentation?.audioClock, audioCodec: snapshot?.presentation?.audioCodec,
      nativeAheadSeconds: snapshot?.presentation?.bufferedAheadSeconds,
      errors: snapshot ? {video: snapshot.counters?.videoDecodeErrors, audio: snapshot.counters?.audioDecodeErrors,
        transport: snapshot.counters?.transportErrors} : null,
      packaging: snapshot?.packaging};
  };
  const samples = [sample()];
  const end = performance.now() + seconds * 1000;
  while (performance.now() < end) {await new Promise(resolve => setTimeout(resolve, 1000)); samples.push(sample());}
  const first = samples[0], last = samples.at(-1), elapsed = (last.at - first.at) / 1000;
  const result = {phase: String(settings.name ?? 'playback').slice(0, 64), seconds: elapsed,
    framesPerSecond: (last.totalFrames - first.totalFrames) / elapsed,
    displayedFramesPerSecond: (last.totalFrames - first.totalFrames - (last.droppedFrames - first.droppedFrames)) / elapsed,
    mediaSeconds: last.time - first.time, droppedFrames: last.droppedFrames - first.droppedFrames,
    minimumNativeAheadSeconds: Math.min(...samples.map(s => s.nativeAheadSeconds ?? Infinity)),
    maximumNativeAheadSeconds: Math.max(...samples.map(s => s.nativeAheadSeconds ?? 0)), samples};
  globalThis.laserwebValidationPhases ??= [];
  globalThis.laserwebValidationPhases.push(result);
  if (globalThis.laserwebValidationPhases.length > 16) globalThis.laserwebValidationPhases.shift();
  return result;
})()
