import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";

import { V1 } from "../web/scsi-protocol.js";
import {

  MailboxLayout,
  MailboxState,
  attachMailbox,
  createMailbox,
} from "../web/scsi-mailbox.js";

// Worker failures carry the bounded internal diagnostic as `detail`.
function withoutDetail({detail, ...rest}) {
  assert.equal(typeof detail, "string");
  return rest;
}

const binding = Object.freeze({
  transportIncarnation: 0xdecafbad,
  sessionEpoch: 9n,
  mediaGeneration: Uint8Array.from({ length: 16 }, (_, index) => index + 1),
});
const fakeDVDPlayerAdapterURL = new URL("./fake_dvd_player_adapter.mjs", import.meta.url).href;
const fakeDVDPlayerModuleURL = new URL("./fake_dvd_player_module.mjs", import.meta.url).href;
const productionDVDPlayerAdapterURL = new URL("../web/dvd-player.js", import.meta.url).href;
const fakeBlurayProbeAdapterURL = new URL("./fake_bluray_probe_adapter.mjs", import.meta.url).href;
const fakeBlurayProbeModuleURL = new URL("./fake_bluray_probe_module.mjs", import.meta.url).href;
const fakeBlurayPlayerAdapterURL = new URL("./fake_bluray_player_adapter.mjs", import.meta.url).href;
const fakeBlurayPlayerModuleURL = new URL("./fake_bluray_player_module.mjs", import.meta.url).href;
const productionFFmpegH264DecoderAdapterURL = new URL(
  "../web/ffmpeg-h264-decoder.js",
  import.meta.url,
).href;
const fakeFFmpegH264DecoderModuleURL = new URL(
  "./fake_ffmpeg_h264_decoder_module.mjs",
  import.meta.url,
).href;
const productionFFmpegVideoDecoderAdapterURL = new URL(
  "../web/ffmpeg-video-decoder.js",
  import.meta.url,
).href;
const fakeFFmpegVideoDecoderModuleURL = new URL(
  "./fake_ffmpeg_video_decoder_module.mjs",
  import.meta.url,
).href;
const blurayFixture = await readFile(new URL(
  "../../../build/wasm/fixtures/bluray-minimal.iso",
  import.meta.url,
));

function completion(claim, data) {
  return {
    outcome: V1.outcomeIOCTLCompleted,
    policyCode: 0,
    transportCode: 0,
    scsiStatus: 0,
    maskedStatus: 0,
    messageStatus: 0,
    hostStatus: 0,
    driverStatus: 0,
    residual: 0,
    durationMS: 1,
    sgInfo: 0,
    requestedTransferLength: claim.command.transferLength,
    clientReadEpoch: claim.command.clientReadEpoch,
    osErrno: 0,
    sgTimeoutMS: claim.command.timeoutMS,
    sense: new Uint8Array(0),
    data,
  };
}

function responseFor(claim) {
  const cdb = claim.command.cdb;
  switch (cdb[0]) {
    case 0x12: {
      const data = new Uint8Array(36);
      data[0] = 5;
      data[4] = 31;
      return data;
    }
    case 0x00:
      return new Uint8Array(0);
    case 0x46: {
      assert.equal(claim.command.transferLength, 8);
      const data = new Uint8Array(8);
      new DataView(data.buffer).setUint32(0, 4);
      new DataView(data.buffer).setUint16(6, 0x10);
      return data;
    }
    case 0x25: {
      const data = new Uint8Array(8);
      new DataView(data.buffer).setUint32(0, 255);
      new DataView(data.buffer).setUint32(4, 2048);
      return data;
    }
    case 0xad: {
      assert.deepEqual(cdb, Uint8Array.of(0xad, 0, 0, 0, 0, 0, 0, 1, 0, 8, 0, 0));
      const data = new Uint8Array(8);
      new DataView(data.buffer).setUint16(0, 6);
      return data;
    }
    case 0x28: {
      const blocks = new DataView(cdb.buffer, cdb.byteOffset, cdb.byteLength).getUint16(7);
      assert.equal(claim.command.transferLength, blocks * 2048);
      return Uint8Array.from({ length: blocks * 2048 }, (_, index) => index & 0xff);
    }
    default:
      throw new Error(`unexpected opcode ${cdb[0]}`);
  }
}

function blurayResponseFor(claim) {
  const cdb = claim.command.cdb;
  if (cdb[0] === 0x46) {
    const data = responseFor(claim);
    new DataView(data.buffer, data.byteOffset, data.byteLength).setUint16(6, 0x40);
    return data;
  }
  if (cdb[0] === 0x25) {
    const data = responseFor(claim);
    new DataView(data.buffer, data.byteOffset, data.byteLength)
      .setUint32(0, blurayFixture.byteLength / 2048 - 1);
    return data;
  }
  if (cdb[0] === 0x28) {
    const view = new DataView(cdb.buffer, cdb.byteOffset, cdb.byteLength);
    const lba = view.getUint32(2);
    const blocks = view.getUint16(7);
    const start = lba * 2048;
    const end = start + blocks * 2048;
    assert.equal(claim.command.transferLength, blocks * 2048);
    assert(end <= blurayFixture.byteLength);
    return Uint8Array.from(blurayFixture.subarray(start, end));
  }
  return responseFor(claim);
}

function spawnMedia(options = {}) {
  const worker = new Worker(new URL("./media_worker_harness.mjs", import.meta.url), {
    workerData: options,
  });
  const messages = [];
  worker.on("message", message => messages.push(message));
  return { worker, messages };
}

function spawnDVD(scenario = "normal", adapterURL = fakeDVDPlayerAdapterURL, options = {}) {
  return spawnMedia({
    dvdPlayerAdapterURL: adapterURL,
    dvdPlayerModuleURL: fakeDVDPlayerModuleURL,
    dvdFixtureScenario: scenario,
    disableVideoFrameConstruction: true,
    ...options,
  });
}

function spawnBluray({
  fakeScenario = "",
  playerScenario = "",
  frameGeometry = "",
  decoderBehavior = "",
  captureConsoleErrors = false,
  observeFailureCleanup = false,
  ffmpegFallback = false,
  ffmpegVideoFallback = false,
  forceFFmpegH264Fallback = false,
  disableVideoFrameConstruction = false,
  enableReadWorker = false,
} = {}) {
  const options = fakeScenario !== "" ? {
    blurayProbeAdapterURL: fakeBlurayProbeAdapterURL,
    blurayProbeModuleURL: fakeBlurayProbeModuleURL,
    blurayProbeScenario: fakeScenario,
    blurayPlayerAdapterURL: fakeBlurayPlayerAdapterURL,
    blurayPlayerModuleURL: fakeBlurayPlayerModuleURL,
  } : {};
  if (playerScenario !== "") options.blurayPlayerScenario = playerScenario;
  if (frameGeometry !== "") options.blurayFrameGeometry = frameGeometry;
  if (decoderBehavior !== "") options.blurayDecoderBehavior = decoderBehavior;
  if (captureConsoleErrors) options.captureConsoleErrors = true;
  if (observeFailureCleanup) options.observeFailureCleanup = true;
  if (ffmpegFallback || forceFFmpegH264Fallback) {
    options.ffmpegH264DecoderAdapterURL = productionFFmpegH264DecoderAdapterURL;
    options.ffmpegH264DecoderModuleURL = fakeFFmpegH264DecoderModuleURL;
  }
  if (ffmpegVideoFallback) {
    options.ffmpegVideoDecoderAdapterURL = productionFFmpegVideoDecoderAdapterURL;
    options.ffmpegVideoDecoderModuleURL = fakeFFmpegVideoDecoderModuleURL;
  }
  if (forceFFmpegH264Fallback) options.forceFFmpegH264Fallback = true;
  if (disableVideoFrameConstruction) options.disableVideoFrameConstruction = true;
  return spawnMedia({ ...options, enableReadWorker });
}

function waitFor(worker, predicate, timeoutMS = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("media Worker test timed out"));
    }, timeoutMS);
    function cleanup() {
      clearTimeout(timer);
      worker.off("message", receive);
      worker.off("error", rejectWithCleanup);
    }
    function rejectWithCleanup(error) {
      cleanup();
      reject(error);
    }
    function receive(message) {
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    }
    worker.on("message", receive);
    worker.on("error", rejectWithCleanup);
  });
}

async function waitForObserved(messages, predicate, timeoutMS = 3000) {
  const deadline = Date.now() + timeoutMS;
  while (Date.now() < deadline) {
    const value = predicate(messages);
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("media Worker observation timed out");
}

function capability(buffer, maxDataInBytes = 128 * 1024) {
  return {
    type: "mailbox-ready",
    buffer,
    ...binding,
    mediaGeneration: Uint8Array.from(binding.mediaGeneration),
    maxDataInBytes,
    maxTimeoutMS: 60000,
  };
}

function containsBinary(value, seen = new Set()) {
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some(child => containsBinary(child, seen));
}

function binaryLengths(value, lengths = [], seen = new Set()) {
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
    lengths.push(value.byteLength);
    return lengths;
  }
  if (ArrayBuffer.isView(value)) {
    lengths.push(value.byteLength);
    return lengths;
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return lengths;
  seen.add(value);
  for (const child of Object.values(value)) binaryLengths(child, lengths, seen);
  return lengths;
}

function serveMailbox(transport, channel, observed = {}, responder = responseFor) {
  let requestID = 1n;
  channel.port2.on("message", message => {
    try {
      if (message.type === "mailbox-abandon") {
        observed.abandoned = true;
        transport.abandon();
        return;
      }
      assert.equal(message.type, "mailbox-kick");
      const claim = transport.claimRequest(message.publication);
      assert(claim);
      observed.opcodes ??= [];
      observed.opcodes.push(claim.command.cdb[0]);
      if (claim.command.cdb[0] === 0x28) {
        observed.readBlockCounts ??= [];
        observed.readBlockCounts.push(new DataView(
          claim.command.cdb.buffer,
          claim.command.cdb.byteOffset,
          claim.command.cdb.byteLength,
        ).getUint16(7));
      }
      const bound = transport.bindRequest(claim, {
        requestID: requestID++,
        sessionEpoch: binding.sessionEpoch,
        mediaGeneration: binding.mediaGeneration,
      });
      const data = responder(claim);
      assert(transport.publishResult(bound, completion(claim, data)));
      channel.port2.postMessage({ type: "mailbox-response-ready" });
      data.fill(0);
    } catch (error) {
      observed.error = error;
      transport.abandon();
    }
  });
}

async function startDVDScenario(
  scenario = "normal",
  responder = responseFor,
  adapterURL = fakeDVDPlayerAdapterURL,
  paused = false,
  maxDataInBytes = 128 * 1024,
  options = {},
) {
  const created = createMailbox(binding);
  const transport = attachMailbox(created.buffer, binding);
  const channel = new MessageChannel();
  const observed = {};
  serveMailbox(transport, channel, observed, responder);
  const spawned = spawnDVD(scenario, adapterURL, options);
  await waitFor(spawned.worker, message => message.type === "media-worker-ready");
  spawned.worker.postMessage({ type: "attach-transport", port: channel.port1 }, [channel.port1]);
  channel.port2.postMessage(capability(created.buffer, maxDataInBytes));
  spawned.worker.postMessage({
    type: "arm-dvd-playback",
    videoQueueDepth: options.videoQueueDepth ?? 2,
    ...binding,
    mediaGeneration: Uint8Array.from(binding.mediaGeneration),
    title: 1,
    paused,
  });
  return { ...spawned, created, transport, channel, observed };
}

async function startBlurayScenario({
  fakeScenario = "",
  playerScenario = "",
  frameGeometry = "",
  decoderBehavior = "",
  captureConsoleErrors = false,
  observeFailureCleanup = false,
  ffmpegFallback = false,
  ffmpegVideoFallback = false,
  forceFFmpegH264Fallback = false,
  disableVideoFrameConstruction = false,
  enableReadWorker = false,
  paused = false,
  bundledOutput = false,
  videoDecoderPreference = undefined,
  title = 1,
  preferMainTitle = undefined,
} = {}) {
  const created = createMailbox(binding);
  const transport = attachMailbox(created.buffer, binding);
  const channel = new MessageChannel();
  const observed = {};
  serveMailbox(transport, channel, observed, blurayResponseFor);
  const spawned = spawnBluray({
    fakeScenario,
    playerScenario,
    frameGeometry,
    decoderBehavior,
    captureConsoleErrors,
    observeFailureCleanup,
    ffmpegFallback,
    ffmpegVideoFallback,
    forceFFmpegH264Fallback,
    disableVideoFrameConstruction,
    enableReadWorker,
  });
  await waitFor(spawned.worker, message => message.type === "media-worker-ready");
  spawned.worker.postMessage({ type: "attach-transport", port: channel.port1 }, [channel.port1]);
  channel.port2.postMessage(capability(created.buffer));
  spawned.worker.postMessage({
    type: "arm-dvd-playback",
    ...binding,
    mediaGeneration: Uint8Array.from(binding.mediaGeneration),
    title,
    paused,
    ...(preferMainTitle === undefined ? {} : { preferMainTitle }),
    ...(videoDecoderPreference === undefined ? {} : { videoDecoderPreference }),
    ...(bundledOutput ? {bundledOutput: true} : {}),
  });
  return { ...spawned, created, transport, channel, observed };
}

test("bundled disc output packages both tracks without constructing a video decoder", async () => {
  const value = await startBlurayScenario({fakeScenario: "clear", bundledOutput: true});
  try {
    const probe = await waitFor(value.worker, m => m.type === "bundled-playback-probe");
    assert.equal(probe.codec, "avc1.640029");
    assert.deepEqual(probe.audioFormat, {sampleRate: 48000, channels: 6, channelLayoutMask: 0x60f});
    assert.equal(probe.playbackEpoch, 1);
    value.worker.postMessage({type: "bundled-playback-config", audio: "fpcm", videoCodec: probe.codec});
    const done = waitFor(value.worker, m => m.type === "dvd-playback-complete");
    await done;
    const segments = value.messages.filter(m => m.type === "bundled-video-segment");
    assert.equal(segments.length, 2);
    assert.equal(segments[0].initialization, true);
    assert.equal(segments[1].initialization, false);
    assert.ok(segments.every(m => m.data instanceof ArrayBuffer && m.data.byteLength <= 8 * 1024 * 1024));
    assert.ok(segments.every(m => m.playbackEpoch === 1 && m.mimeType === 'video/mp4; codecs="avc1.640029,fpcm"'));
    assert.equal(value.messages.some(m => m.type.startsWith("fixture-webcodecs-")), false);
    assert.equal(value.messages.some(m => ["dvd-audio-frame", "bluray-video-frame"].includes(m.type)), false);
    const info = value.messages.find(m => m.type === "bluray-stream-info");
    assert.equal(info.stream.decoderBackend, "media-source-h264");
    value.worker.postMessage({type: "bundled-playback-buffer-health", playbackEpoch: 1, audioHeadroomSeconds: 0.05});
    await new Promise(resolve => setTimeout(resolve, 1050));
    const resized = waitFor(value.worker, m => m.type === "playback-buffer-resized" && m.decision.reason === "low-audio");
    value.worker.postMessage({type: "bundled-playback-buffer-health", playbackEpoch: 1, audioHeadroomSeconds: 0.05});
    const decision = (await resized).decision;
    assert.ok(decision.targetSeconds > decision.previousSeconds, "native headroom grows the compressed reservoir");
  } finally { value.channel.port2.close(); await value.worker.terminate(); }
});

test("unsupported bundled output negotiates the existing frame player", async () => {
  const value = await startBlurayScenario({fakeScenario: "clear", bundledOutput: true, paused: true});
  try {
    await waitFor(value.worker, m => m.type === "bundled-playback-probe");
    value.worker.postMessage({type: "bundled-playback-config", audio: "frames"});
    await waitFor(value.worker, m => m.type === "dvd-playback-started");
    assert.ok(value.messages.some(m => m.type === "fixture-webcodecs-configure"));
    assert.equal(value.messages.some(m => m.type === "bundled-video-segment"), false);
  } finally { value.channel.port2.close(); await value.worker.terminate(); }
});

test("96 kHz source audio negotiates frames and preserves the primed prefix", async () => {
  const value = await startBlurayScenario({fakeScenario: "clear", playerScenario: "audio-96k", bundledOutput: true});
  try {
    const probe = await waitFor(value.worker, m => m.type === "bundled-playback-probe");
    assert.equal(probe.audioFormat.sampleRate, 96000);
    value.worker.postMessage({type: "bundled-playback-config", audio: "frames"});
    const info = await waitForObserved(value.messages, messages => messages.find(m => m.type === "bluray-stream-info"));
    assert.equal(info.stream.audioSampleRate, 96000);
    assert.equal(info.stream.decoderBackend, "webcodecs-h264");
    assert.ok(value.messages.some(m => m.type === "fixture-webcodecs-submission" && m.chunkType === "key"));
    assert.equal(value.messages.some(m => m.type === "bundled-video-segment"), false);
  } finally { value.channel.port2.close(); await value.worker.terminate(); }
});

test("bundled title changes renegotiate audio and can return to frame playback", async () => {
  const value = await startBlurayScenario({fakeScenario: "clear", playerScenario: "second-title-96k", bundledOutput: true,
    preferMainTitle: false});
  try {
    const first = await waitFor(value.worker, m => m.type === "bundled-playback-probe");
    value.worker.postMessage({type: "bundled-playback-config", audio: "fpcm", videoCodec: first.codec});
    await waitFor(value.worker, m => m.type === "dvd-playback-complete");
    const nextProbe = waitFor(value.worker, m => m.type === "bundled-playback-probe" && m.playbackEpoch === 2);
    value.worker.postMessage({type: "dvd-playback-select-title", title: 2});
    const second = await nextProbe;
    assert.equal(second.audioFormat.sampleRate, 96000);
    value.worker.postMessage({type: "bundled-playback-config", audio: "frames"});
    const info = await waitForObserved(value.messages, messages => messages.find(m => m.type === "bluray-stream-info" && m.stream.audioSampleRate === 96000));
    assert.equal(info.stream.decoderBackend, "webcodecs-h264");
    assert.ok(value.messages.some(m => m.type === "dvd-playback-reset" && m.reason === "title"));
    assert.equal(value.messages.filter(m => m.type === "dvd-playback-started").length, 1);
    assert.equal(value.messages.some(m => m.type === "dvd-playback-failure"), false);
  } finally { value.channel.port2.close(); await value.worker.terminate(); }
});

test("source audio negotiation bounds missing audio by count, bytes, and pump calls", async t => {
  for (const playerScenario of ["bundle-prime-count", "bundle-prime-bytes", "bundle-prime-yields"]) {
    await t.test(playerScenario, async () => {
      const value = await startBlurayScenario({fakeScenario: "clear", playerScenario, bundledOutput: true, paused: true});
      try {
        const probe = await waitFor(value.worker, m => m.type === "bundled-playback-probe");
        assert.equal(probe.audioFormat, null);
        assert.ok(value.messages.some(m => m.type === "fixture-bluray-seek" && m.requestedSeconds === 0));
        value.worker.postMessage({type: "bundled-playback-config", audio: "frames"});
        await waitFor(value.worker, m => m.type === "dvd-playback-started");
        assert.equal(value.messages.some(m => m.type === "bundled-video-segment"), false);
      } finally { value.channel.port2.close(); await value.worker.terminate(); }
    });
  }
});

test("media Worker waits for main arm, probes through the mailbox, and exposes no sector bytes", async () => {
  const created = createMailbox(binding);
  const transport = attachMailbox(created.buffer, binding);
  const channel = new MessageChannel();
  const { worker, messages } = spawnMedia();
  const exit = new Promise(resolve => worker.once("exit", resolve));
  let requestID = 1n;
  const opcodes = [];
  let portFailure;
  channel.port2.on("message", message => {
    try {
      if (message.type === "mailbox-abandon") return;
      assert.equal(message.type, "mailbox-kick");
      const claim = transport.claimRequest(message.publication);
      assert(claim);
      opcodes.push(claim.command.cdb[0]);
      const bound = transport.bindRequest(claim, {
        requestID: requestID++,
        sessionEpoch: binding.sessionEpoch,
        mediaGeneration: binding.mediaGeneration,
      });
      const data = responseFor(claim);
      assert(transport.publishResult(bound, completion(claim, data)));
      data.fill(0);
    } catch (error) {
      portFailure = error;
      transport.abandon();
    }
  });

  try {
    await waitFor(worker, message => message.type === "media-worker-ready");
    worker.postMessage({ type: "attach-transport", port: channel.port1 }, [channel.port1]);
    channel.port2.postMessage(capability(created.buffer));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(opcodes, [], "mailbox-ready alone must not let Worker A block");

    worker.postMessage({
      type: "arm-sector-proof",
      ...binding,
      mediaGeneration: Uint8Array.from(binding.mediaGeneration),
    });
    const complete = await waitFor(worker, message => message.type === "sector-proof-complete");
    if (portFailure) throw portFailure;
    assert.deepEqual(opcodes, [0x12, 0x00, 0x46, 0x25, 0x28]);
    assert.deepEqual(complete, {
      type: "sector-proof-complete",
      byteLength: 2048,
      lastLba: 255,
      logicalBlockSize: 2048,
      currentProfile: 0x10,
      transportIncarnation: binding.transportIncarnation,
      sessionEpoch: binding.sessionEpoch.toString(),
    });
    assert.equal(containsBinary(complete), false);
    assert.equal(transport.state, MailboxState.free);
    const mailboxBytes = new Uint8Array(created.buffer);
    assert(mailboxBytes.subarray(MailboxLayout.bytes.cdb).every(byte => byte === 0));
    assert(messages.filter(message => message.type === "sector-proof-progress").every(message => !containsBinary(message)));

    created.abandon();
    worker.postMessage({ type: "cancel" });
    await waitFor(worker, message => message.type === "media-worker-stopped");
    assert.equal(await exit, 0);
  } finally {
    channel.port2.close();
    if (worker.threadId !== -1) await worker.terminate();
  }
});

test("duplicate capability and missing cross-origin isolation fail terminally", async () => {
  for (const scenario of ["duplicate", "isolation"]) {
    const created = createMailbox(binding);
    const channel = new MessageChannel();
    const { worker } = spawnMedia({ crossOriginIsolated: scenario !== "isolation" });
    const abandoned = new Promise(resolve => {
      channel.port2.on("message", message => {
        if (message.type === "mailbox-abandon") {
          created.abandon();
          resolve();
        }
      });
    });
    try {
      await waitFor(worker, message => message.type === "media-worker-ready");
      worker.postMessage({ type: "attach-transport", port: channel.port1 }, [channel.port1]);
      channel.port2.postMessage(capability(created.buffer));
      if (scenario === "duplicate") channel.port2.postMessage(capability(created.buffer));
      else {
        worker.postMessage({
          type: "arm-sector-proof",
          ...binding,
          mediaGeneration: Uint8Array.from(binding.mediaGeneration),
        });
      }
      const failure = await waitFor(worker, message => message.type === "sector-proof-failure");
      assert.equal(failure.type, "sector-proof-failure");
      assert.equal(containsBinary(failure), false);
      await abandoned;
      assert.equal(new Int32Array(created.buffer)[MailboxLayout.control.state], MailboxState.abandoned);
      worker.postMessage({ type: "cancel" });
    } finally {
      channel.port2.close();
      await worker.terminate();
    }
  }
});

test("clear-DVD Worker matches the production adapter contract and exposes only decoded frames", async () => {
  const scenario = await startDVDScenario(
    "normal",
    responseFor,
    productionDVDPlayerAdapterURL,
  );
  const exit = new Promise(resolve => scenario.worker.once("exit", resolve));
  try {
    const complete = await waitFor(scenario.worker, message => message.type === "dvd-playback-complete");
    assert.equal(complete.type, "dvd-playback-complete");
    if (scenario.observed.error) throw scenario.observed.error;
    assert.deepEqual(scenario.observed.opcodes, [0x12, 0x00, 0x46, 0x25, 0xad, 0x28]);
    assert.deepEqual(scenario.observed.readBlockCounts, [64]);

    const started = scenario.messages.find(message => message.type === "dvd-playback-started");
    assert.deepEqual(started, {
      type: "dvd-playback-started",
      title: 1,
      titleCount: 2,
      durationSeconds: 120,
      positionSeconds: 0,
      seekable: true,
      state: "playing",
      playbackRate: 1,
      playbackEpoch: 1,
    });
    assert(scenario.messages.some(message => message.type === "fixture-native-closed"));
    const videoFrames = scenario.messages.filter(message => message.type === "dvd-video-frame");
    assert.equal(videoFrames.length, 2);
    const video = videoFrames[0];
    assert(videoFrames.every(frame => frame.playbackEpoch === 1));
    assert(video.rgba instanceof ArrayBuffer);
    assert.equal(video.rgba.byteLength, 16);
    assert.deepEqual(video.sampleAspectRatio, { numerator: 8, denominator: 9 });
    assert.equal(video.ptsSeconds, 0, "AV_NOPTS should be synthesized at the stream origin");
    assert(Math.abs(videoFrames[1].ptsSeconds - 3003 / 90000) < 1e-9,
      "later AV_NOPTS frames should advance by the prior stream duration");
    assert.deepEqual([...new Uint8Array(video.rgba).subarray(0, 4)], [0, 0, 0, 255]);
    const audio = scenario.messages.find(message => message.type === "dvd-audio-frame");
    assert.equal(audio.playbackEpoch, 1);
    assert.equal(audio.channels, 1);
    assert.equal(audio.sampleRate, 48000);
    assert.equal(audio.sampleCount, 1536);
    assert(audio.planes[0] instanceof ArrayBuffer);
    assert.equal(audio.planes[0].byteLength, 1536 * 4);

    const outputLengths = binaryLengths(scenario.messages);
    assert(!outputLengths.includes(2048), "a requested sector must never reach the main thread");
    assert(!outputLengths.includes(64 * 2048), "a read-ahead window must never reach the main thread");
    assert(scenario.messages
      .filter(message => message.type === "dvd-playback-progress")
      .every(message => !containsBinary(message)));
    assert.equal(scenario.transport.state, MailboxState.free);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
    assert.equal(scenario.transport.state, MailboxState.abandoned);
    assert.equal(await exit, 0);
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear-DVD playback respects drive caps smaller than its preferred read-ahead window", async t => {
  for (const maximum of [8 * 1024, 120 * 1024]) {
    await t.test(`${maximum} bytes`, async () => {
      const scenario = await startDVDScenario(
        "normal", responseFor, productionDVDPlayerAdapterURL, false, maximum,
      );
      try {
        await waitFor(scenario.worker, message => message.type === "dvd-playback-complete");
        if (scenario.observed.error) throw scenario.observed.error;
        assert(scenario.messages.some(message => message.type === "dvd-video-frame"));
        assert(scenario.messages.some(message => message.type === "dvd-audio-frame"));
        assert(scenario.observed.readBlockCounts.length > 0);
        assert(scenario.observed.readBlockCounts.every(blocks => blocks * 2048 <= maximum));
        const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
        scenario.worker.postMessage({ type: "cancel" });
        await stopped;
      } finally {
        scenario.channel.port2.close();
        if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
      }
    });
  }
});

test("clear-DVD Worker can open metadata paused before emitting decoded output", async () => {
  const scenario = await startDVDScenario(
    "video-credit",
    responseFor,
    fakeDVDPlayerAdapterURL,
    true,
  );
  try {
    const started = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-started",
    );
    assert.equal(started.state, "paused");
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(scenario.messages.some(message => message.type === "dvd-video-frame"), false);
    assert.equal(scenario.messages.some(message => message.type === "dvd-audio-frame"), false);

    scenario.worker.postMessage({ type: "dvd-playback-resume" });
    const resumed = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-state" && message.state === "playing",
    );
    assert.equal(resumed.playbackEpoch, 1);
    await waitFor(scenario.worker, message => message.type === "dvd-video-frame");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear-DVD Worker normalizes an unknown sample aspect ratio to square pixels", async () => {
  const scenario = await startDVDScenario("unknown-sar");
  try {
    const video = await waitFor(
      scenario.worker,
      message => message.type === "dvd-video-frame",
    );
    assert.deepEqual(video.sampleAspectRatio, { numerator: 1, denominator: 1 });
    assert.equal(video.rgba.byteLength, 16);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("decoded-frame credits strictly cap Worker output until the main thread consumes it", async t => {
  for (const spec of [
    { scenario: "video-credit", type: "dvd-video-frame", limit: 2, kind: "video" },
    { scenario: "audio-credit", type: "dvd-audio-frame", limit: 32, kind: "audio" },
  ]) {
    await t.test(spec.kind, async () => {
      const value = await startDVDScenario(spec.scenario);
      try {
        await waitFor(value.worker, () => value.messages.filter(message => message.type === spec.type).length === spec.limit);
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(value.messages.filter(message => message.type === spec.type).length, spec.limit);
        assert.equal(value.messages.some(message => message.type === "dvd-playback-complete"), false);
        if (spec.kind === "video") {
          assert(value.messages
            .filter(message => message.type === spec.type)
            .every(message => message.sampleAspectRatio.numerator === 32 &&
              message.sampleAspectRatio.denominator === 27));
        }

        value.worker.postMessage({
          type: "dvd-playback-credit",
          kind: spec.kind,
          count: 1,
          playbackEpoch: 1,
        });
        await waitFor(value.worker, message => message.type === "dvd-playback-complete");
        assert.equal(value.messages.filter(message => message.type === spec.type).length, spec.limit + 1);
        if (value.observed.error) throw value.observed.error;

        const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
        value.worker.postMessage({ type: "cancel" });
        await stopped;
        assert.equal(value.observed.abandoned, true);
      } finally {
        value.channel.port2.close();
        if (value.worker.threadId !== -1) await value.worker.terminate();
      }
    });
  }
});

test("16x trick play validates every video frame, emits at most 30 wall-fps, and reports drops", async () => {
  const value = await startDVDScenario(
    "trick-video",
    responseFor,
    fakeDVDPlayerAdapterURL,
    true,
  );
  try {
    await waitFor(value.worker, message => message.type === "dvd-playback-started");
    value.worker.postMessage({ type: "dvd-playback-rate", playbackRate: 16 });
    const rate = await waitFor(value.worker, message =>
      message.type === "dvd-playback-state" && message.playbackRate === 16);
    assert.equal(rate.state, "paused");

    value.worker.postMessage({ type: "dvd-playback-resume" });
    await waitFor(value.worker, message =>
      message.type === "dvd-playback-state" && message.state === "playing" &&
      message.playbackRate === 16);
    await waitFor(value.worker, () =>
      value.messages.filter(message => message.type === "dvd-video-frame").length === 2);
    await new Promise(resolve => setTimeout(resolve, 40));

    const frames = value.messages.filter(message => message.type === "dvd-video-frame");
    assert.equal(frames.length, 2, "two video credits remain the hard output bound");
    assert(frames.every(frame => frame.playbackRate === 16));
    assert(frames[1].ptsSeconds - frames[0].ptsSeconds + Number.EPSILON >= 16 / 30,
      "source PTS thinning must cap rendered output to 30 frames per wall second");

    value.worker.postMessage({ type: "debug-snapshot" });
    const metrics = await waitFor(value.worker, message => message.type === "debug-metrics");
    assert.equal(metrics.source, "media");
    assert(metrics.metrics.videoFramesDecoded > frames.length);
    assert(metrics.metrics.trickVideoFramesDropped > 0);
    assert.equal(metrics.metrics.audioFramesDecoded, 0);
    assert.deepEqual(metrics.metrics.streamInfo, {
      container: "dvd-video",
      video: {
        codec: "mpeg2video", decoder: "ffmpeg-wasm", pixelFormat: "yuv420p",
        width: 2, height: 2, bitRate: 6_000_000,
        sampleAspectRatio: { numerator: 32, denominator: 27 },
        frameRate: 1 / (3003 / 90000),
      },
      audio: {
        codec: "ac3", decoder: "ffmpeg-wasm", outputFormat: "f32-planar",
        channels: 1, sampleRate: 48000, bitRate: 192_000,
      },
    });

    value.worker.postMessage({
      type: "dvd-playback-credit",
      kind: "video",
      count: 1,
      playbackEpoch: 1,
    });
    await waitFor(value.worker, () =>
      value.messages.filter(message => message.type === "dvd-video-frame").length === 3);
    const next = value.messages.filter(message => message.type === "dvd-video-frame").at(-1);
    assert(next.ptsSeconds - frames[1].ptsSeconds + Number.EPSILON >= 16 / 30);
    assert.equal(value.messages.some(message => message.type === "dvd-playback-failure"), false);

    const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("DVD playback rejects rates outside the exact trick-play ladder", async () => {
  const value = await startDVDScenario(
    "video-credit",
    responseFor,
    fakeDVDPlayerAdapterURL,
    true,
  );
  try {
    await waitFor(value.worker, message => message.type === "dvd-playback-started");
    value.worker.postMessage({ type: "dvd-playback-rate", playbackRate: 3 });
    const failure = await waitFor(value.worker, message => message.type === "dvd-playback-failure");
    assert.equal(failure.code, "dvd_playback_failure");
    assert.equal(failure.stage, "decode");
    assert.equal(containsBinary(failure), false);
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("pause, absolute seeks, and title selection reset bounded A/V epochs", async () => {
  const value = await startDVDScenario("video-credit");
  try {
    const started = await waitFor(value.worker, message => message.type === "dvd-playback-started");
    assert.deepEqual(started, {
      type: "dvd-playback-started",
      title: 1,
      titleCount: 3,
      durationSeconds: 600,
      positionSeconds: 0,
      seekable: true,
      state: "playing",
      playbackRate: 1,
      playbackEpoch: 1,
    });
    await waitFor(
      value.worker,
      () => value.messages.filter(message =>
        message.type === "dvd-video-frame" && message.playbackEpoch === 1).length === 2,
    );

    value.worker.postMessage({ type: "dvd-playback-pause" });
    const paused = await waitFor(
      value.worker,
      message => message.type === "dvd-playback-state" && message.state === "paused",
    );
    assert.equal(paused.playbackEpoch, 1);

    value.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 100 });
    const seek = await waitFor(
      value.worker,
      message => message.type === "dvd-playback-reset" && message.playbackEpoch === 2,
    );
    assert.deepEqual(seek, {
      type: "dvd-playback-reset",
      reason: "seek",
      title: 1,
      titleCount: 3,
      durationSeconds: 600,
      positionSeconds: 100,
      seekable: true,
      state: "paused",
      playbackRate: 1,
      playbackEpoch: 2,
    });
    assert(value.messages.some(message =>
      message.type === "fixture-player-seek" && message.positionSeconds === 100));

    value.worker.postMessage({
      type: "dvd-playback-credit",
      kind: "video",
      count: 1,
      playbackEpoch: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(value.messages.some(message => message.type === "dvd-playback-failure"), false);

    value.worker.postMessage({ type: "dvd-playback-resume" });
    const resumed = await waitFor(
      value.worker,
      message => message.type === "dvd-playback-state" && message.state === "playing" &&
        message.playbackEpoch === 2,
    );
    assert.equal(resumed.positionSeconds, 100);
    await waitFor(
      value.worker,
      () => value.messages.filter(message =>
        message.type === "dvd-video-frame" && message.playbackEpoch === 2).length === 2,
    );

    value.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 70 });
    const rewind = await waitFor(
      value.worker,
      message => message.type === "dvd-playback-reset" && message.playbackEpoch === 3,
    );
    assert.equal(rewind.reason, "seek");
    assert.equal(rewind.positionSeconds, 70);

    value.worker.postMessage({ type: "dvd-playback-select-title", title: 2 });
    const title = await waitFor(
      value.worker,
      message => message.type === "dvd-playback-reset" && message.playbackEpoch === 4,
    );
    assert.deepEqual(title, {
      type: "dvd-playback-reset",
      reason: "title",
      title: 2,
      titleCount: 3,
      durationSeconds: 600,
      positionSeconds: 0,
      seekable: true,
      state: "playing",
      playbackRate: 1,
      playbackEpoch: 4,
    });
    assert(value.messages.some(message => message.type === "fixture-player-title" && message.title === 2));

    const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
    assert.equal(value.observed.abandoned, true);
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("a long title resumes decoded A/V after repeated absolute seeks", async () => {
  const value = await startDVDScenario("long-seek");
  try {
    const started = await waitFor(value.worker, message => message.type === "dvd-playback-started");
    assert.equal(started.durationSeconds, 2 * 60 * 60);
    await waitFor(value.worker, () =>
      value.messages.some(message => message.type === "dvd-video-frame" && message.playbackEpoch === 1) &&
      value.messages.some(message => message.type === "dvd-audio-frame" && message.playbackEpoch === 1));

    const targets = [30, 60, 3723.456, 3693.456];
    for (const [index, positionSeconds] of targets.entries()) {
      const playbackEpoch = index + 2;
      const reset = waitFor(value.worker, message =>
        message.type === "dvd-playback-reset" && message.playbackEpoch === playbackEpoch);
      const decoded = waitFor(value.worker, () =>
        value.messages.some(message => message.type === "dvd-video-frame" &&
          message.playbackEpoch === playbackEpoch) &&
        value.messages.some(message => message.type === "dvd-audio-frame" &&
          message.playbackEpoch === playbackEpoch));
      value.worker.postMessage({ type: "dvd-playback-seek", positionSeconds });

      assert.deepEqual(await reset, {
        type: "dvd-playback-reset",
        reason: "seek",
        title: 1,
        titleCount: 3,
        durationSeconds: 2 * 60 * 60,
        positionSeconds,
        seekable: true,
        state: "playing",
        playbackRate: 1,
        playbackEpoch,
      });
      await decoded;
      const firstVideo = value.messages.find(message =>
        message.type === "dvd-video-frame" && message.playbackEpoch === playbackEpoch);
      const firstAudio = value.messages.find(message =>
        message.type === "dvd-audio-frame" && message.playbackEpoch === playbackEpoch);
      assert.equal(firstVideo.ptsSeconds, positionSeconds);
      assert.equal(firstAudio.ptsSeconds, positionSeconds);
      assert.equal(value.messages.some(message => message.type === "dvd-playback-failure"), false);
    }

    const seekCalls = value.messages.filter(message => message.type === "fixture-player-seek");
    assert.deepEqual(seekCalls.map(message => message.positionSeconds), targets);

    const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("post-seek AV_NOPTS and a discontinuous audio clock are re-anchored to the seek epoch", async () => {
  const value = await startDVDScenario("seek-skew");
  try {
    await waitFor(value.worker, () =>
      value.messages.some(message => message.type === "dvd-video-frame" && message.playbackEpoch === 1) &&
      value.messages.some(message => message.type === "dvd-audio-frame" && message.playbackEpoch === 1));

    const reset = waitFor(value.worker, message =>
      message.type === "dvd-playback-reset" && message.playbackEpoch === 2);
    const decoded = waitFor(value.worker, () =>
      value.messages.filter(message =>
        message.type === "dvd-video-frame" && message.playbackEpoch === 2).length >= 2 &&
      value.messages.filter(message =>
        message.type === "dvd-audio-frame" && message.playbackEpoch === 2).length >= 2);
    value.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 30 });
    assert.equal((await reset).positionSeconds, 30);
    await decoded;

    const videos = value.messages.filter(message =>
      message.type === "dvd-video-frame" && message.playbackEpoch === 2);
    const audios = value.messages.filter(message =>
      message.type === "dvd-audio-frame" && message.playbackEpoch === 2);
    assert.equal(videos[0].ptsSeconds, 30,
      "the first no-PTS video frame must use the acknowledged seek origin, not time zero");
    assert.equal(audios[0].ptsSeconds, 30,
      "a clearly discontinuous first audio timestamp must be re-anchored to the seek origin");
    assert(Math.abs(videos[1].ptsSeconds - (30 + 3003 / 90000)) < 1e-9);
    assert(Math.abs(audios[1].ptsSeconds - (30 + 1536 / 48000)) < 1e-9);
    assert.equal(value.messages.some(message => message.type === "dvd-playback-failure"), false);

    const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("six-channel audio preserves the 32-frame credit and time bound", async () => {
  const value = await startDVDScenario("six-channel-credit");
  try {
    await waitFor(
      value.worker,
      () => value.messages.filter(message => message.type === "dvd-audio-frame").length === 32,
    );
    await new Promise(resolve => setTimeout(resolve, 40));
    const frames = value.messages.filter(message => message.type === "dvd-audio-frame");
    assert.equal(frames.length, 32);
    assert.equal(value.messages.some(message => message.type === "dvd-playback-complete"), false);
    assert(frames.every(frame => frame.channels === 6 && frame.planes.length === 6));
    assert(frames.every(frame => frame.planes.every(plane =>
      plane instanceof ArrayBuffer && plane.byteLength === 1536 * Float32Array.BYTES_PER_ELEMENT)));
    const scheduledSeconds = frames.at(-1).ptsSeconds + frames.at(-1).durationSeconds - frames[0].ptsSeconds;
    assert(Math.abs(scheduledSeconds - 32 * 1536 / 48000) < 1e-9);

    value.worker.postMessage({
      type: "dvd-playback-credit",
      kind: "audio",
      count: 1,
      playbackEpoch: 1,
    });
    await waitFor(value.worker, message => message.type === "dvd-playback-complete");
    assert.equal(
      value.messages.filter(message => message.type === "dvd-audio-frame").length,
      33,
    );
    if (value.observed.error) throw value.observed.error;

    const stopped = waitFor(value.worker, message => message.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
    assert.equal(value.observed.abandoned, true);
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("malformed decoder output fails closed without exposing native details", async t => {
  for (const fixture of ["malformed", "malformed-sar"]) {
    await t.test(fixture, async () => {
      const scenario = await startDVDScenario(fixture);
      try {
        const failure = await waitFor(
          scenario.worker,
          message => message.type === "dvd-playback-failure",
        );
        assert.deepEqual(withoutDetail(failure), {
          type: "dvd-playback-failure",
          code: "dvd_playback_failure",
          stage: "decode",
          error: "clear DVD playback stopped during decode",
        });
        assert.equal(containsBinary(failure), false);
        assert.doesNotMatch(JSON.stringify(withoutDetail(failure)), /plane|fake|stack|sector/i);
        assert.ok(failure.detail.length <= 240 && !/\n|\s+at\s/.test(failure.detail), "detail is one bounded line, no stack");
        assert.equal(await waitForObserved(
          scenario.messages,
          messages => messages.some(message => message.type === "fixture-player-closed"),
        ), true);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(scenario.observed.abandoned, true);

        const stopped = waitFor(
          scenario.worker,
          message => message.type === "media-worker-stopped",
        );
        scenario.worker.postMessage({ type: "cancel" });
        await stopped;
      } finally {
        scenario.channel.port2.close();
        if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
      }
    });
  }
});

test("a protected or ambiguous DVD is refused before any content READ(10)", async () => {
  const scenario = await startDVDScenario("normal", claim => {
    const data = responseFor(claim);
    if (claim.command.cdb[0] === 0xad) data[4] = 1;
    return data;
  });
  try {
    const failure = await waitFor(scenario.worker, message => message.type === "dvd-playback-failure");
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "disc_protected_or_unknown",
      stage: "check-protection",
      error: "clear DVD playback stopped during check-protection",
    });
    assert.deepEqual(scenario.observed.opcodes, [0x12, 0x00, 0x46, 0x25, 0xad]);
    assert.equal(scenario.observed.opcodes.includes(0x28), false);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-started"), false);
    assert.equal(scenario.messages.some(message => message.type === "fixture-player-closed"), false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(scenario.observed.abandoned, true);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("BD-ROM profile uses the production clear-only probe and never starts the DVD player", async () => {
  const scenario = await startBlurayScenario();
  try {
    const failure = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
      5000,
    );
    if (scenario.observed.error) throw scenario.observed.error;

    assert.deepEqual(scenario.messages.find(message =>
      message.type === "disc-playback-detected"), {
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    assert.deepEqual(scenario.messages.find(message =>
      message.type === "bluray-classified"), {
      type: "bluray-classified",
      clear: true,
      cataloged: false,
      protectedOrUnsupported: false,
      titleCount: -1,
      mainTitle: -1,
    });
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "bluray_playback_unavailable",
      stage: "classify-bluray",
      error: "Blu-ray playback stopped during classify-bluray",
    });
    assert.equal(containsBinary(failure), false);
    assert.equal(scenario.observed.opcodes.includes(0xad), false,
      "BD-ROM must not receive the DVD copyright command");
    assert(scenario.observed.opcodes.includes(0x28),
      "the browser-side Blu-ray parser must read through SectorDevice");
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-started"), false);
    assert.equal(scenario.messages.some(message => message.type.startsWith("fixture-player-")), false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(scenario.observed.abandoned, true);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("an explicit Blu-ray title survives main-title classification", async () => {
  const scenario = await startBlurayScenario({ fakeScenario: "clear", title: 3, preferMainTitle: false });
  try {
    const started = await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    assert.equal(started.title, 3);
    assert.equal(started.titleCount, 3);
  } finally {
    scenario.channel.port2.close();
    await scenario.worker.terminate();
  }
});

test("an explicit Blu-ray title outside the catalog fails before opening", async () => {
  const scenario = await startBlurayScenario({ fakeScenario: "clear", title: 4, preferMainTitle: false });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-failure");
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-started"), false);
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear cataloged Blu-ray submits decode-order Annex-B and transfers presentation-order VideoFrames", async () => {
  const scenario = await startBlurayScenario({ fakeScenario: "clear" });
  try {
    const started = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-started",
    );
    assert.equal(started.title, 2, "the classified zero-based main title must be selected");
    assert.equal(started.titleCount, 3);
    assert.equal(started.seekable, true);
    assert.equal(started.playbackEpoch, 1);

    const firstFrames = await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length >= 2,
    );
    assert.equal(firstFrames, true);
    const completionPromise = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    for (let count = 0; count < 2; count += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit",
        kind: "video",
        count: 1,
        playbackEpoch: 1,
      });
    }
    const complete = await completionPromise;
    assert.equal(complete.title, 2);

    const submissions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    );
    assert.deepEqual(submissions.map(message => message.timestamp), [
      600_000_000,
      600_125_000,
      600_041_666,
      600_083_333,
    ]);
    assert.deepEqual(submissions.map(message => message.chunkType), [
      "key", "delta", "delta", "delta",
    ]);
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.equal(frames.length, 4);
    assert.deepEqual(frames.map(message => Math.round(message.ptsSeconds * 1_000_000)), [
      0, 41_666, 83_333, 125_000,
    ]);
    assert(frames.every(message => message.frame.__fakeVideoFrame === true));
    assert(frames.every(message => message.width === 1920 && message.height === 1080));
    assert(frames.every(message => message.codedWidth === 1920 && message.codedHeight === 1080));
    assert(frames.every(message => message.displayWidth === 1920 && message.displayHeight === 1080));
    assert(frames.every(message =>
      message.visibleRect.x === 0 && message.visibleRect.y === 0 &&
      message.visibleRect.width === 1920 && message.visibleRect.height === 1080));

    const stream = scenario.messages.find(message => message.type === "bluray-stream-info");
    assert.deepEqual(stream.stream, {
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
      dynamicRangeType: 0,
      colorSpace: 0,
      crFlag: false,
      hdrPlusFlag: false,
      scanMode: "progressive",
      displayAspectRatio: { numerator: 16, denominator: 9 },
      fieldOrder: "progressive",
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
    });
    assert.equal(scenario.messages.filter(message => message.type === "dvd-audio-frame").length, 2);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const debug = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" && message.metrics.videoFramesTransferred === 4,
    );
    assert.equal(debug.metrics.videoPacketsDemuxed, 4);
    assert.equal(debug.metrics.videoChunksSubmitted, 4);
    assert.equal(debug.metrics.videoFramesDecoded, 4);
    assert.equal(debug.metrics.videoFramesWorkerDropped, 0);
    assert.equal(debug.metrics.videoPTSRegressions, 0,
      "decode-order input PTS regressions are not output regressions");
    assert.equal(debug.metrics.videoDecodeQueueSize, 0);
    assert.equal(debug.metrics.videoEncodedBytesQueued, 0);
    assert.equal(debug.metrics.videoFramesPending, 0);
    assert.equal(debug.metrics.videoFramesOutstanding, 0);
    assert.equal(debug.metrics.retainedMediaPayloadBytes, 0);
    assert(debug.metrics.peaks.videoDecodeQueueSize <= 4);
    assert(debug.metrics.peaks.videoEncodedBytesQueued <= 8 * 1024 * 1024);
    assert(debug.metrics.peaks.videoFramesPending <= 6);
    assert(debug.metrics.peaks.videoFramesOutstanding <= 8);
    assert.equal(debug.metrics.peaks.retainedMediaPayloadBytes, 0);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear UHD Blu-ray keeps Main 10 HEVC in native WebCodecs and hides AV_NOPTS output", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    playerScenario: "hevc-main10",
    decoderBehavior: "dequeue-before-output-burst",
  });
  try {
    const started = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-started",
    );
    assert.equal(started.title, 2);
    assert.equal(started.playbackEpoch, 1);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length === 5 && messages.filter(
        message => message.type === "bluray-video-frame",
      ).length === 2,
    );

    assert.deepEqual(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-configure",
    ), [{
      type: "fixture-webcodecs-configure",
      count: 1,
      config: {
        codec: "hev1.2.4.H153.90",
        codedWidth: 3840,
        codedHeight: 2160,
        hardwareAcceleration: "prefer-hardware",
      },
    }]);
    const submissions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    );
    assert.deepEqual(submissions.slice(0, 4).map(message => message.timestamp), [
      600_000_000,
      600_125_000,
      600_041_666,
      600_083_333,
    ], "timestamped HEVC AUs must retain demux decode order");
    assert.equal(submissions[0].chunkType, "key");
    assert.equal(submissions[0].containsHEVCIDR, true);
    assert.equal(submissions[0].containsHEVCCRA, false);
    assert.equal(submissions[0].containsHEVCParameters, true);
    assert.equal(submissions.at(-1).timestamp, 86_400_000_001,
      "the missing PTS must receive the first bounded synthetic timestamp");
    assert.equal(submissions.at(-1).chunkType, "delta");

    const stream = scenario.messages.find(message => message.type === "bluray-stream-info");
    assert.deepEqual(stream.stream, {
      kind: "clear-bluray",
      container: "bluray-m2ts",
      decoderBackend: "webcodecs-hevc",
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
      bitDepth: 10,
      dynamicRangeType: 0,
      colorSpace: 2,
      crFlag: false,
      hdrPlusFlag: false,
      scanMode: "progressive",
      displayAspectRatio: { numerator: 16, denominator: 9 },
      fieldOrder: "progressive",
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
    });

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const debug = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "webcodecs-hevc" &&
        message.metrics.videoFramesDecoded === 5,
    );
    assert.equal(debug.metrics.videoPacketsDemuxed, 5);
    assert.equal(debug.metrics.videoChunksSubmitted, 5);
    assert.equal(debug.metrics.videoFramesTransferred, 2);
    assert.equal(debug.metrics.videoFramesPending, 2);
    assert.equal(debug.metrics.videoFramesOutstanding, 0);
    assert.equal(debug.metrics.videoFramesWorkerDropped, 1,
      "synthetic timestamp output must be decoded, closed, and accounted as dropped");
    assert.equal(debug.metrics.videoDecodeErrors, 0);
    assert.equal(debug.metrics.videoEncodedBytesQueued, 0);

    const completion = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    for (let count = 0; count < 2; count += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit", kind: "video", count: 1, playbackEpoch: 1,
      });
    }
    await completion;
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.equal(frames.length, 4, "the untimestamped fifth decode output must stay hidden");
    assert(frames.every(message => message.width === 3840 && message.height === 2160));
    assert(frames.every(message =>
      message.codedWidth === 3840 && message.codedHeight === 2160));
    assert.deepEqual(frames.map(message => Math.round(message.ptsSeconds * 1_000_000)), [
      0, 41_666, 83_333, 125_000,
    ]);
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false);
    assert.equal(scenario.messages.some(
      message => message.type === "dvd-playback-failure",
    ), false);
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("WebCodecs rejection lazy-loads the FFmpeg HEVC fallback", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "unsupported-codec",
    playerScenario: "hevc-main10",
    ffmpegVideoFallback: true,
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length === 2,
    ), true);
    const completion = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    for (let count = 0; count < 2; count += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit", kind: "video", count: 1, playbackEpoch: 1,
      });
    }
    await completion;
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-webcodecs-construction",
    ), false);
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), true, "the shared fake implementation may report its delegated submission");
    const submissions = scenario.messages.filter(
      message => message.type === "fixture-ffmpeg-video-submission",
    );
    assert.equal(submissions.length, 5);
    assert(submissions.every(message => message.codec === 2));
    const stream = scenario.messages.find(message => message.type === "bluray-stream-info");
    assert.equal(stream.stream.decoderBackend, "ffmpeg-wasm-hevc");
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.equal(frames.length, 4);
    assert(frames.every(message => message.width === 3840 && message.height === 2160));
    assert.equal(scenario.messages.some(
      message => message.type === "dvd-playback-failure",
    ), false);
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("UHD Blu-ray CRA seek recreates hardware-preferred HEVC without changing backend", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    playerScenario: "hevc-main10",
    decoderBehavior: "hevc-cra-seek",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
      ).length >= 2,
    );

    assert.deepEqual(scenario.messages.filter(
      message => message.type === "fixture-bluray-seek",
    ), [{
      type: "fixture-bluray-seek",
      requestedSeconds: 56,
      actualSeconds: 56,
    }]);
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-construction",
    ).length, 2, "the seek must close old GOP state and create one replacement decoder");
    const expectedConfig = {
      codec: "hev1.2.4.H153.90",
      codedWidth: 3840,
      codedHeight: 2160,
      hardwareAcceleration: "prefer-hardware",
    };
    assert.deepEqual(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-configure",
    ).map(message => message.config), [expectedConfig, expectedConfig]);
    const cra = scenario.messages.find(message =>
      message.type === "fixture-webcodecs-submission" &&
      message.timestamp === 656_000_000);
    assert.equal(cra?.chunkType, "key");
    assert.equal(cra?.containsHEVCCRA, true);
    assert.equal(cra?.containsHEVCIDR, false);
    assert.equal(cra?.containsHEVCParameters, true);
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false);
    assert.deepEqual(scenario.messages.filter(
      message => message.type === "bluray-stream-info",
    ).map(message => message.stream.decoderBackend), [
      "webcodecs-hevc",
      "webcodecs-hevc",
    ]);
    const frames = scenario.messages.filter(
      message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
    );
    assert(frames.every(message => message.ptsSeconds >= 60));
    assert(frames.every(message => message.width === 3840 && message.height === 2160));
    assert.equal(scenario.messages.some(
      message => message.type === "dvd-playback-failure",
    ), false);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const debug = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "webcodecs-hevc",
    );
    assert.equal(debug.metrics.videoDecodeErrors, 0);
    assert(debug.metrics.videoFramesWorkerDropped >= 96,
      "four seconds of decoded HEVC dependency-building preroll must remain hidden");
    assert.equal(debug.metrics.videoEncodedBytesQueued, 0);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray open-GOP seek recreates the native decoder and retains its backend", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-seek",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );
    assert.equal(scenario.messages.some(
      message => message.type === "bluray-video-frame",
    ), false, "the fixture must hold old-epoch decoded output until the seek jump");

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).filter(message => message.timestamp >= 660_000_000).length >= 2 &&
        messages.filter(
          message => message.type === "bluray-stream-info" &&
          message.stream.decoderBackend === "webcodecs-h264",
      ).length === 2 && messages.filter(
        message => message.type === "bluray-video-frame",
      ).length === 2,
    );

    const constructions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-construction",
    );
    const flushes = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-flush",
    );
    const decoderResets = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-reset",
    );
    const configurations = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-configure",
    );
    assert.equal(constructions.length, 2,
      "seek must replace old GOP state with another native decoder");
    assert.deepEqual(flushes, [],
      "native seek must close the old decoder instead of draining queued output");
    assert.deepEqual(decoderResets, [],
      "native seek must replace the old decoder instead of reusing it after reset");
    assert.deepEqual(configurations, [
      {
        type: "fixture-webcodecs-configure",
        count: 1,
        config: {
          codec: "avc1.640029",
          codedWidth: 1920,
          codedHeight: 1080,
          hardwareAcceleration: "prefer-hardware",
        },
      },
      {
        type: "fixture-webcodecs-configure",
        count: 1,
        config: {
          codec: "avc1.640029",
          codedWidth: 1920,
          codedHeight: 1080,
          hardwareAcceleration: "prefer-hardware",
        },
      },
    ], "seek must configure the replacement with the exact native candidate");

    const nativeSubmissions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    );
    const recoverySubmission = nativeSubmissions.find(
      message => message.timestamp === 655_875_000,
    );
    assert(nativeSubmissions.filter(
      message => message.timestamp >= 655_875_000,
    ).length >= 99,
    "native seek must decode four seconds of dependency-building preroll");
    for (const timestamp of [655_791_666, 655_833_333]) {
      const leading = nativeSubmissions.find(message => message.timestamp === timestamp);
      assert.equal(leading?.chunkType, "delta",
        "non-presented open-GOP pictures must still reach WebCodecs to rebuild DPB state");
    }
    assert.equal(recoverySubmission.chunkType, "key",
      "the validated recovery-point-zero AU remains an explicit random-access chunk");
    assert.equal(recoverySubmission.containsIDR, false,
      "WebCodecs key classification must not rewrite the source AU as an IDR");
    assert.equal(recoverySubmission.byteLength, 29);
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false, "seek must not switch the decoder backend");
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.equal(frames.every(message => message.playbackEpoch === 2), true,
      "delayed native output from the old epoch must be closed rather than transferred");
    assert.equal(frames.every(message => message.ptsSeconds >= 60), true,
      "native dependency-building preroll must remain hidden from presentation");
    assert.deepEqual(scenario.messages.filter(
      message => message.type === "bluray-stream-info",
    ).map(message => message.stream.decoderBackend), [
      "webcodecs-h264",
      "webcodecs-h264",
    ]);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const metrics = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "webcodecs-h264",
    );
    assert.equal(metrics.metrics.videoFramesOutstanding, 0);
    assert(metrics.metrics.videoFramesPending <= 6);
    assert.equal(metrics.metrics.videoEncodedBytesQueued, 0);
    assert.equal(metrics.metrics.videoDecodeErrors, 0);
    assert(metrics.metrics.videoFramesWorkerDropped >= 96,
      "decoded native preroll must be closed before the requested timestamp");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray native seek retries an earlier access point without switching decoders", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-retry",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-construction",
      ).length === 3 && messages.filter(
        message => message.type === "bluray-video-frame" &&
          message.playbackEpoch === 2,
      ).length === 2,
    );

    const submissions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    );
    assert(submissions.some(message => message.timestamp === 655_875_000 &&
      message.chunkType === "key"), "the first four-second preroll must be attempted");
    assert(submissions.some(message => message.timestamp === 654_875_000 &&
      message.chunkType === "key"), "the retry must move one second farther back");
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false, "a rejected cold recovery point must not select the Wasm decoder");
    const frames = scenario.messages.filter(
      message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
    );
    assert(frames.every(message => message.ptsSeconds >= 60),
      "neither failed nor successful native preroll may be presented");
    assert.equal(scenario.messages.some(
      message => message.type === "dvd-playback-failure",
    ), false);
    assert.deepEqual(scenario.messages.filter(
      message => message.type === "bluray-stream-info",
    ).map(message => message.stream.decoderBackend), [
      "webcodecs-h264",
      "webcodecs-h264",
    ]);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const metrics = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "webcodecs-h264",
    );
    assert.equal(metrics.metrics.videoDecodeErrors, 1,
      "the recovered platform rejection must remain visible in diagnostics");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray native seek stops retrying at the sixteen-second preroll ceiling", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-retry-limit",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    const failure = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
      5000,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    assert.deepEqual(withoutDetail(await failure), {
      type: "dvd-playback-failure",
      code: "dvd_playback_failure",
      stage: "decode",
      error: "Blu-ray playback stopped during decode",
    });

    const expectedRequestedSeconds = Array.from(
      { length: 13 },
      (_, index) => 56 - index,
    );
    const seeks = scenario.messages.filter(message => message.type === "fixture-bluray-seek");
    assert.deepEqual(seeks.map(message => message.requestedSeconds), expectedRequestedSeconds,
      "native recovery must try four through sixteen seconds of preroll exactly once");
    assert.deepEqual(seeks.map(message => message.actualSeconds),
      expectedRequestedSeconds.map(seconds => seconds - 0.125));
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-construction",
    ).length, 14, "the initial decoder plus thirteen bounded recovery attempts are expected");
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-webcodecs-submission" &&
        message.timestamp === 642_875_000,
    ), false, "recovery must not advance past the sixteen-second ceiling");
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false, "exhausting native recovery must not silently change decoder backends");
    assert.equal(scenario.messages.some(
      message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
    ), false, "a failed hidden preroll must not expose a frame");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray native seek clamps near-zero preroll to the start of the title", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-near-zero",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 2 });
    assert.equal((await reset).positionSeconds, 2);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "bluray-video-frame" &&
          message.playbackEpoch === 2,
      ).length >= 2,
    );

    assert.deepEqual(scenario.messages.filter(
      message => message.type === "fixture-bluray-seek",
    ), [{
      type: "fixture-bluray-seek",
      requestedSeconds: 0,
      actualSeconds: 0,
    }], "a two-second target must clamp its four-second preroll to zero");
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-construction",
    ).length, 2);
    const frames = scenario.messages.filter(
      message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
    );
    assert(frames.every(message => message.ptsSeconds >= 2),
      "start-of-title dependency frames must remain hidden");
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false);
    assert.equal(scenario.messages.some(
      message => message.type === "dvd-playback-failure",
    ), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray decoder errors after seek presentation fail without retrying or changing backend", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-post-presentation-error",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-webcodecs-submission",
      ).length >= 4,
    );

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    const failure = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
      5000,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    assert.deepEqual(withoutDetail(await failure), {
      type: "dvd-playback-failure",
      code: "dvd_playback_failure",
      stage: "decode",
      error: "Blu-ray playback stopped during decode",
    });

    const frames = scenario.messages.filter(
      message => message.type === "bluray-video-frame" && message.playbackEpoch === 2,
    );
    assert(frames.length >= 1, "the injected decoder error must occur after presentation starts");
    assert(frames.every(message => message.ptsSeconds >= 60));
    assert.deepEqual(scenario.messages.filter(
      message => message.type === "fixture-bluray-seek",
    ), [{
      type: "fixture-bluray-seek",
      requestedSeconds: 56,
      actualSeconds: 55.875,
    }], "an error after the output floor is cleared must not retry an earlier seek");
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-construction",
    ).length, 2, "failure must leave replacement-decoder count at one");
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-ffmpeg-h264-submission",
    ), false, "post-presentation failure must not switch to the Wasm backend");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray open-GOP seek retains forced FFmpeg fallback and preserves non-IDR status", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "open-gop-seek",
    forceFFmpegH264Fallback: true,
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-ffmpeg-h264-submission",
      ).length === 5,
    );
    assert.equal(scenario.messages.some(
      message => message.type === "bluray-video-frame",
    ), false, "the software fixture must retain its old-epoch decoded output until flush");

    const reset = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-reset" &&
        message.reason === "seek" && message.playbackEpoch === 2,
    );
    scenario.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 60 });
    assert.equal((await reset).positionSeconds, 60);
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(
        message => message.type === "fixture-ffmpeg-h264-submission",
      ).length === 10 && messages.filter(
        message => message.type === "bluray-stream-info" &&
          message.stream.decoderBackend === "ffmpeg-wasm-h264",
      ).length === 2,
    );

    assert.equal(scenario.messages.some(
      message => message.type === "fixture-webcodecs-construction",
    ), false);
    const submissions = scenario.messages.filter(
      message => message.type === "fixture-ffmpeg-h264-submission",
    );
    assert.equal(submissions[5].timestamp, 659_875_000);
    assert.equal(submissions[5].chunkType, "delta",
      "the FFmpeg fallback must receive the recovery AU's original non-IDR keyFrame fact");
    assert.equal(submissions[5].byteLength, 29);
    assert.equal(scenario.messages.some(
      message => message.type === "bluray-video-frame",
    ), false, "software flush output from the old epoch must be discarded");
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const metrics = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "ffmpeg-wasm-h264",
    );
    assert.equal(metrics.metrics.videoFramesOutstanding, 5);
    assert.equal(metrics.metrics.videoFramesPending, 0);
    assert.equal(metrics.metrics.videoEncodedBytesQueued, 0);
    assert.equal(metrics.metrics.videoDecodeErrors, 0);
    assert.equal(metrics.metrics.videoFramesWorkerDropped, 5);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("native Blu-ray decoding keeps chunks in flight and bounds a dequeue-before-output burst", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "dequeue-before-output-burst",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length === 2 &&
        messages.filter(message => message.type === "fixture-webcodecs-submission").length === 11 &&
        messages.filter(message => message.type === "dvd-audio-frame").length === 2,
    );
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    // This decoder emits nothing until eight chunks are queued. Native output
    // reserves room for ten Worker-held frames plus two presenter credits, so
    // eleven chunks go in before the burst; six decoded frames then wait here
    // and submission stops until fewer than two wait.
    scenario.worker.postMessage({ type: "debug-snapshot" });
    const burst = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.peaks.videoFramesOutstanding === 11,
    );
    assert.equal(burst.metrics.videoFramesOutstanding, 3);
    assert.equal(burst.metrics.videoFramesPending, 6);
    assert.equal(burst.metrics.peaks.videoFramesPending, 6);
    assert.equal(burst.metrics.videoPacketsDemuxed, 16);
    assert.equal(burst.metrics.audioFramesDecoded, 2,
      "audio following blocked video must reach the presenter before video credits return");
    assert.equal(burst.metrics.videoDemuxBytesQueued, 5 * 6);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-complete"), false,
      "EOF must wait for the compressed queue before flushing");

    // The main presenter owns two frames. Returning one credit at a time must
    // drain the six Worker-held frames, admit the remaining access units, and
    // finish without exceeding twelve decoded-output commitments.
    for (let returned = 0; returned < 14; returned += 1) {
      await waitForObserved(
        scenario.messages,
        messages => messages.filter(message => message.type === "bluray-video-frame").length > returned,
      );
      scenario.worker.postMessage({
        type: "dvd-playback-credit",
        kind: "video",
        count: 1,
        playbackEpoch: 1,
      });
    }
    const complete = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    assert.equal(complete.title, 2);
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    ).length, 16);
    assert.equal(scenario.messages.filter(
      message => message.type === "bluray-video-frame",
    ).length, 16);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const terminal = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoFramesTransferred === 16,
    );
    assert.equal(terminal.metrics.videoFramesOutstanding, 0);
    assert.equal(terminal.metrics.videoFramesPending, 0);
    assert.equal(terminal.metrics.peaks.videoFramesOutstanding, 11);
    assert(terminal.metrics.peaks.videoFramesPending <= 10);
    assert.equal(terminal.metrics.retainedMediaPayloadBytes, 0);
    assert.equal(terminal.metrics.peaks.videoDemuxBytesQueued, 5 * 6);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray fast forward decodes references, thins output to 30 wall-fps, and mutes by contract", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "dequeue-before-output-burst",
    paused: true,
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    scenario.worker.postMessage({ type: "dvd-playback-rate", playbackRate: 2 });
    const rate = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-state" && message.playbackRate === 2,
    );
    assert.equal(rate.state, "paused");
    scenario.worker.postMessage({ type: "dvd-playback-resume" });
    await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-state" &&
        message.state === "playing" && message.playbackRate === 2,
    );
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length === 2 &&
        messages.some(message => message.type === "dvd-audio-frame"),
    );

    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert(frames.every(frame => frame.playbackRate === 2));
    assert(frames[1].ptsSeconds - frames[0].ptsSeconds + Number.EPSILON >= 2 / 30,
      "source PTS thinning must cap Blu-ray output to 30 frames per wall second");
    const audio = scenario.messages.find(message => message.type === "dvd-audio-frame");
    assert.equal(audio.playbackRate, 2,
      "the main presenter receives the trick rate and wipes audio instead of scheduling it");

    scenario.worker.postMessage({ type: "debug-snapshot" });
    const metrics = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" && message.metrics.videoFramesDecoded >= 8,
    );
    assert(metrics.metrics.trickVideoFramesDropped > 0);
    assert(metrics.metrics.videoFramesWorkerDropped > 0);
    assert.equal(metrics.metrics.videoDecodeErrors, 0);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("Blu-ray rate transition preserves a backpressured H.264 access unit", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "dequeue-before-output-burst",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "fixture-webcodecs-submission").length === 11 &&
        messages.filter(message => message.type === "bluray-video-frame").length === 2,
    );
    // With six decoded frames held in the Worker and both presenter credits in
    // use, the twelfth encoded access unit is first in the compressed queue.
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    ).length, 11);

    scenario.worker.postMessage({ type: "dvd-playback-rate", playbackRate: 2 });
    await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-state" && message.playbackRate === 2,
    );
    // Submission resumes once fewer than two decoded frames wait here.
    for (let credit = 0; credit < 5; credit += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit", kind: "video", count: 1, playbackEpoch: 1,
      });
    }
    await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "fixture-webcodecs-submission").length >= 12,
    );

    const submissions = scenario.messages.filter(
      message => message.type === "fixture-webcodecs-submission",
    );
    assert.equal(submissions[11].timestamp, 600_458_333,
      "rate-only control must submit the held twelfth AU instead of skipping to the next");
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("WebCodecs decoder failure logs bounded error and queue state", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "decode-error",
    captureConsoleErrors: true,
  });
  try {
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.some(message => message.type === "dvd-playback-failure") &&
        messages.some(message => message.type === "fixture-console-error"),
    ), true);
    const diagnostic = scenario.messages.find(message => message.type === "fixture-console-error");
    assert.equal(
      diagnostic.text,
      "[LASERWEB media] decode: WebCodecs failed to decode Blu-ray H.264 video " +
        "(OperationError: simulated platform decode failure; " +
        "queue=0; outstanding=3; encodedBytes=0)",
    );
    assert.doesNotMatch(diagnostic.text, /sensitive fake decoder stack/);
    const failure = scenario.messages.find(message => message.type === "dvd-playback-failure");
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "dvd_playback_failure",
      stage: "decode",
      error: "Blu-ray playback stopped during decode",
    });

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("synchronous WebCodecs rejection logs bounded details without a stack", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    decoderBehavior: "sync-decode-error",
    captureConsoleErrors: true,
    observeFailureCleanup: true,
  });
  try {
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.some(message => message.type === "dvd-playback-failure") &&
        messages.some(message => message.type === "fixture-console-error"),
    ), true);
    const diagnostic = scenario.messages.find(message => message.type === "fixture-console-error");
    assert.equal(
      diagnostic.text,
      "[LASERWEB media] decode: Blu-ray decoder rejected an H.264 access unit " +
        "(DataError: simulated synchronous decode rejection)",
    );
    assert.doesNotMatch(diagnostic.text, /sensitive synchronous fake decoder stack/);
    const failure = scenario.messages.find(message => message.type === "dvd-playback-failure");
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "dvd_playback_failure",
      stage: "decode",
      error: "Blu-ray playback stopped during decode",
    });
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.findLastIndex(message => message.type === "fixture-decoder-close") >
        messages.findIndex(message => message.type === "dvd-playback-failure"),
    ), true);
    const failureIndex = scenario.messages.indexOf(failure);
    const closeIndex = scenario.messages.findLastIndex(message => message.type === "fixture-decoder-close");
    assert(failureIndex < closeIndex, "the failure must reach the page before decoder and transport cleanup");

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear Blu-ray accepts physical Chrome's bounded 1920x1090 surface cropped to 1920x1080", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    frameGeometry: "opaque-padding",
  });
  try {
    const observed = await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length >= 2,
    );
    assert.equal(observed, true);
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.equal(frames.length, 2);
    for (const message of frames) {
      assert.equal(message.frame.codedWidth, 1920);
      assert.equal(message.frame.codedHeight, 1090);
      assert.deepEqual(message.frame.visibleRect, {
        x: 0, y: 0, width: 1920, height: 1080,
      });
      assert.equal(message.frame.displayWidth, 1920);
      assert.equal(message.frame.displayHeight, 1080);
      assert.equal(message.width, 1920);
      assert.equal(message.height, 1080);
      assert.equal(message.codedWidth, 1920);
      assert.equal(message.codedHeight, 1090);
      assert.deepEqual(message.visibleRect, {
        x: 0, y: 0, width: 1920, height: 1080,
      });
      assert.equal(message.displayWidth, 1920);
      assert.equal(message.displayHeight, 1080);
      assert.deepEqual(message.sampleAspectRatio, { numerator: 1, denominator: 1 });
    }
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-failure"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("clear Blu-ray rejects coded padding beyond the bounded opaque allowance with exact diagnostics", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    frameGeometry: "oversized-padding",
    captureConsoleErrors: true,
  });
  try {
    const observed = await waitForObserved(
      scenario.messages,
      messages => messages.some(message => message.type === "dvd-playback-failure") &&
        messages.some(message => message.type === "fixture-console-error"),
    );
    assert.equal(observed, true);
    const failure = scenario.messages.find(message => message.type === "dvd-playback-failure");
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "dvd_playback_failure",
      stage: "decode",
      error: "Blu-ray playback stopped during decode",
    });
    const diagnostic = scenario.messages.find(message => message.type === "fixture-console-error");
    assert.equal(
      diagnostic.text,
      "[LASERWEB media] decode: Blu-ray decoder returned a malformed VideoFrame " +
        "(coded=1920x1104 visible=0,0,1920x1080 display=1920x1080 configured=1920x1080)",
    );
    assert.equal(scenario.messages.some(message => message.type === "bluray-video-frame"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("software decoder preference forces FFmpeg and preserves presentation order", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "clear",
    ffmpegFallback: true,
    videoDecoderPreference: "software",
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length === 2,
    ), true);
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-webcodecs-submission",
    ), false);
    const submissions = scenario.messages.filter(
      message => message.type === "fixture-ffmpeg-h264-submission",
    );
    assert.deepEqual(submissions.map(message => message.timestamp), [
      600_000_000,
      600_125_000,
      600_041_666,
      600_083_333,
    ]);
    scenario.worker.postMessage({ type: "debug-snapshot" });
    const debug = await waitFor(
      scenario.worker,
      message => message.type === "debug-metrics" &&
        message.metrics.videoDecoderBackend === "ffmpeg-wasm-h264",
    );
    assert.equal(debug.metrics.videoFramesOutstanding, 0);
    assert.equal(debug.metrics.peaks.videoFramesOutstanding, 4);
    assert.equal(debug.metrics.videoFramesPending, 2);
    assert.equal(debug.metrics.wasmHeapBytes, 16 * 1024 * 1024);
    const completion = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    for (let count = 0; count < 2; count += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit", kind: "video", count: 1, playbackEpoch: 1,
      });
    }
    await completion;
    const frames = scenario.messages.filter(message => message.type === "bluray-video-frame");
    assert.deepEqual(frames.map(message => Math.round(message.ptsSeconds * 1_000_000)), [
      0, 41_666, 83_333, 125_000,
    ]);
    const stream = scenario.messages.find(message => message.type === "bluray-stream-info");
    assert.equal(stream.stream.decoderBackend, "ffmpeg-wasm-h264");
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("WebCodecs rejection lazy-loads the FFmpeg H.264 fallback", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "unsupported-codec",
    ffmpegFallback: true,
  });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-started");
    assert.equal(await waitForObserved(
      scenario.messages,
      messages => messages.filter(message => message.type === "bluray-video-frame").length === 2,
    ), true);
    const completion = waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-complete",
    );
    for (let count = 0; count < 2; count += 1) {
      scenario.worker.postMessage({
        type: "dvd-playback-credit", kind: "video", count: 1, playbackEpoch: 1,
      });
    }
    await completion;
    assert.equal(scenario.messages.some(
      message => message.type === "fixture-webcodecs-submission",
    ), false);
    assert.equal(scenario.messages.find(
      message => message.type === "bluray-stream-info",
    ).stream.decoderBackend, "ffmpeg-wasm-h264");
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("fallback fails honestly when the Worker cannot construct I420 VideoFrames", async () => {
  const scenario = await startBlurayScenario({
    fakeScenario: "unsupported-codec",
    ffmpegFallback: true,
    disableVideoFrameConstruction: true,
  });
  try {
    const failure = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
    );
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "bluray_unsupported_codec",
      stage: "open-title",
      error: "Blu-ray playback stopped during open-title",
    });
    assert.equal(scenario.messages.some(message => message.type === "bluray-video-frame"), false);
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("a protected BD-ROM classification reaches the existing protected-disc failure path", async () => {
  const scenario = await startBlurayScenario({ fakeScenario: "protected" });
  try {
    const failure = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
    );
    if (scenario.observed.error) throw scenario.observed.error;

    assert.deepEqual(scenario.messages.find(message =>
      message.type === "bluray-classified"), {
      type: "bluray-classified",
      clear: false,
      cataloged: false,
      protectedOrUnsupported: true,
      titleCount: -1,
      mainTitle: -1,
    });
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "disc_protected_or_unknown",
      stage: "classify-bluray",
      error: "Blu-ray playback stopped during classify-bluray",
    });
    assert.equal(scenario.observed.opcodes.includes(0xad), false);
    assert(scenario.observed.opcodes.includes(0x28));
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-started"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("an unclassifiable BD-ROM fails closed through the protected-or-unknown path", async () => {
  const scenario = await startBlurayScenario({ fakeScenario: "unknown" });
  try {
    const failure = await waitFor(
      scenario.worker,
      message => message.type === "dvd-playback-failure",
    );
    if (scenario.observed.error) throw scenario.observed.error;
    assert.deepEqual(withoutDetail(failure), {
      type: "dvd-playback-failure",
      code: "disc_protected_or_unknown",
      stage: "classify-bluray",
      error: "Blu-ray playback stopped during classify-bluray",
    });
    assert.equal(scenario.messages.some(message => message.type === "bluray-classified"), false);
    assert.equal(scenario.messages.some(message => message.type === "dvd-playback-started"), false);

    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});

test("DVD I420 output retains six-frame backpressure without selecting a native decoder", async () => {
  const value = await startDVDScenario("deep-video-credit", responseFor,
    fakeDVDPlayerAdapterURL, false, 128 * 1024,
    { disableVideoFrameConstruction: false, videoQueueDepth: 6 });
  try {
    await waitFor(value.worker, () => value.messages.filter(m => m.type === "dvd-video-frame").length === 6);
    await new Promise(resolve => setTimeout(resolve, 40));
    const frames = value.messages.filter(m => m.type === "dvd-video-frame");
    assert.equal(frames.length, 6);
    assert.equal(value.messages.some(m => m.type === "dvd-playback-complete"), false);
    assert(frames.every(m => m.rgba === undefined && m.frame.format === "I420"));
    assert.deepEqual([...frames[0].frame.data], [16, 81, 145, 235, 128, 128]);
    assert.equal(value.messages.some(m => m.type === "fixture-webcodecs-construction"), false);
    value.worker.postMessage({ type: "debug-snapshot" });
    const report = await waitFor(value.worker, m => m.type === "debug-metrics");
    assert.equal(report.metrics.dvdVideoOutput, "videoframe");
    assert.equal(report.metrics.dvdPerformance.outputFrames, 6);
    value.worker.postMessage({type:"dvd-playback-credit",kind:"video",count:1,playbackEpoch:1});
    await waitFor(value.worker, m => m.type === "dvd-playback-complete");
    assert.equal(value.messages.filter(m => m.type === "dvd-video-frame").length, 7);
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});

test("Blu-ray and UHD share bounded client prefetch while presenter credits are exhausted", async () => {
  for (const playerScenario of ["prefetch", "hevc-main10"]) {
    const value = await startBlurayScenario({ fakeScenario: "clear", playerScenario });
    try {
      await waitForObserved(value.messages, messages => messages.some(m => m.type === "dvd-playback-started"));
      await waitForObserved(value.observed.readBlockCounts ?? [], counts => counts.length >= 4);
      const resized = value.messages.find(m => m.type === "playback-buffer-resized");
      assert.equal(resized.decision.reason, "startup");
      assert(resized.decision.targetBytes > 128 * 1024);
      assert(resized.decision.targetBytes <= 32 * 1024 * 1024);
      const snapshot = waitFor(value.worker, m => m.type === "debug-metrics");
      value.worker.postMessage({ type: "debug-snapshot" });
      const { metrics } = await snapshot;
      assert.equal(metrics.buffering.maximumBytes, 32 * 1024 * 1024);
      assert(metrics.buffering.bufferedBytes > 128 * 1024);
      assert(metrics.buffering.bufferedBytes + metrics.buffering.pendingBytes <= metrics.buffering.maximumBytes);
      assert.equal(containsBinary(metrics.buffering), false);
      assert(metrics.videoFramesOutstanding <= 8);
      assert(value.observed.readBlockCounts.every(count => count <= 64));
      const stopped = waitFor(value.worker, m => m.type === "media-worker-stopped");
      value.worker.postMessage({ type: "cancel" });
      await stopped;
      assert.equal(value.observed.error, undefined);
    } finally {
      value.channel.port2.close();
      if (value.worker.threadId !== -1) await value.worker.terminate();
    }
  }
});

test("DVD target cadence averages telecine durations and recovers missing duration from PTS", async t => {
  for (const [scenario, expected] of [["telecine", 180000 / 7507], ["missing-duration", 90000 / 3003]]) {
    await t.test(scenario, async () => {
      const value = await startDVDScenario(scenario, responseFor, fakeDVDPlayerAdapterURL,
        false, 128 * 1024, { videoQueueDepth: 6 });
      try {
        await waitFor(value.worker, () => value.messages.filter(m => m.type === "dvd-video-frame").length === 6);
        for (let count = 7; count <= 32; count += 1) {
          value.worker.postMessage({type:"dvd-playback-credit",kind:"video",count:1,playbackEpoch:1});
          await waitFor(value.worker, () => value.messages.filter(m => m.type === "dvd-video-frame").length >= count);
        }
        value.worker.postMessage({ type: "debug-snapshot" });
        const report = await waitFor(value.worker, m => m.type === "debug-metrics");
        const rate = report.metrics.streamInfo.video.frameRate;
        assert(Math.abs(rate - expected) < 0.01, `expected ${expected}, got ${rate}`);
      } finally {
        value.channel.port2.close();
        if (value.worker.threadId !== -1) await value.worker.terminate();
      }
    });
  }
});


test("Blu-ray classification reads through the independent refill worker and cancels cleanly", async () => {
  const scenario = await startBlurayScenario({ enableReadWorker: true });
  try {
    await waitFor(scenario.worker, message => message.type === "dvd-playback-failure");
    assert(scenario.observed.opcodes.includes(0x28));
    assert.equal(scenario.messages.find(message => message.type === "bluray-classified").clear, true);
    const stopped = waitFor(scenario.worker, message => message.type === "media-worker-stopped");
    scenario.worker.postMessage({ type: "cancel" });
    await stopped;
    assert.equal(scenario.transport.state, MailboxState.abandoned);
    if (scenario.observed.error) throw scenario.observed.error;
  } finally {
    scenario.transport.abandon();
    scenario.channel.port2.close();
    if (scenario.worker.threadId !== -1) await scenario.worker.terminate();
  }
});


test("compressed Blu-ray demux queue bounds packets and bytes and clears on seek", async t => {
  for (const [playerScenario, packets, bytes] of [
    ["demux-queue-count", 40, 30 * 6],
    ["demux-queue-bytes", 12, 6 * 1024 * 1024],
  ]) {
    await t.test(playerScenario, async () => {
      const value = await startBlurayScenario({
        fakeScenario: "clear", playerScenario,
        decoderBehavior: "dequeue-before-output-burst",
      });
      try {
        await waitForObserved(value.messages, messages =>
          messages.filter(m => m.type === "bluray-video-frame").length === 2 &&
          messages.filter(m => m.type === "dvd-audio-frame").length === 2);
        await new Promise(resolve => setTimeout(resolve, 30));
        let snapshot = waitFor(value.worker, m => m.type === "debug-metrics");
        value.worker.postMessage({ type: "debug-snapshot" });
        const held = (await snapshot).metrics;
        assert.equal(held.videoPacketsDemuxed, packets);
        assert.equal(held.videoChunksSubmitted, 10);
        assert.equal(held.videoDemuxQueueSize, packets - 10);
        assert.equal(held.videoDemuxBytesQueued, bytes);
        assert(held.peaks.videoDemuxBytesQueued <= 8 * 1024 * 1024);
        assert(held.peaks.videoFramesOutstanding <= 12);
        value.worker.postMessage({ type: "dvd-playback-pause" });
        await waitFor(value.worker, m => m.type === "dvd-playback-state" && m.state === "paused");
        value.worker.postMessage({ type: "dvd-playback-seek", positionSeconds: 30 });
        await waitFor(value.worker, m => m.type === "dvd-playback-reset" && m.playbackEpoch === 2);
        snapshot = waitFor(value.worker, m => m.type === "debug-metrics");
        value.worker.postMessage({ type: "debug-snapshot" });
        assert.equal((await snapshot).metrics.videoDemuxBytesQueued, 0);
        const stopped = waitFor(value.worker, m => m.type === "media-worker-stopped");
        value.worker.postMessage({ type: "cancel" });
        await stopped;
      } finally {
        value.channel.port2.close();
        if (value.worker.threadId !== -1) await value.worker.terminate();
      }
    });
  }
});

test("compressed video lookahead reaches late interleaved audio while decoded surfaces are full", async () => {
  const value = await startBlurayScenario({
    fakeScenario: "clear", playerScenario: "demux-late-audio",
    decoderBehavior: "dequeue-before-output-burst",
  });
  try {
    await waitForObserved(value.messages, messages =>
      messages.filter(m => m.type === "bluray-video-frame").length === 2 &&
      messages.filter(m => m.type === "dvd-audio-frame").length === 3);
    const snapshot = waitFor(value.worker, m => m.type === "debug-metrics");
    value.worker.postMessage({ type: "debug-snapshot" });
    const { metrics } = await snapshot;
    assert.equal(metrics.videoChunksSubmitted, 10);
    assert(metrics.videoPacketsDemuxed >= 25);
    assert(metrics.videoDemuxQueueSize <= 32);
    assert(metrics.videoDemuxBytesQueued <= 8 * 1024 * 1024);
    assert(metrics.peaks.videoFramesOutstanding <= 12);
    const stopped = waitFor(value.worker, m => m.type === "media-worker-stopped");
    value.worker.postMessage({ type: "cancel" });
    await stopped;
  } finally {
    value.channel.port2.close();
    if (value.worker.threadId !== -1) await value.worker.terminate();
  }
});
