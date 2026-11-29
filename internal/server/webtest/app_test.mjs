import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { MailboxState, createMailbox } from "../web/scsi-mailbox.js";
import {playbackOutputPreferences} from "../web/playback-output.js";
import { DEFAULT_IDLE_MS } from "../web/idle-screensaver.js";

let moduleSerial = 0;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function reply(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

class FakeElement {
  constructor(selector = "") {
    this.selector = selector;
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this.ownerDocument = null;
    this.parentElement = null;
    this.playerChrome = false;
    this.focusCalls = [];
    this.listeners = new Map();
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.textContent = "";
    this.value = "";
    this.title = "";
    this.dateTime = "";
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.rect = selector === "#idle-screensaver" || selector === ".video-stage"
      ? { width: 1280, height: 720 }
      : selector === "#idle-screensaver-logo"
        ? { width: 240, height: 67 }
        : { width: 0, height: 0 };
    this.width = selector === "#video" ? 720 : 0;
    this.height = selector === "#video" ? 480 : 0;
    this.context = selector === "#video" || selector === "canvas" ? new FakeCanvasContext() : null;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    this.listeners.set(type, listeners.filter(candidate => candidate !== listener));
  }

  invoke(type, event = {}) {
    const listeners = this.listeners.get(type) ?? [];
    assert.equal(listeners.length, 1, `expected one ${type} listener`);
    const dispatched = {
      target: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...event,
    };
    this.lastEvent = dispatched;
    return listeners[0](dispatched);
  }

  getContext(kind) {
    return kind === "2d" ? this.context : null;
  }

  get options() { return this.children; }

  append(child) { this.children.push(child); }

  replaceChildren(...children) { this.children = [...children]; }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }

  getAttribute(name) { return this.attributes.get(name) ?? null; }

  getBoundingClientRect() { return { ...this.rect }; }

  contains(candidate) {
    for (let current = candidate; current !== null && current !== undefined;
      current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }

  closest(selector) {
    for (let current = this; current !== null; current = current.parentElement) {
      if (selector === ".player-chrome" && current.playerChrome) return current;
    }
    return null;
  }

  focus(options = {}) {
    if (this.disabled || this.hidden || this.inert || this.isConnected === false ||
        this.ownerDocument === null) return;
    for (let current = this.parentElement; current !== null; current = current.parentElement) {
      if (current.hidden || current.inert) return;
    }
    this.focusCalls.push(options);
    this.ownerDocument.activeElement = this;
    this.ownerDocument.dispatch("focusin", { target: this });
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
}

class FakeCanvasContext {
  constructor() {
    this.clearCalls = 0;
    this.frames = [];
  }

  clearRect() { this.clearCalls += 1; }

  createImageData(width, height) {
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }

  putImageData(image) {
    this.frames.push({ pixels: Uint8ClampedArray.from(image.data), at: performance.now() });
  }

  drawImage(frame, x, y, width, height) {
    if (frame.closed) throw new Error("closed VideoFrame");
    this.frames.push({ frame, x, y, width, height, at: performance.now() });
  }
}

class FakeVideoFrame {
  constructor({
    timestamp = 0,
    duration = 41666,
    width = 1920,
    height = 1080,
    codedWidth = width,
    codedHeight = height,
    displayWidth = width,
    displayHeight = height,
  } = {}) {
    this.timestamp = timestamp;
    this.duration = duration;
    this.codedWidth = codedWidth;
    this.codedHeight = codedHeight;
    this.visibleRect = Object.freeze({ x: 0, y: 0, width, height });
    this.displayWidth = displayWidth;
    this.displayHeight = displayHeight;
    this.closed = false;
    this.closeCalls = 0;
  }

  close() {
    this.closeCalls += 1;
    this.closed = true;
  }
}

class FakeAudioSource {
  constructor(context) {
    this.context = context;
    this.buffer = null;
    this.onended = null;
    this.startedAt = null;
    this.stopped = false;
    this.disconnected = false;
  }

  connect(destination) { this.destination = destination; }
  disconnect() { this.disconnected = true; }
  start(when) { this.startedAt = when; }
  stop() { this.stopped = true; }
  finish() { if (this.onended !== null) this.onended(); }
}

class FakeAudioContext {
  static instances = [];
  static resumeBlocked = false;

  constructor() {
    this.currentTime = 10;
    this.destination = {};
    this.state = "suspended";
    this.sources = [];
    this.buffers = [];
    FakeAudioContext.instances.push(this);
  }

  async resume() { if (!FakeAudioContext.resumeBlocked) this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; }

  createGain() { return { gain: { value: 1 }, connect() {} }; }

  createBuffer(channels, sampleCount, sampleRate) {
    const planes = Array.from({ length: channels }, () => new Float32Array(sampleCount));
    const buffer = {
      channels,
      sampleCount,
      sampleRate,
      planes,
      copyToChannel(source, channel) { planes[channel].set(source); },
    };
    this.buffers.push(buffer);
    return buffer;
  }

  createBufferSource() {
    const source = new FakeAudioSource(this);
    this.sources.push(source);
    return source;
  }
}

class FakeWorker {
  static instances = [];

  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.listeners = new Map();
    this.posts = [];
    this.terminated = false;
    FakeWorker.instances.push(this);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  postMessage(message, transfer = []) {
    this.posts.push({ message, transfer });
  }

  emitMessage(message) {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: message });
  }

  terminate() { this.terminated = true; }
}

class FakeMessageChannel {
  constructor() {
    this.port1 = {};
    this.port2 = {};
  }
}

function installPage(fetchImpl, initialCSRF = "", globalOverrides = {}) {
  const selectors = [
    "#pairing", "#pair-submit", "#drive", "#drive-state", "#browser-capabilities", "#commands",
    "#connect", "#sector-smoke", "#play-dvd", "#stop-playback", "#playback-state",
    "#video", "#native-video", "#ios-video", "#cancel", "#log", "#pair-form", "#pair-code", "#lba", "#blocks",
    "#player", "#diagnostics", "#title-select", "#previous-title", "#next-title",
    "#rewind", "#fast-forward", "#fullscreen", "#playback-scrubber",
    "#playback-time-current", "#playback-time-duration", "#playback-hover-time", "#idle-screensaver",
    "#idle-screensaver-logo", "#drive-busy", "#drive-busy-copy", "#take-control",
    "#protected-disc-warning", "#protected-disc-dismiss",
    "#debug-overlay", "#software-decoder-warning", "#playback-warning",
    "#playback-warning-label", "#playback-warning-explanation",
    ".video-stage", ".player-topbar", "[data-player-controls]", ".brand",
  ];
  const elements = new Map(selectors.map(selector => [selector, new FakeElement(selector)]));
  elements.get("#drive").hidden = true;
  elements.get("#native-video").hidden = true;
  elements.get("#diagnostics").hidden = true;
  elements.get("#idle-screensaver").hidden = true;
  elements.get("#playback-hover-time").hidden = true;
  elements.get("#software-decoder-warning").hidden = true;
  elements.get("#playback-warning").hidden = true;
  elements.get("#debug-overlay").hidden = true;
  elements.get("#player").dataset.driveBusyState = "inactive";
  elements.get("#player").dataset.protectionState = "inactive";
  elements.get("#player").dataset.controlsHidden = "false";
  elements.get("#player").dataset.inputModality = "pointer";
  elements.get("#player").dataset.autoHideMs = "3000";
  const storage = new Map();
  if (initialCSRF !== "") storage.set("laserweb.csrf", initialCSRF);
  const windowListeners = new Map();
  const documentListeners = new Map();
  const consoleEntries = [];
  const fakeBody = new FakeElement("body");
  const fakeDocumentElement = new FakeElement("html");
  const fakeDocument = {
    fullscreenElement: null,
    activeElement: fakeBody,
    body: fakeBody,
    documentElement: fakeDocumentElement,
    querySelector: selector => elements.get(selector) ?? null,
    createElement: tag => new FakeElement(tag),
    addEventListener(type, listener) {
      const listeners = documentListeners.get(type) ?? [];
      listeners.push(listener);
      documentListeners.set(type, listeners);
    },
    removeEventListener(type, listener) {
      const listeners = documentListeners.get(type) ?? [];
      documentListeners.set(type, listeners.filter(candidate => candidate !== listener));
    },
    dispatch(type, event = {}) {
      const dispatched = {
        type,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...event,
      };
      for (const listener of documentListeners.get(type) ?? []) listener(dispatched);
      return dispatched;
    },
    async exitFullscreen() {
      fakeDocument.fullscreenElement = null;
      for (const listener of documentListeners.get("fullscreenchange") ?? []) listener({ type: "fullscreenchange" });
    },
  };
  elements.get("#player").requestFullscreen = async () => {
    fakeDocument.fullscreenElement = elements.get("#player");
    for (const listener of documentListeners.get("fullscreenchange") ?? []) listener({ type: "fullscreenchange" });
  };
  for (const element of [...elements.values(), fakeBody, fakeDocumentElement]) {
    element.ownerDocument = fakeDocument;
  }
  const parent = (child, container) => { elements.get(child).parentElement = elements.get(container); };
  for (const child of [
    ".video-stage", ".player-topbar", "[data-player-controls]", "#drive-busy",
    "#protected-disc-warning", "#debug-overlay",
  ]) parent(child, "#player");
  elements.get(".player-topbar").playerChrome = true;
  elements.get("[data-player-controls]").playerChrome = true;
  for (const child of [".brand", "#title-select", "#drive-state"]) parent(child, ".player-topbar");
  for (const child of [
    "#play-dvd", "#stop-playback", "#previous-title", "#next-title", "#rewind",
    "#fast-forward", "#fullscreen", "#playback-scrubber", "#playback-state",
  ]) parent(child, "[data-player-controls]");
  for (const child of ["#pair-form", "#pair-code", "#pair-submit"]) parent(child, "#pairing");
  parent("#take-control", "#drive-busy");
  parent("#drive-busy-copy", "#drive-busy");
  parent("#protected-disc-dismiss", "#protected-disc-warning");
  const saved = new Map();
  const globals = {
    document: fakeDocument,
    fetch: fetchImpl,
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    Worker: FakeWorker,
    MessageChannel: FakeMessageChannel,
    AudioContext: FakeAudioContext,
    location: { protocol: "http:", host: "127.0.0.1:18081" },
    isSecureContext: true,
    crossOriginIsolated: true,
    console: {
      ...globalThis.console,
      info(entry) { consoleEntries.push(entry); },
    },
    addEventListener(type, listener) {
      const listeners = windowListeners.get(type) ?? [];
      listeners.push(listener);
      windowListeners.set(type, listeners);
    },
    removeEventListener(type, listener) {
      const listeners = windowListeners.get(type) ?? [];
      windowListeners.set(type, listeners.filter(candidate => candidate !== listener));
    },
    ...globalOverrides,
  };
  for (const [name, value] of Object.entries(globals)) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  FakeWorker.instances = [];
  FakeAudioContext.instances = [];
  FakeAudioContext.resumeBlocked = false;
  return {
    elements,
    document: fakeDocument,
    documentListeners,
    consoleEntries,
    storage,
    windowListeners,
    restore() {
      for (const listener of windowListeners.get("pagehide") ?? []) listener({ type: "pagehide" });
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[name];
        else Object.defineProperty(globalThis, name, descriptor);
      }
    },
  };
}

function driveReply(seed = 1) {
  const generation = Buffer.from(
    Uint8Array.from({ length: 16 }, (_, index) => index + seed),
  ).toString("base64url");
  return reply({
    drives: [{ generation, vendor: "LASERWEB", model: "TEST", state: "candidate" }],
  });
}

async function loadApp() {
  moduleSerial += 1;
  await import(new URL(`../web/app.js?app-test=${moduleSerial}`, import.meta.url));
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

async function waitFor(check, message, maximumAttempts = 40) {
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

function unlockDiagnostics(page) {
  for (const key of [
    "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft",
    "ArrowRight", "ArrowLeft", "ArrowRight", "b", "a",
  ]) {
    page.document.dispatch("keydown", { key });
  }
  assert.equal(page.elements.get("#diagnostics").hidden, false);
}

function playbackFrameBinding() {
  return {
    transportIncarnation: 17,
    sessionEpoch: 23n,
    mediaGeneration: Uint8Array.from({ length: 16 }, (_, index) => index + 1),
  };
}

async function openPlaybackPage({
  audioBlocked = false,
  snapshot = {},
  releaseGate = null,
  refreshGate = null,
  startPlayback = true,
  staleCSRF = false,
  globalOverrides = {},
  configurePage = () => {},
} = {}) {
  const calls = [];
  let driveDiscoveries = 0;
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/drives") {
      driveDiscoveries += 1;
      if (driveDiscoveries > 1 && refreshGate !== null) await refreshGate.promise;
      return driveReply(driveDiscoveries);
    }
    if (staleCSRF && path === "/api/v1/session") return reply({csrf_token: "fresh-csrf"});
    if (path === "/api/v1/drives/drive0/leases") {
      if (staleCSRF && options.headers.get("X-Laserweb-CSRF") !== "fresh-csrf") return reply({code: "not_authorized"}, 403);
      return reply({ lease_id: "lease-dvd" });
    }
    if (path === "/api/v1/leases/lease-dvd/tickets") {
      return reply({ ticket: Buffer.alloc(32, 11).toString("base64url") });
    }
    if (path === "/api/v1/leases/lease-dvd" && options.method === "DELETE") {
      if (releaseGate !== null) await releaseGate.promise;
      return reply(null, 204);
    }
    throw new Error(`unexpected fetch ${path}`);
  }, "existing-csrf", globalOverrides);
  FakeAudioContext.resumeBlocked = audioBlocked;
  configurePage(page);
  await loadApp();
  let transport;
  let media;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    transport = FakeWorker.instances.find(worker => worker.options.name === "laserweb-scsi-transport");
    media = FakeWorker.instances.find(worker => worker.options.name === "laserweb-scsi-media");
    if (transport && media) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert(transport);
  assert(media);
  await nextTurn();
  assert.notEqual(page.document.activeElement, page.elements.get(".brand"),
    "automatic session setup must not focus the brand link");
  const binding = playbackFrameBinding();
  const mailbox = createMailbox(binding);
  transport.emitMessage({ type: "mailbox-capability", buffer: mailbox.buffer, ...binding });
  transport.emitMessage({
    type: "ready",
    maxDataInBytes: 128 * 1024,
    policyRevision: 1,
  });
  const arm = media.posts.find(entry => entry.message.type === "arm-dvd-playback")?.message;
  assert.deepEqual(arm, {
    type: "arm-dvd-playback", ...binding, title: 1, paused: audioBlocked,
    ...(globalOverrides.location?.search?.includes("videoDecoder=software")
      ? { videoDecoderPreference: "software" }
      : {}),
    ...(playbackOutputPreferences(globalOverrides.location?.search).bundled ? {bundledOutput: true} : {}),
  });
  if (startPlayback) {
    media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      state: audioBlocked ? "paused" : "playing",
      ...snapshot,
    }));
  }
  return { page, calls, transport, media, mailbox };
}

test("a restarted server refreshes a stale CSRF token and retries the refused lease once", async () => {
  const playback = await openPlaybackPage({staleCSRF: true});
  try {
    const leases = playback.calls.filter(call => call.path === "/api/v1/drives/drive0/leases");
    assert.equal(leases.length, 2);
    assert.equal(leases[0].options.headers.get("X-Laserweb-CSRF"), "existing-csrf");
    assert.equal(leases[1].options.headers.get("X-Laserweb-CSRF"), "fresh-csrf");
    assert.equal(playback.calls.filter(call => call.path === "/api/v1/session").length, 1);
    assert.equal(playback.page.storage.get("laserweb.csrf"), "fresh-csrf");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "decoding");
  } finally { playback.page.restore(); }
});

test("bundled playback uses native audio, resumes before data is ready and waits for native EOF", async () => {
  const sources = [];
  class Source extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() {
      super(); this.readyState = "closed"; this.writes = [];
      sources.push(this);
      queueMicrotask(() => {this.readyState = "open"; this.dispatchEvent(new Event("sourceopen"));});
    }
    addSourceBuffer() {
      const buffer = new EventTarget();
      buffer.appendBuffer = bytes => {
        this.writes.push(Uint8Array.from(bytes));
        queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
      };
      return buffer;
    }
    endOfStream() { this.readyState = "ended"; }
  }
  class MediaURL extends URL {
    static createObjectURL() { return "blob:bundled-test"; }
    static revokeObjectURL() {}
  }
  let unresolvedPlay = null;
  const playback = await openPlaybackPage({audioBlocked: true, startPlayback: false,
    globalOverrides: {ManagedMediaSource: Source, URL: MediaURL,
      location: {protocol: "http:", host: "127.0.0.1:18081", search: ""}},
    configurePage(page) {
      const v = page.elements.get("#native-video");
      Object.assign(v, {currentTime: 0, paused: true, ended: false, muted: true,
        buffered: {length: 0}, error: null, readyState: 0,
        removeAttribute() {}, load() {}, pause() {this.paused = true;},
        play() {this.paused = false; unresolvedPlay = deferred(); return unresolvedPlay.promise;}});
    },
  });
  try {
    playback.media.emitMessage({type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40});
    playback.media.emitMessage({type: "bundled-playback-probe", codec: "avc1.640029", opusAvailable: false, playbackEpoch: 1,
      audioFormat: {sampleRate: 48000, channels: 2, channelLayoutMask: 3}});
    assert.equal(playback.media.posts.find(p => p.message.type === "bundled-playback-config").message.audio, "fpcm");
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-started", state: "paused"}));
    playback.media.emitMessage({type: "bluray-stream-info", stream: blurayStreamInfo({decoderBackend: "media-source-h264"})});
    const native = playback.page.elements.get("#native-video");
    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.ok(playback.media.posts.some(p => p.message.type === "dvd-playback-resume"), "worker resumes before native play resolves");
    assert.equal(FakeAudioContext.instances[0].sources.length, 0);
    native.paused = true;
    unresolvedPlay.reject(new DOMException("A real Play gesture is required", "NotAllowedError"));
    await nextTurn();
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-state", state: "playing"}));
    assert.ok(playback.media.posts.some(p => p.message.type === "dvd-playback-pause"),
      "a rejected play queues its pause until the resume acknowledgement arrives");
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-state", state: "paused"}));
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "paused");
    assert.equal(playback.page.elements.get("#play-dvd").disabled, false);
    await playback.page.elements.get("#play-dvd").invoke("click");
    unresolvedPlay.resolve();
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-state", state: "playing"}));
    const common = {type: "bundled-video-segment", playbackEpoch: 1,
      mimeType: 'video/mp4; codecs="avc1.640029,fpcm"'};
    const init = new Uint8Array(8).fill(1), fragment = new Uint8Array(8).fill(2);
    playback.media.emitMessage({...common, initialization: true, timelineShiftSeconds: 0.03, data: init.buffer});
    playback.media.emitMessage({...common, initialization: false, data: fragment.buffer});
    await nextTurn(); await nextTurn();
    assert.equal(sources[0].writes.length, 2);
    assert.ok(init.every(b => b === 0) && fragment.every(b => b === 0));
    assert.equal(playback.media.posts.filter(p => p.message.type === "bundled-playback-credit").length, 2);
    assert.ok(playback.media.posts.filter(p => p.message.type === "bundled-playback-credit")
      .every(p => Number.isFinite(p.message.audioHeadroomSeconds)), "native headroom accompanies segment credits");
    assert.equal(native.muted, false);
    assert.equal(native.hidden, false);
    assert.equal(FakeAudioContext.instances[0].sources.length, 0);
    assert.equal(playback.page.elements.get("#fullscreen").disabled, true,
      "bundled fullscreen must wait for the native video player");
    await playback.page.elements.get("#fullscreen").invoke("click");
    assert.equal(playback.page.document.fullscreenElement, null,
      "an early request must not switch to container fullscreen");
    Object.assign(native, {readyState: 4, videoWidth: 1920, videoHeight: 1080, controls: false,
      async requestFullscreen() {
        playback.page.document.fullscreenElement = native;
        playback.page.document.dispatch("fullscreenchange");
      }});
    native.invoke("loadeddata");
    assert.equal(playback.page.elements.get("#fullscreen").disabled, false);
    await playback.page.elements.get("#fullscreen").invoke("click");
    assert.equal(playback.page.document.fullscreenElement, native,
      "bundled fullscreen must use the video rather than the player container");
    assert.equal(native.controls, true);
    await playback.page.elements.get("#fullscreen").invoke("click");
    assert.equal(native.controls, false, "leaving native fullscreen restores inline app controls");
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-complete", positionSeconds: 120}));
    await nextTurn();
    assert.equal(sources[0].readyState, "ended");
    assert.notEqual(playback.page.elements.get("#play-dvd").dataset.state, "passed");
    native.ended = true;
    native.invoke("ended");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "passed");
    playback.media.emitMessage({type: "media-worker-stopped"});
    playback.transport.emitMessage({type: "closed", code: 1000, reason: "done", wasClean: true});
    await nextTurn();
    await nextTurn();
  } finally { playback.page.restore(); }
});

test("automatic bundled negotiation falls back for source audio the muxer cannot package", async () => {
  const playback = await openPlaybackPage({startPlayback: false,
    globalOverrides: {MediaSource: {isTypeSupported: () => true}}});
  try {
    playback.media.emitMessage({type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40});
    playback.media.emitMessage({type: "bundled-playback-probe", codec: "avc1.640029", opusAvailable: true,
      playbackEpoch: 1, audioFormat: {sampleRate: 96000, channels: 2, channelLayoutMask: 3}});
    assert.equal(playback.media.posts.find(p => p.message.type === "bundled-playback-config").message.audio, "frames");
  } finally {playback.page.restore();}
});

test("native bundled seeks queue behind a pending pause and preserve the disc timestamp offset", async () => {
  class Source extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() {
      super(); this.readyState = "closed";
      queueMicrotask(() => {this.readyState = "open"; this.dispatchEvent(new Event("sourceopen"));});
    }
    addSourceBuffer() {
      const buffer = new EventTarget();
      buffer.appendBuffer = () => queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
      return buffer;
    }
  }
  class MediaURL extends URL {
    static createObjectURL() { return "blob:native-seek-test"; }
    static revokeObjectURL() {}
  }
  const playback = await openPlaybackPage({startPlayback: false,
    globalOverrides: {ManagedMediaSource: Source, URL: MediaURL,
    location: {protocol: "http:", host: "127.0.0.1:18081", search: "?videoOutput=bundled"}},
    configurePage(page) {
      Object.assign(page.elements.get("#native-video"), {currentTime: 0, paused: false, ended: false,
        buffered: {length: 1, start: () => 0, end: () => 2}, error: null, readyState: 4,
        removeAttribute() {}, load() {}, pause() {this.paused = true;},
        play() {this.paused = false; return Promise.resolve();}});
    }});
  try {
    playback.media.emitMessage({type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40});
    playback.media.emitMessage({type: "bundled-playback-probe", codec: "avc1.640029", opusAvailable: false, playbackEpoch: 1,
      audioFormat: {sampleRate: 48000, channels: 2, channelLayoutMask: 3}});
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-started"}));
    playback.media.emitMessage({type: "bundled-video-segment", playbackEpoch: 1,
      mimeType: 'video/mp4; codecs="avc1.640029,fpcm"', initialization: true,
      timelineShiftSeconds: 0.03, data: new Uint8Array(8).buffer});
    await nextTurn(); await nextTurn();
    const native = playback.page.elements.get("#native-video");
    native.currentTime = 1;
    native.invoke("seeking");
    assert.equal(playback.media.posts.some(p => p.message.type === "dvd-playback-seek"), false);
    await playback.page.elements.get("#play-dvd").invoke("click");
    native.currentTime = 45.03;
    native.invoke("seeking");
    assert.equal(playback.media.posts.some(p => p.message.type === "dvd-playback-seek"), false,
      "native seek waits for the pause acknowledgement");
    playback.media.emitMessage(playbackSnapshot({type: "dvd-playback-state", state: "paused"}));
    assert.deepEqual(playback.media.posts.find(p => p.message.type === "dvd-playback-seek").message,
      {type: "dvd-playback-seek", positionSeconds: 45});
    assert.equal(playback.page.elements.get("#play-dvd").disabled, true);
  } finally { playback.page.restore(); }
});

test("videoDecoder=software passes a bounded software-decoder preference to media", async () => {
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: {
      location: {
        protocol: "http:",
        host: "127.0.0.1:18081",
        search: "?videoDecoder=software&ignored=value",
      },
    },
  });
  try {
    const arm = playback.media.posts.find(
      entry => entry.message.type === "arm-dvd-playback",
    )?.message;
    assert.equal(arm.videoDecoderPreference, "software");
    assert(playback.page.consoleEntries.some(entry =>
      entry.includes("software video decoder forced") && entry.includes('"source":"url"')));
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    const warning = playback.page.elements.get("#software-decoder-warning");
    assert.equal(warning.hidden, false,
      "the explicit override must be visible while the software decoder initializes");
    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.match(playback.page.elements.get("#debug-overlay").textContent,
      /decoder requested=software observed=pending/);
  } finally {
    playback.page.restore();
  }
});

test("software decoder override rejects a contradictory WebCodecs report", async () => {
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: {
      location: {
        protocol: "http:",
        host: "127.0.0.1:18081",
        search: "?videoDecoder=software",
      },
    },
  });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    assert(playback.page.consoleEntries.some(entry =>
      entry.includes("Blu-ray software-decoder override was not honored")));
    assert(playback.transport.posts.some(entry => entry.message.type === "close"),
      "the page must fail closed instead of claiming WebCodecs honored the override");
  } finally {
    playback.page.restore();
  }
});

function playbackSnapshot(overrides = {}) {
  return {
    title: 1,
    titleCount: 3,
    durationSeconds: 120,
    positionSeconds: 0,
    seekable: true,
    state: "playing",
    playbackRate: 1,
    playbackEpoch: 1,
    ...overrides,
  };
}

function audioMessage({
  ptsSeconds = 4,
  sampleRate = 48000,
  sampleCount = 1536,
  channels = 1,
  playbackRate = 1,
} = {}) {
  return {
    type: "dvd-audio-frame",
    channels,
    sampleRate,
    sampleCount,
    ptsSeconds,
    durationSeconds: sampleCount / sampleRate,
    playbackRate,
    playbackEpoch: 1,
    planes: Array.from(
      { length: channels },
      (_, channel) => new Float32Array(sampleCount).fill((channel + 1) / 8).buffer,
    ),
  };
}

function videoMessage({
  ptsSeconds = 4,
  width = 2,
  height = 2,
  sampleAspectRatio = { numerator: 1, denominator: 1 },
  playbackRate = 1,
} = {}) {
  return {
    type: "dvd-video-frame",
    width,
    height,
    sampleAspectRatio,
    ptsSeconds,
    durationSeconds: 3003 / 90000,
    playbackRate,
    playbackEpoch: 1,
    rgba: new Uint8Array(width * height * 4).fill(0x7f).buffer,
  };
}

function blurayVideoMessage({
  ptsSeconds = 4,
  durationSeconds = 1 / 24,
  width = 1920,
  height = 1080,
  codedWidth = width,
  codedHeight = height + 10,
  displayWidth = width,
  displayHeight = height,
  playbackRate = 1,
  playbackEpoch = 1,
} = {}) {
  const frame = new FakeVideoFrame({
    timestamp: Math.round((600 + ptsSeconds) * 1_000_000),
    duration: Math.round(durationSeconds * 1_000_000),
    width,
    height,
    codedWidth,
    codedHeight,
    displayWidth,
    displayHeight,
  });
  return {
    type: "bluray-video-frame",
    frame,
    width,
    height,
    codedWidth,
    codedHeight,
    visibleRect: { x: 0, y: 0, width, height },
    displayWidth,
    displayHeight,
    sampleAspectRatio: { numerator: 1, denominator: 1 },
    ptsSeconds,
    durationSeconds,
    playbackRate,
    playbackEpoch,
  };
}

function blurayStreamInfo(overrides = {}) {
  return {
    kind: "clear-bluray",
    container: "bluray-m2ts",
    decoderBackend: "webcodecs-h264",
    videoCodec: "h264",
    profileSpace: 0,
    tierFlag: 0,
    profileIDC: 100,
    compatibilityByte: 0,
    compatibilityFlags: 0,
    constraintIndicatorFlags: "000000000000",
    levelIDC: 41,
    codedWidth: 1920,
    codedHeight: 1080,
    pixelFormat: "yuv420p",
    bitDepth: 8,
    scanMode: "progressive",
    displayAspectRatio: { numerator: 16, denominator: 9 },
    fieldOrder: "progressive",
    dynamicRangeType: 0,
    colorSpace: 1,
    crFlag: false,
    hdrPlusFlag: false,
    frameRateNumerator: 24,
    frameRateDenominator: 1,
    avgFrameRateNumerator: 24,
    avgFrameRateDenominator: 1,
    realFrameRateNumerator: 24,
    realFrameRateDenominator: 1,
    audioCodec: "ac3",
    audioDecoderBackend: "ffmpeg-wasm",
    audioSampleRate: 48000,
    audioChannels: 6,
    audioChannelLayout: "5.1(side)",
    audioChannelLayoutMask: 0x60f,
    audioOutputFormat: "f32-planar",
    ...overrides,
  };
}

function blurayMediaMetrics(overrides = {}) {
  return {
    videoPacketsDemuxed: 2,
    videoChunksSubmitted: 2,
    videoFramesDecoded: 2,
    videoFramesTransferred: 2,
    videoFramesWorkerDropped: 0,
    videoDecodeErrors: 0,
    videoPTSRegressions: 0,
    audioFramesDecoded: 1,
    audioSamplesDecoded: 1536 * 6,
    trickVideoFramesDropped: 0,
    streamInfo: blurayStreamInfo(),
    videoDecodeQueueSize: 0,
    videoEncodedBytesQueued: 0,
    videoFramesPending: 0,
    videoFramesOutstanding: 0,
    wasmHeapBytes: 32 * 1024 * 1024,
    retainedMediaPayloadBytes: 0,
    peaks: {
      videoDecodeQueueSize: 2,
      videoEncodedBytesQueued: 1024 * 1024,
      videoFramesPending: 1,
      videoFramesOutstanding: 2,
      wasmHeapBytes: 32 * 1024 * 1024,
      retainedMediaPayloadBytes: 0,
    },
    ...overrides,
  };
}

test("modal markup and compact controls retain their accessibility contracts", async () => {
  const [html, css] = await Promise.all([
    readFile(new URL("../web/index.html", import.meta.url), "utf8"),
    readFile(new URL("../web/app.css", import.meta.url), "utf8"),
  ]);
  assert.match(html, /id="pairing"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /id="drive-busy"[^>]*tabindex="-1"[^>]*inert/);
  assert.match(html, /id="protected-disc-warning"[^>]*tabindex="-1"[^>]*inert/);
  assert.match(html, /id="debug-overlay"[^>]*aria-hidden="true"[^>]*hidden/);
  assert.match(html, /id="software-decoder-warning"[^>]*tabindex="0"[^>]*aria-hidden="true"[^>]*hidden/);
  assert.match(html, /id="software-decoder-explanation"[^>]*role="tooltip"/);
  assert.match(html, /id="playback-warning"[^>]*tabindex="0"[^>]*aria-hidden="true"[^>]*hidden/);
  assert.match(html, /id="playback-warning-label"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="playback-warning-explanation"[^>]*role="tooltip"/);
  assert.match(css, /\.debug-overlay\s*\{[^}]*position:\s*fixed;[^}]*pointer-events:\s*none;/);
  assert.match(css, /\.empty-state-logo\s*\{[^}]*width:\s*clamp\(13rem, 30vw, 25rem\);/);
  assert.match(css, /#idle-screensaver-logo\s*\{[^}]*width:\s*clamp\(13rem, 30vw, 25rem\);/);
  assert.match(css, /@media \(max-width: 380px\)[\s\S]*?\.transport-controls\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(css, /@media \(max-width: 380px\)[\s\S]*?\.icon-button\s*\{[^}]*width:\s*2\.75rem;[^}]*height:\s*2\.75rem;/);
});

test("playback warnings poll with diagnostics closed and stop on pagehide", async () => {
  let nowMS = 0;
  const timers = new Map();
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: {
      performance: { now: () => nowMS },
      setInterval(callback, milliseconds) {
        const timer = { callback, milliseconds };
        timers.set(timer, timer);
        return timer;
      },
      clearInterval(timer) { timers.delete(timer); },
    },
  });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    const healthTimer = [...timers.values()].find(timer => timer.milliseconds === 1000);
    assert(healthTimer);
    const warning = playback.page.elements.get("#playback-warning");
    assert.equal(playback.page.elements.get("#debug-overlay").hidden, true);
    for (let second = 0; second <= 14; second++) {
      nowMS = second * 1000;
      playback.media.emitMessage({ type: "debug-metrics", source: "media", metrics: blurayMediaMetrics({
        videoPacketsDemuxed: second * 24, videoChunksSubmitted: second * 24,
        videoFramesDecoded: second * 16, videoFramesTransferred: second * 16,
        videoDecodeQueueSize: 4,
        audioFramesDecoded: second * 31, audioSamplesDecoded: second * 48000 * 6,
        buffering: { enabled: true, targetSeconds: 1, targetBytes: 8 * 1024 * 1024,
          maximumBytes: 32 * 1024 * 1024, bufferedBytes: 4 * 1024 * 1024,
          pendingBytes: 0, byteRate: 8 * 1024 * 1024, resizeEvents: [] },
        peaks: { ...blurayMediaMetrics().peaks, videoDecodeQueueSize: 4 },
      }) });
      healthTimer.callback();
    }
    assert.equal(warning.hidden, false);
    assert.equal(warning.dataset.kind, "video");
    assert.match(playback.page.elements.get("#playback-warning-label").textContent, /Video Decoder Can't Keep Up/);
    assert.equal(warning.getAttribute("aria-hidden"), "false");
    assert(playback.media.posts.some(entry => entry.message.type === "debug-snapshot"));
  } finally {
    playback.page.restore();
  }
  assert.equal(timers.size, 0, "pagehide must stop background health polling");
});

test("F3 toggles an aggregate-only debug overlay and polls both active Workers", async () => {
  const playback = await openPlaybackPage();
  try {
    const overlay = playback.page.elements.get("#debug-overlay");
    assert.equal(overlay.hidden, true);
    const opened = playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.equal(opened.defaultPrevented, true);
    assert.equal(overlay.hidden, false);
    assert.equal(overlay.getAttribute("aria-hidden"), "false");
    assert(playback.transport.posts.some(entry => entry.message.type === "debug-snapshot"));
    assert(playback.media.posts.some(entry => entry.message.type === "debug-snapshot"));

    playback.transport.emitMessage({
      type: "debug-metrics",
      source: "transport",
      metrics: {
        wsBytesSent: 8192,
        wsBytesReceived: 65536,
        scsiExecSent: 42,
        scsiResultsReceived: 41,
        transportErrors: 1,
        dataInBytes: 49152,
        wsBufferedBytes: 128,
      },
    });
    playback.media.emitMessage({
      type: "debug-metrics",
      source: "media",
      metrics: {
        videoFramesDecoded: 25,
        audioFramesDecoded: 40,
        trickVideoFramesDropped: 9,
        streamInfo: {
          container: "dvd-video",
          video: {
            codec: "mpeg2video", decoder: "ffmpeg-wasm", width: 720, height: 480,
            bitRate: 6_000_000, pixelFormat: "yuv420p",
          },
          audio: {
            codec: "ac3", decoder: "ffmpeg-wasm", channels: 6, sampleRate: 48000,
            bitRate: 448_000, outputFormat: "f32-planar",
          },
        },
      },
    });

    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.equal(overlay.hidden, true);
    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.match(overlay.textContent, /^RATE 1x FORWARD$/m);
    assert.match(overlay.textContent, /state  transport=ready app=dvd-playback/);
    assert.match(overlay.textContent, /video=MPEG-2 Video 720×480 yuv420p 6\.00 Mbps/);
    assert.match(overlay.textContent, /audio=Dolby Digital \(AC-3\) 6 ch 48\.0 kHz 448 kbps/);
    assert.match(overlay.textContent, /decode FFmpeg WASM software, single-thread/);
    assert.match(overlay.textContent, /scsi   EXEC=42 RESULT=41 errors=1/);
    assert.match(overlay.textContent, /video  decoded=25 rendered=0 dropped=9 queued=0/);
    assert.match(overlay.textContent, /audio  decoded=40 scheduled=0 queued=0/);
    for (const forbidden of ["lease-dvd", "existing-csrf", "mediaGeneration", "sessionEpoch", "ticket"]) {
      assert.equal(overlay.textContent.includes(forbidden), false);
    }

    const repeated = playback.page.document.dispatch("keydown", { key: "F3", repeat: true });
    assert.equal(repeated.defaultPrevented, true);
    assert.equal(overlay.hidden, false, "key repeat must not flicker the overlay");
  } finally {
    playback.page.restore();
  }
});

test("holding the logo on touch opens diagnostics without following the home link", async () => {
  const playback = await openPlaybackPage();
  try {
    const brand = playback.page.elements.get(".brand");
    const overlay = playback.page.elements.get("#debug-overlay");
    brand.invoke("pointerdown", {
      pointerType: "touch", pointerId: 7, isPrimary: true, button: 0,
      clientX: 20, clientY: 20,
    });
    await new Promise(resolve => setTimeout(resolve, 925));
    assert.equal(overlay.hidden, false);
    assert(playback.transport.posts.some(entry => entry.message.type === "debug-snapshot"));
    assert(playback.media.posts.some(entry => entry.message.type === "debug-snapshot"));
    brand.invoke("pointerup", { pointerId: 7 });
    brand.invoke("click");
    assert.equal(brand.lastEvent.defaultPrevented, true);
    assert.equal(brand.lastEvent.propagationStopped, true);

    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    brand.invoke("pointerdown", {
      pointerType: "touch", pointerId: 8, isPrimary: true, button: 0,
      clientX: 10, clientY: 10,
    });
    brand.invoke("pointermove", { pointerId: 8, clientX: 30, clientY: 10 });
    await new Promise(resolve => setTimeout(resolve, 925));
    assert.equal(overlay.hidden, true, "a scrolling gesture must cancel the secret hold");
    brand.invoke("click");
    assert.equal(brand.lastEvent.defaultPrevented, false);
  } finally {
    playback.page.restore();
  }
});

test("pairing owns focus, traps its bounded tab order, and restores the player", async () => {
  const page = installPage(async (path, options = {}) => {
    if (path === "/api/v1/session") return reply({ code: "not_paired" }, 401);
    if (path === "/api/v1/pair") {
      const body = JSON.parse(options.body);
      if (body.mode === "trusted-home-auto") return reply({ code: "pairing_failed" }, 403);
      return reply({ csrf_token: "paired-csrf" });
    }
    if (path === "/api/v1/drives") return driveReply();
    throw new Error(`unexpected fetch ${path}`);
  });
  try {
    await loadApp();
    await waitFor(
      () => /pairing is required/.test(page.elements.get("#log").textContent),
      "manual pairing fallback was not reached",
    );
    const pairing = page.elements.get("#pairing");
    const pairCode = page.elements.get("#pair-code");
    const pairSubmit = page.elements.get("#pair-submit");
    assert.equal(page.document.activeElement, pairCode);
    assert.equal(pairing.inert, false);
    assert.equal(pairing.getAttribute("aria-hidden"), "false");
    assert.equal(page.elements.get("#player").inert, true);
    assert.equal(page.elements.get("#drive-busy").inert, true);
    assert.equal(page.elements.get("#protected-disc-warning").inert, true);

    pairSubmit.focus();
    const forward = page.document.dispatch("keydown", { key: "Tab", target: pairSubmit });
    assert.equal(forward.defaultPrevented, true);
    assert.equal(page.document.activeElement, pairCode);
    const backward = page.document.dispatch("keydown", {
      key: "Tab", shiftKey: true, target: pairCode,
    });
    assert.equal(backward.defaultPrevented, true);
    assert.equal(page.document.activeElement, pairSubmit);

    pairCode.value = "one-use-code";
    await page.elements.get("#pair-form").invoke("submit");
    assert.equal(pairing.hidden, true);
    assert.equal(pairing.inert, true);
    assert.equal(pairing.getAttribute("aria-hidden"), "true");
    assert.equal(page.elements.get("#player").inert, false);
    assert.equal(page.document.activeElement, page.elements.get("#play-dvd"));
  } finally {
    page.restore();
  }
});

test("a stale startup resume failure cannot erase a newly paired session", async () => {
  const resume = deferred();
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/session") return resume.promise;
    if (path === "/api/v1/pair") return reply({ csrf_token: "fresh-csrf" });
    if (path === "/api/v1/drives") return driveReply();
    throw new Error(`unexpected fetch ${path}`);
  });
  try {
    await loadApp();
    unlockDiagnostics(page);
    page.elements.get("#pair-code").value = "one-use-code";
    await page.elements.get("#pair-form").invoke("submit");
    resume.reject(new Error("stale startup failure"));
    await nextTurn();

    assert.equal(page.storage.get("laserweb.csrf"), "fresh-csrf");
    assert.match(page.elements.get("#log").textContent, /paired/);
    assert.doesNotMatch(page.elements.get("#log").textContent, /pairing is required/);
    assert.equal(calls.filter(call => call.path === "/api/v1/pair").length, 1);
  } finally {
    page.restore();
  }
});

test("trusted-home mode admits an unpaired browser once and retains normal session boundaries", async () => {
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/session") return reply({ code: "not_paired" }, 401);
    if (path === "/api/v1/pair") return reply({ csrf_token: "trusted-home-csrf" });
    if (path === "/api/v1/drives") return driveReply();
    throw new Error(`unexpected fetch ${path}`);
  });
  try {
    await loadApp();
    unlockDiagnostics(page);
    await waitFor(
      () => page.elements.get("#pairing").hidden &&
        /trusted-home browser admitted/.test(page.elements.get("#log").textContent),
      "trusted-home admission did not establish a browser session",
    );
    const admission = calls.filter(call => call.path === "/api/v1/pair");
    assert.equal(admission.length, 1);
    assert.deepEqual(JSON.parse(admission[0].options.body), { mode: "trusted-home-auto" });
    assert.equal(admission[0].options.method, "POST");
    assert.equal(page.elements.get("#pairing").hidden, true);
    assert.match(page.elements.get("#log").textContent, /trusted-home browser admitted/);
  } finally {
    page.restore();
  }
});

test("a server with trusted-home admission disabled gets one probe and keeps pairing visible", async () => {
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/session") return reply({ code: "not_paired" }, 401);
    if (path === "/api/v1/pair") return reply({ code: "pairing_failed" }, 403);
    throw new Error(`unexpected fetch ${path}`);
  });
  try {
    await loadApp();
    await waitFor(
      () => /pairing is required/.test(page.elements.get("#log").textContent),
      "manual-pairing fallback was not reported",
    );
    assert.equal(calls.filter(call => call.path === "/api/v1/pair").length, 1);
    assert.equal(page.elements.get("#pairing").hidden, false);
    assert.equal(page.storage.has("laserweb.csrf"), false);
  } finally {
    page.restore();
  }
});

test("an expired stored browser session can enter trusted-home mode without a reload loop", async () => {
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/drives" && calls.filter(call => call.path === path).length === 1) {
      return reply({ code: "not_paired" }, 401);
    }
    if (path === "/api/v1/pair") return reply({ csrf_token: "replacement-csrf" });
    if (path === "/api/v1/drives") return driveReply();
    throw new Error(`unexpected fetch ${path}`);
  }, "expired-csrf");
  try {
    await loadApp();
    unlockDiagnostics(page);
    await waitFor(
      () => page.storage.get("laserweb.csrf") === "replacement-csrf",
      "expired session was not replaced",
    );
    assert.equal(calls.filter(call => call.path === "/api/v1/session").length, 0);
    assert.equal(calls.filter(call => call.path === "/api/v1/pair").length, 1);
    assert.equal(calls.filter(call => call.path === "/api/v1/drives").length, 2);
  } finally {
    page.restore();
  }
});

test("a duplicate connection request cannot release or detach the active attempt", async () => {
  const leaseReply = deferred();
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/drives") return driveReply();
    if (path === "/api/v1/drives/drive0/leases") return leaseReply.promise;
    if (path === "/api/v1/leases/lease-one/tickets") {
      return reply({ ticket: Buffer.alloc(32, 7).toString("base64url") });
    }
    if (path === "/api/v1/leases/lease-one" && options.method === "DELETE") return reply(null, 204);
    throw new Error(`unexpected fetch ${path}`);
  }, "existing-csrf");
  try {
    await loadApp();
    unlockDiagnostics(page);
    await nextTurn();
    const first = page.elements.get("#connect").invoke("click");
    await page.elements.get("#connect").invoke("click");

    assert.equal(calls.filter(call => call.path === "/api/v1/drives/drive0/leases").length, 1);
    assert.equal(calls.filter(call => call.options.method === "DELETE").length, 0);
    assert.equal(page.elements.get("#connect").disabled, true);
    assert.equal(page.elements.get("#cancel").disabled, false);

    leaseReply.resolve(reply({ lease_id: "lease-one" }));
    await first;
    assert.equal(FakeWorker.instances.length, 1);
    assert.equal(calls.filter(call => call.options.method === "DELETE").length, 0);

    for (const listener of page.windowListeners.get("pagehide") ?? []) listener();
    await nextTurn();
  } finally {
    page.restore();
  }
});

test("every coordinator failure emits the harness's canonical sector-proof marker", async () => {
  const calls = [];
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/drives") return driveReply();
    if (path === "/api/v1/drives/drive0/leases") return reply({ lease_id: "lease-proof" });
    if (path === "/api/v1/leases/lease-proof/tickets") {
      return reply({ ticket: Buffer.alloc(32, 9).toString("base64url") });
    }
    if (path === "/api/v1/leases/lease-proof" && options.method === "DELETE") return reply(null, 204);
    throw new Error(`unexpected fetch ${path}`);
  }, "existing-csrf");
  try {
    await loadApp();
    unlockDiagnostics(page);
    await nextTurn();
    await page.elements.get("#sector-smoke").invoke("click");
    assert.equal(FakeWorker.instances.length, 2);
    const transportWorker = FakeWorker.instances.find(worker => worker.options.name === "laserweb-scsi-transport");
    transportWorker.emitMessage({ type: "mailbox-capability" });

    assert.equal(page.elements.get("#sector-smoke").dataset.state, "failed");
    assert.match(page.elements.get("#log").textContent, /sector proof failed/);
    transportWorker.emitMessage({ type: "closed", code: 4006, reason: "test", wasClean: true });
    await nextTurn();
    assert.equal(calls.filter(call => call.options.method === "DELETE").length, 1);
  } finally {
    page.restore();
  }
});

test("autoplay opens DVD metadata and six-channel output shares one PTS clock", async () => {
  const playback = await openPlaybackPage();
  try {
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "decoding");
    assert.equal(playback.page.elements.get("#player").dataset.mediaState, "loaded");
    assert.equal(playback.page.elements.get("#title-select").options.length, 3);
    assert.equal(playback.page.elements.get("#title-select").value, "1");
    assert.equal(playback.page.elements.get("#playback-time-duration").textContent, "2:00");
    assert.equal(playback.calls.filter(call =>
      call.path === "/api/v1/drives/drive0/leases").length, 1,
    "a resumed paired session should autoplay without a synthetic click");
    assert.doesNotMatch(playback.page.elements.get("#log").textContent, /PLAYBACK READY/);
    assert.equal(playback.page.elements.get("#stop-playback").disabled, false);
    assert.equal(playback.page.elements.get("#software-decoder-warning").hidden, true,
      "DVD playback must never display the Blu-ray software-decoder warning");

    const audio = audioMessage({ ptsSeconds: 4, channels: 6 });
    playback.media.emitMessage(audio);
    const context = FakeAudioContext.instances[0];
    assert.equal(context.sources.length, 1);
    assert.equal(context.buffers[0].channels, 6);
    assert.equal(context.buffers[0].planes.length, 6);
    assert(Math.abs(context.sources[0].startedAt - 10.08) < 0.001);
    assert(audio.planes.every(plane => new Uint8Array(plane).every(byte => byte === 0)));
    assert.equal(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "audio"), false);

    const video = videoMessage({
      ptsSeconds: 4.032,
      width: 720,
      height: 480,
      sampleAspectRatio: { numerator: 8, denominator: 9 },
    });
    const videoSentAt = performance.now();
    playback.media.emitMessage(video);
    await new Promise(resolve => setTimeout(resolve, 130));
    const canvas = playback.page.elements.get("#video").context;
    assert.equal(canvas.frames.length, 1);
    assert(canvas.frames[0].at - videoSentAt >= 70,
      "video should use the audio-established PTS origin rather than draw immediately");
    assert(new Uint8Array(video.rgba).every(byte => byte === 0));
    assert.equal(playback.page.elements.get("#video").style.width, "960px");
    assert.equal(playback.page.elements.get("#video").style.height, "720px");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "playing");
    assert.match(playback.page.elements.get("#log").textContent, /PLAYBACK READY/);
    assert(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "video"));

    context.sources[0].finish();
    assert(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "audio"));
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-complete",
      positionSeconds: 120,
    }));
    await nextTurn();
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "passed");
    assert.match(playback.page.elements.get("#log").textContent, /PLAYBACK COMPLETE/);
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));
    assert(playback.media.posts.some(entry => entry.message.type === "cancel"));

    playback.transport.emitMessage({ type: "closed", code: 1000, reason: "done", wasClean: true });
    await nextTurn();
    assert.equal(playback.calls.filter(call => call.options.method === "DELETE").length, 1);
    assert.equal(playback.media.terminated, true);
  } finally {
    for (const listener of playback.page.windowListeners.get("pagehide") ?? []) listener();
    playback.page.restore();
  }
});

test("timeline pointer hover shows the timecode at the pointer position", async () => {
  const playback = await openPlaybackPage();
  try {
    const scrubber = playback.page.elements.get("#playback-scrubber");
    const flyover = playback.page.elements.get("#playback-hover-time");
    scrubber.rect = { left: 100, width: 400, height: 28 };

    scrubber.invoke("pointermove", { clientX: 300, pointerType: "mouse" });
    assert.equal(flyover.hidden, false);
    assert.equal(flyover.textContent, "1:00");
    assert.equal(flyover.style.left, "50.00%");
    assert.equal(flyover.getAttribute("aria-hidden"), "false");

    scrubber.invoke("pointermove", { clientX: 200, pointerType: "mouse" });
    assert.equal(flyover.textContent, "0:28",
      "hover mapping must exclude the native range thumb's end insets");
    assert.equal(flyover.style.left, "25.00%", "the flyover arrow remains under the pointer");

    scrubber.value = "28750";
    scrubber.invoke("input");
    assert.equal(flyover.textContent, "0:28",
      "click and drag synchronize the flyover from the range's actual value");

    scrubber.invoke("pointermove", { clientX: 900, pointerType: "mouse" });
    assert.equal(flyover.textContent, "2:00", "the hover timecode clamps to the title duration");
    assert.equal(flyover.style.left, "100.00%");

    scrubber.invoke("pointerleave");
    assert.equal(flyover.hidden, true);
    assert.equal(flyover.getAttribute("aria-hidden"), "true");

    scrubber.invoke("pointermove", { clientX: 200, pointerType: "touch" });
    assert.equal(flyover.hidden, true, "touch input must not leave a hover-only tooltip behind");
  } finally {
    playback.page.restore();
  }
});

test("anamorphic 16:9 video is centered inside the available stage and refits on resize", async () => {
  const playback = await openPlaybackPage();
  try {
    const video = videoMessage({
      width: 720,
      height: 480,
      sampleAspectRatio: { numerator: 32, denominator: 27 },
    });
    playback.media.emitMessage(video);
    const canvas = playback.page.elements.get("#video");
    await waitFor(() => canvas.style.width === "1280px", "video was not drawn");
    assert.equal(canvas.style.width, "1280px");
    assert.equal(canvas.style.height, "720px");

    playback.page.elements.get(".video-stage").rect = { width: 1024, height: 768 };
    for (const listener of playback.page.windowListeners.get("resize") ?? []) listener();
    assert.equal(canvas.style.width, "1024px");
    assert.equal(canvas.style.height, "576px");
  } finally {
    playback.page.restore();
  }
});

test("blocked audio autoplay still probes the disc and opens the title paused", async () => {
  const playback = await openPlaybackPage({ audioBlocked: true });
  try {
    assert.equal(playback.page.elements.get("#player").dataset.mediaState, "loaded");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "paused");
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Press Play to enable sound");
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Resume");
    assert.equal(FakeAudioContext.instances[0].state, "suspended");

    FakeAudioContext.resumeBlocked = false;
    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.equal(FakeAudioContext.instances[0].state, "running");
    assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-resume"));
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      state: "playing",
    }));
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "playing");
  } finally {
    playback.page.restore();
  }
});

test("pause suspends queued audio and resume serializes state controls", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage(audioMessage());
    const context = FakeAudioContext.instances[0];
    const source = context.sources[0];

    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.equal(source.stopped, false, "suspended audio must retain its queued samples");
    assert.equal(context.state, "suspended");
    assert.equal(playback.page.elements.get("#play-dvd").disabled, true);
    assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-pause"));

    const postsBeforeBlockedSeek = playback.media.posts.length;
    playback.page.elements.get("#fast-forward").invoke("click");
    assert.equal(playback.media.posts.length, postsBeforeBlockedSeek,
      "seek must wait for the pending pause acknowledgement");

    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      state: "paused",
      positionSeconds: 4,
    }));
    assert.equal(playback.page.elements.get("#play-dvd").disabled, false);
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Resume");

    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.equal(context.state, "running");
    assert.equal(playback.page.elements.get("#play-dvd").disabled, true);
    assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-resume"));
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      state: "playing",
      positionSeconds: 4,
    }));
    assert.equal(playback.page.elements.get("#play-dvd").disabled, false);
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Pause");
  } finally {
    playback.page.restore();
  }
});

test("resume after failed audio suspension starts a fresh schedule before counting underruns", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } } });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    context.suspend = async () => { throw new Error("audio suspension failed"); };
    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.equal(context.sources[0].stopped, true, "failed suspension must still silence the output");
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "paused" }));
    await playback.page.elements.get("#play-dvd").invoke("click");
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "playing" }));
    context.currentTime = 20;
    nowMS = 2000;
    playback.media.emitMessage(audioMessage({ ptsSeconds: 4, channels: 6 }));
    const snapshot = () => JSON.parse(playback.page.elements.get("#debug-overlay").dataset.snapshot);
    assert.equal(snapshot().counters.audioUnderruns, 0,
      "an intentionally cleared schedule is a fresh start, not starvation");
    const resumed = context.sources.at(-1);
    assert.equal(resumed.startedAt, context.currentTime + 0.08);
    resumed.finish();
    context.currentTime = resumed.startedAt + resumed.buffer.sampleCount / resumed.buffer.sampleRate + 0.01;
    nowMS += 1000;
    playback.media.emitMessage(audioMessage({ ptsSeconds: 4.032, channels: 6 }));
    assert.equal(snapshot().counters.audioUnderruns, 1,
      "actual starvation of the resumed schedule still counts");
    assert.equal(context.sources.at(-1).startedAt, context.currentTime + 0.25);
  } finally { playback.page.restore(); }
});

test("Blu-ray resume retains queued audio and its original timestamp mapping", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } } });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0.032, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    const originalSources = [...context.sources];
    context.currentTime = 10.05;
    await playback.page.elements.get("#play-dvd").invoke("click");
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "paused" }));
    assert.equal(context.state, "suspended");
    assert(originalSources.every(source => !source.stopped));
    assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-credit" &&
      entry.message.kind === "audio").length, 0, "held audio keeps its credits until it actually plays");
    nowMS = 8000;
    await playback.page.elements.get("#play-dvd").invoke("click");
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "playing" }));
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0.064, channels: 6 }));
    assert.equal(context.sources.at(-1).startedAt, originalSources[0].startedAt + 0.064,
      "resume must continue the original PTS-to-audio-clock mapping");
    assert.equal(JSON.parse(playback.page.elements.get("#debug-overlay").dataset.snapshot)
      .counters.audioUnderruns, 0);
    originalSources.forEach(source => source.finish());
    assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-credit" &&
      entry.message.kind === "audio").length, 2);
    await playback.page.elements.get("#stop-playback").invoke("click");
    assert.equal(context.sources.at(-1).stopped, true, "Stop still clears held audio");
  } finally { playback.page.restore(); }
});

test("in-flight output cannot replace the paused playback state", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage(audioMessage());
    playback.media.emitMessage(videoMessage({ ptsSeconds: 4 }));
    await playback.page.elements.get("#play-dvd").invoke("click");
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state", state: "paused", positionSeconds: 4,
    }));
    playback.media.emitMessage(audioMessage({ ptsSeconds: 4 }));
    playback.media.emitMessage(videoMessage({ ptsSeconds: 4 }));
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "paused");
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Paused");
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Resume");
    assert.equal(FakeAudioContext.instances[0].state, "suspended");
  } finally {
    playback.page.restore();
  }
});

test("double-clicking canvas or native video toggles standard fullscreen", async () => {
  const playback = await openPlaybackPage();
  try {
    const player = playback.page.elements.get("#player");
    for (const selector of ["#video", "#native-video"]) {
      const target = playback.page.elements.get(selector);
      player.invoke("dblclick", { target });
      await waitFor(() => playback.page.document.fullscreenElement === player);
      player.invoke("dblclick", { target });
      await waitFor(() => playback.page.document.fullscreenElement === null);
    }
  } finally {
    playback.page.restore();
  }
});

test("fullscreen auto-hide distinguishes retained pointer focus from keyboard focus", async () => {
  const playback = await openPlaybackPage();
  try {
    const player = playback.page.elements.get("#player");
    const fullscreen = playback.page.elements.get("#fullscreen");
    player.dataset.autoHideMs = "5";
    fullscreen.focus();

    player.invoke("pointerdown", { target: fullscreen });
    await fullscreen.invoke("click");
    await waitFor(() => player.dataset.controlsHidden === "true",
      "pointer-triggered fullscreen did not hide retained button focus");
    assert.equal(playback.page.document.activeElement, fullscreen);
    assert.equal(player.dataset.inputModality, "pointer");

    playback.page.document.dispatch("keydown", { key: " ", target: fullscreen });
    assert.equal(player.dataset.controlsHidden, "false");
    assert.equal(player.dataset.inputModality, "keyboard");
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(player.dataset.controlsHidden, "false",
      "keyboard-visible focus must not be concealed by fullscreen auto-hide");

    player.invoke("pointermove", { target: fullscreen });
    await waitFor(() => player.dataset.controlsHidden === "true",
      "pointer movement must re-enable fullscreen auto-hide after keyboard focus");
    assert.equal(playback.page.document.activeElement, fullscreen);
  } finally {
    playback.page.restore();
  }
});

test("iPhone fullscreen prepares the stream before a tap and updates controls only after native entry", async () => {
  let captures = 0;
  let requests = 0;
  let stops = 0;
  const playback = await openPlaybackPage({ configurePage(page) {
    page.document.fullscreenEnabled = false;
    const video = page.elements.get("#ios-video");
    Object.assign(video, { readyState: 0, videoWidth: 0, videoHeight: 0,
      webkitSupportsFullscreen: false, play: () => Promise.resolve(), pause() {},
      webkitEnterFullscreen() { requests++; }, webkitExitFullscreen() {},
    });
    page.elements.get("#video").captureStream = () => {
      captures++;
      return { getTracks: () => [{ requestFrame() {}, stop() { stops++; } }] };
    };
    const createElement = page.document.createElement;
    page.document.createElement = tag => {
      const element = createElement(tag);
      if (tag === "canvas") element.captureStream = page.elements.get("#video").captureStream;
      return element;
    };
  } });
  try {
    const video = playback.page.elements.get("#ios-video");
    const button = playback.page.elements.get("#fullscreen");
    playback.media.emitMessage(videoMessage());
    await waitFor(() => captures === 1, "iOS fullscreen video was not prepared during normal playback");
    assert.equal(button.disabled, true, "fullscreen must wait for the video media player");
    Object.assign(video, { readyState: 4, videoWidth: 720, videoHeight: 480, webkitSupportsFullscreen: true });
    video.invoke("loadeddata");
    assert.equal(button.disabled, false);
    await button.invoke("click");
    assert.equal(requests, 1);
    assert.equal(button.getAttribute("aria-label"), "Enter fullscreen");
    assert.equal(video.style.display, undefined, "a request must not reveal a second full-sized inline video");
    video.invoke("webkitbeginfullscreen");
    assert.equal(button.getAttribute("aria-label"), "Exit fullscreen");
    video.invoke("webkitendfullscreen");
    assert.equal(button.getAttribute("aria-label"), "Enter fullscreen");
    await playback.page.elements.get("#stop-playback").invoke("click");
    assert.equal(video.hidden, true);
    assert.equal(stops, 1);
    playback.transport.emitMessage({ type: "closed", code: 1000, reason: "test stop", wasClean: true });
    await nextTurn();
  } finally { playback.page.restore(); }
});

test("standard fullscreen takes precedence over Safari's native video API", async () => {
  let nativeCalls = 0;
  const playback = await openPlaybackPage({ configurePage(page) {
    page.elements.get("#ios-video").webkitEnterFullscreen = () => { nativeCalls++; };
    page.elements.get("#video").captureStream = () => { throw new Error("native mirror should not be needed"); };
  } });
  try {
    await playback.page.elements.get("#fullscreen").invoke("click");
    assert.equal(playback.page.document.fullscreenElement, playback.page.elements.get("#player"));
    assert.equal(nativeCalls, 0);
  } finally { playback.page.restore(); }
});

test("Safari pause really stops disc/audio output and a rapid Play waits for its acknowledgement", async () => {
  const playback = await openPlaybackPage({ configurePage(page) {
    page.document.fullscreenEnabled = false;
    const video = page.elements.get("#ios-video");
    Object.assign(video, { readyState: 4, videoWidth: 853, videoHeight: 480,
      webkitSupportsFullscreen: true, paused: true,
      play() { this.paused = false; this.invoke("play"); return Promise.resolve(); },
      pause() { this.paused = true; this.invoke("pause"); },
      webkitEnterFullscreen() { this.invoke("webkitbeginfullscreen"); }, webkitExitFullscreen() {},
    });
    const captureStream = () => ({ getTracks: () => [{ requestFrame() {}, stop() {} }] });
    page.elements.get("#video").captureStream = captureStream;
    const createElement = page.document.createElement;
    page.document.createElement = tag => {
      const element = createElement(tag);
      if (tag === "canvas") element.captureStream = captureStream;
      return element;
    };
  } });
  try {
    playback.media.emitMessage(videoMessage());
    playback.media.emitMessage(audioMessage());
    await waitFor(() => playback.page.elements.get("#fullscreen").disabled === false);
    await playback.page.elements.get("#fullscreen").invoke("click");
    const context = FakeAudioContext.instances[0];
    const video = playback.page.elements.get("#ios-video");
    video.muted = false;
    video.volume = 0.35;
    video.invoke("volumechange");
    assert.equal(context.sources[0].destination.gain.value, 0.35,
      "native volume must change the real Web Audio output");
    video.pause();
    await nextTurn();
    assert.equal(context.state, "suspended");
    assert.equal(context.sources[0].stopped, false, "native Pause freezes queued Web Audio");
    assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-pause").length, 1);
    video.play();
    await nextTurn();
    assert.equal(playback.media.posts.some(entry => entry.message.type === "dvd-playback-resume"), false);
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "paused" }));
    await nextTurn();
    assert.equal(context.state, "running");
    assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-resume").length, 1);
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "playing" }));
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Pause");
    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.equal(video.paused, true, "the page's Pause also updates the native player");
    assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-pause").length, 2,
      "the reflected native pause must not issue a duplicate worker command");
  } finally { playback.page.restore(); }
});

test("Safari Media Session seeks and title actions address the real disc timeline", async () => {
  const handlers = new Map();
  const positions = [];
  const session = { setActionHandler: (action, handler) => handlers.set(action, handler),
    setPositionState: position => positions.push(position) };
  const playback = await openPlaybackPage({
    globalOverrides: { navigator: { mediaSession: session } },
    configurePage(page) {
      page.document.fullscreenEnabled = false;
      page.elements.get("#ios-video").webkitEnterFullscreen = () => {};
      page.elements.get("#video").captureStream = () => {};
    },
  });
  try {
    assert.equal(session.playbackState, "playing");
    assert.equal(positions.at(-1).duration, 120);
    handlers.get("seekto")({ seekTime: 45 });
    assert.deepEqual(playback.media.posts.at(-1).message,
      { type: "dvd-playback-seek", positionSeconds: 45 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-reset", reason: "seek",
      playbackEpoch: 2, positionSeconds: 45 }));
    handlers.get("seekbackward")({ seekOffset: 15 });
    assert.deepEqual(playback.media.posts.at(-1).message,
      { type: "dvd-playback-seek", positionSeconds: 30 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-reset", reason: "seek",
      playbackEpoch: 3, positionSeconds: 30 }));
    handlers.get("nexttrack")({});
    assert.deepEqual(playback.media.posts.at(-1).message, { type: "dvd-playback-select-title", title: 2 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-reset", reason: "title",
      playbackEpoch: 4, title: 2 }));
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", playbackEpoch: 4,
      title: 2, playbackRate: 2 }));
    handlers.get("pause")({});
    await nextTurn();
    assert.equal(playback.media.posts.at(-1).message.type, "dvd-playback-pause",
      "native Pause must pause even during fast forward");
    handlers.get("stop")({});
    assert.equal(session.playbackState, "none");
    assert.equal(handlers.get("seekto"), null);
  } finally { playback.page.restore(); }
});

test("DVD and Blu-ray native fullscreen draw each decoded VideoFrame once and return its credit", async t => {
  for (const kind of ["dvd", "bluray"]) await t.test(kind, async () => {
    let mirror;
    let requests = 0;
    const playback = await openPlaybackPage({ startPlayback: false, configurePage(page) {
      page.document.fullscreenEnabled = false;
      const video = page.elements.get("#ios-video");
      Object.assign(video, { readyState: 4, videoWidth: 1920, videoHeight: 1080,
        webkitSupportsFullscreen: true, paused: true,
        play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; },
        webkitEnterFullscreen() { this.invoke("webkitbeginfullscreen"); }, webkitExitFullscreen() {},
      });
      const captureStream = () => ({ getTracks: () => [{ requestFrame() { requests++; }, stop() {} }] });
      page.elements.get("#video").captureStream = captureStream;
      const createElement = page.document.createElement;
      page.document.createElement = tag => {
        const element = createElement(tag);
        if (tag === "canvas") { element.captureStream = captureStream; mirror = element; }
        return element;
      };
    } });
    try {
      if (kind === "bluray") {
        playback.media.emitMessage({ type: "disc-playback-detected", kind, currentProfile: 0x40 });
        playback.media.emitMessage({ type: "bluray-classified", clear: true, cataloged: true,
          protectedOrUnsupported: false, titleCount: 3, mainTitle: 1 });
      }
      playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
      if (kind === "bluray") playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
      const frameMessage = ptsSeconds => {
        if (kind === "bluray") return blurayVideoMessage({ ptsSeconds });
        const message = videoMessage({ ptsSeconds });
        delete message.rgba;
        return { ...message, frame: new FakeVideoFrame({ width: 2, height: 2 }) };
      };
      playback.media.emitMessage(audioMessage({ ptsSeconds: 0 }));
      const first = frameMessage(0);
      playback.media.emitMessage(first);
      if (kind === "bluray") FakeAudioContext.instances[0].currentTime = 10.08;
      await waitFor(() => first.frame.closed);
      playback.page.elements.get("#ios-video").invoke("loadeddata");
      await playback.page.elements.get("#fullscreen").invoke("click");
      const inline = playback.page.elements.get("#video");
      const inlineDraws = inline.context.frames.length;
      const mirrorDraws = mirror.context.frames.length;
      const captureRequests = requests;
      const frame = frameMessage(0.05);
      playback.media.emitMessage(frame);
      if (kind === "bluray") FakeAudioContext.instances[0].currentTime = 10.13;
      await waitFor(() => frame.frame.closed);
      assert.equal(inline.context.frames.length, inlineDraws, "native playback must skip the hidden inline draw");
      assert.equal(mirror.context.frames.length, mirrorDraws + 1, "native playback must perform one render");
      assert.equal(mirror.context.frames.at(-1).frame, frame.frame, "render directly from the transferred frame");
      assert.equal(requests, captureRequests + 1, "capture once per presented frame");
      assert.equal(frame.frame.closeCalls, 1);
      assert.equal(playback.media.posts.filter(entry => entry.message.type === "dvd-playback-credit" &&
        entry.message.kind === "video").length, 2);
      playback.page.elements.get("#ios-video").invoke("webkitendfullscreen");
      assert.equal(inline.context.frames.at(-1).frame, mirror, "exit restores the native picture to the page");
    } finally { playback.page.restore(); }
  });
});

test("interleaved audio timestamps cannot move the playback timeline backwards", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage(audioMessage({ ptsSeconds: 10 }));
    assert.equal(playback.page.elements.get("#playback-scrubber").value, "10000");

    // Audio can arrive out of PTS order with video and other queued audio. The
    // UI position represents one playback epoch and must remain monotonic.
    playback.media.emitMessage(audioMessage({ ptsSeconds: 9 }));
    assert.equal(playback.page.elements.get("#playback-scrubber").value, "10000");
    assert.equal(playback.page.elements.get("#playback-time-current").textContent, "0:10");
  } finally {
    playback.page.restore();
  }
});

test("scrubbing to the exact duration completes without requiring post-seek frames", async () => {
  const playback = await openPlaybackPage();
  try {
    const scrubber = playback.page.elements.get("#playback-scrubber");
    scrubber.value = scrubber.max;
    scrubber.invoke("input");
    scrubber.invoke("change");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-seek",
      positionSeconds: 120,
    });

    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-reset",
      reason: "seek",
      playbackEpoch: 2,
      positionSeconds: 120,
    }));
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-complete",
      playbackEpoch: 2,
      positionSeconds: 120,
    }));

    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "passed");
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Playback complete");
    assert.doesNotMatch(playback.page.elements.get("#log").textContent, /missing_av_output/);
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));
    assert(playback.media.posts.some(entry => entry.message.type === "cancel"));

    playback.transport.emitMessage({
      type: "closed", code: 1000, reason: "done", wasClean: true,
    });
    await nextTurn();
  } finally {
    playback.page.restore();
  }
});

test("trick rate, scrub, and title controls serialize while only resets advance epochs", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.page.elements.get("#fast-forward").invoke("click");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-rate",
      playbackRate: 2,
    });
    assert.equal(playback.page.elements.get("#fast-forward").disabled, true);
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      playbackRate: 2,
    }));
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Fast-forwarding 2×");

    const scrubber = playback.page.elements.get("#playback-scrubber");
    scrubber.value = "45500";
    scrubber.invoke("input");
    assert.equal(playback.page.elements.get("#playback-time-current").textContent, "0:45");
    scrubber.invoke("change");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-seek",
      positionSeconds: 45.5,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-reset",
      reason: "seek",
      playbackRate: 2,
      playbackEpoch: 2,
      positionSeconds: 45.5,
    }));

    playback.page.elements.get("#next-title").invoke("click");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-select-title",
      title: 2,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-reset",
      reason: "title",
      playbackRate: 2,
      playbackEpoch: 3,
      title: 2,
      durationSeconds: 90,
      positionSeconds: 0,
    }));
    assert.equal(playback.page.elements.get("#title-select").value, "2");
    assert.equal(playback.page.elements.get("#previous-title").disabled, false);

    const titleSelect = playback.page.elements.get("#title-select");
    titleSelect.value = "3";
    titleSelect.invoke("change");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-select-title",
      title: 3,
    });

    const stale = videoMessage({ ptsSeconds: 2 });
    stale.playbackEpoch = 2;
    playback.media.emitMessage(stale);
    assert(new Uint8Array(stale.rgba).every(byte => byte === 0));
    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
  } finally {
    playback.page.restore();
  }
});

test("fast forward ramps through 2x, 4x, 8x, and 16x while Play restores normal speed", async () => {
  const playback = await openPlaybackPage({
    snapshot: { durationSeconds: 2 * 60 * 60 },
  });
  try {
    const forward = playback.page.elements.get("#fast-forward");
    const initialAudio = audioMessage({ ptsSeconds: 12 });
    playback.media.emitMessage(initialAudio);
    const context = FakeAudioContext.instances[0];
    const bufferCount = context.buffers.length;
    const sourceCount = context.sources.length;

    for (const rate of [2, 4, 8, 16]) {
      const postsBefore = playback.media.posts.length;
      forward.invoke("click");
      const rateControls = playback.media.posts.slice(postsBefore)
        .filter(entry => entry.message.type === "dvd-playback-rate");
      assert.deepEqual(rateControls.map(entry => entry.message.playbackRate), [rate]);
      assert.equal(playback.media.posts.slice(postsBefore)
        .some(entry => entry.message.type === "dvd-playback-seek"), false);
      playback.media.emitMessage(playbackSnapshot({
        type: "dvd-playback-state",
        durationSeconds: 2 * 60 * 60,
        positionSeconds: 12,
        playbackRate: rate,
      }));
    }
    assert.equal(forward.disabled, true);
    const postsAtMaximum = playback.media.posts.length;
    forward.invoke("click");
    assert.equal(playback.media.posts.length, postsAtMaximum,
      "a forced click cannot exceed the 16x rate bound");
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Fast-forwarding 16×");
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"),
      "Play at normal speed");

    const mutedAudio = audioMessage({ ptsSeconds: 13, playbackRate: 16 });
    playback.media.emitMessage(mutedAudio);
    assert(mutedAudio.planes.every(plane =>
      new Uint8Array(plane).every(byte => byte === 0)), "trick-play audio must be wiped");
    assert.equal(context.buffers.length, bufferCount,
      "muted trick-play audio must not allocate Web Audio buffers");
    assert.equal(context.sources.length, sourceCount,
      "muted trick-play audio must not create Web Audio sources");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-credit",
      kind: "audio",
      count: 1,
      playbackEpoch: 1,
    });

    const postsBeforePlay = playback.media.posts.length;
    await playback.page.elements.get("#play-dvd").invoke("click");
    assert.deepEqual(playback.media.posts.slice(postsBeforePlay)
      .filter(entry => entry.message.type === "dvd-playback-rate")
      .map(entry => entry.message.playbackRate), [1]);
    assert.equal(playback.media.posts.slice(postsBeforePlay)
      .some(entry => entry.message.type === "dvd-playback-pause"), false);
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      durationSeconds: 2 * 60 * 60,
      positionSeconds: 13,
      playbackRate: 1,
    }));
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Playing clear DVD");
    assert.equal(playback.page.elements.get("#play-dvd").getAttribute("aria-label"), "Pause");
  } finally {
    playback.page.restore();
  }
});

test("a long-title scrub is absolute and cannot snap back to preroll", async () => {
  const playback = await openPlaybackPage({
    snapshot: { durationSeconds: 2 * 60 * 60 },
  });
  try {
    const scrubber = playback.page.elements.get("#playback-scrubber");
    playback.media.emitMessage(audioMessage({ ptsSeconds: 72 }));

    scrubber.value = "3723456";
    scrubber.invoke("input");
    scrubber.invoke("change");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-seek",
      positionSeconds: 3723.456,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-reset",
      reason: "seek",
      durationSeconds: 2 * 60 * 60,
      playbackEpoch: 2,
      positionSeconds: 3723.456,
    }));

    const staleAudio = audioMessage({ ptsSeconds: 72.5 });
    staleAudio.playbackEpoch = 1;
    playback.media.emitMessage(staleAudio);
    assert(staleAudio.planes.every(plane => new Uint8Array(plane).every(byte => byte === 0)));
    const keyframeBeforeScrubTarget = videoMessage({ ptsSeconds: 3722.9 });
    keyframeBeforeScrubTarget.playbackEpoch = 2;
    playback.media.emitMessage(keyframeBeforeScrubTarget);
    assert.equal(scrubber.value, "3723456");
    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
  } finally {
    playback.page.restore();
  }
});

test("a seek failure remains visible after transport shutdown and is mirrored safely", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage({
      type: "dvd-playback-failure",
      code: "seek_failed",
      stage: "seek",
      error: "clear DVD playback stopped during seek",
    });
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Playback failed");
    assert(playback.page.consoleEntries.some(entry =>
      entry.includes("DVD playback failed") && entry.includes('"code":"seek_failed"') &&
      entry.includes('"stage":"seek"')));
    assert(playback.page.consoleEntries.every(entry => typeof entry === "string" && entry.length <= 1036));

    playback.transport.emitMessage({
      type: "closed", code: 4006, reason: "DVD playback failed", wasClean: true,
    });
    await nextTurn();
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Playback failed",
      "socket cleanup must not overwrite an explicit decoder failure with Playback stopped");
  } finally {
    playback.page.restore();
  }
});

test("a failed session cannot reacquire the drive until release and rediscovery finish", async () => {
  const releaseGate = deferred();
  const refreshGate = deferred();
  const playback = await openPlaybackPage({ releaseGate, refreshGate });
  try {
    playback.media.emitMessage({
      type: "dvd-playback-failure",
      code: "seek_failed",
      stage: "seek",
      error: "clear DVD playback stopped during seek",
    });
    playback.transport.emitMessage({
      type: "closed", code: 4006, reason: "DVD playback failed", wasClean: true,
    });
    await waitFor(() => playback.calls.some(call =>
      call.path === "/api/v1/leases/lease-dvd" && call.options.method === "DELETE"),
    "lease release did not start");

    const play = playback.page.elements.get("#play-dvd");
    const leasePosts = () => playback.calls.filter(call =>
      call.path === "/api/v1/drives/drive0/leases" && call.options.method === "POST").length;
    const discoveries = () => playback.calls.filter(call => call.path === "/api/v1/drives").length;
    assert.equal(play.disabled, true);
    assert.equal(discoveries(), 1, "rediscovery must wait for DELETE");
    play.invoke("click");
    await nextTurn();
    assert.equal(leasePosts(), 1, "a forced click cannot race the pending DELETE");

    releaseGate.resolve();
    await waitFor(() => discoveries() === 2,
      "drive rediscovery did not start after DELETE completed");
    assert.equal(play.disabled, true, "controls remain disabled during rediscovery");
    play.invoke("click");
    await nextTurn();
    assert.equal(leasePosts(), 1, "a forced click cannot race rediscovery");

    refreshGate.resolve();
    await waitFor(() => play.disabled === false,
      "Play did not re-enable after release and rediscovery");
    play.invoke("click");
    await waitFor(() => leasePosts() === 2,
      "manual retry did not acquire a fresh lease after serialization");
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Inspecting disc…");
  } finally {
    releaseGate.resolve();
    refreshGate.resolve();
    playback.page.restore();
  }
});

test("an empty-drive failure returns to Insert Disk without exposing diagnostics", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage({
      type: "dvd-playback-failure",
      code: "no_media",
      stage: "probe",
      error: "clear DVD playback stopped during probe",
    });
    assert.equal(playback.page.elements.get("#player").dataset.mediaState, "empty");
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Insert Disk");
    assert.equal(playback.page.elements.get("#drive-state").textContent, "Insert Disk");
    assert.equal(playback.page.elements.get("#diagnostics").hidden, true);
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));
    playback.transport.emitMessage({
      type: "closed", code: 4006, reason: "empty drive", wasClean: true,
    });
    await nextTurn();
    await nextTurn();
  } finally {
    playback.page.restore();
  }
});

test("drive busy waits for an explicit takeover and then retries exactly once", async () => {
  const calls = [];
  let leaseAttempts = 0;
  let discoveries = 0;
  const page = installPage(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/v1/drives") {
      discoveries += 1;
      return driveReply(discoveries === 1 ? 1 : 33);
    }
    if (path === "/api/v1/drives/drive0/leases") {
      leaseAttempts += 1;
      return leaseAttempts === 1
        ? reply({ code: "drive_busy" }, 409)
        : reply({ lease_id: "replacement-lease" });
    }
    if (path === "/api/v1/drives/drive0/takeover") return reply(null, 204);
    if (path === "/api/v1/leases/replacement-lease/tickets") {
      return reply({ ticket: Buffer.alloc(32, 13).toString("base64url") });
    }
    if (path === "/api/v1/leases/replacement-lease" && options.method === "DELETE") {
      return reply(null, 204);
    }
    throw new Error(`unexpected fetch ${path}`);
  }, "existing-csrf");
  try {
    await loadApp();
    await waitFor(
      () => page.elements.get("#player").dataset.driveBusyState === "active",
      "busy playback attempt did not show takeover dialog",
    );
    assert.equal(FakeWorker.instances.length, 0, "busy must not create transport Workers");
    assert.equal(leaseAttempts, 1, "busy must not auto-retry");
    assert(page.consoleEntries.some(entry =>
      entry.includes("connection failed") && entry.includes('"status":409') &&
      entry.includes('"code":"drive_busy"')),
    "API failures mirrored to DevTools must include the bounded status and code");
    assert.equal(page.elements.get("#drive-busy").getAttribute("aria-hidden"), "false");
    assert.equal(page.elements.get("#drive-busy").inert, false);
    assert.equal(page.elements.get(".video-stage").inert, true);
    assert.equal(page.elements.get(".player-topbar").inert, true);
    assert.equal(page.elements.get("[data-player-controls]").inert, true);
    assert.equal(page.elements.get("#take-control").disabled, false);
    assert.equal(page.document.activeElement, page.elements.get("#take-control"));

    await page.elements.get("#take-control").invoke("click");
    await waitFor(() => FakeWorker.instances.length === 2, "takeover retry did not start Workers");
    assert.equal(leaseAttempts, 2);
    assert.equal(discoveries, 2, "takeover must refresh the invalidated generation once");
    assert.equal(calls.filter(call => call.path === "/api/v1/drives/drive0/takeover").length, 1);
    const takeover = calls.find(call => call.path === "/api/v1/drives/drive0/takeover");
    assert.equal(takeover.options.method, "POST");
    assert.equal(takeover.options.headers.get("X-Laserweb-CSRF"), "existing-csrf");
    const takeoverBody = JSON.parse(takeover.options.body);
    assert.equal(
      takeoverBody.expected_generation,
      Buffer.from(Uint8Array.from({ length: 16 }, (_, index) => index + 1)).toString("base64url"),
    );
    assert.equal(Buffer.from(takeoverBody.request_id, "base64url").length, 16);
    assert.match(takeoverBody.request_id, /^[A-Za-z0-9_-]{22}$/);
    const leaseCalls = calls.filter(call => call.path === "/api/v1/drives/drive0/leases");
    assert.equal(
      JSON.parse(leaseCalls[1].options.body).expected_generation,
      Buffer.from(Uint8Array.from({ length: 16 }, (_, index) => index + 33)).toString("base64url"),
      "the single acquisition retry must use the generation returned by refresh",
    );
    assert.equal(page.elements.get("#player").dataset.driveBusyState, "inactive");
    assert.equal(page.elements.get("#drive-busy").getAttribute("aria-hidden"), "true");
    assert.equal(page.elements.get("#drive-busy").inert, true);
    assert.equal(page.elements.get("[data-player-controls]").inert, false);
    assert.equal(page.document.activeElement, page.elements.get("#play-dvd"));
  } finally {
    page.restore();
  }
});

test("drive-busy fallback focuses readable dialog content when randomness is unavailable", async () => {
  const page = installPage(async path => {
    if (path === "/api/v1/drives") return driveReply();
    if (path === "/api/v1/drives/drive0/leases") return reply({ code: "drive_busy" }, 409);
    throw new Error(`unexpected fetch ${path}`);
  }, "existing-csrf", { crypto: {} });
  try {
    await loadApp();
    await waitFor(
      () => page.elements.get("#player").dataset.driveBusyState === "active",
      "busy fallback did not appear",
    );
    const dialog = page.elements.get("#drive-busy");
    assert.equal(page.elements.get("#take-control").disabled, true);
    assert.equal(dialog.inert, false);
    assert.equal(page.document.activeElement, dialog);
    assert.match(page.elements.get("#drive-busy-copy").textContent, /reload and try again/i);
    const tab = page.document.dispatch("keydown", { key: "Tab", target: dialog });
    assert.equal(tab.defaultPrevented, true);
    assert.equal(page.document.activeElement, dialog);
  } finally {
    page.restore();
  }
});

test("takeover POST and generation-refresh failures remain actionable without lease retries", async t => {
  for (const failureStage of ["post", "refresh"]) {
    await t.test(failureStage, async () => {
      let discoveries = 0;
      let leaseAttempts = 0;
      let takeoverAttempts = 0;
      const page = installPage(async path => {
        if (path === "/api/v1/drives") {
          discoveries += 1;
          if (failureStage === "refresh" && discoveries === 2) {
            throw new Error("drive refresh unavailable");
          }
          return driveReply();
        }
        if (path === "/api/v1/drives/drive0/leases") {
          leaseAttempts += 1;
          return reply({ code: "drive_busy" }, 409);
        }
        if (path === "/api/v1/drives/drive0/takeover") {
          takeoverAttempts += 1;
          if (failureStage === "post") throw new Error("takeover unavailable");
          return reply(null, 204);
        }
        throw new Error(`unexpected fetch ${path}`);
      }, "existing-csrf");
      try {
        await loadApp();
        await waitFor(
          () => page.elements.get("#player").dataset.driveBusyState === "active",
          "initial busy state did not appear",
        );
        await page.elements.get("#take-control").invoke("click");
        assert.equal(takeoverAttempts, 1);
        assert.equal(leaseAttempts, 1, "failed takeover flow must not retry acquisition");
        assert.equal(page.elements.get("#player").dataset.driveBusyState, "active");
        assert.equal(page.elements.get("#take-control").disabled, false);
        assert.equal(page.document.activeElement, page.elements.get("#take-control"));
        assert.match(page.elements.get("#drive-busy-copy").textContent,
          failureStage === "refresh" ? /revoked.*could not refresh/i : /could not take control/i);
      } finally {
        page.restore();
      }
    });
  }
});

test("post-takeover busy reuses one idempotency key across bounded explicit retries", async () => {
  let leaseAttempts = 0;
  let takeoverAttempts = 0;
  let discoveries = 0;
  const firstTakeover = deferred();
  const takeoverBodies = [];
  const leaseBodies = [];
  const page = installPage(async (path, options = {}) => {
    if (path === "/api/v1/drives") {
      discoveries += 1;
      return driveReply(1 + ((discoveries - 1) * 16));
    }
    if (path === "/api/v1/drives/drive0/leases") {
      leaseAttempts += 1;
      leaseBodies.push(JSON.parse(options.body));
      return reply({ code: "drive_busy" }, 409);
    }
    if (path === "/api/v1/drives/drive0/takeover") {
      takeoverAttempts += 1;
      takeoverBodies.push(JSON.parse(options.body));
      return takeoverAttempts === 1 ? firstTakeover.promise : reply(null, 204);
    }
    throw new Error(`unexpected fetch ${path} ${options.method ?? "GET"}`);
  }, "existing-csrf");
  try {
    await loadApp();
    await waitFor(
      () => page.elements.get("#player").dataset.driveBusyState === "active",
      "initial busy state did not appear",
    );
    const firstClick = page.elements.get("#take-control").invoke("click");
    await page.elements.get("#take-control").invoke("click");
    assert.equal(takeoverAttempts, 1, "a repeated in-flight click must not send another takeover");
    firstTakeover.resolve(reply(null, 204));
    await firstClick;
    await waitFor(() => leaseAttempts === 2, "takeover did not make its one retry");
    assert.equal(takeoverAttempts, 1);
    assert.equal(leaseAttempts, 2, "takeover race must not enter an automatic retry loop");
    assert.equal(FakeWorker.instances.length, 0);
    assert.equal(page.elements.get("#player").dataset.driveBusyState, "active");
    assert.equal(page.elements.get("#take-control").disabled, false);
    assert.match(page.elements.get("#drive-busy-copy").textContent,
      /previous LASERWEB session was revoked.*finishing a command or releasing/i);

    await page.elements.get("#take-control").invoke("click");
    await waitFor(() => leaseAttempts === 3, "second explicit click did not make one bounded retry");
    assert.equal(takeoverAttempts, 2);
    assert.equal(discoveries, 3);
    assert.equal(takeoverBodies[1].request_id, takeoverBodies[0].request_id,
      "post-takeover busy must reuse its idempotency key");
    assert.equal(takeoverBodies[0].expected_generation, leaseBodies[0].expected_generation,
      "the takeover must use the generation captured by the original busy attempt");
    assert.equal(takeoverBodies[1].expected_generation, takeoverBodies[0].expected_generation,
      "an idempotent takeover replay must retain its captured generation");
    assert.notEqual(leaseBodies[1].expected_generation, leaseBodies[0].expected_generation);
    assert.notEqual(leaseBodies[2].expected_generation, leaseBodies[1].expected_generation);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(leaseAttempts, 3, "post-takeover busy must not start a timer retry loop");
  } finally {
    page.restore();
  }
});

test("clear Blu-ray draws transferred VideoFrames, schedules 5.1 PCM, and marks the decoder canary", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      title: 2,
    }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });

    const audio = audioMessage({ ptsSeconds: 0, channels: 6 });
    playback.media.emitMessage(audio);
    const video = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(video);
    FakeAudioContext.instances[0].currentTime = 10.112;
    await waitFor(
      () => playback.page.elements.get("#video").context.frames.length === 1,
      "transferred Blu-ray VideoFrame was not drawn",
    );

    const player = playback.page.elements.get("#player");
    const canvas = playback.page.elements.get("#video");
    assert.equal(player.dataset.discKind, "bluray");
    assert.equal(player.dataset.blurayState, "playing");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "playing");
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Playing clear Blu-ray");
    assert.equal(playback.page.elements.get("#title-select").value, "2");
    assert.equal(playback.page.elements.get("#fast-forward").disabled, false);
    assert.equal(playback.page.elements.get("#playback-scrubber").disabled, false);
    assert.equal(playback.page.elements.get("#software-decoder-warning").hidden, true,
      "WebCodecs H.264 playback must not display the software-decoder warning");
    assert.equal(canvas.width, 1280);
    assert.equal(canvas.height, 720);
    assert.equal(video.frame.codedWidth, 1920);
    assert.equal(video.frame.codedHeight, 1090,
      "the browser must crop bounded opaque decoder padding instead of rejecting it");
    assert.deepEqual(video.frame.visibleRect, {
      x: 0, y: 0, width: 1920, height: 1080,
    });
    assert.equal(canvas.style.width, "1280px");
    assert.equal(canvas.style.height, "720px");
    assert.equal(canvas.context.frames[0].frame, video.frame);
    assert.equal(video.frame.closed, true);
    assert.equal(video.frame.closeCalls, 1);
    assert.equal(FakeAudioContext.instances[0].buffers[0].channels, 6);
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'BLURAY PLAYBACK READY {"kind":"clear-bluray","title":2,"decoderBackend":"webcodecs-h264"}',
    )));
    assert(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "video"));

    FakeAudioContext.instances[0].sources[0].finish();
    assert(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "audio"),
    "an ended Blu-ray PCM frame must return its bounded Worker credit");

    const pending = blurayVideoMessage({ ptsSeconds: 1.5 });
    playback.media.emitMessage(pending);
    assert.equal(pending.frame.closed, false);
    playback.page.elements.get("#stop-playback").invoke("click");
    assert.equal(pending.frame.closed, true,
      "Stop must close a retained transferred VideoFrame immediately");
    playback.media.emitMessage({
      type: "debug-metrics",
      source: "media",
      metrics: blurayMediaMetrics(),
    });
    playback.transport.emitMessage({
      type: "closed", code: 1000, reason: "Blu-ray test stopped", wasClean: true,
    });
    assert.equal(playback.transport.terminated, false,
      "transport teardown waits briefly for the media Worker's final ownership snapshot");
    playback.media.emitMessage({ type: "media-worker-stopped" });
    await nextTurn();
    await nextTurn();

    const debugSnapshot = JSON.parse(
      playback.page.elements.get("#debug-overlay").dataset.snapshot,
    );
    assert.deepEqual(debugSnapshot.states, {
      transport: "closed",
      app: "idle",
      playback: "stopped",
      pipelineStage: "idle",
      decoder: "closed",
      decoderConfigSupported: true,
      decoderCanaryPassed: true,
      audioContext: "running",
    });
    assert.equal(debugSnapshot.counters.videoFramesDecoded, 2);
    assert.equal(debugSnapshot.counters.videoFramesTransferred, 2);
    assert.equal(debugSnapshot.counters.videoFramesReceived, 2);
    assert.equal(debugSnapshot.counters.videoFramesRendered, 1);
    assert.equal(debugSnapshot.counters.videoFramesMainDropped, 1);
    assert.equal(debugSnapshot.counters.videoFramesClosed, 2);
    assert.equal(debugSnapshot.counters.audioFramesScheduled, 1);
    assert.equal(debugSnapshot.counters.audioSamplesScheduled, 1536 * 6);
    assert.equal(debugSnapshot.counters.audioFramesEnded, 1);
    assert.equal(debugSnapshot.counters.audioSamplesEnded, 1536 * 6);
    for (const [name, value] of Object.entries(debugSnapshot.gauges)) {
      if (name !== "wasmHeapBytes") assert.equal(value, 0, `${name} must drain on Stop`);
    }
  } finally {
    playback.page.restore();
  }
});

test("Blu-ray frames that miss the presentation deadline are dropped and counted", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } },
  });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));

    nowMS = 500;
    FakeAudioContext.instances[0].currentTime = 10.5;
    const stale = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(stale);
    assert.equal(stale.frame.closed, true);
    assert.equal(playback.page.elements.get("#video").context.frames.length, 0);
    assert(playback.media.posts.some(entry =>
      entry.message.type === "dvd-playback-credit" && entry.message.kind === "video"));

    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.match(playback.page.elements.get("#debug-overlay").textContent,
      /video  decoded=0 rendered=0 dropped=1 queued=0/);
  } finally {
    playback.page.restore();
  }
});

test("Blu-ray presentation follows audio when the wall and device clocks diverge", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } },
  });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    // Wall time has passed the old deadline, but the audio device is still
    // playing this timestamp. The frame must follow sound instead of dropping.
    nowMS = 500;
    FakeAudioContext.instances[0].currentTime = 10.112;
    const video = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(video);
    await waitFor(() => video.frame.closed);
    assert.equal(playback.page.elements.get("#video").context.frames.at(-1)?.frame, video.frame);
    assert.equal(video.frame.closeCalls, 1);
  } finally {
    playback.page.restore();
  }
});

test("queued Blu-ray frames recheck deadlines after audio recovery or a delayed timer", async t => {
  for (const recovery of [true, false]) await t.test(recovery ? "audio recovery" : "delayed timer", async () => {
    let nowMS = 0;
    const playback = await openPlaybackPage({ startPlayback: false,
      globalOverrides: { performance: { now: () => nowMS } } });
    const originalTimeout = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    const timers = new Map();
    try {
      playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
      playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
      playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
      playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
      const context = FakeAudioContext.instances[0];
      globalThis.setTimeout = (callback, delay) => {
        const token = {};
        timers.set(token, { callback, delay });
        return token;
      };
      globalThis.clearTimeout = token => {
        if (!timers.delete(token)) originalClear(token);
      };
      const video = blurayVideoMessage({ ptsSeconds: 0.064 });
      playback.media.emitMessage(video);
      const [token, first] = [...timers].find(([, timer]) => Math.abs(timer.delay - 144) < 0.001);
      timers.delete(token);
      if (recovery) {
        context.sources[0].finish();
        nowMS = 150;
        context.currentTime = 10.15;
        playback.media.emitMessage(audioMessage({ ptsSeconds: 0.032, channels: 6 }));
        await first.callback();
        assert.equal(video.frame.closed, false, "the old timer must retain its frame and credit");
        assert.equal(playback.page.elements.get("#video").context.frames.length, 0);
        const [retryToken, retry] = [...timers].find(([, timer]) => Math.abs(timer.delay - 282) < 0.001);
        timers.delete(retryToken);
        nowMS = 432;
        context.currentTime = 10.432;
        await retry.callback();
        assert.equal(playback.page.elements.get("#video").context.frames.at(-1)?.frame, video.frame);
      } else {
        nowMS = 350;
        context.currentTime = 10.35;
        await first.callback();
        assert.equal(playback.page.elements.get("#video").context.frames.length, 0,
          "a timer delayed past the audible deadline must discard its stale frame");
      }
      assert.equal(video.frame.closeCalls, 1);
      assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-credit" && entry.message.kind === "video"));
    } finally {
      globalThis.setTimeout = originalTimeout;
      globalThis.clearTimeout = originalClear;
      playback.page.restore();
    }
  });
});

test("queued Blu-ray video waits when the audio clock stops without an anchor change", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } } });
  const originalTimeout = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Map();
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    globalThis.setTimeout = (callback, delay) => {
      const token = {};
      timers.set(token, { callback, delay });
      return token;
    };
    globalThis.clearTimeout = token => {
      if (!timers.delete(token)) originalClear(token);
    };
    const video = blurayVideoMessage({ ptsSeconds: 0.064 });
    playback.media.emitMessage(video);
    const [token, first] = [...timers].find(([, item]) => Math.abs(item.delay - 144) < 0.001);
    timers.delete(token);
    nowMS = 144;
    await first.callback();
    assert.equal(video.frame.closed, false);
    assert.equal(playback.page.elements.get("#video").context.frames.length, 0);
    const [retryToken, retry] = [...timers].find(([, item]) => Math.abs(item.delay - 144) < 0.001);
    timers.delete(retryToken);
    nowMS = 288;
    context.currentTime = 10.144;
    await retry.callback();
    assert.equal(playback.page.elements.get("#video").context.frames.at(-1)?.frame, video.frame);
    assert.equal(video.frame.closeCalls, 1);
  } finally {
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClear;
    playback.page.restore();
  }
});

test("Blu-ray video follows rescheduled audio after repeated supply starvation", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({
    startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } },
  });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified", clear: true, cataloged: true,
      protectedOrUnsupported: false, titleCount: 3, mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    const canvas = playback.page.elements.get("#video");

    for (const [elapsedMS, ptsSeconds] of [[500, 0.032], [1000, 0.064]]) {
      context.sources.at(-1).finish();
      nowMS = elapsedMS;
      context.currentTime = 10 + elapsedMS / 1000;
      playback.media.emitMessage(audioMessage({ ptsSeconds, channels: 6 }));
      assert.equal(context.sources.at(-1).startedAt, context.currentTime + 0.25);
      const video = blurayVideoMessage({ ptsSeconds });
      playback.media.emitMessage(video);
      await waitFor(() => video.frame.closed, "rebuffered video was not drawn", 80);
      assert.equal(canvas.context.frames.at(-1)?.frame, video.frame,
        "video must follow the audio's new start time after a read stall");
      assert.equal(video.frame.closeCalls, 1);
    }

    // Once supply returns, contiguous audio and video retain the recovered
    // clock instead of accumulating another delay or reverting to the old one.
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0.096, channels: 6 }));
    assert(Math.abs(context.sources.at(-1).startedAt - 11.282) < 1e-9);
    const recovered = blurayVideoMessage({ ptsSeconds: 0.096 });
    playback.media.emitMessage(recovered);
    await waitFor(() => recovered.frame.closed, "recovered video was not drawn", 80);
    assert.equal(canvas.context.frames.length, 3);
    assert.equal(canvas.context.frames.at(-1).frame, recovered.frame);
    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.match(playback.page.elements.get("#debug-overlay").textContent, /underruns=2/);
    assert.match(playback.page.elements.get("#debug-overlay").textContent, /rendered=3 dropped=0/);
  } finally {
    playback.page.restore();
  }
});

test("clear Ultra HD Blu-ray accepts native HEVC metadata and presents a 2160p VideoFrame", async () => {
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { devicePixelRatio: 2 } });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 2,
      mainTitle: 0,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      title: 1,
    }));
    const stream = blurayStreamInfo({
      decoderBackend: "webcodecs-hevc",
      videoCodec: "hevc",
      tierFlag: 1,
      profileIDC: 2,
      compatibilityFlags: 4,
      constraintIndicatorFlags: "900000000000",
      levelIDC: 153,
      codedWidth: 3840,
      codedHeight: 2160,
      pixelFormat: "yuv420p10le",
      bitDepth: 10,
      dynamicRangeType: 1,
      colorSpace: 2,
      hdrPlusFlag: true,
    });
    playback.media.emitMessage({ type: "bluray-stream-info", stream });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const video = blurayVideoMessage({
      ptsSeconds: 0.032,
      width: 3840,
      height: 2160,
      codedHeight: 2160,
    });
    playback.media.emitMessage(video);
    FakeAudioContext.instances[0].currentTime = 10.112;
    await waitFor(
      () => playback.page.elements.get("#video").context.frames.length === 1,
      "transferred HEVC VideoFrame was not drawn",
    );

    const canvas = playback.page.elements.get("#video");
    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
    assert.equal(playback.page.elements.get("#software-decoder-warning").hidden, true);
    assert.equal(canvas.width, 2560);
    assert.equal(canvas.height, 1440);
    assert.equal(canvas.context.frames[0].width, 2560);
    assert.equal(canvas.context.frames[0].height, 1440);
    assert.equal(video.frame.codedWidth, 3840);
    assert.equal(video.frame.codedHeight, 2160,
      "presentation scaling must retain the full native decoded frame");
    assert.equal(video.frame.closed, true);
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'BLURAY DECODER READY {"decoderBackend":"webcodecs-hevc"}',
    )));
    const snapshot = JSON.parse(
      playback.page.elements.get("#debug-overlay").dataset.snapshot,
    );
    assert.equal(snapshot.stream.videoCodec, "hevc");
    assert.equal(snapshot.stream.decoderBackend, "webcodecs-hevc");
    assert.equal(snapshot.stream.constraintIndicatorFlags, "900000000000");
    playback.page.elements.get(".video-stage").rect = { width: 1600, height: 900 };
    for (const listener of playback.page.windowListeners.get("resize") ?? []) listener();
    assert.equal(canvas.width, 3200);
    assert.equal(canvas.height, 1800);
    playback.page.elements.get(".video-stage").rect = { width: 4096, height: 2304 };
    for (const listener of playback.page.windowListeners.get("resize") ?? []) listener();
    assert.equal(canvas.width, 3840, "presentation must not upscale the decoded source");
    assert.equal(canvas.height, 2160);
  } finally {
    playback.page.restore();
  }
});

test("clear Blu-ray accepts the lazy FFmpeg H.264 fallback as an explicit decoder backend", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      title: 2,
    }));
    playback.media.emitMessage({
      type: "bluray-stream-info",
      stream: {
        ...blurayStreamInfo(),
        decoderBackend: "ffmpeg-wasm-h264",
      },
    });

    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const video = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(video);
    FakeAudioContext.instances[0].currentTime = 10.112;
    await waitFor(
      () => playback.page.elements.get("#video").context.frames.length === 1,
      "fallback VideoFrame was not accepted by the common presentation path",
    );

    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
    assert.equal(video.frame.closed, true);
    const softwareWarning = playback.page.elements.get("#software-decoder-warning");
    assert.equal(softwareWarning.hidden, false);
    assert.equal(softwareWarning.getAttribute("aria-hidden"), "false");
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'BLURAY DECODER READY {"decoderBackend":"ffmpeg-wasm-h264"}',
    )));
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'BLURAY PLAYBACK READY {"kind":"clear-bluray","title":2,"decoderBackend":"ffmpeg-wasm-h264"}',
    )));
    const snapshot = JSON.parse(
      playback.page.elements.get("#debug-overlay").dataset.snapshot,
    );
    assert.equal(snapshot.stream.decoderBackend, "ffmpeg-wasm-h264");
  } finally {
    playback.page.restore();
  }
});

test("Blu-ray seek accepts the decoder's repeated stream descriptor for the new epoch", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      title: 2,
    }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });

    const scrubber = playback.page.elements.get("#playback-scrubber");
    scrubber.value = "45000";
    scrubber.invoke("change");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-seek",
      positionSeconds: 45,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-reset",
      reason: "seek",
      title: 2,
      playbackEpoch: 2,
      positionSeconds: 45,
    }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });

    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
    assert.equal(playback.page.consoleEntries.some(entry =>
      entry.includes("Blu-ray stream metadata failed")), false);
    assert.equal(playback.page.elements.get("#playback-scrubber").disabled, false);
    assert.equal(playback.page.elements.get("#playback-time-current").textContent, "0:45");
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'PLAYBACK SEEK REQUEST {"mediaKind":"bluray","title":2,"fromSeconds":0,"toSeconds":45,"playbackEpoch":2}',
    )));
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'PLAYBACK RESET ACK {"reason":"seek","mediaKind":"bluray","title":2,"fromSeconds":0,"toSeconds":45,"playbackEpoch":2}',
    )));
    const snapshot = JSON.parse(playback.page.elements.get("#debug-overlay").dataset.snapshot);
    assert.equal(snapshot.stream.decoderBackend, "webcodecs-h264");
  } finally {
    playback.page.restore();
  }
});

test("Blu-ray fast forward ramps natively, accelerates video timing, and mutes PCM", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: true,
      protectedOrUnsupported: false,
      titleCount: 3,
      mainTitle: 1,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-started",
      title: 2,
    }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });

    const forward = playback.page.elements.get("#fast-forward");
    assert.equal(forward.disabled, false);
    forward.invoke("click");
    assert.deepEqual(playback.media.posts.at(-1).message, {
      type: "dvd-playback-rate",
      playbackRate: 2,
    });
    playback.media.emitMessage(playbackSnapshot({
      type: "dvd-playback-state",
      title: 2,
      playbackRate: 2,
    }));
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Fast-forwarding 2×");
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'PLAYBACK RATE REQUEST {"mediaKind":"bluray","title":2,"fromRate":1,"toRate":2,"playbackEpoch":1}',
    )));
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'PLAYBACK RATE ACK {"mediaKind":"bluray","title":2,"fromRate":1,"toRate":2,"playbackEpoch":1}',
    )));

    const context = FakeAudioContext.instances[0];
    const buffersBefore = context.buffers.length;
    const muted = audioMessage({ ptsSeconds: 1, channels: 6, playbackRate: 2 });
    playback.media.emitMessage(muted);
    assert(muted.planes.every(plane => new Uint8Array(plane).every(byte => byte === 0)));
    assert.equal(context.buffers.length, buffersBefore);

    const video = blurayVideoMessage({ ptsSeconds: 1, playbackRate: 2 });
    playback.media.emitMessage(video);
    await waitFor(() => video.frame.closed, "2× Blu-ray frame was not presented and closed");
    assert.equal(playback.page.elements.get("#video").context.frames.at(-1).frame, video.frame);
    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
    assert.equal(forward.getAttribute("aria-label"), "Fast forward 4×");
  } finally {
    playback.page.restore();
  }
});

test("a clear but unsupported Blu-ray remains an honest unavailable state after teardown", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Inspecting Blu-ray…");
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: true,
      cataloged: false,
      protectedOrUnsupported: false,
      titleCount: -1,
      mainTitle: -1,
    });
    playback.media.emitMessage({
      type: "dvd-playback-failure",
      code: "bluray_playback_unavailable",
      stage: "classify-bluray",
      error: "Blu-ray playback stopped during classify-bluray",
    });

    const player = playback.page.elements.get("#player");
    assert.equal(player.dataset.discKind, "bluray");
    assert.equal(player.dataset.blurayState, "clear-playback-unavailable");
    assert.equal(player.dataset.protectionState, "inactive");
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Blu-ray playback is not available yet");
    assert(playback.page.consoleEntries.some(entry => entry.includes(
      'BLURAY CLASSIFIED {"clear":true,"cataloged":false,"protectedOrUnsupported":false,"titleCount":-1,"mainTitle":-1}',
    )));
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));

    playback.transport.emitMessage({
      type: "closed", code: 4006, reason: "Blu-ray playback unavailable", wasClean: true,
    });
    await nextTurn();
    await nextTurn();
    assert.equal(playback.page.elements.get("#playback-state").textContent,
      "Blu-ray playback is not available yet",
    "transport teardown must not turn an explicit Blu-ray result into a generic failure");
  } finally {
    playback.page.restore();
  }
});

test("a protected Blu-ray shows and dismisses the compliance warning", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.page.elements.get("#play-dvd").focus();
    playback.media.emitMessage({
      type: "disc-playback-detected",
      kind: "bluray",
      currentProfile: 0x40,
    });
    playback.media.emitMessage({
      type: "bluray-classified",
      clear: false,
      cataloged: false,
      protectedOrUnsupported: true,
      titleCount: -1,
      mainTitle: -1,
    });
    playback.media.emitMessage({
      type: "dvd-playback-failure",
      code: "disc_protected_or_unknown",
      stage: "check-protection",
      error: "disc classification is protected or unknown",
    });
    assert.equal(playback.page.elements.get("#player").dataset.protectionState, "active");
    assert.equal(playback.page.elements.get("#player").dataset.discKind, "bluray");
    assert.equal(playback.page.elements.get("#player").dataset.blurayState,
      "protected-or-unsupported");
    assert.equal(playback.page.elements.get("#protected-disc-warning").getAttribute("aria-hidden"), "false");
    assert.equal(playback.page.elements.get("#protected-disc-warning").inert, false);
    assert.equal(playback.page.elements.get("[data-player-controls]").inert, true);
    assert.equal(playback.page.document.activeElement,
      playback.page.elements.get("#protected-disc-dismiss"));
    assert.equal(playback.page.elements.get("#playback-state").textContent, "Protected or unsupported disc");
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));

    playback.page.elements.get("#protected-disc-dismiss").invoke("click");
    assert.equal(playback.page.elements.get("#player").dataset.protectionState, "inactive");
    assert.equal(playback.page.elements.get("#protected-disc-warning").getAttribute("aria-hidden"), "true");
    assert.equal(playback.page.elements.get("#protected-disc-warning").inert, true);
    assert.equal(playback.page.elements.get("[data-player-controls]").inert, false);
    assert.equal(playback.page.document.activeElement, playback.page.document.body,
      "disabled return targets leave focus neutral instead of highlighting the brand");
    playback.transport.emitMessage({
      type: "closed", code: 4006, reason: "protected disc", wasClean: true,
    });
    await nextTurn();
  } finally {
    playback.page.restore();
  }
});

test("Stop immediately silences output, abandons the mailbox, and releases the lease once", async () => {
  const playback = await openPlaybackPage();
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const pendingTimers = new Map();
  let timerID = 0;
  globalThis.setTimeout = (callback, delay) => {
    const token = Object.freeze({ id: ++timerID });
    pendingTimers.set(token, { callback, delay });
    return token;
  };
  globalThis.clearTimeout = token => {
    if (!pendingTimers.delete(token)) nativeClearTimeout(token);
  };
  try {
    playback.media.emitMessage(audioMessage());
    const source = FakeAudioContext.instances[0].sources[0];
    assert.equal(source.stopped, false);

    playback.page.elements.get("#stop-playback").invoke("click");
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "cancelled");
    assert.equal(source.stopped, true);
    assert.equal(playback.mailbox.state, MailboxState.abandoned,
      "main-thread stop must hard-abandon the mailbox");
    assert(playback.media.posts.some(entry => entry.message.type === "cancel"));
    assert(playback.transport.posts.some(entry => entry.message.type === "close"));
    await nextTurn();
    assert.equal(playback.calls.filter(call => call.options.method === "DELETE").length, 1);

    playback.transport.emitMessage({ type: "closed", code: 1000, reason: "stopped", wasClean: true });
    await nextTurn();
    assert.equal(playback.calls.filter(call => call.options.method === "DELETE").length, 1);
    assert.equal(playback.media.terminated, true);
    assert.equal(
      [...pendingTimers.values()].filter(timer => timer.delay > DEFAULT_IDLE_MS - 1000 &&
        timer.delay <= DEFAULT_IDLE_MS).length,
      1,
      "settled Stop teardown must leave one fresh screensaver idle countdown armed",
    );
  } finally {
    for (const listener of playback.page.windowListeners.get("pagehide") ?? []) listener();
    globalThis.setTimeout = nativeSetTimeout;
    globalThis.clearTimeout = nativeClearTimeout;
    playback.page.restore();
  }
});

test("DVD audio schedules bounded MPEG, DTS, and LPCM frame sizes", async t => {
  for (const format of [
    { sampleRate: 48000, sampleCount: 1152 },
    { sampleRate: 48000, sampleCount: 1024 },
    { sampleRate: 96000, sampleCount: 160 },
  ]) {
    await t.test(`${format.sampleRate} Hz, ${format.sampleCount} samples`, async () => {
      const playback = await openPlaybackPage();
      try {
        const message = audioMessage(format);
        playback.media.emitMessage(message);
        const buffer = FakeAudioContext.instances[0].buffers[0];
        assert.equal(buffer.sampleRate, format.sampleRate);
        assert.equal(buffer.sampleCount, format.sampleCount);
        assert.notEqual(playback.page.elements.get("#play-dvd").dataset.state, "failed");
        assert(message.planes.every(plane => new Float32Array(plane).every(sample => sample === 0)));
      } finally {
        for (const listener of playback.page.windowListeners.get("pagehide") ?? []) listener();
        playback.page.restore();
      }
    });
  }
});

test("malformed or more-than-two-seconds-ahead decoded audio fails closed", async t => {
  for (const scenario of ["malformed", "zero-samples", "oversized", "too-far-ahead"]) {
    await t.test(scenario, async () => {
      const playback = await openPlaybackPage();
      try {
        if (scenario === "malformed") {
          playback.media.emitMessage(audioMessage({ sampleRate: 44100 }));
        } else if (scenario === "zero-samples") {
          playback.media.emitMessage(audioMessage({ sampleCount: 0 }));
        } else if (scenario === "oversized") {
          playback.media.emitMessage(audioMessage({ sampleCount: 16385 }));
        } else {
          playback.media.emitMessage(audioMessage({ ptsSeconds: 1 }));
          playback.media.emitMessage(audioMessage({ ptsSeconds: 3.01 }));
        }
        await nextTurn();
        assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "failed");
        assert.match(playback.page.elements.get("#log").textContent, /DVD audio output failed/);
        assert(playback.media.posts.some(entry => entry.message.type === "cancel"));
        assert.equal(playback.calls.filter(call => call.options.method === "DELETE").length, 1);
        assert(FakeAudioContext.instances[0].sources.every(source => source.stopped));

        playback.transport.emitMessage({ type: "closed", code: 4006, reason: "invalid frame", wasClean: true });
        await nextTurn();
      } finally {
        for (const listener of playback.page.windowListeners.get("pagehide") ?? []) listener();
        playback.page.restore();
      }
    });
  }
});

test("an unnormalized or malformed decoded video sample aspect ratio fails closed", async t => {
  for (const sampleAspectRatio of [
    { numerator: 0, denominator: 1 },
    { numerator: 0, denominator: 2 },
    { numerator: 1, denominator: 0x7fffffff },
  ]) {
    await t.test(`${sampleAspectRatio.numerator}:${sampleAspectRatio.denominator}`, async () => {
      const playback = await openPlaybackPage();
      try {
        const video = videoMessage({ sampleAspectRatio });
        playback.media.emitMessage(video);
        await nextTurn();
        assert(new Uint8Array(video.rgba).every(byte => byte === 0));
        assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "failed");
        assert.match(playback.page.elements.get("#log").textContent, /DVD video output failed/);
        assert(playback.media.posts.some(entry => entry.message.type === "cancel"));
        assert.equal(playback.calls.filter(call => call.options.method === "DELETE").length, 1);
        playback.transport.emitMessage({
          type: "closed", code: 4006, reason: "invalid frame", wasClean: true,
        });
        await nextTurn();
      } finally {
        playback.page.restore();
      }
    });
  }
});

test("DVD I420 VideoFrames are drawn and closed, and Stop closes scheduled frames", async () => {
  const playback = await openPlaybackPage();
  try {
    playback.media.emitMessage(audioMessage({ ptsSeconds: 4 }));
    const message = videoMessage({ ptsSeconds: 4 });
    delete message.rgba;
    const frame = new FakeVideoFrame({ width: 2, height: 2, timestamp: 4_000_000 });
    playback.media.emitMessage({ ...message, frame });
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.equal(frame.closed, true);
    assert.equal(frame.closeCalls, 1);
    assert(playback.page.elements.get("#video").context.frames.some(entry => entry.frame === frame));
    const pending = new FakeVideoFrame({ width: 2, height: 2, timestamp: 5_000_000 });
    playback.media.emitMessage({ ...message, ptsSeconds: 5, frame: pending });
    assert.equal(pending.closed, false);
    await playback.page.elements.get("#stop-playback").invoke("click");
    assert.equal(pending.closeCalls, 1);
    playback.transport.emitMessage({ type: "closed", code: 1000, reason: "test stop", wasClean: true });
    await nextTurn();
    await nextTurn();
  } finally {
    playback.page.restore();
  }
});

test("a failed Blu-ray main title leaves its catalog available for explicit selection", async () => {
  const playback = await openPlaybackPage({ startPlayback: false });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage({ type: "bluray-classified", clear: true, cataloged: true,
      protectedOrUnsupported: false, titleCount: 3, mainTitle: 0 });
    const selector = playback.page.elements.get("#title-select");
    assert.equal(selector.options.length, 3);
    assert.equal(selector.disabled, true, "selection must wait for the current open to settle");
    playback.media.emitMessage({ type: "dvd-playback-failure", code: "bluray_unsupported_codec",
      stage: "open-title", error: "Blu-ray playback stopped during open-title" });
    playback.transport.emitMessage({ type: "closed", code: 1000, reason: "mailbox abandoned", wasClean: true });
    await waitFor(() => selector.disabled === false, "failed-title teardown stranded the catalog");
    assert.equal(selector.options.length, 3);
    selector.value = "3";
    selector.invoke("change");
    await waitFor(() => FakeWorker.instances.filter(w => w.options.name === "laserweb-scsi-media").length === 2,
      "explicit selection did not start another media session");
    const media = FakeWorker.instances.filter(w => w.options.name === "laserweb-scsi-media").at(-1);
    const transport = FakeWorker.instances.filter(w => w.options.name === "laserweb-scsi-transport").at(-1);
    const binding = playbackFrameBinding();
    const mailbox = createMailbox(binding);
    transport.emitMessage({ type: "mailbox-capability", buffer: mailbox.buffer, ...binding });
    transport.emitMessage({ type: "ready", maxDataInBytes: 128 * 1024, policyRevision: 1 });
    const arm = media.posts.find(entry => entry.message.type === "arm-dvd-playback")?.message;
    assert.equal(arm.title, 3);
    assert.equal(arm.preferMainTitle, false);
    media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    media.emitMessage({ type: "bluray-classified", clear: true, cataloged: true,
      protectedOrUnsupported: false, titleCount: 3, mainTitle: 0 });
    assert.equal(selector.value, "3", "classification must retain the user's selection");
  } finally {
    playback.page.restore();
  }
});


test("audio starvation retimes native video without replacing its live stream", async () => {
  let nowMS = 0;
  const tracks = [];
  const writes = [];
  let aborts = 0;
  class Generator {
    constructor() {
      this.stops = 0;
      this.writable = { getWriter: () => ({
        write: frame => { writes.push(frame); return Promise.resolve(); },
        abort: () => { aborts++; return Promise.resolve(); }, releaseLock() {},
      }) };
      tracks.push(this);
    }
    stop() { this.stops++; }
  }
  class Stream { constructor(tracks) { this.tracks = tracks; } }
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS },
      MediaStreamTrackGenerator: Generator, MediaStream: Stream },
    configurePage(page) {
      const video = page.elements.get("#native-video");
      video.play = () => Promise.resolve(); video.pause = () => {};
      video.requestVideoFrameCallback = () => 1;
      video.cancelVideoFrameCallback = () => {};
    },
  });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    context.currentTime = context.sources[0].startedAt;
    const first = blurayVideoMessage({ ptsSeconds: 0 });
    playback.media.emitMessage(first);
    await waitFor(() => first.frame.closed);
    const video = playback.page.elements.get("#native-video");
    const source = video.srcObject;
    assert.equal(tracks.length, 1);
    for (const ptsSeconds of [0.032, 0.064]) {
      context.sources.at(-1).finish();
      nowMS += 500; context.currentTime += 0.5;
      playback.media.emitMessage(audioMessage({ ptsSeconds, channels: 6 }));
      assert.equal(context.sources.at(-1).startedAt, context.currentTime + 0.25);
      assert.equal(video.srcObject, source);
      assert.equal(tracks[0].stops, 0);
      assert.equal(aborts, 0);
      const next = blurayVideoMessage({ ptsSeconds });
      playback.media.emitMessage(next);
      await waitFor(() => next.frame.closed, "recovered native video was not sent", 80);
      assert.equal(writes.at(-1), next.frame);
      assert.equal(tracks.length, 1);
    }
  } finally { playback.page.restore(); }
});

test("native video presents decoded frames and measures audible A/V skew", async t => {
  for (const search of ["", "?videoOutput=canvas"]) await t.test(search || "automatic", async () => {
    let nowMS = 0;
    let presentationCallback = null;
    const writes = [];
    class Generator {
      constructor() { this.writable = { getWriter: () => ({
        write: frame => { writes.push(frame); return Promise.resolve(); },
        abort: () => Promise.resolve(), releaseLock() {},
      }) }; }
      stop() {}
    }
    class Stream { constructor(tracks) { this.tracks = tracks; } }
    const playback = await openPlaybackPage({ startPlayback: false,
      globalOverrides: { performance: { now: () => nowMS },
        MediaStreamTrackGenerator: Generator, MediaStream: Stream,
        location: { protocol: "http:", host: "127.0.0.1:18081", search } },
      configurePage(page) {
        page.elements.get("#player").requestFullscreen = async () => {};
        page.document.exitFullscreen = async () => {};
        const video = page.elements.get("#native-video");
        video.play = () => Promise.resolve();
        video.pause = () => {};
        video.requestVideoFrameCallback = callback => { presentationCallback = callback; return 1; };
        video.cancelVideoFrameCallback = () => { presentationCallback = null; };
      },
    });
    try {
      playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
      playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
      playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
      playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
      const context = FakeAudioContext.instances[0];
      nowMS = 500;
      context.currentTime = 10.3;
      const targetTime = context.sources[0].startedAt + 0.032;
      context.getOutputTimestamp = () => ({ contextTime: targetTime, performanceTime: nowMS });
      const video = blurayVideoMessage({ ptsSeconds: 0.032 });
      playback.media.emitMessage(video);
      await waitFor(() => video.frame.closed);
      const canvas = playback.page.elements.get("#video");
      if (search) {
        assert.equal(writes.length, 0);
        assert.equal(canvas.context.frames.length, 1);
      } else {
        assert.deepEqual(writes, [video.frame]);
        assert.equal(canvas.context.frames.length, 0);
        assert.equal(canvas.hidden, true);
        playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
        assert.match(playback.page.elements.get("#debug-overlay").textContent, /rendered=0/,
          "accepted writes must not count as displayed frames");
        presentationCallback(nowMS, {
          presentedFrames: 1, mediaTime: 600.032, expectedDisplayTime: 516,
        });
        playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
        playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
        const snapshot = JSON.parse(playback.page.elements.get("#debug-overlay").dataset.snapshot);
        assert.equal(snapshot.counters.videoFramesRendered, 1);
        assert.equal(snapshot.presentation.output, "video-element");
        assert(Math.abs(snapshot.presentation.videoAudioSkewMilliseconds - 16) < 0.001);
        const second = blurayVideoMessage({ ptsSeconds: 0.048 });
        playback.media.emitMessage(second);
        await nextTurn();
        assert.equal(writes[1], second.frame,
          "the measured 16ms compositor delay must be submitted before the audio deadline");
        presentationCallback(nowMS, {
          presentedFrames: 2, mediaTime: 600.048, expectedDisplayTime: 516,
        });
        playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
        playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
        const compensated = JSON.parse(playback.page.elements.get("#debug-overlay").dataset.snapshot);
        assert(Math.abs(compensated.presentation.videoAudioSkewMilliseconds) < 0.001);
        assert.equal(context.sources[0].startedAt, 10.08,
          "video latency compensation must preserve the audible audio clock");
        const source = playback.page.elements.get("#native-video").srcObject;
        playback.media.emitMessage(audioMessage({ ptsSeconds: 0.032, channels: 6 }));
        assert.equal(typeof presentationCallback, "function",
          "audio recovery must preserve the native compositor callback");
        assert.equal(playback.page.elements.get("#native-video").srcObject, source,
          "audio recovery must preserve the live fullscreen source");
        assert.equal(canvas.hidden, true,
          "recovery retains the last native picture until new video arrives");
      }
    } finally { playback.page.restore(); }
  });
});

test("pause keeps the native fullscreen track alive and discards a pending frame", async () => {
  let nowMS = 0;
  let completeWrite;
  let stoppedTracks = 0;
  class Generator {
    constructor() { this.writable = { getWriter: () => ({
      write: () => new Promise(resolve => { completeWrite = resolve; }),
      abort: () => Promise.resolve(), releaseLock() {},
    }) }; }
    stop() { stoppedTracks += 1; }
  }
  class Stream { constructor(tracks) { this.tracks = tracks; } }
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS },
      MediaStreamTrackGenerator: Generator, MediaStream: Stream },
    configurePage(page) {
      delete page.elements.get("#player").requestFullscreen;
      delete page.document.exitFullscreen;
      const video = page.elements.get("#native-video");
      video.readyState = 2; video.videoWidth = 3840; video.videoHeight = 2160;
      video.paused = true;
      video.play = () => { video.paused = false; video.invoke("play"); return Promise.resolve(); };
      video.pause = () => { video.paused = true; video.invoke("pause"); };
      video.webkitEnterFullscreen = () => video.invoke("webkitbeginfullscreen");
      video.requestVideoFrameCallback = () => 1; video.cancelVideoFrameCallback = () => {};
    },
  });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    nowMS = 500; context.currentTime = 10.3;
    const targetTime = context.sources[0].startedAt + 0.032;
    context.getOutputTimestamp = () => ({ contextTime: targetTime, performanceTime: nowMS });
    const video = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(video);
    await waitFor(() => typeof completeWrite === "function");
    await playback.page.elements.get("#fullscreen").invoke("click");
    const native = playback.page.elements.get("#native-video");
    native.pause();
    await nextTurn();
    completeWrite();
    await waitFor(() => video.frame.closed);
    assert.equal(stoppedTracks, 0, "native Pause must preserve the fullscreen video source");
    assert.equal(native.srcObject.tracks.length, 1);
    assert.equal(playback.page.elements.get("#video").context.frames.length, 0);
    assert.equal(playback.transport.posts.some(entry => entry.message.type === "close"), false);
    assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-credit" &&
      entry.message.kind === "video"), "a canceled write must return its old-epoch credit");
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-state", state: "paused" }));
    await nextTurn();
    native.play();
    await nextTurn();
    assert(playback.media.posts.some(entry => entry.message.type === "dvd-playback-resume"),
      "the native fullscreen Play control must resume the disc and audio clock");
    assert.equal(FakeAudioContext.instances[0].state, "running");
  } finally { playback.page.restore(); }
});

test("Blu-ray presentation uses audible output time when processing is ahead", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } } });
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    nowMS = 500;
    context.currentTime = 10.3;
    const targetTime = context.sources[0].startedAt + 0.032;
    context.getOutputTimestamp = () => ({ contextTime: targetTime, performanceTime: nowMS });
    const video = blurayVideoMessage({ ptsSeconds: 0.032 });
    playback.media.emitMessage(video);
    await waitFor(() => video.frame.closed);
    assert.equal(playback.page.elements.get("#video").context.frames.at(-1)?.frame, video.frame);
    assert.equal(video.frame.closeCalls, 1);
    playback.page.document.dispatch("keydown", { key: "F3", repeat: false });
    assert.match(playback.page.elements.get("#debug-overlay").textContent, /rendered=1 dropped=0/);
  } finally { playback.page.restore(); }
});

test("Blu-ray speaker latency does not consume the decoded-media lead limit", async () => {
  let nowMS = 0;
  const playback = await openPlaybackPage({ startPlayback: false,
    globalOverrides: { performance: { now: () => nowMS } } });
  const originalTimeout = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Map();
  try {
    playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
    playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
    playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
    playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
    const context = FakeAudioContext.instances[0];
    nowMS = 500;
    context.currentTime = 10.3;
    context.getOutputTimestamp = () => ({ contextTime: 8.35, performanceTime: nowMS });
    globalThis.setTimeout = (callback, delay) => {
      const token = {};
      timers.set(token, { callback, delay });
      return token;
    };
    globalThis.clearTimeout = token => {
      if (!timers.delete(token)) originalClear(token);
    };
    const video = blurayVideoMessage({ ptsSeconds: 0.4 });
    playback.media.emitMessage(video);
    assert.notEqual(playback.page.elements.get("#play-dvd").dataset.state, "failed");
    assert.equal(video.frame.closed, false);
    const [token, timer] = [...timers].find(([, item]) => Math.abs(item.delay - 2130) < 0.001);
    timers.delete(token);
    nowMS = 2630;
    context.currentTime = 12.43;
    context.getOutputTimestamp = () => ({ contextTime: 10.48, performanceTime: nowMS });
    await timer.callback();
    assert.equal(playback.page.elements.get("#video").context.frames.at(-1)?.frame, video.frame);
    assert.equal(video.frame.closeCalls, 1);

    const malformed = blurayVideoMessage({ ptsSeconds: 4.5 });
    playback.media.emitMessage(malformed);
    assert.equal(malformed.frame.closeCalls, 1);
    assert.equal(playback.page.elements.get("#play-dvd").dataset.state, "failed",
      "the decoded-media lead limit still rejects invalid timestamps");
  } finally {
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClear;
    playback.page.restore();
  }
});

test("unavailable or invalid output timestamps retain audio-clock fallback", async t => {
  for (const timestamp of [null, { contextTime: 0, performanceTime: 0 },
    { contextTime: NaN, performanceTime: 500 }, { contextTime: 10.1, performanceTime: -1 },
    { contextTime: 10.1, performanceTime: 5000 }, { contextTime: 20, performanceTime: 500 },
    { contextTime: 0.1, performanceTime: 500 }]) {
    await t.test(JSON.stringify(timestamp), async () => {
      let nowMS = 0;
      const playback = await openPlaybackPage({ startPlayback: false,
        globalOverrides: { performance: { now: () => nowMS } } });
      try {
        playback.media.emitMessage({ type: "disc-playback-detected", kind: "bluray", currentProfile: 0x40 });
        playback.media.emitMessage(playbackSnapshot({ type: "dvd-playback-started" }));
        playback.media.emitMessage({ type: "bluray-stream-info", stream: blurayStreamInfo() });
        playback.media.emitMessage(audioMessage({ ptsSeconds: 0, channels: 6 }));
        const context = FakeAudioContext.instances[0];
        nowMS = 500;
        context.currentTime = 10.3;
        context.getOutputTimestamp = () => timestamp;
        const video = blurayVideoMessage({ ptsSeconds: 0.032 });
        playback.media.emitMessage(video);
        assert.equal(video.frame.closed, true);
        assert.equal(playback.page.elements.get("#video").context.frames.length, 0);
      } finally { playback.page.restore(); }
    });
  }
});
