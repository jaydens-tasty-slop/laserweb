import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const modulePath = process.argv[2];
const wasmPath = process.argv[3];
const fixturePath = process.argv[4];
if (!modulePath || !wasmPath || !fixturePath) {
  throw new Error(
    "usage: node bluray_smoke_test.mjs MODULE.mjs MODULE.wasm FIXTURE.iso",
  );
}

const { default: createModule } = await import(pathToFileURL(modulePath).href);
const fixture = await readFile(fixturePath);
const blockSize = 2048;
const probeLBA = 0x12345;
const positiveProbeFlags = 127;
const clearDiscProbeFlags = 143;
const malformedDiscProbeFlags = 1;
if (fixture.byteLength === 0 || fixture.byteLength % blockSize !== 0) {
  throw new Error("Blu-ray fixture must contain complete 2,048-byte sectors");
}

function copyFixtureBlocks(lba, blockCount, destination) {
  const start = lba * blockSize;
  const byteCount = blockCount * blockSize;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(byteCount) ||
      lba < 0 || blockCount <= 0 || blockCount > 64 ||
      start > fixture.byteLength - byteCount || destination.byteLength !== byteCount) {
    return -1;
  }
  destination.set(fixture.subarray(start, start + byteCount));
  return blockCount;
}

function probeByte(index) {
  return (index * 17 + 31) & 0xff;
}

function fillProbePattern(destination) {
  for (let index = 0; index < destination.length; index += 1) {
    destination[index] = probeByte(index);
  }
}

function requireBaseline(module) {
  if (module._laserweb_bluray_version_code() !== 10500) {
    throw new Error("unexpected libbluray version");
  }
  if (module._laserweb_bluray_stream_probe() !== 15) {
    throw new Error("libbluray negative callback probe failed");
  }
  for (const [markers, expected] of [[0, 0], [1, 1], [2, 0], [3, 3]]) {
    const detected = module._laserweb_bluray_protection_marker_probe(markers);
    if (detected !== expected) {
      throw new Error(
        `clear-only protection marker probe failed: markers=${markers}, detected=${detected}`,
      );
    }
  }
  if (module._laserweb_bluray_protection_marker_probe(-1) !== -1) {
    throw new Error("protection marker probe accepted an invalid mode");
  }
  if (module._laserweb_bluray_property_storage_probe() !== 3) {
    throw new Error("clear-only property storage remained available");
  }
}

const missingErrors = [];
const missingHook = await createModule({
  laserwebSectorBridgeError(code) {
    missingErrors.push(code);
  },
});
requireBaseline(missingHook);
if (missingHook._laserweb_bluray_sector_bridge_probe() !== 9 ||
    missingHook.laserwebSectorBridgeLastError !== "missing_hook" ||
    JSON.stringify(missingErrors) !== JSON.stringify(["missing_hook"])) {
  throw new Error("missing SectorDevice hook did not fail closed and zero its destination");
}

let successCalls = 0;
const success = await createModule({
  laserwebSectorReadBlocks(lba, blockCount, destination) {
    successCalls += 1;
    if (lba !== probeLBA || blockCount !== 1 ||
        !(destination instanceof Uint8Array) || destination.byteLength !== blockSize) {
      throw new Error("unexpected SectorDevice hook arguments");
    }
    fillProbePattern(destination);
    return blockCount;
  },
});
if (success._laserweb_bluray_sector_bridge_probe() !== 7 || successCalls !== 1 ||
    success.laserwebSectorBridgeLastError !== null) {
  throw new Error("synchronous exact-sector bridge probe failed");
}

let positiveCalls = 0;
let positiveBlocks = 0;
const positive = await createModule({
  laserwebSectorReadBlocks(lba, blockCount, destination) {
    positiveCalls += 1;
    positiveBlocks += blockCount;
    if (positiveCalls > 128 || positiveBlocks > 2048) {
      throw new Error("positive Blu-ray probe exceeded its bounded read budget");
    }
    return copyFixtureBlocks(lba, blockCount, destination);
  },
});
requireBaseline(positive);
if (positive._laserweb_bluray_positive_stream_probe() !== positiveProbeFlags ||
    positiveCalls === 0 || positive.laserwebSectorBridgeLastError !== null) {
  throw new Error(
    `positive generated-glue stream probe failed: calls=${positiveCalls}, blocks=${positiveBlocks}`,
  );
}
if (positive._laserweb_bluray_disc_probe() !== clearDiscProbeFlags ||
    positive._laserweb_bluray_disc_probe_title_count() !== -1 ||
    positive._laserweb_bluray_disc_probe_main_title() !== -1 ||
    positive.laserwebSectorBridgeLastError !== null) {
  throw new Error("production-shaped clear Blu-ray classification probe failed");
}

let malformedCalls = 0;
let malformedBlocks = 0;
const malformed = await createModule({
  laserwebSectorReadBlocks(_lba, blockCount, destination) {
    malformedCalls += 1;
    malformedBlocks += blockCount;
    if (malformedCalls > 512 || malformedBlocks > 4096) {
      throw new Error("malformed-UDF probe exceeded its bounded read budget");
    }
    destination.fill(0xa5);
    return blockCount;
  },
});
if (malformed._laserweb_bluray_disc_probe() !== malformedDiscProbeFlags ||
    malformed._laserweb_bluray_disc_probe_title_count() !== -1 ||
    malformed._laserweb_bluray_disc_probe_main_title() !== -1 ||
    malformedCalls === 0 || malformed.laserwebSectorBridgeLastError !== null) {
  throw new Error(
    `generated-glue malformed-UDF probe failed: calls=${malformedCalls}, blocks=${malformedBlocks}`,
  );
}

async function requireSanitizedFailure(hook, expectedCode, label) {
  const errors = [];
  const module = await createModule({
    laserwebSectorReadBlocks: hook,
    laserwebSectorBridgeError(code) {
      errors.push(code);
      throw new Error("diagnostic recorder failure must be contained");
    },
  });
  const result = module._laserweb_bluray_sector_bridge_probe();
  if (result !== 9 || module.laserwebSectorBridgeLastError !== expectedCode ||
      JSON.stringify(errors) !== JSON.stringify([expectedCode])) {
    throw new Error(`${label} was not sanitized: result=${result}, errors=${errors}`);
  }
}

await requireSanitizedFailure((_lba, _count, destination) => {
  destination.fill(0x7b, 0, destination.length / 2);
  return 0;
}, "invalid_result", "partial read");
await requireSanitizedFailure((_lba, count, destination) => {
  fillProbePattern(destination);
  return Promise.reject(new Error(`sensitive async detail ${count}`));
}, "invalid_result", "Promise return");
await requireSanitizedFailure(() => {
  throw new Error("sensitive SectorDevice detail");
}, "hook_exception", "thrown hook error");
await requireSanitizedFailure((_lba, count, destination) => {
  fillProbePattern(destination);
  return count - 0.5;
}, "invalid_result", "non-integer return");

const rawModule = await WebAssembly.compile(await readFile(wasmPath));
const bridgeImports = WebAssembly.Module.imports(rawModule).filter(
  entry => entry.module === "env" && entry.name === "laserweb_sector_read_blocks",
);
if (bridgeImports.length !== 1 || bridgeImports[0].kind !== "function") {
  throw new Error("raw WASM does not expose exactly one env.laserweb_sector_read_blocks import");
}
const rawExportNames = new Set(WebAssembly.Module.exports(rawModule).map(entry => entry.name));
for (const name of [
  "laserweb_bluray_version_code",
  "laserweb_bluray_stream_probe",
  "laserweb_bluray_sector_bridge_probe",
  "laserweb_bluray_protection_marker_probe",
  "laserweb_bluray_property_storage_probe",
  "laserweb_bluray_positive_stream_probe",
  "laserweb_bluray_disc_probe",
  "laserweb_bluray_disc_probe_title_count",
  "laserweb_bluray_disc_probe_main_title",
]) {
  if (!rawExportNames.has(name)) {
    throw new Error(`raw WASM is missing export ${name}`);
  }
}

let rawInstance;
let rawBridgeMode = "success";
const postCtorCalls = new Map();
let trackCalls = false;
const rawImports = {};
for (const importedFunction of WebAssembly.Module.imports(rawModule)) {
  if (importedFunction.kind !== "function") {
    throw new Error(`unsupported raw import kind: ${importedFunction.kind}`);
  }
  rawImports[importedFunction.module] ??= {};
  rawImports[importedFunction.module][importedFunction.name] = (...args) => {
    if (trackCalls) {
      const key = `${importedFunction.module}.${importedFunction.name}`;
      postCtorCalls.set(key, (postCtorCalls.get(key) ?? 0) + 1);
    }
    if (importedFunction.name === "laserweb_sector_read_blocks") {
      const [destinationPointer, lba, blockCount] = args;
      const destination = new Uint8Array(
        rawInstance.exports.memory.buffer,
        destinationPointer,
        blockCount * blockSize,
      );
      if (rawBridgeMode === "fixture") {
        return copyFixtureBlocks(lba, blockCount, destination);
      }
      if (rawBridgeMode === "malformed") {
        destination.fill(0xa5);
        return blockCount;
      }
      if (lba !== probeLBA || blockCount !== 1) return -1;
      if (rawBridgeMode === "partial") {
        destination.fill(0x7b, 0, destination.length / 2);
        return 0;
      }
      fillProbePattern(destination);
      return blockCount;
    }
    if (importedFunction.name === "_abort_js") {
      throw new Error("raw Blu-ray module aborted");
    }
    return importedFunction.module === "env" ? -5 : 8;
  };
}

rawInstance = await WebAssembly.instantiate(rawModule, rawImports);
rawInstance.exports.__wasm_call_ctors();
trackCalls = true;
if (rawInstance.exports.laserweb_bluray_version_code() !== 10500 ||
    rawInstance.exports.laserweb_bluray_stream_probe() !== 15) {
  throw new Error("raw Blu-ray baseline probes failed");
}
for (const [markers, expected] of [[0, 0], [1, 1], [2, 0], [3, 3]]) {
  const detected = rawInstance.exports.laserweb_bluray_protection_marker_probe(markers);
  if (detected !== expected) {
    throw new Error(
      `raw clear-only marker probe failed: markers=${markers}, detected=${detected}`,
    );
  }
}
if (rawInstance.exports.laserweb_bluray_protection_marker_probe(-1) !== -1) {
  throw new Error("raw protection marker probe accepted an invalid mode");
}
if (rawInstance.exports.laserweb_bluray_property_storage_probe() !== 3) {
  throw new Error("raw clear-only property storage remained available");
}
if (postCtorCalls.size !== 0) {
  throw new Error(
    `raw negative/marker probes reached host imports: ${JSON.stringify([...postCtorCalls])}`,
  );
}
postCtorCalls.clear();
if (rawInstance.exports.laserweb_bluray_sector_bridge_probe() !== 7) {
  throw new Error("raw successful sector bridge probe failed");
}
if (postCtorCalls.size !== 1 ||
    postCtorCalls.get("env.laserweb_sector_read_blocks") !== 1) {
  throw new Error(`raw sector probe reached unexpected imports: ${JSON.stringify([...postCtorCalls])}`);
}
postCtorCalls.clear();
rawBridgeMode = "partial";
if (rawInstance.exports.laserweb_bluray_sector_bridge_probe() !== 9) {
  throw new Error("raw partial sector read did not zero its destination");
}
if (postCtorCalls.size !== 1 ||
    postCtorCalls.get("env.laserweb_sector_read_blocks") !== 1) {
  throw new Error(`raw failed sector probe reached unexpected imports: ${JSON.stringify([...postCtorCalls])}`);
}

postCtorCalls.clear();
rawBridgeMode = "malformed";
if (rawInstance.exports.laserweb_bluray_disc_probe() !== malformedDiscProbeFlags ||
    rawInstance.exports.laserweb_bluray_disc_probe_title_count() !== -1 ||
    rawInstance.exports.laserweb_bluray_disc_probe_main_title() !== -1) {
  throw new Error("raw malformed-UDF classification probe failed");
}
if (postCtorCalls.size !== 1 ||
    !postCtorCalls.has("env.laserweb_sector_read_blocks") ||
    postCtorCalls.get("env.laserweb_sector_read_blocks") > 512) {
  throw new Error(
    `raw malformed-UDF probe reached unexpected imports: ${JSON.stringify([...postCtorCalls])}`,
  );
}

postCtorCalls.clear();
rawBridgeMode = "fixture";
if (rawInstance.exports.laserweb_bluray_positive_stream_probe() !== positiveProbeFlags) {
  throw new Error("raw positive Blu-ray stream probe failed");
}
if (postCtorCalls.size !== 1 ||
    !postCtorCalls.has("env.laserweb_sector_read_blocks") ||
    postCtorCalls.get("env.laserweb_sector_read_blocks") > 128) {
  throw new Error(
    `raw positive stream probe reached unexpected imports: ${JSON.stringify([...postCtorCalls])}`,
  );
}
postCtorCalls.clear();
if (rawInstance.exports.laserweb_bluray_disc_probe() !== clearDiscProbeFlags ||
    rawInstance.exports.laserweb_bluray_disc_probe_title_count() !== -1 ||
    rawInstance.exports.laserweb_bluray_disc_probe_main_title() !== -1) {
  throw new Error("raw production-shaped clear Blu-ray classification probe failed");
}
if (postCtorCalls.size !== 1 ||
    !postCtorCalls.has("env.laserweb_sector_read_blocks") ||
    postCtorCalls.get("env.laserweb_sector_read_blocks") > 128) {
  throw new Error(
    `raw Blu-ray catalog probe reached unexpected imports: ${JSON.stringify([...postCtorCalls])}`,
  );
}

console.log(
  `libbluray generated/raw callback probes passed; positive UDF used ${positiveCalls} reads/${positiveBlocks} blocks`,
);
