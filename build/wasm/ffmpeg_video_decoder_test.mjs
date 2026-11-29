import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import {
  fixtureMicroseconds,
  loadBlurayVideoFixture,
} from "./load_bluray_video_fixture.mjs";

const [kind, decoderPath, playerModulePath, fixturePath] = process.argv.slice(2);
if (!['generated', 'raw'].includes(kind) || !decoderPath ||
    !playerModulePath || !fixturePath) {
  throw new Error(
    "usage: node ffmpeg_video_decoder_test.mjs generated|raw " +
      "DECODER.{mjs,wasm} BLURAY-PLAYER.mjs FIXTURE.iso",
  );
}

const exportNames = Object.freeze([
  "open", "input_pointer", "input_capacity", "send", "receive", "flush",
  "reset", "close", "error_code", "codec", "frame_count", "width", "height",
  "interlaced", "top_field_first", "sample_aspect_ratio_numerator",
  "sample_aspect_ratio_denominator", "key_frame", "pixel_format", "bit_depth",
  "bytes_per_sample", "plane_pointer", "plane_stride", "plane_width",
  "plane_height", "plane_row_bytes", "pts", "duration",
]);

async function loadGenerated() {
  const { default: factory } = await import(pathToFileURL(decoderPath).href);
  const module = await factory();
  const api = {};
  for (const suffix of exportNames) {
    const implementation = module[`_laserweb_ffmpeg_video_decoder_${suffix}`];
    assert.equal(typeof implementation, "function", `missing generated export ${suffix}`);
    api[suffix] = implementation.bind(module);
  }
  return { api, memory: () => module.HEAPU8, importCount: null };
}

async function loadRaw() {
  const compiled = await WebAssembly.compile(await readFile(decoderPath));
  const moduleImports = WebAssembly.Module.imports(compiled);
  const forbidden = /(^|_)(fd|path|file|open|close|read|write|seek|sync|stat|ioctl|fcntl|getdents|socket|connect|accept|bind|listen|send|recv|pthread|thread|futex)(_|$)/i;
  const imports = {};
  let instance;
  for (const entry of moduleImports) {
    assert.equal(entry.kind, "function", `unsupported raw import ${entry.name}`);
    assert.equal(forbidden.test(entry.name), false,
      `decoder-only WASM imports forbidden capability ${entry.module}.${entry.name}`);
    imports[entry.module] ??= {};
    if (entry.name === "emscripten_resize_heap") {
      imports[entry.module][entry.name] = requestedBytes => {
        assert(Number.isInteger(requestedBytes) && requestedBytes > 0);
        const memory = instance.exports.memory;
        if (requestedBytes <= memory.buffer.byteLength) return 1;
        try {
          memory.grow(Math.ceil((requestedBytes - memory.buffer.byteLength) / 65536));
          return 1;
        } catch {
          return 0;
        }
      };
    } else if (entry.name === "_abort_js") {
      imports[entry.module][entry.name] = () => {
        throw new Error("raw standalone video decoder aborted");
      };
    } else {
      throw new Error(`unexpected raw decoder import ${entry.module}.${entry.name}`);
    }
  }
  instance = await WebAssembly.instantiate(compiled, imports);
  if (typeof instance.exports.emscripten_stack_init === "function") {
    instance.exports.emscripten_stack_init();
  }
  instance.exports.__wasm_call_ctors();
  const api = {};
  for (const suffix of exportNames) {
    const implementation = instance.exports[`laserweb_ffmpeg_video_decoder_${suffix}`];
    assert.equal(typeof implementation, "function", `missing raw export ${suffix}`);
    api[suffix] = implementation;
  }
  return {
    api,
    memory: () => new Uint8Array(instance.exports.memory.buffer),
    importCount: moduleImports.length,
  };
}

const loaded = kind === "generated" ? await loadGenerated() : await loadRaw();
const { api } = loaded;
const malformed = Uint8Array.of(0, 0, 1, 0xff, 0, 0, 0, 0);
const smokeModes = Object.freeze([
  [1, 1920, 1080, 0, 24, 1, 8],
  [2, 3840, 2160, 0, 24, 1, 8],
  [2, 3840, 2160, 0, 24, 1, 10],
  [2, 1920, 1080, 0, 60, 1, 10],
  [3, 1920, 1080, 0, 24, 1, 8],
  [4, 1920, 1080, 0, 24, 1, 8],
  [4, 720, 480, 1, 30000, 1001, 8],
  [5, 352, 240, 0, 30000, 1001, 8],
]);
for (const mode of smokeModes) {
  assert.equal(api.open(...mode), 0, `decoder rejected legal mode ${mode.join("/")}`);
  assert.equal(api.codec(), mode[0]);
  const pointer = api.input_pointer();
  assert(pointer > 0);
  loaded.memory().set(malformed, pointer);
  assert.equal(api.send(malformed.byteLength, 0n, 0n, 40000n, 0), -2,
    `codec ${mode[0]} accepted malformed elementary-stream data`);
  assert.equal(api.error_code(), 2);
  assert(loaded.memory().subarray(pointer, pointer + malformed.byteLength)
    .every(value => value === 0));
  api.close();
}
assert.equal(api.open(99, 1920, 1080, 0, 24, 1, 8), -2);
assert.equal(api.open(2, 3840, 2160, 1, 24, 1, 10), -2);
assert.equal(api.open(2, 3840, 2160, 0, 30000, 1001, 10), -2);
assert.equal(api.open(1, 1920, 1080, 0, 24, 1, 10), -2);
api.close();

const { accessUnits, video } = await loadBlurayVideoFixture(
  playerModulePath, fixturePath,
);
assert.equal(api.open(
  video.codec, video.codedWidth, video.codedHeight, video.scanMode,
  video.frameRateNumerator, video.frameRateDenominator, video.bitDepth,
), 0);
assert.equal(api.input_capacity(), 4 * 1024 * 1024);
const inputPointer = api.input_pointer();
assert(inputPointer > 0);

const outputPTS = [];
const durationByPTS = new Map();
let checksummedBytes = 0;
let keyFrames = 0;
let interlacedFrames = 0;

function inspectFrame() {
  assert.equal(api.codec(), video.codec);
  assert.equal(api.width(), video.codedWidth);
  assert.equal(api.height(), video.codedHeight);
  assert.equal(api.bit_depth(), video.bitDepth);
  assert.equal(api.bytes_per_sample(), video.bitDepth === 10 ? 2 : 1);
  assert.equal(api.pixel_format(), video.bitDepth === 10 ? 2 : 1);
  const pts = api.pts();
  assert.equal(typeof pts, "bigint");
  assert.equal(api.duration(), durationByPTS.get(pts));
  outputPTS.push(pts);
  keyFrames += api.key_frame();
  interlacedFrames += api.interlaced();
  const memory = loaded.memory();
  for (let plane = 0; plane < 3; plane += 1) {
    const width = plane === 0 ? video.codedWidth : video.codedWidth / 2;
    const height = plane === 0 ? video.codedHeight : video.codedHeight / 2;
    const rowBytes = width * (video.bitDepth === 10 ? 2 : 1);
    const pointer = api.plane_pointer(plane);
    const stride = api.plane_stride(plane);
    assert.equal(api.plane_width(plane), width);
    assert.equal(api.plane_height(plane), height);
    assert.equal(api.plane_row_bytes(plane), rowBytes);
    assert(pointer > 0 && stride >= rowBytes);
    assert(pointer <= memory.byteLength - ((height - 1) * stride + rowBytes));
    const row = memory.subarray(pointer, pointer + rowBytes);
    assert(row.some(value => value !== 0));
    checksummedBytes += row.reduce((sum, value) => (sum + value) >>> 0, 0);
    if (video.bitDepth === 10) {
      const view = new DataView(row.buffer, row.byteOffset, row.byteLength);
      for (let offset = 0; offset < Math.min(row.byteLength, 128); offset += 2) {
        assert(view.getUint16(offset, true) <= 1023,
          "Main10 plane must retain native little-endian 10-bit samples");
      }
    }
  }
}

function receiveUntil(terminal) {
  for (let calls = 0; calls < 128; calls += 1) {
    const event = api.receive();
    if (event === 1) {
      inspectFrame();
      continue;
    }
    assert.equal(event, terminal, `unexpected receive event ${event}`);
    return;
  }
  assert.fail("decoder exceeded bounded receive-call budget");
}

for (const unit of accessUnits) {
  const memory = loaded.memory();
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
  assert.equal(api.send(
    unit.data.byteLength, pts, dts, duration, unit.keyFrame ? 1 : 0,
  ), 0);
  assert(loaded.memory().subarray(inputPointer, inputPointer + unit.data.byteLength)
    .every(value => value === 0));
  receiveUntil(0);
}
assert.equal(api.flush(), 0);
receiveUntil(2);
assert.equal(outputPTS.length, accessUnits.length);
assert.deepEqual(
  outputPTS.map(String).sort(),
  [...durationByPTS.keys()].map(String).sort(),
  "decoded fixture must preserve every presentation timestamp exactly once",
);
assert.equal(api.frame_count(), accessUnits.length);
assert.equal(keyFrames, 1);
assert.equal(interlacedFrames, video.scanMode === 1 ? accessUnits.length : 0);
assert(checksummedBytes > 0);
assert(loaded.memory().byteLength <= 512 * 1024 * 1024);
api.close();
assert.equal(api.codec(), 0);
assert.equal(api.input_pointer(), 0);
assert.equal(api.frame_count(), 0);
assert.equal(api.error_code(), 0);

console.log(
  `${kind} codec-neutral fallback decoded ${outputPTS.length} ` +
    `${video.codedWidth}x${video.codedHeight} ${video.bitDepth}-bit ` +
    `${video.codecName} frames with ${loaded.importCount ?? "generated"} safe imports`,
);
