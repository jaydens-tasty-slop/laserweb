"use strict";

import { V1 } from "./scsi-protocol.js";
import { MailboxLayout, MailboxState } from "./scsi-mailbox.js";

const maximumUint32 = 0xffffffff;
const maximumUint64 = (1n << 64n) - 1n;
const maximumWaitSliceMS = 250;

export const ScsiDeviceErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  inactive: "inactive",
  deadlineExceeded: "deadline_exceeded",
  cancelled: "cancelled",
  staleRead: "stale_read",
  transport: "transport_error",
  completion: "scsi_completion_error",
  integrity: "mailbox_integrity_error",
});

export class ScsiDeviceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ScsiDeviceError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new ScsiDeviceError(code, message, details);
}

function invalid(message) {
  fail(ScsiDeviceErrorCode.invalidArgument, message);
}

function requireObject(value, label) {
  if (value === null || typeof value !== "object") invalid(`${label} is required`);
  return value;
}

function requireUint32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > maximumUint32) {
    invalid(`${label} must be a uint32`);
  }
  return value;
}

function requireUint64(value, label) {
  if (typeof value !== "bigint" || value <= 0n || value > maximumUint64) {
    invalid(`${label} must be a nonzero uint64`);
  }
  return value;
}

function asBytes(input, label) {
  if (input instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && input instanceof SharedArrayBuffer)) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  invalid(`${label} must be an ArrayBuffer or view`);
}

function asGeneration(input, label) {
  const bytes = asBytes(input, label);
  if (bytes.length !== 16 || bytes.every(byte => byte === 0)) {
    invalid(`${label} must be exactly 16 nonzero bytes`);
  }
  return Uint8Array.from(bytes);
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function copyCompletion(result) {
  return Object.freeze({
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
    requestedTransferLength: result.requestedTransferLength,
    clientReadEpoch: result.clientReadEpoch,
    osErrno: result.osErrno,
    sgTimeoutMS: result.sgTimeoutMS,
    sense: Uint8Array.from(result.sense),
    data: Uint8Array.from(result.data),
  });
}

function errorDetails(completion) {
  return {
    outcome: completion.outcome,
    policyCode: completion.policyCode,
    transportCode: completion.transportCode,
    osErrno: completion.osErrno,
    sgTimeoutMS: completion.sgTimeoutMS,
  };
}

function validateCommand(command, limits) {
  command = requireObject(command, "SCSI command");
  const cdb = Uint8Array.from(asBytes(command.cdb, "CDB"));
  if (![6, 10, 12, 16].includes(cdb.length)) invalid("CDB length is not valid for v1");
  if (command.direction !== V1.directionNone && command.direction !== V1.directionFromDevice) {
    invalid("SCSI direction is not valid for v1");
  }
  const transferLength = requireUint32(command.transferLength, "transfer length");
  if (transferLength > limits.maxTransferBytes || transferLength > V1.maxDataInBytes) {
    invalid("transfer length exceeds negotiated limits");
  }
  if ((command.direction === V1.directionNone) !== (transferLength === 0)) {
    invalid("SCSI direction and transfer length disagree");
  }
  const timeoutMS = requireUint32(command.timeoutMS, "command timeout");
  if (timeoutMS < V1.minTimeoutMS || timeoutMS > limits.maxTimeoutMS) {
    invalid("command timeout is outside negotiated limits");
  }
  return { cdb, direction: command.direction, transferLength, timeoutMS };
}

export class ScsiDevice {
  #mailbox;
  #port;
  #transportIncarnation;
  #sessionEpoch;
  #mediaGeneration;
  #limits;
  #cancellationGeneration;
  #readGeneration;
  #clientReadEpoch;
  #now;
  #wait;
  #active = true;
  #executing = false;
  #ownsMailbox = true;

  constructor(options) {
    options = requireObject(options, "ScsiDevice options");
    const mailbox = requireObject(options.mailbox, "mailbox");
    if (typeof SharedArrayBuffer === "undefined" || !(mailbox.buffer instanceof SharedArrayBuffer) ||
        !(mailbox.words instanceof Int32Array)) {
      invalid("mailbox must expose SharedArrayBuffer-backed control words");
    }
    if (typeof mailbox.publishRequest !== "function" || typeof mailbox.claimResponse !== "function" ||
        typeof mailbox.finishConsumption !== "function" || typeof mailbox.readWireContext !== "function" ||
        typeof mailbox.advanceReadGeneration !== "function" || typeof mailbox.abandon !== "function") {
      invalid("mailbox does not implement the media-side API");
    }
    const port = requireObject(options.port, "transport port");
    if (typeof port.postMessage !== "function") invalid("transport port must implement postMessage");
    if (typeof window !== "undefined" && window === globalThis) {
      invalid("ScsiDevice may run only in a media Worker");
    }
    if (typeof Atomics.wait !== "function") invalid("Atomics.wait is unavailable");

    const transportIncarnation = requireUint32(options.transportIncarnation, "transport incarnation");
    if (transportIncarnation === 0 || mailbox.incarnation !== transportIncarnation) {
      invalid("mailbox transport incarnation differs from ScsiDevice binding");
    }
    const sessionEpoch = requireUint64(options.sessionEpoch, "session epoch");
    if (mailbox.sessionEpoch !== sessionEpoch) {
      invalid("mailbox session epoch differs from ScsiDevice binding");
    }
    const mediaGeneration = asGeneration(options.mediaGeneration, "media generation");
    if (!equalBytes(mailbox.mediaGeneration, mediaGeneration)) {
      invalid("mailbox media generation differs from ScsiDevice binding");
    }

    const limits = requireObject(options.limits, "negotiated limits");
    const maxTransferBytes = requireUint32(limits.maxTransferBytes, "maximum transfer bytes");
    if (maxTransferBytes === 0 || maxTransferBytes > V1.maxDataInBytes) {
      invalid("maximum transfer bytes is outside the v1 range");
    }
    const maxTimeoutMS = requireUint32(limits.maxTimeoutMS, "maximum command timeout");
    if (maxTimeoutMS < V1.minTimeoutMS || maxTimeoutMS > V1.maxControlTimeoutMS) {
      invalid("maximum command timeout is outside the v1 range");
    }

    const cancellationGeneration = requireUint32(
      options.cancellationGeneration ?? 0, "cancellation generation",
    );
    const readGeneration = requireUint32(options.readGeneration ?? 0, "read generation");
    const clientReadEpoch = requireUint64(options.clientReadEpoch ?? 1n, "client read epoch");
    if ((Atomics.load(mailbox.words, MailboxLayout.control.transportIncarnation) >>> 0) !==
          transportIncarnation ||
        (Atomics.load(mailbox.words, MailboxLayout.control.cancellationGeneration) >>> 0) !==
          cancellationGeneration ||
        (Atomics.load(mailbox.words, MailboxLayout.control.readGeneration) >>> 0) !== readGeneration ||
        mailbox.state !== MailboxState.free) {
      invalid("mailbox is not FREE at the requested local generation");
    }

    const runtime = options.runtime === undefined ? {} : requireObject(options.runtime, "runtime");
    const now = runtime.now ?? (() => performance.now());
    const wait = runtime.wait ?? ((array, index, expected, timeout) =>
      Atomics.wait(array, index, expected, timeout));
    if (typeof now !== "function" || typeof wait !== "function") {
      invalid("runtime now and wait hooks must be functions");
    }

    this.#mailbox = mailbox;
    this.#port = port;
    this.#transportIncarnation = transportIncarnation;
    this.#sessionEpoch = sessionEpoch;
    this.#mediaGeneration = mediaGeneration;
    this.#limits = Object.freeze({ maxTransferBytes, maxTimeoutMS });
    this.#cancellationGeneration = cancellationGeneration;
    this.#readGeneration = readGeneration;
    this.#clientReadEpoch = clientReadEpoch;
    this.#now = now;
    this.#wait = wait;
  }

  get active() {
    return this.#active;
  }

  execute(command, options = {}) {
    this.#assertActive();
    if (this.#executing) invalid("ScsiDevice does not permit reentrant execution");
    const exact = validateCommand(command, this.#limits);
    options = requireObject(options, "execute options");
    this.#executing = true;
    try {
      const readEpoch = requireUint64(
        options.readEpoch ?? this.#clientReadEpoch, "client read epoch",
      );
      this.#selectReadEpoch(readEpoch);
      const deadlineMS = this.#deadline(options.deadlineMS, exact.timeoutMS);
      return this.#executeExact(exact, deadlineMS);
    } finally {
      exact.cdb.fill(0);
      this.#executing = false;
    }
  }

  detach() {
    this.#assertActive();
    if (this.#executing) invalid("ScsiDevice may detach only while idle and FREE");
    let state;
    try {
      state = this.#mailbox.state;
    } catch (error) {
      this.#terminalize("mailbox state validation failed");
      fail(ScsiDeviceErrorCode.integrity, "mailbox state validation failed before detach", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (state === MailboxState.abandoned) {
      this.#terminalize("mailbox abandoned before detach");
      fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned before detach");
    }
    if (state !== MailboxState.free) invalid("ScsiDevice may detach only while the mailbox is FREE");
    if (!this.#localBindingMatches()) {
      this.#terminalize("mailbox binding changed before detach");
      fail(ScsiDeviceErrorCode.integrity, "mailbox binding changed before detach");
    }
    if (this.#clientReadEpoch === null) {
      invalid("ScsiDevice needs an explicit read epoch before detach");
    }
    const handoff = Object.freeze({
      cancellationGeneration: this.#cancellationGeneration,
      readGeneration: this.#readGeneration,
      clientReadEpoch: this.#clientReadEpoch,
    });
    this.#active = false;
    this.#ownsMailbox = false;
    return handoff;
  }

  cancel() {
    return this.#terminalize("cancelled");
  }

  abandon() {
    return this.#terminalize("SCSI device abandoned");
  }

  #assertActive() {
    if (!this.#active) fail(ScsiDeviceErrorCode.inactive, "ScsiDevice is inactive");
  }

  #localBindingMatches() {
    const words = this.#mailbox.words;
    return (Atomics.load(words, MailboxLayout.control.transportIncarnation) >>> 0) ===
        this.#transportIncarnation &&
      (Atomics.load(words, MailboxLayout.control.cancellationGeneration) >>> 0) ===
        this.#cancellationGeneration &&
      (Atomics.load(words, MailboxLayout.control.readGeneration) >>> 0) === this.#readGeneration;
  }

  #selectReadEpoch(readEpoch) {
    if (this.#clientReadEpoch === readEpoch) return;
    let state;
    try {
      state = this.#mailbox.state;
    } catch (error) {
      this.#terminalize("mailbox state validation failed");
      fail(ScsiDeviceErrorCode.integrity, "mailbox state validation failed", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (state === MailboxState.abandoned) {
      this.#terminalize("mailbox abandoned before read-epoch change");
      fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned before changing read epoch");
    }
    if (state !== MailboxState.free) {
      this.#terminalize("read epoch changed while mailbox occupied");
      fail(ScsiDeviceErrorCode.integrity, "read epoch changed while the mailbox was occupied");
    }
    if (this.#clientReadEpoch === null) {
      this.#clientReadEpoch = readEpoch;
      return;
    }
    let next;
    try {
      next = this.#mailbox.advanceReadGeneration(this.#readGeneration);
    } catch (error) {
      this.#terminalize("read generation advance failed");
      fail(ScsiDeviceErrorCode.integrity, "mailbox rejected the read generation advance", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (next === null) {
      this.#terminalize("mailbox abandoned while advancing read epoch");
      fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned while advancing read epoch");
    }
    this.#readGeneration = next;
    this.#clientReadEpoch = readEpoch;
  }

  #deadline(deadlineInput, timeoutMS) {
    const now = this.#now();
    if (!Number.isFinite(now)) {
      this.#terminalize("invalid monotonic clock");
      fail(ScsiDeviceErrorCode.integrity, "monotonic clock returned a non-finite value");
    }
    const deadlineMS = deadlineInput ?? now + timeoutMS;
    if (!Number.isFinite(deadlineMS)) invalid("absolute deadline must be finite");
    if (deadlineMS <= now) {
      this.#terminalize("deadline exceeded");
      fail(ScsiDeviceErrorCode.deadlineExceeded, "SCSI command deadline has already elapsed");
    }
    return deadlineMS;
  }

  #executeExact(command, deadlineMS) {
    let publication;
    try {
      publication = this.#mailbox.publishRequest({
        transportIncarnation: this.#transportIncarnation,
        cancellationGeneration: this.#cancellationGeneration,
        readGeneration: this.#readGeneration,
        clientReadEpoch: this.#clientReadEpoch,
        cdb: command.cdb,
        transferCapacity: command.transferLength,
        timeoutMS: command.timeoutMS,
      });
    } catch (error) {
      const abandoned = Atomics.load(
        this.#mailbox.words, MailboxLayout.control.state,
      ) === MailboxState.abandoned;
      this.#terminalize(abandoned ? "mailbox abandoned before command" : "command publication failed");
      fail(
        abandoned ? ScsiDeviceErrorCode.cancelled : ScsiDeviceErrorCode.integrity,
        abandoned ? "mailbox was abandoned before command publication" :
          "mailbox rejected command publication",
        { cause: error instanceof Error ? error.message : "unknown mailbox failure" },
      );
    }
    if (publication === null) {
      this.#terminalize("mailbox abandoned before command");
      fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned before command publication");
    }
    try {
      this.#port.postMessage({
        type: "mailbox-kick",
        publication: {
          transportIncarnation: publication.transportIncarnation,
          cancellationGeneration: publication.cancellationGeneration,
          readGeneration: publication.readGeneration,
          clientReadEpoch: publication.clientReadEpoch,
        },
      });
    } catch (error) {
      this.#terminalize("mailbox kick failed");
      fail(ScsiDeviceErrorCode.transport, "failed to notify the transport Worker", {
        cause: error instanceof Error ? error.message : "unknown postMessage failure",
      });
    }

    this.#waitForResponse(publication, deadlineMS);
    let response;
    try {
      const wire = this.#mailbox.readWireContext();
      response = this.#mailbox.claimResponse(publication, wire.requestID === 0n ? null : wire);
    } catch (error) {
      this.#terminalize("command response correlation failed");
      fail(ScsiDeviceErrorCode.integrity, "mailbox rejected command response correlation", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (response === null) {
      if (Atomics.load(this.#mailbox.words, MailboxLayout.control.state) === MailboxState.abandoned) {
        this.#terminalize("mailbox abandoned before response claim");
        fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned before claiming command response");
      }
      this.#terminalize("missing mailbox response");
      fail(ScsiDeviceErrorCode.integrity, "terminal mailbox state had no claimable response");
    }
    return this.#consume(response);
  }

  #waitForResponse(publication, deadlineMS) {
    const words = this.#mailbox.words;
    const stateIndex = MailboxLayout.control.state;
    for (;;) {
      const state = Atomics.load(words, stateIndex);
      if (state === MailboxState.abandoned) {
        this.#terminalize("mailbox abandoned while waiting");
        fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned while waiting for a command");
      }
      if ((Atomics.load(words, MailboxLayout.control.transportIncarnation) >>> 0) !==
            publication.transportIncarnation ||
          (Atomics.load(words, MailboxLayout.control.cancellationGeneration) >>> 0) !==
            publication.cancellationGeneration) {
        this.#terminalize("mailbox binding changed");
        fail(ScsiDeviceErrorCode.integrity, "mailbox binding changed while waiting for a command");
      }
      const readGeneration = Atomics.load(words, MailboxLayout.control.readGeneration) >>> 0;
      if (readGeneration < publication.readGeneration) {
        this.#terminalize("read generation regressed");
        fail(ScsiDeviceErrorCode.integrity, "mailbox read generation regressed");
      }
      if (state === MailboxState.responseReady || state === MailboxState.transportError) return;
      if (state !== MailboxState.requestReady && state !== MailboxState.inFlight) {
        this.#terminalize("invalid mailbox state");
        fail(ScsiDeviceErrorCode.integrity, "mailbox entered an invalid waiting state", { state });
      }

      const now = this.#now();
      if (!Number.isFinite(now)) {
        this.#terminalize("invalid monotonic clock");
        fail(ScsiDeviceErrorCode.integrity, "monotonic clock returned a non-finite value");
      }
      const remainingMS = deadlineMS - now;
      if (remainingMS <= 0) {
        this.#terminalize("deadline exceeded");
        fail(ScsiDeviceErrorCode.deadlineExceeded, "SCSI command deadline elapsed");
      }
      let wake;
      try {
        wake = this.#wait(words, stateIndex, state, Math.min(maximumWaitSliceMS, remainingMS));
      } catch (error) {
        this.#terminalize("Atomics.wait failed");
        fail(ScsiDeviceErrorCode.integrity, "Atomics.wait failed in this context", {
          cause: error instanceof Error ? error.message : "unknown wait failure",
        });
      }
      if (wake !== "ok" && wake !== "not-equal" && wake !== "timed-out") {
        this.#terminalize("invalid Atomics.wait result");
        fail(ScsiDeviceErrorCode.integrity, "Atomics.wait returned an unknown result", { wake });
      }
    }
  }

  #consume(response) {
    const completion = copyCompletion(response.result);
    let reusable;
    let stateAfterConsumption;
    try {
      reusable = this.#mailbox.finishConsumption(response);
      stateAfterConsumption = this.#mailbox.state;
    } catch (error) {
      completion.sense.fill(0);
      completion.data.fill(0);
      this.#terminalize("command consumption failed");
      fail(ScsiDeviceErrorCode.integrity, "mailbox changed while consuming command response", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }

    if ((response.stale || !reusable) && stateAfterConsumption === MailboxState.free) {
      completion.sense.fill(0);
      completion.data.fill(0);
      const liveReadGeneration = Atomics.load(
        this.#mailbox.words, MailboxLayout.control.readGeneration,
      ) >>> 0;
      if (liveReadGeneration < this.#readGeneration) {
        this.#terminalize("read generation regressed");
        fail(ScsiDeviceErrorCode.integrity, "mailbox read generation regressed after consumption");
      }
      this.#readGeneration = liveReadGeneration;
      this.#clientReadEpoch = null;
      fail(ScsiDeviceErrorCode.staleRead, "command completion belongs to an old read generation");
    }

    const transportFailure = response.kind === "transport-error" ||
      completion.outcome === V1.outcomeTransportFailed;
    const terminalAfterConsumption = stateAfterConsumption !== MailboxState.free;
    if (transportFailure) {
      const details = errorDetails(completion);
      completion.sense.fill(0);
      completion.data.fill(0);
      this.#terminalize("terminal transport result");
      fail(ScsiDeviceErrorCode.transport, "transport Worker failed the SCSI command", details);
    }
    if (terminalAfterConsumption || !reusable) {
      const outcome = completion.outcome;
      completion.sense.fill(0);
      completion.data.fill(0);
      this.#terminalize("terminal command result");
      if (outcome === V1.outcomeStaleGeneration) {
        fail(ScsiDeviceErrorCode.staleRead, "transport rejected a stale media generation");
      }
      if (outcome === V1.outcomeCancelledBeforeSubmit) {
        fail(ScsiDeviceErrorCode.cancelled, "SCSI command was cancelled before submission");
      }
      if (outcome === V1.outcomeIOCTLCompleted || outcome === V1.outcomePolicyRejected) {
        fail(ScsiDeviceErrorCode.cancelled, "mailbox was abandoned during command consumption");
      }
      fail(ScsiDeviceErrorCode.completion, "SCSI command produced a terminal internal result", {
        outcome,
      });
    }
    return completion;
  }

  #terminalize(reason) {
    if (!this.#ownsMailbox) return false;
    const wasActive = this.#active;
    this.#active = false;
    try {
      this.#mailbox.abandon();
    } catch (_) {
      // The SAB terminal state is authoritative even if corruption is found
      // while wiping it. Transport notification remains best effort.
    } finally {
      if (wasActive) {
        try {
          this.#port.postMessage({
            type: "mailbox-abandon",
            reason: String(reason).slice(0, 64),
          });
        } catch (_) {
          // The hard SAB abandon does not depend on MessagePort delivery.
        }
      }
    }
    return wasActive;
  }
}
