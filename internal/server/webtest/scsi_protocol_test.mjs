import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const protocol = await import(new URL("../web/scsi-protocol.js", import.meta.url));
const {
  ProtocolError,
  V1,
  V1ClientState,
  buildGetConfiguration,
  buildGetEventStatus,
  buildInquiry,
  buildManualCommand,
  buildRead10,
  buildReadCapacity10,
  buildReadDVDCopyright,
  buildTestUnitReady,
  decodeServerFrame,
  encodeExec,
  encodeHello,
} = protocol;

const fixtureText = await readFile(new URL("../../protocol/testdata/v1_frames.txt", import.meta.url), "utf8");
const golden = new Map(fixtureText.split("\n")
  .filter(line => line !== "" && !line.startsWith("#"))
  .map(line => {
    const [name, hexadecimal] = line.split(" ");
    return [name, Uint8Array.from(Buffer.from(hexadecimal, "hex"))];
  }));

const generation = Uint8Array.from({ length: 16 }, (_, index) => index + 1);

function clone(bytes) {
  return Uint8Array.from(bytes);
}

function expectProtocolError(operation) {
  assert.throws(operation, ProtocolError);
}

function serverFrame(type, body, { messageID = 0n, sessionEpoch = 9n, mediaGeneration = generation } = {}) {
  const frame = new Uint8Array(V1.headerSize + body.length);
  const view = new DataView(frame.buffer);
  frame.set(V1.magic, 0);
  view.setUint8(4, type);
  view.setUint16(6, V1.headerSize);
  view.setUint32(8, body.length);
  view.setBigUint64(16, messageID);
  view.setBigUint64(24, sessionEpoch);
  frame.set(mediaGeneration, 32);
  frame.set(body, V1.headerSize);
  return frame;
}

function readyBody(overrides = {}) {
  const body = new Uint8Array(V1.readyBodySize);
  const view = new DataView(body.buffer);
  view.setUint8(0, overrides.maxCDBLength ?? V1.maxCDBLength);
  view.setUint8(1, overrides.maxSenseLength ?? V1.maxSenseLength);
  view.setUint16(2, overrides.maxOutstanding ?? 1);
  view.setUint32(4, overrides.maxDataInBytes ?? 128 * 1024);
  view.setUint32(8, overrides.maxAggregateBytes ?? overrides.maxDataInBytes ?? 128 * 1024);
  view.setUint32(12, overrides.minTimeoutMS ?? V1.minTimeoutMS);
  view.setUint32(16, overrides.maxTimeoutMS ?? V1.maxReadTimeoutMS);
  view.setUint16(20, overrides.policyProfile ?? V1.profilePlaybackReadOnly);
  view.setUint16(22, overrides.featureFlags ?? 0);
  view.setBigUint64(24, overrides.policyRevision ?? 1n);
  return body;
}

function readyFrame(overrides = {}, header = {}) {
  return serverFrame(V1.typeReady, readyBody(overrides), header);
}

function resultFrame(overrides = {}, header = {}) {
  const requested = overrides.requestedTransferLength ?? 36;
  const residual = overrides.residual ?? 0;
  const sense = overrides.sense ?? new Uint8Array(0);
  const data = overrides.data ?? new Uint8Array(requested - Math.max(0, residual));
  const body = new Uint8Array(V1.resultPrefixSize + sense.length + data.length);
  const view = new DataView(body.buffer);
  view.setUint8(0, overrides.outcome ?? V1.outcomeIOCTLCompleted);
  view.setUint8(1, overrides.scsiStatus ?? 0);
  view.setUint8(2, overrides.maskedStatus ?? 0);
  view.setUint8(3, overrides.messageStatus ?? 0);
  view.setUint16(4, sense.length);
  view.setUint16(6, overrides.hostStatus ?? 0);
  view.setUint16(8, overrides.driverStatus ?? 0);
  view.setUint16(10, overrides.policyCode ?? 0);
  view.setInt32(12, residual);
  view.setUint32(16, overrides.durationMS ?? 2);
  view.setUint32(20, overrides.sgInfo ?? 0);
  view.setUint32(24, requested);
  view.setUint32(28, data.length);
  view.setBigUint64(32, overrides.clientReadEpoch ?? 1n);
  view.setUint16(40, overrides.transportCode ?? 0);
  view.setUint16(42, overrides.reserved42 ?? 0);
  view.setUint32(44, overrides.osErrno ?? 0);
  view.setUint32(48, overrides.sgTimeoutMS ?? V1.minTimeoutMS);
  view.setUint32(52, overrides.reserved52 ?? 0);
  body.set(sense, V1.resultPrefixSize);
  body.set(data, V1.resultPrefixSize + sense.length);
  return serverFrame(V1.typeResult, body, {
    messageID: header.messageID ?? 1n,
    sessionEpoch: header.sessionEpoch ?? 9n,
    mediaGeneration: header.mediaGeneration ?? generation,
  });
}

function eventFrame(overrides = {}, header = {}) {
  const body = new Uint8Array(V1.eventBodySize);
  const view = new DataView(body.buffer);
  view.setUint16(0, overrides.code ?? V1.eventMediaChanged);
  view.setUint16(2, overrides.reason ?? 0);
  view.setUint32(4, overrides.reserved4 ?? 0);
  view.setBigUint64(8, overrides.observedUnixMS ?? 123n);
  view.setBigUint64(16, overrides.reserved16 ?? 0n);
  return serverFrame(V1.typeEvent, body, {
    messageID: header.messageID ?? 1n,
    sessionEpoch: header.sessionEpoch ?? 9n,
    mediaGeneration: header.mediaGeneration ?? new Uint8Array(16),
  });
}

function activeState() {
  const state = new V1ClientState();
  state.start(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
  const message = state.receive(readyFrame());
  assert.equal(message.kind, "ready");
  return state;
}

test("JavaScript encoders match the Go golden HELLO and EXEC frames", () => {
  const ticket = Uint8Array.from({ length: 32 }, (_, index) => index);
  assert.deepEqual(new Uint8Array(encodeHello(ticket)), golden.get("hello"));

  const requestGeneration = Uint8Array.from(Buffer.from("00112233445566778899aabbccddeeff", "hex"));
  const encoded = encodeExec({
    messageID: 0x1112131415161718n,
    sessionEpoch: 0x0102030405060708n,
    generation: requestGeneration,
  }, {
    cdb: Uint8Array.from(Buffer.from("28000000123400000400", "hex")),
    direction: V1.directionFromDevice,
    timeoutMS: 60000,
    transferLength: 8192,
    clientReadEpoch: 0x2122232425262728n,
  });
  assert.deepEqual(new Uint8Array(encoded), golden.get("exec"));
});

test("decoder accepts Go golden READY, RESULT, and EVENT without copying payload views", () => {
  const ready = decodeServerFrame(golden.get("ready"));
  assert.equal(ready.kind, "ready");
  assert.equal(ready.sessionEpoch, 0x0102030405060708n);
  assert.equal(ready.ready.maxDataInBytes, 128 * 1024);
  assert.equal(ready.ready.policyRevision, 0x0102030405060708n);

  const resultBytes = clone(golden.get("result"));
  const result = decodeServerFrame(resultBytes);
  assert.equal(result.kind, "result");
  assert.equal(result.result.requestedTransferLength, 4);
  assert.deepEqual(Array.from(result.result.sense), [0x70, 0, 0]);
  assert.deepEqual(Array.from(result.result.data), [0xde, 0xad, 0xbe, 0xef]);
  resultBytes[resultBytes.length - 1] = 0xaa;
  assert.equal(result.result.data[result.result.data.length - 1], 0xaa);

  const event = decodeServerFrame(golden.get("event"));
  assert.equal(event.kind, "event");
  assert.equal(event.event.code, V1.eventDriveRemoved);
  assert.equal(event.event.reason, 1);
});

test("common header rejects truncation, excess, reserved bits, direction, and length mismatches", () => {
  const valid = readyFrame();
  const mutations = [
    new Uint8Array(47),
    new Uint8Array(V1.maxFrameSize + 1),
    (() => { const value = clone(valid); value[0] ^= 1; return value; })(),
    (() => { const value = clone(valid); value[4] = 0xff; return value; })(),
    (() => { const value = clone(valid); value[4] = V1.typeHello; return value; })(),
    (() => { const value = clone(valid); value[5] = 1; return value; })(),
    (() => { const value = clone(valid); new DataView(value.buffer).setUint16(6, 47); return value; })(),
    (() => { const value = clone(valid); new DataView(value.buffer).setUint32(8, V1.maxResultBodySize + 1); return value; })(),
    (() => { const value = clone(valid); value[15] = 1; return value; })(),
    (() => { const value = new Uint8Array(valid.length + 1); value.set(valid); return value; })(),
    (() => { const value = clone(valid); new DataView(value.buffer).setBigUint64(16, 1n); return value; })(),
    (() => { const value = clone(valid); new DataView(value.buffer).setBigUint64(24, 0n); return value; })(),
    (() => { const value = clone(valid); value.fill(0, 32, 48); return value; })(),
  ];
  for (const mutation of mutations) expectProtocolError(() => decodeServerFrame(mutation));

  expectProtocolError(() => decodeServerFrame(resultFrame({}, { messageID: 0n })));
  expectProtocolError(() => decodeServerFrame(resultFrame({}, { sessionEpoch: 0n })));
  expectProtocolError(() => decodeServerFrame(resultFrame({}, { mediaGeneration: new Uint8Array(16) })));
  expectProtocolError(() => decodeServerFrame(eventFrame({}, { messageID: 0n })));
  expectProtocolError(() => decodeServerFrame(eventFrame({}, { sessionEpoch: 0n })));
});

test("READY validation matches the Go v1 fixed limits and profiles", () => {
  const home = decodeServerFrame(readyFrame({
    policyProfile: V1.profileHomeControl,
    featureFlags: V1.featureTrayControl,
    maxTimeoutMS: V1.maxControlTimeoutMS,
    policyRevision: 0n,
  }));
  assert.equal(home.ready.policyProfile, V1.profileHomeControl);
  assert.equal(home.ready.policyRevision, 0n, "Go message-local validation permits revision zero");

  const invalidBodies = [
    new Uint8Array(31),
    readyBody({ maxCDBLength: 15 }),
    readyBody({ maxSenseLength: 251 }),
    readyBody({ maxOutstanding: 2 }),
    readyBody({ maxDataInBytes: 0, maxAggregateBytes: 0 }),
    readyBody({ maxDataInBytes: V1.maxDataInBytes + 1, maxAggregateBytes: V1.maxDataInBytes + 1 }),
    readyBody({ maxAggregateBytes: 1 }),
    readyBody({ minTimeoutMS: V1.minTimeoutMS + 1 }),
    readyBody({ featureFlags: 2 }),
    readyBody({ policyProfile: 9 }),
    readyBody({ featureFlags: V1.featureTrayControl }),
    readyBody({ policyProfile: V1.profileHomeControl, featureFlags: 0, maxTimeoutMS: V1.maxControlTimeoutMS }),
  ];
  for (const body of invalidBodies) {
    expectProtocolError(() => decodeServerFrame(serverFrame(V1.typeReady, body)));
  }
});

test("RESULT validation rejects malformed lengths, enums, reserved fields, and inconsistent outcome data", () => {
  const invalid = [
    serverFrame(V1.typeResult, new Uint8Array(V1.resultPrefixSize - 1), { messageID: 1n }),
    resultFrame({ reserved42: 1 }),
    resultFrame({ reserved52: 1 }),
    resultFrame({ outcome: 6 }),
    resultFrame({ policyCode: V1.maxPolicyCode + 1 }),
    resultFrame({ transportCode: V1.maxTransportCode + 1 }),
    resultFrame({ clientReadEpoch: 0n }),
    resultFrame({ requestedTransferLength: 1, data: new Uint8Array(2) }),
    resultFrame({ outcome: V1.outcomePolicyRejected, policyCode: 0, requestedTransferLength: 36, data: new Uint8Array(0), sgTimeoutMS: 0 }),
    resultFrame({ policyCode: 1 }),
    resultFrame({ osErrno: 5 }),
    resultFrame({ outcome: V1.outcomePolicyRejected, policyCode: 1, scsiStatus: 2, data: new Uint8Array(0), sgTimeoutMS: 0 }),
    resultFrame({ outcome: V1.outcomePolicyRejected, policyCode: 1, residual: 1, data: new Uint8Array(0), sgTimeoutMS: 0 }),
    resultFrame({ outcome: V1.outcomePolicyRejected, policyCode: 1, data: new Uint8Array(1), sgTimeoutMS: 0 }),
    resultFrame({ outcome: V1.outcomeInternalFailed, data: new Uint8Array(0), sgTimeoutMS: V1.minTimeoutMS }),
    resultFrame({ outcome: V1.outcomeTransportFailed, data: new Uint8Array(0), sgTimeoutMS: V1.minTimeoutMS - 1 }),
    resultFrame({ transportCode: 2 }),
    resultFrame({ sgTimeoutMS: 0 }),
    resultFrame({ scsiStatus: 2, data: new Uint8Array(36) }),
    resultFrame({ requestedTransferLength: 4, data: new Uint8Array(3) }),
  ];
  const variableMismatch = resultFrame();
  new DataView(variableMismatch.buffer).setUint32(V1.headerSize + 28, 35);
  invalid.push(variableMismatch);
  for (const frame of invalid) expectProtocolError(() => decodeServerFrame(frame));

  const shortSuppressed = decodeServerFrame(resultFrame({
    requestedTransferLength: 36, residual: 4, data: new Uint8Array(0),
  }));
  assert.equal(shortSuppressed.result.data.length, 0);
  const checkCondition = decodeServerFrame(resultFrame({
    scsiStatus: 2, sense: Uint8Array.of(0x70), data: new Uint8Array(0),
  }));
  assert.equal(checkCondition.result.sense[0], 0x70);
  const transportWithoutCode = decodeServerFrame(resultFrame({
    outcome: V1.outcomeTransportFailed, data: new Uint8Array(0), sgTimeoutMS: 0,
  }));
  assert.equal(transportWithoutCode.result.transportCode, 0, "matches current Go message-local validation");
});

test("EVENT validation rejects invalid bodies, reserved bytes, and enums", () => {
  const invalid = [
    serverFrame(V1.typeEvent, new Uint8Array(23), { messageID: 1n }),
    eventFrame({ reserved4: 1 }),
    eventFrame({ reserved16: 1n }),
    eventFrame({ code: 0 }),
    eventFrame({ code: V1.eventDriveUnresponsive + 1 }),
    eventFrame({ reason: V1.maxEventReason + 1 }),
  ];
  for (const frame of invalid) expectProtocolError(() => decodeServerFrame(frame));
});

test("client state enforces READY first, one outstanding EXEC, and exact RESULT correlation", () => {
  const state = new V1ClientState();
  expectProtocolError(() => state.start(new Uint8Array(32)));
  const hello = state.start(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
  assert.equal(hello.byteLength, 80);
  expectProtocolError(() => state.start(Uint8Array.from({ length: 32 }, () => 1)));

  const beforeReady = new V1ClientState();
  beforeReady.start(Uint8Array.from({ length: 32 }, () => 1));
  expectProtocolError(() => beforeReady.receive(resultFrame()));
  assert.equal(beforeReady.phase, "closed");

  const active = activeState();
  const execution = active.execute("inquiry");
  assert.equal(execution.messageID, 1n);
  assert.equal(execution.transferLength, 36);
  expectProtocolError(() => active.execute("tur"));
  assert.notEqual(active.pending, null, "local credit rejection must preserve the outstanding request");
  const accepted = active.receive(resultFrame());
  assert.equal(accepted.kind, "result");
  assert.equal(accepted.terminal, false);
  assert.equal(active.pending, null);
  assert.equal(active.execute("tur").messageID, 2n);
});

test("client state fails closed on wrong RESULT identifiers, generation, metadata, and timeout", () => {
  const cases = [
    state => resultFrame({}, { messageID: 2n }),
    state => resultFrame({}, { sessionEpoch: 10n }),
    state => resultFrame({}, { mediaGeneration: Uint8Array.from({ length: 16 }, () => 2) }),
    state => resultFrame({ requestedTransferLength: 35, data: new Uint8Array(35) }),
    state => resultFrame({ clientReadEpoch: 2n }),
    state => resultFrame({ sgTimeoutMS: V1.minTimeoutMS + 1 }),
  ];
  for (const makeFrame of cases) {
    const state = activeState();
    state.execute("inquiry");
    expectProtocolError(() => state.receive(makeFrame(state)));
    assert.equal(state.phase, "closed");
    assert.equal(state.pending, null);
  }

  const duplicate = activeState();
  duplicate.execute("inquiry");
  const response = resultFrame();
  duplicate.receive(response);
  expectProtocolError(() => duplicate.receive(response));
  assert.equal(duplicate.phase, "closed");
});

test("client state applies READ(10) short-transfer and terminal-result rules", () => {
  const shortRead = activeState();
  shortRead.execute("read", { lba: 7, blocks: 1 });
  const partial = resultFrame({
    requestedTransferLength: 2048,
    residual: 1,
    data: new Uint8Array(2047),
  });
  expectProtocolError(() => shortRead.receive(partial));

  const terminal = activeState();
  terminal.execute("inquiry");
  const result = terminal.receive(resultFrame({
    outcome: V1.outcomeTransportFailed,
    transportCode: 2,
    data: new Uint8Array(0),
    sgTimeoutMS: V1.minTimeoutMS,
  }));
  assert.equal(result.terminal, true);
  assert.equal(terminal.phase, "terminal-result");
  expectProtocolError(() => terminal.execute("tur"));
  const event = terminal.receive(eventFrame({ code: V1.eventMediaChanged }));
  assert.equal(event.terminal, true);
  assert.equal(terminal.phase, "terminal-event");
});

test("raw EXEC preserves browser-authored CDB bytes and per-request read epoch", () => {
  const state = activeState();
  const cdbBuffer = new SharedArrayBuffer(6);
  const cdb = new Uint8Array(cdbBuffer);
  cdb.set([0x12, 0, 0, 0, 36, 0]);
  const before = Uint8Array.from(cdb);
  const execution = state.executeCommand({
    cdb,
    direction: V1.directionFromDevice,
    timeoutMS: V1.minTimeoutMS,
    transferLength: 36,
    clientReadEpoch: 99n,
  });
  assert.deepEqual(cdb, before, "raw EXEC must not clear or rewrite caller-owned bytes");
  const frame = new Uint8Array(execution.frame);
  assert.deepEqual(frame.subarray(72, 78), before);
  assert(frame.subarray(78, 88).every(value => value === 0), "wire CDB padding must stay zero");
  assert.equal(new DataView(execution.frame).getBigUint64(64), 99n);

  const response = state.receive(resultFrame({ clientReadEpoch: 99n }));
  assert.equal(response.kind, "result");
  assert.deepEqual(cdb, before, "RESULT correlation must not modify caller-owned CDB bytes");

  const rejected = activeState();
  const invalid = Uint8Array.of(0x12, 1, 2, 3, 4, 5, 6);
  const invalidBefore = Uint8Array.from(invalid);
  expectProtocolError(() => rejected.executeCommand({
    cdb: invalid,
    direction: V1.directionFromDevice,
    timeoutMS: V1.minTimeoutMS,
    transferLength: 36,
    clientReadEpoch: 1n,
  }));
  assert.deepEqual(invalid, invalidBefore, "local rejection must leave exact CDB bytes alone");
  assert.equal(rejected.pending, null);

  const getterState = activeState();
  const getterReads = new Map();
  const getterValues = {
    cdb: Uint8Array.of(0x12, 0, 0, 0, 36, 0),
    direction: V1.directionFromDevice,
    timeoutMS: V1.minTimeoutMS,
    transferLength: 36,
    clientReadEpoch: 123n,
  };
  const getterCommand = {};
  for (const [name, value] of Object.entries(getterValues)) {
    Object.defineProperty(getterCommand, name, {
      get() {
        const count = (getterReads.get(name) ?? 0) + 1;
        getterReads.set(name, count);
        if (count > 1) throw new Error(`${name} was read more than once`);
        return value;
      },
    });
  }
  const getterExecution = getterState.executeCommand(getterCommand);
  assert.equal(getterExecution.transferLength, 36);
  assert.deepEqual(Object.fromEntries(getterReads), {
    cdb: 1,
    direction: 1,
    transferLength: 1,
    timeoutMS: 1,
    clientReadEpoch: 1,
  });

  const reentrant = activeState();
  const inner = {
    cdb: Uint8Array.of(0x12, 0, 0, 0, 36, 0),
    direction: V1.directionFromDevice,
    timeoutMS: V1.minTimeoutMS,
    transferLength: 36,
    clientReadEpoch: 8n,
  };
  const outer = { ...inner };
  Object.defineProperty(outer, "cdb", {
    get() {
      expectProtocolError(() => reentrant.executeCommand(inner));
      return inner.cdb;
    },
  });
  const outerExecution = reentrant.executeCommand(outer);
  assert.equal(outerExecution.messageID, 1n);
  assert.equal(reentrant.pending.messageID, 1n);
  assert.equal(reentrant.nextMessageID, 2n, "a getter cannot consume a hidden extra credit");
});

test("client state enforces EVENT epoch, sequence, generation, and terminal ordering", () => {
  for (const frame of [
    eventFrame({}, { messageID: 2n }),
    eventFrame({}, { sessionEpoch: 10n }),
  ]) {
    const state = activeState();
    expectProtocolError(() => state.receive(frame));
    assert.equal(state.phase, "closed");
  }

  const generationChangeDuringWarning = activeState();
  expectProtocolError(() => generationChangeDuringWarning.receive(eventFrame(
    { code: V1.eventLeaseExpiring },
    { mediaGeneration: Uint8Array.from({ length: 16 }, () => 2) },
  )));

  const warning = activeState();
  const accepted = warning.receive(eventFrame(
    { code: V1.eventLeaseExpiring },
    { mediaGeneration: generation },
  ));
  assert.equal(accepted.terminal, false);
  assert.equal(warning.phase, "active");
  assert.equal(warning.execute("tur").messageID, 1n);

  const earlyTerminal = activeState();
  earlyTerminal.execute("inquiry");
  expectProtocolError(() => earlyTerminal.receive(eventFrame()));
});

test("browser command builders emit the exact allowlisted CDBs", () => {
  assert.deepEqual(Array.from(buildTestUnitReady().cdb), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(buildInquiry().cdb), [0x12, 0, 0, 0, 36, 0]);
  assert.deepEqual(Array.from(buildGetConfiguration().cdb), [0x46, 0, 0, 0, 0, 0, 0, 0, 128, 0]);
  assert.deepEqual(Array.from(buildGetEventStatus().cdb), [0x4a, 1, 0, 0, 0x10, 0, 0, 0, 8, 0]);
  assert.deepEqual(Array.from(buildReadCapacity10().cdb), [0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(
    Array.from(buildReadDVDCopyright().cdb),
    [0xad, 0, 0, 0, 0, 0, 0, 0x01, 0, 8, 0, 0],
  );
  const read = buildRead10(0x12345678, 256);
  assert.deepEqual(Array.from(read.cdb), [0x28, 0, 0x12, 0x34, 0x56, 0x78, 0, 1, 0, 0]);
  assert.equal(read.transferLength, V1.maxDataInBytes);
  assert.deepEqual(buildManualCommand("capacity"), buildReadCapacity10());
});

test("command builders and encoders reject invalid local requests", () => {
  for (const value of [7, 8193, 8.5, NaN]) expectProtocolError(() => buildGetConfiguration(value));
  for (const value of [-1, 0x100000000, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expectProtocolError(() => buildRead10(value, 1));
  }
  for (const value of [0, 257, 1.5, NaN]) expectProtocolError(() => buildRead10(0, value));
  expectProtocolError(() => buildManualCommand("write"));

  expectProtocolError(() => encodeHello(new Uint8Array(31)));
  expectProtocolError(() => encodeHello(new Uint8Array(32)));
  const validHeader = { messageID: 1n, sessionEpoch: 1n, generation };
  const validRequest = {
    cdb: buildInquiry().cdb,
    direction: V1.directionFromDevice,
    timeoutMS: V1.minTimeoutMS,
    transferLength: 36,
    clientReadEpoch: 1n,
  };
  for (const request of [
    { ...validRequest, cdb: new Uint8Array(7) },
    { ...validRequest, direction: 2 },
    { ...validRequest, timeoutMS: V1.minTimeoutMS - 1 },
    { ...validRequest, transferLength: V1.maxDataInBytes + 1 },
    { ...validRequest, direction: V1.directionNone },
    { ...validRequest, clientReadEpoch: 0n },
  ]) expectProtocolError(() => encodeExec(validHeader, request));
  expectProtocolError(() => encodeExec({ ...validHeader, messageID: 0n }, validRequest));
  expectProtocolError(() => encodeExec({ ...validHeader, sessionEpoch: 0n }, validRequest));
  expectProtocolError(() => encodeExec({ ...validHeader, generation: new Uint8Array(16) }, validRequest));
});
