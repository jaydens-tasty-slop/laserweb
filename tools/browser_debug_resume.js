(async () => {
  const overlay = document.querySelector("#debug-overlay");
  if (overlay?.hidden) document.dispatchEvent(new KeyboardEvent("keydown", {key: "F3", bubbles: true}));
  const button = document.querySelector("#play-dvd");
  const video = document.querySelector("#native-video");
  const snapshot = () => ({at: performance.now(), title: document.querySelector("#title-select")?.value,
    button: button.dataset.state, disabled: button.disabled,
    fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen),
    video: video ? {paused: video.paused, frames: video.getVideoPlaybackQuality?.().totalVideoFrames,
      time: video.currentTime, width: video.videoWidth, height: video.videoHeight} : null,
    snapshot: JSON.parse(overlay?.dataset.snapshot ?? "null")});
  const wait = async predicate => {
    const end = performance.now() + 5000;
    while (!predicate()) {
      if (performance.now() > end) throw new Error("Playback control acknowledgement timed out");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  if (button.dataset.state !== "playing" || !video?.srcObject) {
    return {skipped: true, reason: "Native video playback must already be running", current: snapshot()};
  }
  const source = video.srcObject;
  const before = snapshot();
  try {
    button.click();
    await wait(() => button.dataset.state === "paused" && !button.disabled);
    await new Promise(resolve => setTimeout(resolve, 1200));
    const paused = snapshot();
    button.click();
    await wait(() => button.dataset.state === "playing" && !button.disabled);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const resumed = snapshot();
    await new Promise(resolve => setTimeout(resolve, 2000));
    const after = snapshot();
    const beforeUnderruns = before.snapshot?.counters.audioUnderruns;
    const afterUnderruns = after.snapshot?.counters.audioUnderruns;
    return {before, paused, resumed, after, sameVideoStream: video.srcObject === source,
      audioUnderrunDelta: Number.isFinite(beforeUnderruns) && Number.isFinite(afterUnderruns)
        ? afterUnderruns - beforeUnderruns : null};
  } finally {
    // A failed diagnostic should resume the playback it paused if the app
    // has acknowledged that pause and its controls are available again.
    if (button.dataset.state === "paused" && !button.disabled) button.click();
  }
})()
