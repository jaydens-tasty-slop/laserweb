import assert from "node:assert/strict";
import test from "node:test";

import {
  CORNER_EFFECT_MS,
  DEFAULT_IDLE_MS,
  createIdleScreensaver,
  stepBounce,
} from "../web/idle-screensaver.js";

class FakeEventTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type, details = {}) {
    const event = {
      type,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...details,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return event;
  }

  count(type) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeMotionQuery extends FakeEventTarget {
  constructor(matches = false) {
    super();
    this.matches = matches;
  }

  set(matches) {
    this.matches = matches;
    this.dispatch("change");
  }
}

class FakeElement {
  constructor(width, height) {
    this.hidden = true;
    this.style = {
      transform: "initial-transform",
      filter: "initial-filter",
      backgroundColor: "initial-background",
    };
    this.rect = { width, height };
    this.attributes = new Map();
    this.layoutReads = 0;
  }

  get offsetWidth() {
    this.layoutReads += 1;
    return this.rect.width;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }
}

class FakeScheduler {
  constructor() {
    this.time = 0;
    this.serial = 0;
    this.timers = new Map();
    this.frames = new Map();
  }

  now = () => this.time;

  setTimer = (callback, delay) => {
    const id = ++this.serial;
    this.timers.set(id, { callback, at: this.time + delay });
    return id;
  };

  clearTimer = id => this.timers.delete(id);

  requestFrame = callback => {
    const id = ++this.serial;
    this.frames.set(id, callback);
    return id;
  };

  cancelFrame = id => this.frames.delete(id);

  advance(ms) {
    this.time += ms;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= this.time)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (due === undefined) break;
      this.timers.delete(due[0]);
      due[1].callback();
    }
  }

  draw(ms) {
    this.time += ms;
    const pending = [...this.frames.values()];
    this.frames.clear();
    for (const callback of pending) callback(this.time);
  }
}

function buildController({ randomValues = [0.25, 0.5, 0.75, 0.25, 0], reduced = false } = {}) {
  const scheduler = new FakeScheduler();
  const events = new FakeEventTarget();
  const motionQuery = new FakeMotionQuery(reduced);
  const container = new FakeElement(100, 100);
  const logo = new FakeElement(20, 20);
  let randomIndex = 0;
  const controller = createIdleScreensaver({
    container,
    logo,
    activityTarget: events,
    resizeTarget: events,
    motionQuery,
    now: scheduler.now,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    requestFrame: scheduler.requestFrame,
    cancelFrame: scheduler.cancelFrame,
    random: () => randomValues[randomIndex++ % randomValues.length],
    speed: 100,
  });
  return { scheduler, events, motionQuery, container, logo, controller };
}

test("stepBounce reflects at walls and accounts for wall and corner collisions", () => {
  assert.deepEqual(
    stepBounce({ x: 90, y: 10, vx: 20, vy: -20 }, { maxX: 100, maxY: 100 }, 1000),
    { x: 90, y: 10, vx: -20, vy: 20, collisions: 2, cornerHit: true },
  );
  assert.deepEqual(
    stepBounce({ x: 25, y: 25, vx: 100, vy: 0 }, { maxX: 50, maxY: 50 }, 2000),
    { x: 25, y: 25, vx: 100, vy: 0, collisions: 4, cornerHit: false },
  );
  assert.deepEqual(
    stepBounce({ x: 90, y: 20, vx: 20, vy: -20 }, { maxX: 100, maxY: 100 }, 1000),
    { x: 90, y: 0, vx: -20, vy: 20, collisions: 2, cornerHit: false },
  );
  assert.deepEqual(
    stepBounce({ x: 0, y: 5, vx: -10, vy: 10 }, { maxX: 10, maxY: 10 }, 0),
    { x: 0, y: 5, vx: -10, vy: 10, collisions: 0, cornerHit: false },
  );
});

test("stepBounce validates inputs and keeps an oversized-logo axis recoverable", () => {
  assert.deepEqual(
    stepBounce({ x: 12, y: 4, vx: -5, vy: 5 }, { maxX: 0, maxY: 10 }, 100),
    { x: 0, y: 4.5, vx: -5, vy: 5, collisions: 0, cornerHit: false },
  );
  assert.throws(() => stepBounce(null, {}, 1), /required/);
  assert.throws(
    () => stepBounce({ x: 0, y: 0, vx: 1, vy: 1 }, { maxX: -1, maxY: 1 }, 1),
    /must not be negative/,
  );
  assert.throws(
    () => stepBounce({ x: Number.NaN, y: 0, vx: 1, vy: 1 }, { maxX: 1, maxY: 1 }, 1),
    /state.x must be finite/,
  );
});

test("controller starts at home and marks an exact corner hit for a short effect", () => {
  const page = buildController({ randomValues: [0] });
  page.controller.start();
  assert.equal(DEFAULT_IDLE_MS, 10 * 60_000);
  assert.equal(page.container.hidden, true);
  assert.equal(page.container.attributes.get("data-screensaver-state"), "inactive");
  assert.equal(page.container.attributes.get("data-corner-hit"), "false");
  page.scheduler.advance(DEFAULT_IDLE_MS - 1);
  assert.equal(page.controller.active, false);
  page.scheduler.advance(1);
  assert.equal(page.controller.active, true);
  assert.equal(page.container.hidden, false);
  assert.equal(page.container.attributes.get("aria-hidden"), "false");
  assert.equal(page.container.attributes.get("data-screensaver-state"), "active");
  assert.equal(page.logo.style.transform, "translate3d(0.00px, 0.00px, 0)");
  assert.equal(page.logo.style.filter, "hue-rotate(0deg) saturate(1.35)");
  assert.equal(page.scheduler.frames.size, 1);

  for (let frame = 0; frame < 8; frame += 1) page.scheduler.draw(100);
  assert.equal(page.logo.style.transform, "translate3d(80.00px, 80.00px, 0)");
  assert.equal(page.logo.style.filter, "hue-rotate(122deg) saturate(1.35)");
  assert.equal(page.container.attributes.get("data-corner-hit"), "true");
  assert.equal(page.scheduler.frames.size, 1);

  page.scheduler.advance(CORNER_EFFECT_MS - 1);
  assert.equal(page.container.attributes.get("data-corner-hit"), "true");
  page.scheduler.advance(1);
  assert.equal(page.container.attributes.get("data-corner-hit"), "false");
});

test("input and playback hide the screensaver immediately", () => {
  const page = buildController();
  page.controller.start();
  page.scheduler.advance(DEFAULT_IDLE_MS);
  assert.equal(page.controller.active, true);
  page.scheduler.draw(100);

  page.events.dispatch("keydown");
  assert.equal(page.controller.active, false);
  assert.equal(page.container.hidden, true);
  assert.equal(page.container.attributes.get("data-screensaver-state"), "inactive");
  assert.equal(page.scheduler.frames.size, 0);
  page.scheduler.advance(DEFAULT_IDLE_MS - 1);
  assert.equal(page.controller.active, false);
  page.scheduler.advance(1);
  assert.equal(page.controller.active, true);

  page.controller.setPlaying(true);
  assert.equal(page.container.hidden, true);
  page.scheduler.advance(DEFAULT_IDLE_MS * 2);
  assert.equal(page.controller.active, false);
  assert.equal(page.scheduler.timers.size, 0);

  page.controller.setPlaying(false);
  page.scheduler.advance(DEFAULT_IDLE_MS);
  assert.equal(page.controller.active, true);
  page.controller.setPlaying(true);
  assert.equal(page.controller.active, false);
});

test("reduced motion stays at home and exposes a static corner-flash state", () => {
  const page = buildController({ reduced: true });
  page.controller.start();
  page.scheduler.advance(DEFAULT_IDLE_MS);
  assert.equal(page.controller.active, true);
  assert.equal(page.logo.style.transform, "translate3d(0.00px, 0.00px, 0)");
  assert.equal(page.scheduler.frames.size, 0);

  const shortcut = page.events.dispatch("keydown", {
    code: "KeyD",
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  assert.equal(shortcut.defaultPrevented, true);
  assert.equal(page.container.attributes.get("data-corner-hit"), "true");
  assert.equal(page.logo.style.transform, "translate3d(80.00px, 80.00px, 0)");
  assert.equal(page.scheduler.frames.size, 0);
  page.scheduler.advance(CORNER_EFFECT_MS);
  assert.equal(page.container.attributes.get("data-corner-hit"), "false");

  page.motionQuery.set(false);
  assert.equal(page.scheduler.frames.size, 1);
  page.motionQuery.set(true);
  assert.equal(page.scheduler.frames.size, 0);

  page.container.rect = { width: 10, height: 12 };
  page.events.dispatch("resize");
  assert.equal(page.logo.style.transform, "translate3d(0.00px, 0.00px, 0)");
});

test("secret corner chord is inert until active and consumes Ctrl or Meta variants", () => {
  const page = buildController({ randomValues: [0] });
  page.controller.start();
  const inactive = page.events.dispatch("keydown", {
    key: "d",
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  assert.equal(inactive.defaultPrevented, false);
  assert.equal(inactive.propagationStopped, false);
  assert.equal(page.scheduler.timers.size, 1);

  page.scheduler.advance(DEFAULT_IDLE_MS);
  const controlChord = page.events.dispatch("keydown", {
    code: "KeyD",
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  assert.equal(controlChord.defaultPrevented, true);
  assert.equal(controlChord.propagationStopped, true);
  assert.equal(page.controller.active, true);
  assert.equal(page.logo.style.transform, "translate3d(80.00px, 80.00px, 0)");
  assert.equal(page.container.attributes.get("data-corner-hit"), "true");
  assert.equal(page.container.layoutReads, 1, "forcing the effect commits its cleared CSS state");

  page.scheduler.advance(CORNER_EFFECT_MS);
  const metaChord = page.events.dispatch("keydown", {
    key: "D",
    metaKey: true,
    altKey: true,
    shiftKey: true,
  });
  assert.equal(metaChord.defaultPrevented, true);
  assert.equal(page.logo.style.transform, "translate3d(0.00px, 0.00px, 0)");
  assert.equal(page.container.attributes.get("data-corner-hit"), "true");
  assert.equal(page.container.layoutReads, 2, "each shortcut replays the CSS animation");
});

test("stop removes listeners, timers, animation, and restores logo styles", () => {
  const page = buildController();
  page.controller.start();
  assert.equal(page.events.count("pointermove"), 1);
  page.scheduler.advance(DEFAULT_IDLE_MS);
  page.controller.stop();
  assert.equal(page.controller.active, false);
  assert.equal(page.events.count("pointermove"), 0);
  assert.equal(page.events.count("resize"), 0);
  assert.equal(page.scheduler.frames.size, 0);
  assert.equal(page.scheduler.timers.size, 0);
  assert.equal(page.container.attributes.get("data-screensaver-state"), "inactive");
  assert.equal(page.container.attributes.get("data-corner-hit"), "false");
  assert.equal(page.logo.style.transform, "initial-transform");
  assert.equal(page.logo.style.filter, "initial-filter");
  assert.equal(page.logo.style.backgroundColor, "initial-background");
  page.controller.stop();
});

test("createIdleScreensaver rejects incomplete elements and invalid timing", () => {
  assert.throws(() => createIdleScreensaver(), /elements are required/);
  const events = new FakeEventTarget();
  assert.throws(() => createIdleScreensaver({
    container: new FakeElement(1, 1),
    logo: new FakeElement(1, 1),
    activityTarget: events,
    resizeTarget: events,
    idleMS: -1,
  }), /positive finite/);
});
