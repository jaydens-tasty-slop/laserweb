"use strict";

import { createSectorReadBlocksHook } from "./wasm-sector-bridge.js";

const maximumTitleCount = 9999;
const expectedNativeVersion = 10500;

const nativeExports = Object.freeze({
  version: "_laserweb_bluray_version_code",
  probe: "_laserweb_bluray_disc_probe",
  titleCount: "_laserweb_bluray_disc_probe_title_count",
  mainTitle: "_laserweb_bluray_disc_probe_main_title",
});

export const BlurayProbeFlag = Object.freeze({
  initialized: 1,
  opened: 2,
  info: 4,
  bluray: 8,
  aacs: 16,
  bdplus: 32,
  bdj: 64,
  clear: 128,
  titles: 256,
});

const allProbeFlags = Object.values(BlurayProbeFlag).reduce((flags, value) => flags | value, 0);

export const BlurayProbeErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  moduleLoad: "module_load_failed",
  moduleContract: "module_contract_error",
  sectorRead: "sector_read_failed",
  notBluray: "not_bluray",
  catalog: "bluray_catalog_failed",
});

const errorMessages = Object.freeze({
  [BlurayProbeErrorCode.invalidArgument]: "The Blu-ray probe argument is invalid",
  [BlurayProbeErrorCode.moduleLoad]: "The Blu-ray parser could not be loaded",
  [BlurayProbeErrorCode.moduleContract]: "The Blu-ray parser returned invalid data",
  [BlurayProbeErrorCode.sectorRead]: "The Blu-ray drive could not provide media data",
  [BlurayProbeErrorCode.notBluray]: "The inserted disc is not a recognized Blu-ray",
  [BlurayProbeErrorCode.catalog]: "The clear Blu-ray title catalog could not be read",
});

export class BlurayProbeError extends Error {
  constructor(code) {
    const safeCode = Object.hasOwn(errorMessages, code)
      ? code
      : BlurayProbeErrorCode.moduleContract;
    super(errorMessages[safeCode]);
    this.name = "BlurayProbeError";
    this.code = safeCode;
  }
}

function fail(code) {
  throw new BlurayProbeError(code);
}

function bindNativeAPI(module) {
  const api = {};
  for (const [name, symbol] of Object.entries(nativeExports)) {
    let implementation;
    try {
      implementation = module[symbol];
    } catch (_) {
      fail(BlurayProbeErrorCode.moduleContract);
    }
    if (typeof implementation !== "function") fail(BlurayProbeErrorCode.moduleContract);
    api[name] = implementation.bind(module);
  }
  return Object.freeze(api);
}

function flagSet(flags, flag) {
  return (flags & flag) !== 0;
}

function validateResult(api, flags) {
  if (!Number.isSafeInteger(flags) || flags < 0 || flags > allProbeFlags ||
      (flags & ~allProbeFlags) !== 0) {
    fail(BlurayProbeErrorCode.moduleContract);
  }
  if (!flagSet(flags, BlurayProbeFlag.initialized) ||
      !flagSet(flags, BlurayProbeFlag.opened) ||
      !flagSet(flags, BlurayProbeFlag.info) ||
      !flagSet(flags, BlurayProbeFlag.bluray)) {
    fail(BlurayProbeErrorCode.notBluray);
  }

  const aacs = flagSet(flags, BlurayProbeFlag.aacs);
  const bdplus = flagSet(flags, BlurayProbeFlag.bdplus);
  const bdj = flagSet(flags, BlurayProbeFlag.bdj);
  const protectedOrUnsupported = aacs || bdplus || bdj;
  const clear = flagSet(flags, BlurayProbeFlag.clear);
  const cataloged = flagSet(flags, BlurayProbeFlag.titles);
  if (bdplus && !aacs || clear === protectedOrUnsupported || cataloged && !clear) {
    fail(BlurayProbeErrorCode.moduleContract);
  }

  let titleCount = -1;
  let mainTitle = -1;
  try {
    titleCount = api.titleCount();
    mainTitle = api.mainTitle();
  } catch (_) {
    fail(BlurayProbeErrorCode.moduleContract);
  }
  if (!Number.isInteger(titleCount) || !Number.isInteger(mainTitle)) {
    fail(BlurayProbeErrorCode.moduleContract);
  }
  if (!cataloged) {
    if (titleCount !== -1 || mainTitle !== -1) fail(BlurayProbeErrorCode.moduleContract);
  } else if (titleCount <= 0 || titleCount > maximumTitleCount ||
      mainTitle < -1 || mainTitle >= titleCount) {
    fail(BlurayProbeErrorCode.moduleContract);
  }

  return Object.freeze({
    kind: "bluray",
    clear,
    cataloged,
    protectedOrUnsupported,
    protection: Object.freeze({ aacs, bdplus, bdj }),
    titleCount,
    mainTitle,
  });
}

export async function probeBluray(options) {
  let validOptions = false;
  try {
    validOptions = options !== null && typeof options === "object" &&
      typeof options.moduleFactory === "function" &&
      options.device !== null && typeof options.device === "object" &&
      typeof options.device.readBlocks === "function";
  } catch (_) {
    // Treat hostile accessors as an invalid public contract, not as a leaked
    // caller exception.
  }
  if (!validOptions) {
    fail(BlurayProbeErrorCode.invalidArgument);
  }

  let sectorHook;
  try {
    sectorHook = createSectorReadBlocksHook({
      device: options.device,
      readEpoch: options.readEpoch ?? 1n,
    });
  } catch (_) {
    fail(BlurayProbeErrorCode.invalidArgument);
  }

  const bridge = { enabled: false, failed: false };
  let module;
  try {
    module = await options.moduleFactory({
      laserwebSectorReadBlocks(lba, blockCount, destination) {
        if (!bridge.enabled) {
          bridge.failed = true;
          try { destination?.fill(0); } catch (_) {}
          return -1;
        }
        const result = sectorHook(lba, blockCount, destination);
        if (result !== blockCount) bridge.failed = true;
        return result;
      },
      laserwebSectorBridgeError() {
        bridge.failed = true;
      },
    });
  } catch (_) {
    fail(BlurayProbeErrorCode.moduleLoad);
  }
  if (module === null || (typeof module !== "object" && typeof module !== "function") ||
      bridge.failed) {
    fail(BlurayProbeErrorCode.moduleContract);
  }

  const api = bindNativeAPI(module);
  let version;
  try {
    version = api.version();
  } catch (_) {
    fail(BlurayProbeErrorCode.moduleContract);
  }
  if (bridge.failed || version !== expectedNativeVersion) {
    fail(BlurayProbeErrorCode.moduleContract);
  }
  bridge.enabled = true;
  let flags;
  try {
    flags = api.probe();
  } catch (_) {
    fail(bridge.failed ? BlurayProbeErrorCode.sectorRead : BlurayProbeErrorCode.catalog);
  } finally {
    bridge.enabled = false;
  }
  if (bridge.failed) fail(BlurayProbeErrorCode.sectorRead);
  const result = validateResult(api, flags);
  // The result getters are deliberately pure. A stale or substituted module
  // that tries to perform I/O from one of them fails closed.
  if (bridge.failed) fail(BlurayProbeErrorCode.moduleContract);
  return result;
}
