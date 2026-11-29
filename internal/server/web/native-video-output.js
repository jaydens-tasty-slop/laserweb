"use strict";

// Feed decoded surfaces to the browser's video compositor. The caller owns
// A/V scheduling and keeps at most two writes in flight with its frame credits.
export function createNativeVideoOutput({ video, canvas, onPresented = () => {},
  onDiagnostic = () => {}, Generator = globalThis.MediaStreamTrackGenerator,
  Stream = globalThis.MediaStream, nowFn = () => performance.now(),
  WorkerConstructor = typeof globalThis.ManagedMediaSource === "function" ? globalThis.Worker : undefined,
  setTimeoutFn = globalThis.setTimeout, clearTimeoutFn = globalThis.clearTimeout }) {
  let track = null;
  let writer = null;
  let generation = 0;
  let callback = null;
  let lastPresented = null;
  let pending = 0;
  let presentationLeadMilliseconds = 0;
  const presentationPTS = new Map();
  let unavailable = false;
  let worker = null;
  let opening = null;
  let cancelOpening = null;
  let presentationTimer = null;
  const available = () => !unavailable && video !== null &&
    (typeof Generator === "function" || typeof WorkerConstructor === "function") && typeof Stream === "function" &&
    typeof video?.requestVideoFrameCallback === "function";

  function observe(currentGeneration) {
    callback = video.requestVideoFrameCallback((callbackTime, metadata) => {
      if (currentGeneration !== generation || track === null) return;
      callback = null;
      const count = metadata?.presentedFrames;
      if (Number.isSafeInteger(count) && count > 0) {
        if (presentationTimer !== null) clearTimeoutFn(presentationTimer);
        presentationTimer = null;
        const delta = lastPresented === null ? 1 : Math.max(0, count - lastPresented);
        lastPresented = count;
        const timestamp = Math.round(metadata.mediaTime * 1_000_000);
        const timing = presentationPTS.get(timestamp);
        presentationPTS.delete(timestamp);
        // Safari can report a different epoch (including negative values) for
        // expectedDisplayTime. Its callback clock is the page performance clock.
        const now = nowFn();
        const expectedDisplayTime = Number.isFinite(metadata.expectedDisplayTime) &&
          Math.abs(metadata.expectedDisplayTime - now) <= 1000 ? metadata.expectedDisplayTime
          : Number.isFinite(callbackTime) && Math.abs(callbackTime - now) <= 1000 ? callbackTime : now;
        if (timing !== undefined) {
          const latency = Math.min(50, Math.max(0, expectedDisplayTime - timing.submittedAtMS));
          // Account for the compositor's queue without shifting either media
          // clock. Limit and smooth the estimate so one stall cannot push
          // later video far ahead of the audible timeline.
          presentationLeadMilliseconds = presentationLeadMilliseconds === 0 ? latency
            : presentationLeadMilliseconds * 0.9 + latency * 0.1;
        }
        if (delta > 0) onPresented(delta, { ptsSeconds: timing?.ptsSeconds,
          expectedDisplayTime });
      }
      observe(currentGeneration);
    });
  }

  function resetTiming() {
    // An audio-clock correction changes when future frames should be sent.
    // Keep the live track and fullscreen player; the caller retimes its two
    // pending frame timers. Previously submitted timing records are stale.
    presentationLeadMilliseconds = 0;
    presentationPTS.clear();
  }

  function stop({ clear = true } = {}) {
    generation += 1;
    if (callback !== null) video?.cancelVideoFrameCallback?.(callback);
    callback = null;
    if (presentationTimer !== null) clearTimeoutFn(presentationTimer);
    presentationTimer = null;
    lastPresented = null;
    const oldWriter = writer;
    const oldTrack = track;
    cancelOpening?.();
    cancelOpening = null;
    opening = null;
    worker?.terminate();
    worker = null;
    writer = null;
    track = null;
    pending = 0;
    presentationLeadMilliseconds = 0;
    presentationPTS.clear();
    try { oldTrack?.stop(); } catch (_) {}
    try { oldWriter?.abort().catch(() => {}); } catch (_) {}
    try { oldWriter?.releaseLock(); } catch (_) {}
    try { video?.pause(); } catch (_) {}
    if (video !== null) {
      if (clear) {
        video.srcObject = null;
        video.hidden = true;
      }
    }
    if (clear) canvas.hidden = false;
  }

  function attach(currentGeneration, kind) {
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new Stream([track]);
    video.hidden = false;
    canvas.hidden = true;
    observe(currentGeneration);
    if (kind === "worker") {
      // API exposure and successful stream transfer do not prove the sink can
      // display a frame. Restore canvas if Safari cannot start this output.
      const checkPresentation = () => {
        if (currentGeneration !== generation || lastPresented !== null) return;
        if (video.paused === true) {
          presentationTimer = setTimeoutFn(checkPresentation, 3000);
          return;
        }
        unavailable = true;
        onDiagnostic("unavailable", { error: "PresentationTimeoutError" });
        stop();
      };
      presentationTimer = setTimeoutFn(checkPresentation, 3000);
    }
    video.play()?.catch(error => {
      if (currentGeneration === generation) {
        onDiagnostic("play-failed", { error: error?.name ?? "Error" });
        unavailable = true;
        stop();
      }
    });
    onDiagnostic("started", { output: "video-element", generator: kind });
  }
  function startWorker() {
    if (opening !== null) return opening;
    const currentGeneration = generation;
    opening = new Promise(resolve => {
      let timer = null;
      const finish = result => { if (timer !== null) clearTimeoutFn(timer); cancelOpening = null; resolve(result); };
      cancelOpening = () => finish(null);
      const fail = error => {
        if (currentGeneration !== generation) { finish(null); return; }
        onDiagnostic("unavailable", { error });
        unavailable = true;
        finish(false);
        stop();
      };
      try {
        worker = new WorkerConstructor(new URL("./native-video-worker.js", import.meta.url), { type: "module" });
        timer = setTimeoutFn(() => fail("TimeoutError"), 3000);
        worker.onerror = () => fail("Error");
        worker.onmessage = event => {
          const value = event.data;
          if (currentGeneration !== generation) {
            try { value.track?.stop(); } catch (_) {}
            return;
          }
          if (value.type !== "ready") { fail(value.error ?? "NotSupportedError"); return; }
          try {
            if (value.track?.kind !== "video" || typeof value.writable?.getWriter !== "function") throw new TypeError("Invalid generated video output");
            track = value.track;
            writer = value.writable.getWriter();
            attach(currentGeneration, "worker");
            finish(true);
          } catch (error) { fail(error?.name ?? "Error"); }
        };
      } catch (error) { fail(error?.name ?? "Error"); }
    });
    return opening;
  }
  function start() {
    if (track !== null) return true;
    if (!available()) return false;
    if (typeof Generator !== "function") return startWorker();
    try {
      track = new Generator({ kind: "video" });
      writer = track.writable.getWriter();
      const currentGeneration = generation;
      attach(currentGeneration, "window");
      return true;
    } catch (error) {
      onDiagnostic("unavailable", { error: error?.name ?? "Error" });
      unavailable = true;
      stop();
      return false;
    }
  }

  async function present(frame, ptsSeconds) {
    const starting = start();
    const started = typeof starting?.then === "function" ? await starting : starting;
    if (started === null) return null;
    if (!started) return false;
    // A rejected play promise can stop an asynchronously opened worker track
    // before its waiting callers resume.
    if (track === null || writer === null) return null;
    if (pending >= 2) throw new Error("Native video output exceeded its frame bound");
    const currentGeneration = generation;
    const currentWriter = writer;
    if (Number.isSafeInteger(frame?.timestamp) && Number.isFinite(ptsSeconds)) {
      presentationPTS.set(frame.timestamp, { ptsSeconds, submittedAtMS: nowFn() });
      // Skipped compositor frames must not retain timestamp records forever.
      while (presentationPTS.size > 16) presentationPTS.delete(presentationPTS.keys().next().value);
    }
    pending += 1;
    let writeTimer = null;
    try {
      const writing = currentWriter.write(frame);
      if (worker !== null && lastPresented === null) {
        // A transferred sink can stall during startup. Bound the retained
        // frames even if aborting that sink does not settle its pending write.
        await Promise.race([writing, new Promise((_, reject) => {
          const checkWrite = () => {
            if (currentGeneration !== generation) {
              reject(new DOMException("Video output was reset", "AbortError"));
            } else if (video.paused === true) {
              writeTimer = setTimeoutFn(checkWrite, 3000);
            } else reject(new DOMException("Video output did not start", "TimeoutError"));
          };
          writeTimer = setTimeoutFn(checkWrite, 3000);
        })]);
      } else await writing;
      // null means a reset consumed this write. false means construction was
      // unsupported and the caller still owns a frame suitable for canvas.
      return currentGeneration === generation ? true : null;
    } catch (error) {
      if (currentGeneration !== generation) return null;
      if (worker !== null && error?.name === "TimeoutError") {
        unavailable = true;
        onDiagnostic("unavailable", { error: "WriteTimeoutError" });
        stop();
        return false;
      }
      throw error;
    } finally {
      if (writeTimer !== null) clearTimeoutFn(writeTimer);
      if (currentGeneration === generation) pending -= 1;
    }
  }
  return { available, present, stop, resetTiming,
    get active() { return track !== null; },
    get pending() { return pending; },
    get presentationLeadMilliseconds() { return presentationLeadMilliseconds; } };
}
