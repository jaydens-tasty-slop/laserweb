"use strict";

import {
  V1,
  buildGetConfiguration,
  buildInquiry,
  buildReadCapacity10,
  buildReadDVDCopyright,
  buildTestUnitReady,
} from "./scsi-protocol.js";

const logicalBlockSize = 2048;
const readCapacitySentinel = 0xffffffff;

export const MediaProbeErrorCode = Object.freeze({
  completion: "scsi_completion_error",
  noMedia: "no_media",
  notOptical: "not_optical",
  malformedInquiry: "malformed_inquiry",
  malformedConfiguration: "malformed_configuration",
  unsupportedCapacity: "unsupported_capacity",
  protectedOrUnknown: "disc_protected_or_unknown",
});

export class MediaProbeError extends Error {
  constructor(code, stage, message) {
    super(message);
    this.name = "MediaProbeError";
    this.code = code;
    this.stage = stage;
  }
}

function fail(code, stage, message) {
  throw new MediaProbeError(code, stage, message);
}

function senseReportsNoMedia(sense) {
  if (!(sense instanceof Uint8Array) || sense.length < 4) return false;
  const format = sense[0] & 0x7f;
  if ((format === 0x70 || format === 0x71) && sense.length >= 13) {
    return (sense[2] & 0x0f) === 0x02 && sense[12] === 0x3a;
  }
  if (format === 0x72 || format === 0x73) {
    return (sense[1] & 0x0f) === 0x02 && sense[2] === 0x3a;
  }
  return false;
}

function exactCleanResult(result, command, stage) {
  if (result === null || typeof result !== "object" || !(result.sense instanceof Uint8Array) ||
      !(result.data instanceof Uint8Array)) {
    fail(MediaProbeErrorCode.completion, stage, `${stage} returned a malformed completion`);
  }
  if (result.outcome === V1.outcomeIOCTLCompleted && result.policyCode === 0 &&
      result.transportCode === 0 && result.osErrno === 0 && result.scsiStatus === 2 &&
      senseReportsNoMedia(result.sense)) {
    fail(MediaProbeErrorCode.noMedia, stage, `${stage} reports that no disc is present`);
  }
  if (result.outcome !== V1.outcomeIOCTLCompleted || result.policyCode !== 0 ||
      result.transportCode !== 0 || result.osErrno !== 0 || result.scsiStatus !== 0 ||
      result.maskedStatus !== 0 || result.messageStatus !== 0 || result.hostStatus !== 0 ||
      result.driverStatus !== 0 || (result.sgInfo & 1) !== 0 || result.residual !== 0 ||
      result.sense.length !== 0 || result.requestedTransferLength !== command.transferLength ||
      result.sgTimeoutMS !== command.timeoutMS || result.data.length !== command.transferLength) {
    fail(MediaProbeErrorCode.completion, stage, `${stage} did not complete cleanly and exactly`);
  }
  return result.data;
}

function executeExact(scsi, command, stage) {
  let result = null;
  try {
    result = scsi.execute(command);
    const data = exactCleanResult(result, command, stage);
    return Uint8Array.from(data);
  } finally {
    command.cdb.fill(0);
    if (result !== null && typeof result === "object") {
      if (result.sense instanceof Uint8Array) result.sense.fill(0);
      if (result.data instanceof Uint8Array) result.data.fill(0);
    }
  }
}

export function probeMedia(scsi, { onStage = () => {} } = {}) {
  if (scsi === null || typeof scsi !== "object" || typeof scsi.execute !== "function") {
    throw new TypeError("probeMedia requires a ScsiDevice-like executor");
  }
  if (typeof onStage !== "function") throw new TypeError("onStage must be a function");

  onStage("inquiry");
  const inquiry = executeExact(scsi, buildInquiry(), "INQUIRY");
  try {
    if (inquiry.length !== 36 || inquiry[4] < 31) {
      fail(MediaProbeErrorCode.malformedInquiry, "inquiry", "INQUIRY response is not the exact standard form");
    }
    if ((inquiry[0] >> 5) !== 0 || (inquiry[0] & 0x1f) !== 5) {
      fail(MediaProbeErrorCode.notOptical, "inquiry", "configured device did not identify as an optical drive");
    }
  } finally {
    inquiry.fill(0);
  }

  onStage("test-unit-ready");
  const ready = executeExact(scsi, buildTestUnitReady(), "TEST UNIT READY");
  ready.fill(0);

  onStage("get-configuration");
  let configuration = executeExact(scsi, buildGetConfiguration(8), "GET CONFIGURATION");
  let currentProfile;
  try {
    let view = new DataView(configuration.buffer, configuration.byteOffset, configuration.byteLength);
    const totalBytes = view.getUint32(0) + 4;
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 8) {
      fail(
        MediaProbeErrorCode.malformedConfiguration,
        "get-configuration",
        "GET CONFIGURATION reported an invalid bounded length",
      );
    }
    const boundedBytes = Math.min(totalBytes, 8192);
    if (boundedBytes > 8) {
      configuration.fill(0);
      configuration = executeExact(
        scsi,
        buildGetConfiguration(boundedBytes),
        "GET CONFIGURATION",
      );
      view = new DataView(configuration.buffer, configuration.byteOffset, configuration.byteLength);
      if (view.getUint32(0) + 4 !== totalBytes) {
        fail(
          MediaProbeErrorCode.malformedConfiguration,
          "get-configuration",
          "GET CONFIGURATION length changed between bounded reads",
        );
      }
    }
    currentProfile = view.getUint16(6);
  } finally {
    configuration.fill(0);
  }

  onStage("read-capacity");
  const capacityData = executeExact(scsi, buildReadCapacity10(), "READ CAPACITY(10)");
  let capacity;
  try {
    const view = new DataView(capacityData.buffer, capacityData.byteOffset, capacityData.byteLength);
    const lastLba = view.getUint32(0);
    const blockSize = view.getUint32(4);
    if (lastLba === readCapacitySentinel || blockSize !== logicalBlockSize) {
      fail(
        MediaProbeErrorCode.unsupportedCapacity,
        "read-capacity",
        "READ CAPACITY(10) did not report a bounded 2048-byte sector device",
      );
    }
    capacity = Object.freeze({ lastLba, logicalBlockSize: blockSize });
  } finally {
    capacityData.fill(0);
  }

  return Object.freeze({ capacity, currentProfile });
}

// requireClearDVD is deliberately separate from the generic media probe so a
// sector-bridge smoke does not silently expand its command trace. Playback
// calls it before constructing SectorDevice, so no content READ(10) precedes
// the drive's narrow copyright-status response.
export function requireClearDVD(scsi, { onStage = () => {} } = {}) {
  if (scsi === null || typeof scsi !== "object" || typeof scsi.execute !== "function") {
    throw new TypeError("requireClearDVD requires a ScsiDevice-like executor");
  }
  if (typeof onStage !== "function") throw new TypeError("onStage must be a function");

  onStage("check-protection");
  const copyright = executeExact(scsi, buildReadDVDCopyright(), "READ DVD STRUCTURE copyright");
  try {
    const declaredLength = new DataView(
      copyright.buffer,
      copyright.byteOffset,
      copyright.byteLength,
    ).getUint16(0);
    if (declaredLength !== 6 || copyright[2] !== 0 || copyright[3] !== 0 ||
        copyright[6] !== 0 || copyright[7] !== 0 || copyright[4] !== 0) {
      fail(
        MediaProbeErrorCode.protectedOrUnknown,
        "check-protection",
        "DVD copyright status is protected or malformed",
      );
    }
    return Object.freeze({ status: "clear" });
  } finally {
    copyright.fill(0);
  }
}
