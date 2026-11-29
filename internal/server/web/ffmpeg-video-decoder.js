"use strict";

import {
  BlurayScanMode,
  blurayDisplayGeometry,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
} from "./bluray-video-mode.js";

const maximumWasmHeapBytes = 512 * 1024 * 1024;
const maximumAccessUnitBytes = 4 * 1024 * 1024;
// The Worker reserves the 32 microseconds immediately above the public
// 24-hour bound for packets whose container presentation timestamp is absent.
const maximumTimestampMicroseconds = 24 * 60 * 60 * 1_000_000 + 32;
const maximumDurationMicroseconds = 2_000_000;
const maximumFramesPerCall = 16;
const avNoPTS = -(1n << 63n);

const nativeExports = Object.freeze({
  open: "_laserweb_ffmpeg_video_decoder_open",
  inputPointer: "_laserweb_ffmpeg_video_decoder_input_pointer",
  inputCapacity: "_laserweb_ffmpeg_video_decoder_input_capacity",
  send: "_laserweb_ffmpeg_video_decoder_send",
  receive: "_laserweb_ffmpeg_video_decoder_receive",
  flush: "_laserweb_ffmpeg_video_decoder_flush",
  reset: "_laserweb_ffmpeg_video_decoder_reset",
  close: "_laserweb_ffmpeg_video_decoder_close",
  errorCode: "_laserweb_ffmpeg_video_decoder_error_code",
  codec: "_laserweb_ffmpeg_video_decoder_codec",
  frameCount: "_laserweb_ffmpeg_video_decoder_frame_count",
  width: "_laserweb_ffmpeg_video_decoder_width",
  height: "_laserweb_ffmpeg_video_decoder_height",
  interlaced: "_laserweb_ffmpeg_video_decoder_interlaced",
  topFieldFirst: "_laserweb_ffmpeg_video_decoder_top_field_first",
  sampleAspectRatioNumerator:
    "_laserweb_ffmpeg_video_decoder_sample_aspect_ratio_numerator",
  sampleAspectRatioDenominator:
    "_laserweb_ffmpeg_video_decoder_sample_aspect_ratio_denominator",
  keyFrame: "_laserweb_ffmpeg_video_decoder_key_frame",
  pixelFormat: "_laserweb_ffmpeg_video_decoder_pixel_format",
  bitDepth: "_laserweb_ffmpeg_video_decoder_bit_depth",
  bytesPerSample: "_laserweb_ffmpeg_video_decoder_bytes_per_sample",
  planePointer: "_laserweb_ffmpeg_video_decoder_plane_pointer",
  planeStride: "_laserweb_ffmpeg_video_decoder_plane_stride",
  planeWidth: "_laserweb_ffmpeg_video_decoder_plane_width",
  planeHeight: "_laserweb_ffmpeg_video_decoder_plane_height",
  planeRowBytes: "_laserweb_ffmpeg_video_decoder_plane_row_bytes",
  pts: "_laserweb_ffmpeg_video_decoder_pts",
  duration: "_laserweb_ffmpeg_video_decoder_duration",
});

export const FFmpegVideoDecoderErrorCode = Object.freeze({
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
  [FFmpegVideoDecoderErrorCode.invalidArgument]: "The video fallback argument is invalid",
  [FFmpegVideoDecoderErrorCode.moduleLoad]: "The video fallback could not be loaded",
  [FFmpegVideoDecoderErrorCode.moduleContract]: "The video fallback returned invalid data",
  [FFmpegVideoDecoderErrorCode.state]: "The video fallback entered an invalid state",
  [FFmpegVideoDecoderErrorCode.component]: "The FFmpeg video decoder is unavailable",
  [FFmpegVideoDecoderErrorCode.setup]: "The FFmpeg video decoder could not be initialized",
  [FFmpegVideoDecoderErrorCode.memory]: "The video fallback exceeded bounded memory",
  [FFmpegVideoDecoderErrorCode.accessUnit]: "The video fallback rejected an access unit",
  [FFmpegVideoDecoderErrorCode.decode]: "The video fallback could not decode the stream",
  [FFmpegVideoDecoderErrorCode.format]: "The video fallback produced an unsupported frame",
  [FFmpegVideoDecoderErrorCode.timing]: "The video fallback produced invalid timing",
});

const nativeErrors = Object.freeze({
  1: FFmpegVideoDecoderErrorCode.state,
  2: FFmpegVideoDecoderErrorCode.invalidArgument,
  3: FFmpegVideoDecoderErrorCode.component,
  4: FFmpegVideoDecoderErrorCode.setup,
  5: FFmpegVideoDecoderErrorCode.memory,
  6: FFmpegVideoDecoderErrorCode.accessUnit,
  7: FFmpegVideoDecoderErrorCode.decode,
  8: FFmpegVideoDecoderErrorCode.format,
  9: FFmpegVideoDecoderErrorCode.timing,
});

export class FFmpegVideoDecoderError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(messages, code)
      ? code : FFmpegVideoDecoderErrorCode.moduleContract;
    super(messages[safe]);
    this.name = "FFmpegVideoDecoderError";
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
  const codecIDs = Object.freeze({ h264: 1, hevc: 2, vc1: 3, mpeg2video: 4, mpeg1video: 5 });
  const codec = codecIDs[stream.videoCodec];
  contract(codec !== undefined);
  const codedWidth = integer(stream.codedWidth, 2, 3840);
  const codedHeight = integer(stream.codedHeight, 2, 2160);
  const bitDepth = integer(stream.bitDepth, 8, 10);
  contract((codedWidth & 1) === 0 && (codedHeight & 1) === 0 &&
    stream.chroma === "4:2:0" &&
    ((stream.pixelFormat === "yuv420p" && bitDepth === 8) ||
      (stream.pixelFormat === "yuv420p10le" && bitDepth === 10)) &&
    (stream.videoCodec === "hevc" || bitDepth === 8));
  const frameRateNumerator = integer(stream.frameRateNumerator, 1, 0x7fffffff);
  const frameRateDenominator = integer(stream.frameRateDenominator, 1, 0x7fffffff);
  const scanMode = scanModeForStream(stream);
  contract(matchBlurayVideoMode({
    rasterWidth: codedWidth,
    rasterHeight: codedHeight,
    scanMode,
    frameRateNumerator,
    frameRateDenominator,
    videoCodec: stream.videoCodec,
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
  const geometry = blurayDisplayGeometry(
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
    codec,
    codedWidth,
    codedHeight,
    bitDepth,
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

class FFmpegVideoDecoder {
  #module;
  #api;
  #stream;
  #closed = false;
  #drained = false;
  #submitted = false;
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
      throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.invalidArgument);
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
      ], FFmpegVideoDecoderErrorCode.accessUnit);
      this.#submitted = true;
      return this.#receive(false);
    } catch (error) {
      if (error instanceof FFmpegVideoDecoderError) throw error;
      this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
    } finally {
      accessUnit.data.fill(0);
    }
  }

  flush() {
    this.#requireOpen();
    if (this.#drained) {
      throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.state);
    }
    if (!this.#submitted) {
      this.#drained = true;
      return Object.freeze([]);
    }
    this.#invoke("flush", [], FFmpegVideoDecoderErrorCode.decode);
    this.#drained = true;
    try { return this.#receive(true); } catch (error) {
      if (error instanceof FFmpegVideoDecoderError) throw error;
      this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
    }
  }

  reset() {
    this.#requireOpen();
    this.#invoke("reset", [], FFmpegVideoDecoderErrorCode.state);
    this.#drained = false;
    this.#submitted = false;
    this.#frameCount = 0;
  }

  memoryBytes() {
    this.#requireOpen();
    try { return heap(this.#module).byteLength; } catch (_) {
      this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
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
      if (!Number.isInteger(event)) this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
      if (event < 0) this.#nativeFailure(event, FFmpegVideoDecoderErrorCode.decode);
      if (event === 1) {
        if (output.length === maximumFramesPerCall) {
          this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
        }
        output.push(this.#copyFrame());
        continue;
      }
      if ((!draining && event !== 0) || (draining && event !== 2)) {
        this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
      }
      if (draining) output.sort((left, right) => left.timestamp - right.timestamp);
      return Object.freeze(output);
    }
    this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
  }

  #copyFrame() {
    const width = integer(this.#call("width"), 2, 3840);
    const height = integer(this.#call("height"), 2, 2160);
    contract(width === this.#stream.codedWidth && height === this.#stream.codedHeight &&
      (width & 1) === 0 && (height & 1) === 0 &&
      this.#call("codec") === this.#stream.codec);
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

    const bytesPerSample = integer(this.#call("bytesPerSample"), 1, 2);
    const bitDepth = integer(this.#call("bitDepth"), 8, 10);
    const pixelFormat = integer(this.#call("pixelFormat"), 1, 2);
    contract(bitDepth === this.#stream.bitDepth &&
      bytesPerSample === (bitDepth === 10 ? 2 : 1) &&
      pixelFormat === (bitDepth === 10 ? 2 : 1));
    const yLength = width * height * bytesPerSample;
    const chromaWidth = width / 2;
    const chromaHeight = height / 2;
    const chromaLength = chromaWidth * chromaHeight * bytesPerSample;
    const data = new Uint8Array(yLength + 2 * chromaLength);
    try {
      this.#copyPlane(data, 0, 0, width, height, bytesPerSample);
      this.#copyPlane(data, yLength, 1, chromaWidth, chromaHeight, bytesPerSample);
      this.#copyPlane(
        data, yLength + chromaLength, 2, chromaWidth, chromaHeight, bytesPerSample,
      );
    } catch (error) {
      data.fill(0);
      throw error;
    }
    const nextCount = integer(this.#call("frameCount"), 1, 0x7fffffff);
    contract(nextCount === this.#frameCount + 1);
    this.#frameCount = nextCount;
    return Object.freeze({
      format: bitDepth === 10 ? "I420P10" : "I420",
      data,
      layout: Object.freeze([
        Object.freeze({ offset: 0, stride: width * bytesPerSample }),
        Object.freeze({ offset: yLength, stride: chromaWidth * bytesPerSample }),
        Object.freeze({ offset: yLength + chromaLength, stride: chromaWidth * bytesPerSample }),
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

  #copyPlane(destination, destinationOffset, plane, width, height, bytesPerSample) {
    const bytes = heap(this.#module);
    const rowBytes = width * bytesPerSample;
    const pointer = integer(this.#call("planePointer", plane), 1, 0xffffffff);
    const stride = integer(this.#call("planeStride", plane), rowBytes, 8192);
    contract(this.#call("planeWidth", plane) === width &&
      this.#call("planeHeight", plane) === height &&
      this.#call("planeRowBytes", plane) === rowBytes &&
      pointer <= bytes.byteLength - ((height - 1) * stride + rowBytes));
    for (let row = 0; row < height; row += 1) {
      destination.set(
        bytes.subarray(pointer + row * stride, pointer + row * stride + rowBytes),
        destinationOffset + row * rowBytes,
      );
    }
  }

  #call(name, ...args) {
    try { return this.#api[name](...args); } catch (_) {
      this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
    }
  }

  #invoke(name, args, operationCode) {
    const result = this.#call(name, ...args);
    if (!Number.isInteger(result)) this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
    if (result < 0) this.#nativeFailure(result, operationCode);
    if (result !== 0) this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
  }

  #nativeFailure(result, fallback) {
    const error = this.#call("errorCode");
    if (!Number.isInteger(error) || error < 1 || error > 9 || result !== -error) {
      this.#fatal(FFmpegVideoDecoderErrorCode.moduleContract);
    }
    this.#fatal(nativeErrors[error] ?? fallback);
  }

  #requireOpen() {
    if (this.#closed) throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.state);
  }

  #fatal(code) {
    this.close();
    throw new FFmpegVideoDecoderError(code);
  }
}

export async function createFFmpegVideoDecoder(options) {
  if (options === null || typeof options !== "object" ||
      typeof options.moduleFactory !== "function") {
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.invalidArgument);
  }
  let stream;
  try { stream = validateStream(options.videoStreamMetadata); } catch (_) {
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.invalidArgument);
  }
  let module;
  try { module = await options.moduleFactory(); } catch (_) {
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.moduleLoad);
  }
  if (module === null || (typeof module !== "object" && typeof module !== "function")) {
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.moduleContract);
  }
  let api;
  try {
    api = bindNative(module);
    heap(module);
  } catch (_) {
    try { module[nativeExports.close]?.(); } catch (_) {}
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.moduleContract);
  }
  const decoder = new FFmpegVideoDecoder(module, api, stream);
  try {
    const scanMode = stream.scanMode === BlurayScanMode.interlaced ? 1 : 0;
    const result = api.open(
      stream.codec,
      stream.codedWidth,
      stream.codedHeight,
      scanMode,
      stream.frameRateNumerator,
      stream.frameRateDenominator,
      stream.bitDepth,
    );
    if (!Number.isInteger(result)) throw new ContractViolation();
    if (result < 0) {
      const error = api.errorCode();
      if (!Number.isInteger(error) || error < 1 || error > 9 || result !== -error) {
        throw new ContractViolation();
      }
      decoder.close();
      throw new FFmpegVideoDecoderError(nativeErrors[error] ?? FFmpegVideoDecoderErrorCode.setup);
    }
    contract(result === 0 && api.inputCapacity() === maximumAccessUnitBytes &&
      Number.isInteger(api.inputPointer()) && api.inputPointer() > 0);
    heap(module);
    return decoder;
  } catch (error) {
    decoder.close();
    if (error instanceof FFmpegVideoDecoderError) throw error;
    throw new FFmpegVideoDecoderError(FFmpegVideoDecoderErrorCode.moduleContract);
  }
}
