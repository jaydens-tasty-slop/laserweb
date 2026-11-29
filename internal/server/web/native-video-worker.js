"use strict";

// Safari exposes VideoTrackGenerator in dedicated workers. Keep its decoded
// surfaces in the browser compositor instead of rasterizing a canvas mirror.
let generator = null;
try {
  if (typeof VideoTrackGenerator !== "function") throw new DOMException("Generated video is unavailable", "NotSupportedError");
  generator = new VideoTrackGenerator();
  postMessage({ type: "ready", track: generator.track, writable: generator.writable },
    [generator.track, generator.writable]);
} catch (error) {
  postMessage({ type: "unavailable", error: error?.name ?? "Error" });
}
