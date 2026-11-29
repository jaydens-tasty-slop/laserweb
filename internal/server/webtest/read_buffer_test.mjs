import assert from "node:assert/strict";
import test from "node:test";
import { Worker, MessageChannel } from "node:worker_threads";
import { attachMailbox, createMailbox, MailboxState } from "../web/scsi-mailbox.js";
import { V1 } from "../web/scsi-protocol.js";

const binding = { transportIncarnation: 7, sessionEpoch: 9n, mediaGeneration: new Uint8Array(16).fill(1) };
async function fixture(t, { delay = 1, residual = 0, lastLba = 4095, hang = false, maxTransferBytes = 128 * 1024 } = {}) {
  const { buffer } = createMailbox(binding);
  const mailbox = attachMailbox(buffer, binding);
  const channel = new MessageChannel();
  const reads = [];
  let requestID = 1n;
  let inFlight = 0;
  let maxInFlight = 0;
  let transportError;
  channel.port2.on("message", message => {
    if (message.type !== "mailbox-kick" || mailbox.state === MailboxState.abandoned) return;
    try {
      const claim = mailbox.claimRequest(message.publication);
      assert(claim);
      const wire = { requestID: requestID++, sessionEpoch: binding.sessionEpoch, mediaGeneration: binding.mediaGeneration };
      const bound = mailbox.bindRequest(claim, wire);
      const view = new DataView(claim.command.cdb.buffer, claim.command.cdb.byteOffset);
      const lba = view.getUint32(2);
      reads.push({ lba, bytes: claim.command.transferLength, epoch: claim.command.clientReadEpoch, generation: claim.context.readGeneration });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (hang) return;
      setTimeout(() => {
        inFlight -= 1;
        if (mailbox.state === MailboxState.abandoned) return;
        const data = new Uint8Array(claim.command.transferLength);
        for (let offset = 0; offset < data.length; offset += 2048) data.fill((lba + offset / 2048) & 255, offset, offset + 2048);
        try {
          mailbox.publishResult(bound, {
            outcome: V1.outcomeIOCTLCompleted, policyCode: 0, transportCode: 0, osErrno: 0,
            scsiStatus: 0, maskedStatus: 0, messageStatus: 0, hostStatus: 0, driverStatus: 0,
            residual, durationMS: 1, sgInfo: 0, requestedTransferLength: claim.command.transferLength,
            clientReadEpoch: claim.command.clientReadEpoch, sgTimeoutMS: claim.command.timeoutMS,
            sense: new Uint8Array(0), data: residual > 0 ? new Uint8Array(0) : data,
          });
        } catch (error) { transportError = error; }
      }, delay);
    } catch (error) { transportError = error; }
  });
  const worker = new Worker(new URL("./read_buffer_consumer.mjs", import.meta.url), {
    workerData: { buffer, port: channel.port1, options: { ...binding, capacity: { lastLba, logicalBlockSize: 2048 },
      limits: { maxTransferBytes, maxTimeoutMS: 60000 }, clientReadEpoch: 1n } },
    transferList: [channel.port1],
  });
  let nextID = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", message => {
      if (message.type === "ready") resolve(message.shared);
      else pending.get(message.id)?.(message);
    });
  });
  const shared = await ready;
  const call = (action, ...args) => new Promise((resolve, reject) => {
    const id = ++nextID;
    const timer = setTimeout(() => reject(new Error("read buffer test timed out: " + action)), 9000);
    pending.set(id, message => { clearTimeout(timer); pending.delete(id); resolve(message); });
    worker.postMessage({ id, action, args });
  });
  t.after(async () => { mailbox.abandon(); await worker.terminate(); channel.port2.close(); assert.equal(transportError, undefined); });
  return { call, shared, mailbox, reads, maxInFlight: () => maxInFlight };
}
function expectPattern(bytes, offset) {
  for (let index = 0; index < bytes.length; index += 1) assert.equal(bytes[index], Math.floor((offset + index) / 2048) & 255);
}

test("refill continues during consumer CPU work and stops at the byte target", async t => {
  const f = await fixture(t);
  await f.call("setPrefetchTargetBytes", 1024 * 1024);
  await f.call("setReadPrefetch", true);
  expectPattern((await f.call("readBlocks", 0, 1)).value, 0);
  const initialWait = (await f.call("status")).value.metrics.waitMilliseconds;
  const { value } = await f.call("busy", 150);
  assert.equal(value.buffer.bufferedBytes, 1024 * 1024 - 2048);
  assert.equal(f.reads.length, 9);
  assert.equal(f.maxInFlight(), 1);
  assert.equal(value.metrics.waitMilliseconds, initialWait);
  await f.call("busy", 50);
  assert.equal(f.reads.length, 9);
  expectPattern((await f.call("readAt", 2047, 512 * 1024)).value, 2047);
  expectPattern((await f.call("readBlocks", 256, 64)).value, 256 * 2048);
  await f.call("setReadPrefetch", false);
  const disabledReads = f.reads.length;
  await f.call("busy", 50);
  assert.equal(f.reads.length, disabledReads);
  assert.equal((await f.call("status")).value.buffer.bufferedBytes, 0);
  assert.equal((await f.call("status")).value.buffer.pendingBytes, 0);
  await f.call("abandon");
  assert(new Uint8Array(f.shared.data).every(byte => byte === 0));
});

test("random reads and epoch changes discard old and pending data", async t => {
  const f = await fixture(t, { delay: 10 });
  await f.call("setPrefetchTargetBytes", 512 * 1024);
  await f.call("setReadPrefetch", true);
  expectPattern((await f.call("readBlocks", 20, 2)).value, 20 * 2048);
  await f.call("advanceReadEpoch", 2n);
  assert.equal((await f.call("status")).value.buffer.bufferedBytes, 0);
  expectPattern((await f.call("readAt", 333 * 2048 + 17, 100000, 2n)).value, 333 * 2048 + 17);
  expectPattern((await f.call("readBlocks", 4, 2, 2n)).value, 4 * 2048);
  assert(f.reads.some(read => read.epoch === 2n && read.generation === 1));
  assert.equal(f.maxInFlight(), 1);
});

test("the maximum reservoir reserves room for its physical lookahead READ", async t => {
  const maximumBytes = 32 * 1024 * 1024;
  const f = await fixture(t, { maxTransferBytes: 512 * 1024, lastLba: 32767 });
  await f.call("setPrefetchTargetBytes", maximumBytes);
  await f.call("setReadPrefetch", true);
  await f.call("readBlocks", 0, 1);
  let status;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    status = (await f.call("busy", 200)).value.buffer;
    if (status.bufferedBytes >= 31 * 1024 * 1024) break;
  }
  assert(status.bufferedBytes >= 31 * 1024 * 1024, "the reservoir must reach its target");
  assert.equal(status.pendingBytes, f.shared.chunkBytes);
  assert(status.bufferedBytes + status.pendingBytes <= maximumBytes,
    "resident bytes and the correlated READ must fit the advertised byte cap");
  assert.equal(f.maxInFlight(), 1);
});

test("larger negotiated READ sizes keep bounds, cross chunk boundaries, and clear old epochs", async t => {
  for (const maxTransferBytes of [256 * 1024, 512 * 1024]) {
    await t.test(`${maxTransferBytes / 1024} KiB`, async t => {
      const f = await fixture(t, { maxTransferBytes });
      assert.equal(f.shared.chunkBytes, maxTransferBytes);
      assert.equal(f.shared.data.byteLength, 32 * 1024 * 1024);
      await f.call("setPrefetchTargetBytes", 4 * maxTransferBytes);
      await f.call("setReadPrefetch", true);
      expectPattern((await f.call("readBlocks", 0, 1)).value, 0);
      expectPattern((await f.call("readAt", maxTransferBytes - 17, maxTransferBytes)).value,
        maxTransferBytes - 17);
      await f.call("advanceReadEpoch", 2n);
      assert.equal((await f.call("status")).value.buffer.bufferedBytes, 0);
      expectPattern((await f.call("readBlocks", 800, 2, 2n)).value, 800 * 2048);
      assert(f.reads.some(read => read.bytes === maxTransferBytes));
      assert(f.reads.every(read => read.bytes <= maxTransferBytes));
      assert.equal(f.maxInFlight(), 1);
      await f.call("abandon");
      assert(new Uint8Array(f.shared.data).every(byte => byte === 0));
    });
  }
});

test("disabled prefetch serves demand, supports final short reads, and validates ranges", async t => {
  const f = await fixture(t, { lastLba: 129 });
  expectPattern((await f.call("readAt", 129 * 2048 + 3, 2045)).value, 129 * 2048 + 3);
  assert.equal(f.reads.length, 1);
  await f.call("busy", 50);
  assert.equal(f.reads.length, 1);
  assert.equal((await f.call("readBlocks", 130, 1)).error.code, "invalid_argument");
  assert.equal((await f.call("readAt", 130 * 2048, 0)).value.length, 0);
  await f.call("setReadPrefetch", false);
  assert.equal((await f.call("status")).value.buffer.bufferedBytes, 0);
});

test("bad SCSI completions fail closed and wipe the reservoir", async t => {
  const f = await fixture(t, { residual: 1 });
  assert(["scsi_completion_error", "cancelled"].includes((await f.call("readBlocks", 0, 1)).error.code));
  assert.equal(f.mailbox.state, MailboxState.abandoned);
  assert(new Uint8Array(f.shared.data).every(byte => byte === 0));
});

test("hard abandonment prevents cached reads", async t => {
  const f = await fixture(t);
  await f.call("setReadPrefetch", true);
  await f.call("setPrefetchTargetBytes", 1024 * 1024);
  await f.call("readBlocks", 0, 1);
  await f.call("busy", 100);
  f.mailbox.abandon();
  assert.equal((await f.call("readBlocks", 0, 1)).error.code, "cancelled");
  await f.call("abandon");
  assert(new Uint8Array(f.shared.data).every(byte => byte === 0));
});

test("consumer deadline cancels a stalled physical read", async t => {
  const f = await fixture(t, { hang: true });
  const result = await f.call("readBlocks", 0, 1, 1n, { deadlineMS: performance.now() + 100 });
  assert.equal(result.error.code, "deadline_exceeded");
  assert.equal(f.mailbox.state, MailboxState.abandoned);
  assert(new Uint8Array(f.shared.data).every(byte => byte === 0));
});
