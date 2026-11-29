"use strict";

// Native fullscreen for the existing video player. The current audio timeline
// continues through fullscreen; no canvas capture or second video player.
export function createNativeVideoFullscreen({ video, isActive = () => false,
  onChange = () => {}, onPlaybackChange = () => {}, onVolumeChange = () => {},
  onDiagnostic = () => {}, document = video?.ownerDocument ?? globalThis.document } = {}) {
  let active = false;
  let standardActive = false;
  let expectedPaused = false;
  let previousControls = null;
  const standardAvailable = () => document?.fullscreenEnabled !== false &&
    typeof video?.requestFullscreen === "function" && typeof document?.exitFullscreen === "function";
  const available = () => isActive() &&
    (typeof video?.webkitEnterFullscreen === "function" || standardAvailable());
  const ready = () => available() && video.readyState >= 2 && video.videoWidth > 0 &&
    video.videoHeight > 0 && video.webkitSupportsFullscreen !== false;
  const snapshot = () => ({ active, phase: active ? "active" : ready() ? "ready" : "idle",
    readyState: video?.readyState ?? 0, videoWidth: video?.videoWidth ?? 0,
    videoHeight: video?.videoHeight ?? 0, captureMode: "none" });
  function enter() {
    if (!ready()) return false;
    video.muted = false;
    if (typeof video.webkitEnterFullscreen === "function") video.webkitEnterFullscreen();
    else {
      previousControls = video.controls;
      video.controls = true;
      // Android can use a direct hardware surface for this fullscreen route;
      // fullscreen around the player still composites video with page layers.
      try {
        return Promise.resolve(video.requestFullscreen({navigationUI: "hide"})).then(() => true,
          error => {restoreControls(); throw error;});
      } catch (error) { restoreControls(); throw error; }
    }
    return true;
  }
  function restoreControls() {
    if (previousControls !== null) video.controls = previousControls;
    previousControls = null;
  }
  function exit() {
    if (document?.fullscreenElement === video) return document.exitFullscreen();
    video?.webkitExitFullscreen?.();
  }
  function stop() {
    if (active) Promise.resolve(exit()).catch(error => onDiagnostic("exit-failed", {error: error.name}));
    active = false;
    restoreControls();
  }
  function syncPaused(paused) {
    expectedPaused = paused;
    if (!isActive()) return;
    if (paused) {
      if (!video.paused) video.pause();
    } else if (video.paused) {
      video.play()?.catch(error => onDiagnostic("play-failed", {error:error.name}));
    }
  }
  video?.addEventListener("webkitbeginfullscreen", () => {
    active = true;
    onDiagnostic("entered", snapshot());
    onChange();
  });
  video?.addEventListener("webkitendfullscreen", () => {
    active = false;
    onDiagnostic("exited", snapshot());
    onChange();
  });
  document?.addEventListener?.("fullscreenchange", () => {
    const next = document.fullscreenElement === video;
    // UIKit's native fullscreen has its own begin/end events. Unrelated
    // document fullscreen changes must not end that native playback session.
    if (!next && !standardActive) return;
    standardActive = next;
    if (next === active) return;
    active = next;
    if (!active) restoreControls();
    onDiagnostic(active ? "entered" : "exited", snapshot());
    onChange();
  });
  for (const [name, paused] of [["play", false], ["pause", true]]) {
    video?.addEventListener(name, () => {
      if (!active || !isActive() || video.paused !== paused || expectedPaused === paused) return;
      expectedPaused = paused;
      onPlaybackChange(paused);
    });
  }
  video?.addEventListener("volumechange", () => {
    if (active) onVolumeChange(video.muted ? 0 : video.volume);
  });
  for (const event of ["loadeddata", "canplay", "resize"]) video?.addEventListener(event, onChange);
  return {available, ready, enter, exit, stop, syncPaused, snapshot, get active() {return active;}};
}
