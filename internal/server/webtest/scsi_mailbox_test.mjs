import assert from "node:assert/strict";
import test from "node:test";

const protocol = await import(new URL("../web/scsi-protocol.js", import.meta.url));
const mailbox = await import(new URL("../web/scsi-mailbox.js", import.meta.url));

const {
  MailboxError,
  MailboxLayout,
  MailboxState,
  attachMailbox,
  createMailbox,
  initializeMailbox,
} = mailbox;

const incarnation = 0xfedcba98;
const generation = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
const inquiry = Uint8Array.of(0x12, 0, 0, 0, 36, 0);

function serverFrame(type, body, messageID = 0n) {
  const frame = new Uint8Array(protocol.V1.headerSize + body.length);
  const view = new DataView(frame.buffer);
  frame.set(protocol.V1.magic);
  view.setUint8(4, type);
  view.setUint16(6, protocol.V1.headerSize);
  view.setUint32(8, body.length);
  view.setBigUint64(16, messageID);
  view.setBigUint64(24, 9n);
  frame.set(generation, 32);
  frame.set(body, protocol.V1.headerSize);
  return frame.buffer;
}

function readyFrame() {
  const body = new Uint8Array(protocol.V1.readyBodySize);
  const view = new DataView(body.buffer);
  view.setUint8(0, protocol.V1.maxCDBLength);
  view.setUint8(1, protocol.V1.maxSenseLength);
  view.setUint16(2, 1);
  view.setUint32(4, 128 * 1024);
  view.setUint32(8, 128 * 1024);
  view.setUint32(12, protocol.V1.minTimeoutMS);
  view.setUint32(16, protocol.V1.maxReadTimeoutMS);
  view.setUint16(20, protocol.V1.profilePlaybackReadOnly);
  view.setBigUint64(24, 1n);
  return serverFrame(protocol.V1.typeReady, body);
}

function completedFrame(messageID, clientReadEpoch, data) {
  const body = new Uint8Array(protocol.V1.resultPrefixSize + data.length);
  const view = new DataView(body.buffer);
  view.setUint32(24, data.length);
  view.setUint32(28, data.length);
  view.setBigUint64(32, clientReadEpoch);
  view.setUint32(48, protocol.V1.minTimeoutMS);
  body.set(data, protocol.V1.resultPrefixSize);
  return serverFrame(protocol.V1.typeResult, body, messageID);
}

function expectMailboxError(operation) {
  assert.throws(operation, MailboxError);
}

function local(overrides = {}) {
  return {
    transportIncarnation: overrides.transportIncarnation ?? incarnation,
    cancellationGeneration: overrides.cancellationGeneration ?? 0,
    readGeneration: overrides.readGeneration ?? 0,
  };
}

function request(overrides = {}) {
  return {
    ...local(overrides),
    clientReadEpoch: overrides.clientReadEpoch ?? 0x2122232425262728n,
    cdb: overrides.cdb ?? inquiry,
    transferCapacity: overrides.transferCapacity ?? 36,
    timeoutMS: overrides.timeoutMS ?? 7000,
  };
}

function wire(overrides = {}) {
  return {
    requestID: overrides.requestID ?? 0x1112131415161718n,
    sessionEpoch: overrides.sessionEpoch ?? 0x0102030405060708n,
    mediaGeneration: overrides.mediaGeneration ?? generation,
  };
}

function mailboxOptions(overrides = {}) {
  const wireContext = wire(overrides);
  return {
    transportIncarnation: overrides.transportIncarnation ?? incarnation,
    sessionEpoch: wireContext.sessionEpoch,
    mediaGeneration: wireContext.mediaGeneration,
    cancellationGeneration: overrides.cancellationGeneration ?? 0,
    readGeneration: overrides.readGeneration ?? 0,
  };
}

function result(requestContext, overrides = {}) {
  const transfer = overrides.requestedTransferLength ?? requestContext.transferCapacity ?? 36;
  const data = overrides.data ?? Uint8Array.from({ length: transfer }, (_, index) => index & 0xff);
  return {
    outcome: overrides.outcome ?? 0,
    policyCode: overrides.policyCode ?? 0,
    transportCode: overrides.transportCode ?? 0,
    scsiStatus: overrides.scsiStatus ?? 0,
    maskedStatus: overrides.maskedStatus ?? 0,
    messageStatus: overrides.messageStatus ?? 0,
    hostStatus: overrides.hostStatus ?? 0,
    driverStatus: overrides.driverStatus ?? 0,
    residual: overrides.residual ?? 0,
    durationMS: overrides.durationMS ?? 2,
    sgInfo: overrides.sgInfo ?? 0,
    requestedTransferLength: transfer,
    clientReadEpoch: overrides.clientReadEpoch ?? requestContext.clientReadEpoch,
    osErrno: overrides.osErrno ?? 0,
    sgTimeoutMS: overrides.sgTimeoutMS ?? 7000,
    sense: overrides.sense ?? new Uint8Array(0),
    data,
  };
}

function pair(overrides = {}) {
  const options = mailboxOptions(overrides);
  const created = createMailbox(options);
  return {
    buffer: created.buffer,
    media: attachMailbox(created.buffer, options),
    transport: attachMailbox(created.buffer, options),
  };
}

function begin(overrides = {}) {
  const value = pair(overrides);
  const requestInput = request(overrides);
  const published = value.media.publishRequest(requestInput);
  const claim = value.transport.claimRequest(published);
  return { ...value, requestInput, published, claim };
}

function bind(overrides = {}) {
  const value = begin(overrides);
  const wireContext = wire(overrides);
  const bound = value.transport.bindRequest(value.claim, wireContext);
  return { ...value, wireContext, bound };
}

function assertWiped(buffer) {
  const words = new Int32Array(buffer, 0, MailboxLayout.controlWords);
  const abandoned = Atomics.load(words, MailboxLayout.control.state) === MailboxState.abandoned;
  for (let index = MailboxLayout.control.cancellationGeneration;
    index <= MailboxLayout.control.dataLength; index += 1) {
    if (index === MailboxLayout.control.transportIncarnation) continue;
    if (!abandoned && (index === MailboxLayout.control.cancellationGeneration ||
        index === MailboxLayout.control.readGeneration)) continue;
    assert.equal(Atomics.load(words, index), 0);
  }
  const bytes = new Uint8Array(buffer);
  assert(bytes.subarray(MailboxLayout.bytes.requestID, MailboxLayout.bytes.sessionEpoch).every(value => value === 0));
  assert(bytes.subarray(MailboxLayout.bytes.cdb).every(value => value === 0));
  if (abandoned) {
    assert(bytes.subarray(MailboxLayout.bytes.sessionEpoch, MailboxLayout.bytes.cdb).every(value => value === 0));
  }
  assert.equal(Atomics.load(words, MailboxLayout.control.transportIncarnation) >>> 0, incarnation);
}

test("fixed layout has exact aligned mailbox regions", () => {
  assert.equal(MailboxLayout.controlWords, 32);
  assert.equal(MailboxLayout.controlBytes, 128);
  assert.deepEqual(MailboxLayout.bytes, {
    requestID: 128,
    clientReadEpoch: 136,
    sessionEpoch: 144,
    mediaGeneration: 152,
    cdb: 168,
    sense: 184,
    data: 436,
  });
  assert.deepEqual(MailboxLayout.lengths, {
    requestID: 8,
    clientReadEpoch: 8,
    sessionEpoch: 8,
    mediaGeneration: 16,
    cdb: 16,
    sense: 252,
    data: 512 * 1024,
  });
  assert.equal(MailboxLayout.byteLength, 524724);
  assert.equal(MailboxLayout.byteLength % 4, 0);
});

test("initialization and attachment reject wrong storage, headers, reserved words, and incarnation", () => {
  expectMailboxError(() => initializeMailbox(new ArrayBuffer(MailboxLayout.byteLength), mailboxOptions()));
  expectMailboxError(() => initializeMailbox(new SharedArrayBuffer(4), mailboxOptions()));
  expectMailboxError(() => initializeMailbox(new SharedArrayBuffer(MailboxLayout.byteLength), mailboxOptions({ transportIncarnation: 0 })));
  expectMailboxError(() => initializeMailbox(new SharedArrayBuffer(MailboxLayout.byteLength), { transportIncarnation: 1 }));

  const dirty = new SharedArrayBuffer(MailboxLayout.byteLength);
  new Uint8Array(dirty)[MailboxLayout.bytes.data] = 1;
  expectMailboxError(() => initializeMailbox(dirty, mailboxOptions()));

  const initialized = new SharedArrayBuffer(MailboxLayout.byteLength);
  const attached = initializeMailbox(initialized, mailboxOptions());
  assert.equal(attached.state, MailboxState.free);
  expectMailboxError(() => initializeMailbox(initialized, mailboxOptions()));
  expectMailboxError(() => attachMailbox(initialized, mailboxOptions({ transportIncarnation: incarnation - 1 })));
  expectMailboxError(() => attachMailbox(initialized, mailboxOptions({ sessionEpoch: 10n })));
  expectMailboxError(() => attachMailbox(initialized, mailboxOptions({ mediaGeneration: Uint8Array.from({ length: 16 }, () => 8) })));
  expectMailboxError(() => attachMailbox(new ArrayBuffer(MailboxLayout.byteLength), mailboxOptions()));

  for (const mutate of [
    words => Atomics.store(words, MailboxLayout.control.magic, 0),
    words => Atomics.store(words, MailboxLayout.control.version, 2),
    words => Atomics.store(words, MailboxLayout.control.byteLength, 4),
    words => Atomics.store(words, MailboxLayout.control.state, 99),
    words => Atomics.store(words, MailboxLayout.control.reservedStart, 1),
  ]) {
    const fresh = createMailbox(mailboxOptions());
    mutate(new Int32Array(fresh.buffer, 0, MailboxLayout.controlWords));
    expectMailboxError(() => attachMailbox(fresh.buffer, mailboxOptions()));
    assert.equal(
      Atomics.load(new Int32Array(fresh.buffer, 0, MailboxLayout.controlWords), MailboxLayout.control.state),
      MailboxState.abandoned,
    );
    assertWiped(fresh.buffer);
  }

  const abandoned = createMailbox(mailboxOptions());
  assert.equal(abandoned.abandon(), true);
  expectMailboxError(() => attachMailbox(abandoned.buffer, mailboxOptions()));
});

test("request, wire bind, RESULT, consumption, and reuse follow every legal state in order", () => {
  const { buffer, media, transport } = pair();
  const states = [media.state];
  const requestInput = request();
  const originalCDB = Uint8Array.from(requestInput.cdb);
  const published = media.publishRequest(requestInput);
  states.push(media.state);
  assert.deepEqual(requestInput.cdb, originalCDB);
  assert.equal(new DataView(buffer).getBigUint64(MailboxLayout.bytes.clientReadEpoch), requestInput.clientReadEpoch);
  assert.deepEqual(
    new Uint8Array(buffer, MailboxLayout.bytes.cdb, inquiry.length), inquiry,
  );
  assert.equal(new DataView(buffer).getBigUint64(MailboxLayout.bytes.requestID), 0n, "Worker A cannot assign wire IDs");

  const claim = transport.claimRequest(published);
  states.push(media.state);
  assert.deepEqual(claim.command.cdb, inquiry);
  assert.equal(claim.command.direction, 1);
  assert.equal(claim.command.transferLength, 36);
  const wireContext = wire();
  const bound = transport.bindRequest(claim, wireContext);
  assert.equal(new DataView(buffer).getBigUint64(MailboxLayout.bytes.requestID), wireContext.requestID);
  assert.equal(new DataView(buffer).getBigUint64(MailboxLayout.bytes.sessionEpoch), wireContext.sessionEpoch);
  assert.deepEqual(new Uint8Array(buffer, MailboxLayout.bytes.mediaGeneration, 16), generation);

  assert.equal(transport.publishResult(bound, result(requestInput)), true);
  states.push(media.state);
  const response = media.claimResponse(published, wireContext);
  states.push(media.state);
  assert.equal(response.kind, "result");
  assert.equal(response.result.data.buffer, buffer, "response bytes remain a bounded SAB view until consumption ends");
  assert.equal(response.result.data.length, 36);
  assert.equal(response.result.data[35], 35);
  assert.equal(media.finishConsumption(response), true);
  states.push(media.state);
  assert.deepEqual(states, [
    MailboxState.free,
    MailboxState.requestReady,
    MailboxState.inFlight,
    MailboxState.responseReady,
    MailboxState.consuming,
    MailboxState.free,
  ]);
  assertWiped(buffer);
  assert.equal(new DataView(buffer).getBigUint64(MailboxLayout.bytes.sessionEpoch), wireContext.sessionEpoch);
  assert.deepEqual(new Uint8Array(buffer, MailboxLayout.bytes.mediaGeneration, 16), generation);
  assert(response.result.data.every(value => value === 0), "release wipes previously exposed response views");
});

test("mailbox raw command shape composes directly with V1ClientState without rewriting CDB", () => {
  const session = new protocol.V1ClientState();
  session.start(Uint8Array.from({ length: 32 }, () => 1));
  session.receive(readyFrame());

  const { media, transport } = pair({ sessionEpoch: session.sessionEpoch, mediaGeneration: session.generation });
  const requestInput = request();
  const published = media.publishRequest(requestInput);
  const claim = transport.claimRequest(published);
  const originalCDB = Uint8Array.from(claim.command.cdb);
  const execution = session.executeCommand(claim.command);
  assert.deepEqual(claim.command.cdb, originalCDB);
  const wireContext = {
    requestID: execution.messageID,
    sessionEpoch: session.sessionEpoch,
    mediaGeneration: session.generation,
  };
  const bound = transport.bindRequest(claim, wireContext);
  const payload = Uint8Array.from({ length: 36 }, (_, index) => 255 - index);
  const accepted = session.receive(completedFrame(execution.messageID, requestInput.clientReadEpoch, payload));
  assert(transport.publishResult(bound, accepted.result));

  const response = media.claimResponse(published, wireContext);
  assert.deepEqual(response.result.data, payload);
  assert(media.finishConsumption(response));
});

test("notification timing is state-based and 128 consecutive slot reuses do not retain bytes", () => {
  const { buffer, media, transport } = pair();
  for (let index = 1; index <= 128; index += 1) {
    const context = request({
      clientReadEpoch: BigInt(index),
      transferCapacity: 8,
      cdb: Uint8Array.of(0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    });
    const published = media.publishRequest(context);
    const claim = transport.claimRequest(published);
    const wireContext = wire({ requestID: BigInt(index) });
    const bound = transport.bindRequest(claim, wireContext);
    const bytes = Uint8Array.from({ length: 8 }, () => index & 0xff);
    assert(transport.publishResult(bound, result(context, { data: bytes })), `cycle ${index} publication`);
    // No waiter or notification edge is needed: a response already in the
    // state word remains observable and claimable.
    const response = media.claimResponse(published, wireContext);
    assert.deepEqual(response.result.data, bytes);
    assert(media.finishConsumption(response));
    assertWiped(buffer);
  }
});

test("request bounds reject before publication and duplicate kicks cannot steal ownership", () => {
  for (const overrides of [
    { transportIncarnation: incarnation - 1 },
    { clientReadEpoch: 0n },
    { cdb: new Uint8Array(7) },
    { transferCapacity: 512 * 1024 + 1 },
    { timeoutMS: 6999 },
    { timeoutMS: 120001 },
  ]) {
    const { buffer, media } = pair();
    expectMailboxError(() => media.publishRequest(request(overrides)));
    assert.equal(media.state, MailboxState.free);
    assertWiped(buffer);
  }

  const value = begin();
  assert.equal(value.transport.claimRequest(value.published), null);
  expectMailboxError(() => value.media.publishRequest(request()));
  assert.equal(value.media.state, MailboxState.inFlight);
});

test("stale request generations abandon after transport claims the slot", () => {
  for (const override of [
    { cancellationGeneration: 1 },
    { readGeneration: 1 },
  ]) {
    const value = pair();
    const published = value.media.publishRequest(request());
    expectMailboxError(() => value.transport.claimRequest({ ...published, ...override }));
    assert.equal(value.media.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }
});

test("wire binding is exact, B-owned, and invalid or duplicate binding fails closed", () => {
  for (const invalidWire of [
    wire({ requestID: 0n }),
    wire({ sessionEpoch: 0n }),
    wire({ mediaGeneration: new Uint8Array(16) }),
    wire({ sessionEpoch: 0x0102030405060709n }),
    wire({ mediaGeneration: Uint8Array.from({ length: 16 }, () => 0xa5) }),
  ]) {
    const value = begin();
    expectMailboxError(() => value.transport.bindRequest(value.claim, invalidWire));
    assert.equal(value.transport.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }

  const value = bind();
  expectMailboxError(() => value.transport.bindRequest(value.claim, wire({ requestID: 2n })));
  assert.equal(value.transport.state, MailboxState.abandoned);
  assertWiped(value.buffer);

  const alreadyBound = begin();
  alreadyBound.transport.bindRequest(alreadyBound.claim, wire());
  expectMailboxError(() => alreadyBound.transport.publishTransportError(
    alreadyBound.claim, { transportCode: 1 },
  ));
  assert.equal(alreadyBound.transport.state, MailboxState.abandoned);
  assertWiped(alreadyBound.buffer);
});

test("RESULT scalar, echo, sense, and data bounds fail closed", () => {
  const cases = [
    context => result(context, { outcome: 6 }),
    context => result(context, { policyCode: 15 }),
    context => result(context, { transportCode: 12 }),
    context => result(context, { scsiStatus: 256 }),
    context => result(context, { hostStatus: 65536 }),
    context => result(context, { residual: 0x80000000 }),
    context => result(context, { durationMS: -1 }),
    context => result(context, { requestedTransferLength: 35, data: new Uint8Array(35) }),
    context => result(context, { clientReadEpoch: context.clientReadEpoch + 1n }),
    context => result(context, { sense: new Uint8Array(253) }),
    context => result(context, { data: new Uint8Array(37) }),
    context => result(context, { outcome: 1, data: new Uint8Array(0), sgTimeoutMS: 0 }),
    context => result(context, { policyCode: 1 }),
    context => result(context, { osErrno: 5 }),
    context => result(context, { outcome: 5, data: new Uint8Array(0), scsiStatus: 2, sgTimeoutMS: 0 }),
    context => result(context, { outcome: 5, data: new Uint8Array(0), sgTimeoutMS: 7000 }),
    context => result(context, { sgTimeoutMS: 0 }),
    context => result(context, { scsiStatus: 2, data: new Uint8Array(36) }),
    context => result(context, { residual: 1, data: new Uint8Array(34) }),
    context => result(context, { sgTimeoutMS: 7001 }),
  ];
  for (const makeResult of cases) {
    const value = bind();
    expectMailboxError(() => value.transport.publishResult(value.bound, makeResult(value.requestInput)));
    assert.equal(value.transport.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }
});

test("response correlation is checked after CONSUMING ownership and again before reuse", () => {
  for (const mismatch of [
    context => ({ ...context, requestID: context.requestID + 1n }),
    context => ({ ...context, sessionEpoch: context.sessionEpoch + 1n }),
    context => ({ ...context, mediaGeneration: Uint8Array.from({ length: 16 }, () => 9) }),
  ]) {
    const value = bind();
    value.transport.publishResult(value.bound, result(value.requestInput));
    expectMailboxError(() => value.media.claimResponse(value.published, mismatch(value.wireContext)));
    assert.equal(value.media.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }

  for (const override of [
    { cancellationGeneration: 1 },
    { readGeneration: 1 },
    { clientReadEpoch: 99n },
  ]) {
    const value = bind();
    value.transport.publishResult(value.bound, result(value.requestInput));
    expectMailboxError(() => value.media.claimResponse({ ...value.published, ...override }, value.wireContext));
    assert.equal(value.media.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }

  const value = bind();
  value.transport.publishResult(value.bound, result(value.requestInput));
  const response = value.media.claimResponse(value.published, value.wireContext);
  new DataView(value.buffer).setBigUint64(MailboxLayout.bytes.requestID, 99n);
  expectMailboxError(() => value.media.finishConsumption(response));
  assert.equal(value.media.state, MailboxState.abandoned);

  const missingWire = bind();
  missingWire.transport.publishResult(missingWire.bound, result(missingWire.requestInput));
  expectMailboxError(() => missingWire.media.claimResponse(missingWire.published));
  assert.equal(missingWire.media.state, MailboxState.abandoned);

  const boundError = bind();
  boundError.transport.publishTransportError(boundError.bound, { transportCode: 2 });
  expectMailboxError(() => boundError.media.claimResponse(boundError.published));
  assert.equal(boundError.media.state, MailboxState.abandoned);

  const malformedWire = bind();
  malformedWire.transport.publishResult(malformedWire.bound, result(malformedWire.requestInput));
  expectMailboxError(() => malformedWire.media.claimResponse(
    malformedWire.published, { ...malformedWire.wireContext, requestID: 0n },
  ));
  assert.equal(malformedWire.media.state, MailboxState.abandoned);
});

test("transport errors can be explicitly reused only within the same incarnation", () => {
  const unbound = begin();
  assert(unbound.transport.publishTransportError(unbound.claim, {
    transportCode: 9, osErrno: 5, sgTimeoutMS: 7000,
  }));
  assert.equal(unbound.media.state, MailboxState.transportError);
  const terminal = unbound.media.claimResponse(unbound.published);
  assert.equal(terminal.kind, "transport-error");
  assert.equal(terminal.wire, null);
  assert.equal(terminal.result.data.length, 0);
  assert.equal(unbound.media.finishConsumption(terminal, { recoverable: true }), false,
    "an error without a wire request ID cannot be recovered in-place");
  assert.equal(unbound.media.state, MailboxState.abandoned);

  const reusable = bind();
  assert(reusable.transport.publishTransportError(reusable.bound, {
    transportCode: 2, osErrno: 5, sgTimeoutMS: 7000,
  }));
  const response = reusable.media.claimResponse(reusable.published, reusable.wireContext);
  assert.equal(response.wire.requestID, reusable.wireContext.requestID);
  assert(reusable.media.finishConsumption(response, { recoverable: true }));
  assert.equal(reusable.media.state, MailboxState.free);
  assertWiped(reusable.buffer);

  expectMailboxError(() => attachMailbox(reusable.buffer, mailboxOptions({ transportIncarnation: incarnation + 1 })));

  const invalid = begin();
  expectMailboxError(() => invalid.transport.publishTransportError(invalid.claim, {
    transportCode: 1, sgTimeoutMS: 1,
  }));
  assert.equal(invalid.transport.state, MailboxState.abandoned);

  const missingCode = begin();
  expectMailboxError(() => missingCode.transport.publishTransportError(missingCode.claim, {
    transportCode: 0,
  }));
  assert.equal(missingCode.transport.state, MailboxState.abandoned);
});

test("every nonterminal state can be hard-abandoned and never returns to FREE", () => {
  const setups = [
    value => value,
    value => { value.published = value.media.publishRequest(request()); return value; },
    value => {
      value.published = value.media.publishRequest(request());
      value.claim = value.transport.claimRequest(value.published);
      return value;
    },
    value => {
      value.published = value.media.publishRequest(request());
      value.claim = value.transport.claimRequest(value.published);
      value.bound = value.transport.bindRequest(value.claim, wire());
      value.transport.publishResult(value.bound, result(request()));
      return value;
    },
    value => {
      value.published = value.media.publishRequest(request());
      value.claim = value.transport.claimRequest(value.published);
      value.bound = value.transport.bindRequest(value.claim, wire());
      value.transport.publishResult(value.bound, result(request()));
      value.response = value.media.claimResponse(value.published, wire());
      return value;
    },
    value => {
      value.published = value.media.publishRequest(request());
      value.claim = value.transport.claimRequest(value.published);
      value.transport.publishTransportError(value.claim, { transportCode: 1 });
      return value;
    },
  ];
  const expectedStates = [
    MailboxState.free,
    MailboxState.requestReady,
    MailboxState.inFlight,
    MailboxState.responseReady,
    MailboxState.consuming,
    MailboxState.transportError,
  ];
  setups.forEach((setup, index) => {
    const value = setup(pair());
    assert.equal(value.media.state, expectedStates[index]);
    assert.equal(value.media.abandon(), true);
    assert.equal(value.media.state, MailboxState.abandoned);
    assert.equal(value.transport.abandon(), false);
    assertWiped(value.buffer);
    if (value.response) assert.equal(value.media.finishConsumption(value.response), false);
  });
});

test("abandon between response copy and publication defeats the final CAS and wipes bytes", () => {
  const value = bind();
  const staged = value.transport.stageResult(value.bound, result(value.requestInput, {
    data: Uint8Array.from({ length: 36 }, () => 0xa5),
  }));
  assert(new Uint8Array(value.buffer, MailboxLayout.bytes.data, 36).every(byte => byte === 0xa5));
  assert.equal(value.media.abandon(), true);
  assert.equal(value.transport.commitResponse(staged), false);
  assert.equal(value.transport.state, MailboxState.abandoned);
  assertWiped(value.buffer);
});

test("one IN_FLIGHT owner cannot stage two different publications", () => {
  const value = bind();
  value.transport.stageResult(value.bound, result(value.requestInput));
  expectMailboxError(() => value.transport.stageTransportError(value.bound, { transportCode: 1 }));
  assert.equal(value.transport.state, MailboxState.abandoned);
  assertWiped(value.buffer);
});

test("a committed staging token cannot be reused to erase a published response", () => {
  const value = bind();
  const staged = value.transport.stageResult(value.bound, result(value.requestInput));
  assert.equal(value.transport.commitResponse(staged), true);
  expectMailboxError(() => value.transport.commitResponse(staged));
  assert.equal(value.transport.state, MailboxState.abandoned);
  assertWiped(value.buffer);
});

test("normal seeks produce stale no-data completions at every mailbox race point", () => {
  {
    const value = pair();
    const requestInput = request();
    const published = value.media.publishRequest(requestInput);
    assert.equal(value.media.advanceReadGeneration(0), 1);
    const claim = value.transport.claimRequest(published);
    const wireContext = wire();
    const bound = value.transport.bindRequest(claim, wireContext);
    assert(value.transport.publishResult(bound, result(requestInput)));
    const response = value.media.claimResponse(published, wireContext);
    assert.equal(response.stale, true, "REQUEST_READY seek must classify the old request as stale");
    assert.equal(response.result.sense.length, 0);
    assert.equal(response.result.data.length, 0);
    assert.equal(value.media.finishConsumption(response), false);
    assert.equal(value.media.state, MailboxState.free);
    const words = new Int32Array(value.buffer, 0, MailboxLayout.controlWords);
    assert.equal(Atomics.load(words, MailboxLayout.control.cancellationGeneration) >>> 0, 0);
    assert.equal(Atomics.load(words, MailboxLayout.control.readGeneration) >>> 0, 1);
    assertWiped(value.buffer);

    const nextRequest = request({ readGeneration: 1, clientReadEpoch: 0x3132333435363738n });
    const nextPublished = value.media.publishRequest(nextRequest);
    assert(value.transport.claimRequest(nextPublished), "the preserved live generation must be reusable");
    value.media.abandon();
  }

  {
    const value = bind();
    assert.equal(value.media.advanceReadGeneration(0), 1);
    assert(value.transport.publishResult(value.bound, result(value.requestInput)),
      "an IN_FLIGHT seek must not revoke B's bounded publication ownership");
    const response = value.media.claimResponse(value.published, value.wireContext);
    assert.equal(response.stale, true);
    assert.equal(response.result.data.length, 0);
    assert.equal(value.media.finishConsumption(response), false);
    assert.equal(value.media.state, MailboxState.free);
  }

  {
    const value = bind();
    assert(value.transport.publishResult(value.bound, result(value.requestInput)));
    assert.equal(value.media.state, MailboxState.responseReady);
    assert.equal(value.media.advanceReadGeneration(0), 1);
    const response = value.media.claimResponse(value.published, value.wireContext);
    assert.equal(response.stale, true, "a seek after RESPONSE_READY must suppress its data view");
    assert.equal(response.result.data.length, 0);
    assert.equal(value.media.finishConsumption(response), false);
    assert.equal(value.media.state, MailboxState.free);
  }

  {
    const value = bind();
    assert(value.transport.publishResult(value.bound, result(value.requestInput)));
    const response = value.media.claimResponse(value.published, value.wireContext);
    const exposed = response.result.data;
    assert.equal(response.stale, false);
    assert.equal(exposed.length, 36);
    assert.equal(value.media.advanceReadGeneration(0), 1);
    assert.equal(value.media.finishConsumption(response), false,
      "the caller must discard a copy if the generation advances during CONSUMING");
    assert.equal(value.media.state, MailboxState.free);
    assert(exposed.every(byte => byte === 0), "finishing a stale copy must wipe its old SAB view");
  }
});

test("publication tokens prevent forged current-generation response substitution", () => {
  const value = bind();
  assert.equal(value.media.advanceReadGeneration(0), 1);
  assert(value.transport.publishResult(value.bound, result(value.requestInput)));
  const forged = { ...value.published, readGeneration: 1 };
  expectMailboxError(() => value.media.claimResponse(forged, value.wireContext));
  assert.equal(value.media.state, MailboxState.abandoned);
  assertWiped(value.buffer);

  const accepted = bind();
  assert.equal(accepted.media.advanceReadGeneration(0), 1);
  assert(accepted.transport.publishResult(accepted.bound, result(accepted.requestInput)));
  const response = accepted.media.claimResponse(accepted.published, accepted.wireContext);
  assert.equal(response.stale, true);
  assert.equal(response.result.data.length, 0);
  assert.equal(accepted.media.finishConsumption(response), false);
  assert.equal(accepted.media.state, MailboxState.free);
});

test("read-generation wrap, regression, and reuse fail closed", () => {
  const wrapping = pair({ readGeneration: 0xffffffff });
  wrapping.media.publishRequest(request({ readGeneration: 0xffffffff }));
  assert.equal(wrapping.media.advanceReadGeneration(0xffffffff), null);
  assert.equal(wrapping.media.state, MailboxState.abandoned);
  assertWiped(wrapping.buffer);

  const wrongExpected = pair();
  expectMailboxError(() => wrongExpected.media.advanceReadGeneration(1));
  assert.equal(wrongExpected.media.state, MailboxState.abandoned);
  assertWiped(wrongExpected.buffer);

  const reuse = bind();
  reuse.transport.publishResult(reuse.bound, result(reuse.requestInput));
  const response = reuse.media.claimResponse(reuse.published, reuse.wireContext);
  assert.equal(reuse.media.finishConsumption(response), true);
  expectMailboxError(() => reuse.media.publishRequest(request({ cancellationGeneration: 1 })));
  assert.equal(reuse.media.state, MailboxState.abandoned);
  assertWiped(reuse.buffer);
});

test("transport RESULT inputs cannot alias SharedArrayBuffer storage", () => {
  for (const makeAliased of [
    () => ({ data: new Uint8Array(new SharedArrayBuffer(36)) }),
    () => ({ sense: new Uint8Array(new SharedArrayBuffer(0)) }),
  ]) {
    const value = bind();
    const aliased = makeAliased();
    if (aliased.data) aliased.data.fill(0xa5);
    expectMailboxError(() => value.transport.publishResult(
      value.bound, result(value.requestInput, aliased),
    ));
    assert.equal(value.transport.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }
});

test("terminal wire outcomes abandon even when the caller requests recovery", () => {
  for (const outcome of [
    protocol.V1.outcomeStaleGeneration,
    protocol.V1.outcomeTransportFailed,
    protocol.V1.outcomeInternalFailed,
  ]) {
    const value = bind();
    const overrides = {
      outcome,
      data: new Uint8Array(0),
      sgTimeoutMS: outcome === protocol.V1.outcomeTransportFailed ? 7000 : 0,
    };
    assert(value.transport.publishResult(value.bound, result(value.requestInput, overrides)));
    const response = value.media.claimResponse(value.published, value.wireContext);
    assert.equal(value.media.finishConsumption(response, { recoverable: true }), false);
    assert.equal(value.media.state, MailboxState.abandoned);
    assertWiped(value.buffer);
  }
});

test("mailbox repeats the command-specific short READ(10) suppression check", () => {
  const value = bind({
    cdb: Uint8Array.of(0x28, 0, 0, 0, 0, 1, 0, 0, 1, 0),
    transferCapacity: 2048,
  });
  expectMailboxError(() => value.transport.publishResult(value.bound, result(value.requestInput, {
    residual: 1,
    data: new Uint8Array(2047),
  })));
  assert.equal(value.transport.state, MailboxState.abandoned);
  assertWiped(value.buffer);
});

test("consumer independently rejects a published partial READ(10)", () => {
  const value = bind({
    cdb: Uint8Array.of(0x28, 0, 0, 0, 0, 1, 0, 0, 1, 0),
    transferCapacity: 2048,
  });
  assert(value.transport.publishResult(value.bound, result(value.requestInput, {
    data: new Uint8Array(2048),
  })));
  const words = new Int32Array(value.buffer, 0, MailboxLayout.controlWords);
  Atomics.store(words, MailboxLayout.control.residual, 1);
  Atomics.store(words, MailboxLayout.control.dataLength, 2047);
  expectMailboxError(() => value.media.claimResponse(value.published, value.wireContext));
  assert.equal(value.media.state, MailboxState.abandoned);
  assertWiped(value.buffer);
});
