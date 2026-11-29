import assert from "node:assert/strict";
import test from "node:test";
import { MessageChannel, Worker } from "node:worker_threads";
import { V1 } from "../web/scsi-protocol.js";
import {
  MailboxLayout,
  MailboxState,
  attachMailbox,
  createMailbox,
} from "../web/scsi-mailbox.js";
import {
  ScsiDevice,
  ScsiDeviceError,
  ScsiDeviceErrorCode,
} from "../web/scsi-device.js";

const transportIncarnation = 0x91abcdef;
const sessionEpoch = 0x1122334455667788n;
const mediaGeneration = Uint8Array.from({ length: 16 }, (_, index) => index + 9);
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
  const created = createMailbox({
    ...session,
    cancellationGeneration: overrides.cancellationGeneration ?? 0,
    readGeneration: overrides.readGeneration ?? 0,
  });
  return {
    buffer: created.buffer,
    session,
    media: attachMailbox(created.buffer, session),
    transport: attachMailbox(created.buffer, session),
  };
}

function deviceOptions(value, port, overrides = {}) {
  return {
    mailbox: value.media,
    port,
    ...value.session,
    limits: overrides.limits ?? defaultLimits,
    cancellationGeneration: overrides.cancellationGeneration ?? 0,
    readGeneration: overrides.readGeneration ?? 0,
    clientReadEpoch: overrides.clientReadEpoch ?? 1n,
    runtime: overrides.runtime,
  };
}

function wire(requestID, session) {
  return {
    requestID,
    sessionEpoch: session.sessionEpoch,
    mediaGeneration: session.mediaGeneration,
  };
}

function resultFor(claim, data = new Uint8Array(0), overrides = {}) {
  return {
    outcome: overrides.outcome ?? V1.outcomeIOCTLCompleted,
    policyCode: overrides.policyCode ?? 0,
    transportCode: overrides.transportCode ?? 0,
    scsiStatus: overrides.scsiStatus ?? 0,
    maskedStatus: overrides.maskedStatus ?? 0,
    messageStatus: overrides.messageStatus ?? 0,
    hostStatus: overrides.hostStatus ?? 0,
    driverStatus: overrides.driverStatus ?? 0,
    residual: overrides.residual ?? 0,
    durationMS: overrides.durationMS ?? 3,
    sgInfo: overrides.sgInfo ?? 0,
    requestedTransferLength: claim.command.transferLength,
    clientReadEpoch: claim.command.clientReadEpoch,
    osErrno: overrides.osErrno ?? 0,
    sgTimeoutMS: overrides.sgTimeoutMS ?? claim.command.timeoutMS,
    sense: overrides.sense ?? new Uint8Array(0),
    data,
  };
}

function command(overrides = {}) {
  return {
    cdb: overrides.cdb ?? Uint8Array.of(0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    direction: overrides.direction ?? V1.directionFromDevice,
    transferLength: overrides.transferLength ?? 8,
    timeoutMS: overrides.timeoutMS ?? 7000,
  };
}

function expectDeviceError(operation, code) {
  let captured;
  assert.throws(operation, error => {
    captured = error;
    return error instanceof ScsiDeviceError && error.code === code;
  });
  return captured;
}

function assertSlot(buffer, expectedState = MailboxState.free) {
  const words = new Int32Array(buffer, 0, MailboxLayout.controlWords);
  assert.equal(Atomics.load(words, MailboxLayout.control.state), expectedState);
  const bytes = new Uint8Array(buffer);
  assert(bytes.subarray(MailboxLayout.bytes.cdb).every(value => value === 0));
}

function makeImmediateDevice(responder, overrides = {}) {
  const value = pair(overrides);
  const messages = [];
  const port = {
    postMessage(message) {
      messages.push(message);
      if (message.type === "mailbox-kick") responder({ value, message });
    },
  };
  return {
    value,
    messages,
    device: new ScsiDevice(deviceOptions(value, port, overrides)),
  };
}

async function runWorker({ command: input, deadlineAfterMS, onMessage }) {
  const value = pair();
  const channel = new MessageChannel();
  const worker = new Worker(new URL("./scsi_device_worker.mjs", import.meta.url), {
    workerData: {
      buffer: value.buffer,
      port: channel.port1,
      binding: value.session,
      limits: defaultLimits,
      cancellationGeneration: 0,
      readGeneration: 0,
      clientReadEpoch: "1",
      readEpoch: "1",
      command: input,
      deadlineAfterMS,
    },
    transferList: [channel.port1],
  });
  const exit = new Promise(resolve => worker.once("exit", resolve));
  let settled = false;
  let timer;
  let output;
  try {
    output = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("ScsiDevice Worker test timed out")), 3000);
      worker.once("error", reject);
      worker.on("message", message => {
        if (message.type === "result" || message.type === "error") {
          settled = true;
          resolve(message);
        }
      });
      channel.port2.on("message", message => {
        try {
          onMessage(message, value);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    clearTimeout(timer);
    channel.port2.close();
    if (!settled) await worker.terminate();
    else await exit;
  }
  return { ...value, output };
}

test("an exact command returns private result and sense copies before freeing the slot", () => {
  const payload = Uint8Array.of(0, 0, 0x12, 0x34, 0, 0, 8, 0);
  const sourceCDB = Uint8Array.of(0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  const { value, messages, device } = makeImmediateDevice(({ value: current, message }) => {
    assert.deepEqual(message.publication, {
      transportIncarnation,
      cancellationGeneration: 0,
      readGeneration: 0,
      clientReadEpoch: 1n,
    });
    const claim = current.transport.claimRequest(message.publication);
    assert.deepEqual(claim.command.cdb, sourceCDB);
    const bound = current.transport.bindRequest(claim, wire(7n, current.session));
    assert(current.transport.publishResult(bound, resultFor(claim, payload)));
  });

  const completion = device.execute(command({ cdb: sourceCDB }));
  assert(Object.isFrozen(completion));
  assert.deepEqual(completion.data, payload);
  assert.deepEqual(completion.sense, new Uint8Array(0));
  assert.deepEqual(sourceCDB, Uint8Array.of(0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0));
  assertSlot(value.buffer);
  payload.fill(0xff);
  assert.deepEqual(completion.data, Uint8Array.of(0, 0, 0x12, 0x34, 0, 0, 8, 0));
  assert.deepEqual(messages.map(message => message.type), ["mailbox-kick"]);

  const handoff = device.detach();
  assert.deepEqual(handoff, {
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 1n,
  });
  assert(Object.isFrozen(handoff));
  assert.equal(device.active, false);
  assert.equal(device.cancel(), false, "a detached former owner cannot abandon its successor");
  assertSlot(value.buffer);
  expectDeviceError(() => device.execute(command()), ScsiDeviceErrorCode.inactive);

  const successor = new ScsiDevice(deviceOptions(value, { postMessage() {} }, handoff));
  assert.equal(successor.active, true);
  assert.equal(successor.abandon(), true);
  assertSlot(value.buffer, MailboxState.abandoned);
});

test("no-data and CHECK CONDITION completions remain raw and reusable", () => {
  let requestID = 1n;
  let checkCondition = false;
  const { value, device } = makeImmediateDevice(({ value: current, message }) => {
    const claim = current.transport.claimRequest(message.publication);
    const bound = current.transport.bindRequest(claim, wire(requestID++, current.session));
    const response = checkCondition
      ? resultFor(claim, new Uint8Array(0), {
        scsiStatus: 2,
        maskedStatus: 1,
        sgInfo: 1,
        sense: Uint8Array.of(0x70, 0, 0x02),
      })
      : resultFor(claim);
    assert(current.transport.publishResult(bound, response));
  });

  const ready = device.execute(command({
    cdb: Uint8Array.of(0, 0, 0, 0, 0, 0),
    direction: V1.directionNone,
    transferLength: 0,
  }));
  assert.equal(ready.scsiStatus, 0);
  assert.deepEqual(ready.data, new Uint8Array(0));

  checkCondition = true;
  const failed = device.execute(command());
  assert.equal(failed.outcome, V1.outcomeIOCTLCompleted);
  assert.equal(failed.scsiStatus, 2);
  assert.deepEqual(failed.sense, Uint8Array.of(0x70, 0, 0x02));
  assert.equal(device.active, true);
  assertSlot(value.buffer);
});

test("invalid commands and constructor bindings fail without publishing", () => {
  const value = pair();
  const device = new ScsiDevice(deviceOptions(value, { postMessage() {
    assert.fail("invalid command must not be posted");
  } }));
  for (const invalidCommand of [
    command({ cdb: new Uint8Array(7) }),
    command({ direction: 99 }),
    command({ direction: V1.directionNone }),
    command({ transferLength: 0 }),
    command({ transferLength: defaultLimits.maxTransferBytes + 1 }),
    command({ timeoutMS: 6999 }),
    command({ timeoutMS: defaultLimits.maxTimeoutMS + 1 }),
  ]) {
    expectDeviceError(() => device.execute(invalidCommand), ScsiDeviceErrorCode.invalidArgument);
  }
  expectDeviceError(
    () => device.execute(command(), { deadlineMS: Number.POSITIVE_INFINITY }),
    ScsiDeviceErrorCode.invalidArgument,
  );
  assert.equal(device.active, true);
  assertSlot(value.buffer);

  for (const makeOptions of [
    () => deviceOptions(pair(), { postMessage() {} }, { limits: { maxTransferBytes: 0, maxTimeoutMS: 7000 } }),
    () => deviceOptions(pair(), { postMessage() {} }, { limits: { maxTransferBytes: 1, maxTimeoutMS: 6999 } }),
    () => {
      const fresh = pair();
      return { ...deviceOptions(fresh, { postMessage() {} }), transportIncarnation: 1 };
    },
    () => {
      const fresh = pair();
      return { ...deviceOptions(fresh, { postMessage() {} }), mediaGeneration: new Uint8Array(16) };
    },
    () => {
      const fresh = pair();
      return {
        ...deviceOptions(fresh, { postMessage() {} }),
        mediaGeneration: Uint8Array.from({ length: 16 }, () => 0xaa),
      };
    },
    () => {
      const fresh = pair();
      return { ...deviceOptions(fresh, { postMessage() {} }), sessionEpoch: 2n };
    },
    () => {
      const fresh = pair();
      return { ...deviceOptions(fresh, { postMessage() {} }), clientReadEpoch: 0n };
    },
    () => {
      const fresh = pair();
      return { ...deviceOptions(fresh, { postMessage() {} }), runtime: { now: 1, wait() {} } };
    },
  ]) {
    expectDeviceError(() => new ScsiDevice(makeOptions()), ScsiDeviceErrorCode.invalidArgument);
  }

  const fresh = pair();
  expectDeviceError(() => new ScsiDevice({}), ScsiDeviceErrorCode.invalidArgument);
  expectDeviceError(() => new ScsiDevice({
    ...deviceOptions(fresh, { postMessage() {} }),
    mailbox: { buffer: new SharedArrayBuffer(4), words: new Int32Array(new SharedArrayBuffer(4)) },
  }), ScsiDeviceErrorCode.invalidArgument);
  expectDeviceError(
    () => new ScsiDevice(deviceOptions(fresh, {})),
    ScsiDeviceErrorCode.invalidArgument,
  );

  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
  try {
    expectDeviceError(
      () => new ScsiDevice(deviceOptions(fresh, { postMessage() {} })),
      ScsiDeviceErrorCode.invalidArgument,
    );
  } finally {
    if (priorWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, "window", priorWindow);
  }
});

test("read epoch changes advance one generation and detach exports the handoff", () => {
  let observed;
  const { value, device } = makeImmediateDevice(({ value: current, message }) => {
    observed = message.publication;
    const claim = current.transport.claimRequest(message.publication);
    const bound = current.transport.bindRequest(claim, wire(1n, current.session));
    assert(current.transport.publishResult(bound, resultFor(claim, new Uint8Array(8))));
  });
  const completion = device.execute(command(), { readEpoch: 55n });
  assert.equal(completion.clientReadEpoch, 55n);
  assert.deepEqual(observed, {
    transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 1,
    clientReadEpoch: 55n,
  });
  assert.deepEqual(device.detach(), {
    cancellationGeneration: 0,
    readGeneration: 1,
    clientReadEpoch: 55n,
  });
  assertSlot(value.buffer);
});

test("a stale completion is wiped, reported, and can be followed by a new epoch", () => {
  let invocation = 0;
  const { value, device } = makeImmediateDevice(({ value: current, message }) => {
    const claim = current.transport.claimRequest(message.publication);
    if (invocation++ === 0) assert.equal(current.transport.advanceReadGeneration(0), 1);
    const bound = current.transport.bindRequest(claim, wire(BigInt(invocation), current.session));
    assert(current.transport.publishResult(bound, resultFor(claim, new Uint8Array(8).fill(0xa5))));
  });
  expectDeviceError(() => device.execute(command()), ScsiDeviceErrorCode.staleRead);
  assert.equal(device.active, true);
  assertSlot(value.buffer);

  const completion = device.execute(command(), { readEpoch: 9n });
  assert(completion.data.every(byte => byte === 0xa5));
  assert.deepEqual(device.detach(), {
    cancellationGeneration: 0,
    readGeneration: 1,
    clientReadEpoch: 9n,
  });
});

test("the absolute deadline is sliced to at most 250ms and terminalizes", () => {
  const value = pair();
  let now = 0;
  const waits = [];
  const messages = [];
  const runtime = {
    now: () => now,
    wait(_words, _index, _state, timeout) {
      waits.push(timeout);
      now += timeout;
      return "timed-out";
    },
  };
  const device = new ScsiDevice(deviceOptions(value, {
    postMessage(message) {
      messages.push(message);
    },
  }, { runtime }));
  expectDeviceError(
    () => device.execute(command(), { deadlineMS: 600 }),
    ScsiDeviceErrorCode.deadlineExceeded,
  );
  assert.deepEqual(waits, [250, 250, 100]);
  assert.deepEqual(messages.map(message => message.type), ["mailbox-kick", "mailbox-abandon"]);
  assert.equal(device.active, false);
  assertSlot(value.buffer, MailboxState.abandoned);
});

test("an already-ready response wins a deadline tie", () => {
  const value = pair();
  let now = 0;
  const port = {
    postMessage(message) {
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      now = 50;
      assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(8).fill(4))));
    },
  };
  const device = new ScsiDevice(deviceOptions(value, port, {
    runtime: {
      now: () => now,
      wait() {
        assert.fail("a ready response must not wait");
      },
    },
  }));
  assert(device.execute(command(), { deadlineMS: 50 }).data.every(byte => byte === 4));
  assertSlot(value.buffer);
});

test("transport notification and transport completion failures hard-abandon", () => {
  const kickFailure = pair();
  const broken = new ScsiDevice(deviceOptions(kickFailure, {
    postMessage(message) {
      if (message.type === "mailbox-kick") throw new Error("port closed");
    },
  }));
  expectDeviceError(() => broken.execute(command()), ScsiDeviceErrorCode.transport);
  assertSlot(kickFailure.buffer, MailboxState.abandoned);

  const transportFailure = makeImmediateDevice(({ value, message }) => {
    const claim = value.transport.claimRequest(message.publication);
    assert(value.transport.publishTransportError(claim, {
      transportCode: 2,
      osErrno: 5,
      sgTimeoutMS: 7000,
    }));
  });
  const error = expectDeviceError(
    () => transportFailure.device.execute(command()),
    ScsiDeviceErrorCode.transport,
  );
  assert.deepEqual(
    { transportCode: error.details.transportCode, osErrno: error.details.osErrno },
    { transportCode: 2, osErrno: 5 },
  );
  assertSlot(transportFailure.value.buffer, MailboxState.abandoned);
});

test("binding corruption and an invalid wait result fail with integrity teardown", () => {
  const changed = pair();
  const changedMessages = [];
  const changedDevice = new ScsiDevice(deviceOptions(changed, {
    postMessage(message) {
      changedMessages.push(message);
      if (message.type === "mailbox-kick") {
        Atomics.store(changed.media.words, MailboxLayout.control.cancellationGeneration, 1);
      }
    },
  }, { runtime: { now: () => 0, wait: () => "not-equal" } }));
  expectDeviceError(() => changedDevice.execute(command()), ScsiDeviceErrorCode.integrity);
  assert.deepEqual(changedMessages.map(message => message.type), ["mailbox-kick", "mailbox-abandon"]);
  assertSlot(changed.buffer, MailboxState.abandoned);

  const badWake = pair();
  const badWakeDevice = new ScsiDevice(deviceOptions(badWake, { postMessage() {} }, {
    runtime: { now: () => 0, wait: () => "surprise" },
  }));
  expectDeviceError(() => badWakeDevice.execute(command()), ScsiDeviceErrorCode.integrity);
  assertSlot(badWake.buffer, MailboxState.abandoned);
});

test("clock and wait-hook failures are terminal and never retry", () => {
  for (const [runtime, code] of [
    [{ now: () => Number.NaN, wait: () => "timed-out" }, ScsiDeviceErrorCode.integrity],
    [{ now: () => 5, wait: () => "timed-out" }, ScsiDeviceErrorCode.deadlineExceeded],
    [{ now: () => 0, wait: () => { throw new Error("wait disabled"); } }, ScsiDeviceErrorCode.integrity],
  ]) {
    const value = pair();
    let kicks = 0;
    const device = new ScsiDevice(deviceOptions(value, {
      postMessage(message) {
        if (message.type === "mailbox-kick") kicks += 1;
      },
    }, { runtime }));
    const operation = code === ScsiDeviceErrorCode.deadlineExceeded
      ? () => device.execute(command(), { deadlineMS: 5 })
      : () => device.execute(command());
    expectDeviceError(operation, code);
    assert(kicks <= 1, "a failing command is never retried");
    assertSlot(value.buffer, MailboxState.abandoned);
  }
});

test("publication, correlation, and consumption failures are integrity-terminal", () => {
  for (const mode of ["throw", "null", "correlation", "consumption"]) {
    const value = pair();
    const messages = [];
    const originalPublish = value.media.publishRequest.bind(value.media);
    const originalFinish = value.media.finishConsumption.bind(value.media);
    if (mode === "throw") value.media.publishRequest = () => { throw new Error("publish failed"); };
    if (mode === "null") value.media.publishRequest = () => null;
    if (mode === "consumption") {
      value.media.finishConsumption = () => { throw new Error("finish failed"); };
    }
    const device = new ScsiDevice(deviceOptions(value, {
      postMessage(message) {
        messages.push(message);
        if (message.type !== "mailbox-kick") return;
        const claim = value.transport.claimRequest(message.publication);
        const bound = value.transport.bindRequest(claim, wire(1n, value.session));
        assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(8).fill(3))));
        if (mode === "correlation") {
          new Uint8Array(value.buffer)[MailboxLayout.bytes.cdb] ^= 0xff;
        }
      },
    }));
    const expected = mode === "null" ? ScsiDeviceErrorCode.cancelled : ScsiDeviceErrorCode.integrity;
    expectDeviceError(() => device.execute(command()), expected);
    assert.equal(device.active, false);
    assertSlot(value.buffer, MailboxState.abandoned);
    assert.equal(messages.filter(message => message.type === "mailbox-kick").length, mode === "throw" || mode === "null" ? 0 : 1);
    value.media.publishRequest = originalPublish;
    value.media.finishConsumption = originalFinish;
  }
});

test("hard abandonment after response consumption discards the private copy", () => {
  const scenario = makeImmediateDevice(({ value, message }) => {
    const claim = value.transport.claimRequest(message.publication);
    const bound = value.transport.bindRequest(claim, wire(1n, value.session));
    assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(8).fill(0xee))));
  });
  const originalFinish = scenario.value.media.finishConsumption.bind(scenario.value.media);
  scenario.value.media.finishConsumption = response => {
    const reusable = originalFinish(response);
    scenario.value.transport.abandon();
    return reusable;
  };
  expectDeviceError(() => scenario.device.execute(command()), ScsiDeviceErrorCode.cancelled);
  assertSlot(scenario.value.buffer, MailboxState.abandoned);
});

test("detach checks FREE state, binding, abandonment, and header integrity", () => {
  const occupied = pair();
  const occupiedDevice = new ScsiDevice(deviceOptions(occupied, { postMessage() {} }));
  occupied.media.publishRequest({
    transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 1n,
    cdb: command().cdb,
    transferCapacity: 8,
    timeoutMS: 7000,
  });
  expectDeviceError(() => occupiedDevice.detach(), ScsiDeviceErrorCode.invalidArgument);
  assert.equal(occupiedDevice.cancel(), true);

  const changed = pair();
  const changedDevice = new ScsiDevice(deviceOptions(changed, { postMessage() {} }));
  Atomics.store(changed.media.words, MailboxLayout.control.cancellationGeneration, 2);
  expectDeviceError(() => changedDevice.detach(), ScsiDeviceErrorCode.integrity);
  assertSlot(changed.buffer, MailboxState.abandoned);

  const abandoned = pair();
  const abandonedDevice = new ScsiDevice(deviceOptions(abandoned, { postMessage() {} }));
  abandoned.transport.abandon();
  expectDeviceError(() => abandonedDevice.detach(), ScsiDeviceErrorCode.cancelled);

  const corrupt = pair();
  const corruptDevice = new ScsiDevice(deviceOptions(corrupt, { postMessage() {} }));
  Atomics.store(corrupt.media.words, MailboxLayout.control.magic, 0);
  expectDeviceError(() => corruptDevice.detach(), ScsiDeviceErrorCode.integrity);
  assertSlot(corrupt.buffer, MailboxState.abandoned);
});

test("terminal stale and internal outcomes are not returned as usable completions", () => {
  for (const [outcome, code] of [
    [V1.outcomeStaleGeneration, ScsiDeviceErrorCode.staleRead],
    [V1.outcomeInternalFailed, ScsiDeviceErrorCode.completion],
  ]) {
    const scenario = makeImmediateDevice(({ value, message }) => {
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(0), {
        outcome,
        sgTimeoutMS: 0,
      })));
    });
    expectDeviceError(() => scenario.device.execute(command()), code);
    assert.equal(scenario.device.active, false);
    assertSlot(scenario.value.buffer, MailboxState.abandoned);
  }
});

test("idle cancellation terminalizes once and a corrupt wipe cannot suppress notification", () => {
  const value = pair();
  const messages = [];
  const device = new ScsiDevice(deviceOptions(value, {
    postMessage(message) {
      messages.push(message);
    },
  }));
  assert.equal(device.cancel(), true);
  assert.equal(device.cancel(), false);
  assert.deepEqual(messages, [{ type: "mailbox-abandon", reason: "cancelled" }]);
  assertSlot(value.buffer, MailboxState.abandoned);

  const corrupt = pair();
  const corruptMessages = [];
  const corruptDevice = new ScsiDevice(deviceOptions(corrupt, {
    postMessage(message) {
      corruptMessages.push(message);
    },
  }));
  Atomics.store(corrupt.media.words, MailboxLayout.control.magic, 0);
  assert.equal(corruptDevice.abandon(), true);
  assert.deepEqual(corruptMessages, [{ type: "mailbox-abandon", reason: "SCSI device abandoned" }]);
  assertSlot(corrupt.buffer, MailboxState.abandoned);
});

test("detach rejects a reentrant attempt and the command retains ownership", () => {
  const value = pair();
  let device;
  const port = {
    postMessage(message) {
      if (message.type !== "mailbox-kick") return;
      expectDeviceError(() => device.detach(), ScsiDeviceErrorCode.invalidArgument);
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(1n, value.session));
      assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(8))));
    },
  };
  device = new ScsiDevice(deviceOptions(value, port));
  assert.equal(device.execute(command()).outcome, V1.outcomeIOCTLCompleted);
  assert.equal(device.active, true);
  assertSlot(value.buffer);
});

test("a real media Worker blocks and wakes on an asynchronous mailbox result", async () => {
  const scenario = await runWorker({
    command: command(),
    onMessage(message, value) {
      assert.equal(message.type, "mailbox-kick");
      const claim = value.transport.claimRequest(message.publication);
      const bound = value.transport.bindRequest(claim, wire(99n, value.session));
      assert(value.transport.publishResult(bound, resultFor(claim, new Uint8Array(8).fill(0x6d))));
    },
  });
  assert.equal(scenario.output.type, "result");
  assert(new Uint8Array(scenario.output.completion.data).every(byte => byte === 0x6d));
  assertSlot(scenario.buffer);
});

test("external hard cancellation wakes a real media Worker", async () => {
  let cancellationTimer;
  const scenario = await runWorker({
    command: command(),
    deadlineAfterMS: 2500,
    onMessage(message, value) {
      if (message.type === "mailbox-abandon") return;
      assert.equal(message.type, "mailbox-kick");
      assert(value.transport.claimRequest(message.publication));
      cancellationTimer = setTimeout(() => value.transport.abandon(), 20);
    },
  });
  clearTimeout(cancellationTimer);
  assert.deepEqual(
    { type: scenario.output.type, code: scenario.output.code },
    { type: "error", code: ScsiDeviceErrorCode.cancelled },
  );
  assertSlot(scenario.buffer, MailboxState.abandoned);
});
