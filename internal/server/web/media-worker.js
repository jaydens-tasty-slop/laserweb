"use strict";

import { V1 } from "./scsi-protocol.js";
import { attachMailbox } from "./scsi-mailbox.js";
import { ScsiDevice } from "./scsi-device.js";
import { SectorDevice } from "./sector-device.js";
import { BufferedSectorDevice } from "./read-buffer.js";
import { PlaybackBuffer } from "./playback-buffer.js";
import { FragmentedMP4Muxer } from "./fragmented-mp4.js";
import { bundledOpusSupported, createBundledAudioEncoder } from "./bundled-audio-encoder.js";
import { bundledAudioCandidates } from "./playback-output.js";
import { createDVDVideoOutput } from "./dvd-video-output.js";
import { probeMedia, requireClearDVD } from "./media-probe.js";
import {
  BlurayScanMode,
  blurayDisplayGeometry,
  blurayVideoFrameSurfaceBounds,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
} from "./bluray-video-mode.js";

let transportPort = null;
let capability = null;
let arm = null;
let mailbox = null;
let scsiDevice = null;
let sectorDevice = null;
let playbackBuffer = null;
let bufferHealthSample = null;
let bufferTargetBytes = 0;
let bufferTargetSeconds = 0;
let bufferTargetRate = 1;
let bufferResizeSequence = 0;
const bufferResizeEvents = [];
let dvdPlayer = null;
let bundledProbeResolve = null;
let bundledMuxer = null;
let bundledAudioEncoder = null;
let bundledVideoCodec = null;
let primedPlaybackFrames = [];
let blurayVideoDecoder = null;
let blurayDecoderBackend = null;
let blurayNativeDecoderConfig = null;
let blurayDecoderGeneration = 0;
let blurayDecoderError = null;
let bluraySeekTraceRemaining = 0;
let blurayNativeSeekRecovery = null;
let blurayVideoOutputFloorSeconds = null;
let blurayAudioOutputFloorSeconds = null;
let blurayVideoReservations = null;
let blurayPendingVideoFrames = [];
let blurayEncodedQueue = [];
let blurayEncodedBytesQueued = 0;
let blurayDemuxVideoQueue = [];
let blurayDemuxVideoBytes = 0;
let blurayNextSyntheticVideoTimestamp = 0;
const bluraySyntheticVideoTimestamps = new Set();
let blurayDiscardVideoOutput = false;
let started = false;
let terminal = false;
let mode = null;
let failureStage = "runtime";
let playbackWake = null;
let pendingPlaybackControl = null;
let mediaKind = "unknown";
// Folder mode (no laserwebd): set by "attach-folder" from the folder page.
let folderModule = null;
let folderSource = null;

const dvdVideoCredits = 6;
const blurayVideoCredits = 2;
const dvdAudioCredits = 32;
const dvdPumpPackets = 8;
const dvdPumpCallsPerTurn = 4;
const minAudioSampleRate = 8000;
const maxAudioSampleRate = 192000;
const maxAudioSamplesPerFrame = 16384;
const maxAudioChannels = 8;
const maxDVDWidth = 720;
const maxDVDHeight = 576;
const maxBlurayWidth = 3840;
const maxBlurayHeight = 2160;
const maxDVDTitles = 99;
const maxDVDPlaybackSeconds = 24 * 60 * 60;
const maxStreamBitRate = 100_000_000;
const maxPlaybackEpoch = 0x7fffffff;
const maxSeekPrerollFramesPerStream = 512;
const maxPostSeekLeadBeforeResyncSeconds = 0.5;
const maxPostSeekLagBeforeResyncSeconds = 10;
const trickPlaybackRates = new Set([1, 2, 4, 8, 16]);
const maxTrickVideoFramesPerSecond = 30;
const bdROMProfile = 0x40;
const maxBlurayVideoPacketBytes = 4 * 1024 * 1024;
// Keep compressed packets ahead of the surface-limited hardware decoder so
// backpressured video does not prevent the demuxer from reaching audio.
// At 60 fps, twelve chunks cover only 200 ms and can stop demuxing before the
// next interleaved audio packet. Keep over half a second of compressed video
// available while retaining the byte cap and decoded-surface reservations.
const maxBlurayDemuxVideoChunks = 32;
const maxBlurayDemuxVideoBytes = 8 * 1024 * 1024;
const maxBlurayDecodeQueueChunks = 4;
const maxBlurayEncodedBytesQueued = 8 * 1024 * 1024;
// Two frames may be owned by the main-thread presenter. Six more here keeps
// the application-controlled decoded-output total at the eight-frame ceiling.
const maxBlurayPendingVideoFrames = 6;
// Native decoders need compressed work in flight more than decoded frames
// waiting. Measured on a moto g power (Qualcomm MediaCodec via Chrome
// WebCodecs, Sintel 1080p H.264): no frame emerges until four chunks are in
// flight; holding three or more decoded frames cuts throughput from ~93 to
// ~57 fps, and holding eight stalls it. Sharing the old eight-frame budget left
// three chunks in flight behind three waiting frames, so playback crawled at
// 13-18 fps. Reserve room for ten outputs, but stop submitting while two
// decoded frames already wait, so the decoder normally runs with eight or more
// chunks in flight and the page holds about four frames.
const maxNativeBlurayPendingVideoFrames = 10;
const nativeBlurayReadyVideoFrames = 2;
const maxBlurayWasmHeapBytes = 704 * 1024 * 1024;
const blurayNativeSeekInitialPrerollSeconds = 4;
const blurayNativeSeekRetryStepSeconds = 1;
const maxBlurayNativeSeekPrerollSeconds = 16;
const maxBlurayNativeSeekPrerollFrames = 1024;
const maximumEncodedTimestampMicroseconds = 24 * 60 * 60 * 1_000_000;
const maxUntimestampedBlurayVideoPackets = 32;
const firstSyntheticVideoTimestamp = maximumEncodedTimestampMicroseconds + 1;
const blurayAudioCodecs = new Set(["pcm", "ac3", "eac3", "truehd", "mp1", "mp2", "dts"]);
const avNoPTS = -(1n << 63n);
const streamTiming = { video: null, audio: null };
const streamTimestampOffset = { video: 0, audio: 0 };
const seekPrerollFrames = { video: 0, audio: 0 };
const preparedVideoFrames = new WeakMap();
let playbackTimingOriginSeconds = 0;
let videoFramesDecoded = 0;
let audioFramesDecoded = 0;
let trickVideoFramesDropped = 0;
let dvdVideoOutput = "pending";
let dvdVideoFrameAvailable = true;
const videoCadenceDurations = [];
let videoCadencePreviousPTS = null;
const dvdPerformance = {
  pumpCalls: 0, pumpMilliseconds: 0, maximumPumpMilliseconds: 0,
  outputFrames: 0, outputMilliseconds: 0, maximumOutputMilliseconds: 0,
};

function updateBufferTarget(reason = "bitrate") {
  const bytes = playbackBuffer.targetBytes(arm.playbackRate);
  const seconds = playbackBuffer.targetSeconds;
  const timeChanged = seconds !== bufferTargetSeconds;
  const rateChanged = arm.playbackRate !== bufferTargetRate;
  // Hysteresis avoids a resize for every small variable-bitrate fluctuation.
  if (!timeChanged && !rateChanged && Math.abs(bytes - bufferTargetBytes) < bufferTargetBytes * 0.25) return;
  const decision = {
    sequence: ++bufferResizeSequence,
    atMS: performance.now(),
    reason: bufferTargetBytes === 0 ? "startup" : rateChanged ? "playback-rate" : reason,
    previousBytes: bufferTargetBytes, targetBytes: bytes,
    previousSeconds: bufferTargetSeconds, targetSeconds: seconds,
  };
  sectorDevice.setPrefetchTargetBytes(bytes);
  bufferTargetBytes = bytes;
  bufferTargetSeconds = seconds;
  bufferTargetRate = arm.playbackRate;
  bufferResizeEvents.push(decision);
  if (bufferResizeEvents.length > 4) bufferResizeEvents.shift();
  post("playback-buffer-resized", { decision });
}

function videoCreditLimit() {
  return mediaKind === "bluray" ? blurayVideoCredits : arm?.videoQueueDepth ?? dvdVideoCredits;
}

function observePlaybackBufferHealth(audioHeadroomSeconds) {
  if (!Number.isFinite(audioHeadroomSeconds) || audioHeadroomSeconds < 0 ||
      audioHeadroomSeconds > 60 || playbackBuffer === null || arm.paused) return;
  const nowMS = performance.now();
  const waitMS = sectorDevice.metrics().waitMilliseconds;
  const elapsedMS = bufferHealthSample === null ? 0 : nowMS - bufferHealthSample.nowMS;
  if (elapsedMS >= 1000) {
    playbackBuffer.observeHealth(nowMS, {
      audioHeadroomSeconds,
      waitFraction: Math.min(1, Math.max(0, (waitMS - bufferHealthSample.waitMS) / elapsedMS)),
    });
    updateBufferTarget(playbackBuffer.reason);
    bufferHealthSample = {nowMS, waitMS};
  } else if (bufferHealthSample === null) bufferHealthSample = {nowMS, waitMS};
  sectorDevice.servicePrefetch();
}

const blurayMetrics = {
  videoPacketsDemuxed: 0,
  videoChunksSubmitted: 0,
  videoFramesDecoded: 0,
  videoFramesTransferred: 0,
  videoFramesWorkerDropped: 0,
  videoDecodeErrors: 0,
  videoPTSRegressions: 0,
  audioFramesDecoded: 0,
  audioSamplesDecoded: 0,
};
const blurayPeaks = {
  videoDecodeQueueSize: 0,
  videoEncodedBytesQueued: 0,
  videoFramesPending: 0,
  videoFramesOutstanding: 0,
  wasmHeapBytes: 0,
  retainedMediaPayloadBytes: 0,
  videoDemuxQueueSize: 0,
  videoDemuxBytesQueued: 0,
};
let blurayLastOutputPTS = null;
let blurayLastWasmHeapBytes = 0;

function post(type, details = {}, transfer = []) {
  self.postMessage({ type, ...details }, transfer);
}

function incrementMetric(name) {
  if (name === "video") {
    if (videoFramesDecoded < Number.MAX_SAFE_INTEGER) videoFramesDecoded += 1;
    return;
  }
  if (name === "audio") {
    if (audioFramesDecoded < Number.MAX_SAFE_INTEGER) audioFramesDecoded += 1;
    return;
  }
  if (trickVideoFramesDropped < Number.MAX_SAFE_INTEGER) trickVideoFramesDropped += 1;
}

function postDebugMetrics() {
  synchronizeBlurayDecodeQueue();
  if (mediaKind === "bluray") {
    try {
      const bytes = blurayWasmHeapBytes();
      blurayLastWasmHeapBytes = bytes;
      blurayPeaks.wasmHeapBytes = Math.max(blurayPeaks.wasmHeapBytes, bytes);
    } catch (_) { /* playback owns reporting fatal player errors */ }
  }
  post("debug-metrics", {
    source: "media",
    metrics: {
      sampledAtMS: performance.now(),
      ...blurayMetrics,
      videoFramesDecoded,
      audioFramesDecoded,
      trickVideoFramesDropped,
      streamInfo: arm?.media ?? null,
      videoDecoderBackend: blurayDecoderBackend,
      videoDecodeQueueSize: blurayVideoDecoder?.decodeQueueSize ?? 0,
      videoEncodedBytesQueued: blurayEncodedBytesQueued,
      videoFramesPending: blurayPendingVideoFrames.length,
      videoFramesOutstanding: blurayVideoReservations?.outstanding ?? 0,
      wasmHeapBytes: blurayLastWasmHeapBytes,
      retainedMediaPayloadBytes: 0,
      videoDemuxQueueSize: blurayDemuxVideoQueue.length,
      videoDemuxBytesQueued: blurayDemuxVideoBytes,
      readPerformance: sectorDevice?.metrics() ?? null,
      pumpPerformance: { ...dvdPerformance },
      peaks: { ...blurayPeaks },
      ...(bundledMuxer === null ? {} : {packaging: {
        ...bundledMuxer.snapshot(),
        ...(bundledAudioEncoder === null ? {} : {
          audioClippedSamples: bundledAudioEncoder.snapshot().audioClippedSamples,
          maximumAudioPeak: bundledAudioEncoder.snapshot().maximumAudioPeak,
        }),
      }}),
      ...(playbackBuffer === null ? {} : {
        buffering: {
          enabled: arm.readPrefetch,
          targetSeconds: playbackBuffer.targetSeconds,
          targetBytes: bufferTargetBytes,
          maximumBytes: playbackBuffer.maximumBytes,
          bufferedBytes: sectorDevice.bufferStatus().bufferedBytes,
          pendingBytes: sectorDevice.bufferStatus().pendingBytes,
          byteRate: playbackBuffer.byteRate,
          resizeEvents: bufferResizeEvents.map(event => ({ ...event })),
        },
      }),
      ...(mediaKind === "dvd" ? {
        dvdPerformance: { ...dvdPerformance, ...sectorDevice?.metrics() },
        dvdVideoOutput,
      } : {}),
    },
  });
}

function blurayWasmHeapBytes() {
  let bytes = 0;
  for (const owner of [dvdPlayer, blurayVideoDecoder]) {
    if (typeof owner?.memoryBytes !== "function") continue;
    const owned = owner.memoryBytes();
    if (!Number.isSafeInteger(owned) || owned < 0 || owned > maxBlurayWasmHeapBytes) {
      throw new Error("Blu-ray decoder reported an invalid WASM heap size");
    }
    bytes += owned;
  }
  if (!Number.isSafeInteger(bytes) || bytes > maxBlurayWasmHeapBytes) {
    throw new Error("Blu-ray WASM heap budget was exceeded");
  }
  return bytes;
}

function incrementBounded(object, name, amount = 1) {
  if (!Number.isSafeInteger(amount) || amount < 0) return;
  object[name] = Math.min(Number.MAX_SAFE_INTEGER, object[name] + amount);
}

function updateBlurayPeaks() {
  blurayPeaks.videoDemuxQueueSize = Math.max(
    blurayPeaks.videoDemuxQueueSize, blurayDemuxVideoQueue.length,
  );
  blurayPeaks.videoDemuxBytesQueued = Math.max(
    blurayPeaks.videoDemuxBytesQueued, blurayDemuxVideoBytes,
  );
  const decodeQueueSize = blurayVideoDecoder?.decodeQueueSize ?? 0;
  blurayPeaks.videoDecodeQueueSize = Math.max(
    blurayPeaks.videoDecodeQueueSize, decodeQueueSize,
  );
  blurayPeaks.videoEncodedBytesQueued = Math.max(
    blurayPeaks.videoEncodedBytesQueued, blurayEncodedBytesQueued,
  );
  blurayPeaks.videoFramesPending = Math.max(
    blurayPeaks.videoFramesPending, blurayPendingVideoFrames.length,
  );
  blurayPeaks.videoFramesOutstanding = Math.max(
    blurayPeaks.videoFramesOutstanding,
    blurayVideoReservations?.outstanding ?? 0,
  );
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function validGeneration(value) {
  return value instanceof Uint8Array && value.length === 16 && value.some(byte => byte !== 0);
}

function abandon(reason) {
  let changed = false;
  try {
    if (sectorDevice !== null) changed = sectorDevice.abandon();
    else if (scsiDevice !== null) changed = scsiDevice.abandon();
    else if (mailbox !== null) changed = mailbox.abandon();
  } catch (_) {
    // A corrupt or already terminal mailbox is still never reused.
  }
  try {
    if (transportPort !== null) transportPort.postMessage({ type: "mailbox-abandon", reason });
  } catch (_) {
    // The main thread also owns the direct SAB hard-abandon path.
  }
  return changed;
}

function closeDVDPlayer() {
  clearPrimedPlaybackFrames();
  if (dvdPlayer === null) return;
  const player = dvdPlayer;
  dvdPlayer = null;
  try { player.close(); } catch (_) { /* close is best-effort on a terminal decoder */ }
}

function closeVideoFrame(frame, dropped = true) {
  if (frame === null || typeof frame !== "object") return;
  try { frame.close(); } catch (_) { /* detached or already closed */ }
  if (dropped) incrementBounded(blurayMetrics, "videoFramesWorkerDropped");
}

function synchronizeBlurayDecodeQueue() {
  if (blurayVideoDecoder === null) {
    blurayEncodedQueue = [];
    blurayEncodedBytesQueued = 0;
    return;
  }
  const queueSize = blurayVideoDecoder.decodeQueueSize;
  if (!Number.isInteger(queueSize) || queueSize < 0 ||
      queueSize > maxBlurayDecodeQueueChunks) {
    blurayDecoderError = new Error("Blu-ray decoder reported an invalid decode queue");
    return;
  }
  while (blurayEncodedQueue.length > queueSize) {
    blurayEncodedBytesQueued -= blurayEncodedQueue.shift();
  }
  if (blurayEncodedBytesQueued < 0 ||
      blurayEncodedBytesQueued > maxBlurayEncodedBytesQueued) {
    blurayDecoderError = new Error("Blu-ray encoded-byte accounting failed");
  }
  updateBlurayPeaks();
}

function closeBlurayVideoDecoder() {
  blurayDecoderGeneration += 1;
  const decoder = blurayVideoDecoder;
  const reservations = blurayVideoReservations;
  blurayVideoDecoder = null;
  blurayDecoderBackend = null;
  blurayNativeDecoderConfig = null;
  blurayVideoReservations = null;
  blurayDecoderError = null;
  blurayEncodedQueue = [];
  blurayEncodedBytesQueued = 0;
  blurayNextSyntheticVideoTimestamp = firstSyntheticVideoTimestamp;
  bluraySyntheticVideoTimestamps.clear();
  blurayDiscardVideoOutput = false;
  for (const pending of blurayPendingVideoFrames) closeVideoFrame(pending.frame);
  blurayPendingVideoFrames = [];
  blurayLastOutputPTS = null;
  if (reservations !== null) {
    reservations.closed = true;
    reservations.outstanding = 0;
  }
  if (decoder === null) return;
  try { decoder.close(); } catch (_) { /* terminal decoder cleanup is best-effort */ }
}

function blurayFrameGeometry(frame, config, stream, expectedDisplay) {
  const visible = frame?.visibleRect;
  const codedWidth = frame?.codedWidth;
  const codedHeight = frame?.codedHeight;
  const displayWidth = frame?.displayWidth;
  const displayHeight = frame?.displayHeight;
  const surfaceBounds = blurayVideoFrameSurfaceBounds(
    config.codedWidth,
    config.codedHeight,
    stream.videoCodec,
  );
  if (frame === null || typeof frame !== "object" || typeof frame.close !== "function" ||
      !Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0 ||
      frame.timestamp > maximumEncodedTimestampMicroseconds ||
      (frame.duration !== null && frame.duration !== undefined &&
        (!Number.isSafeInteger(frame.duration) || frame.duration < 0 ||
          frame.duration > 2_000_000)) ||
      surfaceBounds === null ||
      !Number.isInteger(codedWidth) || codedWidth < surfaceBounds.minimumWidth ||
      codedWidth > surfaceBounds.maximumWidth ||
      !Number.isInteger(codedHeight) || codedHeight < surfaceBounds.minimumHeight ||
      codedHeight > surfaceBounds.maximumHeight ||
      visible === null || typeof visible !== "object" ||
      visible.x !== 0 || visible.y !== 0 ||
      visible.width !== config.codedWidth || visible.height !== config.codedHeight ||
      !Number.isInteger(displayWidth) || displayWidth < 2 ||
      displayWidth > maxBlurayWidth + 16 || !Number.isInteger(displayHeight) ||
      displayHeight < 2 || displayHeight > maxBlurayHeight + 16 ||
      expectedDisplay === null || typeof expectedDisplay !== "object") {
    return null;
  }
  return Object.freeze({
    codedWidth,
    codedHeight,
    visibleRect: Object.freeze({
      x: visible.x,
      y: visible.y,
      width: visible.width,
      height: visible.height,
    }),
    displayWidth: expectedDisplay.displayWidth,
    displayHeight: expectedDisplay.displayHeight,
    sampleAspectRatio: expectedDisplay.sampleAspectRatio,
  });
}

function blurayFrameDiagnostic(frame, config) {
  const number = value => Number.isFinite(value) ? String(value) : "?";
  let visible = null;
  try { visible = frame?.visibleRect; } catch (_) { /* diagnostic only */ }
  return `coded=${number(frame?.codedWidth)}x${number(frame?.codedHeight)} ` +
    `visible=${number(visible?.x)},${number(visible?.y)},` +
      `${number(visible?.width)}x${number(visible?.height)} ` +
    `display=${number(frame?.displayWidth)}x${number(frame?.displayHeight)} ` +
    `configured=${number(config?.codedWidth)}x${number(config?.codedHeight)}`;
}

function drainBlurayVideoFrames() {
  if (arm?.credits === null || arm?.credits === undefined) return;
  while (!terminal && arm.credits.video > 0 && blurayPendingVideoFrames.length > 0) {
    const pending = blurayPendingVideoFrames.shift();
    transferBlurayVideoFrame(pending.frame, pending.geometry, pending.timing);
  }
  updateBlurayPeaks();
}

function blurayVideoFrameTiming(frame) {
  const durationMicroseconds = frame.duration ?? Math.round(
    1_000_000 * arm.videoStreamMetadata.avgFrameRateDenominator /
      arm.videoStreamMetadata.avgFrameRateNumerator,
  );
  return normalizedFrameTiming({
    pts: BigInt(frame.timestamp),
    duration: BigInt(durationMicroseconds),
    timeBase: { numerator: 1, denominator: 1_000_000 },
  }, "video");
}

function transferBlurayVideoFrame(frame, geometry, timing) {
  if (terminal || mediaKind !== "bluray" || arm?.credits?.video < 1) {
    closeVideoFrame(frame);
    return;
  }
  const { ptsSeconds, durationSeconds } = timing;
  arm.credits.video -= 1;
  arm.positionSeconds = Math.min(
    arm.durationSeconds,
    Math.max(arm.positionSeconds, ptsSeconds + durationSeconds),
  );
  try {
    post("bluray-video-frame", {
      frame,
      width: geometry.visibleRect.width,
      height: geometry.visibleRect.height,
      codedWidth: geometry.codedWidth,
      codedHeight: geometry.codedHeight,
      visibleRect: geometry.visibleRect,
      displayWidth: geometry.displayWidth,
      displayHeight: geometry.displayHeight,
      sampleAspectRatio: geometry.sampleAspectRatio,
      ptsSeconds,
      durationSeconds,
      playbackRate: arm.playbackRate,
      playbackEpoch: arm.playbackEpoch,
    }, [frame]);
    incrementBounded(blurayMetrics, "videoFramesTransferred");
  } catch (error) {
    arm.credits.video += 1;
    closeVideoFrame(frame);
    blurayDecoderError = error;
    wakePlayback();
  }
}

function blurayCodecError(message) {
  const error = new Error(message);
  error.code = "bluray_unsupported_codec";
  return error;
}

function blurayCodecLabel(value) {
  return Object.freeze({
    h264: "H.264",
    hevc: "HEVC",
    vc1: "VC-1",
    mpeg2video: "MPEG-2",
    mpeg1video: "MPEG-1",
  })[value] ?? "video";
}

function webCodecsErrorDiagnostic(error) {
  const clean = value => typeof value === "string"
    ? value.replace(/[\r\n\t]+/g, " ").slice(0, 120)
    : "";
  const name = clean(error?.name);
  const message = clean(error?.message);
  if (name !== "" && message !== "") return `${name}: ${message}`;
  return name || message || "unknown decoder error";
}

function acceptBlurayVideoFrame(
  frame,
  generation,
  reservations,
  decoder,
  candidate,
  expectedDisplay,
) {
  if (generation !== blurayDecoderGeneration || terminal || decoder !== blurayVideoDecoder) {
    closeVideoFrame(frame);
    return;
  }
  if (reservations.closed || reservations !== blurayVideoReservations ||
      reservations.outstanding < 1) {
    closeVideoFrame(frame);
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    blurayDecoderError = new Error("Blu-ray decoder returned an unreserved VideoFrame");
    wakePlayback();
    return;
  }
  reservations.outstanding -= 1;
  if (bluraySyntheticVideoTimestamps.delete(frame?.timestamp)) {
    incrementBounded(blurayMetrics, "videoFramesDecoded");
    videoFramesDecoded = blurayMetrics.videoFramesDecoded;
    closeVideoFrame(frame);
    synchronizeBlurayDecodeQueue();
    wakePlayback();
    return;
  }
  const geometry = blurayFrameGeometry(frame, candidate, arm.videoStreamMetadata, expectedDisplay);
  if (geometry === null) {
    const diagnostic = blurayFrameDiagnostic(frame, candidate);
    closeVideoFrame(frame);
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    blurayDecoderError = new Error(
      `Blu-ray decoder returned a malformed VideoFrame (${diagnostic})`,
    );
    wakePlayback();
    return;
  }
  let timing;
  try {
    timing = blurayVideoFrameTiming(frame);
  } catch (error) {
    closeVideoFrame(frame);
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    blurayDecoderError = error;
    wakePlayback();
    return;
  }
  incrementBounded(blurayMetrics, "videoFramesDecoded");
  videoFramesDecoded = blurayMetrics.videoFramesDecoded;
  if (blurayVideoOutputFloorSeconds !== null &&
      timing.ptsSeconds < blurayVideoOutputFloorSeconds) {
    if (blurayNativeSeekRecovery !== null) {
      blurayNativeSeekRecovery.videoFramesDiscarded += 1;
      if (blurayNativeSeekRecovery.videoFramesDiscarded >
          maxBlurayNativeSeekPrerollFrames) {
        incrementBounded(blurayMetrics, "videoDecodeErrors");
        blurayDecoderError = new Error("Blu-ray native seek preroll exceeded its frame bound");
      }
    }
    closeVideoFrame(frame);
    synchronizeBlurayDecodeQueue();
    wakePlayback();
    return;
  }
  if (blurayNativeSeekRecovery !== null) {
    const recovery = blurayNativeSeekRecovery;
    globalThis.console?.info?.(
      `[LASERWEB media] native ${blurayCodecLabel(arm.videoStreamMetadata.videoCodec)} ` +
      `seek preroll complete ` + JSON.stringify({
        targetSeconds: recovery.targetSeconds,
        requestedSeekSeconds: recovery.requestedSeekSeconds,
        actualStartSeconds: recovery.actualStartSeconds,
        attempts: recovery.attempts,
        videoFramesDiscarded: recovery.videoFramesDiscarded,
        audioFramesDiscarded: recovery.audioFramesDiscarded,
      }),
    );
    blurayNativeSeekRecovery = null;
    blurayDiscardVideoOutput = false;
  }
  if (blurayDiscardVideoOutput) {
    closeVideoFrame(frame);
    synchronizeBlurayDecodeQueue();
    wakePlayback();
    return;
  }
  if (blurayLastOutputPTS !== null && frame.timestamp < blurayLastOutputPTS) {
    incrementBounded(blurayMetrics, "videoPTSRegressions");
  }
  blurayLastOutputPTS = frame.timestamp;
  if (arm.playbackRate > 1) {
    const minimumSourceInterval = arm.playbackRate / maxTrickVideoFramesPerSecond;
    const previousPTS = arm.lastTrickVideoPTS;
    if (previousPTS !== null && timing.ptsSeconds >= previousPTS &&
        timing.ptsSeconds - previousPTS + Number.EPSILON < minimumSourceInterval) {
      arm.positionSeconds = Math.min(
        arm.durationSeconds,
        Math.max(arm.positionSeconds, timing.ptsSeconds + timing.durationSeconds),
      );
      closeVideoFrame(frame);
      incrementMetric("trick-drop");
      synchronizeBlurayDecodeQueue();
      wakePlayback();
      return;
    }
    arm.lastTrickVideoPTS = timing.ptsSeconds;
  } else {
    arm.lastTrickVideoPTS = null;
  }
  if (arm.credits.video > 0) transferBlurayVideoFrame(frame, geometry, timing);
  else if (blurayPendingVideoFrames.length < blurayPendingVideoFrameBound()) {
    blurayPendingVideoFrames.push({ frame, geometry, timing });
    updateBlurayPeaks();
  } else {
    closeVideoFrame(frame);
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    blurayDecoderError = new Error("Blu-ray decoder exceeded the decoded-frame bound");
  }
  synchronizeBlurayDecodeQueue();
  wakePlayback();
}

function verifySoftwareVideoFrameConstruction(bitDepth) {
  if (typeof self.VideoFrame !== "function") {
    throw blurayCodecError("This browser cannot construct decoded Blu-ray VideoFrames");
  }
  const tenBit = bitDepth === 10;
  const pixels = new Uint8Array(tenBit ? 12 : 6);
  let frame = null;
  try {
    frame = new self.VideoFrame(pixels, {
      format: tenBit ? "I420P10" : "I420",
      codedWidth: 2,
      codedHeight: 2,
      timestamp: 0,
      duration: 1,
      layout: [
        { offset: 0, stride: tenBit ? 4 : 2 },
        { offset: tenBit ? 8 : 4, stride: tenBit ? 2 : 1 },
        { offset: tenBit ? 10 : 5, stride: tenBit ? 2 : 1 },
      ],
      visibleRect: { x: 0, y: 0, width: 2, height: 2 },
      displayWidth: 2,
      displayHeight: 2,
    });
  } catch (_) {
    throw blurayCodecError(
      `This browser cannot construct ${tenBit ? "I420P10" : "I420"} Blu-ray VideoFrames`,
    );
  } finally {
    pixels.fill(0);
    closeVideoFrame(frame, false);
  }
}

function createSoftwareVideoDecoder(adapter, output) {
  let closed = false;

  function emit(rawFrames) {
    if (!Array.isArray(rawFrames)) {
      throw new Error("FFmpeg video fallback returned malformed video data");
    }
    let index = 0;
    try {
      for (; index < rawFrames.length; index += 1) {
        const raw = rawFrames[index];
        let frame = null;
        try {
          if (closed || !(raw?.data instanceof Uint8Array)) {
            throw new Error("FFmpeg video fallback returned malformed video data");
          }
          frame = new self.VideoFrame(raw.data, {
            format: raw.format,
            codedWidth: raw.codedWidth,
            codedHeight: raw.codedHeight,
            timestamp: raw.timestamp,
            duration: raw.duration,
            layout: raw.layout,
            visibleRect: raw.visibleRect,
            displayWidth: raw.displayWidth,
            displayHeight: raw.displayHeight,
          });
          output(frame);
          frame = null;
          if (blurayDecoderError !== null) throw blurayDecoderError;
        } finally {
          raw?.data?.fill?.(0);
          closeVideoFrame(frame);
        }
      }
    } catch (error) {
      for (const remaining of rawFrames.slice(index + 1)) remaining?.data?.fill?.(0);
      throw error;
    }
  }

  return {
    get decodeQueueSize() { return 0; },
    decode(accessUnit) {
      if (closed) throw new Error("FFmpeg video fallback is closed");
      emit(adapter.decode(accessUnit));
    },
    async flush() {
      if (closed) throw new Error("FFmpeg video fallback is closed");
      emit(adapter.flush());
    },
    reset() {
      if (closed) throw new Error("FFmpeg video fallback is closed");
      adapter.reset();
    },
    memoryBytes() {
      if (closed) throw new Error("FFmpeg video fallback is closed");
      return adapter.memoryBytes();
    },
    close() {
      if (closed) return;
      closed = true;
      adapter.close();
    },
  };
}

async function createBlurayVideoDecoder(config, stream, requiredBackend = null) {
  closeBlurayVideoDecoder();
  const nativeBackend = `webcodecs-${stream.videoCodec}`;
  const nativeEligible = new Set(["h264", "hevc"]).has(stream.videoCodec);
  if (!new Set(["h264", "hevc", "vc1", "mpeg2video", "mpeg1video"])
    .has(stream.videoCodec) ||
      (requiredBackend !== null && !nativeEligible) ||
      (requiredBackend !== null && requiredBackend !== nativeBackend)) {
    throw new Error("Blu-ray required decoder backend is malformed");
  }
  const candidate = Object.freeze({
    codec: config.codec,
    codedWidth: config.codedWidth,
    codedHeight: config.codedHeight,
    hardwareAcceleration: "prefer-hardware",
  });
  const expectedDisplay = blurayDisplayGeometry(
    config.codedWidth,
    config.codedHeight,
    stream.displayAspectRatio.numerator,
    stream.displayAspectRatio.denominator,
  );
  if (expectedDisplay === null) throw new Error("Blu-ray display geometry is malformed");
  const generation = blurayDecoderGeneration;
  const reservations = {
    generation,
    outstanding: 0,
    closed: false,
  };
  const forcedFallback = requiredBackend === null &&
    (arm?.videoDecoderPreference === "software" ||
      !nativeEligible ||
      (stream.videoCodec === "h264" && self.__laserwebForceFFmpegH264Fallback === true));
  let nativeSupported = nativeEligible && requiredBackend === nativeBackend;
  if (nativeEligible && !forcedFallback && !nativeSupported &&
      typeof self.VideoDecoder === "function" &&
      typeof self.VideoDecoder.isConfigSupported === "function" &&
      typeof self.EncodedVideoChunk === "function") {
    try {
      nativeSupported = (await self.VideoDecoder.isConfigSupported(candidate))?.supported === true;
    } catch (_) { /* the separately built fallback is the next capability probe */ }
  }
  if (nativeSupported && (typeof self.VideoDecoder !== "function" ||
      typeof self.EncodedVideoChunk !== "function")) {
    throw blurayCodecError(
      `The selected native Blu-ray ${blurayCodecLabel(stream.videoCodec)} decoder became unavailable`,
    );
  }
  let decoder;
  if (nativeSupported) {
    decoder = new self.VideoDecoder({
      output(frame) {
        acceptBlurayVideoFrame(
          frame, generation, reservations, decoder, candidate, expectedDisplay,
        );
      },
      error(error) {
        if (generation !== blurayDecoderGeneration || terminal) return;
        incrementBounded(blurayMetrics, "videoDecodeErrors");
        blurayDecoderError = new Error(
          `WebCodecs failed to decode Blu-ray ${blurayCodecLabel(stream.videoCodec)} video ` +
          `(${webCodecsErrorDiagnostic(error)}; queue=${decoder.decodeQueueSize}; ` +
          `outstanding=${reservations.outstanding}; encodedBytes=${blurayEncodedBytesQueued})`,
        );
        wakePlayback();
      },
    });
    try {
      decoder.configure(candidate);
      decoder.addEventListener("dequeue", () => {
        if (generation !== blurayDecoderGeneration || decoder !== blurayVideoDecoder) return;
        synchronizeBlurayDecodeQueue();
        wakePlayback();
      });
    } catch (_) {
      try { decoder.close(); } catch (_) {}
      throw blurayCodecError(
        `This browser could not configure its Blu-ray ${blurayCodecLabel(stream.videoCodec)} decoder`,
      );
    }
    blurayDecoderBackend = nativeBackend;
    blurayNativeDecoderConfig = candidate;
  } else {
    verifySoftwareVideoFrameConstruction(stream.bitDepth);
    const h264 = stream.videoCodec === "h264";
    const adapterURL = h264
      ? (typeof self.__laserwebFFmpegH264DecoderAdapterURL === "string"
          ? self.__laserwebFFmpegH264DecoderAdapterURL : "./ffmpeg-h264-decoder.js")
      : (typeof self.__laserwebFFmpegVideoDecoderAdapterURL === "string"
          ? self.__laserwebFFmpegVideoDecoderAdapterURL : "./ffmpeg-video-decoder.js");
    const moduleURL = h264
      ? (typeof self.__laserwebFFmpegH264DecoderModuleURL === "string"
          ? self.__laserwebFFmpegH264DecoderModuleURL : "./ffmpeg-h264-decoder.mjs")
      : (typeof self.__laserwebFFmpegVideoDecoderModuleURL === "string"
          ? self.__laserwebFFmpegVideoDecoderModuleURL : "./ffmpeg-video-decoder.mjs");
    let adapterModule;
    let generatedModule;
    try {
      [adapterModule, generatedModule] = await Promise.all([
        import(adapterURL),
        import(moduleURL),
      ]);
    } catch (_) {
      throw blurayCodecError("The FFmpeg video fallback modules are unavailable");
    }
    const createDecoder = h264
      ? adapterModule.createFFmpegH264Decoder
      : adapterModule.createFFmpegVideoDecoder;
    if (typeof createDecoder !== "function" ||
        typeof generatedModule.default !== "function") {
      throw blurayCodecError("The FFmpeg video fallback modules are malformed");
    }
    let adapter;
    try {
      adapter = await createDecoder({
        moduleFactory: generatedModule.default,
        videoStreamMetadata: stream,
      });
      decoder = createSoftwareVideoDecoder(adapter, frame => {
        acceptBlurayVideoFrame(
          frame, generation, reservations, decoder, candidate, expectedDisplay,
        );
      });
    } catch (_) {
      try { adapter?.close(); } catch (_) {}
      throw blurayCodecError(
        `The FFmpeg ${blurayCodecLabel(stream.videoCodec)} fallback could not be initialized`,
      );
    }
    blurayDecoderBackend = `ffmpeg-wasm-${stream.videoCodec}`;
  }
  blurayVideoDecoder = decoder;
  blurayVideoReservations = reservations;
  try {
    blurayLastWasmHeapBytes = blurayWasmHeapBytes();
    blurayPeaks.wasmHeapBytes = Math.max(
      blurayPeaks.wasmHeapBytes,
      blurayLastWasmHeapBytes,
    );
  } catch (error) {
    closeBlurayVideoDecoder();
    throw error;
  }
}

async function prepareBlurayVideoDecoderForSeek() {
  const decoder = blurayVideoDecoder;
  const reservations = blurayVideoReservations;
  const backend = blurayDecoderBackend;
  if (decoder === null || reservations === null || reservations.closed ||
      reservations.generation !== blurayDecoderGeneration) {
    throw new Error("Blu-ray video decoder is unavailable");
  }
  const nativeBackend = backend === "webcodecs-h264" || backend === "webcodecs-hevc";
  if ((!nativeBackend && !backend?.startsWith("ffmpeg-wasm-")) ||
      nativeBackend !== (blurayNativeDecoderConfig !== null)) {
    throw new Error("Blu-ray video decoder configuration is unavailable");
  }

  for (const pending of blurayPendingVideoFrames) closeVideoFrame(pending.frame);
  blurayPendingVideoFrames = [];
  blurayDiscardVideoOutput = true;
  if (nativeBackend) {
    // Closing discards queued output and reference state from the old GOP.
    // Configure a fresh native decoder after the disc seek; this replaces
    // decoder state without changing the WebCodecs backend.
    closeBlurayVideoDecoder();
    return backend;
  }
  try {
    await decoder.flush();
    decoder.reset();
  } catch (_) {
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    throw new Error("Blu-ray decoder could not prepare video for seeking");
  }

  synchronizeBlurayDecodeQueue();
  if (blurayDecoderError !== null) throw blurayDecoderError;
  if (decoder !== blurayVideoDecoder || reservations !== blurayVideoReservations ||
      decoder.decodeQueueSize !== 0 || blurayEncodedBytesQueued !== 0 ||
      reservations.outstanding !== 0) {
    throw new Error("Blu-ray decoder retained undecoded video before the seek");
  }
  blurayLastOutputPTS = null;
  return null;
}

function wakePlayback() {
  if (playbackWake === null) return;
  const wake = playbackWake;
  playbackWake = null;
  wake();
}

function safeDVDCode(error) {
  const code = error?.code;
  return typeof code === "string" && /^[a-z0-9_]{1,48}$/.test(code)
    ? code
    : "dvd_playback_failure";
}

function fail(error) {
  if (terminal) return;
  // Worker exceptions do not otherwise reach the page console once the
  // failure is normalized for the UI. Emit only the bounded internal message;
  // never include tickets, media bytes, or arbitrary object serialization.
  const diagnostic = error instanceof Error && typeof error.message === "string"
    ? error.message.replace(/[\r\n\t]+/g, " ").slice(0, 240)
    : "unknown media Worker failure";
  globalThis.console?.error?.(`[LASERWEB media] ${failureStage}: ${diagnostic}`);
  terminal = true;
  pendingPlaybackControl = null;
  bundledProbeResolve?.("frames");
  bundledProbeResolve = null;
  bundledMuxer?.close();
  bundledAudioEncoder?.close();
  wakePlayback();
  // Report the cause before abandoning the mailbox closes the sibling
  // transport. Its close event can otherwise tear down this Worker first.
  if (mode === "dvd-playback") {
    const readFailure = folderReadFailure();
    let code = safeDVDCode(error);
    if (readFailure !== null && !["disc_protected_or_unknown", "encrypted_units", "encrypted_stream"].includes(code)) {
      code = "folder_read_refused";
    }
    post("dvd-playback-failure", {
      code,
      ...(readFailure === null ? {} : { readFailure }),
      stage: failureStage,
      error: mediaKind === "bluray"
        ? `Blu-ray playback stopped during ${failureStage}`
        : `clear DVD playback stopped during ${failureStage}`,
      detail: diagnostic,
    });
  } else {
    post("sector-proof-failure", {
      code: typeof error?.code === "string" ? error.code : "media_worker_failure",
      stage: typeof error?.stage === "string" ? error.stage : "runtime",
      error: error instanceof Error ? error.message : "unknown media Worker failure",
    });
  }
  closeBlurayVideoDecoder();
  closeDVDPlayer();
  abandon("media worker failure");
}

function validateCapability(message) {
  if (typeof SharedArrayBuffer === "undefined" || !(message.buffer instanceof SharedArrayBuffer) ||
      !Number.isInteger(message.transportIncarnation) || message.transportIncarnation <= 0 ||
      message.transportIncarnation > 0xffffffff || typeof message.sessionEpoch !== "bigint" ||
      message.sessionEpoch <= 0n || !validGeneration(message.mediaGeneration) ||
      !Number.isInteger(message.maxDataInBytes) || message.maxDataInBytes < 2048 ||
      message.maxDataInBytes > V1.maxDataInBytes || !Number.isInteger(message.maxTimeoutMS) ||
      message.maxTimeoutMS < V1.minTimeoutMS || message.maxTimeoutMS > V1.maxControlTimeoutMS) {
    throw new Error("mailbox capability is malformed");
  }
  return {
    buffer: message.buffer,
    transportIncarnation: message.transportIncarnation,
    sessionEpoch: message.sessionEpoch,
    mediaGeneration: Uint8Array.from(message.mediaGeneration),
    maxDataInBytes: message.maxDataInBytes,
    maxTimeoutMS: message.maxTimeoutMS,
  };
}

function folderReadFailure() {
  const failure = capability?.folder === undefined ? null : sectorDevice?.lastReadFailure ?? null;
  return failure === null ? null : { name: String(failure.name).slice(0, 40), path: String(failure.path).slice(0, 160) };
}

// Folder mode carries the picked File objects instead of a SCSI mailbox. The
// binding fields mirror the main thread's arm message so the existing
// bindingMatches() check still pairs exactly one selection with one arm.
function validateFolderCapability(message) {
  if (!Array.isArray(message.entries) || message.entries.length === 0 ||
      !Number.isInteger(message.transportIncarnation) || message.transportIncarnation <= 0 ||
      typeof message.sessionEpoch !== "bigint" || message.sessionEpoch <= 0n ||
      !validGeneration(message.mediaGeneration)) {
    throw new Error("folder capability is malformed");
  }
  return {
    folder: { entries: message.entries, label: typeof message.label === "string" ? message.label : "" },
    transportIncarnation: message.transportIncarnation,
    sessionEpoch: message.sessionEpoch,
    mediaGeneration: Uint8Array.from(message.mediaGeneration),
    maxDataInBytes: V1.maxDataInBytes,
    maxTimeoutMS: V1.maxReadTimeoutMS,
  };
}

async function prepareFolderDevice() {
  post("dvd-playback-progress", { stage: "scan-folder" });
  folderModule = await import(self.__laserwebFolderSourceURL ?? "./folder-source.js");
  if (terminal) return null;
  try {
    folderSource = folderModule.openFolderSource(capability.folder.entries, { label: capability.folder.label });
  } catch (cause) {
    const error = new Error(cause?.message ?? "folder is not a playable disc");
    error.code = typeof cause?.code === "string" ? cause.code : "folder_not_disc";
    throw error;
  }
  capability.folder.entries = null;
  sectorDevice = new folderModule.FolderSectorDevice({
    image: folderSource.image,
    ...(typeof self.__laserwebFolderReadSync === "function" ? { readSync: self.__laserwebFolderReadSync } : {}),
    ...(typeof self.__laserwebFolderReadAsync === "function" ? { readAsync: self.__laserwebFolderReadAsync } : {}),
  });
  const probe = { capacity: sectorDevice.capacity(), currentProfile: folderSource.currentProfile };
  mediaKind = folderSource.kind;
  post("disc-playback-detected", { kind: mediaKind, currentProfile: probe.currentProfile });
  if (mediaKind === "dvd") {
    // No drive copyright status exists here; sample title VOBs instead. A
    // refused read or any scrambled pack keeps the default gate closed.
    failureStage = "check-protection";
    post("dvd-playback-progress", { stage: "check-protection" });
    let result;
    try {
      result = folderModule.probeFolderDVDProtection(folderSource.image, sectorDevice);
    } catch (error) {
      result = { status: "unavailable", errorName: String(error?.name ?? "Error").slice(0, 40) };
    }
    if (result.status !== "clear" && arm?.attemptProtected === true) {
      // Diagnostic switch: record the status and let the reads reach the drive.
      post("protected-attempt", {
        kind: "dvd", status: `folder ${result.status}`,
        ...(result.errorName ? { error: `${result.errorName} ${result.path ?? ""}`.trim() } : {}),
      });
    } else if (result.status !== "clear") {
      const error = new Error(`folder DVD protection status is ${result.status}`);
      error.code = "disc_protected_or_unknown";
      throw error;
    }
  }
  return { binding: null, handoff: { clientReadEpoch: 1n }, probe };
}

function bindingMatches(left, right) {
  return left.transportIncarnation === right.transportIncarnation &&
    left.sessionEpoch === right.sessionEpoch && equalBytes(left.mediaGeneration, right.mediaGeneration);
}

function prepareSectorDevice(onStage, readAheadBlocks, beforeDetach = () => {}) {
  const binding = {
    transportIncarnation: capability.transportIncarnation,
    sessionEpoch: capability.sessionEpoch,
    mediaGeneration: capability.mediaGeneration,
  };
  const scsiLimits = {
    maxTransferBytes: capability.maxDataInBytes,
    maxTimeoutMS: capability.maxTimeoutMS,
  };
  const readLimits = {
    maxTransferBytes: capability.maxDataInBytes,
    maxTimeoutMS: Math.min(capability.maxTimeoutMS, V1.maxReadTimeoutMS),
  };
  mailbox = attachMailbox(capability.buffer, binding);
  scsiDevice = new ScsiDevice({
    mailbox,
    port: transportPort,
    ...binding,
    limits: scsiLimits,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 1n,
  });

  const probe = probeMedia(scsiDevice, {
    onStage,
  });
  beforeDetach(scsiDevice, probe);
  const handoff = scsiDevice.detach();
  scsiDevice = null;
  sectorDevice = new SectorDevice({
    mailbox,
    port: transportPort,
    ...binding,
    capacity: probe.capacity,
    limits: readLimits,
    readTimeoutMS: V1.minTimeoutMS,
    ...(readAheadBlocks === undefined ? {} : {
      readAheadBlocks: Math.min(
        readAheadBlocks, Math.floor(readLimits.maxTransferBytes / 2048), 256,
      ),
    }),
    ...handoff,
  });
  return { binding, handoff, probe };
}

function runProof() {
  if (started || capability === null || arm === null) return;
  if (capability.folder !== undefined) throw new Error("the sector proof requires laserwebd");
  if (!bindingMatches(capability, arm)) throw new Error("main and transport mailbox capabilities differ");
  if (self.crossOriginIsolated !== true) throw new Error("media Worker is not cross-origin isolated");
  started = true;
  const { binding, handoff, probe } = prepareSectorDevice(
    stage => post("sector-proof-progress", { stage }),
    undefined,
  );

  post("sector-proof-progress", { stage: "read-sector-zero" });
  const bytes = sectorDevice.readBlocks(0, 1, handoff.clientReadEpoch, {
    deadlineMS: performance.now() + 10_000,
  });
  const byteLength = bytes.length;
  bytes.fill(0);
  if (byteLength !== 2048) throw new Error("SectorDevice returned the wrong smoke-read length");
  terminal = true;
  post("sector-proof-complete", {
    byteLength,
    lastLba: probe.capacity.lastLba,
    logicalBlockSize: probe.capacity.logicalBlockSize,
    currentProfile: probe.currentProfile,
    transportIncarnation: binding.transportIncarnation,
    sessionEpoch: binding.sessionEpoch.toString(),
  });
}

function frameSeconds(value, timeBase, name) {
  if (typeof value !== "bigint" || timeBase === null || typeof timeBase !== "object" ||
      !Number.isInteger(timeBase.numerator) || timeBase.numerator <= 0 ||
      !Number.isInteger(timeBase.denominator) || timeBase.denominator <= 0) {
    throw new Error(`decoded ${name} timestamp is malformed`);
  }
  const seconds = Number(value) * timeBase.numerator / timeBase.denominator;
  if (!Number.isFinite(seconds) || Math.abs(seconds) > 24 * 60 * 60) {
    throw new Error(`decoded ${name} timestamp is out of range`);
  }
  return seconds;
}

function resetPlaybackTiming(positionSeconds) {
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0 ||
      positionSeconds > maxDVDPlaybackSeconds) {
    throw new Error("DVD playback timing origin is malformed");
  }
  playbackTimingOriginSeconds = positionSeconds;
  videoCadenceDurations.length = 0;
  videoCadencePreviousPTS = null;
  for (const stream of ["video", "audio"]) {
    streamTiming[stream] = null;
    streamTimestampOffset[stream] = 0;
    seekPrerollFrames[stream] = 0;
  }
  if (arm !== null && Object.hasOwn(arm, "lastTrickVideoPTS")) {
    arm.lastTrickVideoPTS = null;
  }
}

function normalizedFrameTiming(frame, stream) {
  const durationSeconds = frameSeconds(frame.duration, frame.timeBase, `${stream} duration`);
  if (durationSeconds < 0 || durationSeconds > 2) {
    throw new Error(`decoded ${stream} duration is out of range`);
  }
  const previous = streamTiming[stream];
  let ptsSeconds;
  if (frame.pts === avNoPTS) {
    ptsSeconds = previous === null
      ? playbackTimingOriginSeconds
      : previous.ptsSeconds + (previous.durationSeconds > 0
        ? previous.durationSeconds
        : frame.timeBase.numerator / frame.timeBase.denominator);
  } else {
    ptsSeconds = frameSeconds(frame.pts, frame.timeBase, stream);
    if (previous === null) {
      const delta = ptsSeconds - playbackTimingOriginSeconds;
      // dvdvideo seeks to a VOBU, then resets the sub-demuxer. Some discs
      // expose the first packet with a timestamp from the old discontinuity
      // (or several seconds after the requested time). Preserve ordinary GOP
      // preroll, but re-anchor a clearly discontinuous first timestamp.
      if (delta > maxPostSeekLeadBeforeResyncSeconds ||
          delta < -maxPostSeekLagBeforeResyncSeconds) {
        streamTimestampOffset[stream] = -delta;
      }
    }
    ptsSeconds += streamTimestampOffset[stream];
  }
  streamTiming[stream] = { ptsSeconds, durationSeconds };
  return { ptsSeconds, durationSeconds };
}

function discardSeekPreroll(output, stream) {
  if (output.ptsSeconds + output.durationSeconds >= playbackTimingOriginSeconds) return false;
  seekPrerollFrames[stream] += 1;
  if (output.rgba instanceof Uint8ClampedArray) output.rgba.fill(0);
  for (const plane of output.planes ?? []) plane.fill(0);
  if (seekPrerollFrames[stream] > maxSeekPrerollFramesPerStream) {
    throw new Error(`DVD ${stream} seek preroll exceeded its frame bound`);
  }
  return true;
}

function validPlaybackRate(value) {
  return Number.isInteger(value) && trickPlaybackRates.has(value);
}

function validUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function validBlurayCodec(value, metadata) {
  if (typeof value !== "string") return false;
  if (metadata.videoCodec === "h264") {
    return /^avc1\.[0-9a-f]{6}$/.test(value) &&
      value === `avc1.${metadata.profileIDC.toString(16).padStart(2, "0")}` +
        `${metadata.compatibilityByte.toString(16).padStart(2, "0")}` +
        `${metadata.levelIDC.toString(16).padStart(2, "0")}`;
  }
  if (metadata.videoCodec !== "hevc") {
    return new Set(["vc1", "mpeg2video", "mpeg1video"]).has(metadata.videoCodec) &&
      value === metadata.videoCodec;
  }
  if (!/^[0-9A-F]{12}$/.test(metadata.constraintIndicatorFlags)) return false;
  const profileSpace = ["", "A", "B", "C"][metadata.profileSpace];
  if (profileSpace === undefined) return false;
  const constraintBytes = metadata.constraintIndicatorFlags.match(/../g);
  while (constraintBytes.length > 1 && constraintBytes.at(-1) === "00") {
    constraintBytes.pop();
  }
  return value === `hev1.${profileSpace}${metadata.profileIDC}.` +
    `${metadata.compatibilityFlags.toString(16).toUpperCase()}.` +
    `${metadata.tierFlag === 1 ? "H" : "L"}${metadata.levelIDC}.` +
    constraintBytes.join("");
}

function validateBlurayPlaybackMetadata(value, expectedTitle) {
  if (value === null || typeof value !== "object" ||
      !Number.isInteger(value.titleCount) || value.titleCount < 1 ||
      value.titleCount > maxDVDTitles || !Number.isInteger(value.currentTitle) ||
      value.currentTitle < 1 || value.currentTitle > value.titleCount ||
      !Number.isInteger(value.durationMilliseconds) || value.durationMilliseconds < 0 ||
      value.durationMilliseconds > maxDVDPlaybackSeconds * 1000 ||
      !Number.isInteger(value.positionMilliseconds) || value.positionMilliseconds < 0 ||
      value.positionMilliseconds > value.durationMilliseconds ||
      value.durationSeconds !== value.durationMilliseconds / 1000 ||
      value.positionSeconds !== value.positionMilliseconds / 1000 ||
      typeof value.seekable !== "boolean" || (value.seekable && value.durationMilliseconds === 0) ||
      (expectedTitle !== undefined && value.currentTitle !== expectedTitle)) {
    throw new Error("Blu-ray playback metadata is malformed");
  }
  const config = value.videoDecoderConfig;
  const stream = value.videoStreamMetadata;
  if (config === null || typeof config !== "object" || stream === null ||
      typeof stream !== "object" || Object.keys(config).length !== 3 ||
      !Number.isInteger(config.codedWidth) || config.codedWidth < 2 ||
      config.codedWidth > maxBlurayWidth || config.codedWidth % 2 !== 0 ||
      !Number.isInteger(config.codedHeight) || config.codedHeight < 2 ||
      config.codedHeight > maxBlurayHeight || config.codedHeight % 2 !== 0 ||
      !["h264", "hevc", "vc1", "mpeg2video", "mpeg1video"].includes(
        stream.videoCodec,
      ) ||
      !Number.isInteger(stream.profileSpace) || stream.profileSpace < 0 ||
      stream.profileSpace > 3 || !Number.isInteger(stream.tierFlag) ||
      stream.tierFlag < 0 || stream.tierFlag > 1 ||
      !Number.isInteger(stream.profileIDC) || stream.profileIDC < 0 || stream.profileIDC > 255 ||
      !Number.isInteger(stream.compatibilityByte) || stream.compatibilityByte < 0 ||
      stream.compatibilityByte > 255 || !validUint32(stream.compatibilityFlags) ||
      typeof stream.constraintIndicatorFlags !== "string" ||
      !/^[0-9A-F]{12}$/.test(stream.constraintIndicatorFlags) ||
      !Number.isInteger(stream.levelIDC) ||
      stream.levelIDC < 0 || stream.levelIDC > 255 ||
      config.codedWidth !== stream.codedWidth || config.codedHeight !== stream.codedHeight ||
      !validBlurayCodec(config.codec, stream) ||
      !["yuv420p", "yuv420p10le"].includes(stream.pixelFormat) ||
      stream.chroma !== "4:2:0" || ![8, 10].includes(stream.bitDepth) ||
      !Number.isInteger(stream.dynamicRangeType) || stream.dynamicRangeType < 0 ||
      stream.dynamicRangeType > 2 || !Number.isInteger(stream.colorSpace) ||
      stream.colorSpace < 0 || stream.colorSpace > 2 ||
      typeof stream.crFlag !== "boolean" || typeof stream.hdrPlusFlag !== "boolean" ||
      !Object.values(BlurayScanMode).includes(stream.scanMode) ||
      !["unknown", "progressive", "tt", "bb", "tb", "bt"].includes(
        stream.fieldOrder,
      ) || stream.displayAspectRatio === null ||
      typeof stream.displayAspectRatio !== "object") {
    throw new Error("Blu-ray video metadata is malformed");
  }
  if (stream.videoCodec === "h264") {
    if (stream.profileIDC < 1 || stream.levelIDC < 1 ||
        stream.profileSpace !== 0 || stream.tierFlag !== 0 ||
        stream.compatibilityFlags !== stream.compatibilityByte ||
        stream.constraintIndicatorFlags !== "000000000000" ||
        stream.pixelFormat !== "yuv420p" || stream.bitDepth !== 8 ||
        stream.dynamicRangeType !== 0 || stream.crFlag || stream.hdrPlusFlag) {
      throw new Error("Blu-ray AVC metadata is malformed");
    }
  } else if (stream.videoCodec === "hevc" &&
      (stream.profileIDC < 1 || stream.levelIDC < 1 ||
      stream.profileSpace !== 0 || stream.tierFlag !== 1 ||
      stream.profileIDC !== 2 || stream.compatibilityByte !== 0 ||
      stream.levelIDC !== 153 ||
      stream.pixelFormat !== "yuv420p10le" || stream.bitDepth !== 10 ||
      stream.dynamicRangeType === 2)) {
    throw new Error("Ultra HD Blu-ray HEVC metadata is malformed");
  } else if (stream.videoCodec !== "hevc" &&
      (stream.profileSpace !== 0 || stream.tierFlag !== 0 ||
       stream.compatibilityByte !== 0 || stream.compatibilityFlags !== 0 ||
       stream.constraintIndicatorFlags !== "000000000000" ||
       stream.pixelFormat !== "yuv420p" || stream.bitDepth !== 8 ||
       stream.dynamicRangeType !== 0 || stream.crFlag || stream.hdrPlusFlag)) {
    throw new Error("Blu-ray legacy-video metadata is malformed");
  }
  for (const [numeratorName, denominatorName] of [
    ["frameRateNumerator", "frameRateDenominator"],
    ["avgFrameRateNumerator", "avgFrameRateDenominator"],
    ["realFrameRateNumerator", "realFrameRateDenominator"],
  ]) {
    const numerator = stream[numeratorName];
    const denominator = stream[denominatorName];
    if (!Number.isInteger(numerator) || numerator < 1 || numerator > 0x7fffffff ||
        !Number.isInteger(denominator) || denominator < 1 || denominator > 0x7fffffff) {
      throw new Error("Blu-ray frame-rate metadata is malformed");
    }
  }
  const mode = matchBlurayVideoMode({
    rasterWidth: stream.codedWidth,
    rasterHeight: stream.codedHeight,
    scanMode: stream.scanMode,
    frameRateNumerator: stream.frameRateNumerator,
    frameRateDenominator: stream.frameRateDenominator,
    videoCodec: stream.videoCodec,
  });
  const displayGeometry = blurayDisplayGeometry(
    stream.codedWidth,
    stream.codedHeight,
    stream.displayAspectRatio.numerator,
    stream.displayAspectRatio.denominator,
  );
  if (mode === null || displayGeometry === null) {
    throw new Error("Blu-ray video mode metadata is unsupported");
  }
  for (const [numeratorName, denominatorName] of [
    ["avgFrameRateNumerator", "avgFrameRateDenominator"],
    ["realFrameRateNumerator", "realFrameRateDenominator"],
  ]) {
    const numerator = stream[numeratorName];
    const denominator = stream[denominatorName];
    if (!isEquivalentBlurayRate(
      stream.frameRateNumerator,
      stream.frameRateDenominator,
      numerator,
      denominator,
    ) && !(stream.scanMode === BlurayScanMode.interlaced && isEquivalentBlurayRate(
      stream.frameRateNumerator * 2,
      stream.frameRateDenominator,
      numerator,
      denominator,
    ))) {
      throw new Error("Blu-ray frame-rate metadata is inconsistent");
    }
  }
  return {
    ...value,
    videoDecoderConfig: Object.freeze({
      codec: config.codec,
      codedWidth: config.codedWidth,
      codedHeight: config.codedHeight,
    }),
    videoStreamMetadata: Object.freeze({
      ...stream,
      displayAspectRatio: Object.freeze({
        numerator: stream.displayAspectRatio.numerator,
        denominator: stream.displayAspectRatio.denominator,
      }),
    }),
  };
}

function validatePlaybackMetadata(value, expectedTitle) {
  if (value === null || typeof value !== "object" ||
      !Number.isInteger(value.titleCount) || value.titleCount < 1 ||
      value.titleCount > maxDVDTitles || !Number.isInteger(value.currentTitle) ||
      value.currentTitle < 1 || value.currentTitle > value.titleCount ||
      !Number.isInteger(value.durationMilliseconds) || value.durationMilliseconds < 0 ||
      value.durationMilliseconds > maxDVDPlaybackSeconds * 1000 ||
      !Number.isInteger(value.positionMilliseconds) || value.positionMilliseconds < 0 ||
      value.positionMilliseconds > value.durationMilliseconds ||
      value.durationSeconds !== value.durationMilliseconds / 1000 ||
      value.positionSeconds !== value.positionMilliseconds / 1000 ||
      typeof value.seekable !== "boolean" || (value.seekable && value.durationMilliseconds === 0) ||
      (expectedTitle !== undefined && value.currentTitle !== expectedTitle)) {
    throw new Error("DVD playback metadata is malformed");
  }
  const media = value.media;
  const video = media?.video;
  const audio = media?.audio;
  if (media?.container !== "dvd-video" ||
      !["mpeg1video", "mpeg2video"].includes(video?.codec) ||
      video.decoder !== "ffmpeg-wasm" || video.pixelFormat !== "yuv420p" ||
      !Number.isInteger(video.width) || video.width < 1 || video.width > maxDVDWidth ||
      !Number.isInteger(video.height) || video.height < 1 || video.height > maxDVDHeight ||
      !Number.isSafeInteger(video.bitRate) || video.bitRate < 0 ||
      video.bitRate > maxStreamBitRate ||
      !["pcm_dvd", "ac3", "mp1", "mp2", "dts"].includes(audio?.codec) ||
      audio.decoder !== "ffmpeg-wasm" || audio.outputFormat !== "f32-planar" ||
      !Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > maxAudioChannels ||
      ![48_000, 96_000].includes(audio.sampleRate) ||
      !Number.isSafeInteger(audio.bitRate) ||
      audio.bitRate < 0 || audio.bitRate > maxStreamBitRate) {
    throw new Error("DVD playback stream metadata is malformed");
  }
  return {
    ...value,
    media: Object.freeze({
      container: "dvd-video",
      video: Object.freeze({
        codec: video.codec,
        decoder: "ffmpeg-wasm",
        pixelFormat: "yuv420p",
        width: video.width,
        height: video.height,
        bitRate: video.bitRate,
      }),
      audio: Object.freeze({
        codec: audio.codec,
        decoder: "ffmpeg-wasm",
        outputFormat: "f32-planar",
        channels: audio.channels,
        sampleRate: audio.sampleRate,
        bitRate: audio.bitRate,
      }),
    }),
  };
}

function applyPlaybackMetadata(value, expectedTitle) {
  const metadata = mediaKind === "bluray"
    ? validateBlurayPlaybackMetadata(value, expectedTitle)
    : validatePlaybackMetadata(value, expectedTitle);
  arm.title = metadata.currentTitle;
  arm.titleCount = metadata.titleCount;
  arm.durationSeconds = metadata.durationSeconds;
  arm.positionSeconds = metadata.positionSeconds;
  arm.seekable = metadata.seekable;
  if (mediaKind === "bluray") {
    arm.videoDecoderConfig = metadata.videoDecoderConfig;
    arm.videoStreamMetadata = metadata.videoStreamMetadata;
    arm.media = null;
  } else {
    arm.media = metadata.media;
  }
}

function playbackSnapshot() {
  return {
    title: arm.title,
    titleCount: arm.titleCount,
    durationSeconds: arm.durationSeconds,
    positionSeconds: arm.positionSeconds,
    seekable: arm.seekable,
    state: arm.paused ? "paused" : "playing",
    playbackRate: arm.playbackRate,
    playbackEpoch: arm.playbackEpoch,
  };
}

function postPlaybackState() {
  post("dvd-playback-state", playbackSnapshot());
}

function playbackReady() {
  return mode === "dvd-playback" && !terminal && dvdPlayer !== null &&
    arm?.credits !== null && arm?.playbackEpoch > 0;
}

function wipeDecodedFrame(frame) {
  if (frame?.kind === "video-chunk" && frame.data instanceof Uint8Array) {
    frame.data.fill(0);
  } else if (frame?.kind === "video" && frame.planes !== null &&
      typeof frame.planes === "object") {
    for (const plane of [frame.planes.y, frame.planes.u, frame.planes.v]) {
      if (plane instanceof Uint8Array) plane.fill(0);
    }
  } else if (frame?.kind === "audio" && Array.isArray(frame.planes)) {
    for (const plane of frame.planes) {
      if (plane instanceof Float32Array) plane.fill(0);
    }
  }
}

function clearPrimedPlaybackFrames() {
  for (const frame of primedPlaybackFrames) wipeDecodedFrame(frame);
  primedPlaybackFrames = [];
}

function pumpPlaybackFrame() {
  return primedPlaybackFrames.length ? primedPlaybackFrames.shift() : dvdPlayer.pump(dvdPumpPackets);
}

// Audio format is known only after the first decoded frame. Retain a bounded
// prefix so capability negotiation does not lose the first GOP or audio PTS.
// A distant/missing audio stream falls back without unbounded startup storage.
async function primePlaybackAudioFormat() {
  let bytes = 0;
  for (let calls = 0; !terminal && calls < 256; calls++) {
    const frame = dvdPlayer.pump(dvdPumpPackets);
    if (frame.kind !== "yield") {
      const size = frame.kind === "video-chunk" ? frame.data.byteLength
        : frame.kind === "audio" ? frame.planes.reduce((sum, plane) => sum + plane.byteLength, 0) : 0;
      if (primedPlaybackFrames.length >= 64 || bytes + size > 8 * 1024 * 1024) {
        wipeDecodedFrame(frame);
        break;
      }
      primedPlaybackFrames.push(frame);
      bytes += size;
      if (frame.kind === "audio") return {sampleRate: frame.sampleRate,
        channels: frame.channels, channelLayoutMask: Number(frame.channelLayoutMask)};
      if (frame.kind === "eof") return null;
    }
    if (calls % dvdPumpCallsPerTurn === dvdPumpCallsPerTurn - 1) await yieldPlaybackTurn();
  }
  clearPrimedPlaybackFrames();
  if (!terminal) {
    applyPlaybackMetadata(dvdPlayer.seek(0), arm.title);
    resetPlaybackTiming(arm.positionSeconds);
  }
  return null;
}

async function negotiateBundledPlayback() {
  const compatibleVideo = ["h264", "hevc"].includes(arm.videoStreamMetadata.videoCodec);
  const audioFormat = compatibleVideo ? await primePlaybackAudioFormat() : null;
  const opusAvailable = compatibleVideo && await bundledOpusSupported();
  if (terminal) return "frames";
  const audio = await new Promise(resolve => {
    bundledProbeResolve = resolve;
    post("bundled-playback-probe", {codec: compatibleVideo ? arm.videoDecoderConfig.codec : null,
      audioFormat, opusAvailable, playbackEpoch: arm.playbackEpoch});
  });
  if (audio !== "frames" && !bundledAudioCandidates(audioFormat, {opusAvailable}).includes(audio)) {
    throw new Error("Bundled playback selected an unsupported source audio format");
  }
  return audio;
}

function resetPlaybackEpoch(reason, timingOriginSeconds = arm.positionSeconds) {
  if (arm.playbackEpoch >= maxPlaybackEpoch) {
    throw new Error("DVD playback epoch is exhausted");
  }
  arm.playbackEpoch += 1;
  arm.credits.video = videoCreditLimit();
  arm.credits.audio = dvdAudioCredits;
  if (arm.credits.segment !== undefined) arm.credits.segment = 2;
  resetPlaybackTiming(timingOriginSeconds);
  playbackBuffer?.reset();
  bufferHealthSample = null;
  post("dvd-playback-reset", { reason, ...playbackSnapshot() });
}

function blurayNativeSeekCandidate(targetSeconds, prerollSeconds) {
  return Math.max(0, Math.round((targetSeconds - prerollSeconds) * 1000) / 1000);
}

function beginBlurayNativeSeekRecovery(targetSeconds, requestedSeekSeconds,
                                       actualStartSeconds, attempts = 1) {
  blurayNativeSeekRecovery = {
    targetSeconds,
    requestedSeekSeconds,
    actualStartSeconds,
    attempts,
    videoFramesDiscarded: 0,
    audioFramesDiscarded: 0,
  };
  blurayVideoOutputFloorSeconds = targetSeconds;
  blurayAudioOutputFloorSeconds = targetSeconds;
  blurayDiscardVideoOutput = true;
}

async function retryBlurayNativeSeek() {
  const recovery = blurayNativeSeekRecovery;
  if (recovery === null || blurayDecoderBackend !== "webcodecs-h264" ||
      blurayDecoderError === null) {
    return false;
  }
  const currentPreroll = recovery.targetSeconds - recovery.requestedSeekSeconds;
  const nextPreroll = Math.min(
    maxBlurayNativeSeekPrerollSeconds,
    currentPreroll + blurayNativeSeekRetryStepSeconds,
  );
  const nextSeekSeconds = blurayNativeSeekCandidate(recovery.targetSeconds, nextPreroll);
  if (nextSeekSeconds >= recovery.requestedSeekSeconds) return false;

  const diagnostic = webCodecsErrorDiagnostic(blurayDecoderError);
  globalThis.console?.warn?.(
    `[LASERWEB media] retrying native H.264 seek from an earlier access point ` +
      JSON.stringify({
        targetSeconds: recovery.targetSeconds,
        failedSeekSeconds: recovery.requestedSeekSeconds,
        nextSeekSeconds,
        attempt: recovery.attempts + 1,
        decoderError: diagnostic,
      }),
  );

  closeBlurayVideoDecoder();
  bluraySeekTraceRemaining = 24;
  const establishedStreamInfo = arm.media;
  applyPlaybackMetadata(dvdPlayer.seek(nextSeekSeconds), arm.title);
  // This is an internal retry within the already-acknowledged playback epoch,
  // not another user-visible reset. Keep the identical established stream
  // description so decoded audio does not emit a duplicate protocol message.
  arm.media = establishedStreamInfo;
  const actualStartSeconds = arm.positionSeconds;
  await createBlurayVideoDecoder(
    arm.videoDecoderConfig,
    arm.videoStreamMetadata,
    "webcodecs-h264",
  );
  resetPlaybackTiming(actualStartSeconds);
  arm.positionSeconds = recovery.targetSeconds;
  arm.credits.video = videoCreditLimit();
  arm.credits.audio = dvdAudioCredits;
  beginBlurayNativeSeekRecovery(
    recovery.targetSeconds,
    nextSeekSeconds,
    actualStartSeconds,
    recovery.attempts + 1,
  );
  return true;
}

async function applyPlaybackControl(control) {
  if (control.kind !== "rate") clearPrimedPlaybackFrames();
  if (control.kind === "seek") {
    failureStage = "seek";
    bluraySeekTraceRemaining = 24;
    blurayNativeSeekRecovery = null;
    blurayVideoOutputFloorSeconds = null;
    blurayAudioOutputFloorSeconds = null;
    let recreateNativeBackend = null;
    if (mediaKind === "bluray") {
      recreateNativeBackend = await prepareBlurayVideoDecoderForSeek();
    }
    try {
      const requestedPositionSeconds = control.positionSeconds;
      const seekPositionSeconds = recreateNativeBackend !== null
        ? blurayNativeSeekCandidate(
          requestedPositionSeconds,
          blurayNativeSeekInitialPrerollSeconds,
        )
        : requestedPositionSeconds;
      applyPlaybackMetadata(dvdPlayer.seek(seekPositionSeconds), arm.title);
      const actualStartSeconds = arm.positionSeconds;
      if (recreateNativeBackend !== null) {
        await createBlurayVideoDecoder(
          arm.videoDecoderConfig,
          arm.videoStreamMetadata,
          recreateNativeBackend,
        );
        beginBlurayNativeSeekRecovery(
          requestedPositionSeconds,
          seekPositionSeconds,
          actualStartSeconds,
        );
      } else if (mediaKind === "bluray") {
        blurayVideoOutputFloorSeconds = requestedPositionSeconds;
        blurayAudioOutputFloorSeconds = requestedPositionSeconds;
      }
      if (mediaKind === "bluray") arm.positionSeconds = requestedPositionSeconds;
      resetPlaybackEpoch("seek", actualStartSeconds);
    } finally {
      if (mediaKind === "bluray" && recreateNativeBackend === null) {
        blurayDiscardVideoOutput = false;
      }
    }
  } else if (control.kind === "title") {
    failureStage = "select-title";
    blurayNativeSeekRecovery = null;
    blurayVideoOutputFloorSeconds = null;
    blurayAudioOutputFloorSeconds = null;
    if (mediaKind === "bluray") closeBlurayVideoDecoder();
    applyPlaybackMetadata(dvdPlayer.selectTitle(control.title), control.title);
    if (mediaKind === "bluray") {
      await createBlurayVideoDecoder(arm.videoDecoderConfig, arm.videoStreamMetadata);
    }
    resetPlaybackEpoch("title");
  } else if (control.kind === "rate") {
    arm.playbackRate = control.playbackRate;
    if (playbackBuffer !== null) updateBufferTarget("playback-rate");
    arm.lastTrickVideoPTS = null;
    postPlaybackState();
  } else {
    throw new Error("DVD playback control is malformed");
  }
  failureStage = "decode";
}

function normalizedSampleAspectRatio(value, width, height) {
  if (value === null || typeof value !== "object" ||
      !Number.isInteger(value.numerator) || value.numerator < 0 ||
      value.numerator > 0x7fffffff ||
      !Number.isInteger(value.denominator) || value.denominator < 1 ||
      value.denominator > 0x7fffffff) {
    throw new Error("decoded video sample aspect ratio is invalid");
  }
  if (value.numerator === 0) {
    if (value.denominator !== 1) {
      throw new Error("decoded video sample aspect ratio is invalid");
    }
    return { numerator: 1, denominator: 1 };
  }
  const scaledDimension = value.numerator < value.denominator
    ? Math.floor(width * value.numerator / value.denominator)
    : Math.floor(height * value.denominator / value.numerator);
  if (scaledDimension < 1) {
    throw new Error("decoded video sample aspect ratio is invalid");
  }
  return { numerator: value.numerator, denominator: value.denominator };
}

function inspectVideoFrame(frame) {
  if (frame.format !== "yuv420p" || !Number.isInteger(frame.width) ||
      frame.width < 2 || frame.width > maxDVDWidth || frame.width % 2 !== 0 ||
      !Number.isInteger(frame.height) || frame.height < 2 ||
      frame.height > maxDVDHeight || frame.height % 2 !== 0 ||
      frame.planes === null || typeof frame.planes !== "object") {
    throw new Error("decoded video format is unsupported");
  }
  const { y, u, v } = frame.planes;
  const lumaLength = frame.width * frame.height;
  const chromaLength = lumaLength / 4;
  if (!(y instanceof Uint8Array) || y.length !== lumaLength ||
      !(u instanceof Uint8Array) || u.length !== chromaLength ||
      !(v instanceof Uint8Array) || v.length !== chromaLength) {
    throw new Error("decoded video planes are malformed");
  }
  const { ptsSeconds, durationSeconds } = normalizedFrameTiming(frame, "video");
  const sampleAspectRatio = normalizedSampleAspectRatio(
    frame.sampleAspectRatio, frame.width, frame.height,
  );

  return {
    width: frame.width,
    height: frame.height,
    sampleAspectRatio,
    ptsSeconds,
    durationSeconds,
    y,
    u,
    v,
  };
}

function updateVideoStreamDiagnostics(frame) {
  if (arm?.media === null || arm?.media === undefined) return;
  const delta = videoCadencePreviousPTS === null ? 0 : frame.ptsSeconds - videoCadencePreviousPTS;
  videoCadencePreviousPTS = frame.ptsSeconds;
  const duration = frame.durationSeconds > 0 ? frame.durationSeconds : delta;
  if (duration > 0 && duration <= 2) {
    videoCadenceDurations.push(duration);
    if (videoCadenceDurations.length > 32) videoCadenceDurations.shift();
  }
  const durationTotal = videoCadenceDurations.reduce((sum, value) => sum + value, 0);
  const frameRate = durationTotal > 0
    ? Math.min(120, videoCadenceDurations.length / durationTotal) : 0;
  arm.media = Object.freeze({
    container: arm.media.container,
    video: Object.freeze({
      ...arm.media.video,
      width: frame.width,
      height: frame.height,
      sampleAspectRatio: Object.freeze({
        numerator: frame.sampleAspectRatio.numerator,
        denominator: frame.sampleAspectRatio.denominator,
      }),
      frameRate,
    }),
    audio: arm.media.audio,
  });
}

function copyAudioFrame(frame) {
  if (frame.format !== "f32-planar" || !Number.isInteger(frame.channels) ||
      frame.channels < 1 || frame.channels > maxAudioChannels ||
      !Number.isInteger(frame.sampleRate) ||
      frame.sampleRate < minAudioSampleRate || frame.sampleRate > maxAudioSampleRate ||
      !Number.isInteger(frame.samples) ||
      frame.samples < 1 || frame.samples > maxAudioSamplesPerFrame ||
      !Array.isArray(frame.planes) ||
      frame.planes.length !== frame.channels) {
    throw new Error("decoded audio format is unsupported");
  }
  const { ptsSeconds, durationSeconds } = normalizedFrameTiming(frame, "audio");
  const planes = [];
  try {
    for (const source of frame.planes) {
      if (!(source instanceof Float32Array) || source.length !== frame.samples) {
        throw new Error("decoded audio planes are malformed");
      }
      const copy = Float32Array.from(source);
      if (copy.some(sample => !Number.isFinite(sample))) {
        copy.fill(0);
        throw new Error("decoded audio samples are invalid");
      }
      for (let index = 0; index < copy.length; index += 1) {
        copy[index] = Math.max(-1, Math.min(1, copy[index]));
      }
      planes.push(copy);
    }
  } catch (error) {
    for (const copy of planes) copy.fill(0);
    throw error;
  } finally {
    for (const source of frame.planes) {
      if (source instanceof Float32Array) source.fill(0);
    }
  }
  return {
    channels: frame.channels,
    sampleRate: frame.sampleRate,
    sampleCount: frame.samples,
    channelLayoutMask: frame.channelLayoutMask,
    ptsSeconds,
    durationSeconds,
    planes,
  };
}

function blurayChannelLayout(frame) {
  if (typeof frame.channelLayoutMask !== "bigint") {
    throw new Error("decoded Blu-ray audio channel layout is malformed");
  }
  if (frame.channels === 1 && frame.channelLayoutMask === 0x4n) return "mono";
  if (frame.channels === 2 && frame.channelLayoutMask === 0x3n) return "stereo";
  if (frame.channels === 6 && frame.channelLayoutMask === 0x60fn) return "5.1(side)";
  if (frame.channels === 6 && frame.channelLayoutMask === 0x3fn) return "5.1(back)";
  throw new Error("decoded Blu-ray audio channel layout is unsupported");
}

function establishBlurayStreamInfo(frame) {
  if (!blurayAudioCodecs.has(frame.codec)) {
    throw new Error("decoded Blu-ray audio codec is malformed");
  }
  const channelLayout = blurayChannelLayout(frame);
  const stream = arm.videoStreamMetadata;
  const info = Object.freeze({
    kind: "clear-bluray",
    container: "bluray-m2ts",
    decoderBackend: blurayDecoderBackend,
    videoCodec: stream.videoCodec,
    profileSpace: stream.profileSpace,
    tierFlag: stream.tierFlag,
    profileIDC: stream.profileIDC,
    compatibilityByte: stream.compatibilityByte,
    compatibilityFlags: stream.compatibilityFlags,
    constraintIndicatorFlags: stream.constraintIndicatorFlags,
    levelIDC: stream.levelIDC,
    codedWidth: stream.codedWidth,
    codedHeight: stream.codedHeight,
    pixelFormat: stream.pixelFormat,
    bitDepth: stream.bitDepth,
    dynamicRangeType: stream.dynamicRangeType,
    colorSpace: stream.colorSpace,
    crFlag: stream.crFlag,
    hdrPlusFlag: stream.hdrPlusFlag,
    scanMode: stream.scanMode,
    displayAspectRatio: stream.displayAspectRatio,
    fieldOrder: stream.fieldOrder,
    frameRateNumerator: stream.frameRateNumerator,
    frameRateDenominator: stream.frameRateDenominator,
    avgFrameRateNumerator: stream.avgFrameRateNumerator,
    avgFrameRateDenominator: stream.avgFrameRateDenominator,
    realFrameRateNumerator: stream.realFrameRateNumerator,
    realFrameRateDenominator: stream.realFrameRateDenominator,
    audioCodec: frame.codec,
    audioDecoderBackend: "ffmpeg-wasm",
    audioSampleRate: frame.sampleRate,
    audioChannels: frame.channels,
    audioChannelLayout: channelLayout,
    audioChannelLayoutMask: Number(frame.channelLayoutMask),
    audioOutputFormat: "f32-planar",
  });
  if (arm.media !== null) {
    if (JSON.stringify(arm.media) !== JSON.stringify(info)) {
      throw new Error("Blu-ray stream format changed during playback");
    }
    return;
  }
  arm.media = info;
  post("bluray-stream-info", { stream: info });
}

function encodedMicroseconds(value, timeBase, name, allowZero) {
  if (typeof value !== "bigint" || value === avNoPTS || timeBase === null ||
      typeof timeBase !== "object" || !Number.isInteger(timeBase.numerator) ||
      timeBase.numerator < 1 || !Number.isInteger(timeBase.denominator) ||
      timeBase.denominator < 1 || value < 0n) {
    throw new Error(`Blu-ray ${name} is malformed`);
  }
  const scaled = value * BigInt(timeBase.numerator) * 1_000_000n;
  const microseconds = scaled / BigInt(timeBase.denominator);
  const maximum = BigInt(maximumEncodedTimestampMicroseconds);
  if (microseconds > maximum || (!allowZero && microseconds === 0n)) {
    throw new Error(`Blu-ray ${name} is out of range`);
  }
  const number = Number(microseconds);
  if (!Number.isSafeInteger(number)) throw new Error(`Blu-ray ${name} is out of range`);
  return number;
}

function isNativeBlurayDecoderBackend(value) {
  return value === "webcodecs-h264" || value === "webcodecs-hevc";
}

function blurayPendingVideoFrameBound() {
  return isNativeBlurayDecoderBackend(blurayDecoderBackend)
    ? maxNativeBlurayPendingVideoFrames : maxBlurayPendingVideoFrames;
}

function reserveSyntheticBlurayVideoTimestamp() {
  for (let attempt = 0; attempt < maxUntimestampedBlurayVideoPackets; attempt += 1) {
    if (blurayNextSyntheticVideoTimestamp < firstSyntheticVideoTimestamp ||
        blurayNextSyntheticVideoTimestamp >=
          firstSyntheticVideoTimestamp + maxUntimestampedBlurayVideoPackets) {
      blurayNextSyntheticVideoTimestamp = firstSyntheticVideoTimestamp;
    }
    const timestamp = blurayNextSyntheticVideoTimestamp;
    blurayNextSyntheticVideoTimestamp += 1;
    if (!bluraySyntheticVideoTimestamps.has(timestamp)) {
      bluraySyntheticVideoTimestamps.add(timestamp);
      return timestamp;
    }
  }
  throw new Error("Blu-ray untimestamped video packet bound was exceeded");
}

function canSubmitBlurayVideo(frame) {
  synchronizeBlurayDecodeQueue();
  if (blurayDecoderError !== null) throw blurayDecoderError;
  if (blurayVideoDecoder === null) throw new Error("Blu-ray video decoder is unavailable");
  if (blurayVideoReservations === null || blurayVideoReservations.closed ||
      blurayVideoReservations.generation !== blurayDecoderGeneration ||
      !Number.isSafeInteger(blurayVideoReservations.outstanding) ||
      blurayVideoReservations.outstanding < 0 ||
      !Number.isInteger(arm?.credits?.video) || arm.credits.video < 0 ||
      arm.credits.video > blurayVideoCredits) {
    throw new Error("Blu-ray video reservation accounting failed");
  }
  if (!(frame.data instanceof Uint8Array) || frame.data.byteLength < 1 ||
      frame.data.byteLength > maxBlurayVideoPacketBytes) {
    throw new Error("Blu-ray encoded video packet is malformed");
  }
  const native = isNativeBlurayDecoderBackend(blurayDecoderBackend);
  const decodedFrameCapacity = blurayPendingVideoFrameBound() + arm.credits.video;
  const decodedFramesCommitted = blurayPendingVideoFrames.length +
    blurayVideoReservations.outstanding;
  if (decodedFramesCommitted > decodedFrameCapacity) {
    throw new Error("Blu-ray decoded-frame reservation bound was exceeded");
  }
  return decodedFramesCommitted < decodedFrameCapacity &&
    (!native || blurayPendingVideoFrames.length < nativeBlurayReadyVideoFrames) &&
    blurayVideoDecoder.decodeQueueSize < maxBlurayDecodeQueueChunks &&
    blurayEncodedBytesQueued + frame.data.byteLength <= maxBlurayEncodedBytesQueued;
}

function submitBlurayVideo(frame) {
  if (!canSubmitBlurayVideo(frame)) return false;
  const nativeBackend = isNativeBlurayDecoderBackend(blurayDecoderBackend);
  let syntheticTimestamp = null;
  let submitted = false;
  const byteLength = frame.data.byteLength;
  let chunk;
  try {
    const duration = encodedMicroseconds(
      frame.duration, frame.timeBase, "video duration", false,
    );
    const timestamp = frame.pts === avNoPTS
      ? (syntheticTimestamp = reserveSyntheticBlurayVideoTimestamp())
      : encodedMicroseconds(frame.pts, frame.timeBase, "video PTS", true);
    if (bluraySeekTraceRemaining > 0) {
      bluraySeekTraceRemaining -= 1;
      globalThis.console?.info?.(
        `[LASERWEB media] seek ${blurayCodecLabel(arm.videoStreamMetadata.videoCodec)} AU ` +
        JSON.stringify({
          backend: blurayDecoderBackend,
          ptsMicroseconds: syntheticTimestamp === null ? timestamp : null,
          presentationTimestampMissing: syntheticTimestamp !== null,
          durationMicroseconds: duration,
          bytes: byteLength,
          idr: frame.keyFrame === true,
          randomAccessKind: frame.randomAccessKind,
        }),
      );
    }
    chunk = nativeBackend
      ? new self.EncodedVideoChunk({
        // H.264 recovery-point AUs and HEVC IRAP AUs are separately validated
        // by the player adapter. Preserve the narrower container key fact for
        // the H.264 FFmpeg fallback while exposing native random access here.
        type: frame.randomAccessPoint ? "key" : "delta",
        timestamp,
        duration,
        data: frame.data,
      })
      : syntheticTimestamp === null ? frame : {
          ...frame,
          pts: BigInt(timestamp),
          dts: frame.dts === avNoPTS
            ? avNoPTS
            : BigInt(encodedMicroseconds(frame.dts, frame.timeBase, "video DTS", true)),
          duration: BigInt(duration),
          timeBase: { numerator: 1, denominator: 1_000_000 },
        };
    const decoder = blurayVideoDecoder;
    const reservations = blurayVideoReservations;
    reservations.outstanding += 1;
    updateBlurayPeaks();
    try {
      decoder.decode(chunk);
      submitted = true;
    } catch (error) {
      reservations.outstanding = Math.max(0, reservations.outstanding - 1);
      if (syntheticTimestamp !== null) {
        bluraySyntheticVideoTimestamps.delete(syntheticTimestamp);
      }
      throw error;
    }
    blurayEncodedQueue.push(byteLength);
    blurayEncodedBytesQueued += byteLength;
    incrementBounded(blurayMetrics, "videoChunksSubmitted");
    synchronizeBlurayDecodeQueue();
    blurayLastWasmHeapBytes = blurayWasmHeapBytes();
    blurayPeaks.wasmHeapBytes = Math.max(
      blurayPeaks.wasmHeapBytes,
      blurayLastWasmHeapBytes,
    );
    updateBlurayPeaks();
  } catch (error) {
    if (syntheticTimestamp !== null && !submitted) {
      bluraySyntheticVideoTimestamps.delete(syntheticTimestamp);
    }
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    const diagnostic = nativeBackend
      ? ` (${webCodecsErrorDiagnostic(error)})`
      : "";
    const codec = blurayCodecLabel(arm.videoStreamMetadata.videoCodec);
    const rejection = new Error(`Blu-ray decoder rejected an ${codec} access unit${diagnostic}`);
    if (blurayNativeSeekRecovery !== null &&
        blurayDecoderBackend === "webcodecs-h264") {
      blurayDecoderError = rejection;
      wakePlayback();
      return true;
    }
    throw rejection;
  } finally {
    frame.data.fill(0);
  }
  return true;
}

function clearBlurayDemuxVideoQueue() {
  for (const frame of blurayDemuxVideoQueue) wipeDecodedFrame(frame);
  blurayDemuxVideoQueue = [];
  blurayDemuxVideoBytes = 0;
}

function drainBlurayDemuxVideoQueue() {
  while (blurayDemuxVideoQueue.length > 0 && !terminal) {
    const frame = blurayDemuxVideoQueue[0];
    const bytes = frame.data.byteLength;
    if (!submitBlurayVideo(frame)) return;
    blurayDemuxVideoQueue.shift();
    blurayDemuxVideoBytes -= bytes;
    if (blurayDecoderError !== null) return;
  }
}

function canDemuxBlurayVideo() {
  // Reserve room for the largest legal next packet before calling pump().
  return blurayDemuxVideoQueue.length < maxBlurayDemuxVideoChunks &&
    blurayDemuxVideoBytes <= maxBlurayDemuxVideoBytes - maxBlurayVideoPacketBytes;
}

function queueBlurayVideo(frame) {
  if (blurayDemuxVideoQueue.length === 0 && submitBlurayVideo(frame)) return;
  if (!(frame.data instanceof Uint8Array) || frame.data.byteLength < 1 ||
      frame.data.byteLength > maxBlurayVideoPacketBytes ||
      blurayDemuxVideoQueue.length >= maxBlurayDemuxVideoChunks ||
      blurayDemuxVideoBytes + frame.data.byteLength > maxBlurayDemuxVideoBytes) {
    wipeDecodedFrame(frame);
    throw new Error("Blu-ray demux video queue bound was exceeded");
  }
  blurayDemuxVideoQueue.push(frame);
  blurayDemuxVideoBytes += frame.data.byteLength;
  updateBlurayPeaks();
}

function postDecodedFrame(frame, credits) {
  if (frame.kind === "video-chunk") {
    return submitBlurayVideo(frame);
  }
  if (frame.kind === "video") {
    let inspected = preparedVideoFrames.get(frame);
    if (inspected === undefined) {
      inspected = inspectVideoFrame(frame);
      updateVideoStreamDiagnostics(inspected);
      incrementMetric("video");
      if (discardSeekPreroll(inspected, "video")) {
        wipeDecodedFrame(frame);
        return true;
      }
      if (arm.playbackRate > 1) {
        const minimumSourceInterval = arm.playbackRate / maxTrickVideoFramesPerSecond;
        const previousPTS = arm.lastTrickVideoPTS;
        if (previousPTS !== null && inspected.ptsSeconds >= previousPTS &&
            inspected.ptsSeconds - previousPTS + Number.EPSILON < minimumSourceInterval) {
          arm.positionSeconds = Math.min(
            arm.durationSeconds,
            Math.max(arm.positionSeconds, inspected.ptsSeconds + inspected.durationSeconds),
          );
          wipeDecodedFrame(frame);
          incrementMetric("trick-drop");
          return true;
        }
        arm.lastTrickVideoPTS = inspected.ptsSeconds;
      } else {
        arm.lastTrickVideoPTS = null;
      }
    }
    if (credits.video === 0) {
      preparedVideoFrames.set(frame, inspected);
      return false;
    }
    preparedVideoFrames.delete(frame);
    const outputStartedMS = performance.now();
    const output = createDVDVideoOutput(inspected, dvdVideoFrameAvailable && arm.dvdVideoOutputPreference !== "rgba" ? self.VideoFrame : null);
    dvdVideoOutput = output.frame === undefined ? "rgba" : "videoframe";
    if (dvdVideoOutput === "rgba") dvdVideoFrameAvailable = false;
    const outputMS = performance.now() - outputStartedMS;
    dvdPerformance.outputFrames += 1;
    dvdPerformance.outputMilliseconds += outputMS;
    dvdPerformance.maximumOutputMilliseconds = Math.max(dvdPerformance.maximumOutputMilliseconds, outputMS);
    credits.video -= 1;
    arm.positionSeconds = Math.min(
      arm.durationSeconds,
      Math.max(arm.positionSeconds, output.ptsSeconds + output.durationSeconds),
    );
    const transferable = output.frame ?? output.rgba.buffer;
    try {
      post("dvd-video-frame", {
        ...output,
        ...(output.frame === undefined ? { rgba: transferable } : {}),
        playbackRate: arm.playbackRate,
        playbackEpoch: arm.playbackEpoch,
      }, [transferable]);
    } catch (error) {
      if (output.frame !== undefined) output.frame.close();
      throw error;
    }
    return true;
  }
  if (frame.kind === "audio") {
    const hiddenBlurayPreroll = mediaKind === "bluray" &&
      (blurayNativeSeekRecovery !== null || blurayAudioOutputFloorSeconds !== null);
    if (credits.audio === 0 && !hiddenBlurayPreroll) return false;
    const output = copyAudioFrame(frame);
    incrementMetric("audio");
    if (mediaKind === "bluray") {
      establishBlurayStreamInfo(frame);
      incrementBounded(blurayMetrics, "audioFramesDecoded");
      incrementBounded(blurayMetrics, "audioSamplesDecoded", frame.samples * frame.channels);
      if (blurayNativeSeekRecovery !== null ||
          (blurayAudioOutputFloorSeconds !== null &&
            output.ptsSeconds + output.durationSeconds < blurayAudioOutputFloorSeconds)) {
        if (blurayNativeSeekRecovery !== null) {
          blurayNativeSeekRecovery.audioFramesDiscarded += 1;
        }
        seekPrerollFrames.audio += 1;
        for (const plane of output.planes) plane.fill(0);
        if (seekPrerollFrames.audio > maxBlurayNativeSeekPrerollFrames) {
          throw new Error("Blu-ray native audio seek preroll exceeded its frame bound");
        }
        return true;
      }
      if (blurayAudioOutputFloorSeconds !== null) {
        blurayAudioOutputFloorSeconds = null;
      }
    }
    if (discardSeekPreroll(output, "audio")) return true;
    if (credits.audio === 0) {
      for (const plane of output.planes) plane.fill(0);
      throw new Error("Blu-ray seek exhausted audio credits before presentation");
    }
    credits.audio -= 1;
    arm.positionSeconds = Math.min(
      arm.durationSeconds,
      Math.max(arm.positionSeconds, output.ptsSeconds + output.durationSeconds),
    );
    const buffers = output.planes.map(plane => plane.buffer);
    post("dvd-audio-frame", {
      ...output,
      playbackRate: arm.playbackRate,
      playbackEpoch: arm.playbackEpoch,
      planes: buffers,
    }, buffers);
    return true;
  }
  throw new Error("DVD player returned an unknown frame");
}

function waitForPlaybackWake() {
  return new Promise(resolve => { playbackWake = resolve; });
}

function yieldPlaybackTurn() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

async function finishBlurayVideo() {
  if (blurayVideoDecoder === null) throw new Error("Blu-ray video decoder is unavailable");
  try { await blurayVideoDecoder.flush(); } catch (_) {
    incrementBounded(blurayMetrics, "videoDecodeErrors");
    throw new Error("Blu-ray decoder could not flush H.264 video");
  }
  synchronizeBlurayDecodeQueue();
  blurayLastWasmHeapBytes = blurayWasmHeapBytes();
  blurayPeaks.wasmHeapBytes = Math.max(
    blurayPeaks.wasmHeapBytes,
    blurayLastWasmHeapBytes,
  );
  if (blurayDecoderError !== null) throw blurayDecoderError;
  if (blurayVideoDecoder.decodeQueueSize !== 0 || blurayEncodedBytesQueued !== 0) {
    throw new Error("Blu-ray decoder retained encoded video after flush");
  }
  if (blurayVideoReservations === null || blurayVideoReservations.closed ||
      blurayVideoReservations.generation !== blurayDecoderGeneration ||
      blurayVideoReservations.outstanding !== 0) {
    throw new Error("Blu-ray decoder retained reserved video output after flush");
  }
  while (!terminal && blurayPendingVideoFrames.length > 0) {
    drainBlurayVideoFrames();
    if (blurayPendingVideoFrames.length > 0) await waitForPlaybackWake();
    if (blurayDecoderError !== null) throw blurayDecoderError;
  }
  if (!terminal) closeBlurayVideoDecoder();
}

// Native MSE owns decoded surfaces and both playback clocks. The worker only
// retains one bounded fragment plus two credited segments in transit.
async function runBundledPlayback(audioCodec) {
  blurayDecoderBackend = `media-source-${arm.videoStreamMetadata.videoCodec}`;
  arm.credits.segment = 2;
  const nativeConfig = () => ({...arm.videoDecoderConfig,
    codec: bundledVideoCodec.startsWith("hvc1.") ? arm.videoDecoderConfig.codec.replace(/^hev1\./, "hvc1.") : arm.videoDecoderConfig.codec});
  const mimeType = () => `video/mp4; codecs="${nativeConfig().codec},${audioCodec}"`;
  const makeMuxer = timeline => new FragmentedMP4Muxer({
    config: nativeConfig(), bitDepth: arm.videoStreamMetadata.bitDepth,
    startSeconds: arm.positionSeconds, timeline, audioCodec,
  });
  const makeEncoder = () => audioCodec === "opus" ? createBundledAudioEncoder({
    onOutput: packet => bundledMuxer.pushEncodedAudio(packet), onWake: wakePlayback,
  }) : null;
  bundledMuxer = makeMuxer(null);
  bundledAudioEncoder = makeEncoder();
  post("dvd-playback-started", playbackSnapshot());
  failureStage = "package-av";
  let pending = [];
  let ended = false;
  let eofPosted = false;
  let bufferedThrough = 0;
  const wipePending = () => {
    for (const segment of pending) segment.data.fill(0);
    pending = [];
  };
  try {
    while (!terminal) {
      bundledAudioEncoder?.check();
      if (pendingPlaybackControl !== null) {
        const control = pendingPlaybackControl;
        pendingPlaybackControl = null;
        if (control.kind === "rate") {
          arm.playbackRate = control.playbackRate;
          updateBufferTarget("playback-rate");
          postPlaybackState();
          continue;
        }
        const timeline = control.kind === "seek" && bundledMuxer.started
          ? {origin: bundledMuxer.origin, shift: bundledMuxer.shift} : null;
        wipePending();
        clearPrimedPlaybackFrames();
        bundledMuxer.close();
        bundledAudioEncoder?.close();
        if (control.kind === "seek") {
          applyPlaybackMetadata(dvdPlayer.seek(Math.max(0, control.positionSeconds - 4)), arm.title);
        } else {
          applyPlaybackMetadata(dvdPlayer.selectTitle(control.title), control.title);
          resetPlaybackEpoch("title");
          audioCodec = await negotiateBundledPlayback();
          if (terminal) return;
          if (audioCodec === "frames") {
            bundledMuxer = null;
            bundledAudioEncoder = null;
            await createBlurayVideoDecoder(arm.videoDecoderConfig, arm.videoStreamMetadata);
            failureStage = "decode";
            await runFramePlayback();
            return;
          }
        }
        // The common title timeline survives seeks. New titles get a new
        // origin. Retained preroll is decoded by MSE before the requested time.
        blurayDecoderBackend = `media-source-${arm.videoStreamMetadata.videoCodec}`;
        bundledMuxer = makeMuxer(timeline);
        bundledAudioEncoder = makeEncoder();
        if (control.kind === "seek") arm.positionSeconds = control.positionSeconds;
        if (control.kind === "seek") resetPlaybackEpoch(control.kind);
        arm.media = null;
        ended = false;
        eofPosted = false;
        bufferedThrough = 0;
        sectorDevice.setReadPrefetch(arm.readPrefetch);
        continue;
      }
      if (pending.length) {
        if (arm.credits.segment === 0) { await waitForPlaybackWake(); continue; }
        const segment = pending.shift();
        if (!segment.initialization) bufferedThrough = segment.endSeconds;
        arm.credits.segment -= 1;
        post("bundled-video-segment", {
          ...segment, data: segment.data.buffer, mimeType: mimeType(),
          durationSeconds: arm.durationSeconds,
          positionSeconds: arm.positionSeconds,
          playbackEpoch: arm.playbackEpoch,
        }, [segment.data.buffer]);
        continue;
      }
      // A paused startup/seek still needs bounded preroll so the element can
      // become playable. Waiting for Play before sending its source deadlocks
      // Safari, whose play promise only resolves after media arrives.
      if (arm.paused && bufferedThrough >= arm.positionSeconds + bundledMuxer.shift + 0.5) {
        await waitForPlaybackWake(); continue;
      }
      if (ended) {
        if (!eofPosted) {
          sectorDevice.setReadPrefetch(false);
          post("dvd-playback-complete", playbackSnapshot());
          eofPosted = true;
        }
        // The browser still owns buffered A/V. Keep controls and the demuxer
        // alive until playback ends, so pause and seek work during that tail.
        await waitForPlaybackWake();
        continue;
      }
      if (arm.credits.segment === 0) { await waitForPlaybackWake(); continue; }
      let calls = 0;
      while (!terminal && pendingPlaybackControl === null && !pending.length &&
          calls++ < dvdPumpCallsPerTurn) {
        const begin = performance.now();
        const frame = pumpPlaybackFrame();
        const elapsed = performance.now() - begin;
        dvdPerformance.pumpCalls += 1;
        dvdPerformance.pumpMilliseconds += elapsed;
        dvdPerformance.maximumPumpMilliseconds = Math.max(dvdPerformance.maximumPumpMilliseconds, elapsed);
        playbackBuffer.observeDemand(sectorDevice.bufferStatus().deliveredBytes,
          bundledMuxer.lastVideoDTS ?? arm.positionSeconds);
        updateBufferTarget();
        if (frame.kind === "yield") continue;
        if (frame.kind === "eof") {
          await bundledAudioEncoder?.flush();
          if (!bundledMuxer.ready) throw new Error("Native A/V title did not produce both tracks");
          pending = bundledMuxer.take(true);
          ended = true;
          break;
        }
        try {
          if (frame.kind === "video-chunk") {
            incrementBounded(blurayMetrics, "videoPacketsDemuxed");
            bundledMuxer.pushVideo(frame);
          } else if (frame.kind === "audio") {
            establishBlurayStreamInfo(frame);
            incrementMetric("audio");
            incrementBounded(blurayMetrics, "audioFramesDecoded");
            incrementBounded(blurayMetrics, "audioSamplesDecoded", frame.samples * frame.channels);
            if (bundledAudioEncoder) await bundledAudioEncoder.push(frame);
            else bundledMuxer.pushAudio(frame);
          } else throw new Error("Native A/V packager received an unsupported frame");
        } finally { wipeDecodedFrame(frame); }
        pending = bundledMuxer.take();
      }
      await yieldPlaybackTurn();
    }
  } finally {
    wipePending();
    bundledMuxer?.close();
    bundledAudioEncoder?.close();
  }
}

async function runDVDPlayback() {
  if (started || capability === null || arm === null) return;
  if (!bindingMatches(capability, arm)) throw new Error("main and transport mailbox capabilities differ");
  const folderMode = capability.folder !== undefined;
  if (!folderMode && self.crossOriginIsolated !== true) throw new Error("media Worker is not cross-origin isolated");
  started = true;
  resetPlaybackTiming(0);

  failureStage = "probe";
  const prepared = folderMode ? await prepareFolderDevice() : null;
  if (folderMode && prepared === null) return;
  const { binding, handoff, probe } = prepared ?? prepareSectorDevice(
    stage => post("dvd-playback-progress", { stage }),
    256,
    (device, mediaProbe) => {
      mediaKind = mediaProbe.currentProfile === bdROMProfile ? "bluray" : "dvd";
      post("disc-playback-detected", {
        kind: mediaKind,
        currentProfile: mediaProbe.currentProfile,
      });
      if (mediaKind === "bluray") return;
      failureStage = "check-protection";
      try {
        const result = requireClearDVD(device, {
          onStage: stage => post("dvd-playback-progress", { stage }),
        });
        if (result?.status !== "clear" && arm?.attemptProtected === true) {
          // Diagnostic switch: record the status and let the reads reach the drive.
          post("protected-attempt", { kind: "dvd", status: String(result?.status ?? "unknown") });
          return;
        }
        if (result?.status !== "clear") {
          const error = new Error("disc protection status is not clear");
          error.code = "disc_protected_or_unknown";
          throw error;
        }
      } catch (error) {
        if (arm?.attemptProtected === true) {
          post("protected-attempt", { kind: "dvd", status: "unavailable",
            error: String(error?.message ?? error).slice(0, 160) });
          return;
        }
        const protectedError = new Error("disc protection status is unavailable");
        protectedError.code = "disc_protected_or_unknown";
        protectedError.cause = error;
        throw protectedError;
      }
    },
  );
  let playerAdapterURL = self.__laserwebDVDPlayerAdapterURL ?? "./dvd-player.js";
  let playerModuleURL = self.__laserwebDVDPlayerModuleURL ?? "./dvd-player.mjs";
  let playerFactoryName = "createDVDPlayer";
  if (probe.currentProfile === bdROMProfile) {
    if (!folderMode && typeof Worker === "function" && arm.readPrefetch !== false) {
      failureStage = "start-read-buffer";
      transportPort.removeEventListener("message", handleTransportMessage);
      const port = transportPort;
      transportPort = null;
      const buffered = await BufferedSectorDevice.create({
        mailbox, port, ...binding, ...handoff, capacity: probe.capacity,
        limits: {
          maxTransferBytes: capability.maxDataInBytes,
          maxTimeoutMS: Math.min(capability.maxTimeoutMS, V1.maxReadTimeoutMS),
        },
        readTimeoutMS: V1.minTimeoutMS,
      });
      if (terminal) { buffered.abandon(); return; }
      sectorDevice = buffered;
    }
    failureStage = "classify-bluray";
    post("dvd-playback-progress", { stage: failureStage });
    const adapterURL = self.__laserwebBlurayProbeAdapterURL ?? "./bluray-probe.js";
    const moduleURL = self.__laserwebBlurayProbeModuleURL ?? "./bluray-smoke.mjs";
    let adapter;
    let generated;
    try {
      [adapter, generated] = await Promise.all([import(adapterURL), import(moduleURL)]);
    } catch (_) {
      const error = new Error("Blu-ray probe modules are unavailable");
      error.code = "bluray_playback_unavailable";
      throw error;
    }
    if (terminal) return;
    if (typeof adapter.probeBluray !== "function" || typeof generated.default !== "function") {
      const error = new Error("Blu-ray probe modules are malformed");
      error.code = "bluray_playback_unavailable";
      throw error;
    }

    let classification;
    try {
      classification = await adapter.probeBluray({
        moduleFactory: generated.default,
        device: sectorDevice,
        readEpoch: handoff.clientReadEpoch,
      });
    } catch (cause) {
      const softwareFailure = cause?.code === "invalid_argument" ||
        cause?.code === "module_load_failed" || cause?.code === "module_contract_error";
      const error = new Error(softwareFailure
        ? "Blu-ray playback support is unavailable"
        : "Blu-ray protection status is unavailable");
      error.code = softwareFailure
        ? "bluray_playback_unavailable"
        : "disc_protected_or_unknown";
      error.cause = cause;
      throw error;
    }
    if (terminal) return;
    const classificationShapeValid = classification?.kind === "bluray" &&
      typeof classification.clear === "boolean" &&
      typeof classification.cataloged === "boolean" &&
      typeof classification.protectedOrUnsupported === "boolean" &&
      Number.isInteger(classification.titleCount) &&
      Number.isInteger(classification.mainTitle) &&
      (classification.cataloged
        ? classification.titleCount >= 1 && classification.titleCount <= 9999 &&
          classification.mainTitle >= -1 && classification.mainTitle < classification.titleCount
        : classification.titleCount === -1 && classification.mainTitle === -1) &&
      classification.clear !== classification.protectedOrUnsupported;
    if (!classificationShapeValid) {
      const error = new Error("Blu-ray probe returned malformed classification");
      error.code = "bluray_playback_unavailable";
      throw error;
    }
    post("bluray-classified", {
      clear: classification.clear,
      cataloged: classification.cataloged,
      protectedOrUnsupported: classification.protectedOrUnsupported,
      titleCount: classification.titleCount,
      mainTitle: classification.mainTitle,
    });
    if ((classification.protectedOrUnsupported || !classification.clear) &&
        arm?.attemptProtected === true) {
      // Diagnostic switch: continue to title open; reads reach the drive.
      post("protected-attempt", { kind: "bluray", status: "protected-or-unsupported" });
    } else if (classification.protectedOrUnsupported || !classification.clear) {
      const error = new Error("Blu-ray is protected or unsupported");
      error.code = "disc_protected_or_unknown";
      throw error;
    }
    if (!classification.cataloged && arm?.attemptProtected === true) {
      // Diagnostic switch: the catalog probe deliberately stops before
      // enumerating protected discs, so open the title the page named.
      arm.title = arm.protectedTitle;
      post("protected-attempt", { kind: "bluray", status: `uncataloged; opening title ${arm.title}` });
    } else {
      if (!classification.cataloged) {
        const error = new Error("Blu-ray title catalog is unavailable");
        error.code = "bluray_playback_unavailable";
        throw error;
      }
      if (arm.preferMainTitle) {
        arm.title = classification.mainTitle >= 0 ? classification.mainTitle + 1 : 1;
      } else if (arm.title > classification.titleCount) {
        throw new Error("selected Blu-ray title is outside the catalog");
      }
    }
    playerAdapterURL = self.__laserwebBlurayPlayerAdapterURL ?? "./bluray-player.js";
    playerModuleURL = self.__laserwebBlurayPlayerModuleURL ?? "./bluray-player.mjs";
    playerFactoryName = "createBlurayPlayer";
  }
  failureStage = "load-player";
  post("dvd-playback-progress", { stage: failureStage });
  let adapter;
  let generated;
  try {
    [adapter, generated] = await Promise.all([
      import(playerAdapterURL), import(playerModuleURL),
    ]);
  } catch (_) {
    const error = new Error(`${mediaKind === "bluray" ? "Blu-ray" : "DVD"} player modules are unavailable`);
    if (mediaKind === "bluray") error.code = "bluray_playback_unavailable";
    throw error;
  }
  if (typeof adapter[playerFactoryName] !== "function" || typeof generated.default !== "function") {
    const error = new Error(`${mediaKind === "bluray" ? "Blu-ray" : "DVD"} player modules are malformed`);
    if (mediaKind === "bluray") error.code = "bluray_playback_unavailable";
    throw error;
  }
  const createdPlayer = await adapter[playerFactoryName]({
    moduleFactory: generated.default,
    device: sectorDevice,
    readEpoch: handoff.clientReadEpoch,
  });
  if (terminal) {
    try { createdPlayer.close(); } catch (_) {}
    return;
  }
  dvdPlayer = createdPlayer;

  failureStage = "open-title";
  post("dvd-playback-progress", { stage: failureStage });
  applyPlaybackMetadata(dvdPlayer.open(arm.title), arm.title);
  resetPlaybackTiming(arm.positionSeconds);
  playbackBuffer = new PlaybackBuffer({
    kind: mediaKind,
    commandBytes: Math.min(capability.maxDataInBytes, 256 * 2048),
    ...(mediaKind === "dvd" && arm.media.video.bitRate > 0 ? {
      byteRate: (arm.media.video.bitRate + arm.media.audio.bitRate) / 8,
    } : {}),
  });
  updateBufferTarget("startup");
  sectorDevice.setReadPrefetch(arm.readPrefetch);
  arm.playbackEpoch = 1;
  const credits = { video: videoCreditLimit(), audio: dvdAudioCredits };
  arm.credits = credits;
  if (mediaKind === "bluray") {
    if (arm.bundledOutput && arm.videoDecoderPreference !== "software" &&
        ["h264", "hevc"].includes(arm.videoStreamMetadata.videoCodec)) {
      const audio = await negotiateBundledPlayback();
      if (terminal) return;
      if (audio !== "frames") { await runBundledPlayback(audio); return; }
    }
    await createBlurayVideoDecoder(arm.videoDecoderConfig, arm.videoStreamMetadata);
  }
  post("dvd-playback-started", playbackSnapshot());
  failureStage = "decode";

  await runFramePlayback();
}

async function runFramePlayback() {
  const credits = arm.credits;
  let pendingFrame = null;
  let demuxEnded = false;
  try {
    while (!terminal) {
      if (blurayDecoderError !== null && pendingPlaybackControl === null) {
        if (await retryBlurayNativeSeek()) {
          wipeDecodedFrame(pendingFrame);
          pendingFrame = null;
          clearBlurayDemuxVideoQueue();
          demuxEnded = false;
          continue;
        }
        throw blurayDecoderError;
      }
      if (pendingPlaybackControl !== null) {
        const control = pendingPlaybackControl;
        pendingPlaybackControl = null;
        // Seek and title controls reset the demuxer/decoder, so a held frame
        // belongs to the old epoch. A rate change keeps the same H.264 GOP:
        // dropping a backpressured access unit here corrupts reference
        // continuity and makes WebCodecs fail on the following delta frame.
        if (control.kind !== "rate") {
          wipeDecodedFrame(pendingFrame);
          pendingFrame = null;
          clearBlurayDemuxVideoQueue();
          demuxEnded = false;
        }
        await applyPlaybackControl(control);
        continue;
      }

      if (arm.paused) {
        await waitForPlaybackWake();
        continue;
      }

      if (mediaKind === "bluray") drainBlurayDemuxVideoQueue();

      if (pendingFrame !== null) {
        if (!postDecodedFrame(pendingFrame, credits)) {
          await waitForPlaybackWake();
          continue;
        }
        pendingFrame = null;
      }

      let calls = 0;
      while (!terminal && !arm.paused && pendingPlaybackControl === null &&
             pendingFrame === null && blurayDecoderError === null &&
             !demuxEnded &&
             (mediaKind !== "bluray" || canDemuxBlurayVideo()) &&
             calls < dvdPumpCallsPerTurn) {
        calls += 1;
        const pumpStartedMS = performance.now();
        const frame = pumpPlaybackFrame();
        playbackBuffer.observeDemand(sectorDevice.bufferStatus().deliveredBytes, arm.positionSeconds);
        updateBufferTarget();
        const pumpMS = performance.now() - pumpStartedMS;
        dvdPerformance.pumpCalls += 1;
        dvdPerformance.pumpMilliseconds += pumpMS;
        dvdPerformance.maximumPumpMilliseconds = Math.max(dvdPerformance.maximumPumpMilliseconds, pumpMS);
        if (frame.kind === "yield") continue;
        if (frame.kind === "eof") {
          demuxEnded = true;
          break;
        }
        if (frame.kind === "video-chunk") {
          incrementBounded(blurayMetrics, "videoPacketsDemuxed");
          queueBlurayVideo(frame);
        } else if (!postDecodedFrame(frame, credits)) pendingFrame = frame;
        if (mediaKind === "bluray") drainBlurayDemuxVideoQueue();
      }
      if (terminal) return;
      if (blurayDecoderError !== null) continue;
      if (demuxEnded && pendingFrame === null && blurayDemuxVideoQueue.length === 0) {
        if (mediaKind === "bluray") await finishBlurayVideo();
        if (sectorDevice instanceof BufferedSectorDevice) sectorDevice.setReadPrefetch(false);
        if (terminal) return;
        terminal = true;
        closeDVDPlayer();
        post("dvd-playback-complete", playbackSnapshot());
        return;
      }
      if (pendingFrame !== null || arm.paused || pendingPlaybackControl !== null ||
          demuxEnded || (mediaKind === "bluray" && !canDemuxBlurayVideo())) {
        await waitForPlaybackWake();
      } else {
        await yieldPlaybackTurn();
      }
    }
  } finally {
    wipeDecodedFrame(pendingFrame);
    clearBlurayDemuxVideoQueue();
  }
}

function maybeRun() {
  if (started || capability === null || arm === null) return;
  if (mode === "dvd-playback") {
    runDVDPlayback().catch(fail);
    return;
  }
  try { runProof(); } catch (error) { fail(error); }
}

function handleTransportMessage(event) {
  const message = event.data;
  if (message === null || typeof message !== "object") {
    fail(new Error("transport port message must be an object"));
    return;
  }
  if (message.type === "mailbox-ready") {
    if (capability !== null || started) {
      fail(new Error("duplicate mailbox capability"));
      return;
    }
    try {
      capability = validateCapability(message);
    } catch (error) {
      fail(error);
      return;
    }
    maybeRun();
    return;
  }
  if (message.type === "mailbox-exec-sent") return;
  if (message.type === "mailbox-response-ready") {
    if (!terminal && playbackBuffer !== null && !arm.paused && pendingPlaybackControl === null) {
      try { sectorDevice.servicePrefetch(); } catch (error) { fail(error); }
    }
    return;
  }
  if (message.type === "mailbox-abandoned" || message.type === "mailbox-transport-error") {
    fail(new Error(message.type === "mailbox-abandoned" ? "transport abandoned the mailbox" : "transport failed a mailbox request"));
    return;
  }
  fail(new Error("unknown transport port message"));
}

function attachTransport(message) {
  if (transportPort !== null) throw new Error("transport port is already attached");
  const port = message.port;
  if (port === null || typeof port !== "object" || typeof port.postMessage !== "function" ||
      typeof port.addEventListener !== "function") {
    throw new Error("attach-transport requires a transferred MessagePort");
  }
  transportPort = port;
  port.addEventListener("message", handleTransportMessage);
  port.addEventListener("messageerror", () => fail(new Error("transport MessagePort decode failed")));
  if (typeof port.start === "function") port.start();
}

self.addEventListener("message", event => {
  const message = event.data;
  if (message === null || typeof message !== "object") {
    fail(new Error("media Worker message must be an object"));
    return;
  }
  if (message.type === "debug-snapshot") {
    postDebugMetrics();
    return;
  }
  if (message.type === "attach-transport") {
    try { attachTransport(message); } catch (error) { fail(error); }
    return;
  }
  if (message.type === "attach-folder") {
    if (capability !== null || started || transportPort !== null) {
      fail(new Error("duplicate folder capability"));
      return;
    }
    try { capability = validateFolderCapability(message); } catch (error) { fail(error); return; }
    maybeRun();
    return;
  }
  if (message.type === "arm-sector-proof") {
    if (arm !== null || terminal) {
      fail(new Error("duplicate or late sector proof arm"));
      return;
    }
    try {
      mode = "sector-proof";
      arm = {
        transportIncarnation: message.transportIncarnation,
        sessionEpoch: message.sessionEpoch,
        mediaGeneration: Uint8Array.from(message.mediaGeneration),
      };
      if (!validGeneration(arm.mediaGeneration) || !Number.isInteger(arm.transportIncarnation) ||
          arm.transportIncarnation <= 0 || typeof arm.sessionEpoch !== "bigint" || arm.sessionEpoch <= 0n) {
        throw new Error("sector proof arm is malformed");
      }
    } catch (error) {
      fail(error);
      return;
    }
    maybeRun();
    return;
  }
  if (message.type === "arm-dvd-playback") {
    if (arm !== null || terminal) {
      fail(new Error("duplicate or late DVD playback arm"));
      return;
    }
    try {
      mode = "dvd-playback";
      arm = {
        transportIncarnation: message.transportIncarnation,
        sessionEpoch: message.sessionEpoch,
        mediaGeneration: Uint8Array.from(message.mediaGeneration),
        title: message.title,
        preferMainTitle: message.preferMainTitle ?? true,
        titleCount: 0,
        durationSeconds: 0,
        positionSeconds: 0,
        seekable: false,
        media: null,
        videoDecoderConfig: null,
        videoStreamMetadata: null,
        videoDecoderPreference: message.videoDecoderPreference ?? "auto",
        bundledOutput: message.bundledOutput ?? false,
        videoQueueDepth: message.videoQueueDepth ?? dvdVideoCredits,
        readPrefetch: message.readPrefetch ?? true,
        dvdVideoOutputPreference: message.dvdVideoOutputPreference ?? "auto",
        attemptProtected: message.attemptProtected === true,
        protectedTitle: Number.isInteger(message.protectedTitle) &&
          message.protectedTitle >= 1 && message.protectedTitle <= 9999 ? message.protectedTitle : 1,
        paused: message.paused,
        playbackRate: 1,
        lastTrickVideoPTS: null,
        playbackEpoch: 0,
        credits: null,
      };
      if (!validGeneration(arm.mediaGeneration) || !Number.isInteger(arm.transportIncarnation) ||
          arm.transportIncarnation <= 0 || typeof arm.sessionEpoch !== "bigint" ||
          arm.sessionEpoch <= 0n || typeof arm.paused !== "boolean" ||
          typeof arm.bundledOutput !== "boolean" ||
          typeof arm.preferMainTitle !== "boolean" ||
          !Number.isInteger(arm.title) || arm.title < 1 ||
          arm.title > maxDVDTitles ||
          !Number.isInteger(arm.videoQueueDepth) || arm.videoQueueDepth < 1 ||
          arm.videoQueueDepth > dvdVideoCredits || typeof arm.readPrefetch !== "boolean" ||
          !["auto", "rgba"].includes(arm.dvdVideoOutputPreference) ||
          (arm.videoDecoderPreference !== "auto" &&
            arm.videoDecoderPreference !== "software")) {
        throw new Error("DVD playback arm is malformed");
      }
    } catch (error) {
      fail(error);
      return;
    }
    maybeRun();
    return;
  }
  if (message.type === "bundled-playback-config") {
    if (bundledProbeResolve === null || !["fpcm", "opus", "frames"].includes(message.audio) ||
        message.audio !== "frames" && message.videoCodec !== arm.videoDecoderConfig.codec &&
          message.videoCodec !== arm.videoDecoderConfig.codec.replace(/^hev1\./, "hvc1.")) {
      fail(new Error("bundled playback negotiation is malformed"));
      return;
    }
    const resolve = bundledProbeResolve;
    bundledProbeResolve = null;
    bundledVideoCodec = message.videoCodec;
    resolve(message.audio);
    return;
  }
  if (message.type === "bundled-playback-credit") {
    if (terminal) return;
    if (bundledMuxer === null || message.count !== 1 ||
        !Number.isInteger(message.playbackEpoch) || message.playbackEpoch < 1 ||
        message.playbackEpoch > maxPlaybackEpoch) {
      fail(new Error("bundled playback credit is malformed"));
      return;
    }
    if (message.playbackEpoch < arm.playbackEpoch) return;
    if (message.playbackEpoch !== arm.playbackEpoch || arm.credits.segment >= 2) {
      fail(new Error("bundled playback credit exceeds its epoch or bound"));
      return;
    }
    arm.credits.segment += 1;
    if (Number.isFinite(message.positionSeconds) && message.positionSeconds >= 0 &&
        message.positionSeconds <= arm.durationSeconds) arm.positionSeconds = message.positionSeconds;
    try { observePlaybackBufferHealth(message.audioHeadroomSeconds); } catch (error) { fail(error); return; }
    wakePlayback();
    return;
  }
  if (message.type === "bundled-playback-buffer-health") {
    if (terminal) return;
    if (bundledMuxer === null || !Number.isInteger(message.playbackEpoch) || message.playbackEpoch < 1 ||
        message.playbackEpoch > arm.playbackEpoch || !Number.isFinite(message.audioHeadroomSeconds) ||
        message.audioHeadroomSeconds < 0 || message.audioHeadroomSeconds > 60) {
      fail(new Error("bundled playback buffer health is malformed"));
      return;
    }
    if (message.playbackEpoch < arm.playbackEpoch) return;
    try { observePlaybackBufferHealth(message.audioHeadroomSeconds); } catch (error) { fail(error); }
    return;
  }
  if (message.type === "dvd-playback-pause" || message.type === "dvd-playback-resume") {
    if (!playbackReady()) {
      fail(new Error("DVD playback state control is unavailable"));
      return;
    }
    arm.paused = message.type === "dvd-playback-pause";
    if (!arm.paused) {
      bufferHealthSample = null;
      playbackBuffer?.reset();
      try { sectorDevice.servicePrefetch(); } catch (error) { fail(error); return; }
    }
    postPlaybackState();
    wakePlayback();
    return;
  }
  if (message.type === "dvd-playback-rate") {
    if (!playbackReady() || !validPlaybackRate(message.playbackRate)) {
      fail(new Error("DVD playback rate control is malformed"));
      return;
    }
    pendingPlaybackControl = { kind: "rate", playbackRate: message.playbackRate };
    wakePlayback();
    return;
  }
  if (message.type === "dvd-playback-seek") {
    if (!playbackReady() || !arm.seekable || typeof message.positionSeconds !== "number" ||
        !Number.isFinite(message.positionSeconds)) {
      fail(new Error("DVD playback seek is malformed"));
      return;
    }
    const positionMilliseconds = Math.round(message.positionSeconds * 1000);
    if (positionMilliseconds < 0 || positionMilliseconds > arm.durationSeconds * 1000) {
      fail(new Error("DVD playback seek is out of range"));
      return;
    }
    pendingPlaybackControl = {
      kind: "seek",
      positionSeconds: positionMilliseconds / 1000,
    };
    wakePlayback();
    return;
  }
  if (message.type === "dvd-playback-select-title") {
    if (!playbackReady() || !Number.isInteger(message.title) || message.title < 1 ||
        message.title > arm.titleCount) {
      fail(new Error("DVD title selection is malformed"));
      return;
    }
    pendingPlaybackControl = { kind: "title", title: message.title };
    wakePlayback();
    return;
  }
  if (message.type === "dvd-playback-credit") {
    if (mode !== "dvd-playback" || terminal || arm?.credits === null || message.count !== 1 ||
        (message.kind !== "video" && message.kind !== "audio") ||
        !Number.isInteger(message.playbackEpoch) || message.playbackEpoch < 1 ||
        message.playbackEpoch > maxPlaybackEpoch) {
      fail(new Error("DVD playback credit is malformed"));
      return;
    }
    if (message.playbackEpoch < arm.playbackEpoch) return;
    if (message.playbackEpoch !== arm.playbackEpoch) {
      fail(new Error("DVD playback credit has a future epoch"));
      return;
    }
    const limit = message.kind === "video" ? videoCreditLimit() : dvdAudioCredits;
    if (arm.credits[message.kind] >= limit) {
      fail(new Error("DVD playback credit exceeds its bound"));
      return;
    }
    arm.credits[message.kind] += 1;
    if (message.kind === "video") {
      try { observePlaybackBufferHealth(message.audioHeadroomSeconds); } catch (error) { fail(error); return; }
    }
    if (mediaKind === "bluray" && message.kind === "video") {
      drainBlurayVideoFrames();
    }
    wakePlayback();
    return;
  }
  if (message.type === "cancel") {
    if (!terminal) terminal = true;
    pendingPlaybackControl = null;
    bundledProbeResolve?.("frames");
    bundledProbeResolve = null;
    bundledMuxer?.close();
    bundledAudioEncoder?.close();
    wakePlayback();
    closeBlurayVideoDecoder();
    closeDVDPlayer();
    abandon("main thread cancel");
    if (mediaKind === "bluray") postDebugMetrics();
    post("media-worker-stopped");
    if (transportPort !== null && typeof transportPort.close === "function") transportPort.close();
    if (typeof self.close === "function") self.close();
    return;
  }
  fail(new Error("unknown media Worker message"));
});

post("media-worker-ready");
