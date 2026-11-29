import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  fixtureMicroseconds,
  loadBlurayH264Fixture,
} from "./load_bluray_h264_fixture.mjs";

const [modulePath, wasmPath, playerModulePath, fixturePath] = process.argv.slice(2);
if (!modulePath || !wasmPath || !playerModulePath || !fixturePath) {
  throw new Error(
    "usage: node ffmpeg_h264_decoder_test.mjs DECODER.mjs DECODER.wasm " +
      "BLURAY-PLAYER.mjs FIXTURE.iso",
  );
}
await Promise.all([
  access(modulePath), access(wasmPath), access(playerModulePath), access(fixturePath),
]);
if (!modulePath.endsWith(".mjs") ||
    resolve(modulePath.slice(0, -4) + ".wasm") !== resolve(wasmPath)) {
  throw new Error("generated H.264 decoder .mjs/.wasm pair must be adjacent");
}

const { accessUnits, video } = await loadBlurayH264Fixture(
  playerModulePath, fixturePath,
);
const { default: createModule } = await import(pathToFileURL(modulePath).href);
const module = await createModule();
assert(module.HEAPU8 instanceof Uint8Array);

const api = Object.freeze({
  open: module._laserweb_ffmpeg_h264_decoder_open,
  inputPointer: module._laserweb_ffmpeg_h264_decoder_input_pointer,
  inputCapacity: module._laserweb_ffmpeg_h264_decoder_input_capacity,
  send: module._laserweb_ffmpeg_h264_decoder_send,
  receive: module._laserweb_ffmpeg_h264_decoder_receive,
  flush: module._laserweb_ffmpeg_h264_decoder_flush,
  reset: module._laserweb_ffmpeg_h264_decoder_reset,
  close: module._laserweb_ffmpeg_h264_decoder_close,
  errorCode: module._laserweb_ffmpeg_h264_decoder_error_code,
  frameCount: module._laserweb_ffmpeg_h264_decoder_frame_count,
  width: module._laserweb_ffmpeg_h264_decoder_width,
  height: module._laserweb_ffmpeg_h264_decoder_height,
  interlaced: module._laserweb_ffmpeg_h264_decoder_interlaced,
  topFieldFirst: module._laserweb_ffmpeg_h264_decoder_top_field_first,
  keyFrame: module._laserweb_ffmpeg_h264_decoder_key_frame,
  planePointer: module._laserweb_ffmpeg_h264_decoder_plane_pointer,
  planeStride: module._laserweb_ffmpeg_h264_decoder_plane_stride,
  pts: module._laserweb_ffmpeg_h264_decoder_pts,
  duration: module._laserweb_ffmpeg_h264_decoder_duration,
});
assert(Object.values(api).every(value => typeof value === "function"));

// Open every H.264 mode in the frozen conventional 2D BDMV matrix, then
// reject nearby modes that do not exist in that matrix.
const legalModes = [
  [1920, 1080, 1, 30000, 1001],
  [1920, 1080, 1, 25, 1],
  [1920, 1080, 0, 24000, 1001],
  [1920, 1080, 0, 24, 1],
  [1440, 1080, 1, 30000, 1001],
  [1440, 1080, 1, 25, 1],
  [1440, 1080, 0, 24000, 1001],
  [1440, 1080, 0, 24, 1],
  [1280, 720, 0, 60000, 1001],
  [1280, 720, 0, 50, 1],
  [1280, 720, 0, 24000, 1001],
  [1280, 720, 0, 24, 1],
  [720, 480, 1, 30000, 1001],
  [720, 576, 1, 25, 1],
];
for (const mode of legalModes) {
  assert.equal(api.open(...mode), 0, `legal BDMV mode was rejected: ${mode.join("/")}`);
  api.close();
}
assert.equal(api.open(3840, 2160, 0, 24, 1), -2);
api.close();
assert.equal(api.open(1920, 1080, 0, 60, 1), -2);
api.close();
assert.equal(api.open(
  video.codedWidth,
  video.codedHeight,
  video.scanMode,
  video.frameRateNumerator,
  video.frameRateDenominator,
), 0);
assert.equal(api.inputCapacity(), 4 * 1024 * 1024);
const inputPointer = api.inputPointer();
assert(Number.isInteger(inputPointer) && inputPointer > 0);

// A malformed non-Annex-B packet is rejected before FFmpeg sees it, and its
// bytes are wiped without poisoning a later valid decode.
module.HEAPU8.set([1, 2, 3, 4], inputPointer);
assert.equal(api.send(4, 0n, -(1n << 63n), 41_666n, 1), -2);
assert.deepEqual(
  [...module.HEAPU8.subarray(inputPointer, inputPointer + 4)],
  [0, 0, 0, 0],
);
assert.equal(api.reset(), 0);

const durationByPTS = new Map();
const decodedPTS = [];
const outputDurations = [];
let decodedKeyFrames = 0;
let decodedInterlacedFrames = 0;
let decodedTopFieldFirstFrames = 0;
let lumaChecksum = 0;

function copyPlane(plane, width, height) {
  const pointer = api.planePointer(plane);
  const stride = api.planeStride(plane);
  const heap = module.HEAPU8;
  assert(Number.isInteger(pointer) && pointer > 0);
  assert(Number.isInteger(stride) && stride >= width && stride <= 8192);
  assert(pointer <= heap.byteLength - ((height - 1) * stride + width));
  const copy = new Uint8Array(width * height);
  for (let row = 0; row < height; row += 1) {
    copy.set(heap.subarray(pointer + row * stride, pointer + row * stride + width), row * width);
  }
  return copy;
}

function inspectFrame() {
  assert.equal(api.width(), video.codedWidth);
  assert.equal(api.height(), video.codedHeight);
  const interlaced = api.interlaced();
  const topFieldFirst = api.topFieldFirst();
  assert(interlaced === 0 || interlaced === 1);
  assert(topFieldFirst === 0 || topFieldFirst === 1);
  decodedInterlacedFrames += interlaced;
  decodedTopFieldFirstFrames += topFieldFirst;
  const pts = api.pts();
  const duration = api.duration();
  assert.equal(typeof pts, "bigint");
  assert.equal(typeof duration, "bigint");
  assert.equal(duration, durationByPTS.get(pts), `duration did not follow AU PTS ${pts}`);
  const chromaWidth = video.codedWidth / 2;
  const chromaHeight = video.codedHeight / 2;
  const y = copyPlane(0, video.codedWidth, video.codedHeight);
  const u = copyPlane(1, chromaWidth, chromaHeight);
  const v = copyPlane(2, chromaWidth, chromaHeight);
  assert(y.some(value => value !== 0));
  assert(u.some(value => value !== 0));
  assert(v.some(value => value !== 0));
  for (let index = 0; index < y.length; index += 4096) lumaChecksum += y[index];
  decodedPTS.push(pts);
  outputDurations.push(duration);
  decodedKeyFrames += api.keyFrame();
}

function receiveUntilInput() {
  for (let calls = 0; calls < 64; calls += 1) {
    const event = api.receive();
    if (event === 1) {
      inspectFrame();
      continue;
    }
    assert.equal(event, 0, `unexpected decoder receive event ${event}`);
    return;
  }
  assert.fail("decoder did not request input within receive budget");
}

for (const unit of accessUnits) {
  const pts = fixtureMicroseconds(
    unit.pts, unit.timeBaseNumerator, unit.timeBaseDenominator,
  );
  const dts = unit.dts === -(1n << 63n) ? unit.dts : fixtureMicroseconds(
    unit.dts, unit.timeBaseNumerator, unit.timeBaseDenominator,
  );
  const duration = fixtureMicroseconds(
    unit.duration, unit.timeBaseNumerator, unit.timeBaseDenominator,
  );
  assert(!durationByPTS.has(pts));
  durationByPTS.set(pts, duration);
  assert(unit.data.byteLength <= api.inputCapacity());
  module.HEAPU8.set(unit.data, inputPointer);
  assert.equal(api.send(unit.data.byteLength, pts, dts, duration, unit.keyFrame ? 1 : 0), 0);
  assert(module.HEAPU8.subarray(inputPointer, inputPointer + unit.data.byteLength)
    .every(value => value === 0));
  receiveUntilInput();
}

assert.equal(api.flush(), 0);
let sawEOF = false;
for (let calls = 0; calls < 64; calls += 1) {
  const event = api.receive();
  if (event === 1) {
    inspectFrame();
    continue;
  }
  assert.equal(event, 2, `unexpected drain event ${event}`);
  sawEOF = true;
  break;
}
assert(sawEOF);
assert.equal(decodedPTS.length, accessUnits.length);
assert.equal(api.frameCount(), accessUnits.length);
assert(decodedPTS.every((value, index) => index === 0 || value > decodedPTS[index - 1]),
  "decoded B-frame fixture must be emitted in presentation order");
assert(accessUnits.some((unit, index) => index > 0 && unit.pts < accessUnits[index - 1].pts),
  "input fixture must arrive in non-monotonic PTS/decode order");
assert.equal(decodedKeyFrames, 1);
assert.equal(decodedInterlacedFrames, video.scanMode === 1 ? accessUnits.length : 0);
assert.equal(decodedTopFieldFirstFrames, video.scanMode === 1 ? accessUnits.length : 0);
assert(outputDurations.every(duration => duration > 0n));
assert(lumaChecksum > 0);
assert(module.HEAPU8.buffer.byteLength <= 192 * 1024 * 1024);
api.close();
assert.equal(api.frameCount(), 0);
assert.equal(api.inputPointer(), 0);
assert.equal(api.errorCode(), 0);

console.log(
  `standalone FFmpeg H.264 fallback decoded ${decodedPTS.length} ` +
    `${video.codedWidth}x${video.codedHeight} ` +
    `${video.scanMode === 1 ? "interlaced" : "progressive"} B-frame AUs ` +
    `in presentation order (checksum ${lumaChecksum})`,
);
