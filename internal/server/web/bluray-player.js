"use strict";

import { createSectorReadBlocksHook } from "./wasm-sector-bridge.js";
import {
  BlurayScanMode,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
} from "./bluray-video-mode.js";

const minimumInt64 = -(1n << 63n);
const maximumInt64 = (1n << 63n) - 1n;
const maximumFrameCount = 0x7fffffff;
const maximumTitleCount = 99;
const maximumDurationMilliseconds = 24 * 60 * 60 * 1000;
const maximumVideoPacketBytes = 4 * 1024 * 1024;
const maximumAudioChannels = 8;
const maximumAudioSamples = 16384;
const minimumAudioRate = 8000;
const maximumAudioRate = 192000;
const maximumCodedWidth = 3840;
const maximumCodedHeight = 2160;
const maximumWasmHeapBytes = 192 * 1024 * 1024;
const videoCodecs = Object.freeze({
  1: "h264",
  2: "hevc",
  3: "vc1",
  4: "mpeg2video",
  5: "mpeg1video",
});
const audioCodecs = Object.freeze({
  1: "pcm",
  2: "ac3",
  3: "eac3",
  4: "truehd",
  5: "mp1",
  6: "mp2",
  7: "dts",
});
const pixelFormats = Object.freeze({ 0: "yuv420p", 1: "yuv420p10le" });

// Stable native values copied from libbluray's public BDMV descriptor ABI.
// Keep these local so the browser boundary validates the native values instead
// of trusting a convenient FFmpeg interpretation of the same stream.
const bdmvFormats = Object.freeze({
  1: Object.freeze({ widths: Object.freeze([720]), height: 480, scanMode: BlurayScanMode.interlaced }),
  2: Object.freeze({ widths: Object.freeze([720]), height: 576, scanMode: BlurayScanMode.interlaced }),
  4: Object.freeze({ widths: Object.freeze([1440, 1920]), height: 1080, scanMode: BlurayScanMode.interlaced }),
  5: Object.freeze({ widths: Object.freeze([1280]), height: 720, scanMode: BlurayScanMode.progressive }),
  6: Object.freeze({ widths: Object.freeze([1440, 1920]), height: 1080, scanMode: BlurayScanMode.progressive }),
  8: Object.freeze({ widths: Object.freeze([3840]), height: 2160, scanMode: BlurayScanMode.progressive }),
});
const bdmvRates = Object.freeze({
  1: Object.freeze({ numerator: 24000, denominator: 1001 }),
  2: Object.freeze({ numerator: 24, denominator: 1 }),
  3: Object.freeze({ numerator: 25, denominator: 1 }),
  4: Object.freeze({ numerator: 30000, denominator: 1001 }),
  6: Object.freeze({ numerator: 50, denominator: 1 }),
  7: Object.freeze({ numerator: 60000, denominator: 1001 }),
});
const bdmvAspects = Object.freeze({
  2: Object.freeze({ numerator: 4, denominator: 3 }),
  3: Object.freeze({ numerator: 16, denominator: 9 }),
});
// FFmpeg AVFieldOrder is diagnostic here. BDMV format plus SPS coding is the
// authoritative progressive/interlaced contract; field dominance may be
// unknown even for a valid interlaced stream.
const fieldOrders = Object.freeze(["unknown", "progressive", "tt", "bb", "tb", "bt"]);

const nativeExports = Object.freeze({
  open: "_laserweb_bluray_player_open",
  pump: "_laserweb_bluray_player_pump",
  seek: "_laserweb_bluray_player_seek",
  selectTitle: "_laserweb_bluray_player_select_title",
  close: "_laserweb_bluray_player_close",
  errorCode: "_laserweb_bluray_player_error_code",
  videoPacketCount: "_laserweb_bluray_player_video_packet_count",
  audioFrameCount: "_laserweb_bluray_player_audio_frame_count",
  audioCodec: "_laserweb_bluray_player_audio_codec",
  titleCount: "_laserweb_bluray_player_title_count",
  currentTitle: "_laserweb_bluray_player_current_title",
  durationMilliseconds: "_laserweb_bluray_player_duration_ms",
  positionMilliseconds: "_laserweb_bluray_player_position_ms",
  seekable: "_laserweb_bluray_player_seekable",
  videoCodec: "_laserweb_bluray_player_video_codec",
  videoCodecProfileSpace: "_laserweb_bluray_player_video_codec_profile_space",
  videoCodecTierFlag: "_laserweb_bluray_player_video_codec_tier_flag",
  videoPacketPointer: "_laserweb_bluray_player_video_packet_pointer",
  videoPacketSize: "_laserweb_bluray_player_video_packet_size",
  videoPacketKeyframe: "_laserweb_bluray_player_video_packet_keyframe",
  videoPacketRandomAccessKind: "_laserweb_bluray_player_video_packet_random_access_kind",
  videoCodecProfile: "_laserweb_bluray_player_video_codec_profile_idc",
  videoCodecCompatibility: "_laserweb_bluray_player_video_codec_compatibility_byte",
  videoCodecCompatibilityFlags: "_laserweb_bluray_player_video_codec_compatibility_flags",
  videoCodecConstraintIndicatorByte:
    "_laserweb_bluray_player_video_codec_constraint_indicator_byte",
  videoCodecLevel: "_laserweb_bluray_player_video_codec_level_idc",
  videoCodedWidth: "_laserweb_bluray_player_video_coded_width",
  videoCodedHeight: "_laserweb_bluray_player_video_coded_height",
  videoPixelFormat: "_laserweb_bluray_player_video_pixel_format",
  videoBitDepth: "_laserweb_bluray_player_video_bit_depth",
  videoScanMode: "_laserweb_bluray_player_video_scan_mode",
  videoFieldOrder: "_laserweb_bluray_player_video_field_order",
  videoBDMVFormat: "_laserweb_bluray_player_video_bdmv_format",
  videoBDMVRate: "_laserweb_bluray_player_video_bdmv_rate",
  videoBDMVAspect: "_laserweb_bluray_player_video_bdmv_aspect",
  videoDynamicRangeType: "_laserweb_bluray_player_video_dynamic_range_type",
  videoColorSpace: "_laserweb_bluray_player_video_color_space",
  videoCRFlag: "_laserweb_bluray_player_video_cr_flag",
  videoHDRPlusFlag: "_laserweb_bluray_player_video_hdr_plus_flag",
  videoAverageFrameRateNumerator: "_laserweb_bluray_player_video_avg_frame_rate_num",
  videoAverageFrameRateDenominator: "_laserweb_bluray_player_video_avg_frame_rate_den",
  videoRealFrameRateNumerator: "_laserweb_bluray_player_video_r_frame_rate_num",
  videoRealFrameRateDenominator: "_laserweb_bluray_player_video_r_frame_rate_den",
  audioChannels: "_laserweb_bluray_player_audio_channels",
  audioSampleRate: "_laserweb_bluray_player_audio_sample_rate",
  audioFormat: "_laserweb_bluray_player_audio_format",
  audioSamples: "_laserweb_bluray_player_audio_samples",
  audioPlanePointer: "_laserweb_bluray_player_audio_plane_pointer",
  audioChannelLayoutLow: "_laserweb_bluray_player_audio_channel_layout_mask_low",
  audioChannelLayoutHigh: "_laserweb_bluray_player_audio_channel_layout_mask_high",
  framePTS: "_laserweb_bluray_player_frame_pts",
  frameDTS: "_laserweb_bluray_player_frame_dts",
  frameDuration: "_laserweb_bluray_player_frame_duration",
  timeBaseNumerator: "_laserweb_bluray_player_time_base_num",
  timeBaseDenominator: "_laserweb_bluray_player_time_base_den",
});

export const BlurayPlayerErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  moduleLoad: "module_load_failed",
  moduleContract: "module_contract_error",
  notOpen: "not_open",
  closed: "closed",
  open: "open_failed",
  playerState: "player_state_error",
  decoderComponent: "decoder_component_missing",
  decoderOption: "decoder_option_error",
  unsupportedStream: "unsupported_stream",
  encryptedStream: "encrypted_stream",
  encryptedUnits: "encrypted_units",
  decoderSetup: "decoder_setup_failed",
  decoderMemory: "decoder_memory_failed",
  pump: "pump_failed",
  seek: "seek_failed",
  titleSelection: "title_selection_failed",
  sectorRead: "sector_read_failed",
  protectedOrUnsupported: "disc_protected_or_unknown",
  unsupportedCodec: "bluray_unsupported_codec",
});

const publicMessages = Object.freeze({
  [BlurayPlayerErrorCode.invalidArgument]: "The Blu-ray player argument is invalid",
  [BlurayPlayerErrorCode.moduleLoad]: "The Blu-ray player could not be loaded",
  [BlurayPlayerErrorCode.moduleContract]: "The Blu-ray player returned invalid data",
  [BlurayPlayerErrorCode.notOpen]: "The Blu-ray player is not open",
  [BlurayPlayerErrorCode.closed]: "The Blu-ray player is closed",
  [BlurayPlayerErrorCode.open]: "The Blu-ray title could not be opened",
  [BlurayPlayerErrorCode.playerState]: "The Blu-ray player entered an invalid state",
  [BlurayPlayerErrorCode.decoderComponent]: "A required Blu-ray component is unavailable",
  [BlurayPlayerErrorCode.decoderOption]: "The Blu-ray demuxer rejected its fixed options",
  [BlurayPlayerErrorCode.unsupportedStream]: "The Blu-ray title streams are unsupported",
  [BlurayPlayerErrorCode.encryptedStream]: "libbluray: Stream seems to be encrypted",
  [BlurayPlayerErrorCode.encryptedUnits]: "The title's stream data is encrypted",
  [BlurayPlayerErrorCode.decoderSetup]: "The Blu-ray audio decoder could not be initialized",
  [BlurayPlayerErrorCode.decoderMemory]: "The Blu-ray player could not allocate bounded memory",
  [BlurayPlayerErrorCode.pump]: "The Blu-ray player could not continue",
  [BlurayPlayerErrorCode.seek]: "The Blu-ray title could not seek to that position",
  [BlurayPlayerErrorCode.titleSelection]: "The selected Blu-ray title could not be opened",
  [BlurayPlayerErrorCode.sectorRead]: "The Blu-ray drive could not provide media data",
  [BlurayPlayerErrorCode.protectedOrUnsupported]: "The Blu-ray is protected or unsupported",
  [BlurayPlayerErrorCode.unsupportedCodec]: "The Blu-ray uses an unsupported codec",
});

const nativeOpenErrors = Object.freeze({
  1: BlurayPlayerErrorCode.playerState,
  2: BlurayPlayerErrorCode.invalidArgument,
  3: BlurayPlayerErrorCode.decoderComponent,
  4: BlurayPlayerErrorCode.open,
  5: BlurayPlayerErrorCode.decoderOption,
  6: BlurayPlayerErrorCode.unsupportedStream,
  7: BlurayPlayerErrorCode.decoderSetup,
  8: BlurayPlayerErrorCode.decoderMemory,
  14: BlurayPlayerErrorCode.protectedOrUnsupported,
  15: BlurayPlayerErrorCode.unsupportedCodec,
});

export class BlurayPlayerError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(publicMessages, code)
      ? code : BlurayPlayerErrorCode.moduleContract;
    super(publicMessages[safe]);
    this.name = "BlurayPlayerError";
    this.code = safe;
  }
}

class ContractViolation extends Error {}

function contract(value) {
  if (!value) throw new ContractViolation();
}

function requireInteger(value, minimum, maximum) {
  contract(Number.isInteger(value) && value >= minimum && value <= maximum);
  return value;
}

function requireInt64(value, { nonnegative = false, allowNoTimestamp = false } = {}) {
  contract(typeof value === "bigint" && value >= minimumInt64 && value <= maximumInt64);
  if (nonnegative) contract(value >= 0n);
  if (!allowNoTimestamp) contract(value !== minimumInt64);
  return value;
}

function bindNativeAPI(module) {
  const api = {};
  for (const [name, symbol] of Object.entries(nativeExports)) {
    let implementation;
    try { implementation = module[symbol]; } catch (_) { throw new ContractViolation(); }
    contract(typeof implementation === "function");
    api[name] = implementation.bind(module);
  }
  return Object.freeze(api);
}

function heapViews(module) {
  let bytes;
  let floats;
  try {
    bytes = module.HEAPU8;
    floats = module.HEAPF32;
  } catch (_) {
    throw new ContractViolation();
  }
  contract(bytes instanceof Uint8Array && floats instanceof Float32Array);
  contract(bytes.byteOffset === 0 && floats.byteOffset === 0);
  contract(bytes.buffer instanceof ArrayBuffer && bytes.buffer === floats.buffer);
  contract(bytes.byteLength === bytes.buffer.byteLength && floats.byteLength === bytes.byteLength);
  contract(bytes.byteLength <= maximumWasmHeapBytes);
  return { bytes, floats };
}

function copyHeapBytes(heap, pointer, length) {
  requireInteger(pointer, 1, 0xffffffff);
  requireInteger(length, 1, maximumVideoPacketBytes);
  contract(pointer <= heap.byteLength - length);
  const copy = new Uint8Array(length);
  copy.set(heap.subarray(pointer, pointer + length));
  return copy;
}

function nextStartCode(data, offset) {
  // Most encoded bytes cannot begin a start code. Let the engine scan them
  // in bulk, then inspect each zero without weakening the Annex-B checks.
  for (let index = data.indexOf(0, offset); index >= 0 && index + 3 <= data.length;
       index = data.indexOf(0, index + 1)) {
    if (data[index] !== 0 || data[index + 1] !== 0) continue;
    if (data[index + 2] === 1) return { offset: index, size: 3 };
    if (index + 4 <= data.length && data[index + 2] === 0 && data[index + 3] === 1) {
      return { offset: index, size: 4 };
    }
  }
  return null;
}

// H.264 7.4.1.2.3 puts the access unit delimiter first. Some Blu-ray streams
// (Sintel's opening IDR) carry an SEI ahead of it; Chrome's H.264 analyzer
// then rejects the IDR as "not a key frame" and WebCodecs refuses to start.
// Move the delimiter to the front without changing any NAL unit's bytes.
function leadH264AccessUnitDelimiter(data) {
  const first = nextStartCode(data, 0);
  for (let code = first; code !== null;) {
    const header = code.offset + code.size;
    if (header >= data.length) return data;
    const type = data[header] & 0x1f;
    if (type >= 1 && type <= 5) return data;
    const next = nextStartCode(data, header + 1);
    if (type === 9) {
      if (code === first) return data;
      const end = next?.offset ?? data.length;
      const reordered = new Uint8Array(data.length);
      reordered.set(data.subarray(code.offset, end), 0);
      reordered.set(data.subarray(0, code.offset), end - code.offset);
      reordered.set(data.subarray(end), end);
      data.fill(0);
      return reordered;
    }
    code = next;
  }
  return data;
}

const randomAccessKinds = Object.freeze([
  "none", "idr", "recovery-point-zero", "cra", "bla", "generic-key",
]);

function removeEmulationPreventionBytes(data, start, end) {
  const rbsp = [];
  let consecutiveZeros = 0;
  for (let index = start; index < end; index += 1) {
    const byte = data[index];
    if (consecutiveZeros >= 2 && byte === 3) {
      contract(index + 1 < end && data[index + 1] <= 3);
      consecutiveZeros = 0;
      continue;
    }
    // A byte in this range after two zero bytes must have been escaped. Apart
    // from being malformed EBSP, 00 00 01 would be mistaken for a start code.
    if (consecutiveZeros >= 2) contract(byte > 3);
    rbsp.push(byte);
    consecutiveZeros = byte === 0 ? consecutiveZeros + 1 : 0;
  }
  return Uint8Array.from(rbsp);
}

function recoveryFrameCountIsZero(payload) {
  let bitOffset = 0;
  const bitLength = payload.length * 8;
  const readBit = () => {
    contract(bitOffset < bitLength);
    const value = (payload[bitOffset >> 3] >> (7 - (bitOffset & 7))) & 1;
    bitOffset += 1;
    return value;
  };

  let leadingZeros = 0;
  while (readBit() === 0) {
    leadingZeros += 1;
    // recovery_frame_cnt is bounded by the H.264 picture-number domain. This
    // also prevents a hostile packet from turning validation into a long loop.
    contract(leadingZeros <= 31);
  }
  let suffix = 0n;
  for (let index = 0; index < leadingZeros; index += 1) {
    suffix = suffix << 1n | BigInt(readBit());
  }
  const recoveryFrameCount = (1n << BigInt(leadingZeros)) - 1n + suffix;

  readBit(); // exact_match_flag
  readBit(); // broken_link_flag
  readBit(); // changing_slice_group_idc[1]
  readBit(); // changing_slice_group_idc[0]
  if ((bitOffset & 7) !== 0) {
    contract(readBit() === 1); // payload_bit_equal_to_one
    while ((bitOffset & 7) !== 0) contract(readBit() === 0);
  }
  contract(bitOffset === bitLength);
  return recoveryFrameCount === 0n;
}

function validateSEIRBSP(data, start, end) {
  const rbsp = removeEmulationPreventionBytes(data, start, end);
  // SEI messages are byte-aligned, so rbsp_trailing_bits has this exact form.
  contract(rbsp.length > 0 && rbsp[rbsp.length - 1] === 0x80);
  const messageEnd = rbsp.length - 1;
  let offset = 0;
  let hasRecoveryPointZero = false;
  while (offset < messageEnd) {
    let payloadType = 0;
    let part;
    do {
      contract(offset < messageEnd);
      part = rbsp[offset];
      offset += 1;
      payloadType += part;
      contract(payloadType <= maximumVideoPacketBytes);
    } while (part === 0xff);

    let payloadSize = 0;
    do {
      contract(offset < messageEnd);
      part = rbsp[offset];
      offset += 1;
      payloadSize += part;
      contract(payloadSize <= maximumVideoPacketBytes);
    } while (part === 0xff);
    contract(payloadSize <= messageEnd - offset);
    if (payloadType === 6) {
      hasRecoveryPointZero = recoveryFrameCountIsZero(
        rbsp.subarray(offset, offset + payloadSize),
      ) || hasRecoveryPointZero;
    }
    offset += payloadSize;
  }
  contract(offset === messageEnd);
  return hasRecoveryPointZero;
}

function validateH264AnnexBAccessUnit(data, keyFrame, randomAccessKindValue) {
  let code = nextStartCode(data, 0);
  contract(code !== null && code.offset === 0);
  let hasVCL = false;
  let hasIDR = false;
  let hasSPS = false;
  let hasPPS = false;
  let hasSPSBeforeVCL = false;
  let hasPPSBeforeVCL = false;
  let hasRecoveryPointZeroBeforeVCL = false;
  while (code !== null) {
    const header = code.offset + code.size;
    contract(header < data.length);
    contract((data[header] & 0x80) === 0);
    const type = data[header] & 0x1f;
    contract(type >= 1 && type <= 23);
    const followingCode = nextStartCode(data, header + 1);
    if (type === 6) {
      let end = followingCode?.offset ?? data.length;
      while (end > header + 1 && data[end - 1] === 0) end -= 1;
      contract(end > header + 1);
      const recoveryPointZero = validateSEIRBSP(data, header + 1, end);
      if (!hasVCL && recoveryPointZero) hasRecoveryPointZeroBeforeVCL = true;
    }
    if (!hasVCL && type === 7) hasSPSBeforeVCL = true;
    if (!hasVCL && type === 8) hasPPSBeforeVCL = true;
    if (type === 1 || type === 5) hasVCL = true;
    if (type === 5) hasIDR = true;
    if (type === 7) hasSPS = true;
    if (type === 8) hasPPS = true;
    code = followingCode;
  }
  contract(hasVCL);
  const randomAccessKind = randomAccessKinds[
    requireInteger(randomAccessKindValue, 0, randomAccessKinds.length - 1)
  ];
  contract(randomAccessKind === "none" || randomAccessKind === "idr" ||
    randomAccessKind === "recovery-point-zero");
  if (randomAccessKind === "idr") {
    contract(keyFrame && hasIDR && hasSPS && hasPPS);
  } else {
    contract(!keyFrame && !hasIDR);
  }
  if (randomAccessKind === "recovery-point-zero") {
    contract(hasSPSBeforeVCL && hasPPSBeforeVCL && hasRecoveryPointZeroBeforeVCL);
  } else if (randomAccessKind === "none") {
    contract(!hasRecoveryPointZeroBeforeVCL);
  }
  return randomAccessKind;
}

function validateHEVCAnnexBAccessUnit(data, keyFrame, randomAccessKindValue) {
  let code = nextStartCode(data, 0);
  contract(code !== null && code.offset === 0);
  let hasVCL = false;
  let hasVPSBeforeVCL = false;
  let hasSPSBeforeVCL = false;
  let hasPPSBeforeVCL = false;
  let hasIDR = false;
  let hasCRA = false;
  let hasBLA = false;
  while (code !== null) {
    const header = code.offset + code.size;
    contract(header + 1 < data.length && (data[header] & 0x80) === 0);
    const type = (data[header] >> 1) & 0x3f;
    const layerID = ((data[header] & 1) << 5) | (data[header + 1] >> 3);
    contract(layerID === 0 && (data[header + 1] & 7) !== 0);
    contract(type <= 9 || (type >= 16 && type <= 21) ||
      (type >= 32 && type <= 40));
    if (!hasVCL && type === 32) hasVPSBeforeVCL = true;
    if (!hasVCL && type === 33) hasSPSBeforeVCL = true;
    if (!hasVCL && type === 34) hasPPSBeforeVCL = true;
    if (type <= 21) hasVCL = true;
    if (type === 19 || type === 20) hasIDR = true;
    if (type === 21) hasCRA = true;
    if (type >= 16 && type <= 18) hasBLA = true;
    code = nextStartCode(data, header + 2);
  }
  contract(hasVCL);
  const randomAccessKind = randomAccessKinds[
    requireInteger(randomAccessKindValue, 0, randomAccessKinds.length - 1)
  ];
  const hasRandomAccess = hasIDR || hasCRA || hasBLA;
  if (randomAccessKind === "idr") contract(keyFrame && hasIDR && !hasCRA && !hasBLA);
  else if (randomAccessKind === "cra") contract(keyFrame && hasCRA && !hasIDR && !hasBLA);
  else if (randomAccessKind === "bla") contract(keyFrame && hasBLA && !hasIDR && !hasCRA);
  else contract(randomAccessKind === "none" && !keyFrame && !hasRandomAccess);
  if (randomAccessKind !== "none") {
    contract(hasVPSBeforeVCL && hasSPSBeforeVCL && hasPPSBeforeVCL);
  }
  return randomAccessKind;
}

function validateAnnexBAccessUnit(codec, data, keyFrame, randomAccessKindValue) {
  if (codec === "h264") {
    return validateH264AnnexBAccessUnit(data, keyFrame, randomAccessKindValue);
  }
  if (codec === "hevc") {
    return validateHEVCAnnexBAccessUnit(data, keyFrame, randomAccessKindValue);
  }
  const randomAccessKind = randomAccessKinds[
    requireInteger(randomAccessKindValue, 0, randomAccessKinds.length - 1)
  ];
  contract(randomAccessKind === (keyFrame ? "generic-key" : "none"));
  let code = nextStartCode(data, 0);
  contract(code !== null && code.offset === 0);
  let pictures = 0;
  let frames = 0;
  let sequenceBeforeFrame = false;
  let entryBeforeFrame = false;
  let iPicture = false;
  while (code !== null) {
    const payload = code.offset + code.size;
    contract(payload < data.length);
    const type = data[payload];
    if (codec === "vc1") {
      if (type === 0x0f && frames === 0) sequenceBeforeFrame = true;
      if (type === 0x0e && frames === 0) entryBeforeFrame = true;
      if (type === 0x0d) frames += 1;
    } else {
      contract(codec === "mpeg1video" || codec === "mpeg2video");
      if (type === 0x00) {
        pictures += 1;
        contract(payload + 2 < data.length);
        iPicture = ((data[payload + 2] >> 3) & 7) === 1;
      }
    }
    code = nextStartCode(data, payload + 1);
  }
  if (codec === "vc1") {
    contract(frames === 1 && (!keyFrame || (sequenceBeforeFrame && entryBeforeFrame)));
  } else {
    contract(pictures === 1 && keyFrame === iPicture);
  }
  return randomAccessKind;
}

function codecHex(value) {
  return value.toString(16).padStart(2, "0");
}

function requireUint32(value) {
  contract(Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff);
  return value >>> 0;
}

function hevcCodecString(profileSpace, profile, compatibility, tierFlag,
                         level, constraints) {
  const space = ["", "A", "B", "C"][profileSpace];
  contract(space !== undefined && Array.isArray(constraints) && constraints.length === 6);
  let finalConstraint = constraints.length - 1;
  while (finalConstraint > 0 && constraints[finalConstraint] === 0) finalConstraint -= 1;
  const constraintString = constraints.slice(0, finalConstraint + 1)
    .map(value => value.toString(16).padStart(2, "0").toUpperCase())
    .join("");
  return `hev1.${space}${profile}.${compatibility.toString(16).toUpperCase()}.` +
    `${tierFlag === 1 ? "H" : "L"}${level}.${constraintString}`;
}

function combineLayoutMask(low, high) {
  requireInteger(low, -0x80000000, 0x7fffffff);
  requireInteger(high, -0x80000000, 0x7fffffff);
  return BigInt(low >>> 0) | BigInt(high >>> 0) << 32n;
}

function rateMatchesMode(numerator, denominator, mode) {
  return isEquivalentBlurayRate(
    numerator,
    denominator,
    mode.frameRateNumerator,
    mode.frameRateDenominator,
  ) || (mode.scanMode === BlurayScanMode.interlaced && isEquivalentBlurayRate(
    numerator,
    denominator,
    mode.fieldRateNumerator,
    mode.fieldRateDenominator,
  ));
}

const supportedChannelMasks = Object.freeze(new Map([
  [1, Object.freeze(new Set([0x4n]))],
  [2, Object.freeze(new Set([0x3n]))],
  // The physical validation target is 5.1(side); 5.1(back) is also a safe,
  // representable Web Audio layout.
  [6, Object.freeze(new Set([0x60fn, 0x3fn]))],
]));

class BlurayPlayer {
  #module;
  #api;
  #device;
  #bridge;
  #opened = false;
  #closed = false;
  #nativeClosed = false;
  #videoPacketCount = 0;
  #audioFrameCount = 0;
  #needsKeyFrame = true;
  #needsRandomAccessPoint = true;
  #videoConfig = null;

  constructor(module, api, device, bridge) {
    this.#module = module;
    this.#api = api;
    this.#device = device;
    this.#bridge = bridge;
  }

  open(title) {
    this.#requireUsable();
    if (!Number.isInteger(title) || title < 1 || title > maximumTitleCount) {
      throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
    }
    if (this.#opened) this.#fatal(BlurayPlayerErrorCode.open);
    this.#invoke("open", [title], BlurayPlayerErrorCode.open);
    this.#opened = true;
    this.#videoPacketCount = 0;
    this.#audioFrameCount = 0;
    this.#needsKeyFrame = true;
    this.#needsRandomAccessPoint = true;
    try {
      this.#readCounts(0);
      this.#videoConfig = this.#readVideoConfig();
      return this.#readMetadata(title);
    } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  pump(maxPackets) {
    this.#requireOpen();
    if (!Number.isInteger(maxPackets) || maxPackets < 1 || maxPackets > 64) {
      throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
    }
    const event = this.#invoke("pump", [maxPackets], BlurayPlayerErrorCode.pump, true);
    try {
      const counts = this.#readCounts(event);
      let output;
      if (event === 0 || event === 3) {
        output = Object.freeze({
          kind: event === 0 ? "yield" : "eof",
          videoPacketCount: counts.video,
          audioFrameCount: counts.audio,
        });
      } else if (event === 1) {
        output = this.#copyVideoPacket(counts);
      } else if (event === 2) {
        output = this.#copyAudioFrame(counts);
      } else {
        throw new ContractViolation();
      }
      this.#videoPacketCount = counts.video;
      this.#audioFrameCount = counts.audio;
      return output;
    } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  seek(positionSeconds) {
    this.#requireOpen();
    if (typeof positionSeconds !== "number" || !Number.isFinite(positionSeconds) ||
        positionSeconds < 0 || positionSeconds > maximumDurationMilliseconds / 1000) {
      throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
    }
    const status = this.status();
    const positionMilliseconds = Math.round(positionSeconds * 1000);
    if (!status.seekable || positionMilliseconds > status.durationMilliseconds) {
      throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
    }
    this.#invoke("seek", [positionMilliseconds], BlurayPlayerErrorCode.seek);
    // libbluray seeks to a navigation access point. In an open GOP that first
    // picture may be a recovery_frame_cnt=0 SEI rather than an IDR. It still
    // has to pass the explicit random-access contract on the first video AU.
    this.#needsKeyFrame = false;
    this.#needsRandomAccessPoint = true;
    try {
      const metadata = this.#readMetadata(status.currentTitle);
      // libbluray intentionally lands on the closest navigation access point
      // at or before the requested time. Preserve that actual position so the
      // Worker can decode hidden preroll without relabelling it as the target.
      contract(metadata.positionMilliseconds <= positionMilliseconds);
      contract(this.#sameVideoConfig(this.#readVideoConfig(), this.#videoConfig));
      return metadata;
    } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  selectTitle(title) {
    this.#requireOpen();
    const status = this.status();
    if (!Number.isInteger(title) || title < 1 || title > status.titleCount) {
      throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
    }
    this.#invoke("selectTitle", [title], BlurayPlayerErrorCode.titleSelection);
    this.#videoPacketCount = 0;
    this.#audioFrameCount = 0;
    this.#needsKeyFrame = true;
    this.#needsRandomAccessPoint = true;
    try {
      this.#readCounts(0);
      this.#videoConfig = this.#readVideoConfig();
      const metadata = this.#readMetadata(title, 0);
      contract(metadata.titleCount === status.titleCount);
      return metadata;
    } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  status() {
    this.#requireOpen();
    try { return this.#readMetadata(); } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  memoryBytes() {
    this.#requireUsable();
    try { return heapViews(this.#module).bytes.byteLength; } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#opened = false;
    this.#bridge.enabled = false;
    this.#closeNative();
  }

  #invoke(name, arguments_, operationCode, allowEvent = false) {
    this.#requireActiveDevice();
    this.#bridge.failed = false;
    let result;
    try { result = this.#api[name](...arguments_); } catch (_) {
      this.#fatal(this.#bridge.failed ? BlurayPlayerErrorCode.sectorRead : operationCode);
    }
    if (!Number.isInteger(result)) this.#fatal(BlurayPlayerErrorCode.moduleContract);
    if (result < 0 || this.#bridge.failed) {
      // Diagnostic (?protectedAttempt=1): name the native step that
      // failed (stage + 100 = libbluray logged "Stream seems to be encrypted").
      let stage = null;
      try { stage = this.#module._laserweb_bluray_player_diagnostic_stage(); } catch (_) {}
      let units = null;
      try {
        const stat = index => this.#module._laserweb_bluray_player_diagnostic_stat(index);
        units = { units: stat(0), unitsCopyPermissionSet: stat(1), unitsFirstPacketSync: stat(2),
          otherPackets: stat(3), otherPacketsSync: stat(4), bytes: stat(5),
          discFlags: stat(8), openedTitle: stat(9), titleCount: stat(10),
          readCalls: stat(11), readZero: stat(12), readError: stat(13),
          titleSizeUnits: stat(14), firstReadUnit: stat(15) };
        globalThis.console?.info?.(`[LASERWEB media] Blu-ray stream structure: ${JSON.stringify(units)}`);
        const pointer = stat(6);
        const length = stat(7);
        if (Number.isInteger(pointer) && pointer > 0 && Number.isInteger(length) &&
            length > 0 && length <= 2048) {
          const text = new TextDecoder().decode(
            heapViews(this.#module).bytes.slice(pointer, pointer + length));
          for (const line of text.split("\n").filter(Boolean)) {
            globalThis.console?.info?.(`[LASERWEB media] libbluray: ${line.slice(0, 200)}`);
          }
        }
      } catch (_) {}
      globalThis.console?.info?.(`[LASERWEB media] Blu-ray native ${name} failed: ` +
        `code ${result} stage ${stage}${this.#bridge.failed ? " (sector read failed)" : ""}` +
        (stage >= 200 ? " (libbluray dropped units as broken)"
          : stage >= 100 ? " (libbluray: Stream seems to be encrypted)" : ""));
      if (!this.#bridge.failed && stage >= 100 && stage < 200) {
        this.#fatal(BlurayPlayerErrorCode.encryptedStream);
      }
      if (!this.#bridge.failed && units !== null && units.units >= 8 &&
          units.unitsFirstPacketSync >= units.units * 0.9 &&
          units.otherPacketsSync <= units.otherPackets * 0.05) {
        // Every unit starts with a clear TS packet header and almost no later
        // packet has a sync byte: the AACS aligned-unit encryption pattern.
        this.#fatal(BlurayPlayerErrorCode.encryptedUnits);
      }
    }
    if (this.#bridge.failed) this.#fatal(BlurayPlayerErrorCode.sectorRead);
    if (result < 0) this.#nativeFailure(result, operationCode);
    if (!allowEvent && result !== 0) this.#fatal(BlurayPlayerErrorCode.moduleContract);
    return result;
  }

  #call(name, ...arguments_) {
    try { return this.#api[name](...arguments_); } catch (_) { throw new ContractViolation(); }
  }

  #readCounts(event) {
    const video = requireInteger(this.#call("videoPacketCount"), 0, maximumFrameCount);
    const audio = requireInteger(this.#call("audioFrameCount"), 0, maximumFrameCount);
    contract(video === this.#videoPacketCount + (event === 1 ? 1 : 0));
    contract(audio === this.#audioFrameCount + (event === 2 ? 1 : 0));
    return { video, audio };
  }

  #readMetadata(expectedTitle, expectedPosition) {
    const titleCount = requireInteger(this.#call("titleCount"), 1, maximumTitleCount);
    const currentTitle = requireInteger(this.#call("currentTitle"), 1, titleCount);
    const durationMilliseconds = requireInteger(
      this.#call("durationMilliseconds"), 0, maximumDurationMilliseconds,
    );
    const positionMilliseconds = requireInteger(
      this.#call("positionMilliseconds"), 0, maximumDurationMilliseconds,
    );
    const seekableValue = requireInteger(this.#call("seekable"), 0, 1);
    contract(durationMilliseconds === 0 ? positionMilliseconds === 0
      : positionMilliseconds <= durationMilliseconds);
    contract(seekableValue === 0 || durationMilliseconds > 0);
    if (expectedTitle !== undefined) contract(currentTitle === expectedTitle);
    if (expectedPosition !== undefined) contract(positionMilliseconds === expectedPosition);
    return Object.freeze({
      titleCount,
      currentTitle,
      durationMilliseconds,
      positionMilliseconds,
      durationSeconds: durationMilliseconds / 1000,
      positionSeconds: positionMilliseconds / 1000,
      seekable: seekableValue === 1,
      videoDecoderConfig: this.#videoConfig.decoderConfig,
      videoStreamMetadata: this.#videoConfig.streamMetadata,
    });
  }

  #readVideoConfig() {
    const videoCodec = videoCodecs[
      requireInteger(this.#call("videoCodec"), 1, 5)
    ];
    contract(videoCodec !== undefined);
    const profileSpace = requireInteger(this.#call("videoCodecProfileSpace"), 0, 3);
    const tierFlag = requireInteger(this.#call("videoCodecTierFlag"), 0, 1);
    const profile = requireInteger(this.#call("videoCodecProfile"), 0, 255);
    const compatibility = requireInteger(this.#call("videoCodecCompatibility"), 0, 255);
    const compatibilityFlags = requireUint32(
      this.#call("videoCodecCompatibilityFlags"),
    );
    const constraintBytes = Array.from(
      { length: 6 },
      (_, index) => requireInteger(
        this.#call("videoCodecConstraintIndicatorByte", index), 0, 255,
      ),
    );
    const level = requireInteger(this.#call("videoCodecLevel"), 0, 255);
    const codedWidth = requireInteger(this.#call("videoCodedWidth"), 2, maximumCodedWidth);
    const codedHeight = requireInteger(this.#call("videoCodedHeight"), 2, maximumCodedHeight);
    contract(codedWidth % 2 === 0 && codedHeight % 2 === 0);
    if (videoCodec === "h264" || videoCodec === "hevc") {
      contract(profile > 0 && level > 0);
    }
    const pixelFormatValue = requireInteger(this.#call("videoPixelFormat"), 0, 1);
    const pixelFormat = pixelFormats[pixelFormatValue];
    const bitDepth = requireInteger(this.#call("videoBitDepth"), 8, 10);
    contract(pixelFormat !== undefined &&
      (pixelFormatValue === 1) === (bitDepth === 10));
    const nativeScanMode = requireInteger(this.#call("videoScanMode"), 1, 3);
    const fieldOrder = fieldOrders[
      requireInteger(this.#call("videoFieldOrder"), 0, fieldOrders.length - 1)
    ];
    const bdmvFormat = bdmvFormats[
      requireInteger(this.#call("videoBDMVFormat"), 1, 8)
    ];
    const bdmvRateCode = requireInteger(this.#call("videoBDMVRate"), 1, 7);
    const bdmvRate = bdmvRates[bdmvRateCode];
    const displayAspectRatio = bdmvAspects[
      requireInteger(this.#call("videoBDMVAspect"), 2, 3)
    ];
    const dynamicRangeType = requireInteger(
      this.#call("videoDynamicRangeType"), 0, 2,
    );
    const colorSpace = requireInteger(this.#call("videoColorSpace"), 0, 2);
    const crFlag = requireInteger(this.#call("videoCRFlag"), 0, 1);
    const hdrPlusFlag = requireInteger(this.#call("videoHDRPlusFlag"), 0, 1);
    contract(bdmvFormat !== undefined && bdmvRate !== undefined &&
      displayAspectRatio !== undefined && bdmvFormat.height === codedHeight &&
      bdmvFormat.widths.includes(codedWidth));
    contract(bdmvFormat.scanMode === BlurayScanMode.progressive
      ? nativeScanMode === 1 : nativeScanMode === 2 || nativeScanMode === 3);
    const averageNumerator = requireInteger(
      this.#call("videoAverageFrameRateNumerator"), 1, maximumFrameCount,
    );
    const averageDenominator = requireInteger(
      this.#call("videoAverageFrameRateDenominator"), 1, maximumFrameCount,
    );
    const realNumerator = requireInteger(
      this.#call("videoRealFrameRateNumerator"), 1, maximumFrameCount,
    );
    const realDenominator = requireInteger(
      this.#call("videoRealFrameRateDenominator"), 1, maximumFrameCount,
    );
    // BDMV rate code 7 represents both exact 60 and 60000/1001 for UHD.
    // The elementary-stream cadence is the only information that can
    // distinguish them.
    const modeRate = videoCodec === "hevc" && bdmvRateCode === 7 &&
      isEquivalentBlurayRate(averageNumerator, averageDenominator, 60, 1)
      ? { numerator: 60, denominator: 1 }
      : bdmvRate;
    const mode = matchBlurayVideoMode({
      rasterWidth: codedWidth,
      rasterHeight: codedHeight,
      scanMode: bdmvFormat.scanMode,
      frameRateNumerator: modeRate.numerator,
      frameRateDenominator: modeRate.denominator,
      videoCodec,
    });
    contract(mode !== null && mode.displayAspectRatios.some(aspect =>
      isEquivalentBlurayRate(
        aspect.numerator,
        aspect.denominator,
        displayAspectRatio.numerator,
        displayAspectRatio.denominator,
      )));
    contract(rateMatchesMode(averageNumerator, averageDenominator, mode));
    contract(rateMatchesMode(realNumerator, realDenominator, mode));
    if (videoCodec === "h264") {
      contract(profileSpace === 0 && tierFlag === 0 &&
        compatibilityFlags === compatibility &&
        constraintBytes.every(value => value === 0) &&
        pixelFormatValue === 0 && bitDepth === 8 && bdmvFormat !== bdmvFormats[8] &&
        dynamicRangeType === 0 && crFlag === 0 && hdrPlusFlag === 0);
    } else if (videoCodec === "hevc") {
      contract(profileSpace === 0 && profile === 2 && compatibility === 0 &&
        tierFlag === 1 && level === 153 && pixelFormatValue === 1 &&
        bitDepth === 10 &&
        (bdmvFormat === bdmvFormats[6] || bdmvFormat === bdmvFormats[8]) &&
        dynamicRangeType !== 2);
    } else {
      contract(profileSpace === 0 && tierFlag === 0 && compatibility === 0 &&
        compatibilityFlags === 0 && constraintBytes.every(value => value === 0) &&
        pixelFormatValue === 0 && bitDepth === 8 && dynamicRangeType === 0 &&
        crFlag === 0 && hdrPlusFlag === 0);
    }
    const codec = videoCodec === "h264"
      ? `avc1.${codecHex(profile)}${codecHex(compatibility)}${codecHex(level)}`
      : videoCodec === "hevc"
        ? hevcCodecString(
          profileSpace, profile, compatibilityFlags, tierFlag, level, constraintBytes,
        )
        : videoCodec;
    const constraintIndicatorFlags = constraintBytes
      .map(value => value.toString(16).padStart(2, "0").toUpperCase()).join("");
    return Object.freeze({
      decoderConfig: Object.freeze({
        codec,
        codedWidth,
        codedHeight,
      }),
      streamMetadata: Object.freeze({
        videoCodec,
        profileSpace,
        tierFlag,
        profileIDC: profile,
        compatibilityByte: compatibility,
        compatibilityFlags,
        constraintIndicatorFlags,
        levelIDC: level,
        codedWidth,
        codedHeight,
        pixelFormat,
        chroma: "4:2:0",
        bitDepth,
        scanMode: bdmvFormat.scanMode,
        displayAspectRatio,
        fieldOrder,
        dynamicRangeType,
        colorSpace,
        crFlag: crFlag === 1,
        hdrPlusFlag: hdrPlusFlag === 1,
        frameRateNumerator: mode.frameRateNumerator,
        frameRateDenominator: mode.frameRateDenominator,
        avgFrameRateNumerator: averageNumerator,
        avgFrameRateDenominator: averageDenominator,
        realFrameRateNumerator: realNumerator,
        realFrameRateDenominator: realDenominator,
      }),
    });
  }

  #sameVideoConfig(left, right) {
    if (right === null) return false;
    const leftConfig = left.decoderConfig;
    const rightConfig = right.decoderConfig;
    const leftStream = left.streamMetadata;
    const rightStream = right.streamMetadata;
    const leftAspect = leftStream.displayAspectRatio;
    const rightAspect = rightStream.displayAspectRatio;
    return leftConfig.codec === rightConfig.codec &&
      leftConfig.codedWidth === rightConfig.codedWidth &&
      leftConfig.codedHeight === rightConfig.codedHeight &&
      leftAspect.numerator === rightAspect.numerator &&
      leftAspect.denominator === rightAspect.denominator &&
      Object.keys(leftStream).every(name => name === "displayAspectRatio" ||
        leftStream[name] === rightStream[name]);
  }

  #readTiming(allowNoTimestamp = false) {
    return {
      pts: requireInt64(this.#call("framePTS"), { allowNoTimestamp }),
      dts: requireInt64(this.#call("frameDTS"), { allowNoTimestamp: true }),
      duration: requireInt64(this.#call("frameDuration"), { nonnegative: true }),
      timeBase: Object.freeze({
        numerator: requireInteger(this.#call("timeBaseNumerator"), 1, maximumFrameCount),
        denominator: requireInteger(this.#call("timeBaseDenominator"), 1, maximumFrameCount),
      }),
    };
  }

  #copyVideoPacket(counts) {
    const key = requireInteger(this.#call("videoPacketKeyframe"), 0, 1) === 1;
    const randomAccessKindValue = this.#call("videoPacketRandomAccessKind");
    const { bytes } = heapViews(this.#module);
    const copied = copyHeapBytes(
      bytes,
      this.#call("videoPacketPointer"),
      this.#call("videoPacketSize"),
    );
    const data = this.#videoConfig.streamMetadata.videoCodec === "h264"
      ? leadH264AccessUnitDelimiter(copied) : copied;
    try {
      const randomAccessKind = validateAnnexBAccessUnit(
        this.#videoConfig.streamMetadata.videoCodec,
        data,
        key,
        randomAccessKindValue,
      );
      if (this.#needsKeyFrame) contract(key);
      if (this.#needsRandomAccessPoint) contract(randomAccessKind !== "none");
      this.#needsKeyFrame = false;
      this.#needsRandomAccessPoint = false;
      return Object.freeze({
        kind: "video-chunk",
        data,
        keyFrame: key,
        randomAccessKind,
        randomAccessPoint: randomAccessKind !== "none",
        ...this.#readTiming(true),
        videoPacketCount: counts.video,
        audioFrameCount: counts.audio,
      });
    } catch (error) {
      data.fill(0);
      throw error;
    }
  }

  #copyAudioFrame(counts) {
    const codec = audioCodecs[
      requireInteger(this.#call("audioCodec"), 1, Object.keys(audioCodecs).length)
    ];
    contract(codec !== undefined);
    const channels = requireInteger(this.#call("audioChannels"), 1, maximumAudioChannels);
    const sampleRate = requireInteger(
      this.#call("audioSampleRate"), minimumAudioRate, maximumAudioRate,
    );
    contract(this.#call("audioFormat") === 8); // FFmpeg AV_SAMPLE_FMT_FLTP
    const samples = requireInteger(this.#call("audioSamples"), 1, maximumAudioSamples);
    const channelLayoutMask = combineLayoutMask(
      this.#call("audioChannelLayoutLow"), this.#call("audioChannelLayoutHigh"),
    );
    contract(supportedChannelMasks.get(channels)?.has(channelLayoutMask) === true);
    const { bytes, floats } = heapViews(this.#module);
    const byteCount = samples * Float32Array.BYTES_PER_ELEMENT;
    const planes = Array.from({ length: channels }, (_, channel) => {
      const pointer = requireInteger(this.#call("audioPlanePointer", channel), 1, 0xffffffff);
      contract(pointer % 4 === 0 && pointer <= bytes.byteLength - byteCount);
      const output = new Float32Array(samples);
      output.set(floats.subarray(pointer / 4, pointer / 4 + samples));
      contract(output.every(Number.isFinite));
      return output;
    });
    return Object.freeze({
      kind: "audio",
      codec,
      channels,
      sampleRate,
      channelLayoutMask,
      format: "f32-planar",
      planes: Object.freeze(planes),
      samples,
      ...this.#readTiming(),
      videoPacketCount: counts.video,
      audioFrameCount: counts.audio,
    });
  }

  #requireUsable() {
    if (this.#closed) throw new BlurayPlayerError(BlurayPlayerErrorCode.closed);
  }

  #requireOpen() {
    this.#requireUsable();
    if (!this.#opened) throw new BlurayPlayerError(BlurayPlayerErrorCode.notOpen);
  }

  #requireActiveDevice() {
    let active;
    try { active = this.#device.active; } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.sectorRead);
    }
    if (active === false) this.#fatal(BlurayPlayerErrorCode.sectorRead);
  }

  #nativeFailure(result, operationCode) {
    let nativeError;
    try { nativeError = this.#call("errorCode"); } catch (_) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
    if (!Number.isInteger(nativeError) || nativeError < 1 || nativeError > 15 ||
        result !== -nativeError) {
      this.#fatal(BlurayPlayerErrorCode.moduleContract);
    }
    const publicCode = operationCode === BlurayPlayerErrorCode.open
      ? (nativeOpenErrors[nativeError] ?? operationCode)
      : nativeError === 14 ? BlurayPlayerErrorCode.protectedOrUnsupported
        : nativeError === 15 ? BlurayPlayerErrorCode.unsupportedCodec : operationCode;
    this.#fatal(publicCode);
  }

  #closeNative() {
    if (this.#nativeClosed) return;
    this.#nativeClosed = true;
    try { this.#api.close(); } catch (_) { /* terminal cleanup is best-effort */ }
  }

  #fatal(code) {
    this.#closed = true;
    this.#opened = false;
    this.#bridge.enabled = false;
    this.#closeNative();
    throw new BlurayPlayerError(code);
  }
}

export async function createBlurayPlayer(options) {
  if (options === null || typeof options !== "object" ||
      typeof options.moduleFactory !== "function" ||
      options.device === null || typeof options.device !== "object" ||
      typeof options.device.readBlocks !== "function") {
    throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
  }
  let sectorHook;
  try {
    sectorHook = createSectorReadBlocksHook({
      device: options.device,
      readEpoch: options.readEpoch ?? 1n,
    });
  } catch (_) {
    throw new BlurayPlayerError(BlurayPlayerErrorCode.invalidArgument);
  }
  const bridge = { enabled: false, failed: false };
  let module;
  try {
    module = await options.moduleFactory({
      laserwebSectorReadBlocks(lba, blockCount, destination) {
        if (!bridge.enabled) {
          bridge.failed = true;
          try { destination?.fill(0); } catch (_) {}
          return -1;
        }
        const result = sectorHook(lba, blockCount, destination);
        if (result !== blockCount) bridge.failed = true;
        return result;
      },
      laserwebSectorBridgeError() { bridge.failed = true; },
    });
  } catch (_) {
    throw new BlurayPlayerError(BlurayPlayerErrorCode.moduleLoad);
  }
  if (module === null || (typeof module !== "object" && typeof module !== "function")) {
    throw new BlurayPlayerError(BlurayPlayerErrorCode.moduleContract);
  }
  let api;
  try {
    api = bindNativeAPI(module);
    heapViews(module);
    contract(!bridge.failed);
  } catch (_) {
    try { module[nativeExports.close]?.(); } catch (_) {}
    throw new BlurayPlayerError(BlurayPlayerErrorCode.moduleContract);
  }
  bridge.enabled = true;
  return new BlurayPlayer(module, api, options.device, bridge);
}
