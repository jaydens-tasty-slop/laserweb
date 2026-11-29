import assert from "node:assert/strict";
import test from "node:test";

import {
  createDVDPlayer,
  DVDPlayerError,
  DVDPlayerErrorCode,
} from "../web/dvd-player.js";

const symbols = {
  open: "_laserweb_dvd_player_open",
  pump: "_laserweb_dvd_player_pump",
  seek: "_laserweb_dvd_player_seek",
  selectTitle: "_laserweb_dvd_player_select_title",
  close: "_laserweb_dvd_player_close",
  errorCode: "_laserweb_dvd_player_error_code",
  videoFrameCount: "_laserweb_dvd_player_video_frame_count",
  audioFrameCount: "_laserweb_dvd_player_audio_frame_count",
  titleCount: "_laserweb_dvd_player_title_count",
  currentTitle: "_laserweb_dvd_player_current_title",
  durationMilliseconds: "_laserweb_dvd_player_duration_ms",
  positionMilliseconds: "_laserweb_dvd_player_position_ms",
  videoCodec: "_laserweb_dvd_player_video_codec",
  audioCodec: "_laserweb_dvd_player_audio_codec",
  videoCodedWidth: "_laserweb_dvd_player_video_coded_width",
  videoCodedHeight: "_laserweb_dvd_player_video_coded_height",
  videoBitRate: "_laserweb_dvd_player_video_bitrate",
  audioStreamChannels: "_laserweb_dvd_player_audio_stream_channels",
  audioStreamSampleRate: "_laserweb_dvd_player_audio_stream_sample_rate",
  audioBitRate: "_laserweb_dvd_player_audio_bitrate",
  videoWidth: "_laserweb_dvd_player_video_width",
  videoHeight: "_laserweb_dvd_player_video_height",
  videoSARNumerator: "_laserweb_dvd_player_video_sar_num",
  videoSARDenominator: "_laserweb_dvd_player_video_sar_den",
  videoFormat: "_laserweb_dvd_player_video_format",
  videoPlanePointer: "_laserweb_dvd_player_video_plane_pointer",
  videoLinesize: "_laserweb_dvd_player_video_linesize",
  audioChannels: "_laserweb_dvd_player_audio_channels",
  audioSampleRate: "_laserweb_dvd_player_audio_sample_rate",
  audioFormat: "_laserweb_dvd_player_audio_format",
  audioSamples: "_laserweb_dvd_player_audio_samples",
  audioPlanePointer: "_laserweb_dvd_player_audio_plane_pointer",
  framePTS: "_laserweb_dvd_player_frame_pts",
  frameDuration: "_laserweb_dvd_player_frame_duration",
  timeBaseNumerator: "_laserweb_dvd_player_time_base_num",
  timeBaseDenominator: "_laserweb_dvd_player_time_base_den",
};

function harness({ events = [], byteLength = 8192, device, factory } = {}) {
  const state = {
    current: {},
    events: [...events],
    errorCode: 0,
    videoFrames: 0,
    audioFrames: 0,
    openCalls: [],
    pumpCalls: [],
    seekCalls: [],
    selectTitleCalls: [],
    closeCalls: 0,
    titleCount: 3,
    currentTitle: 0,
    durationMilliseconds: 120000,
    positionMilliseconds: 0,
    factoryOptions: null,
    sectorSources: [],
  };
  const memory = new ArrayBuffer(byteLength);
  const module = {
    HEAPU8: new Uint8Array(memory),
    HEAPF32: new Float32Array(memory),
  };
  const current = (name, fallback) => state.current[name] ?? fallback;

  module[symbols.open] = title => {
    state.openCalls.push(title);
    state.currentTitle = title;
    state.positionMilliseconds = 0;
    return 0;
  };
  module[symbols.pump] = maxPackets => {
    state.pumpCalls.push(maxPackets);
    state.current = state.events.shift() ?? { event: 0 };
    const event = state.current.event;
    if (event === 1) state.videoFrames += 1;
    if (event === 2) state.audioFrames += 1;
    if (event < 0) state.errorCode = state.current.errorCode ?? -event;
    return event;
  };
  module[symbols.seek] = positionMilliseconds => {
    state.seekCalls.push(positionMilliseconds);
    state.positionMilliseconds = positionMilliseconds;
    return 0;
  };
  module[symbols.selectTitle] = title => {
    state.selectTitleCalls.push(title);
    state.currentTitle = title;
    state.positionMilliseconds = 0;
    state.videoFrames = 0;
    state.audioFrames = 0;
    return 0;
  };
  module[symbols.close] = () => { state.closeCalls += 1; };
  module[symbols.errorCode] = () => current("nativeErrorCode", state.errorCode);
  module[symbols.videoFrameCount] = () => current("videoFrameCount", state.videoFrames);
  module[symbols.audioFrameCount] = () => current("audioFrameCount", state.audioFrames);
  module[symbols.titleCount] = () => state.titleCount;
  module[symbols.currentTitle] = () => state.currentTitle;
  module[symbols.durationMilliseconds] = () => state.durationMilliseconds;
  module[symbols.positionMilliseconds] = () => state.positionMilliseconds;
  module[symbols.videoCodec] = () => current("videoCodec", 2);
  module[symbols.audioCodec] = () => current("audioCodec", 2);
  module[symbols.videoCodedWidth] = () => current("codedWidth", 720);
  module[symbols.videoCodedHeight] = () => current("codedHeight", 480);
  module[symbols.videoBitRate] = () => current("videoBitRate", 6_000_000);
  module[symbols.audioStreamChannels] = () => current("streamChannels", 2);
  module[symbols.audioStreamSampleRate] = () => current("streamSampleRate", 48000);
  module[symbols.audioBitRate] = () => current("audioBitRate", 192_000);
  module[symbols.videoWidth] = () => current("width", 4);
  module[symbols.videoHeight] = () => current("height", 2);
  module[symbols.videoSARNumerator] = () => current("sarNumerator", 1);
  module[symbols.videoSARDenominator] = () => current("sarDenominator", 1);
  module[symbols.videoFormat] = () => current("videoFormat", 0);
  module[symbols.videoPlanePointer] = plane => current("videoPointers", [64, 128, 160])[plane];
  module[symbols.videoLinesize] = plane => current("videoStrides", [4, 2, 2])[plane];
  module[symbols.audioChannels] = () => current("channels", 2);
  module[symbols.audioSampleRate] = () => current("sampleRate", 48000);
  module[symbols.audioFormat] = () => current("audioFormat", 8);
  module[symbols.audioSamples] = () => current("samples", 3);
  module[symbols.audioPlanePointer] = channel => current("audioPointers", [256, 320])[channel];
  module[symbols.framePTS] = () => current("pts", 90n);
  module[symbols.frameDuration] = () => current("duration", 30n);
  module[symbols.timeBaseNumerator] = () => current("timeBaseNumerator", 1);
  module[symbols.timeBaseDenominator] = () => current("timeBaseDenominator", 90000);

  const actualDevice = device ?? {
    active: true,
    readBlocks(_lba, count) {
      const source = new Uint8Array(count * 2048).fill(0x5a);
      state.sectorSources.push(source);
      return source;
    },
  };
  const moduleFactory = factory ?? (async options => {
    state.factoryOptions = options;
    return module;
  });
  return { state, module, moduleFactory, device: actualDevice };
}

async function playerFor(fixture) {
  const player = await createDVDPlayer({
    moduleFactory: fixture.moduleFactory,
    device: fixture.device,
    readEpoch: 7n,
  });
  return player;
}

function expectCode(code) {
  return error => {
    assert(error instanceof DVDPlayerError);
    assert.equal(error.code, code);
    assert(!error.message.includes("sensitive"));
    return true;
  };
}

const expectedMedia = {
  container: "dvd-video",
  video: {
    codec: "mpeg2video",
    decoder: "ffmpeg-wasm",
    width: 720,
    height: 480,
    bitRate: 6_000_000,
    pixelFormat: "yuv420p",
  },
  audio: {
    codec: "ac3",
    decoder: "ffmpeg-wasm",
    channels: 2,
    sampleRate: 48000,
    bitRate: 192_000,
    outputFormat: "f32-planar",
  },
};

test("loads the injected module, provides a synchronous sector bridge, and stays opaque", async () => {
  const fixture = harness({ events: [{ event: 0 }, { event: 3 }] });
  const player = await playerFor(fixture);
  const options = fixture.state.factoryOptions;
  assert.equal(typeof options.laserwebSectorReadBlocks, "function");
  assert.equal(typeof options.laserwebSectorBridgeError, "function");
  assert.deepEqual(Object.keys(options).sort(), [
    "laserwebSectorBridgeError",
    "laserwebSectorReadBlocks",
  ]);

  const destination = new Uint8Array(2048);
  assert.equal(options.laserwebSectorReadBlocks(10, 1, destination), 1);
  assert(destination.every(byte => byte === 0x5a));
  assert(fixture.state.sectorSources[0].every(byte => byte === 0));

  assert.deepEqual(player.open(2), {
    titleCount: 3,
    currentTitle: 2,
    durationMilliseconds: 120000,
    positionMilliseconds: 0,
    durationSeconds: 120,
    positionSeconds: 0,
    seekable: true,
    media: expectedMedia,
  });
  assert.deepEqual(fixture.state.openCalls, [2]);
  assert.deepEqual(player.pump(4), {
    kind: "yield",
    videoFrameCount: 0,
    audioFrameCount: 0,
  });
  assert.deepEqual(player.pump(4), {
    kind: "eof",
    videoFrameCount: 0,
    audioFrameCount: 0,
  });
  assert.deepEqual(fixture.state.pumpCalls, [4, 4]);
  assert.deepEqual(Object.keys(player), []);
});

test("validates metadata and exposes bounded seek and title selection", async () => {
  const fixture = harness();
  const player = await playerFor(fixture);
  assert.deepEqual(player.open(1), {
    titleCount: 3,
    currentTitle: 1,
    durationMilliseconds: 120000,
    positionMilliseconds: 0,
    durationSeconds: 120,
    positionSeconds: 0,
    seekable: true,
    media: expectedMedia,
  });

  assert.equal(player.seek(12.345).positionSeconds, 12.345);
  assert.deepEqual(fixture.state.seekCalls, [12345]);
  assert.equal(player.status().positionMilliseconds, 12345);
  assert.equal(player.seek(120).positionSeconds, 120);
  assert.deepEqual(fixture.state.seekCalls, [12345, 120000]);
  for (const value of [-1, 120.001, Number.NaN, "12"]) {
    assert.throws(() => player.seek(value), expectCode(DVDPlayerErrorCode.invalidArgument));
  }
  assert.deepEqual(fixture.state.seekCalls, [12345, 120000]);

  assert.equal(player.selectTitle(3).currentTitle, 3);
  assert.deepEqual(fixture.state.selectTitleCalls, [3]);
  assert.equal(player.status().positionSeconds, 0);
  for (const title of [0, 4, 1.5]) {
    assert.throws(() => player.selectTitle(title), expectCode(DVDPlayerErrorCode.invalidArgument));
  }
  assert.deepEqual(fixture.state.selectTitleCalls, [3]);
});

test("copies padded YUV420P planes into tight private arrays", async () => {
  const fixture = harness({
    events: [{
      event: 1,
      width: 4,
      height: 3,
      sarNumerator: 8,
      sarDenominator: 9,
      videoPointers: [64, 128, 160],
      videoStrides: [6, 3, 4],
      pts: -(1n << 63n),
      duration: 3003n,
      timeBaseNumerator: 1,
      timeBaseDenominator: 90000,
    }],
  });
  fixture.module.HEAPU8.set([1, 2, 3, 4, 90, 91, 5, 6, 7, 8, 92, 93, 9, 10, 11, 12], 64);
  fixture.module.HEAPU8.set([21, 22, 90, 23, 24], 128);
  fixture.module.HEAPU8.set([31, 32, 90, 90, 33, 34], 160);
  const player = await playerFor(fixture);
  player.open(1);
  const frame = player.pump(8);
  assert.equal(frame.kind, "video");
  assert.equal(frame.format, "yuv420p");
  assert.deepEqual([frame.width, frame.height], [4, 3]);
  assert.deepEqual(frame.sampleAspectRatio, { numerator: 8, denominator: 9 });
  assert.deepEqual([...frame.planes.y], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual([...frame.planes.u], [21, 22, 23, 24]);
  assert.deepEqual([...frame.planes.v], [31, 32, 33, 34]);
  assert.equal(frame.pts, -(1n << 63n));
  assert.equal(frame.duration, 3003n);
  assert.deepEqual(frame.timeBase, { numerator: 1, denominator: 90000 });
  assert.deepEqual([frame.videoFrameCount, frame.audioFrameCount], [1, 0]);
  assert(Object.isFrozen(frame));
  assert(Object.isFrozen(frame.planes));
  assert(Object.isFrozen(frame.sampleAspectRatio));
  assert(Object.isFrozen(frame.timeBase));

  fixture.module.HEAPU8.fill(0);
  assert.deepEqual([...frame.planes.y.slice(0, 4)], [1, 2, 3, 4]);
  assert.notEqual(frame.planes.y.buffer, fixture.module.HEAPU8.buffer);
});

test("falls back from FFmpeg's unknown sample aspect ratio to square pixels", async () => {
  const fixture = harness({
    events: [{ event: 1, sarNumerator: 0, sarDenominator: 1 }],
  });
  const player = await playerFor(fixture);
  player.open(1);
  assert.deepEqual(player.pump(8).sampleAspectRatio, { numerator: 1, denominator: 1 });
});

test("copies planar float audio without retaining WASM memory", async () => {
  const fixture = harness({
    events: [{
      event: 2,
      channels: 2,
      samples: 3,
      sampleRate: 48000,
      audioPointers: [256, 320],
      pts: 12n,
      duration: 1536n,
      timeBaseNumerator: 1,
      timeBaseDenominator: 48000,
    }],
  });
  fixture.module.HEAPF32.set([0.25, -0.5, 0.75], 256 / 4);
  fixture.module.HEAPF32.set([1, -1, 0], 320 / 4);
  const player = await playerFor(fixture);
  player.open(1);
  const frame = player.pump(8);
  assert.equal(frame.kind, "audio");
  assert.equal(frame.format, "f32-planar");
  assert.deepEqual([frame.channels, frame.sampleRate, frame.samples], [2, 48000, 3]);
  assert.deepEqual([...frame.planes[0]], [0.25, -0.5, 0.75]);
  assert.deepEqual([...frame.planes[1]], [1, -1, 0]);
  assert.deepEqual(frame.timeBase, { numerator: 1, denominator: 48000 });
  assert.deepEqual([frame.videoFrameCount, frame.audioFrameCount], [0, 1]);
  assert(Object.isFrozen(frame.planes));

  fixture.module.HEAPF32.fill(99);
  assert.deepEqual([...frame.planes[0]], [0.25, -0.5, 0.75]);
  assert.notEqual(frame.planes[0].buffer, fixture.module.HEAPF32.buffer);
});

test("validates public arguments and state without invoking native code", async () => {
  for (const options of [
    null,
    {},
    { moduleFactory() {}, device: {} },
    { moduleFactory: 1, device: { readBlocks() {} } },
    { moduleFactory() {}, device: { readBlocks() {} }, readEpoch: 0n },
  ]) {
    await assert.rejects(createDVDPlayer(options), expectCode(DVDPlayerErrorCode.invalidArgument));
  }

  const fixture = harness();
  const player = await playerFor(fixture);
  assert.throws(() => player.pump(1), expectCode(DVDPlayerErrorCode.notOpen));
  for (const title of [0, 100, 1.5]) {
    assert.throws(() => player.open(title), expectCode(DVDPlayerErrorCode.invalidArgument));
  }
  player.open(1);
  for (const budget of [0, 65, 1.5]) {
    assert.throws(() => player.pump(budget), expectCode(DVDPlayerErrorCode.invalidArgument));
  }
  assert.throws(() => player.open(1), expectCode(DVDPlayerErrorCode.open));
  assert.equal(fixture.state.closeCalls, 1);
});

test("sanitizes module loading and initialization contract failures", async () => {
  const loadFixture = harness({
    factory: async () => { throw new Error("sensitive loader path"); },
  });
  await assert.rejects(playerFor(loadFixture), expectCode(DVDPlayerErrorCode.moduleLoad));

  const nullFixture = harness({ factory: async () => null });
  await assert.rejects(playerFor(nullFixture), expectCode(DVDPlayerErrorCode.moduleContract));

  const missingFixture = harness();
  delete missingFixture.module[symbols.videoFormat];
  await assert.rejects(playerFor(missingFixture), expectCode(DVDPlayerErrorCode.moduleContract));
  assert.equal(missingFixture.state.closeCalls, 1);

  const heapFixture = harness();
  heapFixture.module.HEAPF32 = new Float32Array(new ArrayBuffer(8192));
  await assert.rejects(playerFor(heapFixture), expectCode(DVDPlayerErrorCode.moduleContract));
  assert.equal(heapFixture.state.closeCalls, 1);

  const constructorRead = harness();
  constructorRead.moduleFactory = async options => {
    constructorRead.state.factoryOptions = options;
    assert.equal(options.laserwebSectorReadBlocks(0, 1, new Uint8Array(2048)), -1);
    return constructorRead.module;
  };
  await assert.rejects(playerFor(constructorRead), expectCode(DVDPlayerErrorCode.moduleContract));
  assert.equal(constructorRead.state.closeCalls, 1);
});

test("maps bounded native open diagnostics without exposing native strings", async () => {
  const mappings = [
    [1, DVDPlayerErrorCode.playerState],
    [2, DVDPlayerErrorCode.invalidArgument],
    [3, DVDPlayerErrorCode.decoderComponent],
    [4, DVDPlayerErrorCode.dvdStructureOpen],
    [5, DVDPlayerErrorCode.decoderOption],
    [6, DVDPlayerErrorCode.unsupportedStream],
    [7, DVDPlayerErrorCode.decoderSetup],
    [8, DVDPlayerErrorCode.decoderMemory],
    [9, DVDPlayerErrorCode.open],
  ];
  for (const [nativeError, publicCode] of mappings) {
    const fixture = harness();
    fixture.module[symbols.open] = () => {
      fixture.state.errorCode = nativeError;
      return -nativeError;
    };
    const player = await playerFor(fixture);
    assert.throws(() => player.open(1), expectCode(publicCode));
    assert.equal(fixture.state.closeCalls, 1);
    assert.throws(() => player.open(1), expectCode(DVDPlayerErrorCode.closed));
  }
});

test("maps native pump failures to a fixed error and closes fail-closed", async () => {

  const pumpFixture = harness({ events: [{ event: -9, errorCode: 9 }] });
  const pumpPlayer = await playerFor(pumpFixture);
  pumpPlayer.open(1);
  assert.throws(() => pumpPlayer.pump(8), expectCode(DVDPlayerErrorCode.pump));
  assert.equal(pumpFixture.state.closeCalls, 1);

  const mismatch = harness({ events: [{ event: -9, nativeErrorCode: 8 }] });
  const mismatchPlayer = await playerFor(mismatch);
  mismatchPlayer.open(1);
  assert.throws(() => mismatchPlayer.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));

  const thrown = harness();
  thrown.module[symbols.pump] = () => { throw new Error("sensitive native decoder log"); };
  const thrownPlayer = await playerFor(thrown);
  thrownPlayer.open(1);
  assert.throws(() => thrownPlayer.pump(8), expectCode(DVDPlayerErrorCode.pump));
});

test("maps sector bridge failures and inactive devices without exposing their errors", async () => {
  const drive = {
    active: true,
    readBlocks() { throw new Error("sensitive /dev/sr0 failure"); },
  };
  const fixture = harness({ device: drive });
  fixture.module[symbols.open] = () => {
    const destination = new Uint8Array(2048);
    assert.equal(fixture.state.factoryOptions.laserwebSectorReadBlocks(0, 1, destination), -1);
    fixture.state.factoryOptions.laserwebSectorBridgeError("sensitive native string");
    fixture.state.errorCode = 4;
    return -4;
  };
  const player = await playerFor(fixture);
  assert.throws(() => player.open(1), expectCode(DVDPlayerErrorCode.sectorRead));
  assert.equal(fixture.state.closeCalls, 1);

  const cancellation = harness();
  const cancelledPlayer = await playerFor(cancellation);
  cancelledPlayer.open(1);
  cancellation.device.active = false;
  assert.throws(() => cancelledPlayer.pump(8), expectCode(DVDPlayerErrorCode.sectorRead));
  assert.equal(cancellation.state.pumpCalls.length, 0);
  assert.equal(cancellation.state.closeCalls, 1);
});

test("rejects malformed video planes, dimensions, timing, counters, and replaced heaps", async () => {
  const cases = [
    { width: 0 },
    { width: 4096, height: 4096 },
    { videoFormat: 1 },
    { sarNumerator: -1 },
    { sarDenominator: 0 },
    { sarNumerator: 0, sarDenominator: 2 },
    { sarNumerator: 1, sarDenominator: 0x7fffffff },
    { sarNumerator: 0x7fffffff, sarDenominator: 1 },
    { videoPointers: [0, 128, 160] },
    { videoStrides: [3, 2, 2] },
    { videoPointers: [8188, 128, 160] },
    { pts: 1 },
    { duration: -1n },
    { timeBaseNumerator: 0 },
    { timeBaseDenominator: 0 },
    { videoFrameCount: 2 },
  ];
  for (const malformed of cases) {
    const fixture = harness({ events: [{ event: 1, ...malformed }] });
    const player = await playerFor(fixture);
    player.open(1);
    assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));
    assert.equal(fixture.state.closeCalls, 1);
  }

  const grownBadly = harness({ events: [{ event: 1 }] });
  grownBadly.module[symbols.pump] = () => {
    grownBadly.state.videoFrames = 1;
    grownBadly.state.current = { event: 1 };
    grownBadly.module.HEAPU8 = new Uint8Array(new ArrayBuffer(8192));
    return 1;
  };
  const player = await playerFor(grownBadly);
  player.open(1);
  assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));
});

test("rejects malformed planar audio before data can escape", async () => {
  const cases = [
    { channels: 0 },
    { channels: 9 },
    { sampleRate: 7999 },
    { sampleRate: 192001 },
    { audioFormat: 7 },
    { samples: 0 },
    { samples: 16385 },
    { audioPointers: [257, 320] },
    { audioPointers: [8188, 320], samples: 2 },
    { audioFrameCount: 2 },
  ];
  for (const malformed of cases) {
    const fixture = harness({ events: [{ event: 2, ...malformed }] });
    const player = await playerFor(fixture);
    player.open(1);
    assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));
    assert.equal(fixture.state.closeCalls, 1);
  }

  const nonfinite = harness({ events: [{ event: 2, channels: 1, samples: 1 }] });
  nonfinite.module.HEAPF32[256 / 4] = Number.NaN;
  const player = await playerFor(nonfinite);
  player.open(1);
  assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));
});

test("unknown events and malformed native returns fail the module contract", async () => {
  for (const event of [4, 1.25, "video"]) {
    const fixture = harness({ events: [{ event }] });
    const player = await playerFor(fixture);
    player.open(1);
    assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.moduleContract));
  }

  const openReturn = harness();
  openReturn.module[symbols.open] = () => 1;
  const player = await playerFor(openReturn);
  assert.throws(() => player.open(1), expectCode(DVDPlayerErrorCode.moduleContract));
});

test("close is idempotent, best-effort, and rejects every later operation", async () => {
  const fixture = harness();
  fixture.module[symbols.close] = () => {
    fixture.state.closeCalls += 1;
    throw new Error("sensitive close failure");
  };
  const player = await playerFor(fixture);
  player.close();
  player.close();
  assert.equal(fixture.state.closeCalls, 1);
  assert.throws(() => player.open(1), expectCode(DVDPlayerErrorCode.closed));
  assert.throws(() => player.pump(8), expectCode(DVDPlayerErrorCode.closed));
});
