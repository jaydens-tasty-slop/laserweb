(() => {
  const overlay = document.querySelector("#debug-overlay");
  if (overlay?.hidden) document.dispatchEvent(new KeyboardEvent("keydown", {key: "F3", bubbles: true}));
  const video = document.querySelector("#native-video");
  const quality = video?.getVideoPlaybackQuality?.();
  return {
    at: performance.now(),
    visible: !document.hidden,
    playback: document.querySelector("#playback-state")?.textContent,
    button: document.querySelector("#play-dvd")?.dataset.state,
    disabled: document.querySelector("#play-dvd")?.disabled,
    title: document.querySelector("#title-select")?.value,
    fullscreen: Boolean(document.fullscreenElement || video?.webkitDisplayingFullscreen),
    video: video ? {
      hidden: video.hidden, paused: video.paused, readyState: video.readyState,
      width: video.videoWidth, height: video.videoHeight,
      totalFrames: quality?.totalVideoFrames, droppedFrames: quality?.droppedVideoFrames,
      time: video.currentTime,
    } : null,
    snapshot: JSON.parse(overlay?.dataset.snapshot ?? "null"),
    errors: globalThis.laserwebDebug?.errors,
  };
})()
