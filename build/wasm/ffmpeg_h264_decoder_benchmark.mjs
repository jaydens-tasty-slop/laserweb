import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

import {
  fixtureMicroseconds,
  loadBlurayH264Fixture,
} from "./load_bluray_h264_fixture.mjs";

const [decoderPath, playerPath, fixturePath, iterationsText = "20", copyMode = "copy"] =
  process.argv.slice(2);
const iterations = Number(iterationsText);
if (!decoderPath || !playerPath || !fixturePath ||
    !Number.isInteger(iterations) || iterations < 1 || iterations > 1000 ||
    !new Set(["copy", "decode-only"]).has(copyMode)) {
  throw new Error(
    "usage: node ffmpeg_h264_decoder_benchmark.mjs DECODER.mjs " +
      "BLURAY-PLAYER.mjs FIXTURE.iso|STREAM.h264 [ITERATIONS] [copy|decode-only]",
  );
}

function h264AccessUnits(data) {
  const starts = [];
  for (let offset = 0; offset + 3 < data.byteLength;) {
    const prefix = data[offset] === 0 && data[offset + 1] === 0
      ? (data[offset + 2] === 1 ? 3
        : data[offset + 2] === 0 && data[offset + 3] === 1 ? 4 : 0)
      : 0;
    if (prefix === 0) {
      offset += 1;
      continue;
    }
    starts.push({ offset, payload: offset + prefix });
    offset += prefix;
  }
  const accessUnitStarts = starts.filter(start => (data[start.payload] & 0x1f) === 9);
  assert(accessUnitStarts.length > 0 && accessUnitStarts[0].offset === 0);
  return accessUnitStarts.map((start, index) => {
    const end = index + 1 < accessUnitStarts.length
      ? accessUnitStarts[index + 1].offset : data.byteLength;
    const bytes = Uint8Array.from(data.subarray(start.offset, end));
    const keyFrame = starts.some(nal => nal.offset >= start.offset && nal.offset < end &&
      (data[nal.payload] & 0x1f) === 5);
    return Object.freeze({
      data: bytes,
      keyFrame,
      pts: BigInt(index),
      dts: BigInt(index),
      duration: 1n,
      timeBaseNumerator: 1,
      timeBaseDenominator: 24,
    });
  });
}

let accessUnits;
let video;
if (fixturePath.endsWith(".h264")) {
  accessUnits = h264AccessUnits(new Uint8Array(await readFile(fixturePath)));
  video = Object.freeze({
    codedWidth: 1920,
    codedHeight: 1080,
    scanMode: 0,
    frameRateNumerator: 24,
    frameRateDenominator: 1,
  });
} else {
  ({ accessUnits, video } = await loadBlurayH264Fixture(playerPath, fixturePath));
}
const { default: createModule } = await import(pathToFileURL(decoderPath).href);
const module = await createModule();
const api = Object.freeze(Object.fromEntries([
  "open", "input_pointer", "send", "receive", "flush", "reset", "close",
  "plane_pointer", "plane_stride",
].map(name => {
  const implementation = module[`_laserweb_ffmpeg_h264_decoder_${name}`];
  assert.equal(typeof implementation, "function", `decoder is missing ${name}`);
  return [name, implementation];
})));

assert.equal(api.open(
  video.codedWidth,
  video.codedHeight,
  video.scanMode,
  video.frameRateNumerator,
  video.frameRateDenominator,
), 0);
const input = api.input_pointer();
const scratch = new Uint8Array(video.codedWidth * video.codedHeight * 3 / 2);
let checksum = 0;

function copyFrame() {
  const heap = module.HEAPU8;
  let destination = 0;
  for (const [plane, width, height] of [
    [0, video.codedWidth, video.codedHeight],
    [1, video.codedWidth / 2, video.codedHeight / 2],
    [2, video.codedWidth / 2, video.codedHeight / 2],
  ]) {
    const pointer = api.plane_pointer(plane);
    const stride = api.plane_stride(plane);
    for (let row = 0; row < height; row += 1) {
      scratch.set(
        heap.subarray(pointer + row * stride, pointer + row * stride + width),
        destination,
      );
      destination += width;
    }
  }
  checksum = (checksum + scratch[0] + scratch[scratch.byteLength - 1]) >>> 0;
}

function drain(expectEOF) {
  let frames = 0;
  for (;;) {
    const event = api.receive();
    if (event === 1) {
      if (copyMode === "copy") copyFrame();
      frames += 1;
      continue;
    }
    assert.equal(event, expectEOF ? 2 : 0);
    return frames;
  }
}

function decodeOnce() {
  let frames = 0;
  for (const unit of accessUnits) {
    module.HEAPU8.set(unit.data, input);
    const pts = fixtureMicroseconds(
      unit.pts, unit.timeBaseNumerator, unit.timeBaseDenominator,
    );
    const dts = unit.dts === -(1n << 63n) ? unit.dts : fixtureMicroseconds(
      unit.dts, unit.timeBaseNumerator, unit.timeBaseDenominator,
    );
    const duration = fixtureMicroseconds(
      unit.duration, unit.timeBaseNumerator, unit.timeBaseDenominator,
    );
    assert.equal(api.send(unit.data.byteLength, pts, dts, duration, unit.keyFrame ? 1 : 0), 0);
    frames += drain(false);
  }
  assert.equal(api.flush(), 0);
  frames += drain(true);
  assert.equal(frames, accessUnits.length);
}

for (let iteration = 0; iteration < 3; iteration += 1) {
  if (iteration > 0) assert.equal(api.reset(), 0);
  decodeOnce();
}
assert.equal(api.reset(), 0);
const start = performance.now();
for (let iteration = 0; iteration < iterations; iteration += 1) {
  if (iteration > 0) assert.equal(api.reset(), 0);
  decodeOnce();
}
const elapsedSeconds = (performance.now() - start) / 1000;
const frames = accessUnits.length * iterations;
api.close();
console.log(JSON.stringify({
  decoderPath,
  width: video.codedWidth,
  height: video.codedHeight,
  frames,
  elapsedSeconds,
  framesPerSecond: frames / elapsedSeconds,
  checksum,
  copyMode,
}));
