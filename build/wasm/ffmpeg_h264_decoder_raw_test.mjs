import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  fixtureMicroseconds,
  loadBlurayH264Fixture,
} from "./load_bluray_h264_fixture.mjs";

const [wasmPath, playerModulePath, fixturePath] = process.argv.slice(2);
if (!wasmPath || !playerModulePath || !fixturePath) {
  throw new Error(
    "usage: node ffmpeg_h264_decoder_raw_test.mjs DECODER.wasm " +
      "BLURAY-PLAYER.mjs FIXTURE.iso",
  );
}

const { accessUnits, video } = await loadBlurayH264Fixture(
  playerModulePath, fixturePath,
);
const compiled = await WebAssembly.compile(await readFile(wasmPath));
const moduleImports = WebAssembly.Module.imports(compiled);
const forbiddenHostImport = /(^|_)(fd|path|file|open|close|read|write|seek|sync|stat|ioctl|fcntl|getdents|socket|connect|accept|bind|listen|send|recv|pthread|thread|futex)(_|$)/i;
for (const entry of moduleImports) {
  assert.equal(entry.kind, "function", `unsupported raw import ${entry.name}`);
  assert.equal(
    forbiddenHostImport.test(entry.name),
    false,
    `decoder-only WASM imports forbidden host capability ${entry.module}.${entry.name}`,
  );
}

const imports = {};
let instance;
for (const entry of moduleImports) {
  imports[entry.module] ??= {};
  if (entry.name === "emscripten_resize_heap") {
    imports[entry.module][entry.name] = requestedBytes => {
      assert(Number.isInteger(requestedBytes) && requestedBytes > 0);
      const memory = instance.exports.memory;
      const currentBytes = memory.buffer.byteLength;
      if (requestedBytes <= currentBytes) return 1;
      try {
        memory.grow(Math.ceil((requestedBytes - currentBytes) / 65536));
        return 1;
      } catch {
        return 0;
      }
    };
  } else if (entry.name === "_abort_js") {
    imports[entry.module][entry.name] = () => {
      throw new Error("raw standalone H.264 decoder aborted");
    };
  } else {
    throw new Error(`unexpected raw decoder import ${entry.module}.${entry.name}`);
  }
}

instance = await WebAssembly.instantiate(compiled, imports);
const api = instance.exports;
for (const name of [
  "memory",
  "__wasm_call_ctors",
  "laserweb_ffmpeg_h264_decoder_open",
  "laserweb_ffmpeg_h264_decoder_input_pointer",
  "laserweb_ffmpeg_h264_decoder_send",
  "laserweb_ffmpeg_h264_decoder_receive",
  "laserweb_ffmpeg_h264_decoder_flush",
  "laserweb_ffmpeg_h264_decoder_close",
  "laserweb_ffmpeg_h264_decoder_plane_pointer",
  "laserweb_ffmpeg_h264_decoder_plane_stride",
  "laserweb_ffmpeg_h264_decoder_interlaced",
  "laserweb_ffmpeg_h264_decoder_top_field_first",
  "laserweb_ffmpeg_h264_decoder_pts",
  "laserweb_ffmpeg_h264_decoder_duration",
]) {
  assert(name in api, `raw decoder is missing export ${name}`);
}
if (typeof api.emscripten_stack_init === "function") api.emscripten_stack_init();
api.__wasm_call_ctors();

for (const mode of [
  [1920, 1080, 1, 30000, 1001], [1920, 1080, 1, 25, 1],
  [1920, 1080, 0, 24000, 1001], [1920, 1080, 0, 24, 1],
  [1440, 1080, 1, 30000, 1001], [1440, 1080, 1, 25, 1],
  [1440, 1080, 0, 24000, 1001], [1440, 1080, 0, 24, 1],
  [1280, 720, 0, 60000, 1001], [1280, 720, 0, 50, 1],
  [1280, 720, 0, 24000, 1001], [1280, 720, 0, 24, 1],
  [720, 480, 1, 30000, 1001], [720, 576, 1, 25, 1],
]) {
  assert.equal(
    api.laserweb_ffmpeg_h264_decoder_open(...mode),
    0,
    `raw decoder rejected legal BDMV mode ${mode.join("/")}`,
  );
  api.laserweb_ffmpeg_h264_decoder_close();
}
assert.equal(api.laserweb_ffmpeg_h264_decoder_open(
  video.codedWidth,
  video.codedHeight,
  video.scanMode,
  video.frameRateNumerator,
  video.frameRateDenominator,
), 0);
const inputPointer = api.laserweb_ffmpeg_h264_decoder_input_pointer();
assert(inputPointer > 0);
const outputPTS = [];
const durationByPTS = new Map();
let interlacedFrames = 0;
let topFieldFirstFrames = 0;

function inspectFrame() {
  assert.equal(api.laserweb_ffmpeg_h264_decoder_width(), video.codedWidth);
  assert.equal(api.laserweb_ffmpeg_h264_decoder_height(), video.codedHeight);
  const interlaced = api.laserweb_ffmpeg_h264_decoder_interlaced();
  assert(interlaced === 0 || interlaced === 1);
  const topFieldFirst = api.laserweb_ffmpeg_h264_decoder_top_field_first();
  assert(topFieldFirst === 0 || topFieldFirst === 1);
  interlacedFrames += interlaced;
  topFieldFirstFrames += topFieldFirst;
  const pts = api.laserweb_ffmpeg_h264_decoder_pts();
  assert.equal(api.laserweb_ffmpeg_h264_decoder_duration(), durationByPTS.get(pts));
  outputPTS.push(pts);
  const memory = new Uint8Array(api.memory.buffer);
  for (const [plane, width, height] of [
    [0, video.codedWidth, video.codedHeight],
    [1, video.codedWidth / 2, video.codedHeight / 2],
    [2, video.codedWidth / 2, video.codedHeight / 2],
  ]) {
    const pointer = api.laserweb_ffmpeg_h264_decoder_plane_pointer(plane);
    const stride = api.laserweb_ffmpeg_h264_decoder_plane_stride(plane);
    assert(pointer > 0 && stride >= width);
    assert(pointer <= memory.byteLength - ((height - 1) * stride + width));
    assert(memory.subarray(pointer, pointer + width).some(value => value !== 0));
  }
}

function receiveUntil(expectedTerminal) {
  for (let calls = 0; calls < 64; calls += 1) {
    const event = api.laserweb_ffmpeg_h264_decoder_receive();
    if (event === 1) {
      inspectFrame();
      continue;
    }
    assert.equal(event, expectedTerminal);
    return;
  }
  assert.fail("raw decoder exceeded receive budget");
}

for (const unit of accessUnits) {
  const memory = new Uint8Array(api.memory.buffer);
  memory.set(unit.data, inputPointer);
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
  assert.equal(api.laserweb_ffmpeg_h264_decoder_send(
    unit.data.byteLength, pts, dts, duration, unit.keyFrame ? 1 : 0,
  ), 0);
  receiveUntil(0);
}
assert.equal(api.laserweb_ffmpeg_h264_decoder_flush(), 0);
receiveUntil(2);
assert.equal(outputPTS.length, accessUnits.length);
assert(outputPTS.every((value, index) => index === 0 || value > outputPTS[index - 1]));
assert(accessUnits.some((unit, index) => index > 0 && unit.pts < accessUnits[index - 1].pts),
  "raw input fixture must exercise B-frame decode order");
assert.equal(api.laserweb_ffmpeg_h264_decoder_frame_count(), accessUnits.length);
assert.equal(interlacedFrames, video.scanMode === 1 ? accessUnits.length : 0);
assert.equal(topFieldFirstFrames, video.scanMode === 1 ? accessUnits.length : 0);
assert(api.memory.buffer.byteLength <= 192 * 1024 * 1024);
api.laserweb_ffmpeg_h264_decoder_close();

console.log(
  `raw decoder-only WASM path passed with ${moduleImports.length} safe imports and ` +
    `${outputPTS.length} presentation-ordered ${video.codedWidth}x${video.codedHeight} ` +
    `${video.scanMode === 1 ? "interlaced" : "progressive"} H.264 frames`,
);
