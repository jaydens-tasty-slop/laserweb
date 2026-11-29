"use strict";

import {
  BlurayScanMode,
  blurayDisplayGeometry,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
} from "./bluray-video-mode.js";

export const debugOverlayRefreshMS = 250;
// Keep one fixed look-ahead-sized window visible. At the current refresh rate
// this represents the two seconds of media the main thread is allowed to
// schedule ahead of playback.
const pipelineHistoryBlockCount = 2 * 1000 / debugOverlayRefreshMS;

const legacyCounterNames = new Set([
  "videoRendered",
  "videoDropped",
  "audioScheduled",
]);
const blurayCounterNames = Object.freeze([
  "videoPacketsDemuxed",
  "videoChunksSubmitted",
  "videoFramesDecoded",
  "videoFramesTransferred",
  "videoFramesWorkerDropped",
  "videoFramesReceived",
  "videoFramesRendered",
  "videoFramesMainDropped",
  "videoFramesClosed",
  "videoDecodeErrors",
  "videoPTSRegressions",
  "audioFramesDecoded",
  "audioSamplesDecoded",
  "audioFramesScheduled",
  "audioSamplesScheduled",
  "audioFramesEnded",
  "audioSamplesEnded",
  "audioDecodeErrors",
  "audioUnderruns",
  "wsBytesSent",
  "wsBytesReceived",
  "scsiExecSent",
  "scsiResultsReceived",
  "transportErrors",
  "dataInBytes",
]);
const blurayCounterNameSet = new Set(blurayCounterNames);
const blurayWorkerCounterNames = Object.freeze([
  "videoPacketsDemuxed",
  "videoChunksSubmitted",
  "videoFramesDecoded",
  "videoFramesTransferred",
  "videoFramesWorkerDropped",
  "videoDecodeErrors",
  "videoPTSRegressions",
  "audioFramesDecoded",
  "audioSamplesDecoded",
]);
const blurayOptionalWorkerCounterNames = Object.freeze([
  "audioDecodeErrors",
  "audioUnderruns",
]);
const blurayGaugeLimits = Object.freeze({
  videoDecodeQueueSize: 4,
  videoEncodedBytesQueued: 8 * 1024 * 1024,
  videoDemuxQueueSize: 32,
  videoDemuxBytesQueued: 8 * 1024 * 1024,
  // Native decoders may hold ten Worker frames and twelve reservations
  // (media-worker.js maxNativeBlurayPendingVideoFrames plus two credits).
  videoFramesPending: 10,
  videoFramesOutstanding: 12,
  videoMainQueueSize: 2,
  audioFramesPending: 32,
  audioBufferedMilliseconds: 1200,
  wsBufferedBytes: 64 * 1024,
  wasmHeapBytes: 192 * 1024 * 1024,
  // This diagnostic is aggregate-only. Retaining media payload is never valid.
  retainedMediaPayloadBytes: 0,
});
const blurayGaugeNames = Object.freeze(Object.keys(blurayGaugeLimits));
const blurayGaugeNameSet = new Set(blurayGaugeNames);
const blurayWorkerGaugeNames = new Set([
  "videoDecodeQueueSize",
  "videoEncodedBytesQueued",
  "videoDemuxQueueSize",
  "videoDemuxBytesQueued",
  "videoFramesPending",
  "videoFramesOutstanding",
  "wasmHeapBytes",
  "retainedMediaPayloadBytes",
]);
const blurayStreamFields = Object.freeze([
  "kind",
  "container",
  "decoderBackend",
  "videoCodec",
  "profileSpace",
  "tierFlag",
  "profileIDC",
  "compatibilityByte",
  "compatibilityFlags",
  "constraintIndicatorFlags",
  "levelIDC",
  "codedWidth",
  "codedHeight",
  "pixelFormat",
  "bitDepth",
  "scanMode",
  "displayAspectRatio",
  "fieldOrder",
  "dynamicRangeType",
  "colorSpace",
  "crFlag",
  "hdrPlusFlag",
  "frameRateNumerator",
  "frameRateDenominator",
  "avgFrameRateNumerator",
  "avgFrameRateDenominator",
  "realFrameRateNumerator",
  "realFrameRateDenominator",
  "audioCodec",
  "audioDecoderBackend",
  "audioSampleRate",
  "audioChannels",
  "audioChannelLayout",
  "audioChannelLayoutMask",
  "audioOutputFormat",
]);
const transportCounterNames = Object.freeze([
  "wsBytesSent",
  "wsBytesReceived",
  "scsiExecSent",
  "scsiResultsReceived",
  "transportErrors",
  "dataInBytes",
]);
const dvdPerformanceFields = Object.freeze([
  "pumpCalls", "pumpMilliseconds", "maximumPumpMilliseconds",
  "outputFrames", "outputMilliseconds", "maximumOutputMilliseconds",
  "readCommands", "readBytes", "readMilliseconds", "waitMilliseconds",
  "serviceMilliseconds", "maximumReadMilliseconds", "prefetchHits", "prefetchDiscards",
]);
const packagingFields = Object.freeze([
  "audioPackets", "audioSamples", "audioClippedSamples", "maximumAudioPeak",
  "maximumAudioGapSamples", "maximumAudioOverlapSamples", "videoSamplesPending",
  "audioSamplesPending", "fragments", "repairedVideoTimestamps",
]);
function validBufferResize(event, maximumBytes) {
  return exactObjectKeys(event, ["sequence", "atMS", "reason", "previousBytes", "targetBytes",
    "previousSeconds", "targetSeconds"]) &&
    Number.isSafeInteger(event.sequence) && event.sequence > 0 &&
    Number.isFinite(event.atMS) && event.atMS >= 0 &&
    ["startup", "low-audio", "read-stall", "stable", "bitrate", "playback-rate"].includes(event.reason) &&
    ["previousBytes", "targetBytes"].every(name => Number.isSafeInteger(event[name]) &&
      event[name] >= 0 && event[name] <= maximumBytes) &&
    Number.isFinite(event.previousSeconds) && event.previousSeconds >= 0 && event.previousSeconds <= 6 &&
    Number.isFinite(event.targetSeconds) && event.targetSeconds >= 0.75 && event.targetSeconds <= 6;
}

const dvdVideoCodecs = Object.freeze({ mpeg1video: "MPEG-1 Video", mpeg2video: "MPEG-2 Video" });
const dvdAudioCodecs = Object.freeze({
  pcm_dvd: "Linear PCM", ac3: "Dolby Digital (AC-3)",
  mp1: "MPEG Layer I", mp2: "MPEG Layer II", dts: "DTS",
});
const transportStates = new Set(["idle", "connecting", "ready", "stopping", "closed", "failed"]);
const appStates = new Set([
  "idle", "waiting-disc", "acquiring", "manual", "sector-proof", "dvd-playback", "bluray-playback",
  "drive-busy", "protected",
]);
const playbackStates = new Set([
  "stopped", "preparing", "decoding", "playing", "paused", "seeking", "complete", "failed",
]);
const seekStates = new Set(["idle", "scrubbing", "pending"]);
const pipelineStages = new Set([
  "idle", "acquiring", "inquiry", "test-unit-ready", "get-configuration",
  "read-capacity", "check-protection", "load-player", "open-title",
  "classify-bluray", "demux-decode", "paused", "seeking", "complete", "failed",
]);
const directions = new Set(["forward", "reverse"]);
const playbackRates = new Set([1, 2, 4, 8, 16]);
const errorCategories = new Set([
  "automatic_playback_failed", "fullscreen_unavailable", "lease_release_failed",
  "sector_proof_failed", "lease_keepalive_failed", "dvd_playback_failed",
  "drive_refresh_failed", "media_worker_arm_failed", "mailbox_capability_failed",
  "protocol_failure", "command_rejected_locally", "connection_failed",
  "websocket_transport_error", "worker_protocol_failure", "dvd_playback_metadata_failed",
  "dvd_playback_state_failed", "dvd_playback_reset_failed", "dvd_video_output_failed",
  "dvd_audio_output_failed", "media_worker_protocol_failure", "transport_worker_failed",
  "transport_worker_message_failed", "media_worker_failed", "media_worker_message_failed",
  "connection_rejected", "drive_takeover_unavailable", "drive_takeover_failed",
  "playback_rejected", "playback_unavailable", "dvd_control_failed", "resume_unavailable",
  "title_playback_failed", "pairing_failed", "playback_control_failed", "pairing_is_required",
  "transport_metrics_rejected", "media_metrics_rejected",
]);
const errorCodes = new Set([
  "browser_stop", "disc_protected_or_unknown", "drive_busy", "dvd_playback_failure",
  "media_worker_failure", "missing_av_output", "no_media", "not_paired", "pairing_failed",
  "seek_failed", "socket_closed", "takeover_incomplete",
]);
const errorStages = new Set([
  "check-protection", "coordinator", "decode", "load-player", "open-title", "output",
  "probe", "runtime", "seek", "transport",
]);
const maximumCount = Number.MAX_SAFE_INTEGER;

const blurayTransportStates = new Set(["idle", "connecting", "ready", "stopping", "closed", "failed"]);
const blurayAppStates = new Set(["idle", "acquiring", "dvd-playback", "bluray-playback"]);
const blurayPlaybackStates = new Set(["stopped", "preparing", "decoding", "playing", "failed"]);
const blurayPipelineStages = new Set([
  "idle", "acquiring", "classify-bluray", "load-player", "open-title",
  "demux-decode", "complete", "failed",
]);
const blurayDecoderStates = new Set(["unconfigured", "configured", "closed", "failed"]);
const blurayAudioContextStates = new Set(["unavailable", "suspended", "running", "closed"]);

function boundedInteger(value, maximum = maximumCount) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : 0;
}

function boundedNumber(value, maximum) {
  return Number.isFinite(value) && value >= 0 && value <= maximum ? value : 0;
}

function safeState(value, allowed, fallback) {
  return typeof value === "string" && allowed.has(value) ? value : fallback;
}

function safeErrorToken(value) {
  if (typeof value !== "string") return "";
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
}

function addCount(current, amount) {
  const increment = boundedInteger(amount);
  return Math.min(maximumCount, current + increment);
}

function formatCount(value) {
  return boundedInteger(value).toLocaleString("en-US");
}

function formatBytes(value) {
  const bytes = boundedInteger(value);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function formatTime(seconds) {
  const value = Math.floor(boundedNumber(seconds, 24 * 60 * 60));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainder = String(value % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}`
    : `${minutes}:${remainder}`;
}

function formatBitRate(value) {
  if (value === 0) return "bitrate unknown";
  if (value < 1_000_000) return `${Math.round(value / 1000)} kbps`;
  return `${(value / 1_000_000).toFixed(2)} Mbps`;
}

function formatBlurayVideoCodec(stream) {
  if (stream.videoCodec === "h264") {
    const profile = stream.profileIDC.toString(16).padStart(2, "0");
    const compatibility = stream.compatibilityByte.toString(16).padStart(2, "0");
    const level = stream.levelIDC.toString(16).padStart(2, "0");
    return `H.264 avc1.${profile}${compatibility}${level}`;
  }
  const profileSpace = ["", "A", "B", "C"][stream.profileSpace];
  let constraints = stream.constraintIndicatorFlags;
  while (constraints.length > 2 && constraints.endsWith("00")) {
    constraints = constraints.slice(0, -2);
  }
  return `HEVC hev1.${profileSpace}${stream.profileIDC}.` +
    `${stream.compatibilityFlags.toString(16).toUpperCase()}.` +
    `${stream.tierFlag === 1 ? "H" : "L"}${stream.levelIDC}.${constraints}`;
}

function formatBlurayVideoSignal(stream) {
  if (stream.videoCodec !== "hevc") return "";
  const dynamicRange = ["SDR", "HDR10", "Dolby Vision"][stream.dynamicRangeType];
  const colorSpace = ["unspecified", "BT.709", "BT.2020"][stream.colorSpace];
  return ` ${dynamicRange} ${colorSpace} cr=${Number(stream.crFlag)} ` +
    `hdr10+=${Number(stream.hdrPlusFlag)}`;
}

function formatBlurayDecoder(stream) {
  if (stream.decoderBackend === "webcodecs-h264") return "WebCodecs H.264";
  if (stream.decoderBackend === "webcodecs-hevc") return "WebCodecs HEVC";
  if (stream.decoderBackend === "media-source-h264") return "Native H.264 + audio";
  if (stream.decoderBackend === "media-source-hevc") return "Native HEVC + audio";
  return `FFmpeg WASM ${stream.videoCodec === "hevc" ? "HEVC" : "H.264"} fallback`;
}

function normalizedStreamInfo(value) {
  if (value === null) return null;
  const video = value?.video;
  const audio = value?.audio;
  if (value?.container !== "dvd-video" || !Object.hasOwn(dvdVideoCodecs, video?.codec) ||
      video.decoder !== "ffmpeg-wasm" || video.pixelFormat !== "yuv420p" ||
      !Number.isInteger(video.width) || video.width < 1 || video.width > 720 ||
      !Number.isInteger(video.height) || video.height < 1 || video.height > 576 ||
      !Number.isSafeInteger(video.bitRate) || video.bitRate < 0 ||
      video.bitRate > 100_000_000 || !Object.hasOwn(dvdAudioCodecs, audio?.codec) ||
      audio.decoder !== "ffmpeg-wasm" || audio.outputFormat !== "f32-planar" ||
      !Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > 8 ||
      ![48000, 96000].includes(audio.sampleRate) || !Number.isSafeInteger(audio.bitRate) ||
      audio.bitRate < 0 || audio.bitRate > 100_000_000) {
    return undefined;
  }
  const sar = video.sampleAspectRatio;
  if (sar !== undefined && (sar === null || typeof sar !== "object" ||
      !Number.isInteger(sar.numerator) || sar.numerator < 1 ||
      sar.numerator > 0x7fffffff || !Number.isInteger(sar.denominator) ||
      sar.denominator < 1 || sar.denominator > 0x7fffffff)) {
    return undefined;
  }
  const frameRate = video.frameRate ?? 0;
  if (!Number.isFinite(frameRate) || frameRate < 0 || frameRate > 120) return undefined;
  return Object.freeze({
    container: value.container,
    video: Object.freeze({
      codec: video.codec,
      decoder: video.decoder,
      width: video.width,
      height: video.height,
      bitRate: video.bitRate,
      pixelFormat: video.pixelFormat,
      sampleAspectRatio: sar === undefined ? null : Object.freeze({
        numerator: sar.numerator,
        denominator: sar.denominator,
      }),
      frameRate,
    }),
    audio: Object.freeze({
      codec: audio.codec,
      decoder: audio.decoder,
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      bitRate: audio.bitRate,
      outputFormat: audio.outputFormat,
    }),
  });
}

function exactObjectKeys(value, names) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === names.length && names.every(name => Object.hasOwn(value, name));
}

function boundedPositiveInteger(value, maximum = 0x7fffffff) {
  return Number.isInteger(value) && value >= 1 && value <= maximum;
}

function normalizedBlurayStream(value) {
  const h264 = value?.videoCodec === "h264";
  const hevc = value?.videoCodec === "hevc";
  const decoderBackendMatchesCodec =
    (h264 && (value.decoderBackend === "webcodecs-h264" ||
      value.decoderBackend === "ffmpeg-wasm-h264" || value.decoderBackend === "media-source-h264")) ||
    (hevc && (value.decoderBackend === "webcodecs-hevc" ||
      value.decoderBackend === "ffmpeg-wasm-hevc" || value.decoderBackend === "media-source-hevc"));
  const codecMetadataIsValid =
    Number.isInteger(value?.profileSpace) && value.profileSpace >= 0 &&
    value.profileSpace <= 3 && Number.isInteger(value?.tierFlag) &&
    value.tierFlag >= 0 && value.tierFlag <= 1 &&
    Number.isInteger(value?.compatibilityFlags) && value.compatibilityFlags >= 0 &&
    value.compatibilityFlags <= 0xffffffff &&
    typeof value?.constraintIndicatorFlags === "string" &&
    /^[0-9A-F]{12}$/.test(value.constraintIndicatorFlags) &&
    Number.isInteger(value?.dynamicRangeType) && value.dynamicRangeType >= 0 &&
    value.dynamicRangeType <= 2 && Number.isInteger(value?.colorSpace) &&
    value.colorSpace >= 0 && value.colorSpace <= 2 &&
    typeof value?.crFlag === "boolean" && typeof value?.hdrPlusFlag === "boolean" &&
    (h264
      ? value.profileSpace === 0 && value.tierFlag === 0 &&
        value.compatibilityFlags === value.compatibilityByte &&
        value.constraintIndicatorFlags === "000000000000" &&
        value.pixelFormat === "yuv420p" && value.bitDepth === 8 &&
        value.dynamicRangeType === 0 && !value.crFlag && !value.hdrPlusFlag
      : hevc && value.profileSpace === 0 && value.tierFlag === 1 &&
        value.profileIDC === 2 && value.compatibilityByte === 0 &&
        value.levelIDC === 153 &&
        value.pixelFormat === "yuv420p10le" && value.bitDepth === 10 &&
        value.dynamicRangeType !== 2);
  if (!exactObjectKeys(value, blurayStreamFields) || value.kind !== "clear-bluray" ||
      value.container !== "bluray-m2ts" || !decoderBackendMatchesCodec ||
      !codecMetadataIsValid || !Object.values(BlurayScanMode).includes(value.scanMode) ||
      !["unknown", "progressive", "tt", "bb", "tb", "bt"].includes(value.fieldOrder) ||
      value.displayAspectRatio === null || typeof value.displayAspectRatio !== "object" ||
      value.audioCodec !== "ac3" || value.audioDecoderBackend !== "ffmpeg-wasm" ||
      value.audioOutputFormat !== "f32-planar" ||
      !boundedPositiveInteger(value.profileIDC, 255) ||
      !Number.isInteger(value.compatibilityByte) || value.compatibilityByte < 0 ||
      value.compatibilityByte > 255 || !boundedPositiveInteger(value.levelIDC, 255) ||
      !boundedPositiveInteger(value.audioSampleRate, 192000) || value.audioSampleRate < 8000 ||
      !Number.isInteger(value.audioChannels)) {
    return undefined;
  }
  const layouts = new Map([
    [1, [{ name: "mono", mask: 0x4 }]],
    [2, [{ name: "stereo", mask: 0x3 }]],
    [6, [{ name: "5.1(side)", mask: 0x60f }, { name: "5.1(back)", mask: 0x3f }]],
  ]);
  const layout = layouts.get(value.audioChannels);
  if (layout === undefined || !layout.some(candidate =>
    value.audioChannelLayout === candidate.name &&
      value.audioChannelLayoutMask === candidate.mask)) return undefined;
  const rates = [
    [value.frameRateNumerator, value.frameRateDenominator],
    [value.avgFrameRateNumerator, value.avgFrameRateDenominator],
    [value.realFrameRateNumerator, value.realFrameRateDenominator],
  ];
  if (rates.some(rate => !rate.every(value => boundedPositiveInteger(value))) ||
      matchBlurayVideoMode({
    rasterWidth: value.codedWidth,
    rasterHeight: value.codedHeight,
    scanMode: value.scanMode,
    frameRateNumerator: rates[0][0],
    frameRateDenominator: rates[0][1],
    videoCodec: value.videoCodec,
  }) === null || blurayDisplayGeometry(
    value.codedWidth,
    value.codedHeight,
    value.displayAspectRatio.numerator,
    value.displayAspectRatio.denominator,
  ) === null || rates.slice(1).some(rate =>
    !isEquivalentBlurayRate(...rates[0], ...rate) &&
      !(value.scanMode === BlurayScanMode.interlaced &&
        isEquivalentBlurayRate(rates[0][0] * 2, rates[0][1], ...rate)))) {
    return undefined;
  }
  return Object.freeze({
    ...Object.fromEntries(blurayStreamFields.map(name => [name, value[name]])),
    displayAspectRatio: Object.freeze({ ...value.displayAspectRatio }),
  });
}

function zeroValues(names) {
  return Object.fromEntries(names.map(name => [name, 0]));
}

function formatMeasuredRate(ready, videoRate, audioRate) {
  if (!ready) return "sampling";
  if (videoRate === 0 && audioRate === 0) return "idle";
  return `${videoRate.toFixed(1)}v+${audioRate.toFixed(1)}a frames/s`;
}

function nominalVideoRate(current, media, bluray) {
  if (current.playbackRate !== 1) return 0;
  if (bluray.stream !== null) {
    return bluray.stream.frameRateNumerator / bluray.stream.frameRateDenominator;
  }
  return media.streamInfo?.video?.frameRate ?? 0;
}

function diagnoseBottleneck(current, media, transport, bluray) {
  if (current.playback !== "playing" && current.playback !== "decoding") return "inactive";
  if (current.playbackRate !== 1) return "disabled during trick play";
  const target = nominalVideoRate(current, media, bluray);
  if (target <= 0) return "target frame rate unavailable";
  if (!media.mediaRateReady || !media.outputRateReady || !transport.rateReady) {
    return "sampling";
  }
  const audioTarget = bluray.stream === null ? 0 : bluray.stream.audioSampleRate / 1536;
  if (audioTarget > 0 && current.audioBufferedSeconds < 0.08 &&
      media.audioDecodeRate < audioTarget * 0.8) {
    return "audio decoder / supply";
  }
  if (media.videoOutputRate >= target * 0.9) return "none (presentation is keeping pace)";
  if (media.videoDecodeRate < target * 0.9 &&
      (bluray.gauges.videoDecodeQueueSize > 0 ||
        bluray.gauges.videoFramesOutstanding > 0 ||
        media.videoSubmitRate > media.videoDecodeRate)) {
    return "video decoder throughput";
  }
  if (media.videoDecodeRate > 0 && media.videoOutputRate < media.videoDecodeRate * 0.75) {
    return "main-thread presentation";
  }
  if (bluray.stream === null) {
    if (media.dvdWaitFraction > 0.25) return "sector read latency";
    return "decode / output preparation / supply";
  }
  if (media.videoDemuxRate === 0 && transport.discReadRate > 0) return "demux";
  if (transport.discReadRate === 0 && media.videoDemuxRate === 0) return "SCSI/read starvation";
  return "upstream supply / cadence";
}

function writeDiagnostics(element, lines, pipelineHistory) {
  const document = element.ownerDocument;
  if (typeof document?.createTextNode !== "function" ||
      typeof document?.createElement !== "function" ||
      typeof element.replaceChildren !== "function") {
    element.textContent = lines.join("\n");
    return;
  }
  const blockLine = lines.findIndex(line => line.startsWith("blocks "));
  if (blockLine < 0) {
    element.textContent = lines.join("\n");
    return;
  }
  const nodes = [document.createTextNode(`${lines.slice(0, blockLine).join("\n")}\nblocks `)];
  const stageNames = new Map([
    ["⬜", "idle"], ["🟦", "scsi"], ["🟪", "demux"],
    ["🟨", "decode"], ["🟩", "played"], ["🟥", "starved"],
  ]);
  for (const block of pipelineHistory) {
    const cell = document.createElement("span");
    cell.className = "debug-pipeline-block";
    cell.dataset.stage = stageNames.get(block) ?? "idle";
    cell.setAttribute("aria-hidden", "true");
    cell.textContent = "■";
    nodes.push(cell);
  }
  nodes.push(document.createTextNode(
    `  oldest→newest; furthest observed stage per 250ms sample\n${lines.slice(blockLine + 1).join("\n")}`,
  ));
  element.replaceChildren(...nodes);
}

function normalizeSnapshot(value) {
  const input = value !== null && typeof value === "object" ? value : {};
  const rate = playbackRates.has(input.playbackRate) ? input.playbackRate : 1;
  return {
    transport: safeState(input.transport, transportStates, "idle"),
    app: safeState(input.app, appStates, "idle"),
    playback: safeState(input.playback, playbackStates, "stopped"),
    seek: safeState(input.seek, seekStates, "idle"),
    playbackRate: rate,
    direction: safeState(input.direction, directions, "forward"),
    title: boundedInteger(input.title, 99),
    titleCount: boundedInteger(input.titleCount, 99),
    positionSeconds: boundedNumber(input.positionSeconds, 24 * 60 * 60),
    durationSeconds: boundedNumber(input.durationSeconds, 24 * 60 * 60),
    playbackEpoch: boundedInteger(input.playbackEpoch, 0x7fffffff),
    videoQueued: boundedInteger(input.videoQueued, 64),
    videoOutput: ["video-element", "bundled-video"].includes(input.videoOutput) ? input.videoOutput : "canvas",
    videoAudioSkewMilliseconds: Number.isFinite(input.videoAudioSkewMilliseconds) &&
      Math.abs(input.videoAudioSkewMilliseconds) <= 10_000 ? input.videoAudioSkewMilliseconds : null,
    audioQueued: boundedInteger(input.audioQueued, 256),
    audioBufferedSeconds: boundedNumber(input.audioBufferedSeconds, 60),
    audioClock: input.audioClock === "media-element" ? "media-element" : "web-audio",
    nativeAudioCodec: ["fpcm", "opus"].includes(input.nativeAudioCodec) ? input.nativeAudioCodec : null,
    videoDecoderPreference: input.videoDecoderPreference === "software" ? "software" : "auto",
    pipelineStage: safeState(input.pipelineStage, pipelineStages, "idle"),
    fullscreen: {
      path: safeState(input.fullscreen?.path, new Set(["standard", "ios-video", "unavailable"]), "unavailable"),
      phase: safeState(input.fullscreen?.phase,
        new Set(["idle", "preparing", "ready", "requesting", "active", "failed"]), "idle"),
      readyState: boundedInteger(input.fullscreen?.readyState, 4),
      videoWidth: boundedInteger(input.fullscreen?.videoWidth, 4096),
      videoHeight: boundedInteger(input.fullscreen?.videoHeight, 4096),
      supportsFullscreen: input.fullscreen?.supportsFullscreen === true,
      captureMode: safeState(input.fullscreen?.captureMode, new Set(["none", "manual", "automatic"]), "none"),
      directFrames: boundedInteger(input.fullscreen?.directFrames, 0x7fffffff),
      copiedFrames: boundedInteger(input.fullscreen?.copiedFrames, 0x7fffffff),
      lastError: safeState(input.fullscreen?.lastError, new Set(["none", "Error", "InvalidStateError",
        "NotAllowedError", "NotSupportedError", "SecurityError", "AbortError", "TypeError", "TimeoutError"]), "none"),
    },
  };
}

export function createDebugOverlay({
  element,
  snapshot,
  poll = () => {},
  intervalMS = debugOverlayRefreshMS,
  snapshotIntervalMS = 0,
  nowFn = () => performance.now(),
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
} = {}) {
  if (element === null || typeof element !== "object" || typeof snapshot !== "function" ||
      typeof poll !== "function" || typeof setIntervalFn !== "function" ||
      typeof clearIntervalFn !== "function" || typeof nowFn !== "function" || !Number.isFinite(intervalMS) ||
      intervalMS < debugOverlayRefreshMS || !Number.isFinite(snapshotIntervalMS) || snapshotIntervalMS < 0) {
    throw new TypeError("debug overlay configuration is invalid");
  }

  const counters = Object.fromEntries([...legacyCounterNames].map(name => [name, 0]));
  const transport = Object.fromEntries(transportCounterNames.map(name => [name, 0]));
  transport.wsBufferedBytes = 0;
  transport.wsReceiveRate = 0;
  transport.discReadRate = 0;
  transport.scsiRequestRate = 0;
  transport.rateReady = false;
  const media = {
    videoFramesDecoded: 0,
    audioFramesDecoded: 0,
    trickVideoFramesDropped: 0,
    streamInfo: null,
    videoDecodeRate: 0,
    audioDecodeRate: 0,
    videoOutputRate: 0,
    audioOutputRate: 0,
    videoDemuxRate: 0,
    videoSubmitRate: 0,
    reportedVideoDecoderBackend: null,
    mediaRateReady: false,
    outputRateReady: false,
    dvdPerformance: null,
    dvdVideoOutput: "pending",
    dvdWaitFraction: 0,
    buffering: null,
    packaging: null,
  };
  const bluray = {
    stream: null,
    finished: false,
    states: {
      transport: "idle",
      app: "idle",
      playback: "stopped",
      pipelineStage: "idle",
      decoder: "unconfigured",
      decoderConfigSupported: false,
      decoderCanaryPassed: false,
      audioContext: "unavailable",
    },
    counters: zeroValues(blurayCounterNames),
    gauges: zeroValues(blurayGaugeNames),
    peaks: zeroValues(blurayGaugeNames),
  };
  let transportSampled = false;
  let transportRateReady = false;
  let mediaSampled = false;
  let mediaRateReady = false;
  let outputSampled = false;
  let outputRateReady = false;
  let sampledVideoRendered = 0;
  let sampledAudioScheduled = 0;
  let outputSampleMS = null;
  let mediaSampleMS = null;
  let transportSampleMS = null;
  let sampledPipelineSCSIRequests = 0;
  let sampledPipelineDemuxed = 0;
  let sampledPipelineSubmitted = 0;
  let sampledPipelineRendered = 0;
  const pipelineHistory = Array(pipelineHistoryBlockCount).fill("⬜");
  let connection = 0;
  let lastError = "none";
  let timer = null;
  let snapshotPublishedAtMS = -Infinity;

  element.hidden = true;
  element.setAttribute("aria-hidden", "true");

  function writeSnapshotDataset(encoded) {
    if (element.dataset !== null && typeof element.dataset === "object") {
      if (encoded === null) delete element.dataset.snapshot;
      else element.dataset.snapshot = encoded;
      return;
    }
    if (encoded === null) {
      if (typeof element.removeAttribute === "function") element.removeAttribute("data-snapshot");
    } else {
      element.setAttribute("data-snapshot", encoded);
    }
  }

  function publishBluraySnapshot(force = false) {
    if (bluray.stream === null) {
      writeSnapshotDataset(null);
      snapshotPublishedAtMS = -Infinity;
      return;
    }
    // Frame callbacks still update the scalar counters immediately. Batch the
    // expensive JSON/DOM export independently of whether the overlay is open.
    const nowMS = nowFn();
    if (!force && nowMS - snapshotPublishedAtMS < snapshotIntervalMS) return;
    snapshotPublishedAtMS = nowMS;
    const current = normalizeSnapshot(snapshot());
    // Rebuild from scalar allowlists. No packet, PCM plane, or VideoFrame passed
    // by a worker can be retained by this aggregate-only diagnostics object.
    writeSnapshotDataset(JSON.stringify({
      version: 1,
      stream: Object.fromEntries(blurayStreamFields.map(name => [name, bluray.stream[name]])),
      states: {
        transport: bluray.states.transport,
        app: bluray.states.app,
        playback: bluray.states.playback,
        pipelineStage: bluray.states.pipelineStage,
        decoder: bluray.states.decoder,
        decoderConfigSupported: bluray.states.decoderConfigSupported,
        decoderCanaryPassed: bluray.states.decoderCanaryPassed,
        audioContext: bluray.states.audioContext,
      },
      counters: Object.fromEntries(
        blurayCounterNames.map(name => [name, bluray.counters[name]]),
      ),
      gauges: Object.fromEntries(blurayGaugeNames.map(name => [name, bluray.gauges[name]])),
      peaks: Object.fromEntries(blurayGaugeNames.map(name => [name, bluray.peaks[name]])),
      ...(media.packaging === null ? {} : {packaging: {...media.packaging}}),
      ...(["video-element", "bundled-video"].includes(current.videoOutput) ? { presentation: {
        output: current.videoOutput,
        videoAudioSkewMilliseconds: current.videoAudioSkewMilliseconds,
        ...(current.videoOutput === "bundled-video" ? {audioClock: current.audioClock,
          audioCodec: current.nativeAudioCodec, bufferedAheadSeconds: current.audioBufferedSeconds} : {}),
      } } : {}),
    }));
  }

  function synchronizeBlurayPlaybackState(current) {
    if (bluray.stream === null || bluray.finished) return;
    bluray.states.transport = safeState(current.transport, blurayTransportStates, "idle");
    bluray.states.app = current.app === "dvd-playback"
      ? "bluray-playback" : safeState(current.app, blurayAppStates, "idle");
    bluray.states.playback = blurayPlaybackStates.has(current.playback)
      ? current.playback
      : current.playback === "complete" ? "stopped" : "decoding";
    bluray.states.pipelineStage = blurayPipelineStages.has(current.pipelineStage)
      ? current.pipelineStage
      : ["paused", "seeking"].includes(current.pipelineStage) ? "demux-decode" : "idle";
    bluray.gauges.videoMainQueueSize = Math.min(2, current.videoQueued);
    bluray.gauges.audioFramesPending = Math.min(32, current.audioQueued);
    bluray.gauges.audioBufferedMilliseconds = current.audioClock === "media-element" ? 0 : Math.min(
      1200, Math.max(0, Math.ceil(current.audioBufferedSeconds * 1000)),
    );
    for (const name of ["videoMainQueueSize", "audioFramesPending", "audioBufferedMilliseconds"]) {
      bluray.peaks[name] = Math.max(bluray.peaks[name], bluray.gauges[name]);
    }
    publishBluraySnapshot();
  }

  function render() {
    if (element.hidden) { publishBluraySnapshot(true); return; }
    const current = normalizeSnapshot(snapshot());
    synchronizeBlurayPlaybackState(current);
    publishBluraySnapshot(true);
    const title = current.title > 0 && current.titleCount > 0
      ? `${current.title}/${current.titleCount}` : "—";
    const rate = Number.isInteger(current.playbackRate)
      ? String(current.playbackRate) : current.playbackRate.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
    const nowMS = nowFn();
    const outputElapsedMS = outputSampleMS === null ? 0 : nowMS - outputSampleMS;
    media.videoOutputRate = outputSampled && outputElapsedMS > 0
      ? (counters.videoRendered - sampledVideoRendered) * 1000 / outputElapsedMS : 0;
    media.audioOutputRate = outputSampled && outputElapsedMS > 0
      ? (counters.audioScheduled - sampledAudioScheduled) * 1000 / outputElapsedMS : 0;
    outputRateReady = outputSampled && outputElapsedMS > 0;
    outputSampleMS = nowMS;
    media.outputRateReady = outputRateReady;
    media.mediaRateReady = mediaRateReady;
    transport.rateReady = transportRateReady;
    outputSampled = true;
    sampledVideoRendered = counters.videoRendered;
    sampledAudioScheduled = counters.audioScheduled;
    const pipelineActive = current.playback === "playing" || current.playback === "decoding";
    const scsiAdvanced = transport.scsiExecSent > sampledPipelineSCSIRequests;
    const demuxAdvanced = bluray.counters.videoPacketsDemuxed > sampledPipelineDemuxed;
    const submittedAdvanced = bluray.counters.videoChunksSubmitted > sampledPipelineSubmitted;
    const playedAdvanced = counters.videoRendered > sampledPipelineRendered;
    const bufferLimit = bluray.stream === null ? 2 : 1.2;
    const bufferedSeconds = Math.max(0, current.audioBufferedSeconds);
    const bufferRatio = Math.min(1, bufferedSeconds / bufferLimit);
    const bufferedBlocks = Math.min(
      pipelineHistoryBlockCount - 1,
      Math.floor(bufferRatio * (pipelineHistoryBlockCount - 1)),
    );
    const currentBlock = !pipelineActive ? "⬜"
      : bufferedSeconds < 0.08 ? "🟥"
      : playedAdvanced ? "🟩"
        : submittedAdvanced ? "🟨"
          : demuxAdvanced ? "🟪"
            : scsiAdvanced ? "🟦" : "🟩";
    // The left block is the playhead. Blocks to its right are actual audio
    // headroom, so green means healthy buffering—not merely one rendered frame.
    pipelineHistory.splice(0, pipelineHistory.length, currentBlock,
      ...Array.from({ length: pipelineHistoryBlockCount - 1 }, (_, index) =>
        index < bufferedBlocks ? "🟩" : "⬜"));
    sampledPipelineSCSIRequests = transport.scsiExecSent;
    sampledPipelineDemuxed = bluray.counters.videoPacketsDemuxed;
    sampledPipelineSubmitted = bluray.counters.videoChunksSubmitted;
    sampledPipelineRendered = counters.videoRendered;
    const readFlow = !transportRateReady
      ? "sampling"
      : transport.discReadRate === 0 ? "idle" : `${formatBytes(transport.discReadRate)}/s`;
    const decodeFlow = formatMeasuredRate(
      mediaRateReady, media.videoDecodeRate, media.audioDecodeRate,
    );
    const outputFlow = formatMeasuredRate(
      outputRateReady, media.videoOutputRate, media.audioOutputRate,
    );
    const targetVideoRate = nominalVideoRate(current, media, bluray);
    const pace = targetVideoRate > 0
      ? `target=${targetVideoRate.toFixed(2)} decode=${media.videoDecodeRate.toFixed(1)} present=${media.videoOutputRate.toFixed(1)} fps`
      : `target=unknown decode=${media.videoDecodeRate.toFixed(1)} present=${media.videoOutputRate.toFixed(1)} fps`;
    const bottleneck = diagnoseBottleneck(current, media, transport, bluray);
    const decoderObservation = bluray.stream !== null
      ? formatBlurayDecoder(bluray.stream)
      : media.reportedVideoDecoderBackend ?? "pending";
    const droppedVideoFrames = bluray.stream === null
      ? addCount(counters.videoDropped, media.trickVideoFramesDropped)
      : addCount(
          addCount(bluray.counters.videoFramesWorkerDropped,
            bluray.counters.videoFramesMainDropped),
          media.trickVideoFramesDropped,
        );
    const videoDetails = media.streamInfo === null || media.streamInfo.video.sampleAspectRatio === null
      ? ""
      : (() => {
          const sar = media.streamInfo.video.sampleAspectRatio;
          const displayWidth = Math.round(media.streamInfo.video.width * sar.numerator / sar.denominator);
          const cadence = media.streamInfo.video.frameRate > 0
            ? ` ${media.streamInfo.video.frameRate.toFixed(2)} fps` : "";
          return ` sar=${sar.numerator}:${sar.denominator} display=${displayWidth}×${media.streamInfo.video.height}${cadence}`;
        })();
    const streamLines = bluray.stream !== null
      ? [
          "media  Blu-ray / MPEG-TS",
          `codec  video=${formatBlurayVideoCodec(bluray.stream)} ` +
            `${bluray.stream.codedWidth}×${bluray.stream.codedHeight} ` +
            `${bluray.stream.pixelFormat}${formatBlurayVideoSignal(bluray.stream)}`,
          `       audio=Dolby Digital (AC-3) ${bluray.stream.audioChannels} ch ${(bluray.stream.audioSampleRate / 1000).toFixed(1)} kHz ${bluray.stream.audioChannelLayout}`,
          `decode requested=${current.videoDecoderPreference} actual=${formatBlurayDecoder(bluray.stream)}; audio=FFmpeg WASM`,
          "output video=Canvas 2D VideoFrame audio=Web Audio f32-planar PCM",
        ]
      : media.streamInfo === null
      ? ["media  —"]
      : [
          "media  DVD-Video / MPEG-PS",
          `codec  video=${dvdVideoCodecs[media.streamInfo.video.codec]} ${media.streamInfo.video.width}×${media.streamInfo.video.height} ${media.streamInfo.video.pixelFormat} ${formatBitRate(media.streamInfo.video.bitRate)}${videoDetails}`,
          `       audio=${dvdAudioCodecs[media.streamInfo.audio.codec]} ${media.streamInfo.audio.channels} ch ${(media.streamInfo.audio.sampleRate / 1000).toFixed(1)} kHz ${formatBitRate(media.streamInfo.audio.bitRate)}`,
          "decode FFmpeg WASM software, single-thread (video + audio)",
          `output video=Canvas 2D ${media.dvdVideoOutput === "videoframe" ? "I420 VideoFrame" : "RGBA"} audio=Web Audio f32-planar PCM`,
        ];
    const lines = [
      "LASERWEB DEBUG  [F3]",
      `RATE ${rate}x ${current.direction.toUpperCase()}`,
      `state  transport=${current.transport} app=${current.app}`,
      `play   playback=${current.playback} seek=${current.seek}`,
      `stage  ${current.pipelineStage}`,
      ...(current.fullscreen.path === "ios-video" ? [
        `full   iOS video=${current.fullscreen.phase} readyState=${current.fullscreen.readyState}/4 size=${current.fullscreen.videoWidth}×${current.fullscreen.videoHeight} supported=${current.fullscreen.supportsFullscreen} error=${current.fullscreen.lastError}`,
        `capture ${current.fullscreen.captureMode} direct=${current.fullscreen.directFrames} canvasCopies=${current.fullscreen.copiedFrames}`,
      ] : []),
      ...(current.videoDecoderPreference === "software" || bluray.stream !== null ||
          media.reportedVideoDecoderBackend !== null
        ? [`decoder requested=${current.videoDecoderPreference} observed=${decoderObservation}`]
        : []),
      `flow   read=${readFlow} → decoded=${decodeFlow} → presented=${outputFlow}`,
      `pace   ${pace}; bottleneck=${bottleneck}`,
      `blocks ${pipelineHistory.join("")}  now→buffered; 250ms health samples`,
      "       ⬜ no headroom  🟥 starved  🟦 SCSI  🟪 demuxed  🟨 decoding  🟩 buffered/played",
      `disc   title=${title} time=${formatTime(current.positionSeconds)}/${formatTime(current.durationSeconds)} epoch=${current.playbackEpoch}`,
      ...streamLines,
      ...(media.buffering === null ? [] : [
        `buffer client ${media.buffering.enabled ? "adaptive" : "prefetch-off"} compressed=${formatBytes(media.buffering.bufferedBytes)} + ${formatBytes(media.buffering.pendingBytes)} in flight; target=${media.buffering.targetSeconds.toFixed(2)}s / ${formatBytes(media.buffering.targetBytes)} cap=${formatBytes(media.buffering.maximumBytes)} (~${(media.buffering.bufferedBytes / media.buffering.byteRate / rate).toFixed(2)}s ready)`,
        ...media.buffering.resizeEvents.map(event =>
          `resize #${event.sequence} @${(event.atMS / 1000).toFixed(1)}s ${event.reason}: ${event.previousSeconds.toFixed(2)}→${event.targetSeconds.toFixed(2)}s; ${formatBytes(event.previousBytes)}→${formatBytes(event.targetBytes)}`),
      ]),
      ...(bluray.stream === null && media.dvdPerformance !== null ? (() => {
        const p = media.dvdPerformance;
        const average = (milliseconds, count) => (count > 0 ? milliseconds / count : 0).toFixed(1);
        return [
          `cost   output=${average(p.outputMilliseconds, p.outputFrames)}ms/frame max=${p.maximumOutputMilliseconds.toFixed(1)}ms; pump=${average(p.pumpMilliseconds, p.pumpCalls)}ms/call incl. reads`,
          `reads  wait=${(media.dvdWaitFraction * 100).toFixed(0)}% of sample; drive=${average(p.serviceMilliseconds, p.readCommands)}ms/op; prefetch-hits=${formatCount(p.prefetchHits)} discarded=${formatCount(p.prefetchDiscards)}`,
          `health audio-underruns=${formatCount(bluray.counters.audioUnderruns)}`,
        ];
      })() : []),
      `wire   tx=${formatBytes(transport.wsBytesSent)} rx=${formatBytes(transport.wsBytesReceived)} buffered=${formatBytes(transport.wsBufferedBytes)}`,
      `rate   websocket-rx=${formatBytes(transport.wsReceiveRate)}/s disc-read=${formatBytes(transport.discReadRate)}/s`,
      `scsi   EXEC=${formatCount(transport.scsiExecSent)} RESULT=${formatCount(transport.scsiResultsReceived)} errors=${formatCount(transport.transportErrors)}`,
      `data   SCSI data-in=${formatBytes(transport.dataInBytes)}`,
      ...(bluray.stream === null ? [] : [
        `queue  demux=${bluray.gauges.videoDemuxQueueSize}/32 (${formatBytes(bluray.gauges.videoDemuxBytesQueued)}) decoder=${bluray.gauges.videoDecodeQueueSize}/4 encoded=${formatBytes(bluray.gauges.videoEncodedBytesQueued)} outstanding=${bluray.gauges.videoFramesOutstanding}/8 pending=${bluray.gauges.videoFramesPending}/6 main=${bluray.gauges.videoMainQueueSize}/2`,
        `rates  scsi=${transport.scsiRequestRate.toFixed(1)} ops/s demux=${media.videoDemuxRate.toFixed(1)} packets/s submit=${media.videoSubmitRate.toFixed(1)} chunks/s`,
        `health worker-drops=${formatCount(bluray.counters.videoFramesWorkerDropped)} main-drops=${formatCount(bluray.counters.videoFramesMainDropped)} video-errors=${formatCount(bluray.counters.videoDecodeErrors)} pts-regressions=${formatCount(bluray.counters.videoPTSRegressions)} audio-errors=${formatCount(bluray.counters.audioDecodeErrors)} underruns=${formatCount(bluray.counters.audioUnderruns)}`,
      ]),
      `video  decoded=${formatCount(media.videoFramesDecoded)} rendered=${formatCount(counters.videoRendered)} dropped=${formatCount(droppedVideoFrames)} queued=${current.videoQueued}`,
      ...(current.videoOutput === "video-element" ? [
        `output video=video-element; sync=${current.videoAudioSkewMilliseconds === null ? "sampling" : `${current.videoAudioSkewMilliseconds.toFixed(1)}ms video-late`}`,
      ] : []),
      `       decode-rate=${media.videoDecodeRate.toFixed(1)} frames/s`,
      `audio  decoded=${formatCount(media.audioFramesDecoded)} scheduled=${formatCount(counters.audioScheduled)} queued=${current.audioQueued} buffered=${current.audioBufferedSeconds.toFixed(2)}s`,
      `       decode-rate=${media.audioDecodeRate.toFixed(1)} frames/s`,
      `scope  connection ${connection} (counters reset on connect)`,
      `last   ${lastError}`,
    ];
    writeDiagnostics(element, lines, pipelineHistory);
  }

  function tick() {
    try { poll(); } catch (_) { /* diagnostics must never affect playback */ }
    render();
  }

  function setVisible(visible) {
    const next = visible === true;
    if (next === !element.hidden) return next;
    element.hidden = !next;
    element.setAttribute("aria-hidden", next ? "false" : "true");
    if (next) {
      tick();
      timer = setIntervalFn(tick, intervalMS);
    } else if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    return next;
  }

  function resetConnection() {
    connection = Math.min(maximumCount, connection + 1);
    for (const name of legacyCounterNames) counters[name] = 0;
    for (const name of transportCounterNames) transport[name] = 0;
    transport.wsBufferedBytes = 0;
    transport.wsReceiveRate = 0;
    transport.discReadRate = 0;
    transport.scsiRequestRate = 0;
    transport.rateReady = false;
    media.videoFramesDecoded = 0;
    media.audioFramesDecoded = 0;
    media.trickVideoFramesDropped = 0;
    media.streamInfo = null;
    media.videoDecodeRate = 0;
    media.audioDecodeRate = 0;
    media.videoOutputRate = 0;
    media.audioOutputRate = 0;
    media.videoDemuxRate = 0;
    media.videoSubmitRate = 0;
    media.reportedVideoDecoderBackend = null;
    media.mediaRateReady = false;
    media.outputRateReady = false;
    transportSampled = false;
    transportRateReady = false;
    mediaSampled = false;
    mediaRateReady = false;
    outputSampled = false;
    outputSampleMS = null;
    mediaSampleMS = null;
    transportSampleMS = null;
    media.dvdPerformance = null;
    media.buffering = null;
    media.packaging = null;
    media.dvdVideoOutput = "pending";
    media.dvdWaitFraction = 0;
    outputRateReady = false;
    sampledVideoRendered = 0;
    sampledAudioScheduled = 0;
    sampledPipelineSCSIRequests = 0;
    sampledPipelineDemuxed = 0;
    sampledPipelineSubmitted = 0;
    sampledPipelineRendered = 0;
    pipelineHistory.length = 0;
    pipelineHistory.push(...Array(pipelineHistoryBlockCount).fill("⬜"));
    lastError = "none";
    bluray.stream = null;
    bluray.finished = false;
    Object.assign(bluray.states, {
      transport: "idle",
      app: "idle",
      playback: "stopped",
      pipelineStage: "idle",
      decoder: "unconfigured",
      decoderConfigSupported: false,
      decoderCanaryPassed: false,
      audioContext: "unavailable",
    });
    Object.assign(bluray.counters, zeroValues(blurayCounterNames));
    Object.assign(bluray.gauges, zeroValues(blurayGaugeNames));
    Object.assign(bluray.peaks, zeroValues(blurayGaugeNames));
    publishBluraySnapshot();
  }

  function increment(name, amount = 1) {
    if (!Number.isSafeInteger(amount) || amount < 0) return false;
    if (legacyCounterNames.has(name)) {
      counters[name] = addCount(counters[name], amount);
      return true;
    }
    if (!blurayCounterNameSet.has(name)) return false;
    bluray.counters[name] = addCount(bluray.counters[name], amount);
    publishBluraySnapshot();
    return true;
  }

  function acceptTransportMetrics(value) {
    if (value === null || typeof value !== "object") return false;
    for (const name of transportCounterNames) {
      if (!Number.isSafeInteger(value[name]) || value[name] < transport[name] || value[name] > maximumCount) {
        return false;
      }
    }
    if (!Number.isSafeInteger(value.wsBufferedBytes) || value.wsBufferedBytes < 0 ||
        value.wsBufferedBytes > maximumCount ||
        (bluray.stream !== null && value.wsBufferedBytes > blurayGaugeLimits.wsBufferedBytes)) {
      return false;
    }
    if (Object.hasOwn(value, "sampledAtMS") &&
        (!Number.isFinite(value.sampledAtMS) || value.sampledAtMS < 0 ||
          (transportSampleMS !== null && value.sampledAtMS < transportSampleMS))) return false;
    const elapsedMS = transportSampleMS !== null && Object.hasOwn(value, "sampledAtMS")
      ? value.sampledAtMS - transportSampleMS : intervalMS;
    transportRateReady = transportSampled && elapsedMS > 0;
    transport.wsReceiveRate = transportSampled
      ? (value.wsBytesReceived - transport.wsBytesReceived) * 1000 / Math.max(1, elapsedMS) : 0;
    transport.discReadRate = transportSampled
      ? (value.dataInBytes - transport.dataInBytes) * 1000 / Math.max(1, elapsedMS) : 0;
    transport.scsiRequestRate = transportSampled
      ? (value.scsiExecSent - transport.scsiExecSent) * 1000 / Math.max(1, elapsedMS) : 0;
    transportSampleMS = value.sampledAtMS ?? null;
    for (const name of transportCounterNames) transport[name] = value[name];
    transport.wsBufferedBytes = value.wsBufferedBytes;
    for (const name of transportCounterNames) bluray.counters[name] = value[name];
    if (value.wsBufferedBytes <= blurayGaugeLimits.wsBufferedBytes) {
      bluray.gauges.wsBufferedBytes = value.wsBufferedBytes;
      bluray.peaks.wsBufferedBytes = Math.max(
        bluray.peaks.wsBufferedBytes, value.wsBufferedBytes,
      );
    }
    transportSampled = true;
    publishBluraySnapshot();
    return true;
  }

  function acceptMediaMetrics(value) {
    if (value === null || typeof value !== "object") return false;
    for (const name of ["videoFramesDecoded", "audioFramesDecoded", "trickVideoFramesDropped"]) {
      if (!Number.isSafeInteger(value[name]) || value[name] < media[name] ||
          value[name] > maximumCount) return false;
    }
    let streamInfo = media.streamInfo;
    let blurayStream = bluray.stream;
    let reportedVideoDecoderBackend = media.reportedVideoDecoderBackend;
    if (Object.hasOwn(value, "videoDecoderBackend")) {
      const allowedBackends = new Set([
        null, "webcodecs-h264", "webcodecs-hevc", "ffmpeg-wasm-h264", "ffmpeg-wasm-hevc",
        "media-source-h264", "media-source-hevc",
      ]);
      if (!allowedBackends.has(value.videoDecoderBackend)) return false;
      reportedVideoDecoderBackend = value.videoDecoderBackend;
    }
    if (Object.hasOwn(value, "streamInfo")) {
      streamInfo = normalizedStreamInfo(value.streamInfo);
      if (streamInfo === undefined) {
        const candidate = normalizedBlurayStream(value.streamInfo);
        if (candidate === undefined) return false;
        if (blurayStream !== null && JSON.stringify(candidate) !== JSON.stringify(blurayStream)) {
          return false;
        }
        blurayStream = candidate;
        streamInfo = null;
      }
    }
    const detailed = blurayWorkerCounterNames
      .filter(name => !["videoFramesDecoded", "audioFramesDecoded"].includes(name))
      .some(name => Object.hasOwn(value, name)) ||
      [...blurayWorkerGaugeNames].some(name => Object.hasOwn(value, name)) ||
      Object.hasOwn(value, "peaks");
    if (detailed) {
      for (const name of blurayWorkerCounterNames) {
        if (!Number.isSafeInteger(value[name]) || value[name] < bluray.counters[name] ||
            value[name] > maximumCount) return false;
      }
      for (const name of blurayOptionalWorkerCounterNames) {
        if (Object.hasOwn(value, name) && (!Number.isSafeInteger(value[name]) ||
            value[name] < bluray.counters[name] || value[name] > maximumCount)) return false;
      }
      for (const name of [
        "videoDecodeQueueSize", "videoEncodedBytesQueued", "videoFramesPending",
        "videoFramesOutstanding",
      ]) {
        if (!Number.isSafeInteger(value[name]) || value[name] < 0 ||
            value[name] > blurayGaugeLimits[name]) return false;
      }
      for (const name of ["wasmHeapBytes", "retainedMediaPayloadBytes", "videoDemuxQueueSize", "videoDemuxBytesQueued"]) {
        if (Object.hasOwn(value, name) && (!Number.isSafeInteger(value[name]) || value[name] < 0 ||
            value[name] > blurayGaugeLimits[name])) return false;
      }
      if (value.peaks === null || typeof value.peaks !== "object" || Array.isArray(value.peaks)) {
        return false;
      }
      const peakNames = Object.keys(value.peaks);
      if (peakNames.length < 4 || peakNames.some(name => !blurayWorkerGaugeNames.has(name))) {
        return false;
      }
      for (const name of [
        "videoDecodeQueueSize", "videoEncodedBytesQueued", "videoFramesPending",
        "videoFramesOutstanding",
      ]) {
        if (!Object.hasOwn(value.peaks, name)) return false;
      }
      for (const name of ["wasmHeapBytes", "retainedMediaPayloadBytes", "videoDemuxQueueSize", "videoDemuxBytesQueued"]) {
        if (Object.hasOwn(value, name) !== Object.hasOwn(value.peaks, name)) return false;
      }
      for (const name of peakNames) {
        if (!Number.isSafeInteger(value.peaks[name]) || value.peaks[name] < bluray.peaks[name] ||
            value.peaks[name] > blurayGaugeLimits[name]) return false;
        const current = Object.hasOwn(value, name) ? value[name] : bluray.gauges[name];
        if (value.peaks[name] < current) return false;
      }
    }
    if (Object.hasOwn(value, "sampledAtMS") &&
        (!Number.isFinite(value.sampledAtMS) || value.sampledAtMS < 0 ||
          (mediaSampleMS !== null && value.sampledAtMS < mediaSampleMS))) return false;
    const elapsedMS = mediaSampleMS !== null && Object.hasOwn(value, "sampledAtMS")
      ? value.sampledAtMS - mediaSampleMS : intervalMS;
    if (Object.hasOwn(value, "packaging")) {
      const p = value.packaging;
      if (!exactObjectKeys(p, ["audioCodec", ...packagingFields]) || !["fpcm", "opus"].includes(p.audioCodec) ||
          packagingFields.some(name => !Number.isFinite(p[name]) || p[name] < 0 || p[name] > maximumCount) ||
          p.videoSamplesPending > 256 || p.audioSamplesPending > 256) return false;
    }
    if (Object.hasOwn(value, "buffering")) {
      const b = value.buffering;
      if (!exactObjectKeys(b, ["enabled", "targetSeconds", "targetBytes", "maximumBytes",
          "bufferedBytes", "pendingBytes", "byteRate", "resizeEvents"]) ||
          typeof b.enabled !== "boolean" || !Number.isFinite(b.targetSeconds) || b.targetSeconds < 0.75 || b.targetSeconds > 6 ||
          ![8 * 1024 * 1024, 32 * 1024 * 1024].includes(b.maximumBytes) ||
          !Number.isFinite(b.byteRate) || b.byteRate <= 0 || b.byteRate > 32 * 1024 * 1024 ||
          ["targetBytes", "bufferedBytes", "pendingBytes"].some(name =>
            !Number.isSafeInteger(b[name]) || b[name] < 0 || b[name] > b.maximumBytes) ||
          b.bufferedBytes + b.pendingBytes > b.maximumBytes ||
          !Array.isArray(b.resizeEvents) || b.resizeEvents.length > 4 ||
          b.resizeEvents.some((event, index) => !validBufferResize(event, b.maximumBytes) ||
            (index > 0 && (event.sequence <= b.resizeEvents[index - 1].sequence ||
              event.atMS < b.resizeEvents[index - 1].atMS)))) return false;
    }
    if (Object.hasOwn(value, "dvdPerformance")) {
      if (!exactObjectKeys(value.dvdPerformance, dvdPerformanceFields)) return false;
      for (const name of dvdPerformanceFields) {
        if (!Number.isFinite(value.dvdPerformance[name]) || value.dvdPerformance[name] < 0 ||
            value.dvdPerformance[name] > maximumCount ||
            value.dvdPerformance[name] < (media.dvdPerformance?.[name] ?? 0)) return false;
      }
      if (!["pending", "rgba", "videoframe"].includes(value.dvdVideoOutput)) return false;
      media.dvdWaitFraction = media.dvdPerformance === null || elapsedMS <= 0 ? 0
        : Math.min(1, (value.dvdPerformance.waitMilliseconds - media.dvdPerformance.waitMilliseconds) / elapsedMS);
      media.dvdPerformance = { ...value.dvdPerformance };
      media.dvdVideoOutput = value.dvdVideoOutput;
    }
    if (Object.hasOwn(value, "buffering")) media.buffering = { ...value.buffering };
    if (Object.hasOwn(value, "packaging")) media.packaging = {
      audioCodec: value.packaging.audioCodec,
      ...Object.fromEntries(packagingFields.map(name => [name, value.packaging[name]])),
    };
    mediaSampleMS = value.sampledAtMS ?? null;
    mediaRateReady = mediaSampled && elapsedMS > 0;
    media.videoDecodeRate = mediaSampled
      ? (value.videoFramesDecoded - media.videoFramesDecoded) * 1000 / Math.max(1, elapsedMS) : 0;
    media.audioDecodeRate = mediaSampled
      ? (value.audioFramesDecoded - media.audioFramesDecoded) * 1000 / Math.max(1, elapsedMS) : 0;
    media.videoDemuxRate = mediaSampled && detailed
      ? (value.videoPacketsDemuxed - bluray.counters.videoPacketsDemuxed) * 1000 / Math.max(1, elapsedMS) : 0;
    media.videoSubmitRate = mediaSampled && detailed
      ? (value.videoChunksSubmitted - bluray.counters.videoChunksSubmitted) * 1000 / Math.max(1, elapsedMS) : 0;
    media.videoFramesDecoded = value.videoFramesDecoded;
    media.audioFramesDecoded = value.audioFramesDecoded;
    media.trickVideoFramesDropped = value.trickVideoFramesDropped;
    media.streamInfo = streamInfo;
    media.reportedVideoDecoderBackend = reportedVideoDecoderBackend;
    bluray.stream = blurayStream;
    if (detailed) {
      for (const name of blurayWorkerCounterNames) bluray.counters[name] = value[name];
      for (const name of blurayOptionalWorkerCounterNames) {
        if (Object.hasOwn(value, name)) bluray.counters[name] = value[name];
      }
      for (const name of blurayWorkerGaugeNames) {
        if (Object.hasOwn(value, name)) bluray.gauges[name] = value[name];
      }
      for (const [name, peak] of Object.entries(value.peaks)) bluray.peaks[name] = peak;
    }
    mediaSampled = true;
    publishBluraySnapshot();
    return true;
  }

  function resetBlurayStreamInfo() {
    bluray.stream = null;
    bluray.finished = false;
    publishBluraySnapshot();
  }

  function acceptBlurayStreamInfo(value) {
    const candidate = normalizedBlurayStream(value);
    if (candidate === undefined || (bluray.stream !== null &&
        JSON.stringify(candidate) !== JSON.stringify(bluray.stream))) return false;
    const firstStream = bluray.stream === null;
    bluray.stream = candidate;
    if (firstStream) bluray.finished = false;
    media.streamInfo = null;
    publishBluraySnapshot(true);
    return true;
  }

  function updateBlurayState(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const names = Object.keys(value);
    const allowed = new Set([
      "transport", "app", "playback", "pipelineStage", "decoder",
      "decoderConfigSupported", "decoderCanaryPassed", "audioContext",
    ]);
    if (names.length === 0 || names.some(name => !allowed.has(name))) return false;
    const stateSets = {
      transport: blurayTransportStates,
      app: blurayAppStates,
      playback: blurayPlaybackStates,
      pipelineStage: blurayPipelineStages,
      decoder: blurayDecoderStates,
      audioContext: blurayAudioContextStates,
    };
    for (const [name, candidate] of Object.entries(value)) {
      if (name === "decoderConfigSupported" || name === "decoderCanaryPassed") {
        if (typeof candidate !== "boolean") return false;
      } else if (!stateSets[name].has(candidate)) return false;
    }
    Object.assign(bluray.states, value);
    publishBluraySnapshot(true);
    return true;
  }

  function updateBlurayGauges(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const names = Object.keys(value);
    if (names.length === 0 || names.some(name => !blurayGaugeNameSet.has(name))) return false;
    for (const name of names) {
      if (!Number.isSafeInteger(value[name]) || value[name] < 0 ||
          value[name] > blurayGaugeLimits[name]) return false;
    }
    for (const name of names) {
      bluray.gauges[name] = value[name];
      bluray.peaks[name] = Math.max(bluray.peaks[name], value[name]);
    }
    publishBluraySnapshot();
    return true;
  }

  function recordBlurayAudioFrame(stage, samplesPerChannel, channels) {
    const suffix = { decoded: "Decoded", scheduled: "Scheduled", ended: "Ended" }[stage];
    if (suffix === undefined || !Number.isSafeInteger(samplesPerChannel) ||
        samplesPerChannel < 1 || samplesPerChannel > 16384 ||
        ![1, 2, 6].includes(channels)) return false;
    // PCM sample counters count scalar channel values, not sample frames. Thus
    // one 1,536-sample 5.1 frame contributes 1,536 * 6 = 9,216 samples.
    const scalarSamples = samplesPerChannel * channels;
    const frameName = `audioFrames${suffix}`;
    const sampleName = `audioSamples${suffix}`;
    if (bluray.counters[frameName] >= maximumCount ||
        bluray.counters[sampleName] > maximumCount - scalarSamples) return false;
    bluray.counters[frameName] += 1;
    bluray.counters[sampleName] += scalarSamples;
    publishBluraySnapshot();
    return true;
  }

  function blurayOwnershipIsConsistent() {
    const value = bluray.counters;
    const native = ["media-source-h264", "media-source-hevc"].includes(bluray.stream?.decoderBackend);
    const videoConsistent = native ? ["videoChunksSubmitted", "videoFramesDecoded",
      "videoFramesTransferred", "videoFramesReceived", "videoFramesWorkerDropped",
      "videoFramesMainDropped", "videoFramesClosed"].every(name => value[name] === 0)
      : value.videoFramesDecoded ===
        value.videoFramesTransferred + value.videoFramesWorkerDropped &&
      value.videoFramesTransferred === value.videoFramesReceived &&
      value.videoFramesReceived ===
        value.videoFramesRendered + value.videoFramesMainDropped &&
      value.videoFramesReceived === value.videoFramesClosed &&
      value.videoPacketsDemuxed >= value.videoChunksSubmitted &&
      value.videoChunksSubmitted >= value.videoFramesDecoded;
    return videoConsistent &&
      value.audioFramesDecoded >= value.audioFramesScheduled &&
      value.audioFramesScheduled >= value.audioFramesEnded &&
      value.audioSamplesDecoded >= value.audioSamplesScheduled &&
      value.audioSamplesScheduled >= value.audioSamplesEnded;
  }

  function finishBluraySnapshot({ transport: transportState = "idle",
    audioContext = "closed", wasmHeapBytes = bluray.gauges.wasmHeapBytes } = {}) {
    if (bluray.stream === null || !["idle", "closed"].includes(transportState) ||
        !blurayAudioContextStates.has(audioContext) || !Number.isSafeInteger(wasmHeapBytes) ||
        wasmHeapBytes < 0 || wasmHeapBytes > blurayGaugeLimits.wasmHeapBytes) return false;
    Object.assign(bluray.states, {
      transport: transportState,
      app: "idle",
      playback: "stopped",
      pipelineStage: "idle",
      decoder: "closed",
      audioContext,
    });
    bluray.finished = true;
    for (const name of blurayGaugeNames) {
      bluray.gauges[name] = name === "wasmHeapBytes" ? wasmHeapBytes : 0;
    }
    bluray.peaks.wasmHeapBytes = Math.max(bluray.peaks.wasmHeapBytes, wasmHeapBytes);
    publishBluraySnapshot(true);
    return blurayOwnershipIsConsistent();
  }

  function recordError(category, details = {}) {
    const safeDetails = details !== null && typeof details === "object" ? details : {};
    const categoryToken = safeErrorToken(category);
    const tokens = [errorCategories.has(categoryToken) ? categoryToken : "error"];
    const code = safeErrorToken(safeDetails.code);
    const stage = safeErrorToken(safeDetails.stage);
    if (errorCodes.has(code)) tokens.push(`code=${code}`);
    if (errorStages.has(stage)) tokens.push(`stage=${stage}`);
    if (Number.isInteger(safeDetails.status) && safeDetails.status >= 400 && safeDetails.status <= 599) {
      tokens.push(`http=${safeDetails.status}`);
    }
    lastError = tokens.join(" ").slice(0, 160);
  }

  function stop() {
    setVisible(false);
  }

  return Object.freeze({
    acceptBlurayStreamInfo,
    acceptMediaMetrics,
    acceptTransportMetrics,
    blurayOwnershipIsConsistent,
    finishBluraySnapshot,
    increment,
    recordError,
    recordBlurayAudioFrame,
    render,
    resetBlurayStreamInfo,
    resetConnection,
    setVisible,
    stop,
    toggle: () => setVisible(element.hidden),
    updateBlurayGauges,
    updateBlurayState,
    get visible() { return !element.hidden; },
  });
}
