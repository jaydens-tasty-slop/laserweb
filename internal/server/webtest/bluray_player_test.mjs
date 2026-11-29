import assert from "node:assert/strict";
import test from "node:test";

import {
  BlurayPlayerError,
  BlurayPlayerErrorCode,
  createBlurayPlayer,
} from "../web/bluray-player.js";

const symbolNames = [
  "open", "pump", "seek", "select_title", "close", "error_code",
  "video_packet_count", "audio_frame_count", "audio_codec", "title_count", "current_title",
  "duration_ms", "position_ms", "seekable", "video_packet_pointer",
  "video_packet_size", "video_packet_keyframe", "video_packet_random_access_kind",
  "video_codec", "video_codec_profile_space", "video_codec_tier_flag",
  "video_codec_profile_idc", "video_codec_compatibility_byte",
  "video_codec_compatibility_flags", "video_codec_constraint_indicator_byte",
  "video_codec_level_idc", "video_coded_width",
  "video_coded_height", "video_pixel_format", "video_bit_depth", "video_scan_mode",
  "video_field_order", "video_bdmv_format", "video_bdmv_rate", "video_bdmv_aspect",
  "video_dynamic_range_type", "video_color_space", "video_cr_flag", "video_hdr_plus_flag",
  "video_avg_frame_rate_num", "video_avg_frame_rate_den", "video_r_frame_rate_num",
  "video_r_frame_rate_den", "audio_channels", "audio_sample_rate", "audio_format",
  "audio_samples", "audio_plane_pointer", "audio_channel_layout_mask_low",
  "audio_channel_layout_mask_high", "frame_pts", "frame_dts", "frame_duration",
  "time_base_num", "time_base_den",
];

function fixture({ events = [], overrides = {} } = {}) {
  const memory = new ArrayBuffer(128 * 1024);
  const state = {
    events: [...events],
    current: {},
    title: 0,
    titleCount: 3,
    duration: 120000,
    position: 0,
    videoCount: 0,
    audioCount: 0,
    error: 0,
    closeCalls: 0,
    options: null,
    sectorSources: [],
    ...overrides,
  };
  const module = {
    HEAPU8: new Uint8Array(memory),
    HEAPF32: new Float32Array(memory),
  };
  const current = (name, fallback) => state.current[name] ?? state[name] ?? fallback;
  const bind = (name, implementation) => {
    module[`_laserweb_bluray_player_${name}`] = implementation;
  };
  bind("open", title => {
    state.title = title;
    state.position = 0;
    state.videoCount = 0;
    state.audioCount = 0;
    return 0;
  });
  bind("pump", () => {
    state.current = state.events.shift() ?? { event: 0 };
    if (state.current.event === 1) state.videoCount += 1;
    if (state.current.event === 2) state.audioCount += 1;
    if (state.current.event < 0) state.error = state.current.error ?? -state.current.event;
    return state.current.event;
  });
  bind("seek", milliseconds => {
    state.position = state.seekLandingMilliseconds ?? milliseconds;
    return 0;
  });
  bind("select_title", title => {
    state.title = title;
    state.position = 0;
    state.videoCount = 0;
    state.audioCount = 0;
    return 0;
  });
  bind("close", () => { state.closeCalls += 1; });
  bind("error_code", () => current("nativeError", state.error));
  bind("video_packet_count", () => current("videoPacketCount", state.videoCount));
  bind("audio_frame_count", () => current("audioFrameCount", state.audioCount));
  bind("audio_codec", () => current("audioCodec", 2));
  bind("title_count", () => current("titleCount", 3));
  bind("current_title", () => current("currentTitle", state.title));
  bind("duration_ms", () => current("durationMilliseconds", state.duration));
  bind("position_ms", () => current("positionMilliseconds", state.position));
  bind("seekable", () => current("seekableValue", 1));
  bind("video_packet_pointer", () => current("videoPointer", 256));
  bind("video_packet_size", () => current("videoSize", state.current.data?.length ?? 0));
  bind("video_packet_keyframe", () => current("keyFrame", 0));
  bind("video_packet_random_access_kind", () => current(
    "randomAccessKind", current("keyFrame", 0) === 1 ? 1 : 0,
  ));
  bind("video_codec", () => current("videoCodec", 1));
  bind("video_codec_profile_space", () => current("profileSpace", 0));
  bind("video_codec_tier_flag", () => current("tierFlag", 0));
  bind("video_codec_profile_idc", () => current("profileIDC", 100));
  bind("video_codec_compatibility_byte", () => current("compatibilityByte", 0));
  bind("video_codec_compatibility_flags", () => current(
    "compatibilityFlags", current("compatibilityByte", 0),
  ));
  bind("video_codec_constraint_indicator_byte", index => current(
    "constraintIndicatorFlags", [0, 0, 0, 0, 0, 0],
  )[index]);
  bind("video_codec_level_idc", () => current("levelIDC", 41));
  bind("video_coded_width", () => current("codedWidth", 1920));
  bind("video_coded_height", () => current("codedHeight", 1080));
  bind("video_pixel_format", () => current("pixelFormat", 0));
  bind("video_bit_depth", () => current("bitDepth", 8));
  bind("video_scan_mode", () => current("videoScanMode", 1));
  bind("video_field_order", () => current("fieldOrder", 1));
  bind("video_bdmv_format", () => current("bdmvFormat", 6));
  bind("video_bdmv_rate", () => current("bdmvRate", 2));
  bind("video_bdmv_aspect", () => current("bdmvAspect", 3));
  bind("video_dynamic_range_type", () => current("dynamicRangeType", 0));
  bind("video_color_space", () => current("colorSpace", 1));
  bind("video_cr_flag", () => current("crFlag", 0));
  bind("video_hdr_plus_flag", () => current("hdrPlusFlag", 0));
  bind("video_avg_frame_rate_num", () => current("avgNumerator", 24));
  bind("video_avg_frame_rate_den", () => current("avgDenominator", 1));
  bind("video_r_frame_rate_num", () => current("realNumerator", 24));
  bind("video_r_frame_rate_den", () => current("realDenominator", 1));
  bind("audio_channels", () => current("channels", 6));
  bind("audio_sample_rate", () => current("sampleRate", 48000));
  bind("audio_format", () => current("audioFormat", 8));
  bind("audio_samples", () => current("samples", 3));
  bind("audio_plane_pointer", channel => current("audioPointers", [4096, 8192, 12288, 16384, 20480, 24576])[channel]);
  bind("audio_channel_layout_mask_low", () => current("layoutLow", 0x60f));
  bind("audio_channel_layout_mask_high", () => current("layoutHigh", 0));
  bind("frame_pts", () => current("pts", 54_000_000n));
  bind("frame_dts", () => current("dts", 53_996_250n));
  bind("frame_duration", () => current("frameDuration", 3750n));
  bind("time_base_num", () => current("timeBaseNumerator", 1));
  bind("time_base_den", () => current("timeBaseDenominator", 90000));

  // Guard against an accidental omission when the native ABI grows.
  assert.deepEqual(Object.keys(module).filter(name => name.startsWith("_laserweb_bluray_player_"))
    .map(name => name.slice("_laserweb_bluray_player_".length)).sort(), [...symbolNames].sort());

  const moduleFactory = async options => {
    state.options = options;
    return module;
  };
  const device = {
    active: true,
    readBlocks(_lba, count) {
      const source = new Uint8Array(count * 2048).fill(0x5a);
      state.sectorSources.push(source);
      return source;
    },
  };
  return { state, module, moduleFactory, device };
}

async function playerFor(value) {
  return createBlurayPlayer({
    moduleFactory: value.moduleFactory,
    device: value.device,
    readEpoch: 7n,
  });
}

function expectCode(code) {
  return error => {
    assert(error instanceof BlurayPlayerError);
    assert.equal(error.code, code);
    assert(!error.message.includes("sensitive"));
    return true;
  };
}

const keyAU = Uint8Array.of(
  0, 0, 0, 1, 0x67, 0x64, 0, 0x29,
  0, 0, 0, 1, 0x68, 0,
  0, 0, 0, 1, 0x65, 0x80,
);
const deltaAU = Uint8Array.of(0, 0, 1, 0x41, 0x80);
const openGOPRecoveryAU = Uint8Array.of(
  0, 0, 0, 1, 0x67, 0x64, 0, 0x29,
  0, 0, 0, 1, 0x68, 0,
  // recovery_point SEI: payload type 6, one-byte payload, cnt=0, exact=1.
  0, 0, 0, 1, 0x06, 0x06, 0x01, 0xc4, 0x80,
  0, 0, 1, 0x41, 0x80,
);
const nonzeroRecoveryAU = Uint8Array.of(
  0, 0, 1, 0x06, 0x06, 0x01, 0x51, 0x80,
  0, 0, 1, 0x41, 0x80,
);

function concatenateBytes(...parts) {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function hevcNAL(type, { layerID = 0, temporalIDPlus1 = 1 } = {}) {
  return Uint8Array.of(
    0, 0, 0, 1,
    type << 1 | layerID >> 5,
    (layerID & 0x1f) << 3 | temporalIDPlus1,
    0x80,
  );
}

const hevcVPS = hevcNAL(32);
const hevcSPS = hevcNAL(33);
const hevcPPS = hevcNAL(34);
const hevcDeltaAU = hevcNAL(1);
const hevcRandomAccessAU = type => concatenateBytes(
  hevcVPS,
  hevcSPS,
  hevcPPS,
  hevcNAL(type),
);
const hevcIDRAU = hevcRandomAccessAU(19);
const hevcCRAAU = hevcRandomAccessAU(21);
const hevcBLAAU = hevcRandomAccessAU(16);

const hevcMain10Overrides = Object.freeze({
  videoCodec: 2,
  profileSpace: 0,
  tierFlag: 1,
  profileIDC: 2,
  compatibilityByte: 0,
  compatibilityFlags: 4,
  constraintIndicatorFlags: [0x90, 0, 0, 0, 0, 0],
  levelIDC: 153,
  codedWidth: 3840,
  codedHeight: 2160,
  pixelFormat: 1,
  bitDepth: 10,
  videoScanMode: 1,
  fieldOrder: 1,
  bdmvFormat: 8,
  bdmvRate: 2,
  bdmvAspect: 3,
  dynamicRangeType: 0,
  colorSpace: 2,
  crFlag: 0,
  hdrPlusFlag: 0,
  avgNumerator: 24,
  avgDenominator: 1,
  realNumerator: 24,
  realDenominator: 1,
});

test("exposes a standards-only WebCodecs config and explicit bounded H.264 metadata", async () => {
  const value = fixture({ events: [
    { event: 1, data: keyAU, keyFrame: 1 },
    { event: 1, data: deltaAU, keyFrame: 0, pts: 54_011_250n, dts: 54_000_000n },
    { event: 1, data: deltaAU, keyFrame: 0, pts: 54_003_750n, dts: 54_003_750n },
    { event: 3 },
  ] });
  value.module.HEAPU8.set(keyAU, 256);
  const player = await playerFor(value);
  const metadata = player.open(2);
  assert.equal(player.memoryBytes(), 128 * 1024);
  assert.deepEqual(metadata.videoDecoderConfig, {
    codec: "avc1.640029", codedWidth: 1920, codedHeight: 1080,
  });
  assert.deepEqual(metadata.videoStreamMetadata, {
    videoCodec: "h264", profileSpace: 0, tierFlag: 0,
    profileIDC: 100, compatibilityByte: 0, compatibilityFlags: 0,
    constraintIndicatorFlags: "000000000000", levelIDC: 41,
    codedWidth: 1920, codedHeight: 1080, pixelFormat: "yuv420p", chroma: "4:2:0",
    bitDepth: 8, scanMode: "progressive",
    displayAspectRatio: { numerator: 16, denominator: 9 },
    fieldOrder: "progressive", dynamicRangeType: 0, colorSpace: 1,
    crFlag: false, hdrPlusFlag: false,
    frameRateNumerator: 24, frameRateDenominator: 1,
    avgFrameRateNumerator: 24,
    avgFrameRateDenominator: 1, realFrameRateNumerator: 24, realFrameRateDenominator: 1,
  });
  assert.equal(Object.hasOwn(metadata.videoDecoderConfig, "hardwareAcceleration"), false);
  const key = player.pump(8);
  assert.equal(key.kind, "video-chunk");
  assert.equal(key.keyFrame, true);
  assert.equal(key.randomAccessKind, "idr");
  assert.equal(key.randomAccessPoint, true);
  assert.deepEqual(key.data, keyAU);
  assert.notEqual(key.data.buffer, value.module.HEAPU8.buffer);

  value.module.HEAPU8.set(deltaAU, 256);
  const futureB = player.pump(8);
  const earlierB = player.pump(8);
  assert.equal(futureB.randomAccessKind, "none");
  assert.equal(futureB.randomAccessPoint, false);
  assert(futureB.pts > earlierB.pts,
    "decode-order PTS regressions are valid and must escape unchanged");
  assert.equal(player.pump(8).kind, "eof");
});

test("exposes an Annex-B WebCodecs config and bounded UHD Main10 metadata", async () => {
  const value = fixture({
    events: [{ event: 1, data: hevcIDRAU, keyFrame: 1, randomAccessKind: 1 }],
    overrides: hevcMain10Overrides,
  });
  value.module.HEAPU8.set(hevcIDRAU, 256);
  const player = await playerFor(value);
  const metadata = player.open(1);
  assert.deepEqual(metadata.videoDecoderConfig, {
    codec: "hev1.2.4.H153.90",
    codedWidth: 3840,
    codedHeight: 2160,
  });
  assert.deepEqual(metadata.videoStreamMetadata, {
    videoCodec: "hevc",
    profileSpace: 0,
    tierFlag: 1,
    profileIDC: 2,
    compatibilityByte: 0,
    compatibilityFlags: 4,
    constraintIndicatorFlags: "900000000000",
    levelIDC: 153,
    codedWidth: 3840,
    codedHeight: 2160,
    pixelFormat: "yuv420p10le",
    chroma: "4:2:0",
    bitDepth: 10,
    scanMode: "progressive",
    displayAspectRatio: { numerator: 16, denominator: 9 },
    fieldOrder: "progressive",
    dynamicRangeType: 0,
    colorSpace: 2,
    crFlag: false,
    hdrPlusFlag: false,
    frameRateNumerator: 24,
    frameRateDenominator: 1,
    avgFrameRateNumerator: 24,
    avgFrameRateDenominator: 1,
    realFrameRateNumerator: 24,
    realFrameRateDenominator: 1,
  });
  assert.equal(Object.hasOwn(metadata.videoDecoderConfig, "hardwareAcceleration"), false);

  const chunk = player.pump(8);
  assert.equal(chunk.kind, "video-chunk");
  assert.equal(chunk.keyFrame, true);
  assert.equal(chunk.randomAccessKind, "idr");
  assert.equal(chunk.randomAccessPoint, true);
  assert.deepEqual(chunk.data, hevcIDRAU);
});

test("accepts every UHD Blu-ray HEVC raster and progressive cadence", async () => {
  for (const [codedWidth, codedHeight, bdmvFormat] of [
    [3840, 2160, 8],
    [1920, 1080, 6],
  ]) for (const [numerator, denominator, bdmvRate] of [
    [60, 1, 7],
    [60000, 1001, 7],
    [50, 1, 6],
    [25, 1, 3],
    [24000, 1001, 1],
    [24, 1, 2],
  ]) {
    const value = fixture({ overrides: {
      ...hevcMain10Overrides,
      codedWidth,
      codedHeight,
      bdmvFormat,
      bdmvRate,
      avgNumerator: numerator,
      avgDenominator: denominator,
      realNumerator: numerator * 2,
      realDenominator: denominator * 2,
    } });
    const player = await playerFor(value);
    const metadata = player.open(1);
    assert.equal(metadata.videoDecoderConfig.codec, "hev1.2.4.H153.90");
    assert.equal(metadata.videoDecoderConfig.codedWidth, codedWidth);
    assert.equal(metadata.videoDecoderConfig.codedHeight, codedHeight);
    assert.equal(metadata.videoStreamMetadata.frameRateNumerator, numerator);
    assert.equal(metadata.videoStreamMetadata.frameRateDenominator, denominator);
  }
});

test("validates HEVC IDR, CRA, BLA, and ordinary VCL access units", async () => {
  for (const [data, randomAccessKind, expected] of [
    [hevcIDRAU, 1, "idr"],
    [hevcCRAAU, 3, "cra"],
    [hevcBLAAU, 4, "bla"],
  ]) {
    const value = fixture({
      events: [{ event: 1, data, keyFrame: 1, randomAccessKind }],
      overrides: hevcMain10Overrides,
    });
    value.module.HEAPU8.set(data, 256);
    const player = await playerFor(value);
    player.open(1);
    const chunk = player.pump(8);
    assert.equal(chunk.keyFrame, true);
    assert.equal(chunk.randomAccessKind, expected);
    assert.equal(chunk.randomAccessPoint, true);
  }

  const value = fixture({
    events: [
      { event: 1, data: hevcIDRAU, keyFrame: 1, randomAccessKind: 1 },
      { event: 1, data: hevcDeltaAU, keyFrame: 0, randomAccessKind: 0 },
    ],
    overrides: hevcMain10Overrides,
  });
  value.module.HEAPU8.set(hevcIDRAU, 256);
  const player = await playerFor(value);
  player.open(1);
  player.pump(8);
  value.module.HEAPU8.set(hevcDeltaAU, 256);
  const delta = player.pump(8);
  assert.equal(delta.keyFrame, false);
  assert.equal(delta.randomAccessKind, "none");
  assert.equal(delta.randomAccessPoint, false);
});

test("fails closed on malformed or falsely classified HEVC access units", async () => {
  const idrWithoutVPS = concatenateBytes(hevcSPS, hevcPPS, hevcNAL(19));
  const parameterSetAfterVCL = concatenateBytes(
    hevcVPS,
    hevcSPS,
    hevcNAL(19),
    hevcPPS,
  );
  for (const event of [
    { data: idrWithoutVPS, keyFrame: 1, randomAccessKind: 1 },
    { data: parameterSetAfterVCL, keyFrame: 1, randomAccessKind: 1 },
    { data: hevcCRAAU, keyFrame: 1, randomAccessKind: 1 },
    { data: hevcIDRAU, keyFrame: 0, randomAccessKind: 1 },
    { data: hevcDeltaAU, keyFrame: 1, randomAccessKind: 0 },
    { data: hevcDeltaAU, keyFrame: 0, randomAccessKind: 2 },
    { data: concatenateBytes(hevcVPS, hevcSPS, hevcPPS,
      hevcNAL(19, { layerID: 1 })), keyFrame: 1, randomAccessKind: 1 },
    { data: concatenateBytes(hevcVPS, hevcSPS, hevcPPS,
      hevcNAL(19, { temporalIDPlus1: 0 })), keyFrame: 1, randomAccessKind: 1 },
    { data: concatenateBytes(hevcVPS, hevcSPS, hevcPPS,
      hevcNAL(41), hevcNAL(19)), keyFrame: 1, randomAccessKind: 1 },
  ]) {
    const value = fixture({
      events: [{ event: 1, ...event }],
      overrides: hevcMain10Overrides,
    });
    value.module.HEAPU8.set(event.data, 256);
    const player = await playerFor(value);
    player.open(1);
    assert.throws(() => player.pump(8), expectCode(BlurayPlayerErrorCode.moduleContract));
  }
});

test("rejects UHD HEVC metadata outside the Main10 contract", async () => {
  for (const malformed of [
    { tierFlag: 0 },
    { levelIDC: 150 },
    { profileIDC: 1 },
    { compatibilityByte: 1 },
    { pixelFormat: 0, bitDepth: 8 },
    { codedWidth: 1440, codedHeight: 1080, bdmvFormat: 6 },
    { bdmvFormat: 6 },
    { dynamicRangeType: 2 },
  ]) {
    const value = fixture({ overrides: { ...hevcMain10Overrides, ...malformed } });
    const player = await playerFor(value);
    assert.throws(() => player.open(1), expectCode(BlurayPlayerErrorCode.moduleContract));
  }
});

test("accepts every progressive H.264 mode in the conventional BDMV matrix", async () => {
  for (const [codedWidth, codedHeight, numerator, denominator, bdmvFormat, bdmvRate] of [
    [1920, 1080, 24000, 1001, 6, 1], [1920, 1080, 24, 1, 6, 2],
    [1440, 1080, 24000, 1001, 6, 1], [1440, 1080, 24, 1, 6, 2],
    [1280, 720, 60000, 1001, 5, 7], [1280, 720, 50, 1, 5, 6],
    [1280, 720, 24000, 1001, 5, 1], [1280, 720, 24, 1, 5, 2],
  ]) {
    const value = fixture({ overrides: {
      codedWidth,
      codedHeight,
      bdmvFormat,
      bdmvRate,
      avgNumerator: numerator,
      avgDenominator: denominator,
      realNumerator: numerator * 2,
      realDenominator: denominator * 2,
    } });
    const player = await playerFor(value);
    const metadata = player.open(1);
    assert.equal(metadata.videoDecoderConfig.codedWidth, codedWidth);
    assert.equal(metadata.videoDecoderConfig.codedHeight, codedHeight);
  }
});

test("derives interlaced scan, aspect, and frame cadence from the BDMV descriptor", async () => {
  for (const [codedWidth, codedHeight, numerator, denominator, bdmvFormat, bdmvRate,
    bdmvAspect, videoScanMode, fieldOrder] of [
    [1920, 1080, 30000, 1001, 4, 4, 3, 3, 2],
    [1920, 1080, 25, 1, 4, 3, 3, 2, 0],
    [1440, 1080, 30000, 1001, 4, 4, 3, 3, 4],
    [1440, 1080, 25, 1, 4, 3, 3, 2, 5],
    [720, 480, 30000, 1001, 1, 4, 2, 2, 3],
    [720, 576, 25, 1, 2, 3, 3, 3, 2],
  ]) {
    const value = fixture({ overrides: {
      codedWidth,
      codedHeight,
      bdmvFormat,
      bdmvRate,
      bdmvAspect,
      videoScanMode,
      fieldOrder,
      // Exercise FFmpeg's permitted doubled field-cadence diagnostic on one
      // side while keeping BDMV's complete-frame cadence authoritative.
      avgNumerator: numerator,
      avgDenominator: denominator,
      realNumerator: numerator * 2,
      realDenominator: denominator,
    } });
    const player = await playerFor(value);
    const stream = player.open(1).videoStreamMetadata;
    assert.equal(stream.scanMode, "interlaced");
    assert.deepEqual(stream.displayAspectRatio, bdmvAspect === 2
      ? { numerator: 4, denominator: 3 }
      : { numerator: 16, denominator: 9 });
    assert.equal(stream.frameRateNumerator, numerator);
    assert.equal(stream.frameRateDenominator, denominator);
    assert.equal(stream.fieldOrder, ["unknown", "progressive", "tt", "bb", "tb", "bt"][fieldOrder]);
  }
});

test("rejects non-BDMV progressive raster and cadence combinations", async () => {
  for (const overrides of [
    { bdmvRate: 3, avgNumerator: 25, realNumerator: 25 },
    { codedWidth: 1280, codedHeight: 720, bdmvFormat: 5,
      bdmvRate: 3, avgNumerator: 25, realNumerator: 25 },
    { codedWidth: 720, codedHeight: 480, bdmvFormat: 1,
      bdmvRate: 2, videoScanMode: 2, avgNumerator: 24, realNumerator: 24 },
    { codedWidth: 1920, codedHeight: 1088 },
    { bdmvFormat: 4, videoScanMode: 1, bdmvRate: 4,
      avgNumerator: 30000, avgDenominator: 1001,
      realNumerator: 30000, realDenominator: 1001 },
    { bdmvFormat: 6, videoScanMode: 3 },
    { bdmvAspect: 2 },
  ]) {
    const value = fixture({ overrides });
    const player = await playerFor(value);
    assert.throws(() => player.open(1), expectCode(BlurayPlayerErrorCode.moduleContract));
  }
});

test("reports the selected codec, copies planar audio, and accepts both FFmpeg 5.1 layouts", async () => {
  for (const layoutLow of [0x60f, 0x3f]) {
    const value = fixture({ events: [{
      event: 2, channels: 6, samples: 3, layoutLow,
      pts: 54_000_000n, dts: 54_000_000n, frameDuration: 2880n,
    }] });
    for (let channel = 0; channel < 6; channel += 1) {
      value.module.HEAPF32.set([channel / 10, -channel / 10, 0], (4096 + channel * 4096) / 4);
    }
    const player = await playerFor(value);
    player.open(1);
    const audio = player.pump(8);
    assert.equal(audio.kind, "audio");
    assert.equal(audio.codec, "ac3");
    assert.equal(audio.channelLayoutMask, BigInt(layoutLow));
    assert.deepEqual(audio.planes.map(plane => [...plane]), Array.from(
      { length: 6 }, (_, channel) => [...Float32Array.of(channel / 10, -channel / 10, 0)],
    ));
    value.module.HEAPF32.fill(1);
    assert.equal(audio.planes[5][2], 0);
  }
});

test("maps every admitted Blu-ray audio decoder to a stable codec name", async () => {
  for (const [audioCodec, expected] of [
    [1, "pcm"], [2, "ac3"], [3, "eac3"], [4, "truehd"],
    [5, "mp1"], [6, "mp2"], [7, "dts"],
  ]) {
    const value = fixture({ events: [{ event: 2, audioCodec, channels: 2,
      samples: 1, layoutLow: 0x3 }] });
    value.module.HEAPF32[4096 / 4] = 0.25;
    value.module.HEAPF32[8192 / 4] = -0.25;
    const player = await playerFor(value);
    player.open(1);
    assert.equal(player.pump(8).codec, expected);
  }
});

test("validates seek/title lifecycle and closes idempotently", async () => {
  const value = fixture();
  const player = await playerFor(value);
  assert.throws(() => player.pump(1), expectCode(BlurayPlayerErrorCode.notOpen));
  player.open(1);
  assert.equal(player.seek(12.345).positionMilliseconds, 12345);
  assert.equal(player.selectTitle(3).currentTitle, 3);
  assert.throws(() => player.seek(121), expectCode(BlurayPlayerErrorCode.invalidArgument));
  assert.throws(() => player.selectTitle(4), expectCode(BlurayPlayerErrorCode.invalidArgument));
  player.close();
  player.close();
  assert.equal(value.state.closeCalls, 1);
  assert.throws(() => player.status(), expectCode(BlurayPlayerErrorCode.closed));
});

test("preserves libbluray's actual seek-before access-point position", async () => {
  const value = fixture({ overrides: { seekLandingMilliseconds: 11900 } });
  const player = await playerFor(value);
  player.open(1);
  const metadata = player.seek(12.345);
  assert.equal(metadata.positionMilliseconds, 11900);
  assert.equal(metadata.positionSeconds, 11.9);

  const invalid = fixture({ overrides: { seekLandingMilliseconds: 12346 } });
  const invalidPlayer = await playerFor(invalid);
  invalidPlayer.open(1);
  assert.throws(
    () => invalidPlayer.seek(12.345),
    expectCode(BlurayPlayerErrorCode.moduleContract),
    "a navigation layer must never claim to land after the requested time",
  );
});

test("accepts a post-seek open-GOP recovery AU without weakening open/title IDR gates", async () => {
  const sought = fixture({ events: [
    { event: 1, data: keyAU, keyFrame: 1 },
    { event: 1, data: openGOPRecoveryAU, keyFrame: 0, randomAccessKind: 2,
      pts: 59_400_000n, dts: 59_400_000n },
  ] });
  sought.module.HEAPU8.set(keyAU, 256);
  const soughtPlayer = await playerFor(sought);
  soughtPlayer.open(1);
  assert.equal(soughtPlayer.pump(8).keyFrame, true);
  soughtPlayer.seek(60);
  sought.module.HEAPU8.set(openGOPRecoveryAU, 256);
  const recovery = soughtPlayer.pump(8);
  assert.equal(recovery.kind, "video-chunk");
  assert.equal(recovery.keyFrame, false,
    "an open-GOP access point must not be mislabeled as an IDR/key chunk");
  assert.equal(recovery.randomAccessKind, "recovery-point-zero");
  assert.equal(recovery.randomAccessPoint, true);
  assert.deepEqual(recovery.data, openGOPRecoveryAU);

  const retitled = fixture({ events: [
    { event: 1, data: keyAU, keyFrame: 1 },
    { event: 1, data: deltaAU, keyFrame: 0 },
  ] });
  retitled.module.HEAPU8.set(keyAU, 256);
  const retitledPlayer = await playerFor(retitled);
  retitledPlayer.open(1);
  retitledPlayer.pump(8);
  retitledPlayer.selectTitle(2);
  retitled.module.HEAPU8.set(deltaAU, 256);
  assert.throws(
    () => retitledPlayer.pump(8),
    expectCode(BlurayPlayerErrorCode.moduleContract),
    "a title change must still require an IDR carrying SPS/PPS",
  );
});

test("moves a late H.264 access unit delimiter ahead of a leading SEI", async () => {
  // Sintel's opening IDR arrives as SEI, AUD, SPS, PPS, IDR; Chrome's WebCodecs
  // refuses it as a key frame unless the delimiter comes first.
  const leadingSEI = Uint8Array.of(0, 0, 0, 1, 0x06, 0x05, 0x01, 0xaa, 0x80);
  const delimiter = Uint8Array.of(0, 0, 0, 1, 0x09, 0x10);
  const lateAUD = Uint8Array.of(...leadingSEI, ...delimiter, ...keyAU);
  const value = fixture({ events: [{ event: 1, data: lateAUD, keyFrame: 1 }] });
  value.module.HEAPU8.set(lateAUD, 256);
  const player = await playerFor(value);
  player.open(1);
  const chunk = player.pump(8);
  assert.equal(chunk.keyFrame, true);
  assert.deepEqual(chunk.data, Uint8Array.of(...delimiter, ...leadingSEI, ...keyAU));

  const inOrder = Uint8Array.of(...delimiter, ...leadingSEI, ...keyAU);
  const ordered = fixture({ events: [{ event: 1, data: inOrder, keyFrame: 1 }] });
  ordered.module.HEAPU8.set(inOrder, 256);
  const orderedPlayer = await playerFor(ordered);
  orderedPlayer.open(1);
  assert.deepEqual(orderedPlayer.pump(8).data, inOrder);
});

test("fails closed when the native random-access classification or recovery SEI is invalid", async () => {
  const missingRecoverySEI = Uint8Array.of(
    0, 0, 1, 0x67, 0x64, 0x29,
    0, 0, 1, 0x68, 0x80,
    0, 0, 1, 0x41, 0x80,
  );
  const nonzeroClaimedAsZero = Uint8Array.of(
    0, 0, 1, 0x67, 0x64, 0x29,
    0, 0, 1, 0x68, 0x80,
    0, 0, 1, 0x06, 0x06, 0x01, 0x51, 0x80,
    0, 0, 1, 0x41, 0x80,
  );
  const truncatedRecoveryPayload = Uint8Array.of(
    0, 0, 1, 0x67, 0x64, 0x29,
    0, 0, 1, 0x68, 0x80,
    0, 0, 1, 0x06, 0x06, 0x02, 0xc4, 0x80,
    0, 0, 1, 0x41, 0x80,
  );
  const recoveryAfterVCL = Uint8Array.of(
    0, 0, 1, 0x67, 0x64, 0x29,
    0, 0, 1, 0x68, 0x80,
    0, 0, 1, 0x41, 0x80,
    0, 0, 1, 0x06, 0x06, 0x01, 0xc4, 0x80,
  );
  for (const event of [
    { data: missingRecoverySEI, keyFrame: 0, randomAccessKind: 2 },
    { data: nonzeroClaimedAsZero, keyFrame: 0, randomAccessKind: 2 },
    { data: truncatedRecoveryPayload, keyFrame: 0, randomAccessKind: 2 },
    { data: recoveryAfterVCL, keyFrame: 0, randomAccessKind: 2 },
    { data: openGOPRecoveryAU, keyFrame: 0, randomAccessKind: 0 },
    { data: openGOPRecoveryAU, keyFrame: 0, randomAccessKind: 3 },
    { data: keyAU, keyFrame: 1, randomAccessKind: 2 },
  ]) {
    const value = fixture({ events: [
      { event: 1, data: keyAU, keyFrame: 1 },
      { event: 1, ...event },
    ] });
    value.module.HEAPU8.set(keyAU, 256);
    const player = await playerFor(value);
    player.open(1);
    player.pump(8);
    player.seek(60);
    value.module.HEAPU8.set(event.data, 256);
    assert.throws(() => player.pump(8), expectCode(BlurayPlayerErrorCode.moduleContract));
  }
});

test("accepts a valid nonzero recovery SEI only as an ordinary delta AU", async () => {
  const value = fixture({ events: [
    { event: 1, data: keyAU, keyFrame: 1 },
    { event: 1, data: nonzeroRecoveryAU, keyFrame: 0, randomAccessKind: 0 },
  ] });
  value.module.HEAPU8.set(keyAU, 256);
  const player = await playerFor(value);
  player.open(1);
  player.pump(8);
  value.module.HEAPU8.set(nonzeroRecoveryAU, 256);
  const delta = player.pump(8);
  assert.equal(delta.keyFrame, false);
  assert.equal(delta.randomAccessKind, "none");
  assert.equal(delta.randomAccessPoint, false);
});

test("sector failure wins over a simultaneous native open diagnostic", async () => {
  const value = fixture();
  value.device.readBlocks = () => { throw new Error("sensitive /dev/sr2 path"); };
  value.module._laserweb_bluray_player_open = () => {
    const destination = new Uint8Array(2048);
    assert.equal(value.state.options.laserwebSectorReadBlocks(0, 1, destination), -1);
    value.state.error = 14;
    return -14;
  };
  const player = await playerFor(value);
  assert.throws(() => player.open(1), expectCode(BlurayPlayerErrorCode.sectorRead));
  assert.equal(value.state.closeCalls, 1);
});

test("maps protected and unsupported native opens without leaking native details", async () => {
  for (const [native, expected] of [
    [14, BlurayPlayerErrorCode.protectedOrUnsupported],
    [15, BlurayPlayerErrorCode.unsupportedCodec],
  ]) {
    const value = fixture();
    value.module._laserweb_bluray_player_open = () => {
      value.state.error = native;
      return -native;
    };
    const player = await playerFor(value);
    assert.throws(() => player.open(1), expectCode(expected));
  }
});

test("rejects malformed decoder metadata, access units, counters, and audio", async () => {
  for (const malformed of [
    { codedWidth: 1921 }, { codedHeight: 1079 }, { pixelFormat: 1 }, { bitDepth: 10 },
    { fieldOrder: -1 }, { fieldOrder: 6 }, { videoScanMode: 0 },
    { bdmvFormat: 3 }, { bdmvRate: 5 }, { bdmvAspect: 1 },
    { avgNumerator: 24000, avgDenominator: 1001, realNumerator: 30 },
  ]) {
    const value = fixture({ overrides: malformed });
    const player = await playerFor(value);
    assert.throws(() => player.open(1), expectCode(BlurayPlayerErrorCode.moduleContract));
  }

  for (const event of [
    { event: 1, data: deltaAU, keyFrame: 0 },
    { event: 1, data: Uint8Array.of(0, 0, 1, 0x65), keyFrame: 1 },
    { event: 1, data: keyAU, keyFrame: 1, videoPacketCount: 2 },
    { event: 2, channels: 6, layoutLow: 0x123 },
    { event: 2, channels: 2, layoutLow: 0x3, audioPointers: [4097, 8192] },
  ]) {
    const value = fixture({ events: [event] });
    value.module.HEAPU8.set(event.data ?? keyAU, 256);
    const player = await playerFor(value);
    player.open(1);
    assert.throws(() => player.pump(8), expectCode(BlurayPlayerErrorCode.moduleContract));
  }
});

test("sanitizes loader and module contract failures", async () => {
  const load = fixture();
  load.moduleFactory = async () => { throw new Error("sensitive loader URL"); };
  await assert.rejects(playerFor(load), expectCode(BlurayPlayerErrorCode.moduleLoad));

  const missing = fixture();
  delete missing.module._laserweb_bluray_player_frame_dts;
  await assert.rejects(playerFor(missing), expectCode(BlurayPlayerErrorCode.moduleContract));
  assert.equal(missing.state.closeCalls, 1);

  for (const options of [null, {}, { moduleFactory() {}, device: {} }]) {
    await assert.rejects(createBlurayPlayer(options), expectCode(BlurayPlayerErrorCode.invalidArgument));
  }
});

test("the synchronous sector bridge copies then wipes private SectorDevice results", async () => {
  const value = fixture();
  const player = await playerFor(value);
  const destination = new Uint8Array(2048);
  assert.equal(value.state.options.laserwebSectorReadBlocks(3, 1, destination), 1);
  assert(destination.every(byte => byte === 0x5a));
  assert(value.state.sectorSources[0].every(byte => byte === 0));
  player.close();
});
