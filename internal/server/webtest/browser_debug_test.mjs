import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserDebug } from "../debugweb/browser-debug.js";

const flush = async () => {for (let i = 0; i < 8; i++) await Promise.resolve();};

function fixture(evaluate = source => source) {
  let serial = 0, clock = 0, fetches = 0;
  const timers = new Map(), intervals = new Map(), sockets = [], calls = [];
  const host = new EventTarget(), doc = new EventTarget(), button = new EventTarget();
  button.dataset = {};
  button.remove = () => {button.removed = true;};
  doc.createElement = tag => {assert.equal(tag, "button"); return button;};
  doc.body = {append(value) {assert.equal(value, button);}};
  doc.hidden = false; doc.title = "LASERWEB test";
  class Socket extends EventTarget {
    static OPEN = 1;
    constructor(url, protocol) {
      super(); this.readyState = 0; this.sent = []; sockets.push(this);
      assert.equal(url, "wss://laserweb.test/ws/debug/browser");
      assert.equal(protocol, "laserweb.browser-debug.v1");
    }
    open() {this.readyState = 1; this.dispatchEvent(new Event("open"));}
    close() {this.readyState = 3; this.dispatchEvent(new Event("close"));}
    send(raw) {this.sent.push(JSON.parse(raw));}
    receive(message) {this.dispatchEvent(Object.assign(new Event("message"), {data: JSON.stringify(message)}));}
  }
  Object.assign(host, {
    document: doc, location: {href: "https://laserweb.test/?debug=1"},
    crypto: {randomUUID: () => "page-uuid"}, performance: {now: () => clock},
    setTimeout(callback, ms) {timers.set(++serial, {callback, ms}); return serial;},
    clearTimeout(id) {timers.delete(id);},
    setInterval(callback, ms) {intervals.set(++serial, {callback, ms}); return serial;},
    clearInterval(id) {intervals.delete(id);},
  });
  const api = createBrowserDebug({window: host, document: doc, WebSocket: Socket,
    fetch: async (_url, options) => {
      assert.equal(_url, "/api/v1/session"); assert.equal(options.credentials, "same-origin");
      fetches++; return {ok: true, json: async () => ({csrf_token: "test-csrf"})};
    },
    evaluate: source => {calls.push(source); return evaluate(source);},
  });
  async function ready(id = "connection-id") {
    await flush(); const socket = sockets.at(-1); socket.open();
    socket.receive({type: "ready", client_id: id}); return socket;
  }
  function evalCommand(socket, id, source, options = {}) {
    socket.receive({type: "eval", id, source, timeout_ms: 1000, ...options});
  }
  function runTimer(ms) {
    const entry = [...timers].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, `missing ${ms} ms timer`); timers.delete(entry[0]); entry[1].callback();
  }
  return {api, host, doc, button, calls, sockets, timers, intervals, ready, evalCommand, runTimer,
    advance: ms => {clock += ms;}, get fetches() {return fetches;}};
}

test("browser debug authenticates and routes results independently across clients", async () => {
  const first = fixture(), second = fixture();
  const a = await first.ready("first-client"), b = await second.ready("second-client");
  assert.equal(a.sent[0].type, "hello"); assert.equal(a.sent[0].csrf, "test-csrf");
  assert.equal(first.api.clientID, "first-client"); assert.equal(second.api.clientID, "second-client");
  first.evalCommand(a, "a", "first source"); second.evalCommand(b, "b", "second source");
  await flush();
  assert.equal(a.sent.find(x => x.type === "result").value, "first source");
  assert.equal(b.sent.find(x => x.type === "result").value, "second source");
  assert.deepEqual(first.calls, ["first source"]); assert.deepEqual(second.calls, ["second source"]);
  assert.equal("csrf" in first.api, false);
  first.api.stop(); second.api.stop();
});

test("browser debug awaits Promises and matches results that finish out of order", async () => {
  const resolvers = new Map();
  const f = fixture(source => new Promise(resolve => resolvers.set(source, resolve))), socket = await f.ready();
  f.evalCommand(socket, "one", "slow"); f.evalCommand(socket, "two", "fast");
  resolvers.get("fast")("fast value"); await flush();
  resolvers.get("slow")("slow value"); await flush();
  assert.deepEqual(socket.sent.filter(x => x.type === "result").map(x => [x.id, x.value]),
    [["two", "fast value"], ["one", "slow value"]]);
  f.api.stop();
});

test("browser debug reports throws, Promise rejections, undefined and serialization limits", async () => {
  const f = fixture(source => {
    if (source === "throw") throw Error("test throw");
    if (source === "reject") return Promise.reject(Error("test rejection"));
    if (source === "undefined") return undefined;
    if (source === "large") return "x".repeat(256 * 1024);
    const circular = {}; circular.self = circular; return circular;
  }), socket = await f.ready();
  for (const source of ["throw", "reject", "undefined", "large", "circular"]) f.evalCommand(socket, source, source);
  await flush();
  const result = Object.fromEntries(socket.sent.filter(x => x.type === "result").map(x => [x.id, x]));
  assert.match(result.throw.error, /test throw/); assert.match(result.reject.error, /test rejection/);
  assert.equal(result.undefined.ok, true); assert.equal(result.undefined.value, null); assert.equal(result.undefined.value_type, "undefined");
  assert.equal(result.large.ok, false); assert.match(result.large.error, /256 KiB/);
  assert.equal(result.circular.ok, false); assert.match(result.circular.error, /circular/i);
  f.api.stop();
});

test("browser debug queues gesture commands until a click and discards expired gestures", async () => {
  const f = fixture(), socket = await f.ready();
  f.evalCommand(socket, "gesture", "fullscreen source", {gesture: true});
  assert.equal(f.calls.length, 0); assert.equal(f.button.dataset.state, "armed");
  f.button.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, ["fullscreen source"]); await flush();
  f.evalCommand(socket, "expired", "never run", {gesture: true});
  f.advance(1100); f.button.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, ["fullscreen source"]);
  assert.match(socket.sent.find(x => x.id === "expired").error, /timed out/);
  f.api.stop();
});

test("browser debug bounds pending commands and ignores cancelled/late results", async () => {
  const resolvers = [];
  const f = fixture(() => new Promise(resolve => resolvers.push(resolve))), socket = await f.ready();
  for (let i = 0; i < 9; i++) f.evalCommand(socket, String(i), "pending");
  assert.equal(f.calls.length, 8);
  assert.match(socket.sent.find(x => x.id === "8").error, /queue is full/);
  socket.receive({type: "cancel", id: "0"}); resolvers[0]("late"); await flush();
  assert.equal(socket.sent.some(x => x.type === "result" && x.id === "0"), false);
  f.runTimer(1000); await flush();
  assert.match(socket.sent.find(x => x.type === "result" && x.id === "1").error, /timed out/);
  resolvers[1]("too late"); await flush();
  assert.equal(socket.sent.filter(x => x.type === "result" && x.id === "1").length, 1);
  f.api.stop();
});

test("browser debug reconnects with a fresh session and clears old work on disconnect", async () => {
  let resolve;
  const f = fixture(() => new Promise(done => {resolve = done;})), old = await f.ready("old");
  f.evalCommand(old, "old-command", "pending"); old.close();
  assert.equal(f.api.status, "disconnected"); assert.equal(f.api.clientID, null);
  f.runTimer(1000); const current = await f.ready("new");
  assert.equal(f.fetches, 2); assert.equal(f.api.clientID, "new");
  resolve("late old value"); await flush();
  assert.equal(current.sent.some(x => x.type === "result"), false);
  f.doc.hidden = true; f.doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(current.sent.at(-1).visible, false);
  f.api.stop(); assert.equal(f.timers.size, 0); assert.equal(f.intervals.size, 0); assert.equal(f.button.removed, true);
});

test("browser debug retains only a bounded list of errors", async () => {
  const f = fixture(); await f.ready();
  for (let i = 0; i < 40; i++) f.host.dispatchEvent(Object.assign(new Event("error"), {message: `error-${i}`}));
  assert.equal(f.api.errors.length, 32); assert.equal(f.api.errors[0].message, "error-8");
  f.api.stop();
});
