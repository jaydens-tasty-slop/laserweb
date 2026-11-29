"use strict";

export const playbackWarnings = Object.freeze({
  network: Object.freeze({
    label: "[Warning: Network Can't Keep Up]",
    explanation: "Media is arriving too slowly for this title. Read or connection delays are draining the playback buffer.",
  }),
  video: Object.freeze({
    label: "[Warning: Video Decoder Can't Keep Up]",
    explanation: "Video decoding is falling behind this title's frame rate. Try a faster device or a less demanding title.",
  }),
  audio: Object.freeze({
    label: "[Warning: Audio Decoding Can't Keep Up]",
    explanation: "Audio decoding is falling behind and running out of buffered sound. Try a faster device or a less demanding title.",
  }),
  boat: Object.freeze({
    label: "[Warning: Playback Can't Keep Up]",
    explanation: "Playback is falling behind, but the player has not identified a single limiting stage.",
  }),
});

function count(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

// Samples retain only aggregate counters, never decoded frames or media bytes.
export function createPlaybackHealth({ onWarning = () => {} } = {}) {
  let media = null;
  let transportBytes = 0;
  let transportReadMS = 0;
  let key = null;
  let epoch = null;
  let startedMS = null;
  let history = [];
  let candidate = null;
  let candidateSinceMS = 0;
  let warning = null;

  function publish(next) {
    if (next === warning) return;
    warning = next;
    onWarning(next);
  }

  function reset() {
    key = null;
    epoch = null;
    startedMS = null;
    history = [];
    candidate = null;
    candidateSinceMS = 0;
    publish(null);
  }

  function observeMedia(value) {
    const reads = value.readPerformance;
    media = {
      decoded: count(value.videoFramesDecoded),
      submitted: count(value.videoChunksSubmitted),
      audioSamples: count(value.audioSamplesDecoded),
      queued: count(value.videoDecodeQueueSize),
      bufferedBytes: count(value.buffering?.bufferedBytes),
      byteRate: count(value.buffering?.byteRate),
      readBytes: count(reads?.readBytes),
      readWaitMS: count(reads?.waitMilliseconds),
      driveMS: count(reads?.serviceMilliseconds),
    };
  }

  function sample(nowMS, state) {
    if (!state.active || !media || !(state.videoTargetFPS > 0)) {
      reset();
      return;
    }
    if (key !== state.connection || epoch !== state.epoch) {
      reset();
      key = state.connection;
      epoch = state.epoch;
      startedMS = nowMS;
    }
    const current = { ...media, atMS: nowMS, rendered: count(state.videoRendered), transportBytes, transportReadMS };
    const previous = history.at(-1);
    if (previous && nowMS - previous.atMS < 500) return;
    if (previous && ["decoded", "submitted", "audioSamples", "readBytes", "rendered", "transportBytes", "transportReadMS"]
      .some(name => current[name] < previous[name])) {
      reset();
      return;
    }
    history.push(current);
    while (history.length > 1 && nowMS - history[1].atMS >= 3000) history.shift();
    const first = history[0];
    const elapsedMS = nowMS - first.atMS;
    if (nowMS - startedMS < 6000 || elapsedMS < 2500) return;
    const perSecond = name => (current[name] - first[name]) * 1000 / elapsedMS;
    const decoded = perSecond("decoded");
    const rendered = perSecond("rendered");
    const target = state.videoTargetFPS;
    const waitFraction = (current.readWaitMS - first.readWaitMS) / elapsedMS;
    const driveFraction = (current.driveMS - first.driveMS) / elapsedMS;
    const readBusyFraction = (current.transportReadMS - first.transportReadMS) / elapsedMS;
    const bufferedSeconds = current.byteRate > 0 ? current.bufferedBytes / current.byteRate : 0;
    const starved = state.audioBufferedSeconds < 0.08;
    let next = null;
    const audioBehind = starved && state.audioTargetSamplesPerSecond > 0 &&
      perSecond("audioSamples") < state.audioTargetSamplesPerSecond * 0.9 &&
      (decoded >= target * 0.9 || bufferedSeconds >= 0.2);
    // With an independent refill worker, consumer waits can be short even
    // while the read path is saturated. Use transport request time as another
    // supply signal. Burst decoding can also meet its average target while
    // read stalls cause presentation to drop frames that arrived too late.
    const receiveBehind = current.byteRate > 0 &&
      perSecond("transportBytes") < current.byteRate * 0.9;
    // A starved consumer reduces measured demand to the rate that can arrive.
    // Sustained waits on a busy, fast-drive read path are direct evidence of
    // insufficient supply even when those two byte rates appear to match.
    const blockedOnRead = (waitFraction > 0.15 && readBusyFraction > 0.5) ||
      (waitFraction > 0.05 && readBusyFraction > 0.75);
    // A refill can briefly restore bytes between repeated shortages. Judge
    // buffer starvation over the same window as read saturation so that one
    // filled slot cannot erase the known cause on every other sample.
    const recentlyThinBuffer = history.some(item => item.byteRate > 0 &&
      item.bufferedBytes / item.byteRate < 0.1);
    const supplyBehind = recentlyThinBuffer && driveFraction < 0.1 &&
      current.byteRate > 0 && (blockedOnRead ||
        (receiveBehind && (waitFraction > 0.15 || readBusyFraction > 0.5)));
    if (rendered < target * 0.9) {
      if (supplyBehind) {
        next = "network";
      } else if (!state.nativeTimeline && decoded < target * 0.9 &&
          (perSecond("submitted") >= target * 0.9 ||
            (current.queued >= 2 && bufferedSeconds >= 0.1))) {
        next = "video";
      } else if (audioBehind) {
        next = "audio";
      } else {
        next = "boat";
      }
    } else if (audioBehind) {
      next = "audio";
    }
    if (next !== candidate) {
      candidate = next;
      candidateSinceMS = nowMS;
    }
    // Require sustained evidence to appear, change category, or disappear.
    if (nowMS - candidateSinceMS >= 4000) publish(next);
  }

  return {
    reset, observeMedia, sample,
    observeTransport(value) {
      transportBytes = count(value.dataInBytes);
      transportReadMS = count(value.readTiming?.roundTripMilliseconds);
    },
  };
}
