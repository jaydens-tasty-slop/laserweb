import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const modulePath = process.argv[2];
const wasmPath = process.argv[3];
if (!modulePath || !wasmPath) {
  throw new Error("usage: node ffmpeg_smoke_test.mjs MODULE.mjs MODULE.wasm");
}

const imported = await import(pathToFileURL(modulePath).href);
const instance = await imported.default();
const version = instance._laserweb_ffmpeg_version_code();
const probe = instance._laserweb_ffmpeg_custom_avio_probe();
const positiveProbe = instance._laserweb_ffmpeg_positive_avio_probe();

if (version !== ((63 << 16) | (1 << 8) | 101)) {
  throw new Error(`unexpected libavformat version: ${version}`);
}
if (probe !== 0) {
  throw new Error(`FFmpeg custom-AVIO probe failed: ${probe}`);
}
if (positiveProbe !== 0) {
  throw new Error(`FFmpeg positive custom-AVIO decode probe failed: ${positiveProbe}`);
}

// Instantiate the raw module with fail-closed I/O imports as an independent
// check that neither probe path reaches any ambient host import after ctors.
const rawModule = await WebAssembly.compile(await readFile(wasmPath));
const rawImports = {};
const ioImportNames = new Set([
  "__syscall_fcntl64",
  "__syscall_ioctl",
  "__syscall_openat",
  "fd_close",
  "fd_fdstat_get",
  "fd_read",
  "fd_seek",
  "fd_write",
]);
const postCtorCalls = new Map();
let trackCalls = false;

for (const importedFunction of WebAssembly.Module.imports(rawModule)) {
  if (importedFunction.kind !== "function") {
    throw new Error(`unsupported raw import kind: ${importedFunction.kind}`);
  }
  rawImports[importedFunction.module] ??= {};
  rawImports[importedFunction.module][importedFunction.name] = () => {
    if (trackCalls) {
      const key = `${importedFunction.module}.${importedFunction.name}`;
      postCtorCalls.set(key, (postCtorCalls.get(key) ?? 0) + 1);
    }
    if (ioImportNames.has(importedFunction.name)) {
      // Emscripten syscalls use a negative errno; WASI calls use a positive
      // errno. Either convention is a hard failure for both probes.
      return importedFunction.module === "env" ? -5 : 8;
    }
    if (importedFunction.name === "_abort_js") {
      throw new Error("raw FFmpeg module aborted");
    }
    return 0;
  };
}

const rawInstance = await WebAssembly.instantiate(rawModule, rawImports);
rawInstance.exports.__wasm_call_ctors();
trackCalls = true;
const rawProbe = rawInstance.exports.laserweb_ffmpeg_custom_avio_probe();
if (rawProbe !== 0) {
  throw new Error(`raw FFmpeg custom-AVIO probe failed: ${rawProbe}`);
}
if (postCtorCalls.size !== 0) {
  throw new Error(`raw FFmpeg negative probe reached host imports: ${JSON.stringify([...postCtorCalls])}`);
}
postCtorCalls.clear();
const rawPositiveProbe = rawInstance.exports.laserweb_ffmpeg_positive_avio_probe();
if (rawPositiveProbe !== 0) {
  throw new Error(`raw FFmpeg positive custom-AVIO decode probe failed: ${rawPositiveProbe}`);
}
if (postCtorCalls.size !== 0) {
  throw new Error(`raw FFmpeg positive probe reached host imports: ${JSON.stringify([...postCtorCalls])}`);
}
