import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";

import { createDVDPlayer } from "../../internal/server/web/dvd-player.js";
import { attachMailbox } from "../../internal/server/web/scsi-mailbox.js";
import { SectorDevice } from "../../internal/server/web/sector-device.js";

const mailbox = attachMailbox(workerData.buffer, workerData.binding);
const device = new SectorDevice({
  mailbox,
  port: workerData.port,
  ...workerData.binding,
  capacity: workerData.capacity,
  limits: workerData.limits,
  readAheadBlocks: 32,
  readTimeoutMS: workerData.readTimeoutMS,
  clientReadEpoch: 1n,
});

let player;
let nativeModule;
try {
  const { default: createModule } = await import(workerData.moduleURL);
  let factoryOptions;
  player = await createDVDPlayer({
    device,
    readEpoch: 1n,
    async moduleFactory(options) {
      factoryOptions = Object.keys(options).sort();
      nativeModule = await createModule(options);
      return nativeModule;
    },
  });
  assert.deepEqual(factoryOptions, [
    "laserwebSectorBridgeError",
    "laserwebSectorReadBlocks",
  ]);
  assert(nativeModule.HEAPU8 instanceof Uint8Array);
  assert(nativeModule.HEAPF32 instanceof Float32Array);
  assert.equal(nativeModule.HEAPU8.buffer, nativeModule.HEAPF32.buffer);

  const opened = player.open(1);
  assert.equal(opened.currentTitle, 1);
  assert.equal(opened.titleCount, 1);
  assert.equal(opened.positionMilliseconds, 0);
  assert(opened.durationMilliseconds > 0);
  assert.equal(opened.durationSeconds, opened.durationMilliseconds / 1000);
  assert.equal(opened.seekable, true);

  const seekPositionMilliseconds = Math.max(
    1,
    Math.min(500, Math.floor(opened.durationMilliseconds / 2)),
  );
  const sought = player.seek(seekPositionMilliseconds / 1000);
  assert.equal(sought.currentTitle, 1);
  assert.equal(sought.titleCount, opened.titleCount);
  assert.equal(sought.durationMilliseconds, opened.durationMilliseconds);
  assert.equal(sought.positionMilliseconds, seekPositionMilliseconds);

  // Seeking to the exact duration is a valid scrubber position. It should
  // behave like EOF instead of asking dvdnav to locate a sector past the end.
  const ended = player.seek(opened.durationSeconds);
  assert.equal(ended.positionMilliseconds, opened.durationMilliseconds);
  assert.equal(player.pump(1).kind, "eof");

  // Selecting the sole synthetic title still exercises the native teardown,
  // IFO re-probe, and decoder reopen path without inventing fixture metadata.
  const selected = player.selectTitle(1);
  assert.deepEqual(selected, opened);
  let videoFrames = 0;
  let audioFrames = 0;
  let videoCopy = null;
  let audioCopy = null;
  let reachedEOF = false;
  for (let calls = 0; calls < 4096; calls += 1) {
    const event = player.pump(8);
    assert.equal(event.videoFrameCount, videoFrames + (event.kind === "video" ? 1 : 0));
    assert.equal(event.audioFrameCount, audioFrames + (event.kind === "audio" ? 1 : 0));
    if (event.kind === "yield") continue;
    if (event.kind === "video") {
      assert.equal(event.format, "yuv420p");
      assert.equal(event.width, 720);
      assert.equal(event.height, 480);
      assert.deepEqual(event.sampleAspectRatio, { numerator: 8, denominator: 9 });
      assert(event.timeBase.numerator > 0);
      assert(event.timeBase.denominator > 0);
      assert.equal(typeof event.pts, "bigint");
      assert.equal(typeof event.duration, "bigint");
      assert(event.planes.y instanceof Uint8Array);
      assert(event.planes.u instanceof Uint8Array);
      assert(event.planes.v instanceof Uint8Array);
      assert.equal(event.planes.y.byteLength, 720 * 480);
      assert.equal(event.planes.u.byteLength, 360 * 240);
      assert.equal(event.planes.v.byteLength, 360 * 240);
      if (videoCopy === null) videoCopy = event.planes;
      videoFrames += 1;
      continue;
    }
    if (event.kind === "audio") {
      assert.equal(event.format, "f32-planar");
      assert.equal(event.sampleRate, 48000);
      assert.equal(event.channels, 1);
      assert.equal(event.samples, 1536);
      assert.equal(event.planes.length, 1);
      assert(event.planes[0] instanceof Float32Array);
      assert.equal(event.planes[0].length, event.samples);
      assert(event.timeBase.numerator > 0);
      assert(event.timeBase.denominator > 0);
      assert.equal(typeof event.pts, "bigint");
      assert.equal(typeof event.duration, "bigint");
      if (audioCopy === null) audioCopy = event.planes[0];
      audioFrames += 1;
      continue;
    }
    if (event.kind === "eof") {
      reachedEOF = true;
      break;
    }
    throw new Error(`DVD adapter returned unknown event ${event.kind}`);
  }
  assert(reachedEOF, "DVD player did not reach EOF within the pump budget");
  assert(
    videoFrames >= 1 && videoCopy !== null,
    `DVD produced no video frames (audio=${audioFrames})`,
  );
  assert(
    audioFrames >= 1 && audioCopy !== null,
    `DVD produced no audio frames (video=${videoFrames})`,
  );
  assert(videoCopy.y.every(value => value === 16));
  assert(videoCopy.u.every(value => value === 128));
  assert(videoCopy.v.every(value => value === 128));
  const maximumMagnitude = audioCopy.reduce(
    (maximum, value) => Math.max(maximum, Math.abs(value)),
    0,
  );
  assert(
    audioCopy.every(Number.isFinite) && maximumMagnitude <= 1e-3,
    `decoded silence magnitude ${maximumMagnitude} is out of range`,
  );
  assert.equal(nativeModule._laserweb_dvd_player_video_frame_count(), videoFrames);
  assert.equal(nativeModule._laserweb_dvd_player_audio_frame_count(), audioFrames);
  assert.equal(nativeModule._laserweb_dvd_player_error_code(), 0);
  player.close();
  player.close();
  assert.equal(nativeModule._laserweb_dvd_player_video_frame_count(), 0);
  assert.equal(nativeModule._laserweb_dvd_player_audio_frame_count(), 0);

  parentPort.postMessage({
    type: "result",
    videoFrames,
    audioFrames,
    copiedVideoBytes: videoCopy.y.byteLength + videoCopy.u.byteLength +
      videoCopy.v.byteLength,
    copiedAudioSamples: audioCopy.length,
    titleCount: opened.titleCount,
    durationMilliseconds: opened.durationMilliseconds,
    seekPositionMilliseconds: sought.positionMilliseconds,
    selectedTitle: selected.currentTitle,
    lastError: nativeModule.laserwebSectorBridgeLastError ?? null,
  });
} catch (error) {
  try { player?.close(); } catch (_) {}
  parentPort.postMessage({
    type: "error",
    message: error instanceof Error ? error.stack ?? error.message : "unknown DVD failure",
  });
} finally {
  workerData.port.close();
}
