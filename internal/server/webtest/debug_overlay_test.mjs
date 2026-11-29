import assert from "node:assert/strict";
import test from "node:test";

import { createDebugOverlay as createDebugOverlayImpl, debugOverlayRefreshMS } from "../web/debug-overlay.js";
import {
  conventionalBlurayVideoModes,
  ultraHdBlurayVideoModes,
} from "../web/bluray-video-mode.js";

function createDebugOverlay(options) {
  let nowMS = 0;
  return createDebugOverlayImpl({ nowFn: () => (nowMS += 250), ...options });
}

class FakeElement {
  constructor() {
    this.hidden = false;
    this.textContent = "";
    this.attributes = new Map();
    this.dataset = Object.create(null);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }
}

function scheduler() {
  const intervals = [];
  const cleared = [];
  return {
    intervals,
    cleared,
    setIntervalFn(callback, milliseconds) {
      const token = { callback, milliseconds };
      intervals.push(token);
      return token;
    },
    clearIntervalFn(token) { cleared.push(token); },
  };
}

function playbackSnapshot(overrides = {}) {
  return {
    transport: "ready",
    app: "dvd-playback",
    playback: "playing",
    seek: "idle",
    playbackRate: 4,
    direction: "forward",
    title: 2,
    titleCount: 3,
    positionSeconds: 65,
    durationSeconds: 3661,
    playbackEpoch: 7,
    videoQueued: 2,
    audioQueued: 11,
    audioBufferedSeconds: 1.25,
    pipelineStage: "demux-decode",
    ...overrides,
  };
}

function blurayStream(overrides = {}) {
  return {
    kind: "clear-bluray",
    container: "bluray-m2ts",
    decoderBackend: "webcodecs-h264",
    videoCodec: "h264",
    profileSpace: 0,
    tierFlag: 0,
    profileIDC: 100,
    compatibilityByte: 0,
    compatibilityFlags: 0,
    constraintIndicatorFlags: "000000000000",
    levelIDC: 41,
    codedWidth: 1920,
    codedHeight: 1080,
    pixelFormat: "yuv420p",
    bitDepth: 8,
    scanMode: "progressive",
    displayAspectRatio: { numerator: 16, denominator: 9 },
    fieldOrder: "progressive",
    dynamicRangeType: 0,
    colorSpace: 1,
    crFlag: false,
    hdrPlusFlag: false,
    frameRateNumerator: 24,
    frameRateDenominator: 1,
    avgFrameRateNumerator: 24,
    avgFrameRateDenominator: 1,
    realFrameRateNumerator: 24,
    realFrameRateDenominator: 1,
    audioCodec: "ac3",
    audioDecoderBackend: "ffmpeg-wasm",
    audioSampleRate: 48000,
    audioChannels: 6,
    audioChannelLayout: "5.1(side)",
    audioChannelLayoutMask: 0x60f,
    audioOutputFormat: "f32-planar",
    ...overrides,
  };
}

function blurayWorkerMetrics(overrides = {}) {
  return {
    videoPacketsDemuxed: 10,
    videoChunksSubmitted: 10,
    videoFramesDecoded: 8,
    videoFramesTransferred: 8,
    videoFramesWorkerDropped: 0,
    videoDecodeErrors: 0,
    videoPTSRegressions: 0,
    audioFramesDecoded: 40,
    audioSamplesDecoded: 368640,
    trickVideoFramesDropped: 0,
    videoDecodeQueueSize: 2,
    videoEncodedBytesQueued: 1024 * 1024,
    videoFramesPending: 2,
    videoFramesOutstanding: 3,
    peaks: {
      videoDecodeQueueSize: 4,
      videoEncodedBytesQueued: 8 * 1024 * 1024,
      videoFramesPending: 10,
      videoFramesOutstanding: 12,
    },
    ...overrides,
  };
}

test("overlay accepts every conventional H.264 BDMV mode and fallback telemetry", () => {
  let accepted = 0;
  for (const mode of conventionalBlurayVideoModes) {
    if (!mode.videoCodecs.includes("h264")) continue;
    for (const displayAspectRatio of mode.displayAspectRatios) {
    const overlay = createDebugOverlay({
      element: new FakeElement(),
      snapshot: playbackSnapshot,
      ...scheduler(),
    });
    overlay.resetConnection();
    assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({
      decoderBackend: accepted === 0 ? "ffmpeg-wasm-h264" : "webcodecs-h264",
      codedWidth: mode.rasterWidth,
      codedHeight: mode.rasterHeight,
      scanMode: mode.scanMode,
      displayAspectRatio,
      fieldOrder: "unknown",
      frameRateNumerator: mode.frameRateNumerator,
      frameRateDenominator: mode.frameRateDenominator,
      avgFrameRateNumerator: mode.fieldRateNumerator,
      avgFrameRateDenominator: mode.fieldRateDenominator,
      realFrameRateNumerator: mode.frameRateNumerator,
      realFrameRateDenominator: mode.frameRateDenominator,
    })), true);
      accepted += 1;
    }
  }
  assert.equal(accepted, 16);
});

test("overlay accepts every Ultra HD HEVC cadence and labels native Main 10 diagnostics", () => {
  let accepted = 0;
  for (const mode of ultraHdBlurayVideoModes) {
    const element = new FakeElement();
    const overlay = createDebugOverlay({
      element,
      snapshot: playbackSnapshot,
      ...scheduler(),
    });
    overlay.resetConnection();
    assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({
      decoderBackend: "webcodecs-hevc",
      videoCodec: "hevc",
      tierFlag: 1,
      profileIDC: 2,
      compatibilityFlags: 4,
      constraintIndicatorFlags: "900000000000",
      levelIDC: 153,
      codedWidth: mode.rasterWidth,
      codedHeight: mode.rasterHeight,
      pixelFormat: "yuv420p10le",
      bitDepth: 10,
      scanMode: mode.scanMode,
      displayAspectRatio: mode.displayAspectRatios[0],
      fieldOrder: "progressive",
      dynamicRangeType: 1,
      colorSpace: 2,
      hdrPlusFlag: true,
      frameRateNumerator: mode.frameRateNumerator,
      frameRateDenominator: mode.frameRateDenominator,
      avgFrameRateNumerator: mode.frameRateNumerator,
      avgFrameRateDenominator: mode.frameRateDenominator,
      realFrameRateNumerator: mode.frameRateNumerator,
      realFrameRateDenominator: mode.frameRateDenominator,
    })), true);
    overlay.setVisible(true);
    assert.match(element.textContent, new RegExp(
      `video=HEVC hev1\\.2\\.4\\.H153\\.90 ${mode.rasterWidth}×${mode.rasterHeight} ` +
      "yuv420p10le HDR10 BT\\.2020",
    ));
    assert.match(element.textContent,
      /decode requested=auto actual=WebCodecs HEVC; audio=FFmpeg WASM/);
    accepted += 1;
  }
  assert.equal(accepted, 12);
});

test("overlay rejects non-BDMV progressive raster/cadence combinations", () => {
  for (const overrides of [
    { codedWidth: 1920, codedHeight: 1080, avgFrameRateNumerator: 25,
      realFrameRateNumerator: 25 },
    { codedWidth: 1280, codedHeight: 720, avgFrameRateNumerator: 25,
      realFrameRateNumerator: 25 },
    { codedWidth: 720, codedHeight: 480 },
    { codedWidth: 3840, codedHeight: 2160 },
  ]) {
    const overlay = createDebugOverlay({
      element: new FakeElement(),
      snapshot: playbackSnapshot,
      ...scheduler(),
    });
    overlay.resetConnection();
    assert.equal(overlay.acceptBlurayStreamInfo(blurayStream(overrides)), false);
  }
});

test("overlay starts hidden and refreshes visible diagnostics no faster than four hertz", () => {
  const element = new FakeElement();
  const clock = scheduler();
  let polls = 0;
  const overlay = createDebugOverlay({
    element,
    snapshot: playbackSnapshot,
    poll() { polls += 1; },
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });

  assert.equal(element.hidden, true);
  assert.equal(element.getAttribute("aria-hidden"), "true");
  assert.equal(clock.intervals.length, 0);

  assert.equal(overlay.toggle(), true);
  assert.equal(element.hidden, false);
  assert.equal(element.getAttribute("aria-hidden"), "false");
  assert.equal(polls, 1);
  assert.equal(clock.intervals.length, 1);
  assert.equal(clock.intervals[0].milliseconds, debugOverlayRefreshMS);
  assert.equal(debugOverlayRefreshMS, 250);
  assert.match(element.textContent, /^LASERWEB DEBUG  \[F3\]/);
  assert.match(element.textContent, /^RATE 4x FORWARD$/m);
  assert.match(element.textContent, /title=2\/3 time=1:05\/1:01:01 epoch=7/);

  clock.intervals[0].callback();
  assert.equal(polls, 2);
  assert.equal(overlay.toggle(), false);
  assert.equal(element.hidden, true);
  assert.deepEqual(clock.cleared, [clock.intervals[0]]);
  overlay.setVisible(true);
  overlay.stop();
  assert.equal(element.hidden, true);
});

test("connection counters are monotonic, bounded, reset explicitly, and include queue gauges", () => {
  const element = new FakeElement();
  const clock = scheduler();
  let snapshot = playbackSnapshot();
  const overlay = createDebugOverlay({
    element,
    snapshot: () => snapshot,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  overlay.resetConnection();
  assert.equal(overlay.acceptTransportMetrics({
    wsBytesSent: 2048,
    wsBytesReceived: 3 * 1024 * 1024,
    scsiExecSent: 50,
    scsiResultsReceived: 49,
    transportErrors: 1,
    dataInBytes: 2 * 1024 * 1024,
    wsBufferedBytes: 512,
  }), true);
  assert.equal(overlay.increment("videoRendered", 10), true);
  assert.equal(overlay.increment("videoDropped", 2), true);
  assert.equal(overlay.acceptMediaMetrics({
    videoFramesDecoded: 12,
    audioFramesDecoded: 20,
    trickVideoFramesDropped: 3,
    streamInfo: {
      container: "dvd-video",
      video: {
        codec: "mpeg2video", decoder: "ffmpeg-wasm", width: 720, height: 480,
        bitRate: 6_000_000, pixelFormat: "yuv420p",
        sampleAspectRatio: { numerator: 8, denominator: 9 }, frameRate: 30000 / 1001,
      },
      audio: {
        codec: "ac3", decoder: "ffmpeg-wasm", channels: 2, sampleRate: 48000,
        bitRate: 192_000, outputFormat: "f32-planar",
      },
    },
  }), true);
  assert.equal(overlay.increment("audioScheduled", 18), true);
  assert.equal(overlay.increment("not-a-counter", 1), false);
  overlay.setVisible(true);

  assert.match(element.textContent, /wire   tx=2\.0 KiB rx=3\.0 MiB buffered=512 B/);
  assert.match(element.textContent, /scsi   EXEC=50 RESULT=49 errors=1/);
  assert.match(element.textContent, /data   SCSI data-in=2\.0 MiB/);
  assert.match(element.textContent, /media  DVD-Video \/ MPEG-PS/);
  assert.match(element.textContent, /codec  video=MPEG-2 Video 720×480 yuv420p 6\.00 Mbps sar=8:9 display=640×480 29\.97 fps/);
  assert.match(element.textContent, /audio=Dolby Digital \(AC-3\) 2 ch 48\.0 kHz 192 kbps/);
  assert.match(element.textContent, /decode FFmpeg WASM software, single-thread \(video \+ audio\)/);
  assert.match(element.textContent, /output video=Canvas 2D RGBA audio=Web Audio f32-planar PCM/);
  assert.match(element.textContent, /video  decoded=12 rendered=10 dropped=5 queued=2/);
  assert.match(element.textContent, /audio  decoded=20 scheduled=18 queued=11 buffered=1\.25s/);
  assert.match(element.textContent, /scope  connection 1 \(counters reset on connect\)/);

  assert.equal(overlay.acceptMediaMetrics({
    videoFramesDecoded: 13,
    audioFramesDecoded: 21,
    trickVideoFramesDropped: 3,
    streamInfo: {
      container: "dvd-video",
      video: {
        codec: "mpeg2video", decoder: "hardware-secret", width: 720, height: 480,
        bitRate: 6_000_000, pixelFormat: "yuv420p",
      },
      audio: {
        codec: "ac3", decoder: "ffmpeg-wasm", channels: 2, sampleRate: 48000,
        bitRate: 192_000, outputFormat: "f32-planar",
      },
    },
  }), false, "unrecognized stream strings must not enter the diagnostics view");
  overlay.render();
  assert.equal(element.textContent.includes("hardware-secret"), false);

  assert.equal(overlay.acceptTransportMetrics({
    wsBytesSent: 1,
    wsBytesReceived: 3 * 1024 * 1024,
    scsiExecSent: 50,
    scsiResultsReceived: 49,
    transportErrors: 1,
    dataInBytes: 2 * 1024 * 1024,
    wsBufferedBytes: 0,
  }), false, "an older worker snapshot must not move a counter backwards");
  assert.equal(overlay.acceptMediaMetrics({
    videoFramesDecoded: 12,
    audioFramesDecoded: 20,
    trickVideoFramesDropped: 2,
  }), false,
    "an older media snapshot must not move its drop counter backwards");
  overlay.render();
  assert.match(element.textContent, /tx=2\.0 KiB/);

  assert.equal(overlay.acceptTransportMetrics({
    wsBytesSent: 2 * 1024 ** 3,
    wsBytesReceived: 3 * 1024 * 1024,
    scsiExecSent: 50,
    scsiResultsReceived: 49,
    transportErrors: 1,
    dataInBytes: 2 * 1024 * 1024,
    wsBufferedBytes: 0,
  }), true);
  overlay.render();
  assert.match(element.textContent, /tx=2\.00 GiB/);

  snapshot = playbackSnapshot({ videoQueued: 1, audioQueued: 0, audioBufferedSeconds: 0 });
  overlay.resetConnection();
  overlay.render();
  assert.match(element.textContent, /video  decoded=0 rendered=0 dropped=0 queued=1/);
  assert.match(element.textContent, /scope  connection 2/);
});

test("last error and state rendering discard arbitrary strings and secret-shaped fields", () => {
  const element = new FakeElement();
  const clock = scheduler();
  const forbidden = [
    "lease-secret", "ticket-secret", "pair-secret", "cookie-secret",
    "/dev/sr9", "SERIAL-123", "aabbccddeeff",
  ];
  const overlay = createDebugOverlay({
    element,
    snapshot: () => ({
      ...playbackSnapshot(),
      transport: forbidden.join(" "),
      app: "/dev/sr9",
      playback: "ticket-secret",
      seek: "lease-secret",
      direction: "SERIAL-123",
      lease: "lease-secret",
      generation: "aabbccddeeff",
      ticket: "ticket-secret",
      cookie: "cookie-secret",
      pairCode: "pair-secret",
    }),
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  overlay.recordError("DVD playback failed", {
    code: "seek_failed",
    stage: "seek",
    status: 409,
    error: forbidden.join(" "),
  });
  overlay.setVisible(true);

  assert.match(element.textContent, /transport=idle app=idle/);
  assert.match(element.textContent, /playback=stopped seek=idle/);
  assert.match(element.textContent, /last   dvd_playback_failed code=seek_failed stage=seek http=409/);
  for (const value of forbidden) assert.equal(element.textContent.includes(value), false);

  overlay.recordError("SERIAL-123", { code: "serial_123", stage: "dev_sr9", status: 500 });
  overlay.render();
  assert.match(element.textContent, /last   error http=500/);
  assert.equal(element.textContent.includes("serial_123"), false);
  assert.equal(element.textContent.includes("dev_sr9"), false);
});

test("pipeline reports measured read, decode, and presentation activity", () => {
  const element = new FakeElement();
  const clock = scheduler();
  const overlay = createDebugOverlay({
    element,
    snapshot: playbackSnapshot,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  const transportSample = (wsBytesReceived, dataInBytes) => ({
    wsBytesSent: 100,
    wsBytesReceived,
    scsiExecSent: 2,
    scsiResultsReceived: 2,
    transportErrors: 0,
    dataInBytes,
    wsBufferedBytes: 0,
  });
  assert.equal(overlay.acceptTransportMetrics(transportSample(1024, 2048)), true);
  assert.equal(overlay.acceptMediaMetrics({
    videoFramesDecoded: 10,
    audioFramesDecoded: 20,
    trickVideoFramesDropped: 0,
  }), true);
  overlay.setVisible(true);
  assert.match(element.textContent,
    /flow   read=sampling → decoded=sampling → presented=sampling/);

  overlay.increment("videoRendered", 1);
  overlay.increment("audioScheduled", 2);
  assert.equal(overlay.acceptTransportMetrics(transportSample(2048, 4096)), true);
  assert.equal(overlay.acceptMediaMetrics({
    videoFramesDecoded: 12,
    audioFramesDecoded: 24,
    trickVideoFramesDropped: 0,
  }), true);
  overlay.render();
  assert.match(element.textContent,
    /flow   read=8\.0 KiB\/s → decoded=8\.0v\+16\.0a frames\/s → presented=4\.0v\+8\.0a frames\/s/);
  assert.match(element.textContent, /stage  demux-decode/);
  assert.match(element.textContent, /rate   websocket-rx=4\.0 KiB\/s disc-read=8\.0 KiB\/s/);
  assert.match(element.textContent, /decode-rate=8\.0 frames\/s/);
  assert.match(element.textContent, /decode-rate=16\.0 frames\/s/);
});

test("pipeline history advances only from observed stages and identifies decoder pressure", () => {
  const element = new FakeElement();
  const overlay = createDebugOverlay({
    element,
    snapshot: () => playbackSnapshot({ playbackRate: 1 }),
    ...scheduler(),
  });
  overlay.resetConnection();
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({
    decoderBackend: "ffmpeg-wasm-h264",
  })), true);
  const transport = (exec, bytes) => ({
    wsBytesSent: exec * 64,
    wsBytesReceived: bytes,
    scsiExecSent: exec,
    scsiResultsReceived: exec,
    transportErrors: 0,
    dataInBytes: bytes,
    wsBufferedBytes: 0,
  });
  assert.equal(overlay.acceptTransportMetrics(transport(10, 1024 * 1024)), true);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({
    videoDecoderBackend: "ffmpeg-wasm-h264",
  })), true);
  overlay.setVisible(true);

  assert.equal(overlay.acceptTransportMetrics(transport(12, 2 * 1024 * 1024)), true);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({
    videoPacketsDemuxed: 16,
    videoChunksSubmitted: 16,
    videoFramesDecoded: 9,
    videoDecoderBackend: "ffmpeg-wasm-h264",
  })), true);
  overlay.render();
  assert.match(element.textContent,
    /blocks 🟨🟩🟩🟩🟩🟩🟩🟩  now→buffered; 250ms health samples/);
  assert.match(element.textContent, /bottleneck=video decoder throughput/);
  assert.match(element.textContent, /decode requested=auto actual=FFmpeg WASM H\.264 fallback/);
  assert.match(element.textContent,
    /rates  scsi=8\.0 ops\/s demux=24\.0 packets\/s submit=24\.0 chunks\/s/);

  overlay.increment("videoRendered");
  overlay.render();
  assert.match(element.textContent,
    /blocks 🟩🟩🟩🟩🟩🟩🟩🟩  now→buffered; 250ms health samples/);
});

function parseSnapshot(element) {
  assert.equal(typeof element.dataset.snapshot, "string");
  return JSON.parse(element.dataset.snapshot);
}

test("Blu-ray dataset snapshot has the exact v1 aggregate schema and scalar PCM semantics", () => {
  const element = new FakeElement();
  const clock = scheduler();
  const overlay = createDebugOverlay({
    element,
    snapshot: () => playbackSnapshot({
      app: "dvd-playback",
      playbackRate: 1,
      videoQueued: 2,
      audioQueued: 30,
      audioBufferedSeconds: 0.96,
    }),
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  overlay.resetConnection();
  assert.equal(element.dataset.snapshot, undefined);
  assert.equal(overlay.acceptTransportMetrics({
    wsBytesSent: 2048,
    wsBytesReceived: 3 * 1024 * 1024,
    scsiExecSent: 50,
    scsiResultsReceived: 49,
    transportErrors: 0,
    dataInBytes: 2 * 1024 * 1024,
    wsBufferedBytes: 512,
  }), true);
  assert.equal(overlay.acceptMediaMetrics({
    ...blurayWorkerMetrics(),
    streamInfo: blurayStream(),
  }), true);
  assert.equal(overlay.updateBlurayState({
    transport: "ready",
    app: "bluray-playback",
    playback: "playing",
    pipelineStage: "demux-decode",
    decoder: "configured",
    decoderConfigSupported: true,
    decoderCanaryPassed: true,
    audioContext: "running",
  }), true);
  assert.equal(overlay.updateBlurayGauges({
    videoMainQueueSize: 2,
    audioFramesPending: 30,
    audioBufferedMilliseconds: 960,
    wasmHeapBytes: 64 * 1024 * 1024,
    retainedMediaPayloadBytes: 0,
  }), true);
  for (const [name, amount] of [
    ["videoFramesReceived", 8],
    ["videoFramesRendered", 8],
    ["videoFramesClosed", 8],
  ]) assert.equal(overlay.increment(name, amount), true);
  for (let index = 0; index < 35; index += 1) {
    assert.equal(overlay.recordBlurayAudioFrame("scheduled", 1536, 6), true);
  }
  for (let index = 0; index < 5; index += 1) {
    assert.equal(overlay.recordBlurayAudioFrame("ended", 1536, 6), true);
  }
  overlay.setVisible(true);

  const value = parseSnapshot(element);
  assert.deepEqual(Object.keys(value), ["version", "stream", "states", "counters", "gauges", "peaks"]);
  assert.equal(value.version, 1);
  assert.deepEqual(value.stream, blurayStream());
  assert.deepEqual(Object.keys(value.states), [
    "transport", "app", "playback", "pipelineStage", "decoder",
    "decoderConfigSupported", "decoderCanaryPassed", "audioContext",
  ]);
  assert.deepEqual(value.states, {
    transport: "ready",
    app: "bluray-playback",
    playback: "playing",
    pipelineStage: "demux-decode",
    decoder: "configured",
    decoderConfigSupported: true,
    decoderCanaryPassed: true,
    audioContext: "running",
  });
  assert.deepEqual(Object.keys(value.counters), [
    "videoPacketsDemuxed", "videoChunksSubmitted", "videoFramesDecoded",
    "videoFramesTransferred", "videoFramesWorkerDropped", "videoFramesReceived",
    "videoFramesRendered", "videoFramesMainDropped", "videoFramesClosed",
    "videoDecodeErrors", "videoPTSRegressions", "audioFramesDecoded",
    "audioSamplesDecoded", "audioFramesScheduled", "audioSamplesScheduled",
    "audioFramesEnded", "audioSamplesEnded", "audioDecodeErrors", "audioUnderruns",
    "wsBytesSent", "wsBytesReceived", "scsiExecSent", "scsiResultsReceived",
    "transportErrors", "dataInBytes",
  ]);
  assert.equal(value.counters.audioFramesScheduled, 35);
  assert.equal(value.counters.audioSamplesScheduled, 35 * 1536 * 6,
    "PCM telemetry counts scalar channel values");
  assert.equal(value.counters.audioFramesEnded, 5);
  assert.equal(value.counters.audioSamplesEnded, 5 * 1536 * 6);
  assert.deepEqual(Object.keys(value.gauges), [
    "videoDecodeQueueSize", "videoEncodedBytesQueued",
    "videoDemuxQueueSize", "videoDemuxBytesQueued",
    "videoFramesPending", "videoFramesOutstanding",
    "videoMainQueueSize", "audioFramesPending", "audioBufferedMilliseconds",
    "wsBufferedBytes", "wasmHeapBytes", "retainedMediaPayloadBytes",
  ]);
  assert.deepEqual(Object.keys(value.peaks), Object.keys(value.gauges));
  assert.equal(value.peaks.videoDecodeQueueSize, 4);
  assert.equal(value.peaks.videoMainQueueSize, 2);
  assert.equal(value.peaks.wasmHeapBytes, 64 * 1024 * 1024);
  assert.equal(value.gauges.retainedMediaPayloadBytes, 0);
  assert.equal(element.dataset.snapshot.includes("packet"), false);
  assert.match(element.textContent, /media  Blu-ray \/ MPEG-TS/);
});

test("Blu-ray snapshot rejects regressions, unbounded gauges, unknown states, and stream drift atomically", () => {
  const element = new FakeElement();
  const clock = scheduler();
  const overlay = createDebugOverlay({
    element,
    snapshot: playbackSnapshot,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  overlay.resetConnection();
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream()), true);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics()), true);
  const original = element.dataset.snapshot;

  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({ extra: "secret" })), false);
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({ codedWidth: 1280 })), false,
    "stream metadata cannot drift within one connection");
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({ videoFramesDecoded: true })), false);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({ videoFramesDecoded: 7 })), false);
  assert.equal(overlay.updateBlurayGauges({ videoDecodeQueueSize: 5 }), false);
  assert.equal(overlay.updateBlurayGauges({ retainedMediaPayloadBytes: 1 }), false);
  assert.equal(overlay.updateBlurayState({ decoder: "private-decoder-name" }), false);
  assert.equal(overlay.updateBlurayState({ cookie: "secret" }), false);
  assert.equal(overlay.recordBlurayAudioFrame("scheduled", 1536, 3), false);
  assert.equal(overlay.increment("audioSamplesScheduled", 1.5), false);
  assert.equal(element.dataset.snapshot, original, "a rejected update is atomic");
});

test("bundled audio diagnostics accept bounded scalars and clear on a new connection", () => {
  const element = new FakeElement();
  const overlay = createDebugOverlay({element, snapshot: playbackSnapshot, ...scheduler()});
  const packaging = {audioCodec: "fpcm", audioPackets: 12, audioSamples: 18432,
    audioClippedSamples: 2, maximumAudioPeak: 1.3, maximumAudioGapSamples: 0.5,
    maximumAudioOverlapSamples: 0.25, videoSamplesPending: 3, audioSamplesPending: 2,
    fragments: 1, repairedVideoTimestamps: 0};
  overlay.resetConnection();
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream()), true);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({packaging})), true);
  assert.deepEqual(JSON.parse(element.dataset.snapshot).packaging, packaging);
  for (const invalid of [{...packaging, planes: new Float32Array(1)},
    {...packaging, maximumAudioPeak: NaN}, {...packaging, audioSamplesPending: 257}]) {
    assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({packaging: invalid})), false);
  }
  overlay.resetConnection();
  overlay.acceptBlurayStreamInfo(blurayStream());
  assert.equal(Object.hasOwn(JSON.parse(element.dataset.snapshot), "packaging"), false);
});

test("native MSE presentation does not require application-owned decoded frame transfers", () => {
  const element = new FakeElement();
  const overlay = createDebugOverlay({element, snapshot: () => playbackSnapshot({
    videoOutput: "bundled-video", audioClock: "media-element", nativeAudioCodec: "fpcm"}), ...scheduler()});
  overlay.resetConnection();
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream({decoderBackend: "media-source-h264"})), true);
  overlay.increment("videoPacketsDemuxed", 600);
  overlay.increment("videoFramesRendered", 598);
  assert.equal(overlay.finishBluraySnapshot(), true);
  assert.equal(JSON.parse(element.dataset.snapshot).counters.videoFramesTransferred, 0);
});

test("Blu-ray terminal snapshot preserves aggregate ownership and peaks until the next connection", () => {
  const element = new FakeElement();
  const clock = scheduler();
  const overlay = createDebugOverlay({
    element,
    snapshot: () => playbackSnapshot({ playbackRate: 1 }),
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });
  overlay.resetConnection();
  assert.equal(overlay.acceptBlurayStreamInfo(blurayStream()), true);
  assert.equal(overlay.acceptMediaMetrics(blurayWorkerMetrics({
    videoPacketsDemuxed: 3,
    videoChunksSubmitted: 3,
    videoFramesDecoded: 3,
    videoFramesTransferred: 2,
    videoFramesWorkerDropped: 1,
    audioFramesDecoded: 2,
    audioSamplesDecoded: 2 * 1536 * 6,
  })), true);
  for (const [name, amount] of [
    ["videoFramesReceived", 2],
    ["videoFramesRendered", 1],
    ["videoFramesMainDropped", 1],
    ["videoFramesClosed", 2],
  ]) assert.equal(overlay.increment(name, amount), true);
  for (let index = 0; index < 2; index += 1) {
    assert.equal(overlay.recordBlurayAudioFrame("scheduled", 1536, 6), true);
    assert.equal(overlay.recordBlurayAudioFrame("ended", 1536, 6), true);
  }
  assert.equal(overlay.updateBlurayState({
    decoder: "configured",
    decoderConfigSupported: true,
    decoderCanaryPassed: true,
    audioContext: "running",
  }), true);
  assert.equal(overlay.updateBlurayGauges({
    videoMainQueueSize: 2,
    audioFramesPending: 2,
    audioBufferedMilliseconds: 64,
    wsBufferedBytes: 32,
    wasmHeapBytes: 64 * 1024 * 1024,
  }), true);
  assert.equal(overlay.blurayOwnershipIsConsistent(), true);
  assert.equal(overlay.finishBluraySnapshot({
    transport: "idle",
    audioContext: "closed",
    wasmHeapBytes: 64 * 1024 * 1024,
  }), true);

  const terminalEncoded = element.dataset.snapshot;
  const terminal = parseSnapshot(element);
  assert.deepEqual(terminal.states, {
    transport: "idle",
    app: "idle",
    playback: "stopped",
    pipelineStage: "idle",
    decoder: "closed",
    decoderConfigSupported: true,
    decoderCanaryPassed: true,
    audioContext: "closed",
  });
  for (const [name, current] of Object.entries(terminal.gauges)) {
    assert.equal(current, name === "wasmHeapBytes" ? 64 * 1024 * 1024 : 0);
  }
  assert.equal(terminal.peaks.videoDecodeQueueSize, 4);
  assert.equal(terminal.peaks.videoMainQueueSize, 2);
  overlay.setVisible(true);
  overlay.stop();
  assert.equal(element.dataset.snapshot, terminalEncoded,
    "hiding or stopping the overlay must not erase terminal evidence");

  assert.equal(overlay.increment("videoFramesClosed"), true);
  assert.equal(overlay.blurayOwnershipIsConsistent(), false,
    "an extra close is observable as an ownership-equation failure");
  overlay.resetConnection();
  assert.equal(element.dataset.snapshot, undefined,
    "only starting the next connection clears the previous aggregate snapshot");
});

test("invalid configuration cannot create an unbounded refresh loop", () => {
  const element = new FakeElement();
  const clock = scheduler();
  assert.throws(() => createDebugOverlay({
    element,
    snapshot: () => ({}),
    intervalMS: 249,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  }), /configuration is invalid/);
});

function dvdMetrics({ audioCodec = "mp1", videoCodec = "mpeg2video", sampleRate = 48000, ...overrides } = {}) {
  return {
    videoFramesDecoded: 10, audioFramesDecoded: 20, trickVideoFramesDropped: 0,
    streamInfo: {
      container: "dvd-video",
      video: { codec: videoCodec, decoder: "ffmpeg-wasm", width: 720, height: 480,
        bitRate: 8_000_000, pixelFormat: "yuv420p", frameRate: 24000 / 1001 },
      audio: { codec: audioCodec, decoder: "ffmpeg-wasm", channels: 2,
        sampleRate, bitRate: 192_000, outputFormat: "f32-planar" },
    },
    ...overrides,
  };
}

test("DVD diagnostics admit every decoded DVD codec and reject unsupported metadata", () => {
  for (const videoCodec of ["mpeg1video", "mpeg2video"]) {
    for (const audioCodec of ["pcm_dvd", "ac3", "mp1", "mp2", "dts"]) {
      const overlay = createDebugOverlay({element:new FakeElement(),snapshot:playbackSnapshot,...scheduler()});
      assert.equal(overlay.acceptMediaMetrics(dvdMetrics({videoCodec,audioCodec,sampleRate:96000})),true);
    }
  }
  const element=new FakeElement();
  const overlay=createDebugOverlay({element,snapshot:playbackSnapshot,...scheduler()});
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics()),true);
  overlay.setVisible(true);
  assert.match(element.textContent,/audio=MPEG Layer I/);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({audioCodec:"aac"})),false);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({sampleRate:44100})),false);
});

test("source timestamps and elapsed presentation time prevent stalled polling from inflating rates", () => {
  let nowMS=0;
  const element=new FakeElement();
  const overlay=createDebugOverlay({element,snapshot:()=>playbackSnapshot({playbackRate:1}),
    nowFn:()=>nowMS,...scheduler()});
  const transport = (bytes, sampledAtMS) => ({ wsBytesSent:0,wsBytesReceived:bytes,
    scsiExecSent:10,scsiResultsReceived:10,transportErrors:0,dataInBytes:bytes,wsBufferedBytes:0,sampledAtMS });
  overlay.acceptTransportMetrics(transport(0,0));
  overlay.acceptMediaMetrics(dvdMetrics({sampledAtMS:0}));
  overlay.setVisible(true);
  nowMS=1000;
  overlay.acceptTransportMetrics(transport(1024,1000));
  overlay.acceptMediaMetrics(dvdMetrics({sampledAtMS:1000,videoFramesDecoded:34,audioFramesDecoded:50}));
  overlay.increment("videoRendered",24);
  overlay.render();
  assert.match(element.textContent,/target=23\.98 decode=24\.0 present=24\.0 fps/);
  assert.match(element.textContent,/disc-read=1\.0 KiB\/s/);
  assert.match(element.textContent,/bottleneck=none/);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({sampledAtMS:999,videoFramesDecoded:35,audioFramesDecoded:51})),false);
});

test("F3 shows client compressed buffering and bounded resize decisions without retaining payloads", () => {
  const element = new FakeElement();
  const overlay = createDebugOverlay({ element, snapshot: playbackSnapshot, ...scheduler() });
  const buffering = {
    enabled: true, targetSeconds: 1.25, targetBytes: 1280 * 1024, maximumBytes: 8 * 1024 * 1024,
    bufferedBytes: 1024 * 1024, pendingBytes: 120 * 1024, byteRate: 1024 * 1024,
    resizeEvents: [{ sequence: 2, atMS: 1500, reason: "read-stall",
      previousBytes: 768 * 1024, targetBytes: 1280 * 1024,
      previousSeconds: 0.75, targetSeconds: 1.25 }],
  };
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({ buffering })), true);
  overlay.setVisible(true);
  assert.match(element.textContent, /buffer client adaptive compressed=1\.0 MiB/);
  assert.match(element.textContent, /target=1\.25s.*cap=8\.0 MiB/);
  assert.match(element.textContent, /resize #2 @1\.5s read-stall: 0\.75→1\.25s/);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({ buffering: {
    ...buffering, bufferedBytes: buffering.maximumBytes,
  } })), false);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({ buffering: {
    ...buffering, resizeEvents: [{ ...buffering.resizeEvents[0], reason: "untrusted data" }],
  } })), false);
  assert.equal(overlay.acceptMediaMetrics(dvdMetrics({ buffering: {
    ...buffering, resizeEvents: Array(5).fill(buffering.resizeEvents[0]),
  } })), false);
});

test("F3 reports bounded iOS fullscreen readiness and the actual exception category", () => {
  const element = new FakeElement();
  const overlay = createDebugOverlay({ element, snapshot: () => playbackSnapshot({ fullscreen: {
    path: "ios-video", phase: "failed", readyState: 4, videoWidth: 720, videoHeight: 480,
    supportsFullscreen: true, lastError: "InvalidStateError",
    captureMode: "manual", directFrames: 24, copiedFrames: 2,
  } }), ...scheduler() });
  overlay.setVisible(true);
  assert.match(element.textContent,
    /full   iOS video=failed readyState=4\/4 size=720×480 supported=true error=InvalidStateError/);
  assert.match(element.textContent, /capture manual direct=24 canvasCopies=2/);
});


test("frame counters update immediately while JSON exports are batched", () => {
  let nowMS = 0;
  const element = new FakeElement();
  const overlay = createDebugOverlay({ element, snapshot: playbackSnapshot,
    nowFn: () => nowMS, snapshotIntervalMS: 1000, ...scheduler() });
  assert(overlay.acceptBlurayStreamInfo(blurayStream()));
  const initial = element.dataset.snapshot;
  for (let index = 0; index < 100; index++) overlay.increment("videoFramesReceived");
  assert.equal(element.dataset.snapshot, initial);
  nowMS = 1000;
  overlay.increment("videoFramesReceived");
  assert.equal(parseSnapshot(element).counters.videoFramesReceived, 101);
  overlay.increment("videoFramesReceived");
  overlay.render();
  assert.equal(parseSnapshot(element).counters.videoFramesReceived, 102);
  assert(overlay.updateBlurayState({ playback: "failed" }));
  assert.equal(parseSnapshot(element).states.playback, "failed");
  overlay.finishBluraySnapshot({ transport: "closed" });
  assert.equal(parseSnapshot(element).states.transport, "closed");
  overlay.resetBlurayStreamInfo();
  assert.equal(element.dataset.snapshot, undefined);
  overlay.acceptBlurayStreamInfo(blurayStream());
  assert.equal(parseSnapshot(element).counters.videoFramesReceived, 102);
});
