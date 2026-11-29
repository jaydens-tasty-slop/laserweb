"use strict";

// Experimental encoded A/V output. Both tracks share the media element's
// timeline; callers supply an initialization segment and timestamped fMP4
// fragments, rather than scheduling decoded pictures and Web Audio sources.
export function createBundledVideoOutput({ video = null, canvas = null,
  Source = globalThis.ManagedMediaSource ?? globalThis.MediaSource,
  URL = globalThis.URL, onPresented = () => {}, onDiagnostic = () => {},
  onSeek = () => {},
  maximumSegmentBytes = 8 * 1024 * 1024, maximumQueuedSegments = 2,
  maximumAheadSeconds = 6, keepBehindSeconds = 2,
  minimumAheadSeconds = 1.5, quotaRetryLimit = 240, quotaWaitMilliseconds = 250,
  setTimeoutFn = globalThis.setTimeout, clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  let generation = 0;
  let source = null;
  let buffer = null;
  let objectURL = null;
  let originalVideoSettings = null;
  let callback = null;
  let presentedFrames = null;
  let pending = 0;
  let pendingBytes = 0;
  let maximumPendingBytes = 0;
  let maximumBufferedAhead = 0;
  let removedThrough = 0;
  let aheadLimit = maximumAheadSeconds;
  let quotaEvents = 0;
  let startPosition = null;
  let chain = Promise.resolve();
  let lastError = "none";
  const cancellations = new Set();
  const available = mimeType => video !== null && typeof Source === "function" &&
    typeof Source.isTypeSupported === "function" && Source.isTypeSupported(mimeType);
  const queuedAhead = () => {
    const ranges = video.buffered;
    const position = startPosition ?? video.currentTime;
    return ranges?.length ? Math.max(0, ranges.end(ranges.length - 1) - position) : 0;
  };
  function applyStartPosition() {
    if (startPosition === null) return;
    const ranges = video.buffered;
    for (let i = 0; i < (ranges?.length ?? 0); i++) {
      if (ranges.start(i) > startPosition + 0.00001 || ranges.end(i) <= startPosition) continue;
      // Safari can reset a seek made before metadata/media arrives to zero.
      // Retain the requested position through preroll, then seek once playable.
      video.currentTime = startPosition;
      if (Math.abs(video.currentTime - startPosition) <= 0.05) startPosition = null;
      return;
    }
  }
  const ahead = () => {
    const ranges = video.buffered, now = video.currentTime;
    for (let i = 0; i < (ranges?.length ?? 0); i++) {
      if (ranges.start(i) <= now + 0.00001 && ranges.end(i) >= now) return ranges.end(i) - now;
    }
    return 0;
  };
  video?.addEventListener?.("seeking", () => {
    if (source === null || startPosition !== null || !Number.isFinite(video.currentTime) ||
        video.currentTime < 0 || video.currentTime > source.duration || ahead() > 0) return;
    onSeek(video.currentTime);
  });
  const aborted = () => new DOMException("Encoded playback was stopped", "AbortError");
  const check = current => {
    if (generation !== current || source?.readyState !== "open" || video.error) {
      throw video.error ? new Error(`Native media playback failed (${video.error.code})`) : aborted();
    }
  };
  function operation(target, success, action, current) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        target.removeEventListener(success, complete);
        target.removeEventListener("error", failed);
        cancellations.delete(cancel);
      };
      const complete = () => { cleanup(); generation === current ? resolve() : reject(aborted()); };
      const failed = () => { cleanup(); reject(new Error("Media Source rejected an encoded segment")); };
      const cancel = () => { cleanup(); reject(aborted()); };
      cancellations.add(cancel);
      target.addEventListener(success, complete, { once: true });
      target.addEventListener("error", failed, { once: true });
      try { action(); } catch (error) { cleanup(); reject(error); }
    });
  }
  function waitForHeadroom(current) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => { if (timer !== null) clearTimeoutFn(timer); cancellations.delete(cancel); };
      const cancel = () => { cleanup(); reject(aborted()); };
      const poll = () => {
        try {
          check(current);
          if (queuedAhead() <= aheadLimit) { cleanup(); resolve(); return; }
          timer = setTimeoutFn(poll, 25);
        } catch (error) { cleanup(); reject(error); }
      };
      cancellations.add(cancel);
      poll();
    });
  }
  function pause(current, milliseconds) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const cancel = () => { if (timer !== null) clearTimeoutFn(timer); cancellations.delete(cancel); reject(aborted()); };
      cancellations.add(cancel);
      timer = setTimeoutFn(() => { cancellations.delete(cancel); generation === current ? resolve() : reject(aborted()); },
        milliseconds);
    });
  }
  // Chrome for Android keeps a much smaller Media Source buffer than desktop
  // browsers; a high-bitrate Blu-ray can exceed it inside the default
  // read-ahead window. On QuotaExceededError, drop everything already played,
  // shrink the read-ahead target to what this browser holds, and wait for
  // playback to drain before retrying the same segment.
  async function appendWithinQuota(bytes, current) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await operation(buffer, "updateend", () => buffer.appendBuffer(bytes), current);
        return;
      } catch (error) {
        if (error?.name !== "QuotaExceededError" || attempt >= quotaRetryLimit) throw error;
        check(current);
        if (attempt === 0) {
          quotaEvents += 1;
          const held = ahead();
          aheadLimit = Math.max(minimumAheadSeconds, Math.min(aheadLimit, held) * 0.75);
          onDiagnostic("quota", { events: quotaEvents, bufferedAheadSeconds: Number(held.toFixed(2)),
            aheadLimitSeconds: Number(aheadLimit.toFixed(2)) });
        }
        const cutoff = video.currentTime - 0.25;
        if (cutoff > removedThrough) {
          await operation(buffer, "updateend", () => buffer.remove(0, cutoff), current);
          removedThrough = cutoff;
        }
        await pause(current, quotaWaitMilliseconds);
        check(current);
      }
    }
  }
  function observe(current) {
    if (typeof video.requestVideoFrameCallback !== "function") return;
    callback = video.requestVideoFrameCallback((_, metadata) => {
      if (current !== generation || source === null) return;
      callback = null;
      const count = metadata?.presentedFrames;
      if (Number.isSafeInteger(count) && count > 0) {
        const delta = presentedFrames === null ? 1 : Math.max(0, count - presentedFrames);
        presentedFrames = count;
        if (delta > 0) onPresented(delta, metadata);
      }
      observe(current);
    });
  }
  function stop() {
    generation += 1;
    for (const cancel of [...cancellations]) cancel();
    if (callback !== null) video?.cancelVideoFrameCallback?.(callback);
    callback = null;
    presentedFrames = null;
    try { if (buffer?.updating) buffer.abort(); } catch (_) { /* already detached */ }
    source = null;
    buffer = null;
    pending = 0;
    pendingBytes = 0;
    startPosition = null;
    chain = Promise.resolve();
    try { video?.pause(); } catch (_) { /* already detached */ }
    if (video !== null) {
      video.removeAttribute("src");
      video.srcObject = null;
      video.load();
      video.hidden = true;
      if (originalVideoSettings !== null) Object.assign(video, originalVideoSettings);
    }
    originalVideoSettings = null;
    if (objectURL !== null) URL.revokeObjectURL(objectURL);
    objectURL = null;
    if (canvas !== null) canvas.hidden = false;
  }
  async function start({ mimeType, durationSeconds, startSeconds = 0, autoplay = true } = {}) {
    stop();
    if (!available(mimeType)) return false;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 86416 ||
        !Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > durationSeconds) {
      throw new TypeError("Encoded playback duration is invalid");
    }
    const current = generation;
    lastError = "none";
    maximumPendingBytes = 0;
    maximumBufferedAhead = 0;
    removedThrough = 0;
    aheadLimit = maximumAheadSeconds;
    quotaEvents = 0;
    source = new Source();
    originalVideoSettings = { muted: video.muted, playsInline: video.playsInline,
      disableRemotePlayback: video.disableRemotePlayback };
    const opening = operation(source, "sourceopen", () => {
      // iPhone Managed Media Source requires an AirPlay alternative or remote
      // playback to be disabled. A private client-side stream has no AirPlay URL.
      video.disableRemotePlayback = true;
      video.muted = false;
      video.playsInline = true;
      objectURL = URL.createObjectURL(source);
      video.src = objectURL;
      video.hidden = false;
      if (canvas !== null) canvas.hidden = true;
    }, current);
    try {
      await opening;
      check(current);
      source.duration = durationSeconds;
      buffer = source.addSourceBuffer(mimeType);
      buffer.mode = "segments";
      startPosition = startSeconds;
      video.currentTime = startSeconds;
      observe(current);
      if (autoplay) video.play()?.catch(error => {
        if (current !== generation) return;
        lastError = error?.name ?? "Error";
        onDiagnostic("play-failed", { error: lastError });
      });
      onDiagnostic("started", { output: "bundled-video", managed: "streaming" in source, mimeType });
      return true;
    } catch (error) {
      if (current === generation) stop();
      throw error;
    }
  }
  function append(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8 || bytes.byteLength > maximumSegmentBytes) {
      return Promise.reject(new TypeError("Encoded media segment exceeds its byte bound"));
    }
    if (source === null || buffer === null) return Promise.reject(aborted());
    if (pending >= maximumQueuedSegments || pendingBytes + bytes.byteLength > maximumSegmentBytes) {
      return Promise.reject(new Error("Encoded media output exceeded its pending segment bound"));
    }
    const current = generation;
    pending += 1;
    pendingBytes += bytes.byteLength;
    maximumPendingBytes = Math.max(maximumPendingBytes, pendingBytes);
    const task = chain.then(async () => {
      check(current);
      await waitForHeadroom(current);
      check(current);
      const cutoff = video.currentTime - keepBehindSeconds;
      if (cutoff - removedThrough >= 1) {
        await operation(buffer, "updateend", () => buffer.remove(0, cutoff), current);
        removedThrough = cutoff;
      }
      await appendWithinQuota(bytes, current);
      check(current);
      applyStartPosition();
      maximumBufferedAhead = Math.max(maximumBufferedAhead, ahead());
    }).finally(() => {
      if (current === generation) { pending -= 1; pendingBytes -= bytes.byteLength; }
    });
    chain = task;
    // Keep a rejected task observed even if the caller stops while appending.
    chain.catch(() => {});
    return task;
  }
  async function finish() {
    const current = generation;
    await chain;
    check(current);
    source.endOfStream();
  }
  return { available, start, append, finish, stop,
    get active() { return source !== null; },
    snapshot: () => ({ active: source !== null, pending, pendingBytes, maximumPendingBytes,
      bufferedAheadSeconds: ahead(), maximumBufferedAheadSeconds: maximumBufferedAhead,
      aheadLimitSeconds: aheadLimit, quotaEvents,
      currentTime: video.currentTime, lastError }),
  };
}
