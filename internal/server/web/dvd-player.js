"use strict";

import { createSectorReadBlocksHook } from "./wasm-sector-bridge.js";

const minimumInt64 = -(1n << 63n);
const maximumInt64 = (1n << 63n) - 1n;
const maximumFrameCount = 0x7fffffff;
const maximumVideoDimension = 4096;
const maximumVideoPixels = 4096 * 2160;
const maximumAudioChannels = 8;
const maximumAudioSamples = 16384;
const minimumAudioRate = 8000;
const maximumAudioRate = 192000;
const maximumTitleCount = 99;
const maximumDurationMilliseconds = 24 * 60 * 60 * 1000;
const maximumStreamBitRate = 100_000_000;

const nativeExports = Object.freeze({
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
});

export const DVDPlayerErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  moduleLoad: "module_load_failed",
  moduleContract: "module_contract_error",
  notOpen: "not_open",
  closed: "closed",
  open: "open_failed",
  playerState: "player_state_error",
  decoderComponent: "decoder_component_missing",
  dvdStructureOpen: "dvd_structure_open_failed",
  decoderOption: "decoder_option_error",
  unsupportedStream: "unsupported_stream",
  decoderSetup: "decoder_setup_failed",
  decoderMemory: "decoder_memory_failed",
  pump: "pump_failed",
  seek: "seek_failed",
  titleSelection: "title_selection_failed",
  sectorRead: "sector_read_failed",
});

const errorMessages = Object.freeze({
  [DVDPlayerErrorCode.invalidArgument]: "The DVD player argument is invalid",
  [DVDPlayerErrorCode.moduleLoad]: "The DVD decoder could not be loaded",
  [DVDPlayerErrorCode.moduleContract]: "The DVD decoder returned invalid data",
  [DVDPlayerErrorCode.notOpen]: "The DVD player is not open",
  [DVDPlayerErrorCode.closed]: "The DVD player is closed",
  [DVDPlayerErrorCode.open]: "The DVD title could not be opened",
  [DVDPlayerErrorCode.playerState]: "The DVD player entered an invalid state",
  [DVDPlayerErrorCode.decoderComponent]: "A required DVD decoder component is unavailable",
  [DVDPlayerErrorCode.dvdStructureOpen]: "The DVD-Video structure could not be opened",
  [DVDPlayerErrorCode.decoderOption]: "The DVD decoder rejected its fixed options",
  [DVDPlayerErrorCode.unsupportedStream]: "The DVD title does not contain supported video and audio streams",
  [DVDPlayerErrorCode.decoderSetup]: "The DVD audio or video decoder could not be initialized",
  [DVDPlayerErrorCode.decoderMemory]: "The DVD decoder could not allocate bounded working memory",
  [DVDPlayerErrorCode.pump]: "The DVD decoder could not continue",
  [DVDPlayerErrorCode.seek]: "The DVD title could not seek to that position",
  [DVDPlayerErrorCode.titleSelection]: "The selected DVD title could not be opened",
  [DVDPlayerErrorCode.sectorRead]: "The DVD drive could not provide media data",
});

// These values are LASERWEB's small C ABI enum, not raw AVERROR values. Keep
// the mapping bounded to errors laserweb_dvd_player_open can return.
const nativeOpenErrorCodes = Object.freeze({
  1: DVDPlayerErrorCode.playerState,
  2: DVDPlayerErrorCode.invalidArgument,
  3: DVDPlayerErrorCode.decoderComponent,
  4: DVDPlayerErrorCode.dvdStructureOpen,
  5: DVDPlayerErrorCode.decoderOption,
  6: DVDPlayerErrorCode.unsupportedStream,
  7: DVDPlayerErrorCode.decoderSetup,
  8: DVDPlayerErrorCode.decoderMemory,
});

export class DVDPlayerError extends Error {
  constructor(code) {
    const safeCode = Object.hasOwn(errorMessages, code)
      ? code
      : DVDPlayerErrorCode.moduleContract;
    super(errorMessages[safeCode]);
    this.name = "DVDPlayerError";
    this.code = safeCode;
  }
}

class ContractViolation extends Error {}

function contract(condition) {
  if (!condition) throw new ContractViolation();
}

function invalidArgument() {
  throw new DVDPlayerError(DVDPlayerErrorCode.invalidArgument);
}

function bindNativeAPI(module) {
  const api = {};
  for (const [name, symbol] of Object.entries(nativeExports)) {
    let implementation;
    try {
      implementation = module[symbol];
    } catch (_) {
      throw new ContractViolation();
    }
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
  contract(bytes.byteLength === bytes.buffer.byteLength);
  contract(floats.byteLength === bytes.byteLength && floats.length * 4 === bytes.byteLength);
  return { bytes, floats };
}

function safeCloseModule(module) {
  try {
    const close = module?.[nativeExports.close];
    if (typeof close === "function") close.call(module);
  } catch (_) {
    // Loading and contract errors remain sanitized even when cleanup fails.
  }
}

function requireInteger(value, minimum, maximum) {
  contract(Number.isInteger(value) && value >= minimum && value <= maximum);
  return value;
}

function requireInt64(value, { nonnegative = false } = {}) {
  contract(typeof value === "bigint" && value >= minimumInt64 && value <= maximumInt64);
  if (nonnegative) contract(value >= 0n);
  return value;
}

function copyRows(heap, pointer, stride, rowBytes, rows) {
  requireInteger(pointer, 1, 0xffffffff);
  requireInteger(stride, rowBytes, 0x7fffffff);
  contract(Number.isSafeInteger(rowBytes) && rowBytes > 0);
  contract(Number.isSafeInteger(rows) && rows > 0);
  const finalRow = pointer + (rows - 1) * stride;
  const end = finalRow + rowBytes;
  contract(Number.isSafeInteger(finalRow) && Number.isSafeInteger(end));
  contract(end <= heap.byteLength);
  const outputLength = rowBytes * rows;
  contract(Number.isSafeInteger(outputLength));
  const output = new Uint8Array(outputLength);
  for (let row = 0; row < rows; row += 1) {
    const start = pointer + row * stride;
    output.set(heap.subarray(start, start + rowBytes), row * rowBytes);
  }
  return output;
}

function frozenCounts(kind, videoFrameCount, audioFrameCount) {
  return Object.freeze({ kind, videoFrameCount, audioFrameCount });
}

class DVDPlayer {
  #module;
  #api;
  #device;
  #bridge;
  #opened = false;
  #closed = false;
  #nativeClosed = false;
  #videoFrameCount = 0;
  #audioFrameCount = 0;

  constructor(module, api, device, bridge) {
    this.#module = module;
    this.#api = api;
    this.#device = device;
    this.#bridge = bridge;
  }

  open(title) {
    this.#requireUsable();
    if (!Number.isInteger(title) || title < 1 || title > 99) invalidArgument();
    if (this.#opened) this.#fatal(DVDPlayerErrorCode.open);
    this.#requireActiveDevice();
    this.#bridge.failed = false;

    let result;
    try {
      result = this.#api.open(title);
    } catch (_) {
      this.#fatal(this.#bridge.failed ? DVDPlayerErrorCode.sectorRead : DVDPlayerErrorCode.open);
    }
    if (!Number.isInteger(result)) this.#fatal(DVDPlayerErrorCode.moduleContract);
    if (result < 0) this.#nativeFailure(result, DVDPlayerErrorCode.open);
    if (result !== 0 || this.#bridge.failed) {
      this.#fatal(this.#bridge.failed
        ? DVDPlayerErrorCode.sectorRead
        : DVDPlayerErrorCode.moduleContract);
    }

    try {
      contract(this.#callGetter("errorCode") === 0);
      const counts = this.#readCounts(0);
      contract(counts.video === 0 && counts.audio === 0);
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
    this.#opened = true;
    try {
      return this.#readMetadata(title);
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
  }

  pump(maxPackets) {
    this.#requireUsable();
    if (!this.#opened) throw new DVDPlayerError(DVDPlayerErrorCode.notOpen);
    if (!Number.isInteger(maxPackets) || maxPackets < 1 || maxPackets > 64) {
      invalidArgument();
    }
    this.#requireActiveDevice();
    this.#bridge.failed = false;

    let event;
    try {
      event = this.#api.pump(maxPackets);
    } catch (_) {
      this.#fatal(this.#bridge.failed ? DVDPlayerErrorCode.sectorRead : DVDPlayerErrorCode.pump);
    }
    if (!Number.isInteger(event)) this.#fatal(DVDPlayerErrorCode.moduleContract);
    if (event < 0) this.#nativeFailure(event, DVDPlayerErrorCode.pump);
    if (this.#bridge.failed) this.#fatal(DVDPlayerErrorCode.sectorRead);

    try {
      const counts = this.#readCounts(event);
      let result;
      if (event === 0) {
        result = frozenCounts("yield", counts.video, counts.audio);
      } else if (event === 1) {
        result = this.#copyVideo(counts);
      } else if (event === 2) {
        result = this.#copyAudio(counts);
      } else if (event === 3) {
        result = frozenCounts("eof", counts.video, counts.audio);
      } else {
        throw new ContractViolation();
      }
      this.#videoFrameCount = counts.video;
      this.#audioFrameCount = counts.audio;
      return result;
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
  }

  seek(positionSeconds) {
    this.#requireUsable();
    if (!this.#opened) throw new DVDPlayerError(DVDPlayerErrorCode.notOpen);
    if (typeof positionSeconds !== "number" || !Number.isFinite(positionSeconds) ||
        positionSeconds < 0 || positionSeconds > maximumDurationMilliseconds / 1000) {
      invalidArgument();
    }
    const metadata = this.status();
    const positionMilliseconds = Math.round(positionSeconds * 1000);
    if (!metadata.seekable || positionMilliseconds > metadata.durationMilliseconds) {
      invalidArgument();
    }
    this.#requireActiveDevice();
    this.#bridge.failed = false;

    let result;
    try {
      result = this.#api.seek(positionMilliseconds);
    } catch (_) {
      this.#fatal(this.#bridge.failed ? DVDPlayerErrorCode.sectorRead : DVDPlayerErrorCode.seek);
    }
    if (!Number.isInteger(result)) this.#fatal(DVDPlayerErrorCode.moduleContract);
    if (result < 0) this.#nativeFailure(result, DVDPlayerErrorCode.seek);
    if (result !== 0 || this.#bridge.failed) {
      this.#fatal(this.#bridge.failed
        ? DVDPlayerErrorCode.sectorRead
        : DVDPlayerErrorCode.moduleContract);
    }
    try {
      contract(this.#callGetter("errorCode") === 0);
      const counts = this.#readCounts(0);
      contract(counts.video === this.#videoFrameCount && counts.audio === this.#audioFrameCount);
      return this.#readMetadata(metadata.currentTitle, positionMilliseconds);
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
  }

  selectTitle(title) {
    this.#requireUsable();
    if (!this.#opened) throw new DVDPlayerError(DVDPlayerErrorCode.notOpen);
    const metadata = this.status();
    if (!Number.isInteger(title) || title < 1 || title > metadata.titleCount) {
      invalidArgument();
    }
    this.#requireActiveDevice();
    this.#bridge.failed = false;

    let result;
    try {
      result = this.#api.selectTitle(title);
    } catch (_) {
      this.#fatal(this.#bridge.failed
        ? DVDPlayerErrorCode.sectorRead
        : DVDPlayerErrorCode.titleSelection);
    }
    if (!Number.isInteger(result)) this.#fatal(DVDPlayerErrorCode.moduleContract);
    if (result < 0) this.#nativeFailure(result, DVDPlayerErrorCode.titleSelection);
    if (result !== 0 || this.#bridge.failed) {
      this.#fatal(this.#bridge.failed
        ? DVDPlayerErrorCode.sectorRead
        : DVDPlayerErrorCode.moduleContract);
    }
    this.#videoFrameCount = 0;
    this.#audioFrameCount = 0;
    try {
      contract(this.#callGetter("errorCode") === 0);
      const counts = this.#readCounts(0);
      contract(counts.video === 0 && counts.audio === 0);
      const selected = this.#readMetadata(title, 0);
      contract(selected.titleCount === metadata.titleCount);
      return selected;
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
  }

  status() {
    this.#requireUsable();
    if (!this.#opened) throw new DVDPlayerError(DVDPlayerErrorCode.notOpen);
    try {
      return this.#readMetadata();
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#opened = false;
    this.#bridge.enabled = false;
    this.#closeNative();
  }

  #requireUsable() {
    if (this.#closed) throw new DVDPlayerError(DVDPlayerErrorCode.closed);
  }

  #requireActiveDevice() {
    let active;
    try {
      active = this.#device.active;
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.sectorRead);
    }
    if (active === false) this.#fatal(DVDPlayerErrorCode.sectorRead);
  }

  #closeNative() {
    if (this.#nativeClosed) return;
    this.#nativeClosed = true;
    try {
      this.#api.close();
    } catch (_) {
      // close is best-effort and idempotent at the adapter boundary.
    }
  }

  #fatal(code) {
    this.#closed = true;
    this.#opened = false;
    this.#bridge.enabled = false;
    this.#closeNative();
    throw new DVDPlayerError(code);
  }

  #nativeFailure(result, operationCode) {
    let nativeError;
    try {
      nativeError = this.#callGetter("errorCode");
    } catch (_) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
    if (!Number.isInteger(nativeError) || nativeError < 1 || nativeError > 13 ||
        result !== -nativeError) {
      this.#fatal(DVDPlayerErrorCode.moduleContract);
    }
    if (this.#bridge.failed) this.#fatal(DVDPlayerErrorCode.sectorRead);
    const publicCode = operationCode === DVDPlayerErrorCode.open
      ? (nativeOpenErrorCodes[nativeError] ?? operationCode)
      : operationCode;
    this.#fatal(publicCode);
  }

  #callGetter(name, ...arguments_) {
    try {
      return this.#api[name](...arguments_);
    } catch (_) {
      throw new ContractViolation();
    }
  }

  #readCounts(event) {
    const video = requireInteger(this.#callGetter("videoFrameCount"), 0, maximumFrameCount);
    const audio = requireInteger(this.#callGetter("audioFrameCount"), 0, maximumFrameCount);
    const expectedVideo = this.#videoFrameCount + (event === 1 ? 1 : 0);
    const expectedAudio = this.#audioFrameCount + (event === 2 ? 1 : 0);
    contract(video === expectedVideo && audio === expectedAudio);
    return { video, audio };
  }

  #readMetadata(expectedTitle, expectedPositionMilliseconds) {
    const titleCount = requireInteger(this.#callGetter("titleCount"), 1, maximumTitleCount);
    const currentTitle = requireInteger(this.#callGetter("currentTitle"), 1, titleCount);
    const durationMilliseconds = requireInteger(
      this.#callGetter("durationMilliseconds"), 0, maximumDurationMilliseconds,
    );
    const positionMilliseconds = requireInteger(
      this.#callGetter("positionMilliseconds"), 0, maximumDurationMilliseconds,
    );
    contract(durationMilliseconds === 0
      ? positionMilliseconds === 0
      : positionMilliseconds <= durationMilliseconds);
    if (expectedTitle !== undefined) contract(currentTitle === expectedTitle);
    if (expectedPositionMilliseconds !== undefined) {
      contract(positionMilliseconds === expectedPositionMilliseconds);
    }
    const videoCodec = Object.freeze({ 1: "mpeg1video", 2: "mpeg2video" })[
      requireInteger(this.#callGetter("videoCodec"), 1, 2)
    ];
    const audioCodec = Object.freeze({
      1: "pcm_dvd",
      2: "ac3",
      3: "mp1",
      4: "mp2",
      5: "dts",
    })[requireInteger(this.#callGetter("audioCodec"), 1, 5)];
    contract(videoCodec !== undefined && audioCodec !== undefined);
    const width = requireInteger(this.#callGetter("videoCodedWidth"), 1, maximumVideoDimension);
    const height = requireInteger(this.#callGetter("videoCodedHeight"), 1, maximumVideoDimension);
    contract(width * height <= maximumVideoPixels);
    const videoBitRate = requireInteger(
      this.#callGetter("videoBitRate"), 0, maximumStreamBitRate,
    );
    const channels = requireInteger(
      this.#callGetter("audioStreamChannels"), 1, maximumAudioChannels,
    );
    const sampleRate = requireInteger(
      this.#callGetter("audioStreamSampleRate"), minimumAudioRate, maximumAudioRate,
    );
    const audioBitRate = requireInteger(
      this.#callGetter("audioBitRate"), 0, maximumStreamBitRate,
    );
    return Object.freeze({
      titleCount,
      currentTitle,
      durationMilliseconds,
      positionMilliseconds,
      durationSeconds: durationMilliseconds / 1000,
      positionSeconds: positionMilliseconds / 1000,
      seekable: durationMilliseconds > 0,
      media: Object.freeze({
        container: "dvd-video",
        video: Object.freeze({
          codec: videoCodec,
          decoder: "ffmpeg-wasm",
          width,
          height,
          bitRate: videoBitRate,
          pixelFormat: "yuv420p",
        }),
        audio: Object.freeze({
          codec: audioCodec,
          decoder: "ffmpeg-wasm",
          channels,
          sampleRate,
          bitRate: audioBitRate,
          outputFormat: "f32-planar",
        }),
      }),
    });
  }

  #readTiming() {
    const pts = requireInt64(this.#callGetter("framePTS"));
    const duration = requireInt64(this.#callGetter("frameDuration"), { nonnegative: true });
    const numerator = requireInteger(
      this.#callGetter("timeBaseNumerator"), 1, maximumFrameCount,
    );
    const denominator = requireInteger(
      this.#callGetter("timeBaseDenominator"), 1, maximumFrameCount,
    );
    return {
      pts,
      duration,
      timeBase: Object.freeze({ numerator, denominator }),
    };
  }

  #copyVideo(counts) {
    const width = requireInteger(this.#callGetter("videoWidth"), 1, maximumVideoDimension);
    const height = requireInteger(this.#callGetter("videoHeight"), 1, maximumVideoDimension);
    contract(width * height <= maximumVideoPixels);
    contract(this.#callGetter("videoFormat") === 0);

    let sarNumerator = requireInteger(
      this.#callGetter("videoSARNumerator"), 0, maximumFrameCount,
    );
    let sarDenominator = requireInteger(
      this.#callGetter("videoSARDenominator"), 1, maximumFrameCount,
    );
    if (sarNumerator === 0) {
      contract(sarDenominator === 1);
      sarNumerator = 1;
      sarDenominator = 1;
    } else if (sarNumerator < sarDenominator) {
      contract(Math.floor(width * sarNumerator / sarDenominator) > 0);
    } else {
      contract(Math.floor(height * sarDenominator / sarNumerator) > 0);
    }

    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);
    const descriptors = [
      [width, height],
      [chromaWidth, chromaHeight],
      [chromaWidth, chromaHeight],
    ].map(([rowBytes, rows], plane) => ({
      pointer: this.#callGetter("videoPlanePointer", plane),
      stride: this.#callGetter("videoLinesize", plane),
      rowBytes,
      rows,
    }));
    const { bytes } = heapViews(this.#module);
    const copied = descriptors.map(({ pointer, stride, rowBytes, rows }) =>
      copyRows(bytes, pointer, stride, rowBytes, rows));
    const timing = this.#readTiming();
    const planes = Object.freeze({ y: copied[0], u: copied[1], v: copied[2] });
    return Object.freeze({
      kind: "video",
      width,
      height,
      sampleAspectRatio: Object.freeze({
        numerator: sarNumerator,
        denominator: sarDenominator,
      }),
      format: "yuv420p",
      planes,
      ...timing,
      videoFrameCount: counts.video,
      audioFrameCount: counts.audio,
    });
  }

  #copyAudio(counts) {
    const channels = requireInteger(
      this.#callGetter("audioChannels"), 1, maximumAudioChannels,
    );
    const sampleRate = requireInteger(
      this.#callGetter("audioSampleRate"), minimumAudioRate, maximumAudioRate,
    );
    contract(this.#callGetter("audioFormat") === 8);
    const samples = requireInteger(this.#callGetter("audioSamples"), 1, maximumAudioSamples);
    const pointers = Array.from({ length: channels }, (_, channel) =>
      this.#callGetter("audioPlanePointer", channel));
    const { floats, bytes } = heapViews(this.#module);
    const byteCount = samples * Float32Array.BYTES_PER_ELEMENT;
    const planes = pointers.map(pointer => {
      requireInteger(pointer, 1, 0xffffffff);
      contract(pointer % Float32Array.BYTES_PER_ELEMENT === 0);
      contract(pointer <= bytes.byteLength - byteCount);
      const first = pointer / Float32Array.BYTES_PER_ELEMENT;
      const output = Float32Array.from(floats.subarray(first, first + samples));
      contract(output.every(Number.isFinite));
      return output;
    });
    const timing = this.#readTiming();
    return Object.freeze({
      kind: "audio",
      channels,
      sampleRate,
      format: "f32-planar",
      planes: Object.freeze(planes),
      samples,
      ...timing,
      videoFrameCount: counts.video,
      audioFrameCount: counts.audio,
    });
  }
}

// The generated /dvd-player.mjs factory is deliberately injected here. This
// keeps module loading in the Worker and makes this trust boundary testable
// without shipping a generated binary in the source tree.
export async function createDVDPlayer(options) {
  if (options === null || typeof options !== "object" ||
      typeof options.moduleFactory !== "function" ||
      options.device === null || typeof options.device !== "object" ||
      typeof options.device.readBlocks !== "function") {
    invalidArgument();
  }

  let sectorHook;
  try {
    sectorHook = createSectorReadBlocksHook({
      device: options.device,
      readEpoch: options.readEpoch ?? 1n,
    });
  } catch (_) {
    invalidArgument();
  }

  const bridge = { enabled: false, failed: false };
  const moduleOptions = {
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
    laserwebSectorBridgeError() {
      bridge.failed = true;
    },
  };

  let module;
  try {
    module = await options.moduleFactory(moduleOptions);
  } catch (_) {
    throw new DVDPlayerError(DVDPlayerErrorCode.moduleLoad);
  }
  if (module === null || (typeof module !== "object" && typeof module !== "function")) {
    throw new DVDPlayerError(DVDPlayerErrorCode.moduleContract);
  }

  let api;
  try {
    api = bindNativeAPI(module);
    heapViews(module);
    contract(!bridge.failed);
  } catch (_) {
    safeCloseModule(module);
    throw new DVDPlayerError(DVDPlayerErrorCode.moduleContract);
  }
  bridge.enabled = true;
  return new DVDPlayer(module, api, options.device, bridge);
}
