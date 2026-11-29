import assert from "node:assert/strict";
import test from "node:test";

let moduleSerial = 0;

class FakeWorkerScope extends EventTarget {
  constructor({ throwOnType = null } = {}) {
    super();
    this.location = { protocol: "http:", host: "localhost:8080" };
    this.crypto = {
      getRandomValues(value) {
        value[0] = 0xdecafbad;
        return value;
      },
    };
    this.posts = [];
    this.attempts = [];
    this.throwOnType = throwOnType;
  }

  postMessage(message, transfer = []) {
    this.attempts.push({ message, transfer });
    if (message.type === this.throwOnType) throw new Error("injected main post failure");
    this.posts.push({ message, transfer });
  }

  receive(message) {
    this.dispatchEvent(new MessageEvent("message", { data: message }));
  }
}

function fakeWebSocketClass({ throwOnConnectingClose = false, throwOnExecSend = false } = {}) {
  return class FakeWebSocket extends EventTarget {
    static instances = [];

    constructor(url, protocol) {
      super();
      this.url = url;
      this.protocol = protocol;
      this.binaryType = "";
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      this.closeAttempts = [];
      this.constructor.instances.push(this);
    }

    send(value) {
      if (this.readyState !== 1) throw new Error("socket is not open");
      if (throwOnExecSend && this.sent.length > 0) throw new Error("injected send failure");
      this.sent.push(value);
    }

    close(code, reason) {
      this.closeAttempts.push({ code, reason });
      if (this.readyState === 0 && throwOnConnectingClose) throw new Error("CONNECTING close rejected");
      this.readyState = 2;
    }

    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }

    fail() {
      this.dispatchEvent(new Event("error"));
    }

    message(data) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }

    finish(code = 1000, reason = "done", wasClean = true) {
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
    }
  };
}

class FakePort extends EventTarget {
  constructor({ throwOnType = null } = {}) {
    super();
    this.posts = [];
    this.started = false;
    this.throwOnType = throwOnType;
    this.attempts = [];
  }

  postMessage(message) {
    this.attempts.push(message);
    if (message.type === this.throwOnType) throw new Error("injected port failure");
    this.posts.push(message);
  }

  start() {
    this.started = true;
  }

  receive(message) {
    this.dispatchEvent(new MessageEvent("message", { data: message }));
  }
}

async function loadWorker(options) {
  moduleSerial += 1;
  const scope = new FakeWorkerScope({ throwOnType: options?.throwOnWorkerPostType ?? null });
  const FakeWebSocket = fakeWebSocketClass(options);
  const workerURL = new URL("../web/scsi-worker.js", import.meta.url);
  workerURL.searchParams.set("test", String(moduleSerial));
  globalThis.self = scope;
  globalThis.WebSocket = FakeWebSocket;
  const [, mailboxModule] = await Promise.all([
    import(workerURL),
    import(new URL("../web/scsi-mailbox.js", import.meta.url)),
  ]);
  return { scope, FakeWebSocket, mailboxModule };
}

function ticket(fill) {
  return Uint8Array.from({ length: 32 }, () => fill);
}

const generation = Uint8Array.from({ length: 16 }, (_, index) => index + 1);

function serverFrame(type, body, { messageID = 0n, mediaGeneration = generation } = {}) {
  const frame = new Uint8Array(48 + body.length);
  const view = new DataView(frame.buffer);
  frame.set([0x4c, 0x53, 0x57, 0x31]);
  view.setUint8(4, type);
  view.setUint16(6, 48);
  view.setUint32(8, body.length);
  view.setBigUint64(16, messageID);
  view.setBigUint64(24, 9n);
  frame.set(mediaGeneration, 32);
  frame.set(body, 48);
  return frame.buffer;
}

function readyFrame() {
  const body = new Uint8Array(32);
  const view = new DataView(body.buffer);
  view.setUint8(0, 16);
  view.setUint8(1, 252);
  view.setUint16(2, 1);
  view.setUint32(4, 128 * 1024);
  view.setUint32(8, 128 * 1024);
  view.setUint32(12, 7000);
  view.setUint32(16, 60000);
  view.setUint16(20, 1);
  view.setBigUint64(24, 1n);
  return serverFrame(0x81, body);
}

function resultFrame({ messageID = 1n, clientReadEpoch = 41n, data = new Uint8Array(36) } = {}) {
  const body = new Uint8Array(56 + data.length);
  const view = new DataView(body.buffer);
  view.setUint32(24, data.length);
  view.setUint32(28, data.length);
  view.setBigUint64(32, clientReadEpoch);
  view.setUint32(48, 7000);
  body.set(data, 56);
  return serverFrame(0x82, body, { messageID });
}

function terminalEventFrame() {
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  view.setUint16(0, 1);
  view.setUint16(2, 1);
  view.setBigUint64(8, 123n);
  return serverFrame(0x83, body, {
    messageID: 1n,
    mediaGeneration: Uint8Array.from({ length: 16 }, () => 0xa5),
  });
}

function connect(scope, FakeWebSocket, { port = null } = {}) {
  if (port !== null) scope.receive({ type: "enable-mailbox", port });
  const credentials = ticket(0x44);
  scope.receive({
    type: "connect",
    url: "ws://localhost:8080/ws/v1/drives/drive0/scsi",
    ticket: credentials.buffer,
  });
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.message(readyFrame());
  return socket;
}

function messages(scope, type) {
  return scope.posts.filter(post => post.message.type === type).map(post => post.message);
}

test("transport Worker owns HELLO and fails closed on a duplicate connect", async () => {
  const { scope, FakeWebSocket } = await loadWorker();
  assert.equal(messages(scope, "worker-ready").length, 1);

  const firstTicket = ticket(0x5a);
  scope.receive({
    type: "connect",
    url: "ws://localhost:8080/ws/v1/drives/drive0/scsi",
    ticket: firstTicket.buffer,
  });
  assert(firstTicket.every(value => value === 0), "the transferred ticket must be wiped after HELLO construction");
  assert.equal(FakeWebSocket.instances.length, 1);
  const socket = FakeWebSocket.instances[0];
  assert.equal(socket.binaryType, "arraybuffer");
  assert.equal(socket.sent.length, 0);

  socket.open();
  assert.equal(socket.sent.length, 1);
  const hello = new Uint8Array(socket.sent[0]);
  assert.deepEqual(Array.from(hello.subarray(0, 5)), [0x4c, 0x53, 0x57, 0x31, 0x01]);
  assert(hello.subarray(48).every(value => value === 0x5a));

  const duplicateTicket = ticket(0xa5);
  scope.receive({
    type: "connect",
    url: "ws://localhost:8080/ws/v1/drives/drive0/scsi",
    ticket: duplicateTicket.buffer,
  });
  assert(duplicateTicket.every(value => value === 0), "a rejected transferred ticket must be wiped");
  assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "duplicate connect" }]);
  assert.equal(messages(scope, "connection-failure").length, 1);
  assert(hello.every(value => value === 0), "closing must wipe the retained HELLO copy");

  socket.fail();
  assert.equal(messages(scope, "transport-error").length, 0, "an expected close must not report a transport error");
  socket.finish(4006, "duplicate connect", false);
  assert.equal(messages(scope, "closed").length, 1);

  const lateTicket = ticket(0x7c);
  scope.receive({
    type: "connect",
    url: "ws://localhost:8080/ws/v1/drives/drive0/scsi",
    ticket: lateTicket.buffer,
  });
  assert(lateTicket.every(value => value === 0));
  assert.equal(FakeWebSocket.instances.length, 1, "a Dedicated Worker is one-shot even after close");
});

test("CONNECTING close failure reports closure and cannot later send HELLO", async () => {
  const { scope, FakeWebSocket } = await loadWorker({ throwOnConnectingClose: true });
  const firstTicket = ticket(0x33);
  scope.receive({
    type: "connect",
    url: "ws://localhost:8080/ws/v1/drives/drive0/scsi",
    ticket: firstTicket.buffer,
  });
  const socket = FakeWebSocket.instances[0];

  scope.receive({ type: "close", code: 1000, reason: "client close" });
  assert.deepEqual(socket.closeAttempts, [{ code: 1000, reason: "client close" }]);
  assert.deepEqual(messages(scope, "closed"), [{
    type: "closed", code: 1000, reason: "client close", wasClean: false,
  }]);

  socket.open();
  socket.fail();
  assert.equal(socket.sent.length, 0, "an orphaned CONNECTING callback must not send credentials");
  assert.equal(messages(scope, "transport-error").length, 0);
});

test("manual mode remains the default WebSocket command/result path", async () => {
  const { scope, FakeWebSocket } = await loadWorker();
  const socket = connect(scope, FakeWebSocket);
  assert.equal(socket.sent.length, 1, "HELLO is the only frame before a manual command");

  scope.receive({ type: "execute", command: { name: "inquiry" } });
  assert.equal(socket.sent.length, 2);
  const exec = new Uint8Array(socket.sent[1]);
  assert.equal(exec[4], 0x02);
  assert.deepEqual(exec.subarray(72, 78), Uint8Array.of(0x12, 0, 0, 0, 36, 0));

  const data = Uint8Array.from({ length: 36 }, (_, index) => index);
  socket.message(resultFrame({ clientReadEpoch: 1n, data }));
  const resultPost = scope.posts.find(value => value.message.type === "result");
  assert(resultPost);
  assert.equal(resultPost.message.result.dataLength, 36);
  assert.deepEqual(new Uint8Array(resultPost.message.payload).subarray(104), data);
  assert.deepEqual(resultPost.transfer, [resultPost.message.payload]);
});

test("debug snapshots expose only aggregate WebSocket and SCSI counters", async () => {
  const { scope, FakeWebSocket } = await loadWorker();
  const socket = connect(scope, FakeWebSocket);
  const helloBytes = socket.sent[0].byteLength;
  scope.receive({ type: "execute", command: { name: "inquiry" } });
  const execBytes = socket.sent[1].byteLength;
  const data = Uint8Array.from({ length: 36 }, (_, index) => index);
  const result = resultFrame({ clientReadEpoch: 1n, data });
  const resultBytes = result.byteLength;
  socket.message(result);
  socket.bufferedAmount = 17;

  scope.receive({ type: "debug-snapshot" });
  const report = messages(scope, "debug-metrics").at(-1);
  assert.deepEqual(report, {
    type: "debug-metrics",
    source: "transport",
    metrics: {
      wsBytesSent: helloBytes + execBytes,
      wsBytesReceived: readyFrame().byteLength + resultBytes,
      scsiExecSent: 1,
      scsiResultsReceived: 1,
      transportErrors: 0,
      dataInBytes: data.byteLength,
      readTiming: { commands: 0, bytes: 0, roundTripMilliseconds: 0,
        refillGapMilliseconds: 0, publishMilliseconds: 0 },
      wsBufferedBytes: 17,
      sampledAtMS: report.metrics.sampledAtMS,
    },
  });
  const serialized = JSON.stringify(report);
  for (const forbidden of ["sessionEpoch", "lease", "generation", "ticket", "cookie", "pair", "cdb", "payload", "/dev/"]) {
    assert.equal(serialized.includes(forbidden), false);
  }

  socket.message("not binary");
  scope.receive({ type: "debug-snapshot" });
  assert.equal(messages(scope, "debug-metrics").at(-1).metrics.transportErrors, 1);
});

test("opt-in mailbox mode binds exact raw CDB bytes before send and publishes RESULT", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  assert.equal(port.started, true);
  const ready = port.posts.find(message => message.type === "mailbox-ready");
  assert(ready);
  assert(ready.buffer instanceof SharedArrayBuffer);
  assert.equal(ready.transportIncarnation, 0xdecafbad);
  assert.equal(ready.sessionEpoch, 9n);
  assert.deepEqual(ready.mediaGeneration, generation);
  assert.equal(ready.maxDataInBytes, 128 * 1024);
  assert.equal(ready.maxTimeoutMS, 60000);
  const mainCapability = messages(scope, "mailbox-capability")[0];
  assert(mainCapability);
  assert.equal(mainCapability.buffer, ready.buffer);
  assert.equal(mainCapability.transportIncarnation, ready.transportIncarnation);
  assert.equal(mainCapability.sessionEpoch, ready.sessionEpoch);
  assert.deepEqual(mainCapability.mediaGeneration, ready.mediaGeneration);
  assert.equal(mainCapability.maxDataInBytes, ready.maxDataInBytes);
  assert.equal(mainCapability.maxTimeoutMS, ready.maxTimeoutMS);

  const media = mailboxModule.attachMailbox(ready.buffer, {
    transportIncarnation: ready.transportIncarnation,
    sessionEpoch: ready.sessionEpoch,
    mediaGeneration: ready.mediaGeneration,
  });
  const cdb = Uint8Array.of(0x12, 0, 0, 0, 36, 0);
  const publication = media.publishRequest({
    transportIncarnation: ready.transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 41n,
    cdb,
    transferCapacity: 36,
    timeoutMS: 7000,
  });
  port.receive({ type: "mailbox-kick", publication: { ...publication } });

  assert.equal(media.state, mailboxModule.MailboxState.inFlight);
  assert.equal(socket.sent.length, 2);
  const exec = new Uint8Array(socket.sent[1]);
  const execView = new DataView(exec.buffer, exec.byteOffset, exec.byteLength);
  assert.equal(exec[4], 0x02);
  assert.equal(execView.getBigUint64(16), 1n);
  assert.equal(execView.getBigUint64(24), 9n);
  assert.equal(execView.getBigUint64(64), 41n);
  assert.deepEqual(exec.subarray(72, 78), cdb);
  assert(exec.subarray(78, 88).every(value => value === 0));
  assert.equal(new DataView(ready.buffer).getBigUint64(mailboxModule.MailboxLayout.bytes.requestID), 1n,
    "B must bind the wire request ID before WebSocket.send");

  const data = Uint8Array.from({ length: 36 }, (_, index) => 255 - index);
  const sourceFrame = resultFrame({ clientReadEpoch: 41n, data });
  socket.message(sourceFrame);
  assert.equal(media.state, mailboxModule.MailboxState.responseReady);
  assert.equal(port.posts.filter(message => message.type === "mailbox-response-ready").length, 1);
  assert(new Uint8Array(sourceFrame).every(value => value === 0),
    "mailbox mode must wipe the WebSocket frame after its bounded SAB copy");
  assert.equal(messages(scope, "result").length, 0, "mailbox mode must not also transfer payload to main");
  const wire = media.readWireContext();
  const response = media.claimResponse(publication, wire);
  assert.equal(response.stale, false);
  assert.deepEqual(response.result.data, data);
  assert.equal(media.finishConsumption(response), true);
  assert.equal(media.state, mailboxModule.MailboxState.free);

  scope.receive({ type: "debug-snapshot" });
  const debug = messages(scope, "debug-metrics").at(-1);
  assert.equal(debug.metrics.scsiExecSent, 1);
  assert.equal(debug.metrics.scsiResultsReceived, 1);
  assert.equal(debug.metrics.dataInBytes, 36);

  scope.receive({ type: "execute", command: { name: "inquiry" } });
  assert.equal(messages(scope, "command-rejected").at(-1).error,
    "manual commands are disabled in mailbox mode");
  assert.equal(socket.sent.length, 2);
});

test("READ timing separates round trips from gaps before the next request", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  const ready = port.posts.find(message => message.type === "mailbox-ready");
  const media = mailboxModule.attachMailbox(ready.buffer, ready);
  const originalPerformance = globalThis.performance;
  let nowMS = 100;
  globalThis.performance = { now: () => nowMS };
  try {
    for (let index = 0; index < 2; index++) {
      nowMS = index === 0 ? 100 : 130;
      const publication = media.publishRequest({
        transportIncarnation: ready.transportIncarnation, cancellationGeneration: 0,
        readGeneration: 0, clientReadEpoch: 41n,
        cdb: Uint8Array.of(0x28, 0, 0, 0, 0, index, 0, 0, 1, 0),
        transferCapacity: 2048, timeoutMS: 7000,
      });
      port.receive({ type: "mailbox-kick", publication });
      nowMS = index === 0 ? 110 : 142;
      socket.message(resultFrame({ messageID: BigInt(index + 1), data: new Uint8Array(2048) }));
      const response = media.claimResponse(publication, media.readWireContext());
      assert(media.finishConsumption(response));
    }
    scope.receive({ type: "debug-snapshot" });
    assert.deepEqual(messages(scope, "debug-metrics").at(-1).metrics.readTiming, {
      commands: 2, bytes: 4096, roundTripMilliseconds: 22,
      refillGapMilliseconds: 20, publishMilliseconds: 0,
    });
  } finally {
    globalThis.performance = originalPerformance;
  }
});

test("mailbox mode publishes a bound terminal local error when WebSocket.send fails", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker({ throwOnExecSend: true });
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  const ready = port.posts.find(message => message.type === "mailbox-ready");
  const media = mailboxModule.attachMailbox(ready.buffer, {
    transportIncarnation: ready.transportIncarnation,
    sessionEpoch: ready.sessionEpoch,
    mediaGeneration: ready.mediaGeneration,
  });
  const publication = media.publishRequest({
    transportIncarnation: ready.transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 55n,
    cdb: Uint8Array.of(0x12, 0, 0, 0, 36, 0),
    transferCapacity: 36,
    timeoutMS: 7000,
  });
  port.receive({ type: "mailbox-kick", publication: { ...publication } });

  assert.equal(socket.sent.length, 1, "the injected failure occurs after HELLO");
  assert.deepEqual(socket.closeAttempts, [{ code: 1011, reason: "WebSocket send failed" }]);
  assert.equal(media.state, mailboxModule.MailboxState.transportError);
  const response = media.claimResponse(publication, media.readWireContext());
  assert.equal(response.kind, "transport-error");
  assert.equal(response.wire.requestID, 1n);
  assert.equal(response.result.transportCode, 11);
  assert.equal(response.result.data.length, 0);
  assert.equal(media.finishConsumption(response), false);
  assert.equal(media.state, mailboxModule.MailboxState.abandoned);
  assert.equal(port.posts.filter(message => message.type === "mailbox-transport-error").length, 1);
  scope.receive({ type: "debug-snapshot" });
  const debug = messages(scope, "debug-metrics").at(-1);
  assert.equal(debug.metrics.scsiExecSent, 0, "a rejected send is not an EXEC sent");
  assert.equal(debug.metrics.transportErrors, 1);
});

test("terminal EVENT, socket close, and protocol failure each abandon an active mailbox", async () => {
  {
    const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
    const port = new FakePort();
    const socket = connect(scope, FakeWebSocket, { port });
    const ready = port.posts.find(message => message.type === "mailbox-ready");
    const media = mailboxModule.attachMailbox(ready.buffer, ready);
    socket.message(terminalEventFrame());
    assert.equal(media.state, mailboxModule.MailboxState.abandoned);
    assert.equal(port.posts.filter(message => message.type === "mailbox-abandoned").length, 1);
  }

  {
    const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
    const port = new FakePort();
    const socket = connect(scope, FakeWebSocket, { port });
    const ready = port.posts.find(message => message.type === "mailbox-ready");
    const media = mailboxModule.attachMailbox(ready.buffer, ready);
    socket.finish(1000, "server done", true);
    assert.equal(media.state, mailboxModule.MailboxState.abandoned);
  }

  {
    const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
    const port = new FakePort();
    const socket = connect(scope, FakeWebSocket, { port });
    const ready = port.posts.find(message => message.type === "mailbox-ready");
    const media = mailboxModule.attachMailbox(ready.buffer, ready);
    socket.message("not binary");
    assert.equal(media.state, mailboxModule.MailboxState.abandoned);
    assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "protocol failure" }]);
    assert.equal(messages(scope, "protocol-failure").length, 1);
  }

  {
    const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
    const port = new FakePort();
    const socket = connect(scope, FakeWebSocket, { port });
    const ready = port.posts.find(message => message.type === "mailbox-ready");
    const media = mailboxModule.attachMailbox(ready.buffer, ready);
    media.abandon();
    port.receive({ type: "mailbox-abandon", reason: "sector device cancelled" });
    assert.equal(media.state, mailboxModule.MailboxState.abandoned);
    assert.deepEqual(socket.closeAttempts, [{ code: 1000, reason: "mailbox abandoned" }]);
  }

  {
    const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
    const port = new FakePort();
    const socket = connect(scope, FakeWebSocket, { port });
    const ready = port.posts.find(message => message.type === "mailbox-ready");
    const media = mailboxModule.attachMailbox(ready.buffer, ready);
    socket.fail();
    assert.equal(media.state, mailboxModule.MailboxState.abandoned);
    assert.deepEqual(socket.closeAttempts, [{ code: 1011, reason: "WebSocket transport error" }]);
  }
});

test("a hard abandon racing RESULT publication closes the one-credit socket", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  const ready = port.posts.find(message => message.type === "mailbox-ready");
  const media = mailboxModule.attachMailbox(ready.buffer, ready);
  const publication = media.publishRequest({
    transportIncarnation: ready.transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 73n,
    cdb: Uint8Array.of(0x12, 0, 0, 0, 36, 0),
    transferCapacity: 36,
    timeoutMS: 7000,
  });
  port.receive({ type: "mailbox-kick", publication: { ...publication } });
  assert.equal(media.state, mailboxModule.MailboxState.inFlight);
  media.abandon();
  socket.message(resultFrame({ clientReadEpoch: 73n }));
  assert.deepEqual(socket.closeAttempts, [{ code: 1000, reason: "mailbox abandoned" }]);
  assert.equal(media.state, mailboxModule.MailboxState.abandoned);
});

test("mailbox mode wipes a malformed correlated binary frame before failing closed", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  const ready = port.posts.find(message => message.type === "mailbox-ready");
  const media = mailboxModule.attachMailbox(ready.buffer, ready);
  const publication = media.publishRequest({
    transportIncarnation: ready.transportIncarnation,
    cancellationGeneration: 0,
    readGeneration: 0,
    clientReadEpoch: 91n,
    cdb: Uint8Array.of(0x12, 0, 0, 0, 36, 0),
    transferCapacity: 36,
    timeoutMS: 7000,
  });
  port.receive({ type: "mailbox-kick", publication: { ...publication } });

  const wrongCorrelation = resultFrame({ messageID: 2n, clientReadEpoch: 91n });
  socket.message(wrongCorrelation);

  assert(new Uint8Array(wrongCorrelation).every(value => value === 0));
  assert.equal(media.state, mailboxModule.MailboxState.abandoned);
  assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "protocol failure" }]);
  assert.equal(messages(scope, "protocol-failure").length, 1);
});

test("mailbox activation cannot replace an outstanding manual credit", async () => {
  const { scope, FakeWebSocket } = await loadWorker();
  const socket = connect(scope, FakeWebSocket);
  scope.receive({ type: "execute", command: { name: "inquiry" } });
  assert.equal(socket.sent.length, 2);
  const port = new FakePort();
  scope.receive({ type: "enable-mailbox", port });
  assert.equal(port.started, false);
  assert.equal(messages(scope, "protocol-failure").length, 1);
  assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "protocol failure" }]);
});

test("failure to publish the mailbox capability abandons the pair and socket", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker();
  const port = new FakePort({ throwOnType: "mailbox-ready" });
  const socket = connect(scope, FakeWebSocket, { port });
  const attemptedReady = port.attempts.find(message => message.type === "mailbox-ready");
  assert(attemptedReady?.buffer instanceof SharedArrayBuffer);
  const words = new Int32Array(attemptedReady.buffer, 0, mailboxModule.MailboxLayout.controlWords);
  assert.equal(Atomics.load(words, mailboxModule.MailboxLayout.control.state), mailboxModule.MailboxState.abandoned);
  assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "protocol failure" }]);
  assert.equal(messages(scope, "protocol-failure").length, 1);
});

test("failure to publish the mailbox capability to main abandons Worker A and the socket", async () => {
  const { scope, FakeWebSocket, mailboxModule } = await loadWorker({
    throwOnWorkerPostType: "mailbox-capability",
  });
  const port = new FakePort();
  const socket = connect(scope, FakeWebSocket, { port });
  const attemptedCapability = scope.attempts
    .map(attempt => attempt.message)
    .find(message => message.type === "mailbox-capability");
  assert(attemptedCapability?.buffer instanceof SharedArrayBuffer);
  const words = new Int32Array(
    attemptedCapability.buffer, 0, mailboxModule.MailboxLayout.controlWords,
  );
  assert.equal(Atomics.load(words, mailboxModule.MailboxLayout.control.state),
    mailboxModule.MailboxState.abandoned);
  assert.equal(port.posts.some(message => message.type === "mailbox-ready"), false);
  assert.equal(port.posts.filter(message => message.type === "mailbox-abandoned").length, 1);
  assert.deepEqual(socket.closeAttempts, [{ code: 4006, reason: "protocol failure" }]);
  assert.equal(messages(scope, "protocol-failure").length, 1);
});
