"use strict";

import { V1, buildRead10 } from "./scsi-protocol.js";
import { MailboxLayout, MailboxState } from "./scsi-mailbox.js";

const logicalBlockSize = 2048;
const maximumLastLBA = 0xfffffffe;
const maximumUint32 = 0xffffffff;
const maximumUint64 = (1n << 64n) - 1n;
const maximumWaitSliceMS = 250;
const sgInfoOKMask = 1;
const maximumPrefetchBytes = 32 * 1024 * 1024;

export const SectorDeviceErrorCode = Object.freeze({
  invalidArgument: "invalid_argument",
  inactive: "inactive",
  deadlineExceeded: "deadline_exceeded",
  cancelled: "cancelled",
  staleRead: "stale_read",
  transport: "transport_error",
  completion: "scsi_completion_error",
  integrity: "mailbox_integrity_error",
});

export class SectorDeviceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SectorDeviceError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new SectorDeviceError(code, message, details);
}

function invalid(message) {
  fail(SectorDeviceErrorCode.invalidArgument, message);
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

function requireSafeUint(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalid(`${label} must be a nonnegative safe integer`);
  }
  return value;
}

function asGeneration(input, label, { allowZero = false } = {}) {
  let bytes;
  if (input instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && input instanceof SharedArrayBuffer)) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    invalid(`${label} must be an ArrayBuffer or view`);
  }
  if (bytes.length !== 16 || (!allowZero && bytes.every(byte => byte === 0))) {
    invalid(`${label} must be exactly 16 ${allowZero ? "" : "nonzero "}bytes`);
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

function completionDetails(result) {
  return {
    outcome: result.outcome,
    policyCode: result.policyCode,
    transportCode: result.transportCode,
    scsiStatus: result.scsiStatus,
    maskedStatus: result.maskedStatus,
    messageStatus: result.messageStatus,
    hostStatus: result.hostStatus,
    driverStatus: result.driverStatus,
    residual: result.residual,
    sgInfo: result.sgInfo,
    osErrno: result.osErrno,
    sgTimeoutMS: result.sgTimeoutMS,
    sense: Uint8Array.from(result.sense),
  };
}

function cleanReadFailure(result, expectedLength, expectedEpoch, expectedTimeoutMS) {
  if (result.outcome !== V1.outcomeIOCTLCompleted) return "READ(10) did not complete its ioctl";
  if (result.policyCode !== 0 || result.transportCode !== 0 || result.osErrno !== 0) {
    return "completed READ(10) carries an error code";
  }
  if (result.scsiStatus !== 0 || result.maskedStatus !== 0 || result.messageStatus !== 0 ||
      result.hostStatus !== 0 || result.driverStatus !== 0 ||
      (result.sgInfo & sgInfoOKMask) !== 0 || result.sense.length !== 0) {
    return "READ(10) completion status is not clean";
  }
  if (result.residual !== 0) return "READ(10) completed with a residual";
  if (result.requestedTransferLength !== expectedLength || result.data.length !== expectedLength) {
    return "READ(10) returned the wrong byte length";
  }
  if (result.clientReadEpoch !== expectedEpoch) return "READ(10) returned the wrong read epoch";
  if (result.sgTimeoutMS !== expectedTimeoutMS) return "READ(10) returned the wrong SG timeout";
  return null;
}

export class SectorDevice {
  #mailbox;
  #port;
  #capacity;
  #transportIncarnation;
  #sessionEpoch;
  #mediaGeneration;
  #maximumBlocksPerCommand;
  #readAheadBlocks;
  #readTimeoutMS;
  #cancellationGeneration;
  #readGeneration;
  #clientReadEpoch;
  #now;
  #wait;
  #cacheFirstLBA = 0;
  #cache = null;
  #prefetchEnabled = false;
  #prefetch = null;
  #prefetched = [];
  #prefetchTargetBytes = 0;
  #nextDemandLBA = 0;
  #deliveredBytes = 0;
  #metrics = {
    readCommands: 0, readBytes: 0, readMilliseconds: 0, waitMilliseconds: 0,
    serviceMilliseconds: 0, maximumReadMilliseconds: 0,
    prefetchHits: 0, prefetchDiscards: 0,
  };
  #active = true;
  #reading = false;

  constructor(options) {
    options = requireObject(options, "SectorDevice options");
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
      invalid("SectorDevice may run only in a media Worker");
    }
    if (typeof Atomics.wait !== "function") invalid("Atomics.wait is unavailable");

    const transportIncarnation = requireUint32(options.transportIncarnation, "transport incarnation");
    if (transportIncarnation === 0 || mailbox.incarnation !== transportIncarnation) {
      invalid("mailbox transport incarnation differs from SectorDevice binding");
    }
    const sessionEpoch = requireUint64(options.sessionEpoch, "session epoch");
    if (mailbox.sessionEpoch !== sessionEpoch) {
      invalid("mailbox session epoch differs from SectorDevice binding");
    }
    const mediaGeneration = asGeneration(options.mediaGeneration, "media generation");
    if (!equalBytes(mailbox.mediaGeneration, mediaGeneration)) {
      invalid("mailbox media generation differs from SectorDevice binding");
    }

    const capacity = requireObject(options.capacity, "capacity");
    const lastLBA = requireUint32(capacity.lastLba, "last LBA");
    if (lastLBA > maximumLastLBA) invalid("last LBA must not be the READ CAPACITY sentinel");
    if (capacity.logicalBlockSize !== logicalBlockSize) {
      invalid("logical block size must be exactly 2048 bytes");
    }

    const limits = requireObject(options.limits, "negotiated limits");
    const maxTransferBytes = requireUint32(limits.maxTransferBytes, "maximum transfer bytes");
    if (maxTransferBytes < logicalBlockSize || maxTransferBytes > V1.maxDataInBytes) {
      invalid("maximum transfer bytes cannot carry a sector or exceeds v1");
    }
    const maximumBlocksPerCommand = Math.min(256, Math.floor(maxTransferBytes / logicalBlockSize));
    const readAheadBlocks = options.readAheadBlocks;
    if (readAheadBlocks !== undefined &&
        (!Number.isInteger(readAheadBlocks) || readAheadBlocks < 1 ||
         readAheadBlocks > maximumBlocksPerCommand)) {
      invalid("read-ahead blocks must be an integer within the negotiated command limit");
    }
    const maxTimeoutMS = requireUint32(limits.maxTimeoutMS, "maximum read timeout");
    if (maxTimeoutMS < V1.minTimeoutMS || maxTimeoutMS > V1.maxReadTimeoutMS) {
      invalid("maximum read timeout is outside the negotiated v1 range");
    }
    const readTimeoutMS = requireUint32(options.readTimeoutMS ?? V1.minTimeoutMS, "READ timeout");
    if (readTimeoutMS < V1.minTimeoutMS || readTimeoutMS > maxTimeoutMS) {
      invalid("READ timeout is outside negotiated limits");
    }

    const cancellationGeneration = requireUint32(
      options.cancellationGeneration ?? 0, "cancellation generation",
    );
    const readGeneration = requireUint32(options.readGeneration ?? 0, "read generation");
    const clientReadEpoch = requireUint64(options.clientReadEpoch ?? 1n, "client read epoch");
    const words = mailbox.words;
    if ((Atomics.load(words, MailboxLayout.control.transportIncarnation) >>> 0) !== transportIncarnation ||
        (Atomics.load(words, MailboxLayout.control.cancellationGeneration) >>> 0) !== cancellationGeneration ||
        (Atomics.load(words, MailboxLayout.control.readGeneration) >>> 0) !== readGeneration ||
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
    this.#capacity = Object.freeze({ lastLba: lastLBA, logicalBlockSize });
    this.#transportIncarnation = transportIncarnation;
    this.#sessionEpoch = sessionEpoch;
    this.#mediaGeneration = mediaGeneration;
    this.#maximumBlocksPerCommand = maximumBlocksPerCommand;
    this.#readAheadBlocks = readAheadBlocks ?? 0;
    this.#readTimeoutMS = readTimeoutMS;
    this.#cancellationGeneration = cancellationGeneration;
    this.#readGeneration = readGeneration;
    this.#clientReadEpoch = clientReadEpoch;
    this.#now = now;
    this.#wait = wait;
  }

  get active() {
    return this.#active;
  }

  capacity() {
    return this.#capacity;
  }

  metrics() {
    return { ...this.#metrics };
  }

  // One speculative READ uses the existing, single-command mailbox. Its
  // response can arrive while the decoder consumes the current private cache.
  // Probes and callers without read-ahead retain the exact-demand behavior.
  setReadPrefetch(enabled) {
    this.#assertActive();
    if (typeof enabled !== "boolean" || (enabled && this.#readAheadBlocks === 0)) {
      invalid("prefetch requires a read-ahead window");
    }
    if (!enabled) {
      this.#discardPrefetch();
      this.#clearReadBuffer();
    }
    this.#prefetchEnabled = enabled;
    if (enabled && this.#prefetchTargetBytes === 0) {
      this.#prefetchTargetBytes = 2 * this.#readAheadBlocks * logicalBlockSize;
    }
  }

  setPrefetchTargetBytes(bytes) {
    this.#assertActive();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maximumPrefetchBytes) {
      invalid("prefetch byte target exceeds the bounded reservoir");
    }
    this.#prefetchTargetBytes = bytes;
  }

  bufferStatus() {
    const cached = this.#cache === null ? 0 : Math.max(0,
      this.#cacheFirstLBA + this.#cache.byteLength / logicalBlockSize - this.#nextDemandLBA,
    ) * logicalBlockSize;
    return {
      bufferedBytes: cached + this.#prefetched.reduce((sum, entry) => sum + entry.bytes.byteLength, 0),
      pendingBytes: (this.#prefetch?.blockCount ?? 0) * logicalBlockSize,
      deliveredBytes: this.#deliveredBytes,
    };
  }

  // A transport notification is only a wakeup hint. The correlated SAB
  // completion still authorizes every byte. Never wait in this background path.
  servicePrefetch() {
    this.#assertActive();
    if (this.#reading) return;
    this.#collectReadyPrefetch();
    this.#startPrefetch();
  }

  #collectReadyPrefetch() {
    if (this.#prefetch !== null &&
        [MailboxState.responseReady, MailboxState.transportError].includes(this.#mailbox.state)) {
      const pending = this.#prefetch;
      this.#prefetch = null;
      const bytes = this.#finishRead(pending, this.#now() + this.#readTimeoutMS);
      this.#prefetched.push({ lba: pending.lba, bytes });
    }
  }

  advanceReadEpoch(nextEpoch) {
    try {
      this.#assertActive();
      this.#selectReadEpoch(requireUint64(nextEpoch, "client read epoch"));
      return this.#clientReadEpoch;
    } catch (error) {
      this.#clearReadBuffer();
      throw error;
    }
  }

  readBlocks(lba, blockCount, readEpoch = this.#clientReadEpoch, options = {}) {
    this.#enterRead();
    try {
      lba = requireUint32(lba, "LBA");
      if (!Number.isInteger(blockCount) || blockCount < 1 ||
          blockCount * logicalBlockSize > V1.maxDataInBytes) {
        invalid("block count must fit the bounded v1 read result");
      }
      this.#checkRange(lba, blockCount);
      this.#selectReadEpoch(requireUint64(readEpoch, "client read epoch"));
      const deadlineMS = this.#deadline(options);
      return this.#readSpan(lba, blockCount, deadlineMS);
    } catch (error) {
      this.#clearReadBuffer();
      throw error;
    } finally {
      this.#reading = false;
    }
  }

  readAt(byteOffset, byteLength, readEpoch = this.#clientReadEpoch, options = {}) {
    this.#enterRead();
    try {
      byteOffset = requireSafeUint(byteOffset, "byte offset");
      byteLength = requireSafeUint(byteLength, "byte length");
      if (byteLength > V1.maxDataInBytes) invalid("byte length exceeds the bounded v1 read result");
      const end = byteOffset + byteLength;
      if (!Number.isSafeInteger(end) || end > (this.#capacity.lastLba + 1) * logicalBlockSize) {
        invalid("byte range exceeds device capacity");
      }
      this.#selectReadEpoch(requireUint64(readEpoch, "client read epoch"));
      if (byteLength === 0) return new Uint8Array(0);
      const deadlineMS = this.#deadline(options);
      const firstLBA = Math.floor(byteOffset / logicalBlockSize);
      const firstByte = byteOffset % logicalBlockSize;
      const blockCount = Math.ceil((firstByte + byteLength) / logicalBlockSize);
      const span = this.#readSpan(firstLBA, blockCount, deadlineMS);
      const result = span.slice(firstByte, firstByte + byteLength);
      span.fill(0);
      return result;
    } catch (error) {
      this.#clearReadBuffer();
      throw error;
    } finally {
      this.#reading = false;
    }
  }

  cancel() {
    return this.#abandon("cancelled");
  }

  invalidate(newMediaGeneration) {
    this.#clearReadBuffer();
    asGeneration(newMediaGeneration, "new media generation", { allowZero: true });
    return this.#abandon("media generation invalidated");
  }

  abandon() {
    return this.#abandon("sector device abandoned");
  }

  #assertActive() {
    if (!this.#active) fail(SectorDeviceErrorCode.inactive, "SectorDevice is inactive");
  }

  #enterRead() {
    this.#assertActive();
    if (this.#reading) {
      this.#clearReadBuffer();
      invalid("SectorDevice does not permit reentrant reads");
    }
    this.#reading = true;
  }

  #selectReadEpoch(readEpoch) {
    if (this.#clientReadEpoch === readEpoch) return;
    this.#discardPrefetch();
    this.#clearReadBuffer();
    let state;
    try {
      state = this.#mailbox.state;
    } catch (error) {
      this.#abandon("mailbox state validation failed");
      fail(SectorDeviceErrorCode.integrity, "mailbox state validation failed", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (state === MailboxState.abandoned) {
      this.#active = false;
      fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned before changing read epoch");
    }
    if (state !== MailboxState.free) {
      fail(SectorDeviceErrorCode.integrity, "read epoch changed while the mailbox was occupied");
    }
    if (this.#clientReadEpoch === null) {
      this.#clientReadEpoch = readEpoch;
      return;
    }
    let next;
    try {
      next = this.#mailbox.advanceReadGeneration(this.#readGeneration);
    } catch (error) {
      this.#abandon("read generation advance failed");
      fail(SectorDeviceErrorCode.integrity, "mailbox rejected the read generation advance", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (next === null) {
      this.#active = false;
      fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned while advancing read epoch");
    }
    this.#readGeneration = next;
    this.#clientReadEpoch = readEpoch;
  }

  #deadline(options) {
    options = requireObject(options, "read options");
    const now = this.#now();
    if (!Number.isFinite(now)) {
      this.#abandon("invalid monotonic clock");
      fail(SectorDeviceErrorCode.integrity, "monotonic clock returned a non-finite value");
    }
    const deadlineMS = options.deadlineMS ?? now + this.#readTimeoutMS;
    if (!Number.isFinite(deadlineMS)) invalid("absolute deadline must be finite");
    if (deadlineMS <= now) {
      this.#abandon("deadline exceeded");
      fail(SectorDeviceErrorCode.deadlineExceeded, "READ deadline has already elapsed");
    }
    return deadlineMS;
  }

  #checkRange(lba, blockCount) {
    if (lba > this.#capacity.lastLba || blockCount - 1 > this.#capacity.lastLba - lba) {
      invalid("block range exceeds device capacity");
    }
  }

  #readSpan(firstLBA, blockCount, deadlineMS) {
    if (this.#readAheadBlocks !== 0) {
      return this.#readAheadSpan(firstLBA, blockCount, deadlineMS);
    }
    this.#checkRange(firstLBA, blockCount);
    const output = new Uint8Array(blockCount * logicalBlockSize);
    let nextLBA = firstLBA;
    let remaining = blockCount;
    let offset = 0;
    try {
      while (remaining > 0) {
        const count = Math.min(remaining, this.#maximumBlocksPerCommand);
        const chunk = this.#readCommand(nextLBA, count, deadlineMS);
        output.set(chunk, offset);
        chunk.fill(0);
        nextLBA += count;
        remaining -= count;
        offset += count * logicalBlockSize;
      }
      return output;
    } catch (error) {
      output.fill(0);
      throw error;
    }
  }

  #readAheadSpan(firstLBA, blockCount, deadlineMS) {
    this.#checkRange(firstLBA, blockCount);
    const output = new Uint8Array(blockCount * logicalBlockSize);
    let nextLBA = firstLBA;
    let remaining = blockCount;
    let offset = 0;
    try {
      while (remaining > 0) {
        const copied = this.#copyCachedBlocks(nextLBA, remaining, output, offset);
        if (copied > 0) {
          nextLBA += copied;
          remaining -= copied;
          offset += copied * logicalBlockSize;
          continue;
        }

        this.#clearCache();
        const capacityBlocks = this.#capacity.lastLba - nextLBA + 1;
        const fetchBlocks = Math.min(
          Math.max(remaining, this.#readAheadBlocks),
          this.#maximumBlocksPerCommand,
          capacityBlocks,
        );
        const queued = this.#prefetched[0];
        if (queued !== undefined && nextLBA >= queued.lba &&
            nextLBA < queued.lba + queued.bytes.byteLength / logicalBlockSize) {
          this.#prefetched.shift();
          this.#cacheFirstLBA = queued.lba;
          this.#cache = queued.bytes;
          this.#metrics.prefetchHits += 1;
        } else if (this.#prefetch !== null && nextLBA >= this.#prefetch.lba &&
            nextLBA < this.#prefetch.lba + this.#prefetch.blockCount) {
          const pending = this.#prefetch;
          this.#prefetch = null;
          this.#clearPrefetched();
          this.#cacheFirstLBA = pending.lba;
          this.#cache = this.#finishRead(pending, deadlineMS);
          this.#metrics.prefetchHits += 1;
        } else {
          this.#discardPrefetch();
          this.#cacheFirstLBA = nextLBA;
          this.#cache = this.#readCommand(nextLBA, fetchBlocks, deadlineMS);
        }
      }
      this.#nextDemandLBA = nextLBA;
      this.#deliveredBytes += output.byteLength;
      this.#startPrefetch();
      return output;
    } catch (error) {
      output.fill(0);
      this.#clearReadBuffer();
      throw error;
    }
  }

  #copyCachedBlocks(lba, blockCount, destination, destinationOffset) {
    if (this.#cache === null) return 0;
    const cacheBlocks = this.#cache.byteLength / logicalBlockSize;
    if (lba < this.#cacheFirstLBA || lba >= this.#cacheFirstLBA + cacheBlocks) return 0;
    this.#assertCacheAuthority();
    const cacheBlockOffset = lba - this.#cacheFirstLBA;
    const copiedBlocks = Math.min(blockCount, cacheBlocks - cacheBlockOffset);
    const byteOffset = cacheBlockOffset * logicalBlockSize;
    destination.set(
      this.#cache.subarray(byteOffset, byteOffset + copiedBlocks * logicalBlockSize),
      destinationOffset,
    );
    return copiedBlocks;
  }

  #assertCacheAuthority() {
    let state;
    try {
      state = this.#mailbox.state;
    } catch (error) {
      this.#abandon("cached READ authority validation failed");
      fail(SectorDeviceErrorCode.integrity, "mailbox changed while validating cached READ authority", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (state === MailboxState.abandoned) {
      this.#clearCache();
      this.#active = false;
      fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned before cached READ");
    }
    const ownPrefetch = this.#prefetch !== null &&
      [MailboxState.requestReady, MailboxState.inFlight,
        MailboxState.responseReady].includes(state);
    if (state === MailboxState.transportError && this.#prefetch !== null) {
      const pending = this.#prefetch;
      this.#prefetch = null;
      this.#finishRead(pending, this.#now() + this.#readTimeoutMS);
    }
    if (state !== MailboxState.free && !ownPrefetch) {
      this.#abandon("mailbox occupied before cached READ");
      fail(SectorDeviceErrorCode.integrity, "mailbox was occupied before cached READ");
    }
    if ((Atomics.load(this.#mailbox.words, MailboxLayout.control.cancellationGeneration) >>> 0) !==
        this.#cancellationGeneration) {
      this.#abandon("mailbox binding changed before cached READ");
      fail(SectorDeviceErrorCode.integrity, "mailbox binding changed before cached READ");
    }
    const liveReadGeneration = Atomics.load(
      this.#mailbox.words, MailboxLayout.control.readGeneration,
    ) >>> 0;
    if (liveReadGeneration < this.#readGeneration) {
      this.#abandon("read generation regressed before cached READ");
      fail(SectorDeviceErrorCode.integrity, "mailbox read generation regressed before cached READ");
    }
    if (liveReadGeneration > this.#readGeneration) {
      this.#clearReadBuffer();
      this.#readGeneration = liveReadGeneration;
      this.#clientReadEpoch = null;
      fail(SectorDeviceErrorCode.staleRead, "cached READ belongs to an old read generation");
    }
  }

  #clearPrefetched() {
    for (const entry of this.#prefetched) entry.bytes.fill(0);
    this.#metrics.prefetchDiscards += this.#prefetched.length;
    this.#prefetched = [];
  }

  #clearReadBuffer() {
    this.#clearCache();
    this.#clearPrefetched();
  }

  #clearCache() {
    if (this.#cache !== null) this.#cache.fill(0);
    this.#cache = null;
    this.#cacheFirstLBA = 0;
  }

  #readCommand(lba, blockCount, deadlineMS) {
    return this.#finishRead(this.#startRead(lba, blockCount, deadlineMS), deadlineMS);
  }

  #startPrefetch() {
    if (!this.#prefetchEnabled || this.#cache === null) return;
    // Synchronous demux reads can keep the Worker busy before its transport
    // notification runs. Collect an already completed read here so the next
    // transfer overlaps demuxing instead of waiting for the event loop.
    this.#collectReadyPrefetch();
    if (this.#prefetch !== null) return;
    const retainedBytes = this.#cache.byteLength +
      this.#prefetched.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);
    const availableBlocks = Math.floor((this.#prefetchTargetBytes - retainedBytes) / logicalBlockSize);
    const tail = this.#prefetched.at(-1);
    const lba = tail === undefined
      ? this.#cacheFirstLBA + this.#cache.byteLength / logicalBlockSize
      : tail.lba + tail.bytes.byteLength / logicalBlockSize;
    const blockCount = Math.min(this.#readAheadBlocks, this.#capacity.lastLba - lba + 1, availableBlocks);
    if (blockCount <= 0) return;
    const deadlineMS = this.#now() + this.#readTimeoutMS;
    this.#prefetch = this.#startRead(lba, blockCount, deadlineMS);
  }

  #discardPrefetch() {
    this.#clearPrefetched();
    if (this.#prefetch === null) return;
    const pending = this.#prefetch;
    this.#prefetch = null;
    const bytes = this.#finishRead(pending, this.#now() + this.#readTimeoutMS);
    bytes.fill(0);
    this.#metrics.prefetchDiscards += 1;
  }

  #startRead(lba, blockCount, deadlineMS) {
    const now = this.#now();
    if (!Number.isFinite(now)) {
      this.#abandon("invalid monotonic clock");
      fail(SectorDeviceErrorCode.integrity, "monotonic clock returned a non-finite value");
    }
    if (deadlineMS <= now) {
      this.#abandon("deadline exceeded");
      fail(SectorDeviceErrorCode.deadlineExceeded, "READ deadline elapsed before publication");
    }
    const command = buildRead10(lba, blockCount);
    const transferLength = blockCount * logicalBlockSize;
    let publication;
    try {
      try {
        publication = this.#mailbox.publishRequest({
          transportIncarnation: this.#transportIncarnation,
          cancellationGeneration: this.#cancellationGeneration,
          readGeneration: this.#readGeneration,
          clientReadEpoch: this.#clientReadEpoch,
          cdb: command.cdb,
          transferCapacity: transferLength,
          timeoutMS: this.#readTimeoutMS,
        });
      } catch (error) {
        const abandoned = Atomics.load(
          this.#mailbox.words, MailboxLayout.control.state,
        ) === MailboxState.abandoned;
        this.#abandon(abandoned ? "mailbox abandoned before READ" : "READ publication failed");
        fail(
          abandoned ? SectorDeviceErrorCode.cancelled : SectorDeviceErrorCode.integrity,
          abandoned
            ? "mailbox was abandoned before READ publication"
            : "mailbox rejected READ publication",
          { cause: error instanceof Error ? error.message : "unknown mailbox failure" },
        );
      }
    } finally {
      command.cdb.fill(0);
    }
    if (publication === null) {
      this.#abandon("mailbox abandoned before READ");
      fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned before READ publication");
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
      this.#abandon("mailbox kick failed");
      fail(SectorDeviceErrorCode.transport, "failed to notify the transport Worker", {
        cause: error instanceof Error ? error.message : "unknown postMessage failure",
      });
    }

    return { publication, lba, blockCount, startedMS: now };
  }

  #finishRead(pending, deadlineMS) {
    const { publication, blockCount } = pending;
    const transferLength = blockCount * logicalBlockSize;
    const waitStartedMS = this.#now();
    this.#waitForResponse(publication, deadlineMS);
    this.#metrics.waitMilliseconds += Math.max(0, this.#now() - waitStartedMS);
    let response;
    try {
      const wire = this.#mailbox.readWireContext();
      response = this.#mailbox.claimResponse(publication, wire.requestID === 0n ? null : wire);
    } catch (error) {
      this.#abandon("READ response correlation failed");
      fail(SectorDeviceErrorCode.integrity, "mailbox rejected READ response correlation", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }
    if (response === null) {
      if (Atomics.load(this.#mailbox.words, MailboxLayout.control.state) === MailboxState.abandoned) {
        this.#active = false;
        fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned before claiming READ response");
      }
      this.#abandon("missing mailbox response");
      fail(SectorDeviceErrorCode.integrity, "terminal mailbox state had no claimable response");
    }
    const copied = this.#consume(response, transferLength, pending.lba);
    const elapsedMS = Math.max(0, this.#now() - pending.startedMS);
    this.#metrics.readCommands += 1;
    this.#metrics.readBytes += transferLength;
    this.#metrics.readMilliseconds += elapsedMS;
    this.#metrics.serviceMilliseconds += response.result.durationMS;
    this.#metrics.maximumReadMilliseconds = Math.max(
      this.#metrics.maximumReadMilliseconds, elapsedMS,
    );
    return copied;
  }

  #waitForResponse(publication, deadlineMS) {
    const words = this.#mailbox.words;
    const stateIndex = MailboxLayout.control.state;
    for (;;) {
      const state = Atomics.load(words, stateIndex);
      if (state === MailboxState.abandoned) {
        this.#active = false;
        fail(SectorDeviceErrorCode.cancelled, "mailbox was abandoned while waiting for READ");
      }
      if ((Atomics.load(words, MailboxLayout.control.transportIncarnation) >>> 0) !==
          publication.transportIncarnation ||
          (Atomics.load(words, MailboxLayout.control.cancellationGeneration) >>> 0) !==
          publication.cancellationGeneration) {
        this.#abandon("mailbox binding changed");
        fail(SectorDeviceErrorCode.integrity, "mailbox binding changed while waiting for READ");
      }
      const readGeneration = Atomics.load(words, MailboxLayout.control.readGeneration) >>> 0;
      if (readGeneration < publication.readGeneration) {
        this.#abandon("read generation regressed");
        fail(SectorDeviceErrorCode.integrity, "mailbox read generation regressed");
      }
      if (state === MailboxState.responseReady || state === MailboxState.transportError) return;
      if (state !== MailboxState.requestReady && state !== MailboxState.inFlight) {
        this.#abandon("invalid mailbox state");
        fail(SectorDeviceErrorCode.integrity, "mailbox entered an invalid waiting state", { state });
      }

      const now = this.#now();
      if (!Number.isFinite(now)) {
        this.#abandon("invalid monotonic clock");
        fail(SectorDeviceErrorCode.integrity, "monotonic clock returned a non-finite value");
      }
      const remainingMS = deadlineMS - now;
      if (remainingMS <= 0) {
        this.#abandon("deadline exceeded");
        fail(SectorDeviceErrorCode.deadlineExceeded, "READ deadline elapsed");
      }
      let wake;
      try {
        wake = this.#wait(words, stateIndex, state, Math.min(maximumWaitSliceMS, remainingMS));
      } catch (error) {
        this.#abandon("Atomics.wait failed");
        fail(SectorDeviceErrorCode.integrity, "Atomics.wait is unavailable in this context", {
          cause: error instanceof Error ? error.message : "unknown wait failure",
        });
      }
      if (wake !== "ok" && wake !== "not-equal" && wake !== "timed-out") {
        this.#abandon("invalid Atomics.wait result");
        fail(SectorDeviceErrorCode.integrity, "Atomics.wait returned an unknown result", { wake });
      }
    }
  }

  #consume(response, transferLength, lba) {
    const result = response.result;
    const details = completionDetails(result);
    const failure = response.kind === "transport-error"
      ? "transport Worker failed the READ"
      : cleanReadFailure(result, transferLength, this.#clientReadEpoch, this.#readTimeoutMS);
    if (failure !== null && response.kind !== "transport-error") {
      // Diagnostic: record the drive's refusal of a READ
      // (status and sense key/ASC/ASCQ only; never sector data).
      const sense = details.sense;
      const fixed = sense.length >= 14 && (sense[0] & 0x7f) >= 0x70 && (sense[0] & 0x7f) <= 0x71;
      const hex = value => value === undefined ? "--" : value.toString(16).padStart(2, "0");
      globalThis.console?.info?.(`[LASERWEB media] READ(10) refused: lba ${lba} blocks ` +
        `${transferLength / logicalBlockSize} status ${hex(details.scsiStatus)} sense ` +
        (fixed ? `${hex(sense[2] & 0x0f)}/${hex(sense[12])}/${hex(sense[13])}`
          : `${hex(sense[1] & 0x0f)}/${hex(sense[2])}/${hex(sense[3])}`) + ` (${failure})`);
    }
    let copied = null;
    if (!response.stale && failure === null) {
      // The mailbox view is already a Uint8Array. Copy it in bulk before
      // releasing/wiping the slot; Array.from's iterable conversion is costly
      // for command-sized buffers on older Android JavaScript engines.
      copied = new Uint8Array(result.data.byteLength);
      copied.set(result.data);
    }

    let reusable;
    let stateAfterConsumption;
    try {
      reusable = this.#mailbox.finishConsumption(response);
      stateAfterConsumption = this.#mailbox.state;
    } catch (error) {
      if (copied !== null) copied.fill(0);
      this.#abandon("READ consumption failed");
      fail(SectorDeviceErrorCode.integrity, "mailbox changed while consuming READ", {
        cause: error instanceof Error ? error.message : "unknown mailbox failure",
      });
    }

    if ((response.stale || !reusable) && stateAfterConsumption === MailboxState.free) {
      if (copied !== null) copied.fill(0);
      const liveReadGeneration = Atomics.load(
        this.#mailbox.words, MailboxLayout.control.readGeneration,
      ) >>> 0;
      if (liveReadGeneration < this.#readGeneration) {
        this.#abandon("read generation regressed");
        fail(SectorDeviceErrorCode.integrity, "mailbox read generation regressed after consumption");
      }
      this.#readGeneration = liveReadGeneration;
      this.#clientReadEpoch = null;
      fail(SectorDeviceErrorCode.staleRead, "READ completion belongs to an old read generation");
    }

    const terminalAfterConsumption = stateAfterConsumption !== MailboxState.free;
    if (terminalAfterConsumption) {
      if (copied !== null) copied.fill(0);
      this.#abandon("mailbox terminal after READ");
    }

    if (failure !== null) {
      if (!reusable || result.outcome !== V1.outcomeIOCTLCompleted) {
        this.#abandon("terminal READ result");
      }
      let code = SectorDeviceErrorCode.completion;
      if (response.kind === "transport-error" || result.outcome === V1.outcomeTransportFailed) {
        code = SectorDeviceErrorCode.transport;
      } else if (result.outcome === V1.outcomeStaleGeneration) {
        code = SectorDeviceErrorCode.staleRead;
      } else if (result.outcome === V1.outcomeCancelledBeforeSubmit) {
        code = SectorDeviceErrorCode.cancelled;
      }
      fail(code, failure, details);
    }
    if (!reusable || terminalAfterConsumption) {
      if (copied !== null) copied.fill(0);
      this.#abandon("mailbox terminal after READ");
      fail(SectorDeviceErrorCode.cancelled, "mailbox became terminal after READ consumption");
    }
    return copied;
  }

  #abandon(reason = "sector device abandoned") {
    this.#clearReadBuffer();
    this.#prefetch = null;
    const wasActive = this.#active;
    this.#active = false;
    try {
      this.#mailbox.abandon();
    } catch (_) {
      // Corruption teardown may throw after terminalizing the SAB. Transport
      // notification still has to happen, and no mailbox error escapes here.
    } finally {
      if (wasActive) {
        try {
          this.#port.postMessage({
            type: "mailbox-abandon",
            reason: String(reason).slice(0, 64),
          });
        } catch (_) {
          // SAB abandonment is authoritative; transport notification is best effort.
        }
      }
    }
    return wasActive;
  }
}
