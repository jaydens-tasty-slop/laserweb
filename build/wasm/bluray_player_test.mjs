import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";


const [modulePath, wasmPath, fixturePath, modeName = "progressive"] =
  process.argv.slice(2);
if (!modulePath || !wasmPath || !fixturePath) {
  throw new Error(
    "usage: node bluray_player_test.mjs MODULE.mjs MODULE.wasm FIXTURE.iso " +
      "[progressive|interlaced|uhd-hevc]",
  );
}
const modes = Object.freeze({
  progressive: Object.freeze({
    durationMs: 1000,
    videoPackets: 24,
    audioFrames: 32,
    frameDuration: 3750n,
    scanMode: 1,
    fieldOrder: 1,
    bdmvFormat: 6,
    bdmvRate: 2,
    rateNumerator: 24,
    rateDenominator: 1,
    codec: "h264",
    codecID: 1,
    tierFlag: 0,
    profileIDC: 100,
    levelIDC: 41,
    codedWidth: 1920,
    codedHeight: 1080,
    pixelFormat: 0,
    bitDepth: 8,
    untimestampedVideoPackets: 0,
  }),
  interlaced: Object.freeze({
    durationMs: 1001,
    videoPackets: 30,
    audioFrames: 32,
    frameDuration: 3003n,
    scanMode: 3,
    fieldOrder: 2,
    bdmvFormat: 4,
    bdmvRate: 4,
    rateNumerator: 30000,
    rateDenominator: 1001,
    codec: "h264",
    codecID: 1,
    tierFlag: 0,
    profileIDC: 100,
    levelIDC: 41,
    codedWidth: 1920,
    codedHeight: 1080,
    pixelFormat: 0,
    bitDepth: 8,
    untimestampedVideoPackets: 0,
  }),
  "uhd-hevc": Object.freeze({
    durationMs: 1000,
    videoPackets: 24,
    audioFrames: 32,
    frameDuration: 3750n,
    scanMode: 1,
    fieldOrder: 1,
    bdmvFormat: 8,
    bdmvRate: 2,
    rateNumerator: 24,
    rateDenominator: 1,
    codec: "hevc",
    codecID: 2,
    tierFlag: 1,
    profileIDC: 2,
    levelIDC: 153,
    codedWidth: 3840,
    codedHeight: 2160,
    pixelFormat: 1,
    bitDepth: 10,
    untimestampedVideoPackets: 1,
  }),
});
const mode = modes[modeName];
if (!mode) throw new Error(`unknown Blu-ray fixture mode: ${modeName}`);
await Promise.all([access(modulePath), access(wasmPath), access(fixturePath)]);
if (!modulePath.endsWith(".mjs") ||
    resolve(modulePath.slice(0, -4) + ".wasm") !== resolve(wasmPath)) {
  throw new Error("generated Blu-ray player .mjs/.wasm pair must be adjacent");
}

const blockSize = 2048;
const fixture = await readFile(fixturePath);
assert.equal(fixture.byteLength, 896 * blockSize);
const fixtureBlocks = fixture.byteLength / blockSize;
let readCalls = 0;
let blocksRead = 0;
const readRanges = [];
const bridgeErrors = [];

const { default: createModule } = await import(pathToFileURL(modulePath).href);
const module = await createModule({
  laserwebSectorBridgeError(code) {
    bridgeErrors.push(code);
  },
  laserwebSectorReadBlocks(lba, blockCount, destination) {
    assert(Number.isInteger(lba) && lba >= 0);
    assert(Number.isInteger(blockCount) && blockCount > 0 && blockCount <= 64);
    assert(lba < fixtureBlocks && blockCount <= fixtureBlocks - lba);
    assert.equal(destination.byteLength, blockCount * blockSize);
    readCalls += 1;
    blocksRead += blockCount;
    if (readRanges.length < 32 ||
        (readCalls > 4090 && readRanges.length < 40)) {
      readRanges.push(`${lba}+${blockCount}`);
    }
    assert(readCalls <= 4096, "Blu-ray player exceeded callback call budget");
    assert(blocksRead <= 65536, "Blu-ray player exceeded callback block budget");
    destination.set(fixture.subarray(
      lba * blockSize,
      (lba + blockCount) * blockSize,
    ));
    return blockCount;
  },
});

assert(module.HEAPU8 instanceof Uint8Array);
assert(module.HEAPF32 instanceof Float32Array);
assert.equal(module.HEAPU8.buffer, module.HEAPF32.buffer);

function annexBNals(packet) {
  const starts = [];
  for (let index = 0; index + 3 < packet.length; index += 1) {
    if (packet[index] !== 0 || packet[index + 1] !== 0) continue;
    if (packet[index + 2] === 1) {
      starts.push({ prefix: index, payload: index + 3 });
      index += 2;
      continue;
    }
    if (index + 4 < packet.length && packet[index + 2] === 0 &&
        packet[index + 3] === 1) {
      starts.push({ prefix: index, payload: index + 4 });
      index += 3;
    }
  }
  return starts.map((start, index) => {
    let end = index + 1 < starts.length ? starts[index + 1].prefix : packet.length;
    while (end > start.payload && packet[end - 1] === 0) end -= 1;
    assert(end > start.payload, "empty Annex-B NAL unit");
    return packet.subarray(start.payload, end);
  });
}

function rbsp(nal, headerBytes = 1) {
  const bytes = [];
  let zeroes = 0;
  for (const byte of nal.subarray(headerBytes)) {
    if (zeroes >= 2 && byte === 3) {
      zeroes = 0;
      continue;
    }
    bytes.push(byte);
    zeroes = byte === 0 ? zeroes + 1 : 0;
  }
  return Uint8Array.from(bytes);
}

function nalType(nal) {
  return mode.codec === "hevc" ? (nal[0] >> 1) & 0x3f : nal[0] & 0x1f;
}

function isVCLType(type) {
  return mode.codec === "hevc" ? type <= 31 : type >= 1 && type <= 5;
}

function isRandomAccessType(type) {
  return mode.codec === "hevc" ? type >= 16 && type <= 21 : type === 5;
}

function isFirstPictureSlice(nal) {
  if (mode.codec === "hevc") {
    const bytes = rbsp(nal, 2);
    return bytes.length > 0 && (bytes[0] & 0x80) !== 0;
  }
  return firstMbInSlice(nal) === 0;
}

function firstMbInSlice(nal) {
  const bytes = rbsp(nal);
  let bit = 0;
  let leadingZeroBits = 0;
  const readBit = () => {
    assert(bit < bytes.length * 8, "truncated slice header");
    const value = (bytes[bit >> 3] >> (7 - (bit & 7))) & 1;
    bit += 1;
    return value;
  };
  while (readBit() === 0) {
    leadingZeroBits += 1;
    assert(leadingZeroBits < 32, "invalid Exp-Golomb prefix");
  }
  let suffix = 0;
  for (let index = 0; index < leadingZeroBits; index += 1) {
    suffix = suffix * 2 + readBit();
  }
  return (2 ** leadingZeroBits) - 1 + suffix;
}

function inspectVideoEvent(expectStartupKey) {
  const size = module._laserweb_bluray_player_video_packet_size();
  const pointer = module._laserweb_bluray_player_video_packet_pointer();
  const key = module._laserweb_bluray_player_video_packet_keyframe();
  const randomAccessKind =
    module._laserweb_bluray_player_video_packet_random_access_kind();
  assert(size > 0 && size <= 4 * 1024 * 1024);
  assert(pointer > 0 && pointer <= module.HEAPU8.byteLength - size);
  assert(key === 0 || key === 1);
  assert(randomAccessKind >= 0 && randomAccessKind <= 4);
  if (expectStartupKey) {
    assert.equal(key, 1);
    assert.equal(randomAccessKind, 1);
  }
  const packet = Uint8Array.from(module.HEAPU8.subarray(pointer, pointer + size));
  const nals = annexBNals(packet);
  const types = nals.map(nalType);
  const vcl = nals.filter(nal => isVCLType(nalType(nal)));
  assert(vcl.length >= 1, "video event contains no coded slice");
  assert.equal(
    vcl.filter(isFirstPictureSlice).length,
    1,
    "video event is not exactly one primary coded picture/access unit",
  );
  assert.equal(
    types.filter(type => type === (mode.codec === "hevc" ? 35 : 9)).length,
    1,
    "fixture parser output must contain exactly one access-unit delimiter",
  );
  const firstVcl = types.findIndex(isVCLType);
  if (key) {
    const parameterTypes = mode.codec === "hevc" ? [32, 33, 34] : [7, 8];
    const parameterIndices = parameterTypes.map(type => types.indexOf(type));
    assert(parameterIndices.every(index => index >= 0 && index < firstVcl),
      "key AU must carry parameter sets before its first VCL NAL");
    assert(types.some(type => isRandomAccessType(type)),
      "key AU must carry a codec random-access picture");
    assert(mode.codec === "hevc"
      ? [1, 3, 4].includes(randomAccessKind)
      : [1, 2].includes(randomAccessKind));
  } else {
    assert.equal(types.some(isRandomAccessType), false,
      "random-access event must be marked key");
    assert.equal(randomAccessKind, 0,
      "ordinary coded picture must not claim a random-access kind");
  }
  const pts = module._laserweb_bluray_player_frame_pts();
  const dts = module._laserweb_bluray_player_frame_dts();
  const noTimestamp = -(1n << 63n);
  assert.equal(typeof pts, "bigint");
  assert.equal(typeof dts, "bigint");
  assert(pts === noTimestamp || pts > -9_000_000_000_000_000_000n);
  assert(dts === noTimestamp || dts > -9_000_000_000_000_000_000n);
  if (pts === noTimestamp) assert.equal(dts, noTimestamp);
  assert(module._laserweb_bluray_player_frame_duration() > 0n);
  assert.equal(module._laserweb_bluray_player_time_base_num(), 1);
  assert.equal(module._laserweb_bluray_player_time_base_den(), 90000);
  return { key, randomAccessKind, packet, pts, dts };
}

function inspectAudioEvent() {
  assert.equal(module._laserweb_bluray_player_audio_format(), 8);
  assert.equal(module._laserweb_bluray_player_audio_channels(), 6);
  assert.equal(module._laserweb_bluray_player_audio_sample_rate(), 48000);
  assert.equal(module._laserweb_bluray_player_audio_samples(), 1536);
  assert.equal(module._laserweb_bluray_player_audio_channel_layout_mask_low(), 0x60f);
  assert.equal(module._laserweb_bluray_player_audio_channel_layout_mask_high(), 0);
  for (let channel = 0; channel < 6; channel += 1) {
    const pointer = module._laserweb_bluray_player_audio_plane_pointer(channel);
    assert(pointer > 0 && pointer % 4 === 0);
    const start = pointer / 4;
    const samples = module.HEAPF32.subarray(start, start + 1536);
    assert.equal(samples.length, 1536);
    assert(samples.every(Number.isFinite));
    const peak = samples.reduce(
      (maximum, sample) => Math.max(maximum, Math.abs(sample)),
      0,
    );
    assert(peak <= 1e-4, `unexpected channel ${channel} silence peak ${peak}`);
  }
  assert.equal(typeof module._laserweb_bluray_player_frame_pts(), "bigint");
  assert.equal(typeof module._laserweb_bluray_player_frame_dts(), "bigint");
  assert(module._laserweb_bluray_player_frame_duration() > 0n);
  assert.equal(module._laserweb_bluray_player_time_base_num(), 1);
  assert.equal(module._laserweb_bluray_player_time_base_den(), 90000);
}

function pumpUntilVideo(expectStartupKey) {
  for (let calls = 0; calls < 512; calls += 1) {
    const event = module._laserweb_bluray_player_pump(8);
    if (event === 0) continue;
    if (event === 1) return inspectVideoEvent(expectStartupKey);
    if (event === 2) {
      inspectAudioEvent();
      continue;
    }
    assert.fail(`unexpected event before video: ${event}`);
  }
  assert.fail("no video event within pump budget");
}

function pumpUntilKeyVideoAndAudioAfterSeek() {
  let sawKeyVideo = false;
  let sawAudio = false;
  for (let calls = 0; calls < 512; calls += 1) {
    const event = module._laserweb_bluray_player_pump(8);
    if (event === 0) continue;
    if (event === 1) {
      inspectVideoEvent(!sawKeyVideo);
      sawKeyVideo = true;
    } else if (event === 2) {
      inspectAudioEvent();
      sawAudio = true;
    } else {
      assert.fail(`unexpected event during post-seek recovery: ${event}`);
    }
    if (sawKeyVideo && sawAudio) return;
  }
  assert.fail("midpoint seek did not recover keyframe video and audio within pump budget");
}

assert.equal(module._laserweb_bluray_player_open(0), -2);
assert.equal(module._laserweb_bluray_player_error_code(), 2);
module._laserweb_bluray_player_close();
assert.equal(module._laserweb_bluray_player_open(2), -2);
assert.equal(module._laserweb_bluray_player_error_code(), 2);
module._laserweb_bluray_player_close();

let openResult;
try {
  openResult = module._laserweb_bluray_player_open(1);
} catch (error) {
  console.error(
    `open trapped at native diagnostic stage ${module._laserweb_bluray_player_diagnostic_stage()} ` +
      `after ${readCalls} reads/${blocksRead} blocks: ${readRanges.join(",")}`,
  );
  throw error;
}
assert.equal(
  openResult,
  0,
  `open failed at native diagnostic stage ${module._laserweb_bluray_player_diagnostic_stage()} ` +
    `after ${readCalls} reads/${blocksRead} blocks: ${readRanges.join(",")}`,
);
assert.equal(module._laserweb_bluray_player_error_code(), 0);
assert.equal(module._laserweb_bluray_player_title_count(), 1);
assert.equal(module._laserweb_bluray_player_current_title(), 1);
assert.equal(module._laserweb_bluray_player_position_ms(), 0);
assert.equal(module._laserweb_bluray_player_seekable(), 1);
const duration = module._laserweb_bluray_player_duration_ms();
assert.equal(duration, mode.durationMs);
assert.equal(module._laserweb_bluray_player_video_codec(), mode.codecID);
assert.equal(module._laserweb_bluray_player_audio_codec(), 2);
assert.equal(module._laserweb_bluray_player_video_codec_profile_space(), 0);
assert.equal(module._laserweb_bluray_player_video_codec_tier_flag(), mode.tierFlag);
assert.equal(
  module._laserweb_bluray_player_video_codec_profile_idc(),
  mode.profileIDC,
);
assert.equal(module._laserweb_bluray_player_video_codec_compatibility_byte(), 0);
const compatibilityFlags =
  module._laserweb_bluray_player_video_codec_compatibility_flags();
assert(Number.isInteger(compatibilityFlags) && compatibilityFlags >= 0);
const constraintIndicatorFlags = Array.from(
  { length: 6 },
  (_, index) =>
    module._laserweb_bluray_player_video_codec_constraint_indicator_byte(index),
);
assert(constraintIndicatorFlags.every(value =>
  Number.isInteger(value) && value >= 0 && value <= 0xff));
if (mode.codec === "h264") {
  assert.equal(compatibilityFlags, 0);
  assert.deepEqual(constraintIndicatorFlags, [0, 0, 0, 0, 0, 0]);
} else {
  assert.notEqual(compatibilityFlags, 0);
  assert.notEqual(constraintIndicatorFlags[0], 0);
}
assert.equal(
  module._laserweb_bluray_player_video_codec_level_idc(),
  mode.levelIDC,
);
assert.equal(module._laserweb_bluray_player_video_coded_width(), mode.codedWidth);
assert.equal(module._laserweb_bluray_player_video_coded_height(), mode.codedHeight);
assert.equal(module._laserweb_bluray_player_video_pixel_format(), mode.pixelFormat);
assert.equal(module._laserweb_bluray_player_video_bit_depth(), mode.bitDepth);
assert.equal(module._laserweb_bluray_player_video_scan_mode(), mode.scanMode);
assert.equal(module._laserweb_bluray_player_video_field_order(), mode.fieldOrder);
assert.equal(module._laserweb_bluray_player_video_bdmv_format(), mode.bdmvFormat);
assert.equal(module._laserweb_bluray_player_video_bdmv_rate(), mode.bdmvRate);
assert.equal(module._laserweb_bluray_player_video_bdmv_aspect(), 3);
assert.equal(module._laserweb_bluray_player_video_dynamic_range_type(), 0);
assert(Number.isInteger(module._laserweb_bluray_player_video_color_space()));
assert([0, 1].includes(module._laserweb_bluray_player_video_cr_flag()));
assert([0, 1].includes(module._laserweb_bluray_player_video_hdr_plus_flag()));
assert.equal(
  module._laserweb_bluray_player_video_avg_frame_rate_num(),
  mode.rateNumerator,
);
assert.equal(
  module._laserweb_bluray_player_video_avg_frame_rate_den(),
  mode.rateDenominator,
);
assert.equal(
  module._laserweb_bluray_player_video_r_frame_rate_num(),
  mode.rateNumerator,
);
assert.equal(
  module._laserweb_bluray_player_video_r_frame_rate_den(),
  mode.rateDenominator,
);
assert.equal(module._laserweb_bluray_player_audio_stream_channels(), 6);
assert.equal(module._laserweb_bluray_player_audio_stream_sample_rate(), 48000);
assert(module._laserweb_bluray_player_audio_bitrate() > 0);

pumpUntilVideo(true);
assert.equal(module._laserweb_bluray_player_seek(Math.floor(duration / 2)), 0);
assert(module._laserweb_bluray_player_position_ms() <= Math.floor(duration / 2),
  "seek must report its real seek-before navigation access point");
pumpUntilKeyVideoAndAudioAfterSeek();
assert.equal(module._laserweb_bluray_player_seek(duration), 0);
assert.equal(module._laserweb_bluray_player_pump(1), 3);

assert.equal(module._laserweb_bluray_player_select_title(1), 0);
let videoPackets = 0;
let audioFrames = 0;
let reachedEOF = false;
const videoPTS = [];
const videoDTS = [];
for (let calls = 0; calls < 4096; calls += 1) {
  const event = module._laserweb_bluray_player_pump(8);
  if (event === 0) continue;
  if (event === 1) {
    const inspected = inspectVideoEvent(videoPackets === 0);
    videoPTS.push(inspected.pts);
    videoDTS.push(inspected.dts);
    assert.equal(
      module._laserweb_bluray_player_frame_duration(),
      mode.frameDuration,
    );
    videoPackets += 1;
    assert.equal(module._laserweb_bluray_player_video_packet_count(), videoPackets);
    continue;
  }
  if (event === 2) {
    inspectAudioEvent();
    audioFrames += 1;
    assert.equal(module._laserweb_bluray_player_audio_frame_count(), audioFrames);
    continue;
  }
  if (event === 3) {
    reachedEOF = true;
    break;
  }
  assert.fail(`unexpected Blu-ray player event ${event}`);
}
assert(reachedEOF, "Blu-ray player did not reach EOF within pump budget");
assert.equal(videoPackets, mode.videoPackets);
assert.equal(audioFrames, mode.audioFrames);
const noTimestamp = -(1n << 63n);
const timedVideoPTS = videoPTS.filter(value => value !== noTimestamp);
const timedVideoDTS = videoDTS.filter(value => value !== noTimestamp);
assert.equal(videoPTS.length - timedVideoPTS.length, mode.untimestampedVideoPackets);
assert.equal(videoDTS.length - timedVideoDTS.length, mode.untimestampedVideoPackets);
assert(timedVideoDTS.every((value, index) =>
  index === 0 || value > timedVideoDTS[index - 1]),
  `${mode.codec.toUpperCase()} packets must be emitted in strictly increasing decode time`);
assert(timedVideoPTS.some((value, index) => index > 0 && value < timedVideoPTS[index - 1]),
  "B-frame fixture must retain non-monotonic presentation timestamps");
assert.equal(new Set(timedVideoPTS.map(value => value.toString())).size, timedVideoPTS.length,
  "every fixture picture must retain a unique presentation timestamp");
const presentationPTS = [...timedVideoPTS].sort((left, right) => left < right ? -1 : 1);
const presentationGaps = presentationPTS.slice(1).map(
  (value, index) => value - presentationPTS[index],
);
assert(presentationGaps.every(value =>
  value === mode.frameDuration ||
    (mode.untimestampedVideoPackets === 1 && value === 2n * mode.frameDuration)),
"fixture presentation timestamps must retain authored cadence apart from the known terminal parser omission");
assert.equal(
  presentationGaps.filter(value => value === 2n * mode.frameDuration).length,
  mode.untimestampedVideoPackets,
);
assert.equal(module._laserweb_bluray_player_error_code(), 0);
assert.deepEqual(bridgeErrors, []);
assert(readCalls > 0);

module._laserweb_bluray_player_close();
module._laserweb_bluray_player_close();
assert.equal(module._laserweb_bluray_player_video_packet_count(), 0);
assert.equal(module._laserweb_bluray_player_audio_frame_count(), 0);
assert.equal(module._laserweb_bluray_player_audio_codec(), 0);
assert.equal(module._laserweb_bluray_player_title_count(), 0);
assert.equal(module._laserweb_bluray_player_seekable(), 0);
assert.equal(module._laserweb_bluray_player_video_codec(), 0);
assert.equal(module._laserweb_bluray_player_video_scan_mode(), 0);
assert.equal(module._laserweb_bluray_player_video_bdmv_format(), 0);
assert.equal(module._laserweb_bluray_player_video_bdmv_rate(), 0);
assert.equal(module._laserweb_bluray_player_video_bdmv_aspect(), 0);
assert.equal(module._laserweb_bluray_player_error_code(), 0);

console.log(
  `clear ${modeName} Blu-ray fixture -> libbluray title -> ` +
  `MPEG-TS/${mode.codec.toUpperCase()} AU + AC-3 PCM passed: ` +
  `${videoPackets} video/${audioFrames} audio, ${readCalls} reads/${blocksRead} blocks`,
);
