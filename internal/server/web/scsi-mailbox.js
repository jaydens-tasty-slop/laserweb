"use strict";

import { V1 } from "./scsi-protocol.js";

export const MailboxState = Object.freeze({
  free: 0,
  requestReady: 1,
  inFlight: 2,
  responseReady: 3,
  consuming: 4,
  transportError: 5,
  abandoned: 6,
});

const control = Object.freeze({
  magic: 0,
  version: 1,
  byteLength: 2,
  state: 3,
  cancellationGeneration: 4,
  readGeneration: 5,
  transportIncarnation: 6,
  cdbLength: 7,
  transferCapacity: 8,
  timeoutMS: 9,
  outcome: 10,
  policyCode: 11,
  transportCode: 12,
  scsiStatus: 13,
  maskedStatus: 14,
  messageStatus: 15,
  hostStatus: 16,
  driverStatus: 17,
  residual: 18,
  durationMS: 19,
  sgInfo: 20,
  osErrno: 21,
  sgTimeoutMS: 22,
  senseLength: 23,
  dataLength: 24,
  reservedStart: 25,
});

const controlWords = 32;
const controlBytes = controlWords * Int32Array.BYTES_PER_ELEMENT;
const requestIDOffset = controlBytes;
const clientReadEpochOffset = requestIDOffset + 8;
const sessionEpochOffset = clientReadEpochOffset + 8;
const mediaGenerationOffset = sessionEpochOffset + 8;
const cdbOffset = mediaGenerationOffset + 16;
const senseOffset = cdbOffset + V1.maxCDBLength;
const dataOffset = senseOffset + V1.maxSenseLength;
const mailboxByteLength = dataOffset + V1.maxDataInBytes;
const mailboxMagic = 0x4c534d31; // "LSM1"
const mailboxVersion = 1;

export const MailboxLayout = Object.freeze({
  magic: mailboxMagic,
  version: mailboxVersion,
  byteLength: mailboxByteLength,
  controlWords,
  controlBytes,
  control,
  bytes: Object.freeze({
    requestID: requestIDOffset,
    clientReadEpoch: clientReadEpochOffset,
    sessionEpoch: sessionEpochOffset,
    mediaGeneration: mediaGenerationOffset,
    cdb: cdbOffset,
    sense: senseOffset,
    data: dataOffset,
  }),
  lengths: Object.freeze({
    requestID: 8,
    clientReadEpoch: 8,
    sessionEpoch: 8,
    mediaGeneration: 16,
    cdb: V1.maxCDBLength,
    sense: V1.maxSenseLength,
    data: V1.maxDataInBytes,
  }),
});

const MAX_UINT64 = (1n << 64n) - 1n;
const validStates = new Set(Object.values(MailboxState));
const tokenMetadata = Symbol("mailbox token metadata");

export class MailboxError extends Error {
  constructor(message) {
    super(message);
    this.name = "MailboxError";
  }
}

function invalid(message) {
  throw new MailboxError(message);
}

function isSharedBuffer(value) {
  return typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer;
}

function asBytes(input, label) {
  if (input instanceof ArrayBuffer || isSharedBuffer(input)) return new Uint8Array(input);
  if (ArrayBuffer.isView(input) && (input.buffer instanceof ArrayBuffer || isSharedBuffer(input.buffer))) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  invalid(`${label} must be an ArrayBuffer, SharedArrayBuffer, or view`);
}

function requireUint(value, maximum, label) {
  if (!Number.isInteger(value) || value < 0 || value > maximum) invalid(`${label} is out of range`);
  return value;
}

function requireUint32(value, label) {
  return requireUint(value, 0xffffffff, label);
}

function requireInt32(value, label) {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) invalid(`${label} is out of range`);
  return value;
}

function requireUint64(value, label, allowZero = false) {
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT64 || (!allowZero && value === 0n)) {
    invalid(`${label} must be ${allowZero ? "a" : "a nonzero"} uint64`);
  }
  return value;
}

function requireBytes(input, length, label, nonzero = false) {
  const bytes = asBytes(input, label);
  if (bytes.length !== length) invalid(`${label} must be exactly ${length} bytes`);
  if (nonzero && bytes.every(value => value === 0)) invalid(`${label} must be nonzero`);
  return bytes;
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function copyBytes(bytes) {
  return Uint8Array.from(bytes);
}

function storeUint32(words, index, value) {
  Atomics.store(words, index, value | 0);
}

function loadUint32(words, index) {
  return Atomics.load(words, index) >>> 0;
}

function makeToken(owner, kind, record, publicFields) {
  const token = { ...publicFields };
  Object.defineProperty(token, tokenMetadata, { value: { owner, kind, record } });
  return Object.freeze(token);
}

function tokenRecord(owner, token, kinds) {
  const metadata = token !== null && typeof token === "object" ? token[tokenMetadata] : null;
  if (metadata === null || metadata === undefined || metadata.owner !== owner || !kinds.includes(metadata.kind)) {
    invalid(`expected a ${kinds.join(" or ")} token from this mailbox attachment`);
  }
  return metadata;
}

function requireLocalContext(input, incarnation) {
  if (input === null || typeof input !== "object") invalid("mailbox local context is required");
  const transportIncarnation = requireUint32(input.transportIncarnation, "transport incarnation");
  if (transportIncarnation === 0 || transportIncarnation !== incarnation) invalid("transport incarnation differs from this mailbox");
  return {
    transportIncarnation,
    cancellationGeneration: requireUint32(input.cancellationGeneration, "cancellation generation"),
    readGeneration: requireUint32(input.readGeneration, "read generation"),
  };
}

function requireWireContext(input) {
  if (input === null || typeof input !== "object") invalid("wire context is required");
  const session = requireSessionBinding(input);
  return {
    requestID: requireUint64(input.requestID, "request ID"),
    ...session,
  };
}

function requireSessionBinding(input) {
  if (input === null || typeof input !== "object") invalid("mailbox session binding is required");
  return {
    sessionEpoch: requireUint64(input.sessionEpoch, "session epoch"),
    mediaGeneration: copyBytes(requireBytes(input.mediaGeneration, 16, "media generation", true)),
  };
}

function wireContextEqual(left, right) {
  return left.requestID === right.requestID && left.sessionEpoch === right.sessionEpoch &&
    equalBytes(left.mediaGeneration, right.mediaGeneration);
}

function validateResult(result, record, { allowSharedInputs = false } = {}) {
  if (result === null || typeof result !== "object") invalid("mailbox RESULT is required");
  const sense = asBytes(result.sense, "RESULT sense");
  const data = asBytes(result.data, "RESULT data");
  if (!allowSharedInputs && (isSharedBuffer(sense.buffer) || isSharedBuffer(data.buffer))) {
    invalid("RESULT input must not alias shared mailbox storage");
  }
  if (sense.length > V1.maxSenseLength) invalid("RESULT sense exceeds the mailbox bound");
  if (data.length > record.transferCapacity || data.length > V1.maxDataInBytes) {
    invalid("RESULT data exceeds the request or mailbox bound");
  }
  if (result.requestedTransferLength !== record.transferCapacity) invalid("RESULT transfer length differs from the request");
  if (result.clientReadEpoch !== record.clientReadEpoch) invalid("RESULT client read epoch differs from the request");
  const validated = {
    outcome: requireUint(result.outcome, V1.outcomeInternalFailed, "RESULT outcome"),
    policyCode: requireUint(result.policyCode, V1.maxPolicyCode, "RESULT policy code"),
    transportCode: requireUint(result.transportCode, V1.maxTransportCode, "RESULT transport code"),
    scsiStatus: requireUint(result.scsiStatus, 0xff, "RESULT SCSI status"),
    maskedStatus: requireUint(result.maskedStatus, 0xff, "RESULT masked status"),
    messageStatus: requireUint(result.messageStatus, 0xff, "RESULT message status"),
    hostStatus: requireUint(result.hostStatus, 0xffff, "RESULT host status"),
    driverStatus: requireUint(result.driverStatus, 0xffff, "RESULT driver status"),
    residual: requireInt32(result.residual, "RESULT residual"),
    durationMS: requireUint32(result.durationMS, "RESULT duration"),
    sgInfo: requireUint32(result.sgInfo, "RESULT SG info"),
    osErrno: requireUint32(result.osErrno, "RESULT OS errno"),
    sgTimeoutMS: requireUint32(result.sgTimeoutMS, "RESULT SG timeout"),
    sense,
    data,
  };
  if (validated.outcome === V1.outcomePolicyRejected) {
    if (validated.policyCode === 0) invalid("policy-rejected RESULT has no policy code");
  } else if (validated.policyCode !== 0) {
    invalid("non-policy RESULT carries a policy code");
  }
  if (validated.outcome !== V1.outcomeTransportFailed &&
      (validated.transportCode !== 0 || validated.osErrno !== 0)) {
    invalid("non-transport RESULT carries transport fields");
  }
  if (validated.outcome !== V1.outcomeIOCTLCompleted) {
    if (validated.scsiStatus !== 0 || validated.maskedStatus !== 0 || validated.messageStatus !== 0 ||
        validated.hostStatus !== 0 || validated.driverStatus !== 0 || validated.residual !== 0 ||
        validated.sgInfo !== 0 || validated.sense.length !== 0 || validated.data.length !== 0) {
      invalid("non-completed RESULT carries SCSI completion data");
    }
    if (validated.outcome !== V1.outcomeTransportFailed && validated.sgTimeoutMS !== 0) {
      invalid("RESULT without an ioctl attempt carries an SG timeout");
    }
    if (validated.outcome === V1.outcomeTransportFailed && validated.sgTimeoutMS !== 0 &&
        (validated.sgTimeoutMS < V1.minTimeoutMS || validated.sgTimeoutMS > V1.maxControlTimeoutMS)) {
      invalid("transport-failed RESULT SG timeout is out of range");
    }
    if (validated.outcome === V1.outcomeTransportFailed && validated.sgTimeoutMS !== 0 &&
        validated.sgTimeoutMS !== record.timeoutMS) {
      invalid("transport-failed RESULT timeout differs from the request");
    }
    return validated;
  }
  if (validated.transportCode !== 0 || validated.osErrno !== 0) invalid("completed RESULT carries transport failure fields");
  if (validated.sgTimeoutMS < V1.minTimeoutMS || validated.sgTimeoutMS > V1.maxControlTimeoutMS) {
    invalid("completed RESULT SG timeout is out of range");
  }
  if (validated.sgTimeoutMS !== record.timeoutMS) invalid("completed RESULT timeout differs from the request");
  const clean = validated.scsiStatus === 0 && validated.maskedStatus === 0 && validated.messageStatus === 0 &&
    validated.hostStatus === 0 && validated.driverStatus === 0 && (validated.sgInfo & 1) === 0;
  const validResidual = validated.residual >= 0 && validated.residual <= record.transferCapacity;
  if (!clean || !validResidual) {
    if (validated.data.length !== 0) invalid("abnormal completed RESULT carries data");
    return validated;
  }
  const expectedData = record.transferCapacity - validated.residual;
  if (validated.data.length !== expectedData && !(validated.residual > 0 && validated.data.length === 0)) {
    invalid("clean completed RESULT data length is inconsistent");
  }
  if (record.cdb[0] === 0x28 && validated.residual !== 0 && validated.data.length !== 0) {
    invalid("short READ(10) RESULT carries partial data");
  }
  return validated;
}

function validateTransportError(error, record) {
  if (error === null || typeof error !== "object") invalid("mailbox transport error is required");
  const validated = {
    transportCode: requireUint(error.transportCode, V1.maxTransportCode, "transport error code"),
    osErrno: requireUint32(error.osErrno ?? 0, "transport error errno"),
    sgTimeoutMS: requireUint32(error.sgTimeoutMS ?? 0, "transport error SG timeout"),
  };
  if (validated.transportCode === 0) invalid("transport error has no transport code");
  if (validated.sgTimeoutMS !== 0 &&
      (validated.sgTimeoutMS < V1.minTimeoutMS || validated.sgTimeoutMS > V1.maxControlTimeoutMS)) {
    invalid("transport error SG timeout is out of range");
  }
  if (validated.sgTimeoutMS !== 0 && validated.sgTimeoutMS !== record.timeoutMS) {
    invalid("transport error SG timeout differs from the request");
  }
  return validated;
}

export function initializeMailbox(buffer, options) {
  if (!isSharedBuffer(buffer)) invalid("mailbox storage must be a SharedArrayBuffer");
  if (buffer.byteLength !== mailboxByteLength) invalid(`mailbox storage must be exactly ${mailboxByteLength} bytes`);
  const bytes = new Uint8Array(buffer);
  if (!bytes.every(value => value === 0)) invalid("mailbox storage must be zero-initialized");
  if (options === null || typeof options !== "object") invalid("mailbox initialization options are required");
  const incarnation = requireUint32(options.transportIncarnation, "transport incarnation");
  if (incarnation === 0) invalid("transport incarnation must be nonzero");
  const session = requireSessionBinding(options);
  const cancellationGeneration = requireUint32(
    options.cancellationGeneration ?? 0, "initial cancellation generation",
  );
  const readGeneration = requireUint32(options.readGeneration ?? 0, "initial read generation");
  const words = new Int32Array(buffer, 0, controlWords);
  Atomics.store(words, control.version, mailboxVersion);
  Atomics.store(words, control.byteLength, mailboxByteLength);
  storeUint32(words, control.transportIncarnation, incarnation);
  storeUint32(words, control.cancellationGeneration, cancellationGeneration);
  storeUint32(words, control.readGeneration, readGeneration);
  const view = new DataView(buffer);
  view.setBigUint64(sessionEpochOffset, session.sessionEpoch);
  bytes.set(session.mediaGeneration, mediaGenerationOffset);
  Atomics.store(words, control.state, MailboxState.free);
  // Magic is the publication marker: attachers reject a partially initialized
  // buffer even though a new SharedArrayBuffer otherwise resembles FREE.
  Atomics.store(words, control.magic, mailboxMagic);
  return attachMailbox(buffer, { transportIncarnation: incarnation, ...session });
}

export function createMailbox(options) {
  if (typeof SharedArrayBuffer === "undefined") invalid("SharedArrayBuffer is unavailable");
  return initializeMailbox(new SharedArrayBuffer(mailboxByteLength), options);
}

export function attachMailbox(buffer, options) {
  if (!isSharedBuffer(buffer)) invalid("mailbox storage must be a SharedArrayBuffer");
  if (buffer.byteLength !== mailboxByteLength) invalid(`mailbox storage must be exactly ${mailboxByteLength} bytes`);
  if (options === null || typeof options !== "object") invalid("mailbox attachment options are required");
  const incarnation = requireUint32(options.transportIncarnation, "transport incarnation");
  if (incarnation === 0) invalid("transport incarnation must be nonzero");
  const session = requireSessionBinding(options);
  const mailbox = new ScsiMailbox(buffer, incarnation, session);
  if (Atomics.load(mailbox.words, control.state) === MailboxState.abandoned) {
    invalid("an abandoned mailbox cannot be attached again");
  }
  return mailbox;
}

export class ScsiMailbox {
  constructor(buffer, incarnation, session) {
    this.buffer = buffer;
    this.words = new Int32Array(buffer, 0, controlWords);
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    this.incarnation = incarnation;
    this.sessionEpoch = session.sessionEpoch;
    this.mediaGeneration = copyBytes(session.mediaGeneration);
    this.staged = null;
    this.assertHeader();
  }

  terminalizeCorruption(message) {
    Atomics.store(this.words, control.state, MailboxState.abandoned);
    this.staged = null;
    this.wipeSlot(true);
    for (let index = control.reservedStart; index < controlWords; index += 1) {
      Atomics.store(this.words, index, 0);
    }
    Atomics.notify(this.words, control.state);
    invalid(message);
  }

  assertHeader() {
    if (Atomics.load(this.words, control.magic) !== mailboxMagic ||
        Atomics.load(this.words, control.version) !== mailboxVersion ||
        Atomics.load(this.words, control.byteLength) !== mailboxByteLength) {
      this.terminalizeCorruption("mailbox layout header is invalid");
    }
    if (loadUint32(this.words, control.transportIncarnation) !== this.incarnation) {
      this.terminalizeCorruption("mailbox transport incarnation changed");
    }
    const state = Atomics.load(this.words, control.state);
    if (!validStates.has(state)) this.terminalizeCorruption("mailbox state is invalid");
    if (state !== MailboxState.abandoned) {
      const storedSession = this.view.getBigUint64(sessionEpochOffset);
      const storedGeneration = this.bytes.subarray(mediaGenerationOffset, mediaGenerationOffset + 16);
      if (storedSession !== this.sessionEpoch || !equalBytes(storedGeneration, this.mediaGeneration)) {
        // A hard abandon publishes state before non-atomic byte wiping. State,
        // not an in-progress byte pattern, is the terminal condition.
        if (Atomics.load(this.words, control.state) !== MailboxState.abandoned) {
          this.terminalizeCorruption("mailbox session binding changed");
        }
      }
    }
    for (let index = control.reservedStart; index < controlWords; index += 1) {
      if (Atomics.load(this.words, index) !== 0) {
        this.terminalizeCorruption("mailbox reserved control word is nonzero");
      }
    }
  }

  get state() {
    this.assertHeader();
    return Atomics.load(this.words, control.state);
  }

  wipeSlot(abandoned = false) {
    for (let index = control.cancellationGeneration; index <= control.dataLength; index += 1) {
      if (index === control.transportIncarnation) continue;
      if (!abandoned && (index === control.cancellationGeneration || index === control.readGeneration)) continue;
      Atomics.store(this.words, index, 0);
    }
    this.bytes.fill(0, requestIDOffset, sessionEpochOffset);
    if (abandoned) this.bytes.fill(0, sessionEpochOffset, cdbOffset);
    this.bytes.fill(0, cdbOffset);
  }

  requestContextMatches(record) {
    return loadUint32(this.words, control.transportIncarnation) === record.transportIncarnation &&
      loadUint32(this.words, control.cancellationGeneration) === record.cancellationGeneration &&
      this.view.getBigUint64(clientReadEpochOffset) === record.clientReadEpoch;
  }

  requestMatches(record) {
    const cdbLength = loadUint32(this.words, control.cdbLength);
    return this.requestContextMatches(record) && cdbLength === record.cdb.length &&
      loadUint32(this.words, control.transferCapacity) === record.transferCapacity &&
      loadUint32(this.words, control.timeoutMS) === record.timeoutMS &&
      equalBytes(this.bytes.subarray(cdbOffset, cdbOffset + cdbLength), record.cdb);
  }

  readWireContext() {
    return {
      requestID: this.view.getBigUint64(requestIDOffset),
      sessionEpoch: this.view.getBigUint64(sessionEpochOffset),
      mediaGeneration: copyBytes(this.bytes.subarray(mediaGenerationOffset, mediaGenerationOffset + 16)),
    };
  }

  wireIsEmpty() {
    return this.view.getBigUint64(requestIDOffset) === 0n &&
      this.view.getBigUint64(sessionEpochOffset) === this.sessionEpoch &&
      equalBytes(this.bytes.subarray(mediaGenerationOffset, mediaGenerationOffset + 16), this.mediaGeneration);
  }

  failIntegrity(message) {
    this.abandon();
    invalid(message);
  }

  lostOwnership(observed, message) {
    this.staged = null;
    if (observed === MailboxState.abandoned) {
      this.wipeSlot(true);
      Atomics.notify(this.words, control.state);
      return false;
    }
    this.abandon();
    invalid(message);
  }

  // Worker A is the sole normal owner of this counter. A seek changes only
  // the live atomic word; the request tokens keep the generation under which
  // their CDB was authored so a bounded late completion can be discarded.
  advanceReadGeneration(expectedGeneration) {
    this.assertHeader();
    const expected = requireUint32(expectedGeneration, "expected read generation");
    if (Atomics.load(this.words, control.state) === MailboxState.abandoned) return null;
    if (expected === 0xffffffff) {
      this.abandon();
      return null;
    }
    const next = expected + 1;
    const observed = Atomics.compareExchange(this.words, control.readGeneration, expected | 0, next | 0) >>> 0;
    if (observed !== expected) {
      if (Atomics.load(this.words, control.state) === MailboxState.abandoned) return null;
      this.failIntegrity("mailbox read generation changed outside its atomic advance");
    }
    if (Atomics.load(this.words, control.state) === MailboxState.abandoned) {
      this.wipeSlot(true);
      Atomics.notify(this.words, control.state);
      return null;
    }
    Atomics.notify(this.words, control.state);
    return next;
  }

  publishRequest(request) {
    this.assertHeader();
    if (request === null || typeof request !== "object") invalid("mailbox request is required");
    const local = requireLocalContext(request, this.incarnation);
    const clientReadEpoch = requireUint64(request.clientReadEpoch, "client read epoch");
    const cdb = copyBytes(asBytes(request.cdb, "CDB"));
    if (![6, 10, 12, 16].includes(cdb.length)) invalid("CDB length is not valid for v1");
    const transferCapacity = requireUint32(request.transferCapacity, "transfer capacity");
    if (transferCapacity > V1.maxDataInBytes) invalid("transfer capacity exceeds the mailbox bound");
    const timeoutMS = requireUint32(request.timeoutMS, "timeout");
    if (timeoutMS < V1.minTimeoutMS || timeoutMS > V1.maxControlTimeoutMS) invalid("timeout is outside the v1 range");
    if (Atomics.load(this.words, control.state) !== MailboxState.free) invalid("mailbox is not FREE");

    if (loadUint32(this.words, control.cancellationGeneration) !== local.cancellationGeneration ||
        loadUint32(this.words, control.readGeneration) !== local.readGeneration) {
      this.failIntegrity("mailbox request attempted to reuse an old local generation");
    }

    this.wipeSlot();
    storeUint32(this.words, control.cdbLength, cdb.length);
    storeUint32(this.words, control.transferCapacity, transferCapacity);
    storeUint32(this.words, control.timeoutMS, timeoutMS);
    this.view.setBigUint64(clientReadEpochOffset, clientReadEpoch);
    this.bytes.set(cdb, cdbOffset);
    const observed = Atomics.compareExchange(
      this.words, control.state, MailboxState.free, MailboxState.requestReady,
    );
    if (observed !== MailboxState.free) {
      this.lostOwnership(observed, "mailbox lost FREE ownership before request publication");
      return null;
    }
    Atomics.notify(this.words, control.state);
    const record = {
      ...local,
      clientReadEpoch,
      cdb: copyBytes(cdb),
      transferCapacity,
      timeoutMS,
    };
    return makeToken(this, "published", record, { ...local, clientReadEpoch });
  }

  claimRequest(expected) {
    this.assertHeader();
    const local = requireLocalContext(expected, this.incarnation);
    const expectedClientReadEpoch = requireUint64(expected.clientReadEpoch, "client read epoch");
    if (Atomics.load(this.words, control.state) !== MailboxState.requestReady) return null;
    const observed = Atomics.compareExchange(
      this.words, control.state, MailboxState.requestReady, MailboxState.inFlight,
    );
    if (observed !== MailboxState.requestReady) {
      this.lostOwnership(observed, "mailbox lost REQUEST_READY ownership while claiming request");
      return null;
    }
    try {
      const liveReadGeneration = loadUint32(this.words, control.readGeneration);
      if (loadUint32(this.words, control.cancellationGeneration) !== local.cancellationGeneration ||
          liveReadGeneration < local.readGeneration) {
        this.failIntegrity("mailbox request generation differs from its kick");
      }
      const cdbLength = loadUint32(this.words, control.cdbLength);
      if (![6, 10, 12, 16].includes(cdbLength)) this.failIntegrity("mailbox request CDB length is invalid");
      const transferCapacity = loadUint32(this.words, control.transferCapacity);
      const timeoutMS = loadUint32(this.words, control.timeoutMS);
      if (transferCapacity > V1.maxDataInBytes || timeoutMS < V1.minTimeoutMS || timeoutMS > V1.maxControlTimeoutMS) {
        this.failIntegrity("mailbox request bounds are invalid");
      }
      const clientReadEpoch = this.view.getBigUint64(clientReadEpochOffset);
      if (clientReadEpoch !== expectedClientReadEpoch || !this.wireIsEmpty()) {
        this.failIntegrity("mailbox request correlation fields are invalid");
      }
      const cdb = copyBytes(this.bytes.subarray(cdbOffset, cdbOffset + cdbLength));
      const record = {
        ...local,
        clientReadEpoch,
        cdb: copyBytes(cdb),
        transferCapacity,
        timeoutMS,
        wire: null,
      };
      return makeToken(this, "claim", record, {
        context: Object.freeze({ ...local, clientReadEpoch }),
        command: Object.freeze({
          cdb,
          direction: transferCapacity === 0 ? V1.directionNone : V1.directionFromDevice,
          transferLength: transferCapacity,
          timeoutMS,
          clientReadEpoch,
        }),
      });
    } catch (error) {
      if (Atomics.load(this.words, control.state) !== MailboxState.abandoned) this.abandon();
      throw error;
    }
  }

  requireClaim(token, allowUnbound = false) {
    const metadata = tokenRecord(this, token, allowUnbound ? ["claim", "bound"] : ["bound"]);
    const state = Atomics.load(this.words, control.state);
    if (state === MailboxState.abandoned) return null;
    if (state !== MailboxState.inFlight) invalid("mailbox transport side does not own IN_FLIGHT");
    const record = metadata.record;
    if (!this.requestMatches(record) || !equalBytes(token.command.cdb, record.cdb)) {
      this.failIntegrity("mailbox request changed while IN_FLIGHT");
    }
    if (record.wire !== null && !wireContextEqual(this.readWireContext(), record.wire)) {
      this.failIntegrity("mailbox wire context changed while IN_FLIGHT");
    }
    if (record.wire === null && !this.wireIsEmpty()) {
      this.failIntegrity("unbound mailbox claim has already acquired a request ID");
    }
    return { metadata, record };
  }

  bindRequest(claim, wireInput) {
    this.assertHeader();
    const checked = this.requireClaim(claim, true);
    if (checked === null) return null;
    if (checked.metadata.kind !== "claim" || checked.record.wire !== null || !this.wireIsEmpty()) {
      this.failIntegrity("mailbox request was already bound to wire context");
    }
    let wire;
    try {
      wire = requireWireContext(wireInput);
    } catch (error) {
      this.abandon();
      throw error;
    }
    if (wire.sessionEpoch !== this.sessionEpoch || !equalBytes(wire.mediaGeneration, this.mediaGeneration)) {
      this.failIntegrity("wire context differs from the mailbox session binding");
    }
    this.view.setBigUint64(requestIDOffset, wire.requestID);
    const state = Atomics.load(this.words, control.state);
    if (state !== MailboxState.inFlight) {
      this.lostOwnership(state, "mailbox lost IN_FLIGHT ownership while binding wire context");
      return null;
    }
    const record = { ...checked.record, wire };
    return makeToken(this, "bound", record, {
      context: claim.context,
      command: claim.command,
      wire: Object.freeze({
        requestID: wire.requestID,
        sessionEpoch: wire.sessionEpoch,
        mediaGeneration: copyBytes(wire.mediaGeneration),
      }),
    });
  }

  stageResult(bound, resultInput) {
    this.assertHeader();
    const checked = this.requireClaim(bound);
    if (checked === null) return null;
    if (this.staged !== null) this.failIntegrity("mailbox response was already staged");
    let result;
    try {
      result = validateResult(resultInput, checked.record);
    } catch (error) {
      this.abandon();
      throw error;
    }
    this.bytes.fill(0, senseOffset, mailboxByteLength);
    this.bytes.set(result.sense, senseOffset);
    this.bytes.set(result.data, dataOffset);
    storeUint32(this.words, control.outcome, result.outcome);
    storeUint32(this.words, control.policyCode, result.policyCode);
    storeUint32(this.words, control.transportCode, result.transportCode);
    storeUint32(this.words, control.scsiStatus, result.scsiStatus);
    storeUint32(this.words, control.maskedStatus, result.maskedStatus);
    storeUint32(this.words, control.messageStatus, result.messageStatus);
    storeUint32(this.words, control.hostStatus, result.hostStatus);
    storeUint32(this.words, control.driverStatus, result.driverStatus);
    Atomics.store(this.words, control.residual, result.residual);
    storeUint32(this.words, control.durationMS, result.durationMS);
    storeUint32(this.words, control.sgInfo, result.sgInfo);
    storeUint32(this.words, control.osErrno, result.osErrno);
    storeUint32(this.words, control.sgTimeoutMS, result.sgTimeoutMS);
    storeUint32(this.words, control.senseLength, result.sense.length);
    storeUint32(this.words, control.dataLength, result.data.length);
    const state = Atomics.load(this.words, control.state);
    if (state !== MailboxState.inFlight) {
      this.lostOwnership(state, "mailbox lost IN_FLIGHT ownership while copying RESULT");
      return null;
    }
    const staged = makeToken(this, "staged-result", checked.record, { bound });
    this.staged = staged;
    return staged;
  }

  stageTransportError(claim, errorInput) {
    this.assertHeader();
    const checked = this.requireClaim(claim, true);
    if (checked === null) return null;
    if (this.staged !== null) this.failIntegrity("mailbox response was already staged");
    let error;
    try {
      error = validateTransportError(errorInput, checked.record);
    } catch (failure) {
      this.abandon();
      throw failure;
    }
    this.bytes.fill(0, senseOffset, mailboxByteLength);
    storeUint32(this.words, control.outcome, V1.outcomeTransportFailed);
    storeUint32(this.words, control.transportCode, error.transportCode);
    storeUint32(this.words, control.osErrno, error.osErrno);
    storeUint32(this.words, control.sgTimeoutMS, error.sgTimeoutMS);
    const state = Atomics.load(this.words, control.state);
    if (state !== MailboxState.inFlight) {
      this.lostOwnership(state, "mailbox lost IN_FLIGHT ownership while copying transport error");
      return null;
    }
    const staged = makeToken(this, "staged-error", checked.record, { claim });
    this.staged = staged;
    return staged;
  }

  commitResponse(staged) {
    this.assertHeader();
    const metadata = tokenRecord(this, staged, ["staged-result", "staged-error"]);
    const desired = metadata.kind === "staged-result" ? MailboxState.responseReady : MailboxState.transportError;
    if (Atomics.load(this.words, control.state) === MailboxState.abandoned) {
      this.staged = null;
      this.wipeSlot(true);
      Atomics.notify(this.words, control.state);
      return false;
    }
    if (this.staged !== staged) this.failIntegrity("mailbox response staging token is stale");
    if (!this.requestMatches(metadata.record) ||
        (metadata.record.wire !== null && !wireContextEqual(this.readWireContext(), metadata.record.wire))) {
      this.failIntegrity("mailbox context changed before response publication");
    }
    const observed = Atomics.compareExchange(this.words, control.state, MailboxState.inFlight, desired);
    if (observed !== MailboxState.inFlight) {
      return this.lostOwnership(observed, "mailbox lost IN_FLIGHT ownership before response publication");
    }
    this.staged = null;
    Atomics.notify(this.words, control.state);
    return true;
  }

  publishResult(bound, result) {
    const staged = this.stageResult(bound, result);
    return staged !== null && this.commitResponse(staged);
  }

  publishTransportError(claim, error) {
    const staged = this.stageTransportError(claim, error);
    return staged !== null && this.commitResponse(staged);
  }

  claimResponse(published, expectedWireInput = null) {
    this.assertHeader();
    let publishedRecord;
    try {
      publishedRecord = tokenRecord(this, published, ["published"]).record;
    } catch (error) {
      const state = Atomics.load(this.words, control.state);
      if (state === MailboxState.responseReady || state === MailboxState.transportError ||
          state === MailboxState.consuming) {
        this.abandon();
      }
      throw error;
    }
    const local = {
      transportIncarnation: publishedRecord.transportIncarnation,
      cancellationGeneration: publishedRecord.cancellationGeneration,
      readGeneration: publishedRecord.readGeneration,
    };
    const clientReadEpoch = publishedRecord.clientReadEpoch;
    let expectedWire = null;
    if (expectedWireInput !== null) {
      try {
        expectedWire = requireWireContext(expectedWireInput);
      } catch (error) {
        const state = Atomics.load(this.words, control.state);
        if (state === MailboxState.responseReady || state === MailboxState.transportError ||
            state === MailboxState.consuming) {
          this.abandon();
        }
        throw error;
      }
    }
    let source = Atomics.load(this.words, control.state);
    if (source !== MailboxState.responseReady && source !== MailboxState.transportError) return null;
    const observed = Atomics.compareExchange(this.words, control.state, source, MailboxState.consuming);
    if (observed !== source) {
      this.lostOwnership(observed, "mailbox lost response ownership while entering CONSUMING");
      return null;
    }
    const cdbLength = loadUint32(this.words, control.cdbLength);
    const transferCapacity = loadUint32(this.words, control.transferCapacity);
    const timeoutMS = loadUint32(this.words, control.timeoutMS);
    if (![6, 10, 12, 16].includes(cdbLength) || transferCapacity > V1.maxDataInBytes ||
        timeoutMS < V1.minTimeoutMS || timeoutMS > V1.maxControlTimeoutMS) {
      this.failIntegrity("mailbox response request bounds are invalid");
    }
    const record = {
      ...publishedRecord,
      wire: this.readWireContext(),
    };
    const liveReadGeneration = loadUint32(this.words, control.readGeneration);
    const wireBound = record.wire.requestID !== 0n;
    const bindingCanonical = record.wire.sessionEpoch === this.sessionEpoch &&
      equalBytes(record.wire.mediaGeneration, this.mediaGeneration);
    if (!this.requestMatches(record) || liveReadGeneration < record.readGeneration || !bindingCanonical ||
        (source === MailboxState.responseReady && !wireBound) ||
        (wireBound !== (expectedWire !== null)) ||
        (expectedWire !== null && !wireContextEqual(record.wire, expectedWire))) {
      this.failIntegrity("mailbox response correlation differs from the expected request");
    }
    const senseLength = loadUint32(this.words, control.senseLength);
    const dataLength = loadUint32(this.words, control.dataLength);
    if (senseLength > V1.maxSenseLength || dataLength > record.transferCapacity || dataLength > V1.maxDataInBytes) {
      this.failIntegrity("mailbox response lengths are invalid");
    }
    const result = {
      outcome: loadUint32(this.words, control.outcome),
      policyCode: loadUint32(this.words, control.policyCode),
      transportCode: loadUint32(this.words, control.transportCode),
      scsiStatus: loadUint32(this.words, control.scsiStatus),
      maskedStatus: loadUint32(this.words, control.maskedStatus),
      messageStatus: loadUint32(this.words, control.messageStatus),
      hostStatus: loadUint32(this.words, control.hostStatus),
      driverStatus: loadUint32(this.words, control.driverStatus),
      residual: Atomics.load(this.words, control.residual),
      durationMS: loadUint32(this.words, control.durationMS),
      sgInfo: loadUint32(this.words, control.sgInfo),
      requestedTransferLength: record.transferCapacity,
      clientReadEpoch,
      osErrno: loadUint32(this.words, control.osErrno),
      sgTimeoutMS: loadUint32(this.words, control.sgTimeoutMS),
      sense: this.bytes.subarray(senseOffset, senseOffset + senseLength),
      data: this.bytes.subarray(dataOffset, dataOffset + dataLength),
    };
    try {
      validateResult(result, record, { allowSharedInputs: true });
    } catch (error) {
      this.abandon();
      throw error;
    }
    if (source === MailboxState.transportError &&
        (result.outcome !== V1.outcomeTransportFailed || senseLength !== 0 || dataLength !== 0)) {
      this.failIntegrity("mailbox transport error contains response data");
    }
    const readGenerationAfterCopy = loadUint32(this.words, control.readGeneration);
    if (readGenerationAfterCopy < record.readGeneration) {
      this.failIntegrity("mailbox read generation regressed while claiming response");
    }
    const stale = readGenerationAfterCopy !== record.readGeneration;
    const snapshot = {
      ...record,
      source,
      observedReadGeneration: readGenerationAfterCopy,
      resultScalars: Object.freeze({
        outcome: result.outcome,
        policyCode: result.policyCode,
        transportCode: result.transportCode,
        scsiStatus: result.scsiStatus,
        maskedStatus: result.maskedStatus,
        messageStatus: result.messageStatus,
        hostStatus: result.hostStatus,
        driverStatus: result.driverStatus,
        residual: result.residual,
        durationMS: result.durationMS,
        sgInfo: result.sgInfo,
        osErrno: result.osErrno,
        sgTimeoutMS: result.sgTimeoutMS,
        senseLength,
        dataLength,
      }),
    };
    const publicResult = stale ? {
      ...result,
      sense: this.bytes.subarray(senseOffset, senseOffset),
      data: this.bytes.subarray(dataOffset, dataOffset),
    } : result;
    return makeToken(this, "consumption", snapshot, {
      kind: source === MailboxState.responseReady ? "result" : "transport-error",
      stale,
      context: Object.freeze({ ...local, clientReadEpoch }),
      wire: wireBound ? Object.freeze({
        requestID: record.wire.requestID,
        sessionEpoch: record.wire.sessionEpoch,
        mediaGeneration: copyBytes(record.wire.mediaGeneration),
      }) : null,
      result: Object.freeze(publicResult),
    });
  }

  consumptionMatches(record) {
    if (!this.requestMatches(record) || !wireContextEqual(this.readWireContext(), record.wire)) return false;
    const scalars = record.resultScalars;
    return loadUint32(this.words, control.outcome) === scalars.outcome &&
      loadUint32(this.words, control.policyCode) === scalars.policyCode &&
      loadUint32(this.words, control.transportCode) === scalars.transportCode &&
      loadUint32(this.words, control.scsiStatus) === scalars.scsiStatus &&
      loadUint32(this.words, control.maskedStatus) === scalars.maskedStatus &&
      loadUint32(this.words, control.messageStatus) === scalars.messageStatus &&
      loadUint32(this.words, control.hostStatus) === scalars.hostStatus &&
      loadUint32(this.words, control.driverStatus) === scalars.driverStatus &&
      Atomics.load(this.words, control.residual) === scalars.residual &&
      loadUint32(this.words, control.durationMS) === scalars.durationMS &&
      loadUint32(this.words, control.sgInfo) === scalars.sgInfo &&
      loadUint32(this.words, control.osErrno) === scalars.osErrno &&
      loadUint32(this.words, control.sgTimeoutMS) === scalars.sgTimeoutMS &&
      loadUint32(this.words, control.senseLength) === scalars.senseLength &&
      loadUint32(this.words, control.dataLength) === scalars.dataLength;
  }

  finishConsumption(consumption, options = {}) {
    this.assertHeader();
    const metadata = tokenRecord(this, consumption, ["consumption"]);
    const state = Atomics.load(this.words, control.state);
    if (state === MailboxState.abandoned) {
      this.wipeSlot(true);
      return false;
    }
    if (state !== MailboxState.consuming) invalid("mailbox media side does not own CONSUMING");
    if (!this.consumptionMatches(metadata.record)) this.failIntegrity("mailbox response changed while CONSUMING");
    const readGeneration = loadUint32(this.words, control.readGeneration);
    if (readGeneration < metadata.record.observedReadGeneration ||
        readGeneration < metadata.record.readGeneration) {
      this.failIntegrity("mailbox read generation regressed while CONSUMING");
    }
    if (metadata.record.source === MailboxState.responseReady &&
        (metadata.record.resultScalars.outcome === V1.outcomeStaleGeneration ||
         metadata.record.resultScalars.outcome === V1.outcomeTransportFailed ||
         metadata.record.resultScalars.outcome === V1.outcomeInternalFailed)) {
      this.abandon();
      return false;
    }
    if (metadata.record.source === MailboxState.transportError &&
        (options.recoverable !== true || metadata.record.wire.requestID === 0n)) {
      this.abandon();
      return false;
    }
    this.wipeSlot();
    const observed = Atomics.compareExchange(
      this.words, control.state, MailboxState.consuming, MailboxState.free,
    );
    if (observed !== MailboxState.consuming) {
      return this.lostOwnership(observed, "mailbox lost CONSUMING ownership before reuse");
    }
    const finalReadGeneration = loadUint32(this.words, control.readGeneration);
    if (finalReadGeneration < readGeneration) {
      this.failIntegrity("mailbox read generation regressed before slot reuse");
    }
    Atomics.notify(this.words, control.state);
    return finalReadGeneration === metadata.record.readGeneration;
  }

  abandon() {
    this.assertHeader();
    for (;;) {
      const state = Atomics.load(this.words, control.state);
      if (state === MailboxState.abandoned) {
        this.staged = null;
        this.wipeSlot(true);
        Atomics.notify(this.words, control.state);
        return false;
      }
      if (!validStates.has(state)) invalid("mailbox state is invalid");
      if (Atomics.compareExchange(this.words, control.state, state, MailboxState.abandoned) === state) {
        this.staged = null;
        this.wipeSlot(true);
        Atomics.notify(this.words, control.state);
        return true;
      }
    }
  }
}
