"use strict";

// Safari's native video fullscreen needs a prepared media player and a direct
// user gesture. Keep its canvas mirror out of normal page layout throughout.
export function createIOSFullscreen({ video, canvas, onChange = () => {}, onDiagnostic = () => {},
  createCanvas, onPlaybackChange = () => {}, onVolumeChange = () => {},
  setTimeoutFn = globalThis.setTimeout, clearTimeoutFn = globalThis.clearTimeout }) {
  let stream = null;
  let phase = "idle";
  let active = false;
  let requestTimer = null;
  let lastError = "none";
  let mirror = null;
  let mirrorContext = null;
  let lastGeometry = null;
  let expectedPaused = false;
  let captureTrack = null;
  let captureMode = "none";
  let directFrames = 0;
  let copiedFrames = 0;
  const available = () => typeof video?.webkitEnterFullscreen === "function" &&
    typeof canvas?.captureStream === "function";
  const ready = () => stream !== null && video.readyState >= 2 &&
    video.videoWidth > 0 && video.videoHeight > 0 && video.webkitSupportsFullscreen !== false;
  const snapshot = () => ({ phase, active, readyState: video?.readyState ?? 0,
    videoWidth: video?.videoWidth ?? 0, videoHeight: video?.videoHeight ?? 0,
    supportsFullscreen: video?.webkitSupportsFullscreen === true, lastError,
    captureMode, directFrames, copiedFrames });
  function clearRequest() {
    if (requestTimer !== null) clearTimeoutFn(requestTimer);
    requestTimer = null;
  }
  function failed(error, stage) {
    clearRequest();
    active = false;
    phase = "failed";
    lastError = ["InvalidStateError", "NotAllowedError", "NotSupportedError", "SecurityError",
      "AbortError", "TypeError", "TimeoutError"].includes(error?.name) ? error.name : "Error";
    onDiagnostic(stage, { ...snapshot(), message: String(error?.message ?? "fullscreen failed").slice(0, 160) });
    onChange();
  }
  function playPreparedVideo() {
    expectedPaused = false;
    const currentStream = stream;
    try {
      const played = video.play();
      played?.catch?.(error => {
        if (stream === currentStream && stream !== null) failed(error, "play");
      });
    } catch (error) { failed(error, "play"); }
  }
  function prepare() {
    if (!available() || stream !== null) return;
    try {
      const source = mirror ?? canvas;
      stream = source.captureStream(0);
      captureTrack = stream.getVideoTracks?.()[0] ?? stream.getTracks?.()[0] ?? null;
      if (typeof captureTrack?.requestFrame === "function") captureMode = "manual";
      else {
        // Older implementations need an automatic capture clock. Match the
        // first decoded frame's cadence instead of imposing 60Hz on a DVD.
        for (const track of stream.getTracks?.() ?? []) track.stop();
        const duration = lastGeometry?.durationSeconds;
        const rate = Number.isFinite(duration) && duration > 0 ? Math.min(60, 1 / duration) : 30;
        stream = source.captureStream(rate);
        captureTrack = null;
        captureMode = "automatic";
      }
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      // CSS positions this mirror at 1px with opacity zero, so even a failed
      // native entry cannot leave a second video beside the canvas.
      video.hidden = false;
      phase = "preparing";
      playPreparedVideo();
      onChange();
    } catch (error) { failed(error, "prepare"); }
  }
  function enter() {
    if (lastGeometry !== null) updateFrame(lastGeometry, true);
    prepare();
    if (!ready()) {
      onDiagnostic("not-ready", snapshot());
      return false;
    }
    if (phase === "requesting" || active) return false;
    lastError = "none";
    phase = "requesting";
    video.muted = false;
    // No await here: enterFullscreen must remain in the button's gesture.
    playPreparedVideo();
    if (phase === "failed") return false;
    try {
      video.webkitEnterFullscreen();
      if (!active) requestTimer = setTimeoutFn(() => {
        failed({ name: "TimeoutError", message: "Safari did not confirm fullscreen entry" }, "enter");
      }, 3000);
      onChange();
      return true;
    } catch (error) { failed(error, "enter"); return false; }
  }
  function exit() {
    try { video?.webkitExitFullscreen?.(); } catch (error) { failed(error, "exit"); }
  }
  function stop() {
    clearRequest();
    if (active) exit();
    active = false;
    phase = "idle";
    const oldStream = stream;
    stream = null;
    captureTrack = null;
    captureMode = "none";
    directFrames = 0;
    copiedFrames = 0;
    lastGeometry = null;
    expectedPaused = true;
    try { video?.pause?.(); } catch (_) { /* detached media player */ }
    if (video != null) { video.srcObject = null; video.hidden = true; }
    for (const track of oldStream?.getTracks?.() ?? []) track.stop();
    onChange();
  }
  function updateFrame(geometry, force = false) {
    if (createCanvas === undefined || !available()) return;
    lastGeometry = geometry;
    // Once prewarmed, don't spend an extra canvas copy on every inline frame.
    // Entry copies the latest source, and native playback then updates normally.
    if (!force && phase === "ready" && !active) return;
    resizeMirror(geometry);
    captureTrack?.requestFrame();
    mirrorContext.drawImage(canvas, 0, 0, mirror.width, mirror.height);
    copiedFrames++;
  }
  function resizeMirror({ width, height, sampleAspectRatio }) {
    if (mirror === null) {
      mirror = createCanvas();
      mirrorContext = mirror.getContext("2d", { alpha: false });
    }
    // CSS stretches anamorphic DVDs correctly inline, but captureStream only
    // sees canvas pixels. Give the native player an actual square-pixel raster.
    const ratio = sampleAspectRatio.numerator / sampleAspectRatio.denominator;
    const displayWidth = ratio >= 1 ? Math.round(width * ratio) : width;
    const displayHeight = ratio >= 1 ? height : Math.round(height / ratio);
    if (mirror.width !== displayWidth || mirror.height !== displayHeight) {
      mirror.width = displayWidth;
      mirror.height = displayHeight;
    }
  }
  function presentFrame(frame, geometry) {
    if (createCanvas === undefined || !(active || phase === "requesting")) return false;
    lastGeometry = geometry;
    resizeMirror(geometry);
    // Request before painting: canvas capture is asynchronous and consumes
    // the next change. This preserves source cadence without a second timer.
    captureTrack?.requestFrame();
    mirrorContext.drawImage(frame, 0, 0, mirror.width, mirror.height);
    directFrames++;
    return true;
  }
  function syncPaused(paused) {
    if (stream === null) return;
    expectedPaused = paused;
    if (paused) {
      if (!video.paused) video.pause();
    } else if (video.paused) playPreparedVideo();
  }
  for (const [name, paused] of [["pause", true], ["play", false]]) {
    video?.addEventListener(name, () => {
      // Ignore queued events from our own play/pause, preparation, and stop.
      if (!active || stream === null || video.paused !== paused || expectedPaused === paused) return;
      expectedPaused = paused;
      onDiagnostic("control", { action: name, ...snapshot() });
      onPlaybackChange(paused);
    });
  }
  video?.addEventListener("volumechange", () => {
    if (active) onVolumeChange(video.muted ? 0 : video.volume);
  });
  for (const name of ["loadedmetadata", "loadeddata", "canplay", "resize"]) {
    video?.addEventListener(name, () => {
      if (stream === null || active || phase === "requesting" || phase === "failed") return;
      if (ready() && phase !== "ready") {
        phase = "ready";
        onDiagnostic("ready", snapshot());
      }
      onChange();
    });
  }
  video?.addEventListener("webkitbeginfullscreen", () => {
    if (stream === null) return;
    clearRequest();
    active = true;
    phase = "active";
    lastError = "none";
    onDiagnostic("entered", snapshot());
    onChange();
  });
  video?.addEventListener("webkitendfullscreen", () => {
    const wasActive = active;
    clearRequest();
    active = false;
    // The inline canvas is intentionally not redrawn during native playback.
    // Restore the final picture once, including when exiting while paused.
    if (wasActive && mirror !== null && lastGeometry !== null) {
      canvas.getContext("2d", { alpha: false }).drawImage(mirror, 0, 0, canvas.width, canvas.height);
      copiedFrames++;
    }
    phase = stream === null ? "idle" : ready() ? "ready" : "preparing";
    onDiagnostic("exited", snapshot());
    onChange();
  });
  return { available, ready, prepare, enter, exit, stop, updateFrame, presentFrame, syncPaused, snapshot,
    get active() { return active; } };
}

// Media Session routes Safari/system controls to the real disc timeline rather
// than the live capture stream's clock. Each browser decides which to display.
export function createNativeMediaSession({ session, MediaMetadata, onAction, onDiagnostic = () => {},
  now = () => performance.now() }) {
  const handlers = new Map();
  const unsupported = new Set();
  let metadataKey = "";
  let lastPositionMS = -Infinity;
  let lastPositionKey = "";
  function update(state) {
    if (typeof session?.setActionHandler !== "function") return;
    const actions = {
      play: state.active, pause: state.active, stop: state.active,
      seekbackward: state.active && state.seekable, seekforward: state.active && state.seekable,
      seekto: state.active && state.seekable,
      previoustrack: state.active && state.title > 1,
      nexttrack: state.active && state.title < state.titleCount,
    };
    for (const [action, enabled] of Object.entries(actions)) {
      if (unsupported.has(action) || handlers.get(action) === enabled) continue;
      try {
        session.setActionHandler(action, enabled ? details => {
          onDiagnostic("control", { action });
          onAction(action, details ?? {});
        } : null);
        handlers.set(action, enabled);
      } catch (_) { unsupported.add(action); }
    }
    const key = state.active ? `${state.kind}:${state.title}:${state.titleCount}` : "";
    if (key !== metadataKey) {
      metadataKey = key;
      if (typeof MediaMetadata === "function") session.metadata = state.active
        ? new MediaMetadata({ title: `${state.kind === "bluray" ? "Blu-ray" : "DVD"} · Title ${state.title}`,
          artist: "LASERWEB", album: `${state.titleCount} titles` }) : null;
    }
    const playbackState = state.active ? state.paused ? "paused" : "playing" : "none";
    if (session.playbackState !== playbackState) session.playbackState = playbackState;
    if (typeof session.setPositionState !== "function") return;
    const positionKey = `${key}:${state.duration}:${state.rate}:${state.paused}:${state.seekable}`;
    const time = now();
    if (positionKey === lastPositionKey && time - lastPositionMS < 1000 &&
        Math.abs(state.position - lastPosition) < 2) return;
    lastPositionMS = time;
    lastPositionKey = positionKey;
    lastPosition = state.position;
    try {
      if (state.active && state.seekable && Number.isFinite(state.duration) && state.duration > 0) {
        session.setPositionState({ duration: state.duration, playbackRate: state.rate,
          position: Math.max(0, Math.min(state.position, state.duration)) });
      } else session.setPositionState();
    } catch (_) { /* Older Safari versions may not support position state. */ }
  }
  let lastPosition = 0;
  return { update };
}
