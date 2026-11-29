import assert from "node:assert/strict";
import test from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";

const protocolURL = new URL("../web/scsi-protocol.js", import.meta.url).href;
const protocol = await import(protocolURL);
const mailboxURL = new URL("../web/scsi-mailbox.js", import.meta.url).href;
const mailboxModule = await import(mailboxURL);
const sectorDeviceURL = new URL("../web/sector-device.js", import.meta.url).href;
const sectorModule = await import(sectorDeviceURL);

const {
  MailboxLayout,
  MailboxState,
  attachMailbox,
  createMailbox,
} = mailboxModule;
const { SectorDevice, SectorDeviceError, SectorDeviceErrorCode } = sectorModule;

const transportIncarnation = 0x89abcdef;
const sessionEpoch = 0x0102030405060708n;
const mediaGeneration = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
const defaultCapacity = Object.freeze({ lastLba: 4095, logicalBlockSize: 2048 });
const defaultLimits = Object.freeze({ maxTransferBytes: 128 * 1024, maxTimeoutMS: 60000 });

function binding(overrides = {}) {
  return {
    transportIncarnation: overrides.transportIncarnation ?? transportIncarnation,
    sessionEpoch: overrides.sessionEpoch ?? sessionEpoch,
    mediaGeneration: overrides.mediaGeneration ?? mediaGeneration,
  };
}

function pair(overrides = {}) {
  const session = binding(overrides);
  const created = createMailbox(session);
  return {
    buffer: created.buffer,
    session,
    media: attachMailbox(created.buffer, session),
    transport: attachMailbox(created.buffer, session),
  };
}

function completedResult(claim, data, overrides = {}) {
  return {
    outcome: overrides.outcome ?? protocol.V1.outcomeIOCTLCompleted,
    policyCode: overrides.policyCode ?? 0,
    transportCode: overrides.transportCode ?? 0,
    scsiStatus: overrides.scsiStatus ?? 0,
    maskedStatus: overrides.maskedStatus ?? 0,
    messageStatus: overrides.messageStatus ?? 0,
    hostStatus: overrides.hostStatus ?? 0,
    driverStatus: overrides.driverStatus ?? 0,
    residual: overrides.residual ?? 0,
    durationMS: overrides.durationMS ?? 1,
    sgInfo: overrides.sgInfo ?? 0,
    requestedTransferLength: claim.command.transferLength,
    clientReadEpoch: claim.command.clientReadEpoch,
    osErrno: overrides.osErrno ?? 0,
    sgTimeoutMS: overrides.sgTimeoutMS ?? claim.command.timeoutMS,
    sense: overrides.sense ?? new Uint8Array(0),
    data,
  };
}

function wire(requestID, session) {
  return { requestID, sessionEpoch: session.sessionEpoch, mediaGeneration: session.mediaGeneration };
}

function deviceOptions(value, port, overrides = {}) {
  return {
    mailbox: value.media,
    port,
    transportIncarnation: overrides.transportIncarnation ?? value.session.transportIncarnation,
    sessionEpoch: overrides.sessionEpoch ?? value.session.sessionEpoch,
    mediaGeneration: overrides.mediaGeneration ?? value.session.mediaGeneration,
    capacity: overrides.capacity ?? defaultCapacity,
    limits: overrides.limits ?? defaultLimits,
    readTimeoutMS: overrides.readTimeoutMS ?? 7000,
    cancellationGeneration: overrides.cancellationGeneration ?? 0,
    readGeneration: overrides.readGeneration ?? 0,
    clientReadEpoch: overrides.clientReadEpoch ?? 1n,
    readAheadBlocks: overrides.readAheadBlocks,
    runtime: overrides.runtime,
  };
}

function expectSectorError(operation, code) {
  let captured;
  assert.throws(operation, error => {
    captured = error;
    return error instanceof SectorDeviceError && error.code === code;
  });
  return captured;
}

function assertSlotWiped(buffer, expectedState = MailboxState.free) {
  const words = new Int32Array(buffer, 0, MailboxLayout.controlWords);
  assert.equal(Atomics.load(words, MailboxLayout.control.state), expectedState);
  const bytes = new Uint8Array(buffer);
  assert(bytes.subarray(MailboxLayout.bytes.cdb).every(byte => byte === 0));
}

function makeImmediateDevice(responder, overrides = {}) {
  const value = pair();
  let nextRequestID = 1n;
  const messages = [];
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "mailbox-abandon") return;
      assert.equal(message.type, "mailbox-kick");
      const claim = value.transport.claimRequest(message.publication);
      assert(claim);
      responder({ value, claim, requestID: nextRequestID++ });
    },
  };
  return { value, messages, device: new SectorDevice(deviceOptions(value, port, overrides)) };
}

function read10Range(claim) {
  const view = new DataView(
    claim.command.cdb.buffer,
    claim.command.cdb.byteOffset,
    claim.command.cdb.byteLength,
  );
  return {
    lba: view.getUint32(2),
    blockCount: view.getUint16(7),
    readEpoch: claim.command.clientReadEpoch,
    readGeneration: claim.context.readGeneration,
  };
}

function sectorPattern(lba, blockCount) {
  const data = new Uint8Array(blockCount * 2048);
  for (let block = 0; block < blockCount; block += 1) {
    data.fill((lba + block) & 0xff, block * 2048, (block + 1) * 2048);
  }
  return data;
}

async function runWorkerScenario({ operation, limits = defaultLimits, onKick }) {
  const value = pair();
  const channel = new MessageChannel();
  let rejectPortDrain;
  const portDrained = new Promise((resolve, reject) => {
    rejectPortDrain = reject;
    channel.port2.once("close", resolve);
    channel.port2.once("messageerror", reject);
    channel.port2.on("message", message => {
      try {
        onKick(message, value);
      } catch (error) {
        reject(error);
      }
    });
  });
  const worker = new Worker(new URL("./sector_device_worker.mjs", import.meta.url), {
    workerData: {
      protocolURL,
      mailboxURL,
      sectorDeviceURL,
      buffer: value.buffer,
      port: channel.port1,
      binding: value.session,
      capacity: defaultCapacity,
      limits,
      readTimeoutMS: 7000,
      clientReadEpoch: "1",
      operation: { ...operation, readEpoch: String(operation.readEpoch ?? 1n) },
    },
    transferList: [channel.port1],
  });
  const exit = new Promise(resolve => worker.once("exit", resolve));

  let settled = false;
  let timer;
  let result;
  try {
    const terminal = new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.on("message", message => {
        if (message.type === "result" || message.type === "error") {
          resolve(message);
        }
      });
    });
    const completed = Promise.all([terminal, portDrained]).then(([message]) => message);
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("SectorDevice worker test timed out")), 10000);
    });
    result = await Promise.race([completed, timedOut]);
    settled = true;
  } finally {
    clearTimeout(timer);
    if (!settled) {
      rejectPortDrain(new Error("SectorDevice worker stopped before draining its transport port"));
      await worker.terminate();
    }
    await exit;
    channel.port2.close();
  }
  return { ...value, result };
}

test("capacity and binding are immutable and invalid capacity/limits fail closed", () => {
  const value = pair();
  const mutableCapacity = { lastLba: 99, logicalBlockSize: 2048 };
  const mutableGeneration = Uint8Array.from(mediaGeneration);
  const device = new SectorDevice(deviceOptions(value, { postMessage() {} }, {
    capacity: mutableCapacity,
    mediaGeneration: mutableGeneration,
  }));
  mutableCapacity.lastLba = 1;
  mutableGeneration.fill(0);
  assert.deepEqual(device.capacity(), { lastLba: 99, logicalBlockSize: 2048 });
  assert(Object.isFrozen(device.capacity()));

  for (const overrides of [
    { capacity: { lastLba: 9, logicalBlockSize: 512 } },
    { capacity: { lastLba: 0xffffffff, logicalBlockSize: 2048 } },
    { limits: { maxTransferBytes: 2047, maxTimeoutMS: 60000 } },
    { limits: { maxTransferBytes: protocol.V1.maxDataInBytes + 1, maxTimeoutMS: 60000 } },
    { limits: { maxTransferBytes: 2048, maxTimeoutMS: 6999 } },
    { readAheadBlocks: 0 },
    { readAheadBlocks: 65 },
    { readAheadBlocks: 1.5 },
    { readAheadBlocks: null },
  ]) {
    const fresh = pair();
    expectSectorError(
      () => new SectorDevice(deviceOptions(fresh, { postMessage() {} }, overrides)),
      SectorDeviceErrorCode.invalidArgument,
    );
  }

  const mismatch = pair();
  expectSectorError(() => new SectorDevice({
    ...deviceOptions(mismatch, { postMessage() {} }),
    mediaGeneration: Uint8Array.from({ length: 16 }, () => 0xaa),
  }), SectorDeviceErrorCode.invalidArgument);
});

test("constructor rejects malformed cache-adjacent runtime and binding inputs", () => {
  const scenarios = [
    options => ({ ...options, mailbox: {} }),
    options => ({ ...options, port: {} }),
    options => ({ ...options, transportIncarnation: 0 }),
    options => ({ ...options, sessionEpoch: 0n }),
    options => ({ ...options, mediaGeneration: new ArrayBuffer(16) }),
    options => ({ ...options, mediaGeneration: "generation" }),
    options => ({ ...options, runtime: null }),
    options => ({ ...options, runtime: { now: 1, wait() {} } }),
  ];
  for (const mutate of scenarios) {
    const value = pair();
    expectSectorError(
      () => new SectorDevice(mutate(deviceOptions(value, { postMessage() {} }))),
      SectorDeviceErrorCode.invalidArgument,
    );
  }
});

test("exact READ(10) bytes survive an already-complete notification and copied data survives wiping", () => {
  const payload = Uint8Array.from({ length: 4096 }, (_, index) => index & 0xff);
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    assert.deepEqual(claim.command.cdb, Uint8Array.of(0x28, 0, 1, 2, 3, 4, 0, 0, 2, 0));
    assert.equal(claim.command.transferLength, 4096);
    const context = wire(requestID, pairValue.session);
    const bound = pairValue.transport.bindRequest(claim, context);
    assert(pairValue.transport.publishResult(bound, completedResult(claim, payload)));
  }, { capacity: { lastLba: 0x01020310, logicalBlockSize: 2048 } });

  const bytes = device.readBlocks(0x01020304, 2, 1n);
  assert.deepEqual(bytes, payload);
  assertSlotWiped(value.buffer);
  assert.deepEqual(bytes, payload, "finishConsumption must wipe SAB only after the private copy");

  expectSectorError(
    () => device.readBlocks(0x01020311, 1, 1n),
    SectorDeviceErrorCode.invalidArgument,
  );
  expectSectorError(() => device.readBlocks(0, 257, 1n), SectorDeviceErrorCode.invalidArgument);
  expectSectorError(
    () => device.readAt((0x01020310 + 1) * 2048 - 1, 2, 1n),
    SectorDeviceErrorCode.invalidArgument,
  );
});

test("real media Worker wait/wakeup performs sequential capped reads for an unaligned readAt", async () => {
  const commands = [];
  let nextRequestID = 1n;
  const scenario = await runWorkerScenario({
    operation: { kind: "readAt", byteOffset: 2 * 2048 + 2047, byteLength: 4 },
    limits: { maxTransferBytes: 2048, maxTimeoutMS: 60000 },
    onKick(message, value) {
      assert.equal(message.type, "mailbox-kick");
      assert.equal(value.transport.state, MailboxState.requestReady);
      const claim = value.transport.claimRequest(message.publication);
      const cdb = Uint8Array.from(claim.command.cdb);
      commands.push(cdb);
      const lba = new DataView(cdb.buffer).getUint32(2);
      const data = new Uint8Array(claim.command.transferLength).fill(lba & 0xff);
      const context = wire(nextRequestID++, value.session);
      const bound = value.transport.bindRequest(claim, context);
      assert(value.transport.publishResult(bound, completedResult(claim, data)));
    },
  });

  assert.equal(scenario.result.type, "result");
  assert.deepEqual(new Uint8Array(scenario.result.bytes), Uint8Array.of(2, 3, 3, 3));
  assert.deepEqual(commands, [
    Uint8Array.of(0x28, 0, 0, 0, 0, 2, 0, 0, 1, 0),
    Uint8Array.of(0x28, 0, 0, 0, 0, 3, 0, 0, 1, 0),
  ]);
  assertSlotWiped(scenario.buffer);
});

test("wait loop uses an absolute deadline and no slice exceeds 250ms", () => {
  const value = pair();
  let now = 0;
  const waits = [];
  const runtime = {
    now: () => now,
    wait(_words, _index, _expected, timeout) {
      waits.push(timeout);
      now += timeout;
      return "timed-out";
    },
  };
  const device = new SectorDevice(deviceOptions(value, { postMessage() {} }, { runtime }));
  expectSectorError(
    () => device.readBlocks(0, 1, 1n, { deadlineMS: 600 }),
    SectorDeviceErrorCode.deadlineExceeded,
  );
  assert.deepEqual(waits, [250, 250, 100]);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
  assert.equal(device.active, false);
});

test("an already-published READY response wins the deadline observation tie", () => {
  const value = pair();
  let now = 0;
  let kicks = 0;
  const port = {
    postMessage(message) {
      assert.equal(message.type, "mailbox-kick");
      kicks += 1;
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      now = 50;
      assert(value.transport.publishResult(
        bound, completedResult(claim, new Uint8Array(claim.command.transferLength).fill(0x4d)),
      ));
    },
  };
  const runtime = {
    now: () => now,
    wait() {
      throw new Error("an already-ready response must not wait");
    },
  };
  const device = new SectorDevice(deviceOptions(value, port, { runtime }));

  const bytes = device.readBlocks(0, 1, 1n, { deadlineMS: 50 });
  assert(bytes.every(byte => byte === 0x4d));
  assert.equal(kicks, 1);
  assert.equal(device.active, true);
  assertSlotWiped(value.buffer);
});

test("read-ahead is opt-in and the default preserves exact sequential commands", () => {
  const commands = [];
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    assert(pairValue.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  });

  assert(device.readBlocks(10, 1).every(byte => byte === 10));
  assert(device.readBlocks(11, 1).every(byte => byte === 11));
  assert.deepEqual(commands, [
    { lba: 10, blockCount: 1, readEpoch: 1n, readGeneration: 0 },
    { lba: 11, blockCount: 1, readEpoch: 1n, readGeneration: 0 },
  ]);
  assertSlotWiped(value.buffer);
});

test("one read-ahead window serves private hit copies and clips replacement at capacity", () => {
  const commands = [];
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    assert(pairValue.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, {
    capacity: { lastLba: 20, logicalBlockSize: 2048 },
    limits: { maxTransferBytes: 4 * 2048, maxTimeoutMS: 60000 },
    readAheadBlocks: 4,
  });

  const first = device.readBlocks(5, 1);
  assert(first.every(byte => byte === 5));
  first.fill(0xee);
  const hit = device.readBlocks(6, 2);
  assert(hit.subarray(0, 2048).every(byte => byte === 6));
  assert(hit.subarray(2048).every(byte => byte === 7));
  hit.fill(0xdd);
  assert(device.readBlocks(6, 1).every(byte => byte === 6));
  assert.equal(commands.length, 1, "cache hits must not publish READ(10)");

  const overlap = device.readBlocks(8, 2);
  assert(overlap.subarray(0, 2048).every(byte => byte === 8));
  assert(overlap.subarray(2048).every(byte => byte === 9));
  assert.deepEqual(commands.map(({ lba, blockCount }) => ({ lba, blockCount })), [
    { lba: 5, blockCount: 4 },
    { lba: 9, blockCount: 4 },
  ]);

  assert(device.readBlocks(20, 1).every(byte => byte === 20));
  assert.deepEqual(commands.at(-1), {
    lba: 20,
    blockCount: 1,
    readEpoch: 1n,
    readGeneration: 0,
  });
  assertSlotWiped(value.buffer);
});

test("read-ahead miss size is bounded by request, negotiated command size, and capacity", () => {
  const commands = [];
  const { device } = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    assert(value.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, {
    capacity: { lastLba: 14, logicalBlockSize: 2048 },
    limits: { maxTransferBytes: 3 * 2048, maxTimeoutMS: 60000 },
    readAheadBlocks: 2,
  });

  const bytes = device.readBlocks(10, 4);
  for (let block = 0; block < 4; block += 1) {
    assert(bytes.subarray(block * 2048, (block + 1) * 2048).every(byte => byte === 10 + block));
  }
  assert.deepEqual(commands.map(({ lba, blockCount }) => ({ lba, blockCount })), [
    { lba: 10, blockCount: 3 },
    { lba: 13, blockCount: 2 },
  ]);
  assert(device.readBlocks(14, 1).every(byte => byte === 14));
  assert.equal(commands.length, 2);
});

test("unaligned readAt uses the same private read-ahead window", () => {
  const commands = [];
  const { device } = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    assert(value.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, { readAheadBlocks: 4 });

  const first = device.readAt(7 * 2048 + 2047, 3);
  assert.deepEqual(first, Uint8Array.of(7, 8, 8));
  first.fill(0xee);
  assert.deepEqual(device.readAt(8 * 2048 + 17, 2), Uint8Array.of(8, 8));
  assert.deepEqual(commands.map(({ lba, blockCount }) => ({ lba, blockCount })), [
    { lba: 7, blockCount: 4 },
  ]);
});

test("read epoch changes and read errors discard a populated read-ahead window", () => {
  const commands = [];
  const { device } = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    assert(value.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, { readAheadBlocks: 4 });

  assert(device.readBlocks(30, 1, 1n).every(byte => byte === 30));
  assert(device.readBlocks(31, 1, 1n).every(byte => byte === 31));
  assert.equal(commands.length, 1);
  assert.equal(device.advanceReadEpoch(2n), 2n);
  assert(device.readBlocks(31, 1, 2n).every(byte => byte === 31));
  assert.deepEqual(commands.at(-1), {
    lba: 31,
    blockCount: 4,
    readEpoch: 2n,
    readGeneration: 1,
  });

  expectSectorError(() => device.readBlocks(-1, 1, 2n), SectorDeviceErrorCode.invalidArgument);
  assert(device.readBlocks(32, 1, 2n).every(byte => byte === 32));
  assert.equal(commands.length, 3, "an error must prevent reuse of the old cache window");
  expectSectorError(() => device.invalidate("bad generation"), SectorDeviceErrorCode.invalidArgument);
  assert(device.readBlocks(33, 1, 2n).every(byte => byte === 33));
  assert.equal(commands.length, 4, "a rejected invalidation must also discard cached data");
});

test("cached reads reject hard cancellation and an externally advanced read generation", () => {
  const staleCommands = [];
  const stale = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    staleCommands.push(range);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    assert(value.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, { readAheadBlocks: 4 });
  assert(stale.device.readBlocks(40, 1).every(byte => byte === 40));
  assert.equal(stale.value.transport.advanceReadGeneration(0), 1);
  expectSectorError(
    () => stale.device.readBlocks(41, 1, 1n),
    SectorDeviceErrorCode.staleRead,
  );
  assert.equal(staleCommands.length, 1);
  assert(stale.device.readBlocks(41, 1, 1n).every(byte => byte === 41));
  assert.deepEqual(staleCommands.at(-1), {
    lba: 41,
    blockCount: 4,
    readEpoch: 1n,
    readGeneration: 1,
  });

  const cancelled = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    assert(value.transport.publishResult(
      bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount)),
    ));
  }, { readAheadBlocks: 4 });
  assert(cancelled.device.readBlocks(50, 1).every(byte => byte === 50));
  assert.equal(cancelled.value.transport.abandon(), true);
  expectSectorError(
    () => cancelled.device.readBlocks(51, 1),
    SectorDeviceErrorCode.cancelled,
  );
  assert.equal(cancelled.device.active, false);
  assertSlotWiped(cancelled.value.buffer, MailboxState.abandoned);
});

test("every cached authority mismatch fails closed before returning bytes", () => {
  function populated() {
    const commands = [];
    const scenario = makeImmediateDevice(({ value, claim, requestID }) => {
      const range = read10Range(claim);
      commands.push(range);
      const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
      assert(value.transport.publishResult(
        bound,
        completedResult(claim, sectorPattern(range.lba, range.blockCount)),
      ));
    }, { readAheadBlocks: 4 });
    assert(scenario.device.readBlocks(60, 1).every(byte => byte === 60));
    return { ...scenario, commands };
  }

  const changedCancellation = populated();
  Atomics.store(
    changedCancellation.value.media.words,
    MailboxLayout.control.cancellationGeneration,
    1,
  );
  expectSectorError(
    () => changedCancellation.device.readBlocks(61, 1),
    SectorDeviceErrorCode.integrity,
  );
  assert.equal(changedCancellation.commands.length, 1);
  assert.equal(changedCancellation.device.active, false);

  const occupied = populated();
  Atomics.store(occupied.value.media.words, MailboxLayout.control.state, MailboxState.requestReady);
  expectSectorError(
    () => occupied.device.readBlocks(61, 1),
    SectorDeviceErrorCode.integrity,
  );
  assert.equal(occupied.commands.length, 1);
  assert.equal(occupied.device.active, false);

  const corrupt = populated();
  Atomics.store(corrupt.value.media.words, MailboxLayout.control.magic, 0);
  expectSectorError(
    () => corrupt.device.readBlocks(61, 1),
    SectorDeviceErrorCode.integrity,
  );
  assert.equal(corrupt.commands.length, 1);
  assert.equal(corrupt.device.active, false);

  const regressed = populated();
  assert.equal(regressed.device.advanceReadEpoch(2n), 2n);
  assert(regressed.device.readBlocks(60, 1, 2n).every(byte => byte === 60));
  Atomics.store(regressed.value.media.words, MailboxLayout.control.readGeneration, 0);
  expectSectorError(
    () => regressed.device.readBlocks(61, 1, 2n),
    SectorDeviceErrorCode.integrity,
  );
  assert.equal(regressed.commands.length, 2);
  assert.equal(regressed.device.active, false);
});

test("a failed replacement read discards the previous read-ahead window", () => {
  let failLBA = 10;
  const commands = [];
  const { device } = makeImmediateDevice(({ value, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = value.transport.bindRequest(claim, wire(requestID, value.session));
    const result = range.lba === failLBA
      ? completedResult(claim, new Uint8Array(0), { scsiStatus: 2, maskedStatus: 1, sgInfo: 1 })
      : completedResult(claim, sectorPattern(range.lba, range.blockCount));
    assert(value.transport.publishResult(bound, result));
  }, { readAheadBlocks: 4 });

  assert(device.readBlocks(5, 1).every(byte => byte === 5));
  expectSectorError(() => device.readBlocks(10, 1), SectorDeviceErrorCode.completion);
  failLBA = -1;
  assert(device.readBlocks(6, 1).every(byte => byte === 6));
  assert.deepEqual(commands.map(({ lba, blockCount }) => ({ lba, blockCount })), [
    { lba: 5, blockCount: 4 },
    { lba: 10, blockCount: 4 },
    { lba: 6, blockCount: 4 },
  ]);
});

test("a multi-chunk read never publishes its next command after the absolute deadline", () => {
  const value = pair();
  let now = 0;
  let publications = 0;
  const messages = [];
  const publishRequest = value.media.publishRequest.bind(value.media);
  value.media.publishRequest = request => {
    publications += 1;
    return publishRequest(request);
  };
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "mailbox-abandon") return;
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      now = 100;
      assert(value.transport.publishResult(
        bound, completedResult(claim, new Uint8Array(claim.command.transferLength).fill(0x3a)),
      ));
    },
  };
  const runtime = {
    now: () => now,
    wait() {
      throw new Error("an already-ready response must not wait");
    },
  };
  const device = new SectorDevice(deviceOptions(value, port, {
    limits: { maxTransferBytes: 2048, maxTimeoutMS: 60000 },
    runtime,
  }));

  expectSectorError(
    () => device.readBlocks(0, 2, 1n, { deadlineMS: 50 }),
    SectorDeviceErrorCode.deadlineExceeded,
  );
  assert.equal(publications, 1);
  assert.deepEqual(messages.map(message => message.type), ["mailbox-kick", "mailbox-abandon"]);
  assert.equal(device.active, false);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
});

test("real blocked Worker self-times out and requests transport teardown", async () => {
  let kicks = 0;
  let abandons = 0;
  const scenario = await runWorkerScenario({
    operation: { kind: "readBlocks", lba: 0, blockCount: 1, deadlineAfterMS: 60 },
    onKick(message) {
      if (message.type === "mailbox-kick") kicks += 1;
      else {
        assert.deepEqual(message, { type: "mailbox-abandon", reason: "deadline exceeded" });
        abandons += 1;
      }
    },
  });
  assert.equal(kicks, 1);
  assert.equal(abandons, 1);
  assert.deepEqual(
    { type: scenario.result.type, code: scenario.result.code },
    { type: "error", code: SectorDeviceErrorCode.deadlineExceeded },
  );
  assertSlotWiped(scenario.buffer, MailboxState.abandoned);
});

test("external hard cancellation wakes a real Worker blocked on an in-flight READ", async () => {
  let kicks = 0;
  let cancelTimer;
  const scenario = await runWorkerScenario({
    operation: { kind: "readBlocks", lba: 0, blockCount: 1, deadlineAfterMS: 2500 },
    onKick(message, value) {
      assert.equal(message.type, "mailbox-kick");
      kicks += 1;
      assert(value.transport.claimRequest(message.publication));
      assert.equal(value.transport.state, MailboxState.inFlight);
      cancelTimer = setTimeout(() => value.transport.abandon(), 25);
    },
  });
  clearTimeout(cancelTimer);
  assert.equal(kicks, 1);
  assert.deepEqual(
    { type: scenario.result.type, code: scenario.result.code },
    { type: "error", code: SectorDeviceErrorCode.cancelled },
  );
  assertSlotWiped(scenario.buffer, MailboxState.abandoned);
});

test("abandonment between chunks is mapped without publishing a second READ", () => {
  const value = pair();
  const messages = [];
  let publications = 0;
  let requestID = 1n;
  const publishRequest = value.media.publishRequest.bind(value.media);
  value.media.publishRequest = request => {
    publications += 1;
    if (publications === 2) value.transport.abandon();
    return publishRequest(request);
  };
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "mailbox-abandon") return;
      const claim = value.transport.claimRequest(message.publication);
      const context = wire(requestID++, value.session);
      const bound = value.transport.bindRequest(claim, context);
      assert(value.transport.publishResult(
        bound, completedResult(claim, new Uint8Array(claim.command.transferLength).fill(0x6b)),
      ));
    },
  };
  const device = new SectorDevice(deviceOptions(value, port, {
    limits: { maxTransferBytes: 2048, maxTimeoutMS: 60000 },
  }));

  expectSectorError(() => device.readBlocks(0, 2, 1n), SectorDeviceErrorCode.cancelled);
  assert.equal(publications, 2);
  assert.deepEqual(messages.map(message => message.type), ["mailbox-kick", "mailbox-abandon"]);
  assert.equal(device.active, false);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
});

test("hard cancellation observed immediately after consumption discards copied bytes", () => {
  const value = pair();
  const messages = [];
  const finishConsumption = value.media.finishConsumption.bind(value.media);
  value.media.finishConsumption = response => {
    const reusable = finishConsumption(response);
    value.transport.abandon();
    return reusable;
  };
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "mailbox-abandon") return;
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      assert(value.transport.publishResult(
        bound, completedResult(claim, new Uint8Array(claim.command.transferLength).fill(0xc7)),
      ));
    },
  };
  const device = new SectorDevice(deviceOptions(value, port));

  expectSectorError(() => device.readBlocks(0, 1, 1n), SectorDeviceErrorCode.cancelled);
  assert.deepEqual(messages.map(message => message.type), ["mailbox-kick", "mailbox-abandon"]);
  assert.equal(device.active, false);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
});

test("a read-generation advance discards a completed buffer before release", async () => {
  const scenario = await runWorkerScenario({
    operation: { kind: "readBlocks", lba: 7, blockCount: 1 },
    onKick(message, value) {
      const claim = value.transport.claimRequest(message.publication);
      assert.equal(value.transport.advanceReadGeneration(0), 1);
      const context = wire(1n, value.session);
      const bound = value.transport.bindRequest(claim, context);
      const data = new Uint8Array(2048).fill(0xa5);
      assert(value.transport.publishResult(bound, completedResult(claim, data)));
    },
  });
  assert.deepEqual(
    { type: scenario.result.type, code: scenario.result.code },
    { type: "error", code: SectorDeviceErrorCode.staleRead },
  );
  assertSlotWiped(scenario.buffer);
  assert.equal(
    Atomics.load(new Int32Array(scenario.buffer), MailboxLayout.control.readGeneration) >>> 0,
    1,
  );
});

test("abnormal SCSI completion copies sense before wipe and leaves the slot reusable", () => {
  let failCompletion = true;
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const context = wire(requestID, pairValue.session);
    const bound = pairValue.transport.bindRequest(claim, context);
    if (failCompletion) {
      assert(pairValue.transport.publishResult(bound, completedResult(claim, new Uint8Array(0), {
        scsiStatus: 2,
        maskedStatus: 1,
        sgInfo: 1,
        sense: Uint8Array.of(0x70, 0, 0x03),
      })));
    } else {
      assert(pairValue.transport.publishResult(
        bound, completedResult(claim, new Uint8Array(claim.command.transferLength).fill(0x5a)),
      ));
    }
  });

  const error = expectSectorError(
    () => device.readBlocks(1, 1, 1n),
    SectorDeviceErrorCode.completion,
  );
  assert.deepEqual(error.details.sense, Uint8Array.of(0x70, 0, 0x03));
  assertSlotWiped(value.buffer);
  assert.equal(device.active, true);

  failCompletion = false;
  assert(new Uint8Array(device.readBlocks(1, 1, 1n)).every(byte => byte === 0x5a));
  assertSlotWiped(value.buffer);
});

test("unbound transport failure and explicit invalidation abandon the pair", () => {
  const transportFailure = makeImmediateDevice(({ value, claim }) => {
    assert(value.transport.publishTransportError(claim, {
      transportCode: 1,
      osErrno: 5,
      sgTimeoutMS: claim.command.timeoutMS,
    }));
  });
  expectSectorError(
    () => transportFailure.device.readBlocks(0, 1, 1n),
    SectorDeviceErrorCode.transport,
  );
  assertSlotWiped(transportFailure.value.buffer, MailboxState.abandoned);
  assert.equal(transportFailure.device.active, false);

  const invalidated = pair();
  const device = new SectorDevice(deviceOptions(invalidated, { postMessage() {} }));
  assert.equal(device.invalidate(new Uint8Array(16)), true);
  assert.equal(device.invalidate(new Uint8Array(16)), false);
  assertSlotWiped(invalidated.buffer, MailboxState.abandoned);
  expectSectorError(() => device.readBlocks(0, 1, 1n), SectorDeviceErrorCode.inactive);
});

test("cancelling an idle device terminalizes once and notifies the transport", () => {
  const value = pair();
  const messages = [];
  const device = new SectorDevice(deviceOptions(value, {
    postMessage(message) {
      messages.push(message);
    },
  }));

  assert.equal(device.cancel(), true);
  assert.equal(device.cancel(), false);
  assert.deepEqual(messages, [{ type: "mailbox-abandon", reason: "cancelled" }]);
  assert.equal(device.active, false);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
  expectSectorError(() => device.readBlocks(0, 1, 1n), SectorDeviceErrorCode.inactive);
});

test("corrupt mailbox teardown cannot suppress transport abandonment", () => {
  const value = pair();
  const messages = [];
  const device = new SectorDevice(deviceOptions(value, {
    postMessage(message) {
      messages.push(message);
    },
  }));
  Atomics.store(value.media.words, MailboxLayout.control.magic, 0);

  assert.equal(device.cancel(), true);
  assert.deepEqual(messages, [{ type: "mailbox-abandon", reason: "cancelled" }]);
  assert.equal(device.active, false);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
});

test("prefetch overlaps cache consumption, keeps one bounded READ outstanding, and clips at capacity", () => {
  const commands = [];
  let held;
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    const result = completedResult(claim, sectorPattern(range.lba, range.blockCount));
    if (range.lba === 4) held = { bound, result };
    else assert(pairValue.transport.publishResult(bound, result));
  }, {
    capacity: { lastLba: 8, logicalBlockSize: 2048 },
    limits: { maxTransferBytes: 4 * 2048, maxTimeoutMS: 60000 },
    readAheadBlocks: 4,
    runtime: { wait() { assert.fail("cache consumption must not wait for prefetch"); } },
  });
  device.setReadPrefetch(true);
  assert(device.readBlocks(0, 1).every(v => v === 0));
  assert.equal(value.media.state, MailboxState.inFlight);
  assert.deepEqual(commands.map(c => [c.lba, c.blockCount]), [[0, 4], [4, 4]]);
  assert(device.readBlocks(1, 3).subarray(0, 2048).every(v => v === 1));
  assert.equal(commands.length, 2);
  assert(value.transport.publishResult(held.bound, held.result));
  assert(device.readBlocks(4, 1).every(v => v === 4));
  assert.deepEqual(commands.map(c => [c.lba, c.blockCount]), [[0, 4], [4, 4], [8, 1]]);
  assert(device.readBlocks(8, 1).every(v => v === 8));
  assert.equal(device.metrics().prefetchHits, 2);
  assertSlotWiped(value.buffer);
});

test("random reads and epoch changes drain and wipe speculative data before reusing the mailbox", () => {
  const commands = [];
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    assert(pairValue.transport.publishResult(bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount))));
  }, { readAheadBlocks: 4 });
  device.setReadPrefetch(true);
  device.readBlocks(0, 1);
  assert(device.readBlocks(20, 1).every(v => v === 20));
  device.advanceReadEpoch(2n);
  assertSlotWiped(value.buffer);
  assert.equal(device.metrics().prefetchDiscards, 2);
  assert(device.readBlocks(1, 1, 2n).every(v => v === 1));
  assert.equal(commands.at(-1).readEpoch, 2n);
  assert.equal(commands.at(-1).readGeneration, 1);
  device.setReadPrefetch(false);
  assertSlotWiped(value.buffer);
});

test("hard cancellation rejects cached bytes while a speculative response is pending", () => {
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    assert(pairValue.transport.publishResult(bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount))));
  }, { readAheadBlocks: 4 });
  device.setReadPrefetch(true);
  device.readBlocks(0, 1);
  value.transport.abandon();
  expectSectorError(() => device.readBlocks(1, 1), SectorDeviceErrorCode.cancelled);
  assert.equal(device.active, false);
});

test("background reservoir fills to its byte budget and survives a delayed next read without blocking", () => {
  const commands = [];
  let hold = false;
  let held;
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    const result = completedResult(claim, sectorPattern(range.lba, range.blockCount));
    if (hold) held = { bound, result };
    else assert(pairValue.transport.publishResult(bound, result));
  }, { readAheadBlocks: 4, limits: { maxTransferBytes: 8192, maxTimeoutMS: 60000 },
    runtime: { wait() { assert.fail("buffered reads and background service must never block"); } } });
  device.setPrefetchTargetBytes(20 * 2048);
  device.setReadPrefetch(true);
  device.readBlocks(0, 1);
  for (let index = 0; index < 8; index++) device.servicePrefetch();
  assert.equal(commands.length, 5);
  assert.equal(device.bufferStatus().bufferedBytes, 19 * 2048);
  assert.equal(device.bufferStatus().pendingBytes, 0);
  assertSlotWiped(value.buffer);
  hold = true;
  assert.deepEqual(device.readBlocks(1, 17), sectorPattern(1, 17));
  assert.equal(commands.at(-1).lba, 20);
  assert.equal(value.media.state, MailboxState.inFlight);
  device.servicePrefetch(); // This hint cannot wait on an unfinished read.
  assert.deepEqual(device.readBlocks(18, 2), sectorPattern(18, 2));
  assert(value.transport.publishResult(held.bound, held.result));
  device.setReadPrefetch(false);
  assert.equal(device.bufferStatus().bufferedBytes, 0);
  assert.equal(device.bufferStatus().pendingBytes, 0);
  assertSlotWiped(value.buffer);
});

test("cached demux reads advance completed prefetch without a transport notification", () => {
  const commands = [];
  let held;
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    const result = completedResult(claim, sectorPattern(range.lba, range.blockCount));
    if (range.lba === 8) held = { bound, result };
    else assert(pairValue.transport.publishResult(bound, result));
  }, { readAheadBlocks: 4,
    runtime: { wait() { assert.fail("cached demand must not wait for background reads"); } } });
  device.setPrefetchTargetBytes(20 * 2048);
  device.setReadPrefetch(true);
  assert.deepEqual(device.readBlocks(0, 1), sectorPattern(0, 1));
  assert.deepEqual(device.readBlocks(1, 1), sectorPattern(1, 1));
  assert.deepEqual(commands.map(command => command.lba), [0, 4, 8]);
  assert.equal(value.media.state, MailboxState.inFlight);
  assert.deepEqual(device.readBlocks(2, 1), sectorPattern(2, 1));
  assert.equal(commands.length, 3, "an unfinished prefetch must remain the only outstanding read");
  assert(value.transport.publishResult(held.bound, held.result));
  assert.deepEqual(device.readBlocks(3, 1), sectorPattern(3, 1));
  assert.equal(commands.at(-1).lba, 12);
  const buffered = device.bufferStatus();
  assert(buffered.bufferedBytes + buffered.pendingBytes <= 20 * 2048);
  device.setReadPrefetch(false);
  assertSlotWiped(value.buffer);
});

test("seeks flush a full reservoir, preserve read epochs, and enforce the hard byte cap", () => {
  const commands = [];
  const { value, device } = makeImmediateDevice(({ value: pairValue, claim, requestID }) => {
    const range = read10Range(claim);
    commands.push(range);
    const bound = pairValue.transport.bindRequest(claim, wire(requestID, pairValue.session));
    assert(pairValue.transport.publishResult(bound,
      completedResult(claim, sectorPattern(range.lba, range.blockCount))));
  }, { readAheadBlocks: 4 });
  expectSectorError(() => device.setPrefetchTargetBytes(32 * 1024 * 1024 + 1), SectorDeviceErrorCode.invalidArgument);
  device.setPrefetchTargetBytes(20 * 2048);
  device.setReadPrefetch(true);
  device.readBlocks(0, 1);
  for (let index = 0; index < 5; index++) device.servicePrefetch();
  assert(device.bufferStatus().bufferedBytes > 8192);
  device.advanceReadEpoch(2n);
  assert.equal(device.bufferStatus().bufferedBytes, 0);
  assert.equal(device.bufferStatus().pendingBytes, 0);
  assert(device.metrics().prefetchDiscards >= 4);
  assert.deepEqual(device.readBlocks(100, 1, 2n), sectorPattern(100, 1));
  assert.equal(commands.at(-1).readEpoch, 2n);
  assert.equal(commands.at(-1).readGeneration, 1);
  device.cancel();
  assert.equal(device.bufferStatus().bufferedBytes, 0);
  assert.equal(device.bufferStatus().pendingBytes, 0);
  assertSlotWiped(value.buffer, MailboxState.abandoned);
});
