import assert from "node:assert/strict";
import test from "node:test";
import { createBundledVideoOutput } from "../web/bundled-video-output.js";

function fixture({ blocked = false, supported = true, bytes = 64, onAppend = () => {}, onSeek = () => {} } = {}) {
  const sources = [], revoked = [], presented = [], callbacks = new Map();
  const listeners = new Map();
  let serial = 0;
  const video = {
    hidden: true, currentTime: 0, error: null, srcObject: null,
    muted: true, playsInline: false, disableRemotePlayback: false,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    play: () => Promise.resolve(), pause() {}, load() {},
    removeAttribute() {},
    addEventListener(name, callback) { listeners.set(name, callback); },
    requestVideoFrameCallback(callback) { callbacks.set(++serial, callback); return serial; },
    cancelVideoFrameCallback(id) { callbacks.delete(id); },
    set src(value) { this.url = value; queueMicrotask(() => sources.at(-1).open()); },
  };
  class Buffer extends EventTarget {
    constructor() { super(); this.updating = false; this.writes = []; }
    appendBuffer(value) { this.updating = true; this.writes.push(Uint8Array.from(value)); onAppend(this.writes.length, video); if (!blocked) queueMicrotask(() => this.complete()); }
    remove() { this.updating = true; queueMicrotask(() => this.complete()); }
    complete() { this.updating = false; this.dispatchEvent(new Event("updateend")); }
    abort() { this.updating = false; }
  }
  class Source extends EventTarget {
    static isTypeSupported() { return supported; }
    constructor() { super(); this.readyState = "closed"; this.buffer = new Buffer(); sources.push(this); }
    open() { this.readyState = "open"; this.dispatchEvent(new Event("sourceopen")); }
    addSourceBuffer(type) { this.type = type; return this.buffer; }
    endOfStream() { this.readyState = "ended"; }
  }
  const canvas = { hidden: false };
  const output = createBundledVideoOutput({ video, canvas, Source, maximumSegmentBytes: bytes,
    URL: { createObjectURL: () => `blob:fixture-${sources.length}`, revokeObjectURL: value => revoked.push(value) },
    onPresented: count => presented.push(count),
    onSeek,
  });
  return { output, video, canvas, sources, revoked, callbacks, presented,
    seek(position) { video.currentTime = position; listeners.get("seeking")?.(); },
    start: () => output.start({ mimeType: 'video/mp4; codecs="avc1.640028, opus"', durationSeconds: 10 }),
  };
}

test("bundled output sends timestamped segments to one native media clock", async () => {
  const f = fixture();
  assert.equal(await f.start(), true);
  assert.equal(f.video.disableRemotePlayback, true);
  assert.equal(f.video.muted, false);
  assert.equal(f.video.playsInline, true);
  assert.equal(f.canvas.hidden, true);
  const data = new Uint8Array(8).fill(9);
  await f.output.append(data);
  await f.output.append(data);
  assert.equal(f.sources[0].buffer.mode, "segments");
  assert.equal(f.sources[0].buffer.writes.length, 2);
  assert.deepEqual(data, new Uint8Array(8).fill(9));
  await f.output.finish();
  assert.equal(f.sources[0].readyState, "ended");
  assert.equal(f.output.snapshot().pending, 0);
  assert.equal(f.output.snapshot().maximumPendingBytes, 8);
  f.output.stop();
  assert.equal(f.video.srcObject, null);
  assert.equal(f.video.hidden, true);
  assert.equal(f.video.muted, true);
  assert.equal(f.video.disableRemotePlayback, false);
  assert.equal(f.video.playsInline, false);
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.callbacks.size, 0);
  assert.deepEqual(f.revoked, ["blob:fixture-1"]);
});

test("a full native buffer trims played media, lowers read-ahead and retries", async () => {
  const removed = [], diagnostics = [];
  let refusals = 2;
  const video = {
    hidden: true, currentTime: 0, error: null, srcObject: null, muted: true, playsInline: false,
    disableRemotePlayback: false, buffered: { length: 1, start: () => 0, end: () => 8 },
    play: () => Promise.resolve(), pause() {}, load() {}, removeAttribute() {}, addEventListener() {},
    set src(value) { queueMicrotask(() => source.open()); },
  };
  let source = null;
  class Buffer extends EventTarget {
    constructor() { super(); this.updating = false; this.writes = 0; }
    appendBuffer() {
      if (refusals > 0) {
        refusals -= 1;
        throw new DOMException("The SourceBuffer is full", "QuotaExceededError");
      }
      this.writes += 1; queueMicrotask(() => this.dispatchEvent(new Event("updateend")));
    }
    remove(start, end) { removed.push([start, end]); queueMicrotask(() => this.dispatchEvent(new Event("updateend"))); }
  }
  class Source extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = "closed"; this.buffer = new Buffer(); source = this; }
    open() { this.readyState = "open"; this.dispatchEvent(new Event("sourceopen")); }
    addSourceBuffer() { return this.buffer; }
  }
  const output = createBundledVideoOutput({ video, Source, quotaWaitMilliseconds: 1,
    URL: { createObjectURL: () => "blob:quota", revokeObjectURL() {} },
    onDiagnostic: (kind, detail) => diagnostics.push([kind, detail]) });
  await output.start({ mimeType: 'video/mp4; codecs="avc1.640029, opus"', durationSeconds: 60, autoplay: false });
  video.currentTime = 3;
  video.buffered = { length: 1, start: () => 0, end: () => 5.5 };
  await output.append(new Uint8Array(8));
  assert.equal(source.buffer.writes, 1, "the refused segment is appended once space exists");
  assert.deepEqual(removed.at(-1), [0, 2.75], "media already played is trimmed on a full buffer");
  assert.equal(output.snapshot().quotaEvents, 1);
  assert.equal(output.snapshot().aheadLimitSeconds, 1.875, "read-ahead shrinks to 75% of what the buffer held");
  assert.deepEqual(diagnostics.filter(([kind]) => kind === "quota"),
    [["quota", { events: 1, bufferedAheadSeconds: 2.5, aheadLimitSeconds: 1.88 }]]);
  output.stop();
});

test("a persistently full native buffer still fails after the retry bound", async () => {
  const video = {
    hidden: true, currentTime: 0, error: null, srcObject: null, muted: true, playsInline: false,
    disableRemotePlayback: false, buffered: { length: 0, start: () => 0, end: () => 0 },
    play: () => Promise.resolve(), pause() {}, load() {}, removeAttribute() {}, addEventListener() {},
    set src(value) { queueMicrotask(() => source.open()); },
  };
  let source = null;
  class Buffer extends EventTarget {
    appendBuffer() { throw new DOMException("The SourceBuffer is full", "QuotaExceededError"); }
    remove() { queueMicrotask(() => this.dispatchEvent(new Event("updateend"))); }
  }
  class Source extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = "closed"; this.buffer = new Buffer(); source = this; }
    open() { this.readyState = "open"; this.dispatchEvent(new Event("sourceopen")); }
    addSourceBuffer() { return this.buffer; }
  }
  const output = createBundledVideoOutput({ video, Source, quotaWaitMilliseconds: 1, quotaRetryLimit: 3,
    URL: { createObjectURL: () => "blob:full", revokeObjectURL() {} } });
  await output.start({ mimeType: 'video/mp4; codecs="avc1.640029, opus"', durationSeconds: 60, autoplay: false });
  await assert.rejects(output.append(new Uint8Array(8)), { name: "QuotaExceededError" });
  output.stop();
});

test("unsupported bundled codecs select the existing rendering fallback", async () => {
  const f = fixture({ supported: false });
  assert.equal(await f.start(), false);
  assert.equal(f.sources.length, 0);
  assert.equal(f.video.hidden, true);
  assert.equal(f.canvas.hidden, false);
});

test("native seek begins at the requested common track time", async () => {
  const f = fixture();
  await f.output.start({mimeType: 'video/mp4; codecs="avc1.640028, opus"', durationSeconds: 10, startSeconds: 5.03, autoplay: false});
  assert.equal(f.video.currentTime, 5.03);
  assert.equal(f.output.active, true);
  f.output.stop();
  assert.equal(f.output.active, false);
});

test("Safari seek preroll refills after the early native position resets to zero", async () => {
  const f = fixture({onAppend(count, video) {
    video.buffered = {length: 1, start: () => 543.716666667,
      end: () => count === 1 ? 543.937333333 : 548.6};
  }});
  try {
    await f.output.start({mimeType: 'video/mp4; codecs="hvc1.2.4.L153.B0, fpcm"',
      durationSeconds: 3600, startSeconds: 548.33398076, autoplay: false});
    f.video.currentTime = 0;
    await f.output.append(new Uint8Array(8));
    assert.equal(f.video.currentTime, 0, "wait until both tracks cover the requested position");
    await Promise.race([f.output.append(new Uint8Array(8)), new Promise((_, reject) =>
      setTimeout(() => reject(new Error("seek preroll blocked by the native buffer limit")), 500))]);
    assert.equal(f.video.currentTime, 548.33398076);
    assert.ok(f.output.snapshot().bufferedAheadSeconds > 0);
    assert.equal(f.output.snapshot().pending, 0);
    f.video.currentTime = 549;
    await f.output.append(new Uint8Array(8));
    assert.equal(f.video.currentTime, 549, "a completed startup seek does not override later playback");
  } finally { f.output.stop(); }
});

test("native seeking outside buffered media reaches the disc reader without echoing startup", async () => {
  const seeks = [];
  const f = fixture({onSeek: time => seeks.push(time)});
  await f.output.start({mimeType: 'video/mp4; codecs="avc1.640028, opus"',
    durationSeconds: 120, startSeconds: 10});
  f.seek(10);
  assert.deepEqual(seeks, [], "startup positioning stays inside the output helper");
  f.video.buffered = {length: 1, start: () => 9, end: () => 16};
  await f.output.append(new Uint8Array(8));
  f.seek(12);
  assert.deepEqual(seeks, [], "buffered seeks keep the same media source and common clock");
  f.seek(60);
  assert.deepEqual(seeks, [60]);
  f.seek(NaN); f.seek(-1); f.seek(121);
  assert.deepEqual(seeks, [60]);
  f.output.stop();
  f.seek(45);
  assert.deepEqual(seeks, [60], "a retired output cannot seek a new disc session");
});

test("bundled output bounds segment count and bytes and cancels pending work", async () => {
  const f = fixture({ blocked: true, bytes: 24 });
  await f.start();
  const first = f.output.append(new Uint8Array(8));
  const second = f.output.append(new Uint8Array(8));
  await assert.rejects(f.output.append(new Uint8Array(8)), /pending segment bound/);
  await assert.rejects(f.output.append(new Uint8Array(25)), /byte bound/);
  assert.equal(f.output.snapshot().pending, 2);
  assert.equal(f.output.snapshot().pendingBytes, 16);
  f.output.stop();
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(f.output.snapshot().pendingBytes, 0);
});

test("a retired append cannot decrement the new playback generation", async () => {
  const f = fixture({ blocked: true });
  await f.start();
  const old = f.output.append(new Uint8Array(8));
  await new Promise(resolve => setTimeout(resolve, 0));
  const rejection = assert.rejects(old, { name: "AbortError" });
  await f.start();
  const current = f.output.append(new Uint8Array(8));
  await rejection;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.output.snapshot().pending, 1);
  f.sources.at(-1).buffer.complete();
  await current;
  assert.equal(f.output.snapshot().pending, 0);
  f.output.stop();
});

test("source-buffer errors reject the append and retain no pending bytes", async () => {
  const f = fixture({ blocked: true });
  await f.start();
  const writing = f.output.append(new Uint8Array(8));
  await new Promise(resolve => setTimeout(resolve, 0));
  f.sources[0].buffer.dispatchEvent(new Event("error"));
  await assert.rejects(writing, /rejected an encoded segment/);
  assert.equal(f.output.snapshot().pendingBytes, 0);
  f.output.stop();
});

test("native presentation counts reflect compositor callbacks", async () => {
  const f = fixture();
  await f.start();
  for (const count of [1, 4]) {
    const [id, callback] = f.callbacks.entries().next().value;
    f.callbacks.delete(id);
    callback(0, { presentedFrames: count });
  }
  assert.deepEqual(f.presented, [1, 3]);
  f.output.stop();
});

test("stopping cancels a producer waiting for browser buffer headroom", async () => {
  const f = fixture();
  await f.start();
  f.video.buffered = { length: 1, start: () => 0, end: () => 20 };
  const waiting = f.output.append(new Uint8Array(8));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.sources[0].buffer.writes.length, 0);
  f.output.stop();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(f.output.snapshot().pending, 0);
});

test("buffer diagnostics report playable headroom without hiding a gap", async () => {
  const f = fixture();
  await f.start();
  f.video.currentTime = 1;
  f.video.buffered = {length: 2, start: i => [0, 4][i], end: i => [2, 5][i]};
  assert.equal(f.output.snapshot().bufferedAheadSeconds, 1);
  f.video.currentTime = 3;
  assert.equal(f.output.snapshot().bufferedAheadSeconds, 0);
  f.output.stop();
});
