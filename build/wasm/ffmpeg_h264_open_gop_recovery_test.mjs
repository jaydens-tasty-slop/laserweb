import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const expectedFixtureSHA256 =
  "40aff65e2a3bba76427414344af5311e29fb9861566e768d367c9077534278d7";
const expectedAccessUnits = 48;
const expectedRecoveryIndex = 22;
// The first two pictures after the cut are leading open-GOP B pictures that
// still reference the discarded GOP. FFmpeg must suppress those and emit the
// remaining 24 complete pictures without treating the recoverable gap as a
// fatal packet error.
const expectedRecoveryFrames = 24;
const frameDurationMicroseconds = 41_667n;

const [mode, decoderPath, fixturePath] = process.argv.slice(2);
if (!["generated", "raw"].includes(mode) || !decoderPath || !fixturePath) {
  throw new Error(
    "usage: node ffmpeg_h264_open_gop_recovery_test.mjs " +
      "generated|raw DECODER.mjs|DECODER.wasm FIXTURE.h264",
  );
}

function startCodeLength(bytes, offset) {
  if (offset + 3 <= bytes.byteLength && bytes[offset] === 0 &&
      bytes[offset + 1] === 0 && bytes[offset + 2] === 1) return 3;
  if (offset + 4 <= bytes.byteLength && bytes[offset] === 0 &&
      bytes[offset + 1] === 0 && bytes[offset + 2] === 0 &&
      bytes[offset + 3] === 1) return 4;
  return 0;
}

function annexBNALUnits(bytes) {
  const starts = [];
  for (let offset = 0; offset + 3 <= bytes.byteLength;) {
    const prefixLength = startCodeLength(bytes, offset);
    if (prefixLength === 0) {
      offset += 1;
      continue;
    }
    const payloadOffset = offset + prefixLength;
    assert(payloadOffset < bytes.byteLength, "empty Annex-B NAL unit");
    starts.push({ offset, payloadOffset });
    offset = payloadOffset + 1;
  }
  assert(starts.length > 0 && starts[0].offset === 0,
    "fixture must start with an Annex-B start code");
  return starts.map((start, index) => ({
    ...start,
    end: index + 1 < starts.length ? starts[index + 1].offset : bytes.byteLength,
    type: bytes[start.payloadOffset] & 0x1f,
  }));
}

function accessUnits(bytes) {
  const nals = annexBNALUnits(bytes);
  const audIndexes = [];
  for (const [index, nal] of nals.entries()) {
    if (nal.type === 9) audIndexes.push(index);
  }
  assert(audIndexes.length > 0 && audIndexes[0] === 0,
    "every fixture access unit must be delimited by an AUD");
  return audIndexes.map((nalIndex, index) => {
    const nextNALIndex = index + 1 < audIndexes.length
      ? audIndexes[index + 1] : nals.length;
    const unitNALs = nals.slice(nalIndex, nextNALIndex);
    const end = nextNALIndex < nals.length
      ? nals[nextNALIndex].offset : bytes.byteLength;
    return {
      data: Uint8Array.from(bytes.subarray(unitNALs[0].offset, end)),
      nals: unitNALs,
    };
  });
}

function rbsp(bytes, nal) {
  const output = [];
  let zeroes = 0;
  for (let offset = nal.payloadOffset + 1; offset < nal.end; offset += 1) {
    const byte = bytes[offset];
    if (zeroes >= 2 && byte === 3) {
      zeroes = 0;
      continue;
    }
    output.push(byte);
    zeroes = byte === 0 ? zeroes + 1 : 0;
  }
  return Uint8Array.from(output);
}

function seiMessages(bytes, nal) {
  const payload = rbsp(bytes, nal);
  const messages = [];
  for (let offset = 0; offset < payload.byteLength;) {
    if (payload[offset] === 0x80 &&
        payload.subarray(offset + 1).every(byte => byte === 0)) break;
    let payloadType = 0;
    while (offset < payload.byteLength && payload[offset] === 0xff) {
      payloadType += 0xff;
      offset += 1;
    }
    assert(offset < payload.byteLength, "truncated SEI payload type");
    payloadType += payload[offset];
    offset += 1;
    let payloadSize = 0;
    while (offset < payload.byteLength && payload[offset] === 0xff) {
      payloadSize += 0xff;
      offset += 1;
    }
    assert(offset < payload.byteLength, "truncated SEI payload size");
    payloadSize += payload[offset];
    offset += 1;
    assert(offset <= payload.byteLength - payloadSize, "truncated SEI message");
    messages.push({
      type: payloadType,
      data: payload.slice(offset, offset + payloadSize),
    });
    offset += payloadSize;
  }
  return messages;
}

function unsignedExpGolomb(bytes, startBit = 0) {
  let bit = startBit;
  let leadingZeroes = 0;
  while (bit < bytes.byteLength * 8 &&
         ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1) === 0) {
    leadingZeroes += 1;
    bit += 1;
  }
  assert(bit < bytes.byteLength * 8 && leadingZeroes < 31,
    "invalid unsigned Exp-Golomb value");
  bit += 1;
  let suffix = 0;
  for (let index = 0; index < leadingZeroes; index += 1, bit += 1) {
    assert(bit < bytes.byteLength * 8, "truncated unsigned Exp-Golomb value");
    suffix = suffix * 2 + ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
  }
  return { value: (2 ** leadingZeroes) - 1 + suffix, nextBit: bit };
}

function sliceType(bytes, nal) {
  const payload = rbsp(bytes, nal);
  const firstMacroblock = unsignedExpGolomb(payload);
  return unsignedExpGolomb(payload, firstMacroblock.nextBit).value;
}

async function instantiateGenerated(path) {
  const { default: createModule } = await import(pathToFileURL(path).href);
  const module = await createModule();
  assert(module.HEAPU8 instanceof Uint8Array);
  return { exports: module, memory: () => module.HEAPU8, prefix: "_" };
}

async function instantiateRaw(path) {
  const compiled = await WebAssembly.compile(await readFile(path));
  const imports = {};
  let instance;
  for (const entry of WebAssembly.Module.imports(compiled)) {
    imports[entry.module] ??= {};
    if (entry.kind !== "function") {
      throw new Error(`unsupported raw decoder import ${entry.module}.${entry.name}`);
    }
    if (entry.name === "emscripten_resize_heap") {
      imports[entry.module][entry.name] = requestedBytes => {
        const memory = instance.exports.memory;
        const currentBytes = memory.buffer.byteLength;
        if (!Number.isInteger(requestedBytes) || requestedBytes <= 0) return 0;
        if (requestedBytes <= currentBytes) return 1;
        try {
          memory.grow(Math.ceil((requestedBytes - currentBytes) / 65_536));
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
  if (typeof instance.exports.emscripten_stack_init === "function") {
    instance.exports.emscripten_stack_init();
  }
  instance.exports.__wasm_call_ctors();
  return {
    exports: instance.exports,
    memory: () => new Uint8Array(instance.exports.memory.buffer),
    prefix: "",
  };
}

const fixture = new Uint8Array(await readFile(fixturePath));
assert.equal(createHash("sha256").update(fixture).digest("hex"), expectedFixtureSHA256);
const units = accessUnits(fixture);
assert.equal(units.length, expectedAccessUnits);

const recoveryIndexes = [];
for (const [index, unit] of units.entries()) {
  const types = unit.nals.map(nal => nal.type);
  const recoveryMessages = unit.nals
    .filter(nal => nal.type === 6)
    .flatMap(nal => seiMessages(fixture, nal))
    .filter(message => message.type === 6);
  if (types.includes(7) && types.includes(8) && types.includes(1) &&
      !types.includes(5) && recoveryMessages.length > 0) {
    recoveryIndexes.push({ index, recoveryMessages, types, unit });
  }
}
assert.equal(recoveryIndexes.length, 1, "fixture must have one non-IDR recovery point");
const recovery = recoveryIndexes[0];
assert.equal(recovery.index, expectedRecoveryIndex);
assert.equal(units.length - recovery.index, 26);
assert.deepEqual(recovery.types, [9, 7, 8, 6, 1]);
assert.equal(recovery.recoveryMessages.length, 1);
assert.equal(unsignedExpGolomb(recovery.recoveryMessages[0].data).value, 0,
  "recovery_frame_cnt must make the recovery picture immediately correct");
const recoverySlice = recovery.unit.nals.find(nal => nal.type === 1);
assert.equal(sliceType(fixture, recoverySlice) % 5, 2,
  "the recovery picture must be an I slice carried in a non-IDR NAL");

const decoder = mode === "generated"
  ? await instantiateGenerated(decoderPath)
  : await instantiateRaw(decoderPath);
const symbol = name => decoder.exports[
  `${decoder.prefix}laserweb_ffmpeg_h264_decoder_${name}`
];
const api = Object.freeze(Object.fromEntries([
  "open", "input_pointer", "input_capacity", "send", "receive", "flush",
  "close", "error_code", "frame_count", "width", "height", "plane_pointer",
  "plane_stride", "pts", "duration",
].map(name => {
  const implementation = symbol(name);
  assert.equal(typeof implementation, "function", `decoder is missing ${name}`);
  return [name, implementation];
})));

assert.equal(api.open(1280, 720, 0, 24, 1), 0);
assert(api.input_capacity() >= Math.max(...units.map(unit => unit.data.byteLength)));
const inputPointer = api.input_pointer();
assert(Number.isInteger(inputPointer) && inputPointer > 0);
const expectedTiming = new Map();
const outputPTS = [];

function inspectFrame() {
  assert.equal(api.width(), 1280);
  assert.equal(api.height(), 720);
  const pts = api.pts();
  assert(expectedTiming.has(pts), `unexpected recovered frame PTS ${pts}`);
  assert.equal(api.duration(), expectedTiming.get(pts));
  assert(!outputPTS.includes(pts), `duplicate recovered frame PTS ${pts}`);
  outputPTS.push(pts);
  const memory = decoder.memory();
  for (const [plane, width, height] of [
    [0, 1280, 720], [1, 640, 360], [2, 640, 360],
  ]) {
    const pointer = api.plane_pointer(plane);
    const stride = api.plane_stride(plane);
    assert(Number.isInteger(pointer) && pointer > 0);
    assert(Number.isInteger(stride) && stride >= width);
    assert(pointer <= memory.byteLength - ((height - 1) * stride + width));
    assert(memory.subarray(pointer, pointer + width).some(value => value !== 0));
  }
}

function receiveUntil(terminal) {
  for (let calls = 0; calls < 64; calls += 1) {
    const event = api.receive();
    if (event === 1) {
      inspectFrame();
      continue;
    }
    assert.equal(event, terminal,
      `unexpected recovery receive event ${event}; decoder error ${api.error_code()}`);
    return;
  }
  assert.fail("open-GOP recovery exceeded the receive budget");
}

for (const [index, unit] of units.slice(recovery.index).entries()) {
  const pts = BigInt(index) * frameDurationMicroseconds;
  expectedTiming.set(pts, frameDurationMicroseconds);
  const memory = decoder.memory();
  memory.set(unit.data, inputPointer);
  assert.equal(
    api.send(unit.data.byteLength, pts, pts, frameDurationMicroseconds, 0),
    0,
    `decoder rejected recovery access unit ${index}; error ${api.error_code()}`,
  );
  const wipedMemory = decoder.memory();
  assert(wipedMemory.subarray(inputPointer, inputPointer + unit.data.byteLength)
    .every(byte => byte === 0));
  receiveUntil(0);
}
assert.equal(api.flush(), 0);
receiveUntil(2);
assert.equal(outputPTS.length, expectedRecoveryFrames);
assert.equal(api.frame_count(), expectedRecoveryFrames);
assert.equal(new Set(outputPTS).size, expectedRecoveryFrames);
assert.equal(api.error_code(), 0);
assert(decoder.memory().byteLength <= 192 * 1024 * 1024);
api.close();

console.log(
  `${mode} FFmpeg H.264 decoder recovered ${outputPTS.length} frames from ` +
    "a non-IDR open-GOP recovery point without false keyframe labeling",
);
