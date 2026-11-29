"use strict";

// Keep DVD pixels in I420 so the browser can perform color conversion while
// drawing. Browsers without VideoFrame construction retain the RGBA path.
export function createDVDVideoOutput(video, VideoFrameConstructor = globalThis.VideoFrame) {
  const { width, height, sampleAspectRatio, ptsSeconds, durationSeconds, y, u, v } = video;
  const metadata = { width, height, sampleAspectRatio, ptsSeconds, durationSeconds };
  if (typeof VideoFrameConstructor === "function") {
    const packed = new Uint8Array(y.length + u.length + v.length);
    packed.set(y);
    packed.set(u, y.length);
    packed.set(v, y.length + u.length);
    let frame;
    try {
      frame = new VideoFrameConstructor(packed, {
        format: "I420", codedWidth: width, codedHeight: height,
        timestamp: Math.round(ptsSeconds * 1_000_000),
        ...(durationSeconds > 0 ? { duration: Math.round(durationSeconds * 1_000_000) } : {}),
        colorSpace: { matrix: "smpte170m", fullRange: false },
      });
    } catch (_) {
      // Construction can be unavailable even when VideoFrame exists. Keep the
      // original planes intact until the fallback has consumed them.
    } finally {
      packed.fill(0);
    }
    if (frame !== undefined) {
      y.fill(0);
      u.fill(0);
      v.fill(0);
      return { ...metadata, frame };
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const clamp = value => value < 0 ? 0 : value > 255 ? 255 : value;
  try {
    for (let row = 0; row < height; row += 1) {
      const yRow = row * width;
      const uvRow = (row >> 1) * (width >> 1);
      for (let column = 0; column < width; column += 1) {
        const c = y[yRow + column] - 16;
        const d = u[uvRow + (column >> 1)] - 128;
        const e = v[uvRow + (column >> 1)] - 128;
        const pixel = (yRow + column) * 4;
        rgba[pixel] = clamp((298 * c + 409 * e + 128) >> 8);
        rgba[pixel + 1] = clamp((298 * c - 100 * d - 208 * e + 128) >> 8);
        rgba[pixel + 2] = clamp((298 * c + 516 * d + 128) >> 8);
        rgba[pixel + 3] = 255;
      }
    }
  } finally {
    y.fill(0);
    u.fill(0);
    v.fill(0);
  }
  return { ...metadata, rgba };
}
