"use strict";

import { V1 } from "./scsi-protocol.js";
import { MailboxLayout, MailboxState } from "./scsi-mailbox.js";
import { SectorDeviceError, SectorDeviceErrorCode } from "./sector-device.js";

// One producer owns the SCSI mailbox. One consumer owns tail. Publishing head
// releases complete, validated reads; publishing tail releases wiped slots.
export const ReadBuffer = Object.freeze({
  state: 0, request: 1, acknowledged: 2, lba: 3, epochLow: 4, epochHigh: 5,
  running: 6, target: 7, prefetch: 8, head: 9, tail: 10, base: 11,
  pending: 12, notification: 13, copyLock: 14, statsVersion: 15, error: 16,
  stopped: 17, words: 24, idle: 0, ready: 1, failed: 2, cancelled: 3,
  maximumBytes: 32 * 1024 * 1024,
});
export const readMetricNames = Object.freeze([
  "readCommands", "readBytes", "readMilliseconds", "serviceMilliseconds", "maximumReadMilliseconds",
]);
export const readErrorCodes = Object.freeze(Object.values(SectorDeviceErrorCode));

export function readBufferViews(shared) {
  return {
    words: new Int32Array(shared.control),
    metadata: new Int32Array(shared.metadata),
    bytes: new Uint8Array(shared.data),
    stats: new Float64Array(shared.stats),
  };
}

export function notifyReadBuffer(words) {
  Atomics.add(words, ReadBuffer.notification, 1);
  Atomics.notify(words, ReadBuffer.notification);
}

export function wipeReadBuffer(views) {
  views.bytes.fill(0);
  views.metadata.fill(0);
}

export class BufferedSectorDevice {
  #options;
  #worker;
  #shared;
  #views;
  #epoch;
  #active = true;
  #reading = false;
  #delivered = 0;
  #waitMS = 0;
  #hits = 0;
  #discards = 0;
  #position = 0;
  #cachedMetrics = Object.fromEntries(readMetricNames.map(name => [name, 0]));

  static async create(options) {
    const chunkBytes = Math.min(256, Math.floor(options.limits.maxTransferBytes / 2048)) * 2048;
    if (chunkBytes < 2048 || chunkBytes > V1.maxDataInBytes) {
      throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid read buffer command size");
    }
    const shared = {
      chunkBytes,
      slots: Math.floor(ReadBuffer.maximumBytes / chunkBytes),
      control: new SharedArrayBuffer(ReadBuffer.words * 4),
      metadata: new SharedArrayBuffer(Math.floor(ReadBuffer.maximumBytes / chunkBytes) * 8),
      data: new SharedArrayBuffer(Math.floor(ReadBuffer.maximumBytes / chunkBytes) * chunkBytes),
      stats: new SharedArrayBuffer(readMetricNames.length * 8),
    };
    const factory = options.workerFactory ?? (url => new Worker(url, { type: "module", name: "laserweb-read-buffer" }));
    const worker = factory(new URL("./read-worker.js", import.meta.url));
    const device = new BufferedSectorDevice(options, worker, shared);
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("read buffer Worker did not initialize")), V1.minTimeoutMS);
        const onMessage = event => {
          if (event.data?.type !== "read-buffer-ready" && event.data?.type !== "read-buffer-error") return;
          clearTimeout(timeout);
          worker.removeEventListener("message", onMessage);
          if (event.data.type === "read-buffer-ready") resolve();
          else reject(new Error(event.data.message));
        };
        worker.addEventListener("message", onMessage);
        worker.addEventListener("error", event => { clearTimeout(timeout); reject(new Error(event.message ?? "read buffer Worker failed")); }, { once: true });
        const { mailbox, port, workerFactory, ...binding } = options;
        worker.postMessage({ type: "read-buffer-init", shared, options: binding, mailboxBuffer: mailbox.buffer, port }, [port]);
      });
      return device;
    } catch (error) {
      device.abandon();
      throw error;
    }
  }

  constructor(options, worker, shared) {
    this.#options = { ...options, capacity: Object.freeze({ ...options.capacity }) };
    this.#worker = worker;
    this.#shared = shared;
    this.#views = readBufferViews(shared);
    this.#epoch = options.clientReadEpoch ?? 1n;
    worker.addEventListener("error", () => {
      Atomics.store(this.#views.words, ReadBuffer.state, ReadBuffer.failed);
      options.mailbox.abandon();
      Atomics.store(this.#views.words, ReadBuffer.copyLock, 0);
      Atomics.store(this.#views.words, ReadBuffer.stopped, 1);
      Atomics.notify(this.#views.words, ReadBuffer.copyLock);
      notifyReadBuffer(this.#views.words);
    });
  }

  get active() { return this.#active; }
  capacity() { return this.#options.capacity; }

  #check() {
    const { words } = this.#views;
    const mailbox = this.#options.mailbox;
    const state = Atomics.load(words, ReadBuffer.state);
    if (state === ReadBuffer.failed) {
      const code = readErrorCodes[Atomics.load(words, ReadBuffer.error)] ?? SectorDeviceErrorCode.transport;
      throw new SectorDeviceError(code, "independent buffer refill failed");
    }
    if (!this.#active || state === ReadBuffer.cancelled || mailbox.state === MailboxState.abandoned) {
      throw new SectorDeviceError(SectorDeviceErrorCode.cancelled, "read buffer was abandoned");
    }
    if ((Atomics.load(mailbox.words, MailboxLayout.control.transportIncarnation) >>> 0) !== this.#options.transportIncarnation ||
        (Atomics.load(mailbox.words, MailboxLayout.control.cancellationGeneration) >>> 0) !== (this.#options.cancellationGeneration ?? 0)) {
      this.abandon();
      throw new SectorDeviceError(SectorDeviceErrorCode.integrity, "read buffer mailbox binding changed");
    }
  }

  #wait(deadline, expected) {
    this.#check();
    const remaining = deadline - performance.now();
    if (!(remaining > 0)) {
      this.abandon();
      throw new SectorDeviceError(SectorDeviceErrorCode.deadlineExceeded, "read buffer deadline exceeded");
    }
    const started = performance.now();
    Atomics.wait(this.#views.words, ReadBuffer.notification, expected, Math.min(250, remaining));
    this.#waitMS += performance.now() - started;
    this.#check();
  }

  #reset(lba, epoch, running, deadline) {
    this.#check();
    if (typeof epoch !== "bigint" || epoch <= 0n || epoch > 0xffffffffffffffffn) {
      throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid read epoch");
    }
    const { words } = this.#views;
    this.#discards += Math.max(0, Atomics.load(words, ReadBuffer.head) - Atomics.load(words, ReadBuffer.tail));
    Atomics.store(words, ReadBuffer.lba, lba);
    Atomics.store(words, ReadBuffer.epochLow, Number(epoch & 0xffffffffn));
    Atomics.store(words, ReadBuffer.epochHigh, Number(epoch >> 32n));
    Atomics.store(words, ReadBuffer.running, running ? 1 : 0);
    const serial = (Atomics.add(words, ReadBuffer.request, 1) + 1) | 0;
    notifyReadBuffer(words);
    while (Atomics.load(words, ReadBuffer.acknowledged) !== serial) {
      const wake = Atomics.load(words, ReadBuffer.notification);
      if (Atomics.load(words, ReadBuffer.acknowledged) !== serial) this.#wait(deadline, wake);
    }
    this.#check();
    this.#epoch = epoch;
    this.#position = lba * 2048;
  }

  advanceReadEpoch(epoch) {
    if (epoch !== this.#epoch) this.#reset(0, epoch, false, performance.now() + V1.minTimeoutMS);
    else this.#check();
    return this.#epoch;
  }

  setReadPrefetch(enabled) {
    this.#check();
    if (typeof enabled !== "boolean") throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid prefetch flag");
    Atomics.store(this.#views.words, ReadBuffer.prefetch, enabled ? 1 : 0);
    if (!enabled) this.#reset(0, this.#epoch, false, performance.now() + V1.minTimeoutMS);
    notifyReadBuffer(this.#views.words);
  }

  setPrefetchTargetBytes(bytes) {
    this.#check();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > ReadBuffer.maximumBytes) {
      throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "prefetch byte target exceeds the bounded reservoir");
    }
    Atomics.store(this.#views.words, ReadBuffer.target, bytes);
    notifyReadBuffer(this.#views.words);
  }

  servicePrefetch() { this.#check(); }

  readBlocks(lba, count, epoch = this.#epoch, options = {}) {
    if (!Number.isInteger(lba) || lba < 0 || !Number.isInteger(count) || count < 1) {
      throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid block range");
    }
    return this.readAt(lba * 2048, count * 2048, epoch, options);
  }

  readAt(offset, length, epoch = this.#epoch, options = {}) {
    this.#check();
    if (this.#reading || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 ||
        length > V1.maxDataInBytes || !Number.isSafeInteger(offset + length) ||
        offset + length > (this.#options.capacity.lastLba + 1) * 2048 ||
        typeof epoch !== "bigint" || epoch <= 0n || epoch > 0xffffffffffffffffn) {
      throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid buffered read range or epoch");
    }
    const deadline = options.deadlineMS ?? performance.now() + V1.minTimeoutMS;
    if (!Number.isFinite(deadline)) throw new SectorDeviceError(SectorDeviceErrorCode.invalidArgument, "invalid buffered read deadline");
    if (deadline <= performance.now()) {
      this.abandon();
      throw new SectorDeviceError(SectorDeviceErrorCode.deadlineExceeded, "read buffer deadline exceeded");
    }
    this.#reading = true;
    const result = new Uint8Array(length);
    const waitBefore = this.#waitMS;
    try {
      const { words, metadata, bytes } = this.#views;
      if (epoch !== this.#epoch || (length > 0 && Atomics.load(words, ReadBuffer.running) === 0)) {
        this.#reset(Math.floor(offset / 2048), epoch, length > 0, deadline);
      }
      let copied = 0;
      while (copied < length) {
        this.#check();
        const wake = Atomics.load(words, ReadBuffer.notification);
        const head = Atomics.load(words, ReadBuffer.head);
        const tail = Atomics.load(words, ReadBuffer.tail);
        const position = offset + copied;
        const frontier = Math.min((this.#options.capacity.lastLba + 1) * 2048,
          (Atomics.load(words, ReadBuffer.base) >>> 0) * 2048 + head * this.#shared.chunkBytes);
        if (head < tail || head - tail > this.#shared.slots) throw new Error("read buffer indices corrupted");
        if (tail === head) {
          if (position < frontier || position >= frontier + this.#shared.chunkBytes) this.#reset(Math.floor(position / 2048), epoch, true, deadline);
          else this.#wait(deadline, wake);
          continue;
        }
        const slot = tail % this.#shared.slots;
        const start = (Atomics.load(metadata, slot * 2) >>> 0) * 2048;
        const size = Atomics.load(metadata, slot * 2 + 1);
        if (size <= 0 || size > this.#shared.chunkBytes) throw new Error("read buffer slot corrupted");
        if (position < start || position > frontier || position === frontier && frontier === (this.#options.capacity.lastLba + 1) * 2048) {
          this.#reset(Math.floor(position / 2048), epoch, true, deadline);
          continue;
        }
        if (position >= start + size) {
          bytes.fill(0, slot * this.#shared.chunkBytes, (slot + 1) * this.#shared.chunkBytes);
          Atomics.store(metadata, slot * 2 + 1, 0);
          Atomics.store(words, ReadBuffer.tail, tail + 1);
          notifyReadBuffer(words);
          continue;
        }
        const amount = Math.min(length - copied, start + size - position);
        result.set(bytes.subarray(slot * this.#shared.chunkBytes + position - start,
          slot * this.#shared.chunkBytes + position - start + amount), copied);
        copied += amount;
        this.#position = offset + copied;
      }
      this.#check();
      this.#delivered += length;
      if (length > 0 && this.#waitMS === waitBefore) this.#hits += 1;
      return result;
    } catch (error) {
      result.fill(0);
      this.abandon();
      throw error;
    } finally { this.#reading = false; }
  }

  bufferStatus() {
    const { words, metadata } = this.#views;
    const tail = Atomics.load(words, ReadBuffer.tail);
    const head = Atomics.load(words, ReadBuffer.head);
    let buffered = 0;
    for (let index = tail; index < head && index - tail < this.#shared.slots; index += 1) {
      const slot = index % this.#shared.slots;
      const start = (Atomics.load(metadata, slot * 2) >>> 0) * 2048;
      buffered += Math.max(0, start + Atomics.load(metadata, slot * 2 + 1) - Math.max(start, this.#position));
    }
    return { bufferedBytes: buffered, pendingBytes: Atomics.load(words, ReadBuffer.pending), deliveredBytes: this.#delivered };
  }

  metrics() {
    const { words, stats } = this.#views;
    // ARM32 needs a seqlock for the producer's Float64 counters.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const version = Atomics.load(words, ReadBuffer.statsVersion);
      if (version & 1) continue;
      const snapshot = Object.fromEntries(readMetricNames.map((name, index) => [name, stats[index]]));
      if (version === Atomics.load(words, ReadBuffer.statsVersion)) { this.#cachedMetrics = snapshot; break; }
    }
    return { ...this.#cachedMetrics, waitMilliseconds: this.#waitMS, prefetchHits: this.#hits, prefetchDiscards: this.#discards };
  }

  abandon() {
    if (!this.#active) return false;
    this.#active = false;
    const { words } = this.#views;
    Atomics.store(words, ReadBuffer.state, ReadBuffer.cancelled);
    this.#options.mailbox.abandon();
    notifyReadBuffer(words);
    // Let the producer notify the transport and wipe its private read result.
    // Keep termination bounded even if the worker crashed during a copy.
    const deadline = performance.now() + 1000;
    while (Atomics.compareExchange(words, ReadBuffer.copyLock, 0, 1) !== 0 && performance.now() < deadline) {
      Atomics.wait(words, ReadBuffer.copyLock, 1, 50);
    }
    while (Atomics.load(words, ReadBuffer.stopped) === 0 && performance.now() < deadline) {
      const wake = Atomics.load(words, ReadBuffer.notification);
      if (Atomics.load(words, ReadBuffer.stopped) === 0) Atomics.wait(words, ReadBuffer.notification, wake, 50);
    }
    this.#worker.terminate();
    wipeReadBuffer(this.#views);
    return true;
  }
  cancel() { return this.abandon(); }
  invalidate() { return this.abandon(); }
}
