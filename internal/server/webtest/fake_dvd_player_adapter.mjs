function videoFrame(pts = 0n) {
  return {
    kind: "video",
    width: 2,
    height: 2,
    sampleAspectRatio: { numerator: 32, denominator: 27 },
    format: "yuv420p",
    planes: {
      y: Uint8Array.of(16, 81, 145, 235),
      u: Uint8Array.of(128),
      v: Uint8Array.of(128),
    },
    pts,
    duration: 3003n,
    timeBase: { numerator: 1, denominator: 90000 },
    videoFrameCount: 1,
    audioFrameCount: 0,
  };
}

function audioFrame(index = 0, channels = 1) {
  return {
    kind: "audio",
    channels,
    sampleRate: 48000,
    format: "f32-planar",
    planes: Array.from(
      { length: channels },
      (_, channel) => new Float32Array(1536).fill((index + channel) / 64),
    ),
    samples: 1536,
    pts: BigInt(index * 1536),
    duration: 1536n,
    timeBase: { numerator: 1, denominator: 48000 },
    videoFrameCount: 0,
    audioFrameCount: index + 1,
  };
}

function longSeekFrames(positionMilliseconds) {
  const videoPTS = BigInt(positionMilliseconds) * 90n;
  const audioPTS = BigInt(positionMilliseconds) * 48n;
  return [
    videoFrame(videoPTS),
    { ...audioFrame(), pts: audioPTS },
    videoFrame(videoPTS + 3003n),
    { ...audioFrame(1), pts: audioPTS + 1536n },
    { kind: "yield" },
  ];
}

function discontinuousSeekFrames(positionMilliseconds) {
  const videoPTS = BigInt(positionMilliseconds) * 90n;
  const audioPTS = BigInt(positionMilliseconds + 3000) * 48n;
  return [
    videoFrame(-(1n << 63n)),
    { ...audioFrame(), pts: audioPTS },
    videoFrame(videoPTS + 3003n),
    { ...audioFrame(1), pts: audioPTS + 1536n },
    { kind: "yield" },
  ];
}

export async function createDVDPlayer({ moduleFactory, device, readEpoch }) {
  if (typeof moduleFactory !== "function" || typeof device?.readBlocks !== "function" || readEpoch !== 1n) {
    throw new Error("fake adapter received malformed dependencies");
  }
  const sector = device.readBlocks(0, 1, readEpoch);
  if (sector.length !== 2048) throw new Error("fake adapter sector read failed");
  sector.fill(0);

  const scenario = globalThis.self.__dvdFixtureScenario ?? "normal";
  let frames;
  switch (scenario) {
    case "deep-video-credit":
      frames = [...Array.from({ length: 7 }, (_, index) => videoFrame(BigInt(index) * 3003n)), { kind: "eof" }];
      break;
    case "telecine":
      frames = Array.from({ length: 40 }, (_, index) => ({
        ...videoFrame(BigInt(Math.floor(index / 2) * 7507 + (index % 2) * 3003)),
        duration: index % 2 === 0 ? 3003n : 4504n,
      }));
      break;
    case "missing-duration":
      frames = Array.from({ length: 40 }, (_, index) => ({ ...videoFrame(BigInt(index) * 3003n), duration: 0n }));
      break;
    case "video-credit":
      frames = [videoFrame(0n), videoFrame(3003n), videoFrame(6006n), { kind: "eof" }];
      break;
    case "audio-credit":
      frames = [...Array.from({ length: 33 }, (_, index) => audioFrame(index)), { kind: "eof" }];
      break;
    case "six-channel-credit":
      frames = [...Array.from({ length: 33 }, (_, index) => audioFrame(index, 6)), { kind: "eof" }];
      break;
    case "trick-video":
      frames = [
        ...Array.from({ length: 100 }, (_, index) => videoFrame(BigInt(index * 3003))),
        { kind: "eof" },
      ];
      break;
    case "long-seek":
    case "seek-skew":
      frames = longSeekFrames(0);
      break;
    case "malformed":
      frames = [{
        ...videoFrame(),
        planes: { y: Uint8Array.of(1), u: Uint8Array.of(2), v: Uint8Array.of(3) },
      }];
      break;
    case "unknown-sar":
      frames = [{
        ...videoFrame(),
        sampleAspectRatio: { numerator: 0, denominator: 1 },
      }, { kind: "eof" }];
      break;
    case "malformed-sar":
      frames = [{
        ...videoFrame(),
        sampleAspectRatio: { numerator: 0, denominator: 2 },
      }];
      break;
    default:
      frames = [videoFrame(), audioFrame(), { kind: "yield" }, { kind: "eof" }];
  }
  let opened = false;
  let closed = false;
  let cursor = 0;
  let currentTitle = 0;
  let positionMilliseconds = 0;
  const titleCount = 3;
  const durationMilliseconds = (scenario === "long-seek" || scenario === "seek-skew")
    ? 2 * 60 * 60 * 1000 : 10 * 60 * 1000;
  const streamChannels = scenario === "six-channel-credit" ? 6 : 1;
  const metadata = () => ({
    titleCount,
    currentTitle,
    durationMilliseconds,
    positionMilliseconds,
    durationSeconds: durationMilliseconds / 1000,
    positionSeconds: positionMilliseconds / 1000,
    seekable: true,
    media: {
      container: "dvd-video",
      video: {
        codec: "mpeg2video",
        decoder: "ffmpeg-wasm",
        width: 2,
        height: 2,
        bitRate: 6_000_000,
        pixelFormat: "yuv420p",
      },
      audio: {
        codec: "ac3",
        decoder: "ffmpeg-wasm",
        channels: streamChannels,
        sampleRate: 48000,
        bitRate: 192_000,
        outputFormat: "f32-planar",
      },
    },
  });
  return {
    open(title) {
      if (closed || opened || !Number.isInteger(title) || title < 1 || title > titleCount) {
        throw new Error("fake open failed");
      }
      opened = true;
      currentTitle = title;
      positionMilliseconds = 0;
      return metadata();
    },
    pump(maxPackets) {
      if (!opened || closed || maxPackets !== 8) throw new Error("fake pump failed");
      return frames[Math.min(cursor++, frames.length - 1)];
    },
    seek(positionSeconds) {
      if (!opened || closed || typeof positionSeconds !== "number" ||
          positionSeconds < 0 || positionSeconds > durationMilliseconds / 1000) {
        throw new Error("fake seek failed");
      }
      positionMilliseconds = Math.round(positionSeconds * 1000);
      cursor = 0;
      if (scenario === "long-seek") frames = longSeekFrames(positionMilliseconds);
      if (scenario === "seek-skew") frames = discontinuousSeekFrames(positionMilliseconds);
      globalThis.self.postMessage({ type: "fixture-player-seek", positionSeconds });
      return metadata();
    },
    selectTitle(title) {
      if (!opened || closed || !Number.isInteger(title) || title < 1 || title > titleCount) {
        throw new Error("fake title selection failed");
      }
      currentTitle = title;
      positionMilliseconds = 0;
      cursor = 0;
      if (scenario === "long-seek" || scenario === "seek-skew") frames = longSeekFrames(0);
      globalThis.self.postMessage({ type: "fixture-player-title", title });
      return metadata();
    },
    status() {
      if (!opened || closed) throw new Error("fake status failed");
      return metadata();
    },
    close() {
      if (closed) return;
      closed = true;
      globalThis.self.postMessage({ type: "fixture-player-closed" });
    },
  };
}
