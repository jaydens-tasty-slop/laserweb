"use strict";

const logicalBlockSize = 2048;
const maximumSignedInt = 0x7fffffff;

function requireOptions(value) {
  if (value === null || typeof value !== "object") {
    throw new TypeError("WASM sector bridge options are required");
  }
  return value;
}

function validReadEpoch(value) {
  return typeof value === "bigint" && value > 0n && value <= (1n << 64n) - 1n;
}

function wipe(bytes) {
  try {
    bytes.fill(0);
  } catch (_) {
    // A detached hostile result is already unusable. The Emscripten boundary
    // independently zeroes its destination when this hook returns failure.
  }
}

// createSectorReadBlocksHook returns the exact synchronous hook expected by
// the pinned libbluray Emscripten module. It copies one private SectorDevice
// result into the temporary WASM heap view, wipes that private result on every
// path, and returns a complete block count or -1. It never retains either view.
export function createSectorReadBlocksHook(options) {
  options = requireOptions(options);
  const device = options.device;
  if (device === null || typeof device !== "object" || typeof device.readBlocks !== "function") {
    throw new TypeError("WASM sector bridge requires a SectorDevice");
  }
  const readEpoch = options.readEpoch ?? 1n;
  if (typeof readEpoch !== "function" && !validReadEpoch(readEpoch)) {
    throw new TypeError("WASM sector bridge read epoch must be a nonzero uint64 or function");
  }

  return function laserwebSectorReadBlocks(lba, blockCount, destination) {
    if (!(destination instanceof Uint8Array)) return -1;
    destination.fill(0);
    if (!Number.isInteger(lba) || lba < 0 || lba > maximumSignedInt ||
        !Number.isInteger(blockCount) || blockCount <= 0 ||
        blockCount > Math.floor(maximumSignedInt / logicalBlockSize) ||
        lba > maximumSignedInt - (blockCount - 1) ||
        destination.byteLength !== blockCount * logicalBlockSize) {
      return -1;
    }

    let source = null;
    try {
      const epoch = typeof readEpoch === "function" ? readEpoch() : readEpoch;
      if (!validReadEpoch(epoch)) return -1;
      source = device.readBlocks(lba, blockCount, epoch);
      if (!(source instanceof Uint8Array)) {
        if ((typeof source === "object" && source !== null) || typeof source === "function") {
          try { Promise.resolve(source).catch(() => {}); } catch (_) {}
        }
        return -1;
      }
      if (source.byteLength !== destination.byteLength ||
          source.buffer === destination.buffer) {
        return -1;
      }
      destination.set(source);
      return blockCount;
    } catch (_) {
      destination.fill(0);
      return -1;
    } finally {
      if (source instanceof Uint8Array && source.buffer !== destination.buffer) wipe(source);
    }
  };
}
