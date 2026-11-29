"use strict";

import {
  BlurayScanMode,
  conventionalBlurayDisplayGeometry,
  isEquivalentBlurayRate,
  matchConventionalBlurayVideoMode,
} from "./bluray-video-mode.js";

const maximumWasmHeapBytes = 192 * 1024 * 1024;
const maximumAccessUnitBytes = 4 * 1024 * 1024;
// The Worker reserves the 32 microseconds immediately above the public
// 24-hour bound for packets whose container presentation timestamp is absent.
const maximumTimestampMicroseconds = 24 * 60 * 60 * 1_000_000 + 32;
const maximumDurationMicroseconds = 2_000_000;
const maximumFramesPerCall = 16;
const avNoPTS = -(1n << 63n);

const nativeExports = Object.freeze({
  open: "_laserweb_ffmpeg_h264_decoder_open",
  inputPointer: "_laserweb_ffmpeg_h264_decoder_input_pointer",
  inputCapacity: "_laserweb_ffmpeg_h264_decoder_input_capacity",
  send: "_laserweb_ffmpeg_h264_decoder_send",
  receive: "_laserweb_ffmpeg_h264_decoder_receive",
  flush: "_laserweb_ffmpeg_h264_decoder_flush",
  reset: "_laserweb_ffmpeg_h264_decoder_reset",
  close: "_laserweb_ffmpeg_h264_decoder_close",
  errorCode: "_laserweb_ffmpeg_h264_decoder_error_code",
  frameCount: "_laserweb_ffmpeg_h264_decoder_frame_count",
  width: "_laserweb_ffmpeg_h264_decoder_width",
  height: "_laserweb_ffmpeg_h264_decoder_height",
  interlaced: "_laserweb_ffmpeg_h264_decoder_interlaced",
  topFieldFirst: "_laserweb_ffmpeg_h264_decoder_top_field_first",
  sampleAspectRatioNumerator:
    "_laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_numerator",
  sampleAspectRatioDenominator:
    "_laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_denominator",
  keyFrame: "_laserweb_ffmpeg_h264_decoder_key_frame",
  planePointer: "_laserweb_ffmpeg_h264_decoder_plane_pointer",
  planeStride: "_laserweb_ffmpeg_h264_decoder_plane_stride",
  pts: "_laserweb_ffmpeg_h264_decoder_pts",
  duration: "_laserweb_ffmpeg_h264_decoder_duration",
});

export const FFmpegH264DecoderErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  moduleLoad: "module_load_failed",
  moduleContract: "module_contract_error",
  state: "decoder_state_error",
  component: "decoder_component_missing",
  setup: "decoder_setup_failed",
  memory: "decoder_memory_failed",
  accessUnit: "decoder_access_unit_rejected",
  decode: "decoder_receive_failed",
  format: "decoder_output_unsupported",
  timing: "decoder_timing_invalid",
});

const messages = Object.freeze({
  [FFmpegH264DecoderErrorCode.invalidArgument]: "The H.264 fallback argument is invalid",
  [FFmpegH264DecoderErrorCode.moduleLoad]: "The H.264 fallback could not be loaded",
  [FFmpegH264DecoderErrorCode.moduleContract]: "The H.264 fallback returned invalid data",
  [FFmpegH264DecoderErrorCode.state]: "The H.264 fallback entered an invalid state",
  [FFmpegH264DecoderErrorCode.component]: "The FFmpeg H.264 decoder is unavailable",
  [FFmpegH264DecoderErrorCode.setup]: "The FFmpeg H.264 decoder could not be initialized",
  [FFmpegH264DecoderErrorCode.memory]: "The H.264 fallback exceeded bounded memory",
  [FFmpegH264DecoderErrorCode.accessUnit]: "The H.264 fallback rejected an access unit",
  [FFmpegH264DecoderErrorCode.decode]: "The H.264 fallback could not decode the stream",
  [FFmpegH264DecoderErrorCode.format]: "The H.264 fallback produced an unsupported frame",
  [FFmpegH264DecoderErrorCode.timing]: "The H.264 fallback produced invalid timing",
});

const nativeErrors = Object.freeze({
  1: FFmpegH264DecoderErrorCode.state,
  2: FFmpegH264DecoderErrorCode.invalidArgument,
  3: FFmpegH264DecoderErrorCode.component,
  4: FFmpegH264DecoderErrorCode.setup,
  5: FFmpegH264DecoderErrorCode.memory,
  6: FFmpegH264DecoderErrorCode.accessUnit,
  7: FFmpegH264DecoderErrorCode.decode,
  8: FFmpegH264DecoderErrorCode.format,
  9: FFmpegH264DecoderErrorCode.timing,
});

export class FFmpegH264DecoderError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(messages, code)
      ? code : FFmpegH264DecoderErrorCode.moduleContract;
    super(messages[safe]);
    this.name = "FFmpegH264DecoderError";
    this.code = safe;
  }
}

class ContractViolation extends Error {}

function contract(value) {
  if (!value) throw new ContractViolation();
}

function integer(value, minimum, maximum) {
  contract(Number.isInteger(value) && value >= minimum && value <= maximum);
  return value;
}

function bindNative(module) {
  const api = {};
  for (const [name, symbol] of Object.entries(nativeExports)) {
    let implementation;
    try { implementation = module[symbol]; } catch (_) { throw new ContractViolation(); }
    contract(typeof implementation === "function");
    api[name] = implementation.bind(module);
  }
  return Object.freeze(api);
}

function heap(module) {
  let bytes;
  try { bytes = module.HEAPU8; } catch (_) { throw new ContractViolation(); }
  const memory = bytes?.buffer;
  contract(bytes instanceof Uint8Array && bytes.byteOffset === 0 &&
    (memory instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === "function" && memory instanceof SharedArrayBuffer)) &&
    bytes.byteLength === memory.byteLength &&
    bytes.byteLength <= maximumWasmHeapBytes);
  return bytes;
}

function scanModeForStream(stream) {
  if (stream.scanMode === BlurayScanMode.progressive ||
      stream.scanMode === BlurayScanMode.interlaced) return stream.scanMode;
  throw new ContractViolation();
}

function validateStream(stream) {
  contract(stream !== null && typeof stream === "object");
  const codedWidth = integer(stream.codedWidth, 2, 1920);
  const codedHeight = integer(stream.codedHeight, 2, 1080);
  contract((codedWidth & 1) === 0 && (codedHeight & 1) === 0 &&
    stream.pixelFormat === "yuv420p" && stream.chroma === "4:2:0" &&
    stream.bitDepth === 8);
  const frameRateNumerator = integer(stream.frameRateNumerator, 1, 0x7fffffff);
  const frameRateDenominator = integer(stream.frameRateDenominator, 1, 0x7fffffff);
  const scanMode = scanModeForStream(stream);
  contract(matchConventionalBlurayVideoMode({
    rasterWidth: codedWidth,
    rasterHeight: codedHeight,
    scanMode,
    frameRateNumerator,
    frameRateDenominator,
    videoCodec: "h264",
  }) !== null);
  for (const [numeratorName, denominatorName] of [
    ["avgFrameRateNumerator", "avgFrameRateDenominator"],
    ["realFrameRateNumerator", "realFrameRateDenominator"],
  ]) {
    const numerator = integer(stream[numeratorName], 1, 0x7fffffff);
    const denominator = integer(stream[denominatorName], 1, 0x7fffffff);
    contract(isEquivalentBlurayRate(
      frameRateNumerator, frameRateDenominator, numerator, denominator,
    ) || (scanMode === BlurayScanMode.interlaced && isEquivalentBlurayRate(
      frameRateNumerator * 2, frameRateDenominator, numerator, denominator,
    )));
  }
  const aspect = stream.displayAspectRatio;
  contract(aspect !== null && typeof aspect === "object");
  const geometry = conventionalBlurayDisplayGeometry(
    codedWidth,
    codedHeight,
    aspect.numerator,
    aspect.denominator,
  );
  contract(geometry !== null);
  contract(["unknown", "progressive", "tt", "bb", "tb", "bt"].includes(
    stream.fieldOrder,
  ));
  return Object.freeze({
    codedWidth,
    codedHeight,
    scanMode,
    frameRateNumerator,
    frameRateDenominator,
    fieldOrder: stream.fieldOrder,
    ...geometry,
  });
}

function microseconds(value, timeBase, name, { allowNoPTS = false } = {}) {
  if (allowNoPTS && value === avNoPTS) return avNoPTS;
  contract(typeof value === "bigint" && value >= -BigInt(maximumTimestampMicroseconds));
  contract(timeBase !== null && typeof timeBase === "object" &&
    Number.isInteger(timeBase.numerator) && timeBase.numerator >= 1 &&
    Number.isInteger(timeBase.denominator) && timeBase.denominator >= 1);
  const scaled = value * BigInt(timeBase.numerator) * 1_000_000n /
    BigInt(timeBase.denominator);
  if (name === "duration") {
    contract(scaled >= 1n && scaled <= BigInt(maximumDurationMicroseconds));
  } else {
    contract(scaled >= (allowNoPTS ? -BigInt(maximumTimestampMicroseconds) : 0n) &&
      scaled <= BigInt(maximumTimestampMicroseconds));
  }
  return scaled;
}

class FFmpegH264Decoder {
  #module;
  #api;
  #stream;
  #closed = false;
  #drained = false;
  #frameCount = 0;

  constructor(module, api, stream) {
    this.#module = module;
    this.#api = api;
    this.#stream = stream;
  }

  decode(accessUnit) {
    this.#requireOpen();
    if (this.#drained || accessUnit === null || typeof accessUnit !== "object" ||
        !(accessUnit.data instanceof Uint8Array) || accessUnit.data.byteLength < 1 ||
        accessUnit.data.byteLength > maximumAccessUnitBytes ||
        typeof accessUnit.keyFrame !== "boolean") {
      throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.invalidArgument);
    }
    let pts;
    let dts;
    let duration;
    try {
      pts = microseconds(accessUnit.pts, accessUnit.timeBase, "PTS");
      dts = microseconds(accessUnit.dts, accessUnit.timeBase, "DTS", { allowNoPTS: true });
      duration = microseconds(accessUnit.duration, accessUnit.timeBase, "duration");
      const bytes = heap(this.#module);
      const capacity = integer(this.#call("inputCapacity"), 1, maximumAccessUnitBytes);
      const pointer = integer(this.#call("inputPointer"), 1, 0xffffffff);
      contract(accessUnit.data.byteLength <= capacity &&
        pointer <= bytes.byteLength - accessUnit.data.byteLength);
      bytes.set(accessUnit.data, pointer);
      this.#invoke("send", [
        accessUnit.data.byteLength,
        pts,
        dts,
        duration,
        accessUnit.keyFrame ? 1 : 0,
      ], FFmpegH264DecoderErrorCode.accessUnit);
      return this.#receive(false);
    } catch (error) {
      if (error instanceof FFmpegH264DecoderError) throw error;
      this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    } finally {
      accessUnit.data.fill(0);
    }
  }

  flush() {
    this.#requireOpen();
    if (this.#drained) {
      throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.state);
    }
    this.#invoke("flush", [], FFmpegH264DecoderErrorCode.decode);
    this.#drained = true;
    try { return this.#receive(true); } catch (error) {
      if (error instanceof FFmpegH264DecoderError) throw error;
      this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    }
  }

  reset() {
    this.#requireOpen();
    this.#invoke("reset", [], FFmpegH264DecoderErrorCode.state);
    this.#drained = false;
    this.#frameCount = 0;
  }

  memoryBytes() {
    this.#requireOpen();
    try { return heap(this.#module).byteLength; } catch (_) {
      this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#api.close(); } catch (_) { /* terminal cleanup is best-effort */ }
  }

  #receive(draining) {
    const output = [];
    for (let calls = 0; calls <= maximumFramesPerCall; calls += 1) {
      const event = this.#call("receive");
      if (!Number.isInteger(event)) this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
      if (event < 0) this.#nativeFailure(event, FFmpegH264DecoderErrorCode.decode);
      if (event === 1) {
        if (output.length === maximumFramesPerCall) {
          this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
        }
        output.push(this.#copyFrame());
        continue;
      }
      if ((!draining && event !== 0) || (draining && event !== 2)) {
        this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
      }
      return Object.freeze(output);
    }
    this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
  }

  #copyFrame() {
    const width = integer(this.#call("width"), 2, 1920);
    const height = integer(this.#call("height"), 2, 1080);
    contract(width === this.#stream.codedWidth && height === this.#stream.codedHeight &&
      (width & 1) === 0 && (height & 1) === 0);
    const interlaced = integer(this.#call("interlaced"), 0, 1) === 1;
    const topFieldFirst = integer(this.#call("topFieldFirst"), 0, 1) === 1;

    const reportedSARNumerator = integer(
      this.#call("sampleAspectRatioNumerator"), 0, 0x7fffffff,
    );
    const reportedSARDenominator = integer(
      this.#call("sampleAspectRatioDenominator"), 0, 0x7fffffff,
    );
    contract((reportedSARNumerator === 0 && reportedSARDenominator <= 1) ||
      (reportedSARNumerator > 0 && reportedSARDenominator > 0 &&
        isEquivalentBlurayRate(
          reportedSARNumerator,
          reportedSARDenominator,
          this.#stream.sampleAspectRatio.numerator,
          this.#stream.sampleAspectRatio.denominator,
        )));

    const pts = this.#call("pts");
    const duration = this.#call("duration");
    contract(typeof pts === "bigint" && pts >= 0n &&
      pts <= BigInt(maximumTimestampMicroseconds) && typeof duration === "bigint" &&
      duration >= 1n && duration <= BigInt(maximumDurationMicroseconds));
    const timestamp = Number(pts);
    const durationNumber = Number(duration);
    contract(Number.isSafeInteger(timestamp) && Number.isSafeInteger(durationNumber));

    const yLength = width * height;
    const chromaWidth = width / 2;
    const chromaHeight = height / 2;
    const chromaLength = chromaWidth * chromaHeight;
    const data = new Uint8Array(yLength + 2 * chromaLength);
    try {
      this.#copyPlane(data, 0, 0, width, height);
      this.#copyPlane(data, yLength, 1, chromaWidth, chromaHeight);
      this.#copyPlane(data, yLength + chromaLength, 2, chromaWidth, chromaHeight);
    } catch (error) {
      data.fill(0);
      throw error;
    }
    const nextCount = integer(this.#call("frameCount"), 1, 0x7fffffff);
    contract(nextCount === this.#frameCount + 1);
    this.#frameCount = nextCount;
    return Object.freeze({
      format: "I420",
      data,
      layout: Object.freeze([
        Object.freeze({ offset: 0, stride: width }),
        Object.freeze({ offset: yLength, stride: chromaWidth }),
        Object.freeze({ offset: yLength + chromaLength, stride: chromaWidth }),
      ]),
      codedWidth: width,
      codedHeight: height,
      visibleRect: Object.freeze({ x: 0, y: 0, width, height }),
      displayWidth: this.#stream.displayWidth,
      displayHeight: this.#stream.displayHeight,
      sampleAspectRatio: this.#stream.sampleAspectRatio,
      timestamp,
      duration: durationNumber,
      scanMode: this.#stream.scanMode,
      interlaced,
      topFieldFirst,
      keyFrame: integer(this.#call("keyFrame"), 0, 1) === 1,
    });
  }

  #copyPlane(destination, destinationOffset, plane, width, height) {
    const bytes = heap(this.#module);
    const pointer = integer(this.#call("planePointer", plane), 1, 0xffffffff);
    const stride = integer(this.#call("planeStride", plane), width, 8192);
    contract(pointer <= bytes.byteLength - ((height - 1) * stride + width));
    for (let row = 0; row < height; row += 1) {
      destination.set(
        bytes.subarray(pointer + row * stride, pointer + row * stride + width),
        destinationOffset + row * width,
      );
    }
  }

  #call(name, ...args) {
    try { return this.#api[name](...args); } catch (_) {
      this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    }
  }

  #invoke(name, args, operationCode) {
    const result = this.#call(name, ...args);
    if (!Number.isInteger(result)) this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    if (result < 0) this.#nativeFailure(result, operationCode);
    if (result !== 0) this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
  }

  #nativeFailure(result, fallback) {
    const error = this.#call("errorCode");
    if (!Number.isInteger(error) || error < 1 || error > 9 || result !== -error) {
      this.#fatal(FFmpegH264DecoderErrorCode.moduleContract);
    }
    this.#fatal(nativeErrors[error] ?? fallback);
  }

  #requireOpen() {
    if (this.#closed) throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.state);
  }

  #fatal(code) {
    this.close();
    throw new FFmpegH264DecoderError(code);
  }
}

export async function createFFmpegH264Decoder(options) {
  if (options === null || typeof options !== "object" ||
      typeof options.moduleFactory !== "function") {
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.invalidArgument);
  }
  let stream;
  try { stream = validateStream(options.videoStreamMetadata); } catch (_) {
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.invalidArgument);
  }
  let module;
  try { module = await options.moduleFactory(); } catch (_) {
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.moduleLoad);
  }
  if (module === null || (typeof module !== "object" && typeof module !== "function")) {
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.moduleContract);
  }
  let api;
  try {
    api = bindNative(module);
    heap(module);
  } catch (_) {
    try { module[nativeExports.close]?.(); } catch (_) {}
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.moduleContract);
  }
  const decoder = new FFmpegH264Decoder(module, api, stream);
  try {
    const scanMode = stream.scanMode === BlurayScanMode.interlaced ? 1 : 0;
    const result = api.open(
      stream.codedWidth,
      stream.codedHeight,
      scanMode,
      stream.frameRateNumerator,
      stream.frameRateDenominator,
    );
    if (!Number.isInteger(result)) throw new ContractViolation();
    if (result < 0) {
      const error = api.errorCode();
      if (!Number.isInteger(error) || error < 1 || error > 9 || result !== -error) {
        throw new ContractViolation();
      }
      decoder.close();
      throw new FFmpegH264DecoderError(nativeErrors[error] ?? FFmpegH264DecoderErrorCode.setup);
    }
    contract(result === 0 && api.inputCapacity() === maximumAccessUnitBytes &&
      Number.isInteger(api.inputPointer()) && api.inputPointer() > 0);
    heap(module);
    return decoder;
  } catch (error) {
    decoder.close();
    if (error instanceof FFmpegH264DecoderError) throw error;
    throw new FFmpegH264DecoderError(FFmpegH264DecoderErrorCode.moduleContract);
  }
}
