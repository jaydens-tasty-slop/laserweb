import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const modulePath = process.argv[2];
const wasmPath = process.argv[3];
if (!modulePath || !wasmPath) {
  throw new Error("usage: node dvd_smoke_test.mjs MODULE.mjs MODULE.wasm");
}

const imported = await import(pathToFileURL(modulePath).href);
const instance = await imported.default();

if (instance._laserweb_dvdread_version_code() !== 70101) {
  throw new Error("unexpected libdvdread version");
}
if (instance._laserweb_dvdnav_version_code() !== 70001) {
  throw new Error("unexpected libdvdnav version");
}
if (instance._laserweb_dvdnav_stream_probe() !== 40) {
  throw new Error("DVD negative stream-callback probe failed through generated glue");
}

// Instantiate the raw module with fail-closed I/O imports.  The full linked
// closure intentionally retains ordinary path APIs (and therefore their
// imports), but this stream-only failure path must call no host import after
// constructors have completed.
const rawModule = await WebAssembly.compile(await readFile(wasmPath));
const rawImports = {};
const ioImportNames = new Set([
  "__syscall_fcntl64",
  "__syscall_getcwd",
  "__syscall_getdents64",
  "__syscall_ioctl",
  "__syscall_openat",
  "__syscall_readlinkat",
  "__syscall_stat64",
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
      return importedFunction.module === "env" ? -5 : 8;
    }
    if (importedFunction.name === "_abort_js") {
      throw new Error("raw DVD module aborted");
    }
    return 0;
  };
}

const rawInstance = await WebAssembly.instantiate(rawModule, rawImports);
rawInstance.exports.__wasm_call_ctors();
trackCalls = true;

if (rawInstance.exports.laserweb_dvdread_version_code() !== 70101) {
  throw new Error("unexpected raw libdvdread version");
}
if (rawInstance.exports.laserweb_dvdnav_version_code() !== 70001) {
  throw new Error("unexpected raw libdvdnav version");
}
const rawProbe = rawInstance.exports.laserweb_dvdnav_stream_probe();
if (rawProbe !== 40) {
  throw new Error(`raw DVD negative stream-callback probe failed: ${rawProbe}`);
}
if (postCtorCalls.size !== 0) {
  throw new Error(
    `raw DVD stream probe reached host imports: ${JSON.stringify([...postCtorCalls])}`,
  );
}
