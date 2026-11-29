"use strict";

import { attachMailbox, MailboxState } from "./scsi-mailbox.js";
import { SectorDevice } from "./sector-device.js";
import { ReadBuffer as C, readBufferViews, notifyReadBuffer, wipeReadBuffer, readMetricNames, readErrorCodes } from "./read-buffer.js";

self.addEventListener("message", event => {
  if (event.data?.type !== "read-buffer-init") return;
  const { shared, options, mailboxBuffer, port } = event.data;
  const views = readBufferViews(shared);
  const { words, metadata, bytes, stats } = views;
  let device;
  let mailbox;
  try {
    mailbox = attachMailbox(mailboxBuffer, options);
    device = new SectorDevice({ ...options, mailbox, port, readAheadBlocks: shared.chunkBytes / 2048 });
    device.setPrefetchTargetBytes(2 * shared.chunkBytes);
    let physicalPrefetch = false;
    Atomics.store(words, C.state, C.ready);
    self.postMessage({ type: "read-buffer-ready" });
    let serial = 0;
    let lba = 0;
    let epoch = options.clientReadEpoch ?? 1n;
    while (Atomics.load(words, C.state) === C.ready && mailbox.state !== MailboxState.abandoned) {
      const wake = Atomics.load(words, C.notification);
      const requested = Atomics.load(words, C.request);
      const prefetch = Atomics.load(words, C.prefetch) !== 0;
      if (prefetch !== physicalPrefetch) {
        device.setReadPrefetch(prefetch);
        physicalPrefetch = prefetch;
        Atomics.store(words, C.pending, device.bufferStatus().pendingBytes);
      }
      if (requested !== serial) {
        // A reset is acknowledged only after the old READ has completed and all
        // old bytes are wiped. The consumer waits for this fence before reading.
        wipeReadBuffer(views);
        lba = Atomics.load(words, C.lba) >>> 0;
        const nextEpoch = BigInt(Atomics.load(words, C.epochLow) >>> 0) |
          BigInt(Atomics.load(words, C.epochHigh) >>> 0) << 32n;
        device.advanceReadEpoch(nextEpoch);
        Atomics.store(words, C.pending, device.bufferStatus().pendingBytes);
        epoch = nextEpoch;
        Atomics.store(words, C.head, 0);
        Atomics.store(words, C.tail, 0);
        Atomics.store(words, C.base, lba);
        serial = requested;
        Atomics.store(words, C.acknowledged, serial);
        notifyReadBuffer(words);
        continue;
      }
      const head = Atomics.load(words, C.head);
      const tail = Atomics.load(words, C.tail);
      // The physical device can own one correlated lookahead READ while the
      // shared reservoir is full. Reserve its bytes within the advertised cap;
      // otherwise a full 32 MiB target overflows the diagnostics' byte budget
      // and causes valid buffering metrics to be rejected.
      const targetSlots = Atomics.load(words, C.prefetch) === 0 ? 1 :
        Math.max(1, Math.min(shared.slots - 1, Math.floor(Atomics.load(words, C.target) / shared.chunkBytes)));
      if (Atomics.load(words, C.running) === 0 || head - tail >= targetSlots || lba > options.capacity.lastLba) {
        Atomics.wait(words, C.notification, wake, 250);
        continue;
      }
      if (head >= 0x7ffffffe) throw new Error("read buffer sequence exhausted");
      const count = Math.min(shared.chunkBytes / 2048, options.capacity.lastLba + 1 - lba);
      Atomics.store(words, C.pending, count * 2048);
      // SectorDevice launches one correlated lookahead READ before returning.
      // That read overlaps copying/accounting here and remains bounded to one
      // mailbox command even when the shared reservoir reaches its target.
      const read = device.readBlocks(lba, count, epoch);
      Atomics.store(words, C.pending, device.bufferStatus().pendingBytes);
      Atomics.add(words, C.statsVersion, 1);
      const metrics = device.metrics();
      readMetricNames.forEach((name, index) => { stats[index] = metrics[name]; });
      Atomics.add(words, C.statsVersion, 1);
      if (Atomics.load(words, C.request) === serial && Atomics.load(words, C.state) === C.ready) {
        if (Atomics.compareExchange(words, C.copyLock, 0, 1) !== 0) { read.fill(0); continue; }
        try {
          if (Atomics.load(words, C.state) === C.ready) {
            const slot = head % shared.slots;
            bytes.set(read, slot * shared.chunkBytes);
            Atomics.store(metadata, slot * 2, lba);
            Atomics.store(metadata, slot * 2 + 1, read.byteLength);
            Atomics.store(words, C.head, head + 1);
            lba += count;
          }
        } finally {
          Atomics.store(words, C.copyLock, 0);
          Atomics.notify(words, C.copyLock);
        }
        notifyReadBuffer(words);
      }
      read.fill(0);
    }
  } catch (error) {
    Atomics.store(words, C.error, Math.max(0, readErrorCodes.indexOf(error.code)));
    if (Atomics.load(words, C.state) !== C.cancelled) Atomics.store(words, C.state, C.failed);
    self.postMessage({ type: "read-buffer-error", message: error.message });
  } finally {
    device?.abandon();
    mailbox?.abandon();
    wipeReadBuffer(views);
    Atomics.store(words, C.pending, 0);
    Atomics.store(words, C.stopped, 1);
    notifyReadBuffer(words);
    port.close();
    self.close();
  }
});
