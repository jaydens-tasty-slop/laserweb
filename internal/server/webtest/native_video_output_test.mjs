import assert from "node:assert/strict";
import test from "node:test";
import { createNativeVideoOutput } from "../web/native-video-output.js";

function fixture({ blocked = false, constructionFails = false, playFails = false } = {}) {
  const writes = [];
  const completions = [];
  const presented = [];
  const timings = [];
  const callbacks = new Map();
  let nextCallback = 0;
  const video = {
    hidden: true,
    play() { return playFails ? Promise.reject(new Error("autoplay blocked")) : Promise.resolve(); },
    pause() {},
    requestVideoFrameCallback(callback) { callbacks.set(++nextCallback, callback); return nextCallback; },
    cancelVideoFrameCallback(id) { callbacks.delete(id); },
  };
  const canvas = { hidden: false };
  const writer = {
    write(frame) {
      writes.push(frame);
      return blocked ? new Promise(resolve => completions.push(resolve)) : Promise.resolve();
    },
    abort() { return Promise.resolve(); },
    releaseLock() {},
  };
  const tracks = [];
  class Generator {
    constructor(options) {
      if (constructionFails) throw new TypeError("unsupported");
      assert.equal(options.kind, "video");
      this.writable = { getWriter: () => writer };
      this.stopped = false;
      tracks.push(this);
    }
    stop() { this.stopped = true; }
  }
  class Stream { constructor(tracks) { this.tracks = tracks; } }
  const output = createNativeVideoOutput({
    video, canvas, Generator, Stream, nowFn: () => 100, onPresented: (count, timing) => {
      presented.push(count); timings.push(timing);
    },
  });
  const present = (count, mediaTime = 0, expectedDisplayTime = 0) => {
    const [id, callback] = callbacks.entries().next().value;
    callbacks.delete(id);
    callback(0, { presentedFrames: count, mediaTime, expectedDisplayTime });
  };
  return { output, video, canvas, writes, completions, presented, timings, callbacks, tracks, present };
}

test("native video counts compositor presentation and preserves normalized PTS", async () => {
  const f = fixture();
  const frame = { timestamp: 600_032_000 };
  assert.equal(await f.output.present(frame, 0.032), true);
  assert.deepEqual(f.writes, [frame]);
  assert.deepEqual(f.presented, []);
  assert.equal(f.canvas.hidden, true);
  assert.equal(f.video.hidden, false);
  f.present(1, 600.032, 500);
  assert.deepEqual(f.timings[0], { ptsSeconds: 0.032, expectedDisplayTime: 500 });
  f.present(4);
  assert.deepEqual(f.presented, [1, 3]);
  f.output.stop();
  assert.equal(f.tracks[0].stopped, true);
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.canvas.hidden, false);
});

test("native video bounds pending writes to two frame credits", async () => {
  const f = fixture({ blocked: true });
  const first = f.output.present({});
  const second = f.output.present({});
  assert.equal(f.output.pending, 2);
  await assert.rejects(f.output.present({}), /frame bound/);
  assert.equal(f.writes.length, 2);
  for (const complete of f.completions) complete();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(f.output.pending, 0);
  f.output.stop();
});

test("stopping ignores old writes and presentation callbacks", async () => {
  const f = fixture({ blocked: true });
  const pending = f.output.present({});
  const oldCallback = f.callbacks.values().next().value;
  f.output.stop();
  f.completions[0]();
  assert.equal(await pending, null);
  oldCallback(0, { presentedFrames: 1 });
  assert.deepEqual(f.presented, []);
  assert.equal(f.output.pending, 0);
});

test("unsupported native video construction preserves the canvas fallback", async () => {
  const f = fixture({ constructionFails: true });
  assert.equal(await f.output.present({}), false);
  assert.equal(f.output.available(), false);
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.video.hidden, true);
});

test("missing video element or generator leaves native output unavailable", async () => {
  const output = createNativeVideoOutput({ video: null, canvas: {}, Generator: undefined, Stream: undefined });
  assert.equal(output.available(), false);
  assert.equal(await output.present({}), false);
});

test("audio clock recovery preserves the track, pending writes and fullscreen source", async () => {
  const f = fixture({ blocked: true });
  const writing = f.output.present({ timestamp: 600_000_000 }, 0);
  const source = f.video.srcObject;
  f.present(1, 600, 116);
  assert.equal(f.output.presentationLeadMilliseconds, 16);
  f.output.resetTiming();
  assert.equal(f.output.presentationLeadMilliseconds, 0);
  assert.equal(f.output.active, true);
  assert.equal(f.output.pending, 1);
  assert.equal(f.video.srcObject, source);
  assert.equal(f.tracks.length, 1);
  assert.equal(f.tracks[0].stopped, false);
  f.completions.shift()();
  assert.equal(await writing, true);
  assert.equal(f.output.pending, 0);
  const second = f.output.present({ timestamp: 600_032_000 }, 0.032);
  f.present(2, 600.032, 120);
  assert.equal(f.timings.at(-1).ptsSeconds, 0.032);
  f.completions.shift()();
  assert.equal(await second, true);
  assert.equal(f.tracks.length, 1);
  f.output.stop();
});

test("pause retains the final video while stop restores the canvas", async () => {
  const f = fixture();
  await f.output.present({});
  const source = f.video.srcObject;
  f.output.stop({ clear: false });
  assert.equal(f.video.srcObject, source);
  assert.equal(f.video.hidden, false);
  assert.equal(f.canvas.hidden, true);
  f.output.stop();
  assert.equal(f.video.srcObject, null);
  assert.equal(f.video.hidden, true);
  assert.equal(f.canvas.hidden, false);
});

test("skipped compositor frames retain at most sixteen timestamp records", async () => {
  const f = fixture();
  for (let index = 0; index < 20; index++) {
    await f.output.present({ timestamp: 600_000_000 + index * 1000 }, index / 1000);
  }
  f.present(1, 600);
  assert.equal(f.timings[0].ptsSeconds, undefined, "an old skipped frame must be evicted");
  f.present(2, 600.019);
  assert.equal(f.timings[1].ptsSeconds, 0.019);
  f.output.stop();
});

test("native video smooths presentation latency and caps the lead at 50ms", async () => {
  const f = fixture();
  await f.output.present({ timestamp: 600_000_000 }, 0);
  f.present(1, 600, 116);
  assert.equal(f.output.presentationLeadMilliseconds, 16);
  await f.output.present({ timestamp: 600_001_000 }, 0.001);
  f.present(2, 600.001, 124);
  assert(Math.abs(f.output.presentationLeadMilliseconds - 16.8) < 0.001);
  for (let index = 2; index < 50; index++) {
    await f.output.present({ timestamp: 600_000_000 + index * 1000 }, index / 1000);
    f.present(index + 1, 600 + index / 1000, 1100);
    assert(f.output.presentationLeadMilliseconds <= 50);
  }
  f.output.stop();
  assert.equal(f.output.presentationLeadMilliseconds, 0);
});

test("a failed video play cancels accepted writes and restores canvas output", async () => {
  const f = fixture({ playFails: true });
  assert.equal(await f.output.present({}), null);
  assert.equal(f.output.available(), false);
  assert.equal(f.output.pending, 0);
  assert.equal(f.video.hidden, true);
  assert.equal(f.canvas.hidden, false);
});

function workerFixture({ blocked = false, manualTimers = false, playFails = false } = {}) {
  const workers = [], writes = [], tracks = [];
  const timers = new Map();
  class WorkerConstructor {
    constructor(url, options) { assert.equal(url.pathname.endsWith('/native-video-worker.js'),true);assert.equal(options.type,'module');workers.push(this); }
    terminate() {this.terminated=true;}
  }
  const video={hidden:true,play:()=>playFails?Promise.reject(new Error('autoplay blocked')):Promise.resolve(),pause(){},requestVideoFrameCallback:()=>1,cancelVideoFrameCallback(){}};
  const canvas={hidden:false};
  class Stream {constructor(tracks){this.tracks=tracks;}}
  const output=createNativeVideoOutput({video,canvas,Generator:null,Stream,WorkerConstructor,
    ...(manualTimers ? {setTimeoutFn: callback => {const id={};timers.set(id,callback);return id;},
      clearTimeoutFn: id => timers.delete(id)} : {})});
  function ready() {
    const track={kind:'video',stop(){this.stopped=true;}};tracks.push(track);
    workers.at(-1).onmessage({data:{type:'ready',track,writable:{getWriter:()=>({write:frame=>{writes.push(frame);return blocked?new Promise(()=>{}):Promise.resolve();},abort:()=>Promise.resolve(),releaseLock(){}})}}});
  }
  return {output,video,canvas,workers,tracks,writes,ready,timers};
}

test('Safari receives a worker generated track and writable without a canvas capture',async()=>{
  const f=workerFixture();
  const first=f.output.present({timestamp:0},0),second=f.output.present({timestamp:1},0.001);
  assert.equal(f.workers.length,1);
  f.ready();
  assert.deepEqual(await Promise.all([first,second]),[true,true]);
  assert.equal(f.writes.length,2);
  assert.equal(f.video.srcObject.tracks[0],f.tracks[0]);
  assert.equal(f.canvas.hidden,true);
  f.output.stop();
  assert.equal(f.workers[0].terminated,true);
  assert.equal(f.tracks[0].stopped,true);
});

test('stopping a worker output initialization cancels its owned frame',async()=>{
  const f=workerFixture();
  const pending=f.output.present({timestamp:0},0);
  f.output.stop();
  assert.equal(await pending,null);
  assert.equal(f.workers[0].terminated,true);
  assert.equal(f.output.active,false);
  assert.equal(f.canvas.hidden,false);
});

test('an unsupported worker generator retains canvas fallback',async()=>{
  const f=workerFixture();
  const pending=f.output.present({timestamp:0},0);
  f.workers[0].onmessage({data:{type:'unavailable',error:'NotSupportedError'}});
  assert.equal(await pending,false);
  assert.equal(f.output.available(),false);
  assert.equal(f.canvas.hidden,false);
});

test('a stalled worker sink releases startup writes and selects canvas',async()=>{
  const f=workerFixture({blocked:true,manualTimers:true});
  const pending=f.output.present({timestamp:0},0);f.ready();
  await Promise.resolve();
  for(const timeout of [...f.timers.values()])timeout();
  assert.equal(await pending,null);
  assert.equal(f.output.available(),false);
  assert.equal(f.output.pending,0);
  assert.equal(f.canvas.hidden,false);
  assert.equal(f.workers[0].terminated,true);
  assert.equal(f.timers.size,0);
});

test('an accepting worker sink must also present a frame',async()=>{
  const f=workerFixture({manualTimers:true});
  const pending=f.output.present({timestamp:0},0);f.ready();
  assert.equal(await pending,true);
  for(const timeout of [...f.timers.values()])timeout();
  assert.equal(f.output.available(),false);
  assert.equal(f.canvas.hidden,false);
  assert.equal(f.tracks[0].stopped,true);
});

test('a worker autoplay rejection cancels startup without dereferencing a stopped writer',async()=>{
  const f=workerFixture({playFails:true});
  const pending=f.output.present({timestamp:0},0);f.ready();
  assert.equal(await pending,null);
  assert.equal(f.output.available(),false);
  assert.equal(f.canvas.hidden,false);
});

test('deliberate pause does not time out a worker source before its first display',async()=>{
  const f=workerFixture({manualTimers:true});
  const pending=f.output.present({timestamp:0},0);f.ready();
  assert.equal(await pending,true);f.video.paused=true;
  for(const [id,timeout] of [...f.timers.entries()]){f.timers.delete(id);timeout();}
  assert.equal(f.output.available(),true);
  assert.equal(f.output.active,true);
  f.output.stop();assert.equal(f.timers.size,0);
});

test('presentation timestamps from another epoch use the callback performance clock',async()=>{
  const f=fixture();
  await f.output.present({timestamp:600_000_000},0);
  const [id,callback]=f.callbacks.entries().next().value;
  f.callbacks.delete(id);
  callback(116,{presentedFrames:1,mediaTime:600,expectedDisplayTime:-52_000_000});
  assert.equal(f.timings[0].expectedDisplayTime,116);
  assert.equal(f.output.presentationLeadMilliseconds,16);
  f.output.stop();
});
