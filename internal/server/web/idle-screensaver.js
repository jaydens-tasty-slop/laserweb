"use strict";

export const DEFAULT_IDLE_MS = 10 * 60_000;
export const CORNER_EFFECT_MS = 800;

const activityEvents = Object.freeze([
  "keydown",
  "pointerdown",
  "pointermove",
  "touchstart",
  "wheel",
]);

function finiteNumber(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be finite`);
  return value;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function advanceAxis(position, velocity, limit, seconds) {
  if (limit === 0 || velocity === 0 || seconds === 0) {
    return {
      position: clamp(position, 0, limit),
      velocity,
      collisions: 0,
      firstCollisionSeconds: null,
    };
  }

  let at = clamp(position, 0, limit);
  let speed = velocity;
  let collisions = 0;
  let firstCollisionSeconds = null;

  // A resize can leave a sprite on a wall and still pointing outwards.
  if ((at === 0 && speed < 0) || (at === limit && speed > 0)) {
    speed = -speed;
    collisions += 1;
    firstCollisionSeconds = 0;
  }

  if (firstCollisionSeconds === null) {
    const distance = speed > 0 ? limit - at : at;
    const collisionSeconds = distance / Math.abs(speed);
    if (collisionSeconds <= seconds) firstCollisionSeconds = collisionSeconds;
  }

  const end = at + speed * seconds;
  if (speed > 0) {
    collisions += Math.floor(end / limit) - Math.floor(at / limit);
  } else {
    collisions += Math.ceil(at / limit) - Math.ceil(end / limit);
  }

  const period = limit * 2;
  const folded = ((end % period) + period) % period;
  const epsilon = Math.max(1, limit) * Number.EPSILON * 8;
  if (folded < epsilon || period - folded < epsilon) {
    return { position: 0, velocity: Math.abs(speed), collisions, firstCollisionSeconds };
  }
  if (Math.abs(folded - limit) < epsilon) {
    return { position: limit, velocity: -Math.abs(speed), collisions, firstCollisionSeconds };
  }
  if (folded < limit) {
    return { position: folded, velocity: speed, collisions, firstCollisionSeconds };
  }
  return { position: period - folded, velocity: -speed, collisions, firstCollisionSeconds };
}

// bounds are the available travel distance, after subtracting the logo size.
export function stepBounce(state, bounds, elapsedMS) {
  if (state === null || typeof state !== "object" || bounds === null ||
      typeof bounds !== "object") {
    throw new TypeError("state and bounds are required");
  }
  const x = finiteNumber(state.x, "state.x");
  const y = finiteNumber(state.y, "state.y");
  const vx = finiteNumber(state.vx, "state.vx");
  const vy = finiteNumber(state.vy, "state.vy");
  const maxX = finiteNumber(bounds.maxX, "bounds.maxX");
  const maxY = finiteNumber(bounds.maxY, "bounds.maxY");
  const milliseconds = finiteNumber(elapsedMS, "elapsedMS");
  if (maxX < 0 || maxY < 0 || milliseconds < 0) {
    throw new RangeError("bounds and elapsedMS must not be negative");
  }

  const horizontal = advanceAxis(x, vx, maxX, milliseconds / 1000);
  const vertical = advanceAxis(y, vy, maxY, milliseconds / 1000);
  // Animation frames are capped, so the first collision on each axis is the
  // only candidate. A nanosecond tolerance absorbs floating-point folding
  // without treating merely same-frame wall hits as a corner.
  const collisionEpsilon = 1e-9;
  const cornerHit = horizontal.collisions > 0 && vertical.collisions > 0 &&
    horizontal.firstCollisionSeconds !== null && vertical.firstCollisionSeconds !== null &&
    Math.abs(horizontal.firstCollisionSeconds - vertical.firstCollisionSeconds) <= collisionEpsilon;
  return {
    x: horizontal.position,
    y: vertical.position,
    vx: horizontal.velocity,
    vy: vertical.velocity,
    collisions: horizontal.collisions + vertical.collisions,
    cornerHit,
  };
}

function defaultMeasure(container, logo) {
  const containerRect = container.getBoundingClientRect();
  const logoRect = logo.getBoundingClientRect();
  return {
    maxX: Math.max(0, containerRect.width - logoRect.width),
    maxY: Math.max(0, containerRect.height - logoRect.height),
  };
}

export function createIdleScreensaver({
  container,
  logo,
  idleMS = DEFAULT_IDLE_MS,
  speed = 90,
  maxFrameMS = 100,
  cornerEffectMS = CORNER_EFFECT_MS,
  activityTarget = globalThis,
  resizeTarget = activityTarget,
  motionQuery = typeof globalThis.matchMedia === "function"
    ? globalThis.matchMedia("(prefers-reduced-motion: reduce)")
    : null,
  now = () => globalThis.performance?.now() ?? Date.now(),
  requestFrame = callback => globalThis.requestAnimationFrame(callback),
  cancelFrame = handle => globalThis.cancelAnimationFrame(handle),
  setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimer = handle => globalThis.clearTimeout(handle),
  random = Math.random,
  measure = () => defaultMeasure(container, logo),
} = {}) {
  if (container === null || typeof container !== "object" ||
      logo === null || typeof logo !== "object" ||
      container === undefined || logo === undefined || logo.style === undefined) {
    throw new TypeError("container and logo elements are required");
  }
  if (!Number.isFinite(idleMS) || idleMS < 0 || !Number.isFinite(speed) || speed <= 0 ||
      !Number.isFinite(maxFrameMS) || maxFrameMS <= 0 ||
      !Number.isFinite(cornerEffectMS) || cornerEffectMS <= 0) {
    throw new RangeError("screensaver timing and speed must be positive finite values");
  }
  if (typeof activityTarget?.addEventListener !== "function" ||
      typeof activityTarget?.removeEventListener !== "function" ||
      typeof resizeTarget?.addEventListener !== "function" ||
      typeof resizeTarget?.removeEventListener !== "function") {
    throw new TypeError("activity and resize targets must support events");
  }
  for (const dependency of [now, requestFrame, cancelFrame, setTimer, clearTimer, random, measure]) {
    if (typeof dependency !== "function") throw new TypeError("scheduler dependencies must be functions");
  }

  let started = false;
  let playing = false;
  let active = false;
  let idleTimer = null;
  let cornerEffectTimer = null;
  let frame = null;
  let lastActivity = 0;
  let lastFrame = 0;
  let bounds = { maxX: 0, maxY: 0 };
  let motion = { x: 0, y: 0, vx: speed, vy: speed };
  let hue = 0;

  const initialTransform = logo.style.transform;
  const initialFilter = logo.style.filter;
  const initialBackgroundColor = logo.style.backgroundColor;

  function prefersReducedMotion() {
    return motionQuery?.matches === true;
  }

  function readBounds() {
    const measured = measure();
    const maxX = finiteNumber(measured?.maxX, "measure().maxX");
    const maxY = finiteNumber(measured?.maxY, "measure().maxY");
    if (maxX < 0 || maxY < 0) throw new RangeError("measured bounds must not be negative");
    return { maxX, maxY };
  }

  function render() {
    logo.style.transform = `translate3d(${motion.x.toFixed(2)}px, ${motion.y.toFixed(2)}px, 0)`;
    logo.style.filter = `hue-rotate(${hue}deg) saturate(1.35)`;
    logo.style.backgroundColor = initialBackgroundColor;
  }

  function setVisible(visible) {
    container.hidden = !visible;
    if (typeof container.setAttribute === "function") {
      container.setAttribute("aria-hidden", visible ? "false" : "true");
    }
  }

  function setScreenState(value) {
    if (typeof container.setAttribute === "function") {
      container.setAttribute("data-screensaver-state", value);
    }
  }

  function setCornerEffect(value) {
    if (typeof container.setAttribute === "function") {
      container.setAttribute("data-corner-hit", value ? "true" : "false");
    }
  }

  function clearCornerEffect() {
    if (cornerEffectTimer !== null) clearTimer(cornerEffectTimer);
    cornerEffectTimer = null;
    setCornerEffect(false);
  }

  function triggerCornerEffect() {
    clearCornerEffect();
    // Clearing and restoring the attribute in one task does not restart a
    // finished CSS animation in browsers. Force the cleared style to commit
    // so the diagnostic shortcut always visibly replays the effect.
    void container.offsetWidth;
    setCornerEffect(true);
    cornerEffectTimer = setTimer(() => {
      cornerEffectTimer = null;
      setCornerEffect(false);
    }, cornerEffectMS);
  }

  function cancelAnimation() {
    if (frame === null) return;
    cancelFrame(frame);
    frame = null;
  }

  function queueFrame() {
    if (active && !prefersReducedMotion() && frame === null) {
      frame = requestFrame(animate);
    }
  }

  function animate() {
    frame = null;
    if (!active || prefersReducedMotion()) return;
    const current = now();
    const elapsed = Math.min(maxFrameMS, Math.max(0, current - lastFrame));
    lastFrame = current;
    const next = stepBounce(motion, bounds, elapsed);
    motion = { x: next.x, y: next.y, vx: next.vx, vy: next.vy };
    if (next.collisions > 0) hue = (hue + 61 * next.collisions) % 360;
    render();
    if (next.cornerHit) triggerCornerEffect();
    queueFrame();
  }

  function activate() {
    idleTimer = null;
    if (!started || playing || active) return;
    active = true;
    clearCornerEffect();
    setVisible(true);
    setScreenState("active");
    bounds = readBounds();
    motion = {
      x: 0,
      y: 0,
      vx: speed,
      vy: speed,
    };
    hue = Math.floor(random() * 360) % 360;
    lastFrame = now();
    render();
    queueFrame();
  }

  function cancelIdleTimer() {
    if (idleTimer === null) return;
    clearTimer(idleTimer);
    idleTimer = null;
  }

  function scheduleIdle() {
    cancelIdleTimer();
    if (!started || playing || active) return;
    const remaining = idleMS - (now() - lastActivity);
    if (remaining <= 0) activate();
    else idleTimer = setTimer(scheduleIdle, remaining);
  }

  function returnHome() {
    if (!active) return;
    hideImmediately();
  }

  function hideImmediately() {
    cancelAnimation();
    clearCornerEffect();
    active = false;
    setScreenState("inactive");
    setVisible(false);
  }

  function noteActivity() {
    lastActivity = now();
    returnHome();
    scheduleIdle();
  }

  function isCornerShortcut(event) {
    const letterD = event?.code === "KeyD" ||
      (typeof event?.key === "string" && event.key.toLowerCase() === "d");
    return letterD && (event.ctrlKey === true || event.metaKey === true) &&
      event.altKey === true && event.shiftKey === true;
  }

  function forceCornerHit() {
    const hitRight = motion.vx >= 0;
    const hitBottom = motion.vy >= 0;
    motion = {
      x: hitRight ? bounds.maxX : 0,
      y: hitBottom ? bounds.maxY : 0,
      vx: hitRight ? -Math.abs(speed) : Math.abs(speed),
      vy: hitBottom ? -Math.abs(speed) : Math.abs(speed),
    };
    hue = (hue + 122) % 360;
    lastFrame = now();
    render();
    triggerCornerEffect();
  }

  function handleActivity(event) {
    if (event?.type === "keydown" && isCornerShortcut(event)) {
      if (!active) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      forceCornerHit();
      return;
    }
    noteActivity();
  }

  function setPlaying(value) {
    const next = Boolean(value);
    if (playing === next) {
      if (next) returnHome();
      return;
    }
    playing = next;
    lastActivity = now();
    if (next) returnHome();
    scheduleIdle();
  }

  function handleResize() {
    if (!active) return;
    bounds = readBounds();
    motion.x = clamp(motion.x, 0, bounds.maxX);
    motion.y = clamp(motion.y, 0, bounds.maxY);
    if (prefersReducedMotion()) {
      cancelAnimation();
    }
    render();
  }

  function handleMotionPreference() {
    if (!active) return;
    if (prefersReducedMotion()) {
      handleResize();
    } else {
      lastFrame = now();
      queueFrame();
    }
  }

  function start() {
    if (started) return;
    started = true;
    setScreenState("inactive");
    setCornerEffect(false);
    setVisible(false);
    lastActivity = now();
    for (const event of activityEvents) {
      activityTarget.addEventListener(event, handleActivity, {
        capture: true,
        passive: event !== "keydown",
      });
    }
    resizeTarget.addEventListener("resize", handleResize, { passive: true });
    if (typeof motionQuery?.addEventListener === "function") {
      motionQuery.addEventListener("change", handleMotionPreference);
    } else if (typeof motionQuery?.addListener === "function") {
      motionQuery.addListener(handleMotionPreference);
    }
    scheduleIdle();
  }

  function stop() {
    if (!started) return;
    started = false;
    cancelIdleTimer();
    hideImmediately();
    for (const event of activityEvents) {
      activityTarget.removeEventListener(event, handleActivity, { capture: true });
    }
    resizeTarget.removeEventListener("resize", handleResize);
    if (typeof motionQuery?.removeEventListener === "function") {
      motionQuery.removeEventListener("change", handleMotionPreference);
    } else if (typeof motionQuery?.removeListener === "function") {
      motionQuery.removeListener(handleMotionPreference);
    }
    logo.style.transform = initialTransform;
    logo.style.filter = initialFilter;
    logo.style.backgroundColor = initialBackgroundColor;
  }

  return Object.freeze({
    start,
    stop,
    noteActivity,
    setPlaying,
    get active() { return active; },
  });
}
