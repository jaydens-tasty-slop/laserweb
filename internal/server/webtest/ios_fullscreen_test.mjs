import assert from "node:assert/strict";
import test from "node:test";
import { createIOSFullscreen, createNativeMediaSession } from "../web/ios-fullscreen.js";

function fixture() {
  const video = new EventTarget();
  Object.assign(video, { readyState: 0, videoWidth: 0, videoHeight: 0,
    webkitSupportsFullscreen: false, hidden: true, playCalls: 0, enterCalls: 0,
    paused: true,
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; }, webkitEnterFullscreen() { this.enterCalls++; }, webkitExitFullscreen() {},
  });
  const track = { stops: 0, requestFrame() {}, stop() { this.stops++; } };
  const canvas = { captures: 0, captureStream() { this.captures++; return { getTracks: () => [track] }; } };
  const diagnostics = [];
  const timers = new Map();
  let serial = 0;
  const fullscreen = createIOSFullscreen({ video, canvas,
    onDiagnostic: (stage, details) => diagnostics.push({ stage, ...details }),
    setTimeoutFn: callback => { timers.set(++serial, callback); return serial; },
    clearTimeoutFn: id => timers.delete(id),
  });
  function load() {
    Object.assign(video, { readyState: 4, videoWidth: 720, videoHeight: 480, webkitSupportsFullscreen: true });
    video.dispatchEvent(new Event("loadeddata"));
  }
  return { video, canvas, track, fullscreen, timers, diagnostics, load };
}

test("iOS video is prepared before the gesture, and entry is confirmed by the native event", async () => {
  const f = fixture();
  f.fullscreen.prepare();
  f.fullscreen.prepare();
  assert.equal(f.canvas.captures, 1);
  assert.equal(f.video.muted, true);
  assert.equal(f.video.playsInline, true);
  assert.equal(f.fullscreen.enter(), false);
  assert.equal(f.video.enterCalls, 0, "an unprepared media player cannot enter native fullscreen");
  f.load();
  const play = new Promise(() => {});
  f.video.play = () => play;
  assert.equal(f.fullscreen.enter(), true);
  assert.equal(f.video.enterCalls, 1, "entry happens synchronously, without awaiting play and losing the gesture");
  assert.equal(f.fullscreen.active, false);
  assert.equal(f.fullscreen.snapshot().phase, "requesting");
  assert.equal(f.fullscreen.enter(), false, "a second tap cannot start an overlapping transition");
  f.video.dispatchEvent(new Event("webkitbeginfullscreen"));
  assert.equal(f.fullscreen.active, true);
  assert.equal(f.timers.size, 0);
  f.video.dispatchEvent(new Event("webkitendfullscreen"));
  assert.equal(f.fullscreen.active, false);
  assert.equal(f.fullscreen.snapshot().phase, "ready");
  assert.equal(f.canvas.captures, 1, "exit retains the prepared stream for the next gesture");
  f.fullscreen.stop();
  assert.equal(f.video.srcObject, null);
  assert.equal(f.video.hidden, true);
  assert.equal(f.track.stops, 1);
});

test("native pause/play controls reach playback without reflecting programmatic changes back", () => {
  const video = new EventTarget();
  const changes = [];
  Object.assign(video, { readyState: 4, videoWidth: 720, videoHeight: 480,
    webkitSupportsFullscreen: true, paused: true,
    play() { this.paused = false; this.dispatchEvent(new Event("play")); return Promise.resolve(); },
    pause() { this.paused = true; this.dispatchEvent(new Event("pause")); },
    webkitEnterFullscreen() { this.dispatchEvent(new Event("webkitbeginfullscreen")); },
    webkitExitFullscreen() {},
  });
  const fullscreen = createIOSFullscreen({ video,
    canvas: { captureStream: () => ({ getTracks: () => [] }) },
    onPlaybackChange: paused => changes.push(paused),
  });
  fullscreen.prepare();
  fullscreen.enter();
  video.pause();
  video.play();
  assert.deepEqual(changes, [true, false]);
  fullscreen.syncPaused(true);
  fullscreen.syncPaused(false);
  assert.deepEqual(changes, [true, false], "UI updates must not echo commands");
  fullscreen.stop();
  assert.deepEqual(changes, [true, false], "teardown must not request a new pause");
});

test("the capture raster corrects anamorphic DVD pixels and adapts to square-pixel UHD", () => {
  const source = { captureStream() {} };
  const draws = [];
  const mirror = { width: 0, height: 0,
    getContext: () => ({ drawImage: (...args) => draws.push(args) }),
    captureStream: () => ({ getTracks: () => [] }),
  };
  const video = new EventTarget();
  video.webkitEnterFullscreen = () => {};
  const fullscreen = createIOSFullscreen({ video, canvas: source, createCanvas: () => mirror });
  fullscreen.updateFrame({ width: 720, height: 480, sampleAspectRatio: { numerator: 32, denominator: 27 } });
  assert.equal(mirror.width, 853);
  assert.equal(mirror.height, 480);
  assert.deepEqual(draws.at(-1), [source, 0, 0, 853, 480]);
  fullscreen.updateFrame({ width: 720, height: 480, sampleAspectRatio: { numerator: 8, denominator: 9 } });
  assert.equal(mirror.width, 720);
  assert.equal(mirror.height, 540);
  fullscreen.updateFrame({ width: 3840, height: 2160, sampleAspectRatio: { numerator: 1, denominator: 1 } });
  assert.equal(mirror.width, 3840);
  assert.equal(mirror.height, 2160);
});

test("native frames are captured manually from the decoded frame and restored inline only on exit", () => {
  const operations = [];
  const inlineDraws = [];
  const source = { width: 720, height: 480, captureStream() {},
    getContext: () => ({ drawImage: (...args) => inlineDraws.push(args) }) };
  const track = { requestFrame: () => operations.push("request"), stop() {} };
  const mirror = { width: 0, height: 0,
    getContext: () => ({ drawImage: (...args) => operations.push(args) }),
    captureStream(rate) { operations.push(["capture", rate]); return { getVideoTracks: () => [track], getTracks: () => [track] }; },
  };
  const video = new EventTarget();
  Object.assign(video, { readyState: 4, videoWidth: 853, videoHeight: 480,
    webkitSupportsFullscreen: true, play: () => Promise.resolve(), pause() {},
    webkitEnterFullscreen() { this.dispatchEvent(new Event("webkitbeginfullscreen")); },
    webkitExitFullscreen() {},
  });
  const fullscreen = createIOSFullscreen({ video, canvas: source, createCanvas: () => mirror });
  const geometry = { width: 720, height: 480, durationSeconds: 1 / 24,
    sampleAspectRatio: { numerator: 32, denominator: 27 } };
  fullscreen.updateFrame(geometry);
  fullscreen.prepare();
  video.dispatchEvent(new Event("loadeddata"));
  assert(operations.some(value => Array.isArray(value) && value[0] === "capture" && value[1] === 0));
  assert.equal(fullscreen.snapshot().captureMode, "manual");
  const copies = fullscreen.snapshot().copiedFrames;
  fullscreen.updateFrame(geometry);
  assert.equal(fullscreen.snapshot().copiedFrames, copies, "ready inline playback must not copy every frame");
  fullscreen.enter();
  const frame = { decoded: true };
  assert.equal(fullscreen.presentFrame(frame, geometry), true);
  assert.deepEqual(operations.slice(-2), ["request", [frame, 0, 0, 853, 480]],
    "request before painting and draw from the decoded frame directly");
  assert.equal(inlineDraws.length, 0);
  assert.equal(fullscreen.snapshot().directFrames, 1);
  video.dispatchEvent(new Event("webkitendfullscreen"));
  assert.deepEqual(inlineDraws, [[mirror, 0, 0, 720, 480]], "exit restores the last picture even when paused");
  assert.equal(fullscreen.presentFrame(frame, geometry), false, "subsequent frames return to normal inline presentation");
  fullscreen.stop();
});

test("capture without requestFrame uses the source cadence and releases its probe stream", () => {
  const rates = [];
  let stops = 0;
  const track = { stop() { stops++; } };
  const source = { captureStream(rate) { rates.push(rate); return { getTracks: () => [track] }; } };
  const mirror = { width: 0, height: 0, captureStream: source.captureStream,
    getContext: () => ({ drawImage() {} }) };
  const video = new EventTarget();
  Object.assign(video, { webkitEnterFullscreen() {}, play: () => Promise.resolve(), pause() {} });
  const fullscreen = createIOSFullscreen({ video, canvas: source, createCanvas: () => mirror });
  fullscreen.updateFrame({ width: 1920, height: 1080, durationSeconds: 1 / 24,
    sampleAspectRatio: { numerator: 1, denominator: 1 } });
  fullscreen.prepare();
  assert.deepEqual(rates, [0, 24]);
  assert.equal(stops, 1, "unsupported manual capture must not leak an extra stream");
  assert.equal(fullscreen.snapshot().captureMode, "automatic");
  fullscreen.stop();
  assert.equal(stops, 2);
});

test("Media Session reports the disc timeline, tolerates unsupported actions, and clears stale controls", () => {
  const handlers = new Map();
  const positions = [];
  const actions = [];
  let time = 0;
  const session = { setActionHandler(action, handler) {
    if (action === "stop") throw new DOMException("unsupported", "NotSupportedError");
    handlers.set(action, handler);
  }, setPositionState: state => positions.push(state) };
  const controls = createNativeMediaSession({ session, now: () => time,
    MediaMetadata: class { constructor(value) { Object.assign(this, value); } },
    onAction: (action, details) => actions.push([action, details]),
  });
  const state = { active: true, paused: false, seekable: true, duration: 600,
    position: 100, rate: 1, title: 2, titleCount: 3, kind: "dvd" };
  controls.update(state);
  assert.equal(session.playbackState, "playing");
  assert.equal(session.metadata.title, "DVD · Title 2");
  assert.deepEqual(positions.at(-1), { duration: 600, position: 100, playbackRate: 1 });
  handlers.get("seekto")({ seekTime: 250 });
  handlers.get("pause")({});
  assert.deepEqual(actions, [["seekto", { seekTime: 250 }], ["pause", {}]]);
  controls.update({ ...state, position: 100.1 });
  assert.equal(positions.length, 1, "frame-by-frame position updates are throttled");
  controls.update({ ...state, position: 250 });
  assert.equal(positions.at(-1).position, 250, "seek discontinuities publish immediately");
  controls.update({ ...state, paused: true });
  assert.equal(session.playbackState, "paused");
  time = 1200;
  controls.update({ ...state, active: false });
  assert.equal(session.playbackState, "none");
  assert.equal(session.metadata, null);
  assert.equal(handlers.get("seekto"), null);
  assert.equal(positions.at(-1), undefined);
});

test("native rejection and missing confirmation clear transition state and allow another tap", () => {
  const f = fixture();
  f.fullscreen.prepare();
  f.load();
  f.video.webkitEnterFullscreen = () => { throw new DOMException("not permitted", "InvalidStateError"); };
  assert.equal(f.fullscreen.enter(), false);
  assert.equal(f.fullscreen.active, false);
  assert.equal(f.fullscreen.snapshot().phase, "failed");
  assert.equal(f.fullscreen.snapshot().lastError, "InvalidStateError");
  assert.equal(f.diagnostics.at(-1).stage, "enter");
  f.video.webkitEnterFullscreen = () => {};
  assert.equal(f.fullscreen.enter(), true);
  [...f.timers.values()][0]();
  assert.equal(f.fullscreen.snapshot().lastError, "TimeoutError");
  assert.equal(f.fullscreen.active, false);
  assert.equal(f.fullscreen.enter(), true);
  f.fullscreen.stop();
  assert.equal(f.timers.size, 0);
  assert.equal(f.track.stops, 1);
});

test("rejected play and late callbacks from a stopped stream cannot leave fullscreen active", async () => {
  const f = fixture();
  let reject;
  f.video.play = () => new Promise((_, decline) => { reject = decline; });
  f.fullscreen.prepare();
  f.load();
  reject(new DOMException("play blocked", "NotAllowedError"));
  await Promise.resolve();
  assert.equal(f.fullscreen.snapshot().lastError, "NotAllowedError");
  assert.equal(f.fullscreen.active, false);
  f.fullscreen.stop();
  f.video.dispatchEvent(new Event("webkitbeginfullscreen"));
  assert.equal(f.fullscreen.active, false);
  assert.equal(f.fullscreen.snapshot().phase, "idle");
});
