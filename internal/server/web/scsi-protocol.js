"use strict";

export const V1 = Object.freeze({
  magic: Object.freeze([0x4c, 0x53, 0x57, 0x31]),
  headerSize: 48,
  helloBodySize: 32,
  readyBodySize: 32,
  execBodySize: 40,
  resultPrefixSize: 56,
  eventBodySize: 24,
  maxCDBLength: 16,
  maxSenseLength: 252,
  maxDataInBytes: 512 * 1024,
  maxResultBodySize: 56 + 252 + 512 * 1024,
  maxFrameSize: 48 + 56 + 252 + 512 * 1024,
  minTimeoutMS: 7000,
  maxReadTimeoutMS: 60000,
  maxControlTimeoutMS: 120000,
  typeHello: 0x01,
  typeExec: 0x02,
  typeReady: 0x81,
  typeResult: 0x82,
  typeEvent: 0x83,
  directionNone: 0,
  directionFromDevice: 1,
  profilePlaybackReadOnly: 1,
  profileHomeControl: 2,
  featureTrayControl: 1,
  outcomeIOCTLCompleted: 0,
  outcomePolicyRejected: 1,
  outcomeCancelledBeforeSubmit: 2,
  outcomeStaleGeneration: 3,
  outcomeTransportFailed: 4,
  outcomeInternalFailed: 5,
  maxPolicyCode: 14,
  maxTransportCode: 11,
  eventMediaChanged: 1,
  eventDriveRemoved: 2,
  eventLeaseExpiring: 3,
  eventLeaseRevoked: 4,
  eventServerShutdown: 5,
  eventDriveUnresponsive: 6,
  maxEventReason: 12,
});

const MAX_UINT64 = (1n << 64n) - 1n;

export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
}

function invalid(message) {
  throw new ProtocolError(message);
}

function asBytes(input, label) {
  const shared = typeof SharedArrayBuffer !== "undefined" && input instanceof SharedArrayBuffer;
  if (input instanceof ArrayBuffer || shared) return new Uint8Array(input);
  const sharedView = ArrayBuffer.isView(input) && typeof SharedArrayBuffer !== "undefined" &&
    input.buffer instanceof SharedArrayBuffer;
  if (ArrayBuffer.isView(input) && (input.buffer instanceof ArrayBuffer || sharedView)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  invalid(`${label} must be an ArrayBuffer or ArrayBuffer view`);
}

function dataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function allZero(bytes) {
  for (const value of bytes) if (value !== 0) return false;
  return true;
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function copyBytes(bytes) {
  const result = new Uint8Array(bytes.length);
  result.set(bytes);
  return result;
}

function requireUint64(value, label, allowZero = false) {
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT64 || (!allowZero && value === 0n)) {
    invalid(`${label} must be ${allowZero ? "a" : "a nonzero"} uint64`);
  }
}

function requireUint32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) invalid(`${label} must be a uint32`);
}

function requireGeneration(input, label, allowZero = false) {
  const generation = asBytes(input, label);
  if (generation.length !== 16 || (!allowZero && allZero(generation))) {
    invalid(`${label} must be ${allowZero ? "an exact" : "a nonzero"} 16-byte generation`);
  }
  return generation;
}

function makeFrame(type, bodyLength, messageID, sessionEpoch, generation) {
  const frame = new ArrayBuffer(V1.headerSize + bodyLength);
  const bytes = new Uint8Array(frame);
  const view = new DataView(frame);
  bytes.set(V1.magic, 0);
  view.setUint8(4, type);
  view.setUint16(6, V1.headerSize);
  view.setUint32(8, bodyLength);
  view.setBigUint64(16, messageID);
  view.setBigUint64(24, sessionEpoch);
  if (generation !== null) bytes.set(generation, 32);
  return frame;
}

export function encodeHello(ticketInput) {
  const ticket = asBytes(ticketInput, "HELLO ticket");
  if (ticket.length !== V1.helloBodySize || allZero(ticket)) invalid("HELLO ticket must be exactly 32 nonzero bytes");
  const frame = makeFrame(V1.typeHello, V1.helloBodySize, 0n, 0n, null);
  new Uint8Array(frame).set(ticket, V1.headerSize);
  return frame;
}

function validateExec(request) {
  if (request === null || typeof request !== "object") invalid("EXEC request is required");
  const cdb = asBytes(request.cdb, "EXEC CDB");
  if (![6, 10, 12, 16].includes(cdb.length)) invalid(`EXEC CDB length ${cdb.length} is not valid`);
  if (request.direction !== V1.directionNone && request.direction !== V1.directionFromDevice) {
    invalid(`EXEC direction ${request.direction} is unknown`);
  }
  requireUint32(request.timeoutMS, "EXEC timeout");
  if (request.timeoutMS < V1.minTimeoutMS || request.timeoutMS > V1.maxControlTimeoutMS) {
    invalid(`EXEC timeout ${request.timeoutMS} is out of v1 range`);
  }
  requireUint32(request.transferLength, "EXEC transfer length");
  if (request.transferLength > V1.maxDataInBytes) invalid("EXEC transfer length exceeds the v1 maximum");
  if ((request.direction === V1.directionNone) !== (request.transferLength === 0)) {
    invalid("EXEC direction and transfer length disagree");
  }
  requireUint64(request.clientReadEpoch, "EXEC client read epoch");
  return cdb;
}

export function encodeExec(header, request) {
  if (header === null || typeof header !== "object") invalid("EXEC header is required");
  requireUint64(header.messageID, "EXEC message ID");
  requireUint64(header.sessionEpoch, "EXEC session epoch");
  const generation = requireGeneration(header.generation, "EXEC generation");
  const cdb = validateExec(request);
  const frame = makeFrame(
    V1.typeExec,
    V1.execBodySize,
    header.messageID,
    header.sessionEpoch,
    generation,
  );
  const bytes = new Uint8Array(frame);
  const view = new DataView(frame);
  view.setUint8(48, cdb.length);
  view.setUint8(49, request.direction);
  view.setUint32(52, request.timeoutMS);
  view.setUint32(56, request.transferLength);
  view.setBigUint64(64, request.clientReadEpoch);
  bytes.set(cdb, 72);
  return frame;
}

function parseHeader(input) {
  const bytes = asBytes(input, "server frame");
  if (bytes.length < V1.headerSize) invalid(`frame length ${bytes.length} is shorter than the header`);
  if (bytes.length > V1.maxFrameSize) invalid(`frame length ${bytes.length} exceeds the v1 maximum`);
  const view = dataView(bytes);
  if (!equalBytes(bytes.subarray(0, 4), V1.magic)) invalid("server frame has bad magic");
  const type = view.getUint8(4);
  if (![V1.typeReady, V1.typeResult, V1.typeEvent].includes(type)) {
    invalid(`unexpected server frame type 0x${type.toString(16).padStart(2, "0")}`);
  }
  if (view.getUint8(5) !== 0) invalid("server frame flags must be zero");
  if (view.getUint16(6) !== V1.headerSize) invalid("server frame header length is not 48");
  const bodyLength = view.getUint32(8);
  if (bodyLength > V1.maxResultBodySize) invalid("server frame body exceeds the v1 maximum");
  if (view.getUint32(12) !== 0) invalid("server frame reserved header field is nonzero");
  if (V1.headerSize + bodyLength !== bytes.length) invalid("server frame declared length differs from its message length");
  const messageID = view.getBigUint64(16);
  const sessionEpoch = view.getBigUint64(24);
  const generation = bytes.subarray(32, 48);
  if (type === V1.typeReady) {
    if (messageID !== 0n || sessionEpoch === 0n || allZero(generation)) invalid("READY header is not canonical");
  } else if (type === V1.typeResult) {
    if (messageID === 0n || sessionEpoch === 0n || allZero(generation)) invalid("RESULT header is not canonical");
  } else if (messageID === 0n || sessionEpoch === 0n) {
    invalid("EVENT header IDs must be nonzero");
  }
  return { bytes, view, type, bodyLength, messageID, sessionEpoch, generation };
}

function parseReady(frame) {
  if (frame.bodyLength !== V1.readyBodySize) invalid("READY body length is not 32");
  const offset = V1.headerSize;
  const ready = {
    maxCDBLength: frame.view.getUint8(offset),
    maxSenseLength: frame.view.getUint8(offset + 1),
    maxOutstanding: frame.view.getUint16(offset + 2),
    maxDataInBytes: frame.view.getUint32(offset + 4),
    maxAggregateBytes: frame.view.getUint32(offset + 8),
    minTimeoutMS: frame.view.getUint32(offset + 12),
    maxTimeoutMS: frame.view.getUint32(offset + 16),
    policyProfile: frame.view.getUint16(offset + 20),
    featureFlags: frame.view.getUint16(offset + 22),
    policyRevision: frame.view.getBigUint64(offset + 24),
  };
  if (ready.maxCDBLength !== V1.maxCDBLength || ready.maxSenseLength !== V1.maxSenseLength || ready.maxOutstanding !== 1) {
    invalid("READY fixed limits are not canonical");
  }
  if (ready.maxDataInBytes === 0 || ready.maxDataInBytes > V1.maxDataInBytes) {
    invalid("READY maximum data-in is out of range");
  }
  if (ready.maxAggregateBytes !== ready.maxDataInBytes) invalid("READY aggregate limit differs from data-in limit");
  if (ready.minTimeoutMS !== V1.minTimeoutMS) invalid("READY minimum timeout is not canonical");
  if ((ready.featureFlags & ~V1.featureTrayControl) !== 0) invalid("READY contains unknown feature flags");
  if (ready.policyProfile === V1.profilePlaybackReadOnly) {
    if (ready.featureFlags !== 0 || ready.maxTimeoutMS !== V1.maxReadTimeoutMS) {
      invalid("READY read-only profile has inconsistent features or timeout");
    }
  } else if (ready.policyProfile === V1.profileHomeControl) {
    if (ready.featureFlags !== V1.featureTrayControl || ready.maxTimeoutMS !== V1.maxControlTimeoutMS) {
      invalid("READY home-control profile has inconsistent features or timeout");
    }
  } else {
    invalid("READY policy profile is unknown");
  }
  return ready;
}

function parseResult(frame) {
  if (frame.bodyLength < V1.resultPrefixSize) invalid("RESULT body is shorter than its prefix");
  if (frame.bodyLength > V1.maxResultBodySize) invalid("RESULT body exceeds its maximum");
  const offset = V1.headerSize;
  if (frame.view.getUint16(offset + 42) !== 0 || frame.view.getUint32(offset + 52) !== 0) {
    invalid("RESULT reserved fields are nonzero");
  }
  const senseLength = frame.view.getUint16(offset + 4);
  const dataLength = frame.view.getUint32(offset + 28);
  if (senseLength > V1.maxSenseLength || dataLength > V1.maxDataInBytes) invalid("RESULT variable data exceeds v1 bounds");
  if (V1.resultPrefixSize + senseLength + dataLength !== frame.bodyLength) {
    invalid("RESULT variable lengths differ from its body length");
  }
  const senseStart = offset + V1.resultPrefixSize;
  const dataStart = senseStart + senseLength;
  const result = {
    outcome: frame.view.getUint8(offset),
    scsiStatus: frame.view.getUint8(offset + 1),
    maskedStatus: frame.view.getUint8(offset + 2),
    messageStatus: frame.view.getUint8(offset + 3),
    hostStatus: frame.view.getUint16(offset + 6),
    driverStatus: frame.view.getUint16(offset + 8),
    policyCode: frame.view.getUint16(offset + 10),
    residual: frame.view.getInt32(offset + 12),
    durationMS: frame.view.getUint32(offset + 16),
    sgInfo: frame.view.getUint32(offset + 20),
    requestedTransferLength: frame.view.getUint32(offset + 24),
    clientReadEpoch: frame.view.getBigUint64(offset + 32),
    transportCode: frame.view.getUint16(offset + 40),
    osErrno: frame.view.getUint32(offset + 44),
    sgTimeoutMS: frame.view.getUint32(offset + 48),
    sense: frame.bytes.subarray(senseStart, dataStart),
    data: frame.bytes.subarray(dataStart),
  };
  if (result.outcome > V1.outcomeInternalFailed) invalid("RESULT outcome is unknown");
  if (result.policyCode > V1.maxPolicyCode) invalid("RESULT policy code is unknown");
  if (result.transportCode > V1.maxTransportCode) invalid("RESULT transport code is unknown");
  if (result.clientReadEpoch === 0n) invalid("RESULT client read epoch is zero");
  if (result.requestedTransferLength > V1.maxDataInBytes || result.data.length > result.requestedTransferLength) {
    invalid("RESULT data exceeds the requested or v1 transfer bound");
  }
  if (result.outcome === V1.outcomePolicyRejected) {
    if (result.policyCode === 0) invalid("policy-rejected RESULT has no policy code");
  } else if (result.policyCode !== 0) {
    invalid("non-policy RESULT carries a policy code");
  }
  if (result.outcome !== V1.outcomeTransportFailed && (result.transportCode !== 0 || result.osErrno !== 0)) {
    invalid("non-transport RESULT carries transport fields");
  }

  if (result.outcome !== V1.outcomeIOCTLCompleted) {
    if (result.scsiStatus !== 0 || result.maskedStatus !== 0 || result.messageStatus !== 0 ||
        result.hostStatus !== 0 || result.driverStatus !== 0 || result.residual !== 0 ||
        result.sgInfo !== 0 || result.sense.length !== 0 || result.data.length !== 0) {
      invalid("non-completed RESULT carries SCSI completion data");
    }
    if (result.outcome !== V1.outcomeTransportFailed && result.sgTimeoutMS !== 0) {
      invalid("RESULT without an ioctl attempt carries an SG timeout");
    }
    if (result.outcome === V1.outcomeTransportFailed && result.sgTimeoutMS !== 0 &&
        (result.sgTimeoutMS < V1.minTimeoutMS || result.sgTimeoutMS > V1.maxControlTimeoutMS)) {
      invalid("transport-failed RESULT SG timeout is out of range");
    }
    return result;
  }

  if (result.transportCode !== 0 || result.osErrno !== 0) invalid("completed RESULT carries transport failure fields");
  if (result.sgTimeoutMS < V1.minTimeoutMS || result.sgTimeoutMS > V1.maxControlTimeoutMS) {
    invalid("completed RESULT SG timeout is out of range");
  }
  const clean = result.scsiStatus === 0 && result.maskedStatus === 0 && result.messageStatus === 0 &&
    result.hostStatus === 0 && result.driverStatus === 0 && (result.sgInfo & 1) === 0;
  const validResidual = result.residual >= 0 && result.residual <= result.requestedTransferLength;
  if (!clean || !validResidual) {
    if (result.data.length !== 0) invalid("abnormal completed RESULT carries data");
    return result;
  }
  const expectedData = result.requestedTransferLength - result.residual;
  if (result.data.length !== expectedData && !(result.residual > 0 && result.data.length === 0)) {
    invalid("clean completed RESULT data length is inconsistent");
  }
  return result;
}

function parseEvent(frame) {
  if (frame.bodyLength !== V1.eventBodySize) invalid("EVENT body length is not 24");
  const offset = V1.headerSize;
  if (frame.view.getUint32(offset + 4) !== 0 || frame.view.getBigUint64(offset + 16) !== 0n) {
    invalid("EVENT reserved fields are nonzero");
  }
  const event = {
    code: frame.view.getUint16(offset),
    reason: frame.view.getUint16(offset + 2),
    observedUnixMS: frame.view.getBigUint64(offset + 8),
  };
  if (event.code < V1.eventMediaChanged || event.code > V1.eventDriveUnresponsive) invalid("EVENT code is unknown");
  if (event.reason > V1.maxEventReason) invalid("EVENT reason is unknown");
  return event;
}

// decodeServerFrame performs the same message-local framing and body checks as
// the Go v1 codec. Returned sense/data are views into input; callers decide the
// final owner of that one frame buffer.
export function decodeServerFrame(input) {
  const frame = parseHeader(input);
  if (frame.type === V1.typeReady) return { ...frame, kind: "ready", ready: parseReady(frame) };
  if (frame.type === V1.typeResult) return { ...frame, kind: "result", result: parseResult(frame) };
  return { ...frame, kind: "event", event: parseEvent(frame) };
}

function exactCommand(cdb, direction, transferLength) {
  return { cdb: Uint8Array.from(cdb), direction, transferLength, timeoutMS: V1.minTimeoutMS };
}

export function buildTestUnitReady() {
  return exactCommand([0x00, 0, 0, 0, 0, 0], V1.directionNone, 0);
}

export function buildInquiry() {
  return exactCommand([0x12, 0, 0, 0, 36, 0], V1.directionFromDevice, 36);
}

export function buildGetConfiguration(allocationLength = 128) {
  if (!Number.isInteger(allocationLength) || allocationLength < 8 || allocationLength > 8192) {
    invalid("GET CONFIGURATION allocation length must be an integer from 8 through 8192");
  }
  const cdb = new Uint8Array(10);
  cdb[0] = 0x46;
  new DataView(cdb.buffer).setUint16(7, allocationLength);
  return exactCommand(cdb, V1.directionFromDevice, allocationLength);
}

export function buildGetEventStatus() {
  return exactCommand([0x4a, 1, 0, 0, 0x10, 0, 0, 0, 8, 0], V1.directionFromDevice, 8);
}

export function buildReadCapacity10() {
  return exactCommand([0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0], V1.directionFromDevice, 8);
}

export function buildReadDVDCopyright() {
  // READ DVD STRUCTURE, layer 0, format 01h (Copyright Information),
  // allocation length 8, AGID 0. No key/authentication format is exposed.
  return exactCommand(
    [0xad, 0, 0, 0, 0, 0, 0, 0x01, 0, 8, 0, 0],
    V1.directionFromDevice,
    8,
  );
}

export function buildRead10(lba, blocks) {
  if (!Number.isSafeInteger(lba) || lba < 0 || lba > 0xffffffff) invalid("READ(10) LBA must be a uint32");
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > 256) invalid("READ(10) block count must be from 1 through 256");
  const cdb = new Uint8Array(10);
  const view = new DataView(cdb.buffer);
  cdb[0] = 0x28;
  view.setUint32(2, lba);
  view.setUint16(7, blocks);
  return exactCommand(cdb, V1.directionFromDevice, blocks * 2048);
}

export function buildManualCommand(name, options = {}) {
  switch (name) {
    case "tur": return buildTestUnitReady();
    case "inquiry": return buildInquiry();
    case "configuration": return buildGetConfiguration(128);
    case "event": return buildGetEventStatus();
    case "capacity": return buildReadCapacity10();
    case "read": return buildRead10(options.lba, options.blocks);
    default: invalid("unknown manual SCSI command");
  }
}

function hexadecimal(bytes) {
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join(" ");
}

function terminalOutcome(outcome) {
  return outcome === V1.outcomeStaleGeneration || outcome === V1.outcomeTransportFailed ||
    outcome === V1.outcomeInternalFailed;
}

function terminalEvent(code) {
  return code !== V1.eventLeaseExpiring;
}

// V1ClientState owns all per-WebSocket correlation and the single EXEC credit.
// It stores only small correlation metadata; decoded result payload views are
// returned to the caller and never retained.
export class V1ClientState {
  constructor({ clientReadEpoch = 1n } = {}) {
    requireUint64(clientReadEpoch, "client read epoch");
    this.clientReadEpoch = clientReadEpoch;
    this.phase = "new";
    this.sessionEpoch = 0n;
    this.generation = null;
    this.nextMessageID = 1n;
    this.lastEventID = 0n;
    this.pending = null;
    this.ready = null;
    this.executing = false;
  }

  start(ticket) {
    if (this.phase !== "new") invalid("HELLO may be created only once");
    const frame = encodeHello(ticket);
    this.phase = "await-ready";
    return frame;
  }

  execute(name, options = {}) {
    const command = buildManualCommand(name, options);
    try {
      return this.executeCommand({ ...command, clientReadEpoch: this.clientReadEpoch });
    } finally {
      command.cdb.fill(0);
    }
  }

  // executeCommand accepts browser-authored bytes and copies them into EXEC
  // unchanged. Unlike execute(), it never clears or otherwise modifies the
  // caller-owned CDB, including when local validation rejects the request.
  // Its checks are v1 structural and negotiated-limit checks, not the SCSI
  // allowlist: trusted SectorDevice code constructs approved READ CDBs, while
  // the host validators remain the security boundary for every submitted CDB.
  executeCommand(command) {
    if (this.phase !== "active" || this.ready === null || this.generation === null) invalid("session is not ready for EXEC");
    if (this.pending !== null) invalid("one command is already outstanding");
    if (this.executing) invalid("an EXEC is already being built");
    if (this.nextMessageID > MAX_UINT64) {
      this.close();
      invalid("EXEC message ID would wrap");
    }
    if (command === null || typeof command !== "object") invalid("raw EXEC command is required");
    this.executing = true;
    try {
      // Snapshot at the API boundary so a SharedArrayBuffer-backed caller
      // cannot race framing or diagnostics; the caller's bytes remain
      // untouched. The guard also prevents property getters from recursively
      // consuming the one EXEC credit before pending is installed.
      const cdb = copyBytes(asBytes(command.cdb, "raw EXEC CDB"));
      const request = {
        cdb,
        direction: command.direction,
        transferLength: command.transferLength,
        timeoutMS: command.timeoutMS,
        clientReadEpoch: command.clientReadEpoch,
      };
      if (this.phase !== "active" || this.ready === null || this.generation === null || this.pending !== null) {
        invalid("session changed while building EXEC");
      }
      // Apply message-local validation before negotiated-limit checks so every
      // accepted request is directly encodable by the v1 codec.
      validateExec(request);
      if (request.transferLength > this.ready.maxDataInBytes) invalid("command exceeds negotiated data-in limit");
      if (request.timeoutMS < this.ready.minTimeoutMS || request.timeoutMS > this.ready.maxTimeoutMS) {
        invalid("command timeout is outside negotiated limits");
      }
      const messageID = this.nextMessageID;
      const frame = encodeExec({ messageID, sessionEpoch: this.sessionEpoch, generation: this.generation }, request);
      this.pending = {
        messageID,
        generation: copyBytes(this.generation),
        transferLength: request.transferLength,
        timeoutMS: request.timeoutMS,
        clientReadEpoch: request.clientReadEpoch,
        read10: cdb[0] === 0x28,
      };
      this.nextMessageID += 1n;
      return {
        frame,
        messageID,
        cdbHex: hexadecimal(cdb),
        transferLength: request.transferLength,
      };
    } finally {
      this.executing = false;
    }
  }

  receive(input) {
    try {
      return this.receiveChecked(decodeServerFrame(input));
    } catch (error) {
      this.close();
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError(`server frame validation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  receiveChecked(frame) {
    if (this.phase === "await-ready") {
      if (frame.kind !== "ready") invalid("READY must be the first server message");
      this.sessionEpoch = frame.sessionEpoch;
      this.generation = copyBytes(frame.generation);
      this.ready = Object.freeze({ ...frame.ready });
      this.phase = "active";
      return { kind: "ready", sessionEpoch: this.sessionEpoch, ready: this.ready };
    }
    if (this.phase !== "active" && this.phase !== "terminal-result") invalid("server message arrived outside an active session");
    if (frame.kind === "ready") invalid("duplicate READY");
    if (frame.kind === "result") return this.acceptResult(frame);
    return this.acceptEvent(frame);
  }

  acceptResult(frame) {
    if (this.phase !== "active" || this.pending === null) invalid("unsolicited RESULT");
    const pending = this.pending;
    if (frame.messageID !== pending.messageID || frame.sessionEpoch !== this.sessionEpoch ||
        !equalBytes(frame.generation, pending.generation)) {
      invalid("RESULT correlation header differs from EXEC");
    }
    const result = frame.result;
    if (result.requestedTransferLength !== pending.transferLength || result.clientReadEpoch !== pending.clientReadEpoch) {
      invalid("RESULT request metadata differs from EXEC");
    }
    if (result.outcome === V1.outcomeIOCTLCompleted && result.sgTimeoutMS !== pending.timeoutMS) {
      invalid("completed RESULT timeout differs from EXEC");
    }
    if (result.outcome === V1.outcomeTransportFailed && result.sgTimeoutMS !== 0 && result.sgTimeoutMS !== pending.timeoutMS) {
      invalid("transport RESULT timeout differs from EXEC");
    }
    if (pending.read10 && result.residual !== 0 && result.data.length !== 0) {
      invalid("short READ(10) RESULT carries partial data");
    }
    pending.generation.fill(0);
    this.pending = null;
    const terminal = terminalOutcome(result.outcome);
    if (terminal) this.phase = "terminal-result";
    return { kind: "result", messageID: frame.messageID, result, terminal };
  }

  acceptEvent(frame) {
    if (frame.sessionEpoch !== this.sessionEpoch) invalid("EVENT session epoch differs from READY");
    if (this.lastEventID === MAX_UINT64 || frame.messageID !== this.lastEventID + 1n) {
      invalid("EVENT sequence is not strictly consecutive");
    }
    const terminal = terminalEvent(frame.event.code);
    if (terminal && this.pending !== null) invalid("terminal EVENT arrived before the outstanding RESULT");
    if (!terminal && (this.phase !== "active" || !equalBytes(frame.generation, this.generation))) {
      invalid("nonterminal EVENT changed session generation");
    }
    this.lastEventID = frame.messageID;
    if (this.generation !== null) this.generation.fill(0);
    this.generation = copyBytes(frame.generation);
    if (terminal) this.phase = "terminal-event";
    return { kind: "event", messageID: frame.messageID, event: frame.event, terminal };
  }

  close() {
    if (this.generation !== null) this.generation.fill(0);
    if (this.pending !== null) this.pending.generation.fill(0);
    this.generation = null;
    this.pending = null;
    this.ready = null;
    this.sessionEpoch = 0n;
    this.phase = "closed";
  }
}
