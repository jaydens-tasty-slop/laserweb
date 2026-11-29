import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const [kind, decoderPath, ...packetArguments] = process.argv.slice(2);
if (!["generated", "raw"].includes(kind) || !decoderPath) {
  throw new Error(
    "usage: node ffmpeg_audio_decoder_test.mjs generated|raw " +
      "DECODER.{mjs,wasm} [CODEC PACKET]...",
  );
}
if (packetArguments.length % 2 !== 0) {
  throw new Error("optional compressed fixtures must be CODEC/PACKET pairs");
}

const exportNames = Object.freeze([
  "support", "open", "input_pointer", "input_capacity", "send", "receive",
  "flush", "reset", "close", "error_code", "codec", "frame_count",
  "sample_rate", "channels", "samples", "sample_format",
  "source_sample_format", "channel_id", "channel_layout_mask",
  "plane_pointer", "plane_bytes", "pts", "duration",
]);

async function loadGenerated() {
  const { default: factory } = await import(pathToFileURL(decoderPath).href);
  const module = await factory();
  const api = {};
  for (const suffix of exportNames) {
    const implementation = module[`_laserweb_ffmpeg_audio_decoder_${suffix}`];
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
        throw new Error("raw standalone audio decoder aborted");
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
    const implementation = instance.exports[`laserweb_ffmpeg_audio_decoder_${suffix}`];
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

for (let codec = 1; codec <= 8; codec += 1) {
  assert.equal(api.support(codec), 1);
  assert.equal(api.open(codec), 0, `compiled decoder ${codec} did not open`);
  assert.equal(api.codec(), codec);
  assert.equal(api.input_capacity(), 1024 * 1024);
  api.close();
}
for (const codec of [101, 102, 103]) {
  assert.equal(api.support(codec), -1);
  assert.equal(api.open(codec), -10);
  assert.equal(api.error_code(), 10);
  api.close();
}
assert.equal(api.support(999), 0);
assert.equal(api.open(999), -2);
api.close();

const dvd = Uint8Array.of(
  0x00, 0x01, 0x80,
  0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
  0x10, 0x00, 0xf0, 0x00, 0x00, 0x00, 0x7f, 0xff,
);
const dvd20 = Uint8Array.of(
  0x00, 0x41, 0x80,
  0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00, 0x00, 0x00,
);
const dvd24 = Uint8Array.of(
  0x00, 0x81, 0x80,
  0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
  0x00, 0x00, 0x00, 0x00,
);
const bluray16 = Uint8Array.of(
  0x00, 0x00, 0x31, 0x40,
  0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
  0x10, 0x00, 0xf0, 0x00, 0x00, 0x00, 0x7f, 0xff,
);
const bluray24_71 = Uint8Array.of(
  0x00, 0x00, 0xb5, 0xc0,
  0x40, 0x00, 0x00, 0x30, 0x00, 0x00,
  0x20, 0x00, 0x00, 0x10, 0x00, 0x00,
  0xf0, 0x00, 0x00, 0xe0, 0x00, 0x00,
  0xd0, 0x00, 0x00, 0xc0, 0x00, 0x00,
);

function readFloat(pointer, sample) {
  const memory = loaded.memory();
  return new DataView(memory.buffer).getFloat32(pointer + sample * 4, true);
}

function decodePCM({ codec, packet, rate, channels, samples, pts, duration, sourceFormat }) {
  assert.equal(api.open(codec), 0);
  const pointer = api.input_pointer();
  assert(pointer > 0);
  loaded.memory().set(packet, pointer);
  assert.equal(api.send(packet.byteLength, pts, pts, duration), 0);
  assert(loaded.memory().subarray(pointer, pointer + packet.byteLength)
    .every(value => value === 0));
  assert.equal(api.receive(), 1);
  assert.equal(api.sample_rate(), rate);
  assert.equal(api.channels(), channels);
  assert.equal(api.samples(), samples);
  assert.equal(api.sample_format(), 8); // AV_SAMPLE_FMT_FLTP
  assert.equal(api.source_sample_format(), sourceFormat);
  assert.equal(api.pts(), pts);
  assert.equal(api.duration(), duration);
  assert.equal(typeof api.channel_layout_mask(), "bigint");
  for (let channel = 0; channel < channels; channel += 1) {
    const plane = api.plane_pointer(channel);
    assert(plane > 0);
    assert.equal(api.plane_bytes(channel), samples * 4);
    assert(api.channel_id(channel) >= 0);
    for (let sample = 0; sample < samples; sample += 1) {
      const value = readFloat(plane, sample);
      assert(Number.isFinite(value) && Math.abs(value) <= 1.01);
    }
  }
  assert(Math.abs(readFloat(api.plane_pointer(0), 0) - 0.5) < 0.001);
  assert.equal(api.receive(), 0);
  assert.equal(api.sample_rate(), 0);
  assert.equal(api.flush(), 0);
  assert.equal(api.receive(), 2);
  api.close();
}

decodePCM({
  codec: 1, packet: dvd, rate: 48000, channels: 2, samples: 4,
  pts: 1000n, duration: 83n, sourceFormat: 1,
});
decodePCM({
  codec: 1, packet: dvd20, rate: 48000, channels: 2, samples: 2,
  pts: 1100n, duration: 42n, sourceFormat: 2,
});
decodePCM({
  codec: 1, packet: dvd24, rate: 48000, channels: 2, samples: 2,
  pts: 1200n, duration: 42n, sourceFormat: 2,
});
decodePCM({
  codec: 2, packet: bluray16, rate: 48000, channels: 2, samples: 4,
  pts: 2000n, duration: 83n, sourceFormat: 1,
});
decodePCM({
  codec: 2, packet: bluray24_71, rate: 192000, channels: 8, samples: 1,
  pts: 3000n, duration: 6n, sourceFormat: 2,
});

for (let index = 0; index < packetArguments.length; index += 2) {
  const codec = Number(packetArguments[index]);
  const packet = await readFile(packetArguments[index + 1]);
  assert(Number.isInteger(codec) && codec >= 3 && codec <= 8 && codec !== 6);
  assert(packet.byteLength > 0 && packet.byteLength <= api.input_capacity());
  assert.equal(api.open(codec), 0);
  const pointer = api.input_pointer();
  loaded.memory().set(packet, pointer);
  assert.equal(api.send(packet.byteLength, BigInt(10000 + codec),
    BigInt(10000 + codec), 100000n), 0);
  assert.equal(api.receive(), 1, `codec ${codec} did not decode its framed fixture`);
  assert.equal(api.sample_rate(), 48000);
  assert.equal(api.channels(), 2);
  assert(api.samples() > 0 && api.samples() <= 65536);
  assert.equal(api.sample_format(), 8);
  let magnitude = 0;
  for (let channel = 0; channel < api.channels(); channel += 1) {
    const plane = api.plane_pointer(channel);
    assert(plane > 0);
    for (let sample = 0; sample < api.samples(); sample += 17) {
      magnitude += Math.abs(readFloat(plane, sample));
    }
  }
  assert(magnitude > 0.0001, `codec ${codec} produced no finite signal`);
  assert.equal(api.receive(), 0);
  api.close();
}

assert.equal(api.open(1), 0);
const invalidPointer = api.input_pointer();
loaded.memory().set(dvd, invalidPointer);
assert.equal(api.send(dvd.byteLength, -1n, 0n, 83n), -2);
assert(loaded.memory().subarray(invalidPointer, invalidPointer + dvd.byteLength)
  .every(value => value === 0));
assert.equal(api.reset(), 0);
api.close();
assert.equal(api.input_pointer(), 0);
assert.equal(api.frame_count(), 0);
assert.equal(api.error_code(), 0);

console.log(
  `${kind} codec-neutral audio fallback normalized DVD/Blu-ray LPCM to ` +
  `f32-planar${packetArguments.length ? ` and decoded ${packetArguments.length / 2} compressed fixtures` : ""} ` +
  `with ${loaded.importCount ?? "generated"} safe imports`,
);
