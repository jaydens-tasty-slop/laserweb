import assert from "node:assert/strict";
import test from "node:test";
import { createPlaybackHealth, playbackWarnings } from "../web/playback-health.js";

function fixture() {
  const warnings = [];
  const monitor = createPlaybackHealth({ onWarning: value => warnings.push(value) });
  const connection = {};
  const audioTarget = 48000 * 6;
  const byteRate = 8 * 1024 * 1024;
  let decoded = 0, submitted = 0, samples = 0, rendered = 0, readBytes = 0, waitMS = 0, driveMS = 0, readBusyMS = 0;
  function sample(seconds, overrides = {}) {
    const rate = { decoded: 24, submitted: 24, rendered: 24, audio: 1,
      read: 1, wait: 0.02, drive: 0.01, buffered: 0.5, audioBuffered: 0.5,
      queued: 0, readBusy: 0.1, ...overrides };
    decoded += rate.decoded;
    submitted += rate.submitted;
    samples += audioTarget * rate.audio;
    rendered += rate.rendered;
    readBytes += byteRate * rate.read;
    waitMS += 1000 * rate.wait;
    driveMS += 1000 * rate.drive;
    readBusyMS += 1000 * rate.readBusy;
    monitor.observeTransport({ dataInBytes: readBytes, readTiming: { roundTripMilliseconds: readBusyMS } });
    monitor.observeMedia({ videoFramesDecoded: decoded, videoChunksSubmitted: submitted,
      audioSamplesDecoded: samples, videoDecodeQueueSize: rate.queued,
      buffering: { byteRate, bufferedBytes: byteRate * rate.buffered },
      readPerformance: { readBytes, waitMilliseconds: waitMS, serviceMilliseconds: driveMS } });
    monitor.sample(seconds * 1000, { active: true, connection, epoch: 1,
      videoRendered: rendered, videoTargetFPS: 24, audioTargetSamplesPerSecond: audioTarget,
      audioBufferedSeconds: rate.audioBuffered, ...overrides.state });
  }
  return { monitor, warnings, sample };
}

const scenarios = {
  network: { decoded: 12, submitted: 12, rendered: 8, read: 0.5,
    wait: 0.4, drive: 0.03, buffered: 0, audioBuffered: 0.02, audio: 0.5 },
  video: { decoded: 16, submitted: 24, rendered: 16, queued: 4 },
  audio: { rendered: 16, audio: 0.5, audioBuffered: 0.02 },
  boat: { decoded: 20, submitted: 20, rendered: 16, buffered: 0.05 },
};

for (const [kind, scenario] of Object.entries(scenarios)) {
  test(`sustained ${kind} bottleneck shows its warning and clears after recovery`, () => {
    const f = fixture();
    for (let s = 0; s <= 5; s++) f.sample(s, scenario);
    assert.deepEqual(f.warnings, [], "startup should not warn");
    for (let s = 6; s <= 14; s++) f.sample(s, scenario);
    assert.deepEqual(f.warnings, [kind]);
    for (let s = 15; s <= 26; s++) f.sample(s);
    assert.deepEqual(f.warnings, [kind, null]);
    assert(playbackWarnings[kind].label && playbackWarnings[kind].explanation);
  });
}

test("brief stalls and near-target decoding do not produce a warning", () => {
  const f = fixture();
  for (let s = 0; s <= 7; s++) f.sample(s);
  for (let s = 8; s <= 9; s++) f.sample(s, scenarios.network);
  for (let s = 10; s <= 25; s++) f.sample(s, { decoded: 22, submitted: 22, rendered: 22 });
  assert.deepEqual(f.warnings, []);
});

test("slow optical reads do not blame the network", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, { ...scenarios.network, drive: 0.4 });
  assert.deepEqual(f.warnings, ["boat"]);
});

test("independent refill saturation warns about supply even when consumer waits are short", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, {
    ...scenarios.network, wait: 0.01, readBusy: 0.75,
  });
  assert.deepEqual(f.warnings, ["network"]);
});

test("late bursts blame read supply when decoding meets its average target", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, {
    ...scenarios.network, decoded: 24, submitted: 24, wait: 0, readBusy: 0.75,
  });
  assert.deepEqual(f.warnings, ["network"]);
});

test("a thin buffer without slow supply does not blame the network", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, {
    ...scenarios.boat, read: 1.1, wait: 0, readBusy: 0.75,
  });
  assert.deepEqual(f.warnings, ["boat"]);
});

test("read stalls identify network supply when starvation caps the measured demand", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, {
    ...scenarios.network, decoded: 24, submitted: 24, read: 1,
    wait: 0.25, readBusy: 0.85,
  });
  assert.deepEqual(f.warnings, ["network"]);
});

test("busy slow optical reads do not blame the connection", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, {
    ...scenarios.network, wait: 0.01, readBusy: 0.9, drive: 0.4,
  });
  assert.deepEqual(f.warnings, ["boat"]);
});

test("a saturated read path with recurring short waits identifies network supply", () => {
  const f = fixture();
  for (let s = 0; s <= 18; s++) f.sample(s, {
    ...scenarios.network, decoded: 24, submitted: 24, read: 0.94,
    wait: s % 2 ? 0.08 : 0.16, readBusy: 0.85, buffered: s % 2 ? 0.35 : 0.04,
  });
  assert.deepEqual(f.warnings, ["network"],
    "short consumer waits must not repeatedly reset the known supply shortage to bigger boat");
});

test("short waits without a saturated read path do not blame the connection", () => {
  const f = fixture();
  for (let s = 0; s <= 18; s++) f.sample(s, {
    ...scenarios.boat, read: 1, wait: 0.08, readBusy: 0.3,
  });
  assert.deepEqual(f.warnings, ["boat"]);
});

test("audio starvation warns even when video still renders at its target", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, { audio: 0.5, audioBuffered: 0.02 });
  assert.deepEqual(f.warnings, ["audio"]);
});

test("pause clears the warning and resume or seek gets a fresh grace period", () => {
  const f = fixture();
  for (let s = 0; s <= 14; s++) f.sample(s, scenarios.video);
  f.sample(15, { ...scenarios.video, state: { active: false } });
  assert.deepEqual(f.warnings, ["video", null]);
  for (let s = 16; s <= 23; s++) f.sample(s, scenarios.video);
  assert.deepEqual(f.warnings, ["video", null]);
  f.sample(24, { ...scenarios.video, state: { epoch: 2 } });
  assert.deepEqual(f.warnings, ["video", null]);
});

test("native A/V does not treat its opaque decoder counters as slow decoding", () => {
  const f = fixture();
  for (let s = 0; s <= 18; s++) f.sample(s, {
    decoded: 0, submitted: 0, audioBuffered: 6, state: {nativeTimeline: true},
  });
  assert.deepEqual(f.warnings, []);
});

test("native buffer starvation still identifies a saturated read supply", () => {
  const f = fixture();
  for (let s = 0; s <= 18; s++) f.sample(s, {
    ...scenarios.network, decoded: 0, submitted: 0, readBusy: 0.85,
    state: {nativeTimeline: true},
  });
  assert.deepEqual(f.warnings, ["network"]);
});
