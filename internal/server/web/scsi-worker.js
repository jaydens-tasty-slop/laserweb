"use strict";

import { ProtocolError, V1, V1ClientState } from "./scsi-protocol.js";
import { MailboxState, createMailbox } from "./scsi-mailbox.js";

const subprotocol = "laserweb.scsi.v1";
const socketPath = "/ws/v1/drives/drive0/scsi";
const maxBufferedAmount = 64 * 1024;
const transportCodeBrokerProtocol = 9;
const transportCodeWriteFailed = 11;

let socket = null;
let session = null;
let helloFrame = null;
let closeReported = false;
let closing = false;
let connectionAttempted = false;
let mailboxPort = null;
let mailbox = null;
let mailboxPending = null;
let mailboxAbandonReported = false;
let lastReadCompletion = null;
const readTiming = {
  commands: 0, bytes: 0, roundTripMilliseconds: 0,
  refillGapMilliseconds: 0, publishMilliseconds: 0,
};
const debugMetrics = {
  wsBytesSent: 0,
  wsBytesReceived: 0,
  scsiExecSent: 0,
  scsiResultsReceived: 0,
  transportErrors: 0,
  dataInBytes: 0,
};

function addDebugMetric(name, amount = 1) {
  if (!Object.hasOwn(debugMetrics, name) || !Number.isSafeInteger(amount) || amount < 0) return;
  debugMetrics[name] = Math.min(Number.MAX_SAFE_INTEGER, debugMetrics[name] + amount);
}

function postDebugMetrics() {
  const buffered = socket !== null && Number.isSafeInteger(socket.bufferedAmount) && socket.bufferedAmount >= 0
    ? socket.bufferedAmount : 0;
  post("debug-metrics", {
    source: "transport",
    metrics: { ...debugMetrics, readTiming: { ...readTiming }, wsBufferedBytes: buffered, sampledAtMS: performance.now() },
  });
}

function post(type, details = {}) {
  self.postMessage({ type, ...details });
}

function postMailbox(type, details = {}) {
  if (mailboxPort === null) return;
  try {
    mailboxPort.postMessage({ type, ...details });
  } catch (_) {
    // The SAB state remains authoritative if the diagnostic port is gone.
  }
}

function freshTransportIncarnation() {
  if (self.crypto === undefined || typeof self.crypto.getRandomValues !== "function") {
    throw new Error("secure randomness is unavailable for the mailbox incarnation");
  }
  const value = new Uint32Array(1);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    self.crypto.getRandomValues(value);
    if (value[0] !== 0) return value[0];
  }
  throw new Error("could not create a nonzero mailbox incarnation");
}

function publishMailboxTransportError(transportCode) {
  if (mailbox === null || mailboxPending === null) return false;
  const token = mailboxPending.bound ?? mailboxPending.claim;
  mailboxPending = null;
  try {
    return mailbox.publishTransportError(token, { transportCode });
  } catch (_) {
    try { mailbox.abandon(); } catch (_) { /* already terminal or corrupt */ }
    return false;
  }
}

function abandonMailbox(reason) {
  if (mailbox === null) return;
  mailboxPending = null;
  try { mailbox.abandon(); } catch (_) { /* corruption path terminalizes directly */ }
  if (!mailboxAbandonReported) {
    mailboxAbandonReported = true;
    postMailbox("mailbox-abandoned", { reason });
  }
}

function setupMailbox() {
  if (mailboxPort === null || mailbox !== null || session === null || session.phase !== "active" ||
      session.generation === null) return;
  const transportIncarnation = freshTransportIncarnation();
  mailbox = createMailbox({
    transportIncarnation,
    sessionEpoch: session.sessionEpoch,
    mediaGeneration: session.generation,
    cancellationGeneration: 0,
    readGeneration: 0,
  });
  mailboxAbandonReported = false;
  const capability = {
    buffer: mailbox.buffer,
    transportIncarnation,
    sessionEpoch: session.sessionEpoch,
    mediaGeneration: Uint8Array.from(session.generation),
    maxDataInBytes: session.ready.maxDataInBytes,
    maxTimeoutMS: session.ready.maxTimeoutMS,
  };
  // Unlike later diagnostics, losing either capability would strand one
  // participant without the direct atomic hard-abandon path. Let the READY
  // handler fail closed if main or Worker A cannot accept it.
  self.postMessage({ type: "mailbox-capability", ...capability });
  mailboxPort.postMessage({ type: "mailbox-ready", ...capability });
}

function rejectMailboxRequest(message, transportCode, closeCode, closeReason) {
  addDebugMetric("transportErrors");
  publishMailboxTransportError(transportCode);
  postMailbox("mailbox-transport-error", { error: message });
  post("transport-error", { error: message });
  closeSocket(closeCode, closeReason);
}

function handleMailboxKick(message) {
  if (mailbox === null) throw new Error("mailbox is not ready");
  if (mailboxPending !== null) throw new Error("a mailbox request is already outstanding");
  const claim = mailbox.claimRequest(message.publication);
  if (claim === null) {
    if (mailbox.state === MailboxState.abandoned) return;
    throw new Error("mailbox kick did not name a REQUEST_READY publication");
  }
  mailboxPending = { claim, bound: null };
  if (closing || socket === null || session === null || socket.readyState !== 1) {
    rejectMailboxRequest("SCSI socket is not ready", transportCodeWriteFailed, 1011, "WebSocket unavailable");
    return;
  }
  if (socket.bufferedAmount > maxBufferedAmount) {
    rejectMailboxRequest("WebSocket send queue is full", transportCodeWriteFailed, 4007, "send queue limit");
    return;
  }

  let execution;
  try {
    execution = session.executeCommand(claim.command);
    const wire = {
      requestID: execution.messageID,
      sessionEpoch: session.sessionEpoch,
      mediaGeneration: session.generation,
    };
    const bound = mailbox.bindRequest(claim, wire);
    if (bound === null) {
      abandonMailbox("mailbox abandoned before WebSocket send");
      closeSocket(1000, "mailbox abandoned");
      return;
    }
    mailboxPending = { claim, bound };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "mailbox command rejected";
    publishMailboxTransportError(transportCodeBrokerProtocol);
    protocolFailure(new ProtocolError(detail));
    return;
  }

  try {
    const sentAtMS = performance.now();
    const isRead = claim.command.cdb[0] === 0x28;
    if (isRead && lastReadCompletion?.epoch === claim.command.clientReadEpoch) {
      readTiming.refillGapMilliseconds += Math.max(0, sentAtMS - lastReadCompletion.atMS);
    }
    lastReadCompletion = null;
    mailboxPending.sentAtMS = sentAtMS;
    mailboxPending.isRead = isRead;
    socket.send(execution.frame);
    addDebugMetric("wsBytesSent", execution.frame.byteLength);
    addDebugMetric("scsiExecSent");
    postMailbox("mailbox-exec-sent", { requestID: execution.messageID });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "WebSocket send failed";
    rejectMailboxRequest(detail, transportCodeWriteFailed, 1011, "WebSocket send failed");
  }
}

function handleMailboxPortMessage(event) {
  const message = event.data;
  if (message === null || typeof message !== "object") {
    protocolFailure(new ProtocolError("unknown mailbox port message"));
    return;
  }
  if (message.type === "mailbox-abandon") {
    const reason = typeof message.reason === "string" ? message.reason.slice(0, 64) : "media worker abandon";
    abandonMailbox(reason);
    closeSocket(1000, "mailbox abandoned");
    return;
  }
  if (message.type !== "mailbox-kick") {
    protocolFailure(new ProtocolError("unknown mailbox port message"));
    return;
  }
  try {
    handleMailboxKick(message);
  } catch (error) {
    protocolFailure(error);
  }
}

function enableMailbox(message) {
  const port = message.port;
  if (mailboxPort !== null) throw new Error("mailbox mode is already active");
  if (port === null || typeof port !== "object" || typeof port.postMessage !== "function" ||
      typeof port.addEventListener !== "function") {
    throw new Error("mailbox mode requires a transferred MessagePort");
  }
  if (session !== null && session.pending !== null) {
    throw new Error("mailbox mode cannot replace an outstanding manual command");
  }
  mailboxPort = port;
  port.addEventListener("message", handleMailboxPortMessage);
  port.addEventListener("messageerror", () => {
    protocolFailure(new ProtocolError("mailbox MessagePort could not decode a message"));
  });
  if (typeof port.start === "function") port.start();
  setupMailbox();
}

function exactSocketURL(value) {
  if (typeof value !== "string") throw new Error("WebSocket URL is required");
  const scheme = self.location.protocol === "https:" ? "wss:" : self.location.protocol === "http:" ? "ws:" : "";
  const expected = `${scheme}//${self.location.host}${socketPath}`;
  if (scheme === "" || value !== expected) throw new Error("WebSocket URL is not the exact same-origin SCSI endpoint");
  return expected;
}

function clearHello() {
  if (helloFrame !== null) new Uint8Array(helloFrame).fill(0);
  helloFrame = null;
}

function clearSession() {
  clearHello();
  if (session !== null) session.close();
  session = null;
}

function reportClosed(code, reason, wasClean) {
  if (closeReported) return;
  closeReported = true;
  post("closed", { code, reason, wasClean });
}

function closeSocket(code, reason) {
  closing = true;
  clearSession();
  if (socket === null) {
    reportClosed(code, reason, code === 1000);
    return;
  }
  if (socket.readyState === 0 || socket.readyState === 1) {
    try {
      socket.close(code, reason);
      return;
    } catch (_) {
      // A CONNECTING socket may reject close in older engines. Dropping the
      // Worker remains the main thread's hard teardown path.
    }
  }
  reportClosed(code, reason, false);
  socket = null;
}

function protocolFailure(error) {
  const message = error instanceof Error ? error.message : "unknown protocol failure";
  addDebugMetric("transportErrors");
  publishMailboxTransportError(transportCodeBrokerProtocol);
  abandonMailbox("protocol failure");
  post("protocol-failure", { error: message });
  closeSocket(4006, "protocol failure");
}

function clearTransferredTicket(message) {
  if (message !== null && typeof message === "object" && message.ticket instanceof ArrayBuffer) {
    new Uint8Array(message.ticket).fill(0);
  }
}

function startConnection(message) {
  if (connectionAttempted) {
    clearTransferredTicket(message);
    abandonMailbox("duplicate connect");
    post("connection-failure", { error: "a connection is already active" });
    closeSocket(4006, "duplicate connect");
    return;
  }
  connectionAttempted = true;
  closeReported = false;
  closing = false;
  let ticket = null;
  try {
    const url = exactSocketURL(message.url);
    if (!(message.ticket instanceof ArrayBuffer)) throw new Error("ticket must be a transferred ArrayBuffer");
    ticket = new Uint8Array(message.ticket);
    session = new V1ClientState();
    helloFrame = session.start(ticket);
    ticket.fill(0);
    ticket = null;

    const connected = new WebSocket(url, subprotocol);
    connected.binaryType = "arraybuffer";
    socket = connected;
    connected.addEventListener("open", () => {
      if (socket !== connected || closing) return;
      try {
        if (connected.protocol !== subprotocol) throw new ProtocolError("server did not negotiate the required subprotocol");
        if (helloFrame === null) throw new ProtocolError("HELLO is unavailable");
        connected.send(helloFrame);
        addDebugMetric("wsBytesSent", helloFrame.byteLength);
      } catch (error) {
        protocolFailure(error);
      }
    });
    connected.addEventListener("message", event => {
      if (socket !== connected || closing) return;
      handleServerMessage(event.data);
    });
    connected.addEventListener("error", () => {
      if (socket !== connected || closing) return;
      if (mailboxPending !== null) {
        rejectMailboxRequest("WebSocket transport error", transportCodeWriteFailed, 1011, "WebSocket transport error");
        return;
      }
      if (mailboxPort !== null) {
        addDebugMetric("transportErrors");
        abandonMailbox("WebSocket transport error");
        post("transport-error");
        closeSocket(1011, "WebSocket transport error");
        return;
      }
      addDebugMetric("transportErrors");
      post("transport-error");
    });
    connected.addEventListener("close", event => {
      if (socket !== connected) return;
      publishMailboxTransportError(transportCodeWriteFailed);
      abandonMailbox("WebSocket closed");
      clearSession();
      socket = null;
      closing = false;
      reportClosed(event.code, event.reason, event.wasClean);
    });
  } catch (error) {
    addDebugMetric("transportErrors");
    if (ticket !== null) ticket.fill(0);
    clearSession();
    socket = null;
    post("connection-failure", { error: error instanceof Error ? error.message : "connection failed" });
    reportClosed(0, "connection failed", false);
  }
}

function handleServerMessage(payload) {
  const receivedAtMS = performance.now();
  const wipeMailboxPayload = mailboxPort !== null && payload instanceof ArrayBuffer;
  if (payload instanceof ArrayBuffer) addDebugMetric("wsBytesReceived", payload.byteLength);
  try {
    if (session === null) throw new ProtocolError("server message arrived without a session");
    if (!(payload instanceof ArrayBuffer)) {
      throw new ProtocolError("server messages must be binary ArrayBuffers");
    }
    const message = session.receive(payload);
    if (message.kind === "ready") {
      // READY proves the queued HELLO was consumed, so its ticket bytes can
      // now be overwritten without relying on WebSocket.send copy timing.
      clearHello();
      setupMailbox();
      post("ready", {
        sessionEpoch: message.sessionEpoch.toString(),
        maxDataInBytes: message.ready.maxDataInBytes,
        maxTimeoutMS: message.ready.maxTimeoutMS,
        policyProfile: message.ready.policyProfile,
        policyRevision: message.ready.policyRevision.toString(),
      });
      return;
    }
    if (message.kind === "event") {
      post("event", {
        messageID: message.messageID.toString(),
        code: message.event.code,
        reason: message.event.reason,
        observedUnixMS: message.event.observedUnixMS.toString(),
        terminal: message.terminal,
      });
      if (message.terminal) abandonMailbox("terminal server event");
      return;
    }

    addDebugMetric("scsiResultsReceived");
    addDebugMetric("dataInBytes", message.result.data.byteLength);

    if (mailboxPort !== null) {
      if (mailbox === null || mailboxPending === null || mailboxPending.bound === null) {
        throw new ProtocolError("RESULT arrived without a bound mailbox request");
      }
      const pending = mailboxPending;
      mailboxPending = null;
      if (!mailbox.publishResult(pending.bound, message.result)) {
        abandonMailbox("mailbox abandoned while publishing RESULT");
        closeSocket(1000, "mailbox abandoned");
      } else {
        if (pending.isRead) {
          const publishedAtMS = performance.now();
          readTiming.commands += 1;
          readTiming.bytes += message.result.data.byteLength;
          readTiming.roundTripMilliseconds += Math.max(0, receivedAtMS - pending.sentAtMS);
          readTiming.publishMilliseconds += Math.max(0, publishedAtMS - receivedAtMS);
          lastReadCompletion = { atMS: publishedAtMS, epoch: pending.claim.command.clientReadEpoch };
        }
        postMailbox("mailbox-response-ready");
      }
      return;
    }

    const result = message.result;
    const senseOffset = result.sense.byteOffset;
    const senseLength = result.sense.byteLength;
    const dataOffset = result.data.byteOffset;
    const dataLength = result.data.byteLength;
    const scalars = {
      outcome: result.outcome,
      scsiStatus: result.scsiStatus,
      maskedStatus: result.maskedStatus,
      messageStatus: result.messageStatus,
      hostStatus: result.hostStatus,
      driverStatus: result.driverStatus,
      policyCode: result.policyCode,
      residual: result.residual,
      durationMS: result.durationMS,
      sgInfo: result.sgInfo,
      requestedTransferLength: result.requestedTransferLength,
      clientReadEpoch: result.clientReadEpoch.toString(),
      transportCode: result.transportCode,
      osErrno: result.osErrno,
      sgTimeoutMS: result.sgTimeoutMS,
      senseOffset,
      senseLength,
      dataOffset,
      dataLength,
    };
    // payload is the original WebSocket message buffer. The codec returned
    // views into it, and the transfer gives sole ownership to the main thread
    // without retaining separate sense/data copies here.
    self.postMessage({
      type: "result",
      messageID: message.messageID.toString(),
      result: scalars,
      terminal: message.terminal,
      payload,
    }, [payload]);
  } catch (error) {
    protocolFailure(error);
  } finally {
    // In mailbox mode the RESULT's bounded SAB copy is the only retained
    // representation. Wipe every binary server frame, including malformed
    // or wrong-correlation frames rejected before RESULT publication.
    if (wipeMailboxPayload) new Uint8Array(payload).fill(0);
  }
}

function execute(message) {
  if (mailboxPort !== null) {
    post("command-rejected", { error: "manual commands are disabled in mailbox mode" });
    return;
  }
  if (closing || socket === null || session === null || socket.readyState !== 1) {
    post("command-rejected", { error: "SCSI socket is not ready" });
    return;
  }
  if (socket.bufferedAmount > maxBufferedAmount) {
    post("command-rejected", { error: "WebSocket send queue is full" });
    closeSocket(4007, "send queue limit");
    return;
  }
  let execution;
  try {
    const command = message.command;
    if (command === null || typeof command !== "object" || typeof command.name !== "string") {
      throw new Error("manual command description is invalid");
    }
    execution = session.execute(command.name, { lba: command.lba, blocks: command.blocks });
  } catch (error) {
    post("command-rejected", { error: error instanceof Error ? error.message : "command rejected" });
    return;
  }
  try {
    socket.send(execution.frame);
    addDebugMetric("wsBytesSent", execution.frame.byteLength);
    addDebugMetric("scsiExecSent");
    post("exec-sent", {
      messageID: execution.messageID.toString(),
      cdb: execution.cdbHex,
      transferLength: execution.transferLength,
    });
  } catch (error) {
    addDebugMetric("transportErrors");
    post("transport-error", { error: error instanceof Error ? error.message : "WebSocket send failed" });
    closeSocket(1011, "WebSocket send failed");
  }
}

self.addEventListener("message", event => {
  const message = event.data;
  if (message === null || typeof message !== "object") {
    post("command-rejected", { error: "Worker message must be an object" });
    return;
  }
  if (message.type === "connect") {
    startConnection(message);
    return;
  }
  if (message.type === "enable-mailbox") {
    try {
      enableMailbox(message);
    } catch (error) {
      protocolFailure(error);
    }
    return;
  }
  if (message.type === "execute") {
    execute(message);
    return;
  }
  if (message.type === "debug-snapshot") {
    postDebugMetrics();
    return;
  }
  if (message.type === "close") {
    connectionAttempted = true;
    abandonMailbox("client close");
    const code = Number.isInteger(message.code) ? message.code : 1000;
    const reason = typeof message.reason === "string" ? message.reason.slice(0, 64) : "client close";
    closeSocket(code, reason);
    return;
  }
  post("command-rejected", { error: "unknown Worker message type" });
});

post("worker-ready", { maxFrameSize: V1.maxFrameSize });
