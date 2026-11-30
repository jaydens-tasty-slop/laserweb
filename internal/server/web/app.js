"use strict";

import { attachMailbox } from "./scsi-mailbox.js";
import { createIdleScreensaver } from "./idle-screensaver.js";
import { createIOSFullscreen, createNativeMediaSession } from "./ios-fullscreen.js";
import { createNativeVideoFullscreen } from "./native-video-fullscreen.js";
import { createDebugOverlay } from "./debug-overlay.js";
import { createPlaybackHealth, playbackWarnings } from "./playback-health.js";
import { createNativeVideoOutput } from "./native-video-output.js";
import { createBundledVideoOutput } from "./bundled-video-output.js";
import { createPlaybackFilter } from "./playback-filter.js";
import { attachFilterControls } from "./playback-filter-ui.js";
import { playbackOutputPreferences, selectBundledPlayback,
  validBundledAudioFormat, validBundledVideoCodec } from "./playback-output.js";
import {
  BlurayScanMode,
  blurayDisplayGeometry,
  blurayVideoFrameSurfaceBounds,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
} from "./bluray-video-mode.js";

const modeManual = "manual";
const modeSectorProof = "sector-proof";
const modeDVDPlayback = "dvd-playback";
// The folder page (ChromeOS extension / static localhost) plays an OS-mounted
// disc folder with no laserwebd. The daemon's own page never sets this.
const folderSourceMode = globalThis.document?.documentElement?.dataset?.laserwebSource === "folder";
const resultPayloadOffset = 48 + 56;
const maxLogCharacters = 64 * 1024;
const maxConsoleLogCharacters = 1024;
const hardStopGraceMS = 350;
const maxDVDWidth = 720;
const maxDVDHeight = 576;
const maxBlurayRasterWidth = 3840;
const maxBlurayRasterHeight = 2160;
const maxAudioChannels = 8;
const dvdAudioSampleRates = new Set([48000, 96000]);
const minAudioSampleRate = 8000;
const maxAudioSampleRate = 192000;
const maxAudioSamplesPerFrame = 16384;
const maxScheduleAheadSeconds = 2;
const maxBlurayAudioBufferedMilliseconds = 1200;
const playbackStartLeadSeconds = 0.08;
const blurayRecoveryLeadSeconds = 0.25;
const minimumBlurayLateDropMS = 75;
const discRetryMS = 3000;
const controlsHideMS = 3000;
const debugTouchHoldMS = 900;
const debugTouchMoveTolerance = 12;
// Chromium's native range track runs between the centers of its 16 px thumb.
// Hover math must use that same usable span or its timecode drifts from clicks.
const playbackScrubberThumbWidthPX = 16;
const leaseReleaseTimeoutMS = 5000;
const trickPlaybackRates = Object.freeze([1, 2, 4, 8, 16]);
const driveBusyDefaultCopy = "Another LASERWEB browser is using this drive. Take control to end its session and use the drive here.";
const driveBusyAfterTakeoverCopy = "The previous LASERWEB session was revoked. The drive is still finishing a command or releasing; try Take control again in a moment.";
const {videoDecoder: videoDecoderPreference, nativeVideo: nativeVideoRequested,
  bundled: bundledVideoRequested, bundledH264, opusOnly} = playbackOutputPreferences(location.search ?? "");
const diagnosticsSequence = Object.freeze([
  "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft",
  "ArrowRight", "ArrowLeft", "ArrowRight", "b", "a",
]);
const proofStages = new Set([
  "inquiry",
  "test-unit-ready",
  "get-configuration",
  "read-capacity",
  "read-sector-zero",
]);
const dvdStages = new Set([
  "inquiry",
  "test-unit-ready",
  "get-configuration",
  "read-capacity",
  "check-protection",
  "load-player",
  "open-title",
  "classify-bluray",
  "scan-folder",
]);

const state = {
  csrf: sessionStorage.getItem("laserweb.csrf") || "",
  generation: null,
  folderSource: null,
  lease: "",
  worker: null,
  mediaWorker: null,
  mailbox: null,
  mailboxCapability: null,
  mode: null,
  connected: false,
  transportReady: false,
  mediaArmed: false,
  mediaStopped: false,
  pendingTransportClose: null,
  stopping: false,
  proofSucceeded: false,
  playbackStarted: false,
  playbackHasVideo: false,
  playbackHasAudio: false,
  playbackEOF: false,
  playbackComplete: false,
  bundledPlayback: false,
  bundledGeneration: 0,
  bundledPending: 0,
  bundledChain: Promise.resolve(),
  bundledTimelineShift: 0,
  bundledMimeType: null,
  playbackPTS: null,
  playbackWallMS: 0,
  playbackAudioTime: 0,
  playbackPausedAtMS: null,
  audioScheduledThrough: 0,
  videoGeometry: null,
  videoAudioSkewMilliseconds: null,
  audioContext: null,
  audioSources: new Map(),
  videoTimers: new Map(),
  keepaliveTimer: null,
  stopTimer: null,
  attempt: null,
  authEpoch: 0,
  pairingInFlight: false,
  playbackPreparing: false,
  playbackStage: "idle",
  driveLabel: "Optical drive",
  currentTitle: 1,
  titleCount: 1,
  blurayTitleCount: 0,
  preferMainTitle: true,
  durationSeconds: 0,
  positionSeconds: 0,
  seekable: false,
  playbackEpoch: 0,
  playbackRate: 1,
  playbackDirection: "forward",
  paused: false,
  playbackControlPending: false,
  playbackResetPending: false,
  playbackRateTransition: null,
  playbackResetTransition: null,
  playbackEndSeekPending: false,
  playbackStartPaused: false,
  mediaKind: "unknown",
  blurayStreamInfo: null,
  playbackFailureText: "",
  scrubbing: false,
  userStopped: false,
  waitingForDisc: false,
  retryTimer: null,
  controlsTimer: null,
  inputModality: "pointer",
  keyboardFocusInChrome: false,
  diagnosticsUnlocked: false,
  diagnosticsSequenceIndex: 0,
  takeoverRequest: null,
  takeoverInFlight: false,
  releasePending: false,
  releasePromise: null,
};

const pairing = document.querySelector("#pairing");
const pairCode = document.querySelector("#pair-code");
const pairSubmitButton = document.querySelector("#pair-submit");
const drive = document.querySelector("#drive");
const driveState = document.querySelector("#drive-state");
const capabilityState = document.querySelector("#browser-capabilities");
const commands = document.querySelector("#commands");
const connectButton = document.querySelector("#connect");
const sectorProofButton = document.querySelector("#sector-smoke");
const playDVDButton = document.querySelector("#play-dvd");
const stopPlaybackButton = document.querySelector("#stop-playback");
const playbackState = document.querySelector("#playback-state");
const videoStage = document.querySelector(".video-stage");
const videoCanvas = document.querySelector("#video");
const videoContext = videoCanvas.getContext("2d", { alpha: false });
const iosVideo = document.querySelector("#ios-video");
const nativeVideo = document.querySelector("#native-video");
const nativeVideoOutput = createNativeVideoOutput({
  video: nativeVideo, canvas: videoCanvas,
  onPresented: (count, timing) => {
    debugOverlay.increment("videoRendered", count);
    playbackHealthRendered += count;
    debugOverlay.increment("videoFramesRendered", count);
    if (Number.isFinite(timing?.ptsSeconds) && Number.isFinite(timing?.expectedDisplayTime) &&
        state.playbackPTS !== null && state.playbackHasAudio && state.playbackRate === 1 &&
        state.audioContext?.state === "running") {
      const nowMS = performance.now();
      const targetMS = audioPresentationDeadlineMS(state.audioContext,
        state.playbackAudioTime + timing.ptsSeconds - state.playbackPTS, nowMS);
      state.videoAudioSkewMilliseconds = timing.expectedDisplayTime - targetMS;
    }
  },
  onDiagnostic: (stage, details) => log("NATIVE VIDEO OUTPUT", { stage, ...details }),
});
const bundledVideoOutput = createBundledVideoOutput({
  video: nativeVideo, canvas: videoCanvas,
  onSeek: requestNativeSeek,
  onPresented: count => {
    debugOverlay.increment("videoRendered", count);
    debugOverlay.increment("videoFramesRendered", count);
    playbackHealthRendered += count;
    advancePlaybackPosition(Math.max(0, nativeVideo.currentTime - state.bundledTimelineShift));
    applyBundledFilter();
  },
  onDiagnostic: (stage, details) => {
    log("BUNDLED VIDEO OUTPUT", {stage, ...details});
    if (stage === "play-failed" && state.bundledPlayback && details.error === "NotAllowedError") {
      requestNativePlayback(true);
    }
  },
});
let nativePlaybackRequested = null;
let nativeSeekRequested = null;
let nativePlaybackApplying = false;
let nativeVolume = 1;
let nativeAudioGain = null;
let filterControls = null;
let filterMutedNativeVideo = false;
const playbackFilter = createPlaybackFilter({ onChange: summary => filterControls?.render(summary) });
const filterButton = document.querySelector("#filter-controls");
const filterDialog = document.querySelector("#filter-dialog");
if (filterButton !== null && filterDialog !== null) {
  filterControls = attachFilterControls({
    filter: playbackFilter,
    button: filterButton,
    dialog: filterDialog,
    getPosition: () => state.positionSeconds,
    getTitle: () => state.currentTitle,
    onLog: (message, details) => log(message, details),
  });
}
const iosFullscreen = createIOSFullscreen({
  video: iosVideo, canvas: videoCanvas,
  createCanvas: () => document.createElement("canvas"),
  onPlaybackChange: requestNativePlayback,
  onVolumeChange: volume => {
    if (!Number.isFinite(volume)) return;
    nativeVolume = Math.max(0, Math.min(volume, 1));
    if (nativeAudioGain !== null) nativeAudioGain.gain.value = nativeVolume;
  },
  onChange: () => { handleFullscreenChange(); updateControlAvailability(); },
  onDiagnostic: (stage, details) => log("iOS FULLSCREEN", { stage, ...details }),
});
const directVideoFullscreen = createNativeVideoFullscreen({
  video: nativeVideo, isActive: () => nativeVideoOutput.active || bundledVideoOutput.active,
  onPlaybackChange: requestNativePlayback,
  onVolumeChange: volume => {
    if (!Number.isFinite(volume)) return;
    nativeVolume = Math.max(0, Math.min(volume, 1));
    if (nativeAudioGain !== null) nativeAudioGain.gain.value = nativeVolume;
  },
  onChange: () => { handleFullscreenChange(); updateControlAvailability(); },
  onDiagnostic: (stage, details) => log("NATIVE VIDEO FULLSCREEN", {stage, ...details}),
});
const nativeMediaSession = createNativeMediaSession({
  session: globalThis.navigator?.mediaSession, MediaMetadata: globalThis.MediaMetadata,
  onAction: handleNativeMediaAction,
  onDiagnostic: (stage, details) => log("iOS MEDIA SESSION", { stage, ...details }),
});
const cancelButton = document.querySelector("#cancel");
const logElement = document.querySelector("#log");
const player = document.querySelector("#player");
const playerTopbar = document.querySelector(".player-topbar");
const playerControls = document.querySelector("[data-player-controls]");
const brandLink = document.querySelector(".brand");
const softwareDecoderWarning = document.querySelector("#software-decoder-warning");
const playbackWarning = document.querySelector("#playback-warning");
const playbackWarningLabel = document.querySelector("#playback-warning-label");
const playbackWarningExplanation = document.querySelector("#playback-warning-explanation");
const diagnostics = document.querySelector("#diagnostics");
const titleSelect = document.querySelector("#title-select");
const previousTitleButton = document.querySelector("#previous-title");
const nextTitleButton = document.querySelector("#next-title");
const rewindButton = document.querySelector("#rewind");
const fastForwardButton = document.querySelector("#fast-forward");
const fullscreenButton = document.querySelector("#fullscreen");
const scrubber = document.querySelector("#playback-scrubber");
const playbackHoverTime = document.querySelector("#playback-hover-time");
const currentTimeElement = document.querySelector("#playback-time-current");
const durationElement = document.querySelector("#playback-time-duration");
const driveBusyDialog = document.querySelector("#drive-busy");
const driveBusyCopy = document.querySelector("#drive-busy-copy");
const takeControlButton = document.querySelector("#take-control");
const protectedDiscWarning = document.querySelector("#protected-disc-warning");
const protectedDiscDismiss = document.querySelector("#protected-disc-dismiss");
const debugOverlayElement = document.querySelector("#debug-overlay");
let pairingReturnFocus = null;
let driveBusyReturnFocus = null;
let protectedDiscReturnFocus = null;
const idleScreensaver = createIdleScreensaver({
  container: document.querySelector("#idle-screensaver"),
  logo: document.querySelector("#idle-screensaver-logo"),
});
const debugOverlay = createDebugOverlay({
  element: debugOverlayElement,
  snapshot: debugStateSnapshot,
  poll: pollDebugWorkers,
  snapshotIntervalMS: 1000,
});
let playbackHealthRendered = 0;
const playbackHealth = createPlaybackHealth({
  onWarning(kind) {
    const warning = playbackWarnings[kind];
    playbackWarning.hidden = !warning;
    playbackWarning.setAttribute("aria-hidden", warning ? "false" : "true");
    playbackWarning.dataset.kind = kind ?? "";
    playbackWarningLabel.textContent = warning?.label ?? "";
    playbackWarningExplanation.textContent = warning?.explanation ?? "";
    if (warning) log("PLAYBACK PERFORMANCE WARNING", { kind });
  },
});
// Health warnings also work with the debug overlay closed.
const playbackHealthTimer = setInterval(() => {
  const snapshot = debugStateSnapshot();
  const active = !document.hidden && state.playbackStarted && !state.stopping && !state.paused &&
    !state.playbackResetPending && !state.playbackComplete && state.playbackRate === 1 &&
    snapshot.playback !== "failed";
  if (active && !debugOverlay.visible) pollDebugWorkers();
  const stream = state.blurayStreamInfo;
  playbackHealth.sample(performance.now(), {
    active, connection: state.mediaWorker, epoch: state.playbackEpoch,
    videoRendered: playbackHealthRendered,
    videoTargetFPS: stream ? stream.frameRateNumerator / stream.frameRateDenominator : 0,
    audioTargetSamplesPerSecond: stream ? stream.audioSampleRate * stream.audioChannels : 0,
    audioBufferedSeconds: state.bundledPlayback
      ? bundledVideoOutput.snapshot().bufferedAheadSeconds : snapshot.audioBufferedSeconds,
    nativeTimeline: state.bundledPlayback,
  });
}, 1000);
let debugTouchHoldTimer = null;
let debugTouchPointer = null;
let suppressBrandClick = false;
let suppressBrandClickTimer = null;

function cancelDebugTouchHold() {
  if (debugTouchHoldTimer !== null) clearTimeout(debugTouchHoldTimer);
  debugTouchHoldTimer = null;
  debugTouchPointer = null;
}

function armDebugTouchHold(event) {
  if ((event.pointerType !== "touch" && event.pointerType !== "pen") ||
      event.isPrimary === false || (event.button !== undefined && event.button !== 0) ||
      !Number.isInteger(event.pointerId) || !Number.isFinite(event.clientX) ||
      !Number.isFinite(event.clientY)) return;
  cancelDebugTouchHold();
  debugTouchPointer = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
  };
  debugTouchHoldTimer = setTimeout(() => {
    debugTouchHoldTimer = null;
    if (debugTouchPointer === null) return;
    debugTouchPointer = null;
    suppressBrandClick = true;
    if (suppressBrandClickTimer !== null) clearTimeout(suppressBrandClickTimer);
    suppressBrandClickTimer = setTimeout(() => {
      suppressBrandClick = false;
      suppressBrandClickTimer = null;
    }, 1000);
    debugOverlay.toggle();
    try { globalThis.navigator?.vibrate?.(35); } catch (_) { /* optional haptic cue */ }
  }, debugTouchHoldMS);
}

function moveDebugTouchHold(event) {
  if (debugTouchPointer === null || event.pointerId !== debugTouchPointer.id) return;
  if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) ||
      Math.hypot(event.clientX - debugTouchPointer.x, event.clientY - debugTouchPointer.y) >
        debugTouchMoveTolerance) {
    cancelDebugTouchHold();
  }
}

function releaseDebugTouchHold(event) {
  if (debugTouchPointer !== null && event.pointerId === debugTouchPointer.id) {
    cancelDebugTouchHold();
  }
}

function debugStateSnapshot() {
  const transport = state.stopping
    ? "stopping"
    : state.connected
      ? "ready"
      : state.worker !== null || state.attempt !== null
        ? "connecting"
        : playDVDButton.dataset.state === "failed"
          ? "failed"
          : "idle";
  const app = player.dataset.driveBusyState === "active"
    ? "drive-busy"
    : player.dataset.protectionState === "active"
      ? "protected"
      : state.waitingForDisc
        ? "waiting-disc"
        : state.attempt !== null
          ? "acquiring"
          : state.mode === modeManual || state.mode === modeSectorProof || state.mode === modeDVDPlayback
            ? state.mode
            : "idle";
  const playback = state.playbackComplete
    ? "complete"
    : playDVDButton.dataset.state === "failed"
      ? "failed"
      : state.playbackPreparing
        ? "preparing"
        : state.playbackResetPending
          ? "seeking"
          : state.paused
            ? "paused"
            : state.playbackStarted
              ? (playDVDButton.dataset.state === "playing" ||
                playDVDButton.dataset.state === "trick") ? "playing" : "decoding"
              : "stopped";
  const seek = state.scrubbing ? "scrubbing" : state.playbackResetPending ? "pending" : "idle";
  const audioNow = Number(state.audioContext?.currentTime);
  return {
    transport,
    app,
    playback,
    seek,
    playbackRate: state.playbackRate ?? 1,
    direction: state.playbackDirection ?? "forward",
    title: state.currentTitle,
    titleCount: state.titleCount,
    positionSeconds: state.positionSeconds,
    durationSeconds: state.durationSeconds,
    playbackEpoch: state.playbackEpoch,
    videoQueued: state.bundledPlayback ? state.bundledPending : state.videoTimers.size + nativeVideoOutput.pending,
    videoOutput: state.bundledPlayback ? "bundled-video" : nativeVideoOutput.active ? "video-element" : "canvas",
    videoAudioSkewMilliseconds: state.videoAudioSkewMilliseconds,
    audioQueued: state.audioSources.size,
    audioBufferedSeconds: state.bundledPlayback ? bundledVideoOutput.snapshot().bufferedAheadSeconds : Number.isFinite(audioNow)
      ? Math.max(0, state.audioScheduledThrough - audioNow) : 0,
    audioClock: state.bundledPlayback ? "media-element" : "web-audio",
    nativeAudioCodec: state.bundledPlayback ? (state.bundledMimeType?.includes(",opus") ? "opus" : "fpcm") : null,
    videoDecoderPreference,
    fullscreen: {
      path: canUseStandardFullscreen() ? "standard" : directVideoFullscreen.available() ? "ios-native-video"
        : iosFullscreen.available() ? "ios-video" : "unavailable",
      ...(directVideoFullscreen.available() ? directVideoFullscreen.snapshot() : iosFullscreen.snapshot()),
    },
    pipelineStage: state.playbackComplete
      ? "complete"
      : playDVDButton.dataset.state === "failed"
        ? "failed"
        : state.playbackResetPending
          ? "seeking"
          : state.paused && state.playbackStarted
            ? "paused"
            : state.playbackStarted
              ? "demux-decode"
              : state.playbackStage,
  };
}

function pollDebugWorkers() {
  if (state.bundledPlayback && state.playbackStarted && !state.playbackEOF && !state.paused &&
      !state.stopping && !state.playbackResetPending && bundledVideoOutput.active) {
    try {
      state.mediaWorker?.postMessage({type: "bundled-playback-buffer-health",
        playbackEpoch: state.playbackEpoch,
        audioHeadroomSeconds: bundledVideoOutput.snapshot().bufferedAheadSeconds});
    } catch (_) { /* playback controls own reporting failed workers */ }
  }
  for (const worker of [state.worker, state.mediaWorker]) {
    if (worker === null) continue;
    try { worker.postMessage({ type: "debug-snapshot" }); } catch (_) { /* read-only diagnostics */ }
  }
}

function debugAudioContextState() {
  const value = state.audioContext?.state;
  return value === "running" || value === "suspended" || value === "closed"
    ? value : "unavailable";
}

function updateBlurayDebugState(value) {
  if (typeof debugOverlay.updateBlurayState !== "function" ||
      !debugOverlay.updateBlurayState(value)) {
    debugOverlay.recordError("media metrics rejected");
    return false;
  }
  return true;
}

function updateBlurayOutputGauges() {
  if (state.mediaKind !== "bluray" || typeof debugOverlay.updateBlurayGauges !== "function") {
    return;
  }
  const audioNow = Number(state.audioContext?.currentTime);
  const audioBufferedMilliseconds = Number.isFinite(audioNow)
    ? Math.max(0, Math.ceil((state.audioScheduledThrough - audioNow) * 1000))
    : 0;
  if (!debugOverlay.updateBlurayGauges({
    videoMainQueueSize: Math.min(2, state.videoTimers.size + nativeVideoOutput.pending),
    audioFramesPending: Math.min(32, state.audioSources.size),
    audioBufferedMilliseconds,
  })) {
    debugOverlay.recordError("media metrics rejected");
  }
}

function log(message, details) {
  const suffix = details === undefined ? "" : ` ${JSON.stringify(details)}`;
  const entry = `${new Date().toISOString()} ${message}${suffix}`;
  logElement.textContent += `${entry}\n`;
  if (logElement.textContent.length > maxLogCharacters) {
    logElement.textContent = logElement.textContent.slice(-maxLogCharacters);
  }
  logElement.scrollTop = logElement.scrollHeight;
  // Mirror the already-sanitized diagnostics to DevTools so a failure remains
  // observable even when the hidden diagnostics panel is locked. Keep this a
  // single bounded string: no tickets, cookies, CSRF values, or media bytes are
  // ever passed to log().
  globalThis.console?.info?.(`[LASERWEB] ${entry.slice(0, maxConsoleLogCharacters)}`);
  if (details?.error !== undefined || (Number.isInteger(details?.status) && details.status >= 400) ||
      /(?:fail|error|unavailable|rejected|required)/i.test(message)) {
    debugOverlay.recordError(message, details);
  }
}

function boundedText(value, fallback) {
  return typeof value === "string" && value.length !== 0 ? value.slice(0, 160) : fallback;
}

function failureDetails(error, fallback) {
  const details = { error: boundedText(error?.message, fallback) };
  if (error?.name === "APIError" && Number.isInteger(error.status) &&
      error.status >= 400 && error.status <= 599) {
    details.status = error.status;
    if (typeof error.code === "string" && /^[a-z0-9_]{1,48}$/.test(error.code)) {
      details.code = error.code;
    }
  }
  return details;
}

function acceptBrowserSession(response) {
  if (response === null || typeof response !== "object" ||
      typeof response.csrf_token !== "string" || response.csrf_token.length === 0) {
    throw new Error("session response is malformed");
  }
  state.csrf = response.csrf_token;
  sessionStorage.setItem("laserweb.csrf", state.csrf);
}

function tryFocus(element) {
  if (element === null || element === document.body || element === document.documentElement ||
      element.hidden === true || element.inert === true || element.disabled === true ||
      element.isConnected === false || typeof element.focus !== "function") return false;
  try {
    element.focus({ preventScroll: true });
  } catch (_) {
    return false;
  }
  return document.activeElement === element;
}

function restoreFocus(previous, closing = null) {
  if (closing !== pairing && !pairing.hidden && tryFocus(pairCode)) return;
  if (closing !== protectedDiscWarning && player.dataset.protectionState === "active" &&
      tryFocus(protectedDiscDismiss)) return;
  if (closing !== driveBusyDialog && player.dataset.driveBusyState === "active") {
    const target = takeControlButton.disabled ? driveBusyDialog : takeControlButton;
    if (tryFocus(target)) return;
  }
  if (tryFocus(previous)) return;
  if (tryFocus(playDVDButton)) return;
  if (closing?.contains(document.activeElement) &&
      typeof document.activeElement?.blur === "function") {
    document.activeElement.blur();
  }
}

function syncModalInertness(closing = null) {
  const pairingActive = !pairing.hidden && closing !== pairing;
  const driveBusyActive = player.dataset.driveBusyState === "active" && closing !== driveBusyDialog;
  const protectedDiscActive = player.dataset.protectionState === "active" &&
    closing !== protectedDiscWarning;
  const playerModalActive = driveBusyActive || protectedDiscActive;

  pairing.inert = closing === pairing ? false : !pairingActive;
  player.inert = pairingActive;
  videoStage.inert = playerModalActive;
  playerTopbar.inert = playerModalActive;
  playerControls.inert = playerModalActive;
  diagnostics.inert = pairingActive || playerModalActive;
  driveBusyDialog.inert = closing === driveBusyDialog
    ? false : pairingActive || !driveBusyActive || protectedDiscActive;
  protectedDiscWarning.inert = closing === protectedDiscWarning
    ? false : pairingActive || !protectedDiscActive;
}

function setPairingVisible(active) {
  const wasActive = !pairing.hidden;
  if (active && (!wasActive || pairingReturnFocus === null)) {
    pairingReturnFocus = document.activeElement;
  }
  if (active) {
    pairing.hidden = false;
    pairing.setAttribute("aria-hidden", "false");
    syncModalInertness();
    tryFocus(pairCode);
  } else if (wasActive) {
    const previous = pairingReturnFocus;
    pairingReturnFocus = null;
    syncModalInertness(pairing);
    if (state.pairingInFlight) {
      restoreFocus(previous, pairing);
    } else if (!tryFocus(previous) && pairing.contains(document.activeElement) &&
        typeof document.activeElement?.blur === "function") {
      // Session resume and trusted-home admission are not user gestures.
      // Leave focus neutral instead of painting a focus ring on player chrome.
      document.activeElement.blur();
    }
    pairing.hidden = true;
    pairing.setAttribute("aria-hidden", "true");
    syncModalInertness();
  } else {
    pairing.hidden = true;
    pairing.setAttribute("aria-hidden", "true");
    syncModalInertness();
  }
}

function setDriveBusy(active, request = null, copy = driveBusyDefaultCopy) {
  const wasActive = player.dataset.driveBusyState === "active";
  if (active && !wasActive) driveBusyReturnFocus = document.activeElement;
  player.dataset.driveBusyState = active ? "active" : "inactive";
  driveBusyCopy.textContent = copy;
  state.takeoverRequest = active ? request : null;
  takeControlButton.disabled = !active || request === null || state.takeoverInFlight;
  if (active) {
    driveBusyDialog.setAttribute("aria-hidden", "false");
    syncModalInertness();
    idleScreensaver.setPlaying(false);
    const target = takeControlButton.disabled ? driveBusyDialog : takeControlButton;
    if (!wasActive || !driveBusyDialog.contains(document.activeElement)) tryFocus(target);
  } else if (wasActive) {
    const previous = driveBusyReturnFocus;
    driveBusyReturnFocus = null;
    syncModalInertness(driveBusyDialog);
    restoreFocus(previous, driveBusyDialog);
    driveBusyDialog.setAttribute("aria-hidden", "true");
    syncModalInertness();
  } else {
    driveBusyDialog.setAttribute("aria-hidden", "true");
    syncModalInertness();
  }
}

function setProtectedDiscWarning(active) {
  const wasActive = player.dataset.protectionState === "active";
  if (active && !wasActive) protectedDiscReturnFocus = document.activeElement;
  player.dataset.protectionState = active ? "active" : "inactive";
  if (active) {
    protectedDiscWarning.setAttribute("aria-hidden", "false");
    syncModalInertness();
    idleScreensaver.setPlaying(false);
    if (!wasActive || !protectedDiscWarning.contains(document.activeElement)) {
      tryFocus(protectedDiscDismiss);
    }
  } else if (wasActive) {
    const previous = protectedDiscReturnFocus;
    protectedDiscReturnFocus = null;
    syncModalInertness(protectedDiscWarning);
    restoreFocus(previous, protectedDiscWarning);
    protectedDiscWarning.setAttribute("aria-hidden", "true");
    syncModalInertness();
  } else {
    protectedDiscWarning.setAttribute("aria-hidden", "true");
    syncModalInertness();
  }
}

function formatPlaybackTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—:——";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}`
    : `${minutes}:${remainder}`;
}

function hideTimelineFlyover() {
  playbackHoverTime.hidden = true;
  playbackHoverTime.setAttribute("aria-hidden", "true");
}

function updateSoftwareDecoderWarning() {
  const active = state.mediaKind === "bluray" &&
    (videoDecoderPreference === "software" ||
      state.blurayStreamInfo?.decoderBackend?.startsWith("ffmpeg-wasm-"));
  softwareDecoderWarning.hidden = !active;
  softwareDecoderWarning.setAttribute("aria-hidden", active ? "false" : "true");
}

function updateTimelineFlyover(event) {
  if (event.pointerType === "touch" || scrubber.disabled ||
      !Number.isFinite(state.durationSeconds) || state.durationSeconds <= 0 ||
      !Number.isFinite(event.clientX)) {
    hideTimelineFlyover();
    return;
  }
  const bounds = scrubber.getBoundingClientRect();
  if (!Number.isFinite(bounds.left) || !Number.isFinite(bounds.width) || bounds.width <= 0) {
    hideTimelineFlyover();
    return;
  }
  const pointerRatio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  const thumbInset = Math.min(bounds.width / 2, playbackScrubberThumbWidthPX / 2);
  const trackWidth = bounds.width - thumbInset * 2;
  const seekRatio = trackWidth > 0
    ? Math.max(0, Math.min(1, (event.clientX - bounds.left - thumbInset) / trackWidth))
    : 0;
  playbackHoverTime.textContent = formatPlaybackTime(state.durationSeconds * seekRatio);
  playbackHoverTime.style.left = `${(pointerRatio * 100).toFixed(2)}%`;
  playbackHoverTime.hidden = false;
  playbackHoverTime.setAttribute("aria-hidden", "false");
}

function synchronizeTimelineFlyover() {
  if (playbackHoverTime.hidden) return;
  const milliseconds = Number(scrubber.value);
  if (Number.isFinite(milliseconds)) {
    playbackHoverTime.textContent = formatPlaybackTime(milliseconds / 1000);
  }
}

let timelineRenderedPosition = null;

function updateTimeline(position = state.positionSeconds) {
  const boundedDuration = Number.isFinite(state.durationSeconds) && state.durationSeconds > 0
    ? state.durationSeconds : 0;
  const boundedPosition = Math.max(0, Math.min(Number.isFinite(position) ? position : 0, boundedDuration));
  timelineRenderedPosition = boundedPosition;
  currentTimeElement.textContent = formatPlaybackTime(boundedPosition);
  currentTimeElement.dateTime = `PT${Math.floor(boundedPosition)}S`;
  durationElement.textContent = boundedDuration > 0 ? formatPlaybackTime(boundedDuration) : "—:——";
  durationElement.dateTime = boundedDuration > 0 ? `PT${Math.floor(boundedDuration)}S` : "";
  scrubber.max = String(Math.max(1, Math.round(boundedDuration * 1000)));
  if (!state.scrubbing) scrubber.value = String(Math.round(boundedPosition * 1000));
  if (boundedDuration === 0) hideTimelineFlyover();
  updateNativeMediaSession();
}

function updateTitleOptions(count, selected) {
  if (!Number.isInteger(count) || count < 1 || count > 99 ||
      !Number.isInteger(selected) || selected < 1 || selected > count) {
    throw new Error("DVD title metadata is malformed");
  }
  if (titleSelect.options?.length !== count) {
    titleSelect.replaceChildren();
    for (let title = 1; title <= count; title += 1) {
      const option = document.createElement("option");
      option.value = String(title);
      option.textContent = `Title ${title}`;
      titleSelect.append(option);
    }
  }
  state.titleCount = count;
  state.currentTitle = selected;
  titleSelect.value = String(selected);
}

function stopDiscRetry() {
  if (state.retryTimer !== null) clearTimeout(state.retryTimer);
  state.retryTimer = null;
}

function scheduleDiscRetry(delayMS = discRetryMS) {
  stopDiscRetry();
  if (!state.waitingForDisc || state.userStopped || state.diagnosticsUnlocked ||
      state.worker !== null || state.attempt !== null) return;
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    beginDVDPlayback({ automatic: true }).catch(error =>
      log("automatic playback failed", { error: boundedText(error?.message, "playback failed") }));
  }, delayMS);
}

function setWaitingForDisc() {
  setDriveBusy(false);
  setProtectedDiscWarning(false);
  state.waitingForDisc = true;
  state.paused = false;
  state.currentTitle = 1;
  state.titleCount = 1;
  state.blurayTitleCount = 0;
  state.preferMainTitle = true;
  state.durationSeconds = 0;
  state.positionSeconds = 0;
  state.seekable = false;
  state.playbackRate = 1;
  state.playbackDirection = "forward";
  state.mediaKind = "unknown";
  state.blurayStreamInfo = null;
  state.playbackFailureText = "";
  updateSoftwareDecoderWarning();
  titleSelect.value = "1";
  updateTimeline();
  playDVDButton.dataset.state = "idle";
  playbackState.textContent = "Insert Disk";
  driveState.textContent = "Insert Disk";
  player.dataset.mediaState = "empty";
  player.dataset.discKind = "unknown";
  player.dataset.blurayState = "inactive";
  idleScreensaver.setPlaying(false);
  updateControlAvailability();
}

function playbackIsActive() {
  return state.mode === modeDVDPlayback && state.worker !== null &&
    !state.stopping && state.playbackStarted;
}

function validPlaybackRate(value) {
  return Number.isInteger(value) && trickPlaybackRates.includes(value);
}

function playbackStatusText() {
  return state.playbackRate > 1
    ? `Fast-forwarding ${state.playbackRate}×`
    : state.mediaKind === "bluray" ? "Playing clear Blu-ray" : "Playing clear DVD";
}

function updateControlAvailability() {
  const capabilityError = playbackCapabilityError();
  const active = playbackIsActive();
  const dvdSession = state.mode === modeDVDPlayback && !state.stopping &&
    (state.worker !== null || state.attempt !== null);
  const controlPending = state.playbackControlPending || state.playbackResetPending;
  const seekable = active && state.seekable && state.durationSeconds > 0 && !controlPending;
  const titleAvailable = (active || player.dataset.mediaState === "loaded" ||
    (state.blurayTitleCount > 0 && !dvdSession && !state.stopping && !state.releasePending)) &&
    state.titleCount > 0;
  playDVDButton.disabled = capabilityError !== "" || state.playbackPreparing || state.stopping ||
    state.releasePending || !(state.generation instanceof Uint8Array) ||
    controlPending || (dvdSession && !active) ||
    (state.worker !== null && state.mode !== modeDVDPlayback);
  stopPlaybackButton.disabled = !dvdSession;
  rewindButton.disabled = true;
  rewindButton.setAttribute("aria-label", "Reverse playback is not available");
  rewindButton.title = "Reverse playback is not available in this proof of concept";
  fastForwardButton.disabled = !active || state.paused || controlPending ||
    state.playbackRate >= trickPlaybackRates.at(-1);
  scrubber.disabled = !seekable;
  titleSelect.disabled = !titleAvailable || controlPending;
  previousTitleButton.disabled = !titleAvailable || controlPending || state.currentTitle <= 1;
  nextTitleButton.disabled = !titleAvailable || controlPending || state.currentTitle >= state.titleCount;
  fullscreenButton.disabled = state.bundledPlayback
    ? !(directVideoFullscreen.active || directVideoFullscreen.ready())
    : !canUseStandardFullscreen() && !directVideoFullscreen.ready() &&
      !(iosFullscreen.available() && iosFullscreen.ready());
  const playLabel = state.paused
    ? "Resume"
    : active && state.playbackRate > 1
      ? "Play at normal speed"
      : active ? "Pause" : "Play";
  playDVDButton.setAttribute("aria-label", playLabel);
  playDVDButton.title = playDVDButton.getAttribute("aria-label");
  const nextRate = trickPlaybackRates[Math.min(
    trickPlaybackRates.length - 1,
    trickPlaybackRates.indexOf(state.playbackRate) + 1,
  )];
  fastForwardButton.setAttribute("aria-label", `Fast forward ${nextRate}×`);
  fastForwardButton.title = fastForwardButton.getAttribute("aria-label");
  if (!active) { nativePlaybackRequested = null; nativeSeekRequested = null; }
  if (nativePlaybackRequested === null && !nativePlaybackApplying) iosFullscreen.syncPaused(state.paused);
  if (nativePlaybackRequested === null && !nativePlaybackApplying) directVideoFullscreen.syncPaused(state.paused);
  applyNativeSeekRequest();
  applyNativePlaybackRequest();
  updateNativeMediaSession();
}

function updateNativeMediaSession() {
  if (canUseStandardFullscreen() || !iosFullscreen.available()) return;
  nativeMediaSession.update({ active: playbackIsActive(), paused: state.paused,
    seekable: state.seekable, position: state.positionSeconds, duration: state.durationSeconds,
    rate: state.playbackRate, title: state.currentTitle, titleCount: state.titleCount,
    kind: state.mediaKind });
}

function requestNativePlayback(paused) {
  if (!playbackIsActive()) return;
  nativePlaybackRequested = paused;
  applyNativePlaybackRequest();
}

function requestNativeSeek(positionSeconds) {
  if (!state.bundledPlayback || !playbackIsActive() || !Number.isFinite(positionSeconds)) return;
  nativeSeekRequested = Math.max(0, positionSeconds - state.bundledTimelineShift);
  applyNativeSeekRequest();
}

function applyNativeSeekRequest() {
  if (nativeSeekRequested === null || !playbackIsActive() ||
      state.playbackControlPending || state.playbackResetPending) return;
  const position = nativeSeekRequested;
  nativeSeekRequested = null;
  seekPlayback(position);
}

function applyNativePlaybackRequest() {
  if (nativePlaybackRequested === null || nativePlaybackApplying || !playbackIsActive() ||
      state.playbackControlPending || state.playbackResetPending) return;
  const paused = nativePlaybackRequested;
  nativePlaybackRequested = null;
  nativePlaybackApplying = true;
  setPlaybackPaused(paused).catch(error =>
    log("iOS playback control failed", { error: boundedText(error?.message, "playback failed") }))
    .finally(() => { nativePlaybackApplying = false; updateControlAvailability(); });
}

function handleNativeMediaAction(action, details) {
  if (!playbackIsActive()) return;
  if (action === "play" || action === "pause") { requestNativePlayback(action === "pause"); return; }
  if (action === "stop") { stopPlaybackByUser(); return; }
  if (action === "seekto") { seekPlayback(details.seekTime); return; }
  if (action === "seekbackward" || action === "seekforward") {
    const offset = Number.isFinite(details.seekOffset) && details.seekOffset > 0 ? details.seekOffset : 10;
    seekPlayback(state.positionSeconds + (action === "seekbackward" ? -offset : offset));
    return;
  }
  if (action === "previoustrack" || action === "nexttrack") {
    selectTitle(state.currentTitle + (action === "previoustrack" ? -1 : 1));
  }
}

function clearControlsTimer() {
  if (state.controlsTimer !== null) clearTimeout(state.controlsTimer);
  state.controlsTimer = null;
}

function controlsHideDelay() {
  const configured = Number(player.dataset.autoHideMs);
  return Number.isFinite(configured) && configured >= 0 ? configured : controlsHideMS;
}

function controlsCanAutoHide() {
  return document.fullscreenElement === player && playbackIsActive() && !state.paused &&
    !state.keyboardFocusInChrome;
}

function showPlayerControls() {
  player.dataset.controlsHidden = "false";
  clearControlsTimer();
  if (controlsCanAutoHide()) {
    state.controlsTimer = setTimeout(() => {
      state.controlsTimer = null;
      if (controlsCanAutoHide()) {
        player.dataset.controlsHidden = "true";
      }
    }, controlsHideDelay());
  }
}

function isPlayerChrome(element) {
  return typeof element?.closest === "function" && element.closest(".player-chrome") !== null;
}

function noteKeyboardInput(target) {
  state.inputModality = "keyboard";
  state.keyboardFocusInChrome = isPlayerChrome(target);
  player.dataset.inputModality = "keyboard";
}

function notePointerInput() {
  state.inputModality = "pointer";
  state.keyboardFocusInChrome = false;
  player.dataset.inputModality = "pointer";
}

function handlePlayerPointerDown(event) {
  notePointerInput();
  const touchTap = event.pointerType === "touch";
  const fullscreenPlayback = document.fullscreenElement === player || iosFullscreen.active || directVideoFullscreen.active;
  if (touchTap && fullscreenPlayback && playbackIsActive() && !state.paused &&
      !isPlayerChrome(event.target)) {
    if (player.dataset.controlsHidden === "true") showPlayerControls();
    else {
      clearControlsTimer();
      player.dataset.controlsHidden = "true";
    }
    return;
  }
  showPlayerControls();
}

function activeModalTabStops() {
  if (!pairing.hidden) return [pairCode, pairSubmitButton];
  if (player.dataset.protectionState === "active") return [protectedDiscDismiss];
  if (player.dataset.driveBusyState === "active") {
    return takeControlButton.disabled ? [driveBusyDialog] : [takeControlButton];
  }
  return [];
}

function trapModalTab(event) {
  if (event.key !== "Tab") return;
  const stops = activeModalTabStops().filter(element =>
    element !== null && element.disabled !== true && element.inert !== true && element.hidden !== true);
  if (stops.length === 0) return;
  const current = stops.indexOf(document.activeElement);
  const wrap = current === -1 || (event.shiftKey === true ? current === 0 : current === stops.length - 1);
  if (!wrap) return;
  event.preventDefault();
  tryFocus(event.shiftKey === true ? stops.at(-1) : stops[0]);
}

function primeAudioContext() {
  if (state.audioContext === null || state.audioContext.state === "closed") {
    const AudioContextConstructor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    state.audioContext = new AudioContextConstructor({ latencyHint: "playback" });
    nativeAudioGain = null;
    if (!canUseStandardFullscreen() && iosFullscreen.available()) {
      nativeAudioGain = state.audioContext.createGain();
      nativeAudioGain.gain.value = nativeVolume;
      nativeAudioGain.connect(state.audioContext.destination);
    }
  }
  const resumed = state.audioContext.resume();
  if (resumed !== null && typeof resumed?.catch === "function") resumed.catch(() => {});
  return resumed;
}

function handleDiagnosticsKey(event) {
  const expected = diagnosticsSequence[state.diagnosticsSequenceIndex];
  const key = event.key?.length === 1 ? event.key.toLowerCase() : event.key;
  if (key === expected) {
    state.diagnosticsSequenceIndex += 1;
    if (state.diagnosticsSequenceIndex !== diagnosticsSequence.length) return;
    state.diagnosticsSequenceIndex = 0;
    state.diagnosticsUnlocked = true;
    state.userStopped = true;
    stopDiscRetry();
    diagnostics.hidden = false;
    idleScreensaver.noteActivity();
    if (state.mode === modeDVDPlayback || state.attempt !== null) {
      requestStop("diagnostics opened", 1000);
    }
    log("diagnostics unlocked");
    return;
  }
  state.diagnosticsSequenceIndex = key === diagnosticsSequence[0] ? 1 : 0;
  if (key === "Escape" && state.diagnosticsUnlocked && !diagnostics.hidden) {
    diagnostics.hidden = true;
  }
}

function canUseStandardFullscreen() {
  return document.fullscreenEnabled !== false && typeof player.requestFullscreen === "function" &&
    typeof document.exitFullscreen === "function";
}

function prepareIOSFullscreen(frameWasPresented = false) {
  if (state.bundledPlayback || nativeVideoOutput.active) return;
  if (!canUseStandardFullscreen() && iosFullscreen.available()) {
    if (!frameWasPresented) iosFullscreen.updateFrame(state.videoGeometry);
    if (iosFullscreen.snapshot().phase === "idle") iosFullscreen.prepare();
  }
}

async function toggleFullscreen() {
  try {
    if (directVideoFullscreen.active) { await directVideoFullscreen.exit(); return; }
    if (iosFullscreen.active) { iosFullscreen.exit(); return; }
    if (state.bundledPlayback) {
      if (directVideoFullscreen.ready()) await directVideoFullscreen.enter();
      return;
    }
    if (canUseStandardFullscreen()) {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player.requestFullscreen({ navigationUI: "hide" });
      return;
    }
    if (directVideoFullscreen.ready()) await directVideoFullscreen.enter();
    else iosFullscreen.enter();
  } catch (error) {
    log("fullscreen unavailable", { error: boundedText(error?.message, "fullscreen request failed") });
  }
}

function handleFullscreenChange() {
  const fullscreen = document.fullscreenElement === player || iosFullscreen.active || directVideoFullscreen.active;
  fullscreenButton.setAttribute("aria-label", fullscreen ? "Exit fullscreen" : "Enter fullscreen");
  fullscreenButton.title = fullscreen ? "Exit fullscreen" : "Enter fullscreen";
  fitVideoCanvas();
  showPlayerControls();
}

function folderCapabilityError() {
  if (globalThis.isSecureContext !== true) return "a secure browser context is required";
  if (typeof Worker !== "function") return "Workers are unavailable";
  if (state.folderSource === null) return "no disc folder is selected";
  return "";
}

function playbackCapabilityError() {
  const transportError = folderSourceMode ? folderCapabilityError() : proofCapabilityError();
  if (transportError !== "") return transportError;
  if (videoContext === null) return "Canvas 2D video is unavailable";
  if (typeof (globalThis.AudioContext ?? globalThis.webkitAudioContext) !== "function") {
    return "Web Audio is unavailable";
  }
  return "";
}

function resetPlaybackClock() {
  state.videoAudioSkewMilliseconds = null;
  state.playbackPTS = null;
  state.playbackWallMS = 0;
  state.playbackAudioTime = 0;
  state.audioScheduledThrough = 0;
  state.playbackPausedAtMS = null;
}

function closeVideoFrame(frame) {
  if (frame === null || typeof frame !== "object" || typeof frame.close !== "function") return;
  try { frame.close(); } catch (_) { /* transferred frame may already be closed */ }
  debugOverlay.increment("videoFramesClosed");
}

function discardPendingVideo(pending) {
  if (pending?.pixels instanceof Uint8ClampedArray) pending.pixels.fill(0);
  if (pending?.frame !== undefined) closeVideoFrame(pending.frame);
  debugOverlay.increment("videoDropped");
  debugOverlay.increment("videoFramesMainDropped");
}

function stopPlaybackOutput({ clear = true, returnCredits = false, keepNativeVideo = false,
  keepScheduledAudio = false } = {}) {
  if (clear) directVideoFullscreen.stop();
  if (!keepNativeVideo && state.bundledPlayback) {
    state.bundledGeneration += 1;
    state.bundledPending = 0;
    state.bundledChain = Promise.resolve();
    bundledVideoOutput.stop();
  }
  if (!keepNativeVideo) nativeVideoOutput.stop({ clear });
  const mediaWorker = state.mediaWorker;
  for (const [timer, pending] of state.videoTimers) {
    clearTimeout(timer);
    discardPendingVideo(pending);
    if (returnCredits && mediaWorker !== null) {
      postPlaybackCredit(mediaWorker, "video", pending.playbackEpoch);
    }
  }
  state.videoTimers.clear();
  if (!keepScheduledAudio) {
    for (const [source, epoch] of state.audioSources) {
      source.onended = null;
      try { source.stop(); } catch (_) { /* an ended source is already stopped */ }
      try { source.disconnect(); } catch (_) { /* best-effort graph cleanup */ }
      if (returnCredits && mediaWorker !== null) postPlaybackCredit(mediaWorker, "audio", epoch);
    }
    state.audioSources.clear();
    resetPlaybackClock();
  }
  if (clear) {
    iosFullscreen.stop();
    state.videoGeometry = null;
    if (videoContext !== null) videoContext.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
  }
  updateBlurayOutputGauges();
}

function audioPresentationDeadlineMS(context, targetTime, nowMS) {
  // currentTime is the audio processing position. The speaker can still be
  // playing earlier samples, especially with Android's playback latency hint.
  // Use the browser's audio-output/performance clock mapping for video.
  if (typeof context.getOutputTimestamp === "function") {
    try {
      const timestamp = context.getOutputTimestamp();
      if (Number.isFinite(timestamp?.contextTime) && timestamp.contextTime > 0 &&
          Number.isFinite(timestamp.performanceTime) && timestamp.performanceTime > 0 &&
          Math.abs(nowMS - timestamp.performanceTime) <= 1000) {
        const outputNow = timestamp.contextTime + (nowMS - timestamp.performanceTime) / 1000;
        const outputLag = context.currentTime - outputNow;
        if (outputLag >= -0.05 && outputLag <= maxScheduleAheadSeconds) {
          return timestamp.performanceTime + (targetTime - timestamp.contextTime) * 1000;
        }
      }
    } catch (_) { /* fall back while the device timestamp is unavailable */ }
  }
  return nowMS + (targetTime - context.currentTime) * 1000;
}

function establishPlaybackClock(ptsSeconds) {
  if (!Number.isFinite(ptsSeconds)) throw new Error("decoded frame timestamp is invalid");
  if (state.playbackPTS === null) {
    state.playbackPTS = ptsSeconds;
    state.playbackWallMS = performance.now() + playbackStartLeadSeconds * 1000;
    state.playbackAudioTime = state.audioContext.currentTime + playbackStartLeadSeconds;
  }
}

function advancePlaybackPosition(ptsSeconds) {
  const position = Math.max(0, Math.min(
    ptsSeconds,
    state.durationSeconds || ptsSeconds,
  ));
  // Audio is queued ahead while video is reported when it is painted. Their
  // interleaved PTS values may therefore arrive out of order. A reset changes
  // epochs before moving the position backwards, so within one epoch the UI
  // clock must only advance.
  state.positionSeconds = Math.max(state.positionSeconds, position);
  // Keep the playback clock exact; the controls only need four updates per
  // media second. Replacing their DOM on every PCM packet/video frame forces
  // expensive layout work in Chromium's range control on older tablets.
  if (timelineRenderedPosition === null ||
      Math.abs(state.positionSeconds - timelineRenderedPosition) >= 0.25) updateTimeline();
}

function postPlaybackCredit(mediaWorker, kind, playbackEpoch = state.playbackEpoch) {
  if (state.mediaWorker !== mediaWorker || state.stopping || state.mode !== modeDVDPlayback) return;
  try {
    mediaWorker.postMessage({
      type: "dvd-playback-credit", kind, count: 1, playbackEpoch,
      ...(kind === "video" && state.audioContext !== null && state.playbackHasAudio ? {
        audioHeadroomSeconds: Math.min(60, Math.max(0,
          state.audioScheduledThrough - state.audioContext.currentTime)),
      } : {}),
    });
  } catch (_) {
    requestStop("playback credit failed", 4006);
  }
}

function maybeMarkPlaybackReady() {
  // Output already in transit from the Worker can arrive after Pause.
  if (state.mode !== modeDVDPlayback || state.stopping || state.paused || !state.playbackStarted ||
      !state.playbackHasVideo || !state.playbackHasAudio ||
      playDVDButton.dataset.state === "playing" || playDVDButton.dataset.state === "trick") return;
  playDVDButton.dataset.state = state.playbackRate > 1 ? "trick" : "playing";
  state.waitingForDisc = false;
  playbackState.textContent = playbackStatusText();
  driveState.textContent = state.playbackRate > 1
    ? `${state.driveLabel}: title ${state.currentTitle} at ${state.playbackRate}×`
    : `${state.driveLabel}: playing title ${state.currentTitle}`;
  idleScreensaver.setPlaying(true);
  if (state.mediaKind === "bluray") player.dataset.blurayState = "playing";
  updateControlAvailability();
  showPlayerControls();
  if (state.mediaKind === "bluray") {
    updateBlurayDebugState({
      transport: "ready",
      app: "bluray-playback",
      playback: "playing",
      pipelineStage: "demux-decode",
      decoder: "configured",
      decoderConfigSupported: true,
      decoderCanaryPassed: true,
      audioContext: debugAudioContextState(),
    });
    log("BLURAY PLAYBACK READY", {
      kind: "clear-bluray",
      title: state.currentTitle,
      decoderBackend: state.blurayStreamInfo?.decoderBackend ?? "unknown",
    });
  } else {
    log("PLAYBACK READY", { kind: "clear-dvd", title: state.currentTitle });
  }
}

function maybeFinishPlayback() {
  if (state.mode !== modeDVDPlayback || state.stopping || !state.playbackEOF ||
      state.audioSources.size !== 0 || state.videoTimers.size !== 0 ||
      nativeVideoOutput.pending !== 0 || state.bundledPlayback &&
        (state.bundledPending !== 0 || !nativeVideo.ended)) return;
  state.playbackComplete = true;
  playDVDButton.dataset.state = "passed";
  playbackState.textContent = "Playback complete";
  idleScreensaver.setPlaying(false);
  updateControlAvailability();
  log("PLAYBACK COMPLETE", {
    kind: state.mediaKind === "bluray" ? "clear-bluray" : "clear-dvd",
    title: state.currentTitle,
  });
  requestStop(`${state.mediaKind === "bluray" ? "Blu-ray" : "DVD"} playback complete`, 1000);
}

function fitVideoCanvas() {
  if (state.videoGeometry === null || iosFullscreen.active || directVideoFullscreen.active) return;
  const { width, height, sampleAspectRatio } = state.videoGeometry;
  const stage = videoStage.getBoundingClientRect();
  if (!Number.isFinite(stage.width) || stage.width <= 0 ||
      !Number.isFinite(stage.height) || stage.height <= 0) return;

  const displayAspectRatio = width * sampleAspectRatio.numerator /
    (height * sampleAspectRatio.denominator);
  if (!Number.isFinite(displayAspectRatio) || displayAspectRatio <= 0) return;
  let displayWidth = stage.width;
  let displayHeight = displayWidth / displayAspectRatio;
  if (displayHeight > stage.height) {
    displayHeight = stage.height;
    displayWidth = displayHeight * displayAspectRatio;
  }
  videoCanvas.style.width = `${displayWidth}px`;
  videoCanvas.style.height = `${displayHeight}px`;
  if (state.mediaKind === "bluray") {
    // A native 4K frame need not be painted into a 4K canvas when the screen
    // shows fewer pixels. Decode at source resolution, then scale directly
    // into the visible physical pixels rather than scaling a second texture.
    const pixelRatio = Number.isFinite(globalThis.devicePixelRatio) && globalThis.devicePixelRatio > 0
      ? globalThis.devicePixelRatio : 1;
    const canvasWidth = Math.max(1, Math.min(width, Math.ceil(displayWidth * pixelRatio)));
    const canvasHeight = Math.max(1, Math.min(height, Math.ceil(displayHeight * pixelRatio)));
    if (videoCanvas.width !== canvasWidth || videoCanvas.height !== canvasHeight) {
      videoCanvas.width = canvasWidth;
      videoCanvas.height = canvasHeight;
    }
  }
}

function updateVideoGeometry(width, height, durationSeconds, sampleAspectRatio) {
  const previous = state.videoGeometry;
  const changed = previous === null || previous.width !== width || previous.height !== height ||
    previous.sampleAspectRatio.numerator !== sampleAspectRatio.numerator ||
    previous.sampleAspectRatio.denominator !== sampleAspectRatio.denominator;
  state.videoGeometry = { width, height, durationSeconds,
    sampleAspectRatio: { numerator: sampleAspectRatio.numerator, denominator: sampleAspectRatio.denominator } };
  // Resize/fullscreen events fit the existing geometry separately. Querying
  // layout and writing the same CSS size on every frame adds presentation lag.
  if (changed) {
    if (state.mediaKind === "bluray") {
      videoCanvas.width = width;
      videoCanvas.height = height;
    }
    fitVideoCanvas();
  }
}

function displayVideoFrame(mediaWorker, message) {
  const {
    width,
    height,
    sampleAspectRatio,
    ptsSeconds,
    durationSeconds,
    playbackRate,
    playbackEpoch,
    rgba,
    frame,
  } = message;
  const byteLength = width * height * 4;
  if (!Number.isInteger(width) || width < 1 || width > maxDVDWidth ||
      !Number.isInteger(height) || height < 1 || height > maxDVDHeight ||
      sampleAspectRatio === null || typeof sampleAspectRatio !== "object" ||
      !Number.isInteger(sampleAspectRatio.numerator) ||
      sampleAspectRatio.numerator < 1 || sampleAspectRatio.numerator > 0x7fffffff ||
      !Number.isInteger(sampleAspectRatio.denominator) ||
      sampleAspectRatio.denominator < 1 || sampleAspectRatio.denominator > 0x7fffffff ||
      (sampleAspectRatio.numerator < sampleAspectRatio.denominator
        ? Math.floor(width * sampleAspectRatio.numerator /
          sampleAspectRatio.denominator) < 1
        : Math.floor(height * sampleAspectRatio.denominator /
          sampleAspectRatio.numerator) < 1) ||
      !Number.isFinite(ptsSeconds) || !Number.isFinite(durationSeconds) ||
      durationSeconds < 0 || durationSeconds > 2 ||
      !validPlaybackRate(playbackRate) ||
      !Number.isInteger(playbackEpoch) || playbackEpoch !== state.playbackEpoch ||
      (frame === undefined
        ? !(rgba instanceof ArrayBuffer) || rgba.byteLength !== byteLength
        : rgba !== undefined || frame === null || typeof frame.close !== "function" ||
          frame.codedWidth !== width || frame.codedHeight !== height ||
          frame.visibleRect?.x !== 0 || frame.visibleRect?.y !== 0 ||
          frame.visibleRect?.width !== width || frame.visibleRect?.height !== height)) {
    throw new Error("decoded video frame is malformed");
  }
  if (playbackRate !== state.playbackRate) {
    if (frame !== undefined) closeVideoFrame(frame);
    else new Uint8Array(rgba).fill(0);
    debugOverlay.increment("videoDropped");
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    return;
  }
  if (applyFilterSkip(ptsSeconds)) {
    if (frame !== undefined) closeVideoFrame(frame);
    else new Uint8Array(rgba).fill(0);
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    return;
  }
  establishPlaybackClock(ptsSeconds);
  const targetMS = state.playbackWallMS +
    (ptsSeconds - state.playbackPTS) * 1000 / playbackRate;
  const delayMS = Math.max(0, targetMS - performance.now());
  if (delayMS > maxScheduleAheadSeconds * 1000) throw new Error("decoded video is too far ahead");

  const pixels = frame === undefined ? new Uint8ClampedArray(rgba) : null;
  let timer = null;
  const draw = () => {
    if (timer !== null) {
      state.videoTimers.delete(timer);
      updateBlurayOutputGauges();
    }
    if (state.mediaWorker !== mediaWorker || state.stopping || state.mode !== modeDVDPlayback) {
      if (pixels !== null) pixels.fill(0);
      if (frame !== undefined) closeVideoFrame(frame);
      debugOverlay.increment("videoDropped");
      return;
    }
    if (videoCanvas.width !== width || videoCanvas.height !== height) {
      videoCanvas.width = width;
      videoCanvas.height = height;
    }
    updateVideoGeometry(width, height, durationSeconds / playbackRate, sampleAspectRatio);
    let nativeFrameRendered = false;
    try {
      if (frame !== undefined) {
        nativeFrameRendered = !canUseStandardFullscreen() && iosFullscreen.presentFrame(frame, state.videoGeometry);
        if (!nativeFrameRendered) videoContext.drawImage(frame, 0, 0, width, height);
      } else {
        const image = videoContext.createImageData(width, height);
        image.data.set(pixels);
        videoContext.putImageData(image, 0, 0);
      }
    } catch (error) {
      log("DVD video output failed", { error: boundedText(error.message, "video draw failed") });
      requestStop("DVD video output failed", 4006);
      return;
    } finally {
      if (pixels !== null) pixels.fill(0);
      if (frame !== undefined) closeVideoFrame(frame);
    }
    debugOverlay.increment("videoRendered");
    playbackHealthRendered += 1;
    advancePlaybackPosition(ptsSeconds);
    state.playbackHasVideo = true;
    prepareIOSFullscreen(nativeFrameRendered);
    maybeMarkPlaybackReady();
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    maybeFinishPlayback();
  };
  if (delayMS <= 1) draw();
  else {
    timer = setTimeout(draw, delayMS);
    state.videoTimers.set(timer, { playbackEpoch, pixels, ...(frame === undefined ? {} : { frame }) });
  }
}

function greatestCommonDivisor(left, right) {
  while (right !== 0) [left, right] = [right, left % right];
  return left;
}

function validBlurayFrameGeometry(frame, message) {
  const {
    width, height, codedWidth, codedHeight, visibleRect,
    displayWidth, displayHeight, sampleAspectRatio,
  } = message;
  const frameVisibleRect = frame?.visibleRect;
  const stream = state.blurayStreamInfo;
  const surfaceBounds = stream === null ? null : blurayVideoFrameSurfaceBounds(
    width,
    height,
    stream.videoCodec,
  );
  const expectedDisplay = stream === null ? null : blurayDisplayGeometry(
    stream.codedWidth,
    stream.codedHeight,
    stream.displayAspectRatio.numerator,
    stream.displayAspectRatio.denominator,
  );
  return stream !== null &&
    Number.isInteger(width) && width >= 2 && width <= maxBlurayRasterWidth && width % 2 === 0 &&
    Number.isInteger(height) && height >= 2 && height <= maxBlurayRasterHeight && height % 2 === 0 &&
    width === stream.codedWidth && height === stream.codedHeight &&
    surfaceBounds !== null &&
    Number.isInteger(codedWidth) && codedWidth >= surfaceBounds.minimumWidth &&
    codedWidth <= surfaceBounds.maximumWidth &&
    Number.isInteger(codedHeight) && codedHeight >= surfaceBounds.minimumHeight &&
    codedHeight <= surfaceBounds.maximumHeight &&
    visibleRect !== null && typeof visibleRect === "object" &&
    visibleRect.x === 0 && visibleRect.y === 0 &&
    visibleRect.width === width && visibleRect.height === height &&
    Number.isInteger(displayWidth) && displayWidth >= 2 && displayWidth <= maxBlurayRasterWidth &&
    Number.isInteger(displayHeight) && displayHeight >= 2 && displayHeight <= maxBlurayRasterHeight &&
    expectedDisplay !== null && displayWidth === expectedDisplay.displayWidth &&
    displayHeight === expectedDisplay.displayHeight &&
    sampleAspectRatio !== null && typeof sampleAspectRatio === "object" &&
    Number.isInteger(sampleAspectRatio.numerator) && sampleAspectRatio.numerator >= 1 &&
    sampleAspectRatio.numerator <= 0x7fffffff &&
    Number.isInteger(sampleAspectRatio.denominator) && sampleAspectRatio.denominator >= 1 &&
    sampleAspectRatio.denominator <= 0x7fffffff &&
    greatestCommonDivisor(sampleAspectRatio.numerator, sampleAspectRatio.denominator) === 1 &&
    sampleAspectRatio.numerator === expectedDisplay.sampleAspectRatio.numerator &&
    sampleAspectRatio.denominator === expectedDisplay.sampleAspectRatio.denominator &&
    sampleAspectRatio.numerator * displayHeight * width ===
      sampleAspectRatio.denominator * displayWidth * height &&
    frame !== null && typeof frame === "object" && typeof frame.close === "function" &&
    frame.codedWidth === codedWidth && frame.codedHeight === codedHeight &&
    frameVisibleRect !== null && typeof frameVisibleRect === "object" &&
    frameVisibleRect.x === visibleRect.x && frameVisibleRect.y === visibleRect.y &&
    frameVisibleRect.width === visibleRect.width && frameVisibleRect.height === visibleRect.height;
}

function blurayFrameDiagnostic(frame, message) {
  const number = value => Number.isFinite(value) ? String(value) : "?";
  let visible = null;
  try { visible = frame?.visibleRect; } catch (_) { /* diagnostic only */ }
  return `coded=${number(frame?.codedWidth)}x${number(frame?.codedHeight)} ` +
    `visible=${number(visible?.x)},${number(visible?.y)},` +
      `${number(visible?.width)}x${number(visible?.height)} ` +
    `display=${number(frame?.displayWidth)}x${number(frame?.displayHeight)} ` +
    `message=${number(message?.width)}x${number(message?.height)}`;
}

function displayBlurayVideoFrame(mediaWorker, message) {
  const frame = message.frame;
  const {
    width,
    height,
    codedWidth,
    codedHeight,
    visibleRect,
    displayWidth,
    displayHeight,
    sampleAspectRatio,
    ptsSeconds,
    durationSeconds,
    playbackRate,
    playbackEpoch,
  } = message;
  let frameOwned = true;
  const drop = () => {
    if (frameOwned) {
      closeVideoFrame(frame);
      frameOwned = false;
    }
    debugOverlay.increment("videoDropped");
    debugOverlay.increment("videoFramesMainDropped");
  };
  if (!validBlurayFrameGeometry(frame, {
    width, height, codedWidth, codedHeight, visibleRect,
    displayWidth, displayHeight, sampleAspectRatio,
  }) ||
      !Number.isFinite(ptsSeconds) || ptsSeconds < 0 || ptsSeconds > 24 * 60 * 60 ||
      !Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 2 ||
      !validPlaybackRate(playbackRate) || !Number.isInteger(playbackEpoch) ||
      playbackEpoch !== state.playbackEpoch) {
    const diagnostic = blurayFrameDiagnostic(frame, message);
    drop();
    throw new Error(`decoded Blu-ray VideoFrame is malformed (${diagnostic})`);
  }
  if (state.mediaKind !== "bluray" || playbackRate !== state.playbackRate) {
    drop();
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    return;
  }
  if (applyFilterSkip(ptsSeconds)) {
    closeVideoFrame(frame);
    frameOwned = false;
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    return;
  }
  establishPlaybackClock(ptsSeconds);
  const nowMS = performance.now();
  // Web Audio owns normal-speed A/V timing. Its device clock can advance
  // differently from performance.now(), especially on Android. Recompute
  // the wall deadline from the audio clock rather than accumulating drift.
  const followsAudio = playbackRate === 1 && state.playbackHasAudio &&
    state.audioContext.state === "running";
  const targetMS = followsAudio
    ? audioPresentationDeadlineMS(state.audioContext,
      state.playbackAudioTime + (ptsSeconds - state.playbackPTS), nowMS)
    : state.playbackWallMS + (ptsSeconds - state.playbackPTS) * 1000 / playbackRate;
  const latenessMS = nowMS - targetMS;
  // Painting stale frames makes an underpowered software decoder visibly
  // stutter while the diagnostics still claim that nothing was dropped.
  // Once a frame is more than roughly two frame periods late, discard it so
  // presentation can catch up to the audio clock and count the real loss.
  const lateDropMS = Math.max(minimumBlurayLateDropMS, durationSeconds * 2000);
  if (latenessMS > lateDropMS) {
    drop();
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    maybeFinishPlayback();
    return;
  }
  const nativeGeometryMatches = frame.displayWidth * displayHeight === frame.displayHeight * displayWidth;
  const useNativeVideo = nativeVideoRequested && nativeGeometryMatches && nativeVideoOutput.available();
  if (!useNativeVideo && nativeVideoOutput.active) nativeVideoOutput.stop();
  // Submit early by the measured video-compositor latency so its presentation,
  // rather than its writable-stream acceptance, lands on the audio deadline.
  const delayMS = Math.max(0, targetMS - nowMS -
    (useNativeVideo ? nativeVideoOutput.presentationLeadMilliseconds : 0));
  // Bound decoded media ahead of the processing clock. The speaker's output
  // latency is separate: a valid frame may need a longer presentation timer
  // even though the decoded-frame queue still has only two credits.
  const mediaAheadMS = followsAudio
    ? (state.playbackAudioTime + ptsSeconds - state.playbackPTS -
      state.audioContext.currentTime) * 1000
    : delayMS;
  if (mediaAheadMS > maxScheduleAheadSeconds * 1000) {
    drop();
    throw new Error("decoded Blu-ray video is too far ahead");
  }

  let scheduledAudioTime = state.playbackAudioTime;
  let scheduledTargetMS = targetMS;
  let timer = null;
  const draw = async () => {
    if (timer !== null) {
      state.videoTimers.delete(timer);
      updateBlurayOutputGauges();
    }
    if (state.mediaWorker !== mediaWorker || state.stopping ||
        state.mode !== modeDVDPlayback || state.playbackEpoch !== playbackEpoch) {
      drop();
      return;
    }
    // A read stall can move the audible timeline after this timer was armed.
    // Keep the frame and its credit until the revised deadline, and reject a
    // timer that ran late instead of painting an expired frame.
    const drawNowMS = performance.now();
    const drawTargetMS = followsAudio
      ? audioPresentationDeadlineMS(state.audioContext,
        state.playbackAudioTime + (ptsSeconds - state.playbackPTS), drawNowMS)
      : state.playbackWallMS + (ptsSeconds - state.playbackPTS) * 1000 / playbackRate;
    if (drawNowMS - drawTargetMS > lateDropMS) {
      drop();
      postPlaybackCredit(mediaWorker, "video", playbackEpoch);
      maybeFinishPlayback();
      return;
    }
    if (followsAudio && (scheduledAudioTime !== state.playbackAudioTime ||
        drawTargetMS - scheduledTargetMS > 5)) {
      scheduledAudioTime = state.playbackAudioTime;
      scheduledTargetMS = drawTargetMS;
      const revisedDelayMS = Math.max(0, drawTargetMS - drawNowMS -
        (useNativeVideo ? nativeVideoOutput.presentationLeadMilliseconds : 0));
      if (revisedDelayMS > 1) {
        timer = setTimeout(draw, revisedDelayMS);
        state.videoTimers.set(timer, { playbackEpoch, frame });
        updateBlurayOutputGauges();
        return;
      }
    }
    let drawError = null;
    let painted = false;
    try {
      updateVideoGeometry(width, height, durationSeconds / playbackRate, sampleAspectRatio);
      // Canvas rendering of a VideoFrame applies its visibleRect before this
      // destination scaling, so coded macroblock padding never enters view.
      const streamed = useNativeVideo
        ? await nativeVideoOutput.present(frame, ptsSeconds) : false;
      if (streamed === null) {
        drop();
        postPlaybackCredit(mediaWorker, "video", playbackEpoch);
        return;
      }
      if (state.mediaWorker !== mediaWorker || state.stopping ||
          state.playbackEpoch !== playbackEpoch) return;
      if (state.paused) {
        drop();
        postPlaybackCredit(mediaWorker, "video", playbackEpoch);
        return;
      }
      const nativeFrameRendered = streamed ||
        (!canUseStandardFullscreen() && iosFullscreen.presentFrame(frame, state.videoGeometry));
      if (!nativeFrameRendered) videoContext.drawImage(frame, 0, 0, videoCanvas.width, videoCanvas.height);
      painted = true;
      if (!streamed) {
        debugOverlay.increment("videoRendered");
        playbackHealthRendered += 1;
        debugOverlay.increment("videoFramesRendered");
      }
      advancePlaybackPosition(ptsSeconds);
      state.playbackHasVideo = true;
      prepareIOSFullscreen(nativeFrameRendered);
      maybeMarkPlaybackReady();
    } catch (error) {
      drawError = error;
    } finally {
      if (frameOwned) {
        closeVideoFrame(frame);
        frameOwned = false;
      }
    }
    if (drawError !== null) {
      if (!painted) {
        debugOverlay.increment("videoDropped");
        debugOverlay.increment("videoFramesMainDropped");
      }
      playDVDButton.dataset.state = "failed";
      log("Blu-ray video output failed", {
        error: boundedText(drawError.message, "VideoFrame draw failed"),
      });
      requestStop("Blu-ray video output failed", 4006);
      return;
    }
    postPlaybackCredit(mediaWorker, "video", playbackEpoch);
    maybeFinishPlayback();
  };
  if (delayMS <= 1) draw();
  else {
    timer = setTimeout(draw, delayMS);
    state.videoTimers.set(timer, { playbackEpoch, frame });
    updateBlurayOutputGauges();
  }
}

function scheduleAudioFrame(mediaWorker, message) {
  const {
    channels,
    sampleRate,
    sampleCount,
    ptsSeconds,
    durationSeconds,
    playbackRate,
    playbackEpoch,
    planes,
  } = message;
  const blurayAudio = state.mediaKind === "bluray";
  if (!Number.isInteger(channels) || channels < 1 || channels > maxAudioChannels ||
      !Number.isInteger(sampleRate) ||
      (blurayAudio
        ? sampleRate < minAudioSampleRate || sampleRate > maxAudioSampleRate
        : !dvdAudioSampleRates.has(sampleRate)) ||
      !Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > maxAudioSamplesPerFrame ||
      !Number.isFinite(ptsSeconds) || !Number.isFinite(durationSeconds) ||
      durationSeconds < 0 || durationSeconds > 2 ||
      !validPlaybackRate(playbackRate) ||
      !Number.isInteger(playbackEpoch) || playbackEpoch !== state.playbackEpoch ||
      !Array.isArray(planes) ||
      planes.length !== channels || planes.some(plane => !(plane instanceof ArrayBuffer) ||
        plane.byteLength !== sampleCount * Float32Array.BYTES_PER_ELEMENT)) {
    throw new Error("decoded audio frame is malformed");
  }
  const samplesByChannel = planes.map(plane => new Float32Array(plane));
  if (samplesByChannel.some(samples => samples.some(sample => !Number.isFinite(sample)))) {
    throw new Error("decoded audio samples are malformed");
  }
  if (playbackRate !== state.playbackRate) {
    for (const samples of samplesByChannel) samples.fill(0);
    postPlaybackCredit(mediaWorker, "audio", playbackEpoch);
    return;
  }
  if (playbackRate > 1) {
    for (const samples of samplesByChannel) samples.fill(0);
    state.playbackHasAudio = true;
    maybeMarkPlaybackReady();
    postPlaybackCredit(mediaWorker, "audio", playbackEpoch);
    return;
  }
  playbackFilter.muteAudio(samplesByChannel, ptsSeconds, sampleRate, state.currentTitle);
  establishPlaybackClock(ptsSeconds);
  const targetTime = state.playbackAudioTime + (ptsSeconds - state.playbackPTS);
  // Seek or failed audio suspension can clear the schedule while retaining
  // knowledge that this title has audio. The first new packet establishes headroom;
  // only an existing schedule can run out and need starvation recovery.
  const audioUnderrun = state.playbackHasAudio && state.audioScheduledThrough > 0 &&
    state.audioContext.currentTime > state.audioScheduledThrough + 0.005;
  if (audioUnderrun) {
    debugOverlay.increment("audioUnderruns");
  }
  const startTime = Math.max(
    // Native video output can follow demuxed audio by several reordered
    // frames. After starvation, rebuild bounded headroom for both outputs
    // instead of restarting sound immediately ahead of the video decoder.
    state.audioContext.currentTime + (blurayAudio && audioUnderrun ? blurayRecoveryLeadSeconds : 0.005),
    targetTime,
    state.audioScheduledThrough,
  );
  if (blurayAudio && startTime - targetTime > 0.005) {
    // Starved audio is scheduled at the current time. Move both clock anchors
    // by the same delay so video follows the audio actually being played;
    // otherwise every later video frame retains an expired deadline.
    const delaySeconds = startTime - targetTime;
    state.playbackAudioTime += delaySeconds;
    state.playbackWallMS += delaySeconds * 1000;
    // Keep the live stream and native fullscreen player during recovery.
    // The bounded pending frame timers recompute this corrected deadline;
    // ending/recreating the track adds a decoder startup to every underrun.
    if (nativeVideoOutput.active) {
      nativeVideoOutput.resetTiming();
      state.videoAudioSkewMilliseconds = null;
    }
  }
  const endTime = startTime + sampleCount / sampleRate;
  const maximumBufferedSeconds = blurayAudio
    ? maxBlurayAudioBufferedMilliseconds / 1000 : maxScheduleAheadSeconds;
  if (endTime - state.audioContext.currentTime > maximumBufferedSeconds) {
    throw new Error("decoded audio is too far ahead");
  }
  const buffer = state.audioContext.createBuffer(channels, sampleCount, sampleRate);
  for (let channel = 0; channel < channels; channel += 1) {
    const samples = samplesByChannel[channel];
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = Math.max(-1, Math.min(1, samples[index]));
    }
    buffer.copyToChannel(samples, channel);
    samples.fill(0);
  }
  const source = state.audioContext.createBufferSource();
  source.buffer = buffer;
  try { source.channelInterpretation = "speakers"; } catch (_) {}
  source.connect(nativeAudioGain ?? state.audioContext.destination);
  source.onended = () => {
    source.onended = null;
    state.audioSources.delete(source);
    updateBlurayOutputGauges();
    try { source.disconnect(); } catch (_) { /* source graph may already be gone */ }
    if (blurayAudio && typeof debugOverlay.recordBlurayAudioFrame === "function") {
      if (!debugOverlay.recordBlurayAudioFrame("ended", sampleCount, channels)) {
        debugOverlay.recordError("media metrics rejected");
      }
    } else {
      debugOverlay.increment("audioFramesEnded");
      debugOverlay.increment("audioSamplesEnded", sampleCount * channels);
    }
    postPlaybackCredit(mediaWorker, "audio", playbackEpoch);
    maybeFinishPlayback();
  };
  state.audioSources.set(source, playbackEpoch);
  try {
    source.start(startTime);
    debugOverlay.increment("audioScheduled");
    if (blurayAudio && typeof debugOverlay.recordBlurayAudioFrame === "function") {
      if (!debugOverlay.recordBlurayAudioFrame("scheduled", sampleCount, channels)) {
        throw new Error("Blu-ray audio telemetry rejected");
      }
    } else {
      debugOverlay.increment("audioFramesScheduled");
      debugOverlay.increment("audioSamplesScheduled", sampleCount * channels);
    }
    state.audioScheduledThrough = endTime;
    updateBlurayOutputGauges();
    advancePlaybackPosition(ptsSeconds);
    state.playbackHasAudio = true;
    maybeMarkPlaybackReady();
  } catch (error) {
    state.audioSources.delete(source);
    updateBlurayOutputGauges();
    source.onended = null;
    try { source.disconnect(); } catch (_) {}
    throw error;
  }
}

async function api(path, options = {}, refreshCSRF = true) {
  const headers = new Headers(options.headers || {});
  if (options.body) headers.set("Content-Type", "application/json");
  if (state.csrf && options.method && options.method !== "GET") {
    headers.set("X-Laserweb-CSRF", state.csrf);
  }
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  if (!response.ok) {
    let body = {};
    try { body = await response.json(); } catch (_) { /* status is enough */ }
    const error = new Error(body.code || `HTTP ${response.status}`);
    error.name = "APIError";
    error.status = response.status;
    error.code = typeof body.code === "string" ? body.code : "";
    if (refreshCSRF && response.status === 403 && body.code === "not_authorized" &&
        state.csrf && options.method && options.method !== "GET") {
      const previous = state.csrf, authEpoch = state.authEpoch;
      let session = null;
      try { session = await api("/api/v1/session", {signal: options.signal}, false); } catch (_) { /* preserve the original failure */ }
      if (state.authEpoch === authEpoch && state.csrf === previous &&
          typeof session?.csrf_token === "string" && session.csrf_token && session.csrf_token !== previous) {
        acceptBrowserSession(session);
        return api(path, options, false);
      }
    }
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

function stopKeepalive() {
  if (state.keepaliveTimer !== null) clearTimeout(state.keepaliveTimer);
  state.keepaliveTimer = null;
}

async function releaseLease(lease) {
  if (!lease) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), leaseReleaseTimeoutMS);
  try {
    await api(`/api/v1/leases/${encodeURIComponent(lease)}`, {
      method: "DELETE",
      keepalive: true,
      signal: controller.signal,
    });
  } catch (error) {
    log("lease release failed", failureDetails(error, "lease release failed"));
  } finally {
    clearTimeout(timeout);
  }
}

function startLeaseRelease(lease) {
  if (!lease) return state.releasePromise;
  if (state.releasePromise !== null) return state.releasePromise;
  state.releasePending = true;
  state.generation = null;
  state.releasePromise = releaseLease(lease);
  updateControlAvailability();
  return state.releasePromise;
}

async function finishLeaseRelease({ refreshDrive = true } = {}) {
  const releasePromise = state.releasePromise;
  if (releasePromise !== null) await releasePromise;
  let refreshed = false;
  if (refreshDrive) {
    try {
      await discover({ autoplay: false });
      refreshed = true;
    } catch (error) {
      log("drive refresh failed", failureDetails(error, "drive refresh failed"));
    }
  }
  if (state.releasePromise === releasePromise) {
    state.releasePromise = null;
    state.releasePending = false;
  }
  refreshCapabilityState();
  return refreshed;
}

function hardAbandonMailbox() {
  if (state.mailbox === null) return;
  try { state.mailbox.abandon(); } catch (_) { /* terminal/corrupt mailboxes are never reused */ }
}

function markSectorProofFailed(code, stage, error) {
  if (state.mode !== modeSectorProof || state.proofSucceeded ||
      sectorProofButton.dataset.state === "cancelled" || sectorProofButton.dataset.state === "failed") return;
  sectorProofButton.dataset.state = "failed";
  driveState.textContent = `${state.driveLabel}: sector proof failed`;
  log("sector proof failed", {
    code: boundedText(code, "browser_failure"),
    stage: boundedText(stage, "coordinator"),
    error: boundedText(error, "browser sector proof stopped"),
  });
}

async function keepLeaseAlive() {
  state.keepaliveTimer = null;
  if (!state.lease || state.worker === null || !state.connected || state.stopping) return;
  const lease = state.lease;
  const worker = state.worker;
  try {
    await api(`/api/v1/leases/${encodeURIComponent(lease)}/keepalive`, {
      method: "POST", body: "{}",
    });
    if (state.lease !== lease || state.worker !== worker || !state.connected || state.stopping) return;
    state.keepaliveTimer = setTimeout(keepLeaseAlive, 10000);
  } catch (error) {
    if (state.lease !== lease || state.worker !== worker || state.stopping) return;
    log("lease keepalive failed", failureDetails(error, "lease keepalive failed"));
    requestStop("lease keepalive failed", 4003);
  }
}

function startKeepalive() {
  stopKeepalive();
  state.keepaliveTimer = setTimeout(keepLeaseAlive, 10000);
}

function fromBase64URL(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

function base64Generation(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomRequestID() {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("secure random takeover identifiers are unavailable");
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return base64Generation(bytes);
}

function createTakeoverRequest({ mode, startPaused, expectedGeneration, requestID, postTakeover = false }) {
  return Object.freeze({ mode, startPaused, expectedGeneration, requestID, postTakeover });
}

function proofCapabilityError() {
  if (globalThis.isSecureContext !== true) return "a secure browser context is required";
  if (globalThis.crossOriginIsolated !== true) return "cross-origin isolation is missing (check COOP/COEP headers)";
  if (typeof SharedArrayBuffer === "undefined") return "SharedArrayBuffer is unavailable";
  if (typeof Worker !== "function" || typeof MessageChannel !== "function") return "two-Worker messaging is unavailable";
  if (typeof Atomics !== "object" || typeof Atomics.wait !== "function") return "Worker Atomics.wait is unavailable";
  return "";
}

function refreshCapabilityState() {
  const error = proofCapabilityError();
  capabilityState.textContent = error === ""
    ? "Browser isolation: ready for local drive playback"
    : `Browser isolation: ${error}`;
  const generationReady = state.generation instanceof Uint8Array && state.generation.length === 16;
  sectorProofButton.disabled = error !== "" || state.worker !== null ||
    state.releasePending || !generationReady;
  connectButton.disabled = state.worker !== null || state.attempt !== null ||
    state.releasePending || !generationReady;
  updateControlAvailability();
}

function discoverFolder() {
  // Each picked folder (and each later session over it) gets a fresh random
  // generation, so a stale arm can never pair with a newer selection.
  if (state.folderSource === null) {
    state.generation = null;
  } else {
    const generation = new Uint8Array(16);
    globalThis.crypto.getRandomValues(generation);
    generation[0] |= 1;
    state.generation = generation;
    state.driveLabel = `Folder ${boundedText(state.folderSource.name, "disc")}`;
    drive.hidden = false;
  }
  refreshCapabilityState();
  setPairingVisible(false);
}

async function discover({ autoplay = false } = {}) {
  if (folderSourceMode) return discoverFolder();
  const response = await api("/api/v1/drives");
  const found = response.drives[0];
  if (found === null || typeof found !== "object" || typeof found.generation !== "string") {
    throw new Error("drive discovery response is malformed");
  }
  const generation = fromBase64URL(found.generation);
  if (generation.length !== 16) throw new Error("drive discovery generation is malformed");
  state.generation = generation;
  state.driveLabel = `${found.vendor} ${found.model}`;
  drive.hidden = false;
  if (!state.proofSucceeded && !state.playbackStarted) driveState.textContent = `${state.driveLabel}: ${found.state}`;
  refreshCapabilityState();
  setPairingVisible(false);
  if (autoplay && !state.diagnosticsUnlocked && !state.userStopped) {
    setWaitingForDisc();
    scheduleDiscRetry(0);
  }
}

function resetConnectionState() {
  nativePlaybackRequested = null;
  nativeSeekRequested = null;
  iosFullscreen.stop();
  state.worker = null;
  state.mediaWorker = null;
  state.mailbox = null;
  state.mailboxCapability = null;
  state.mode = null;
  state.connected = false;
  state.transportReady = false;
  state.mediaArmed = false;
  state.mediaStopped = false;
  state.pendingTransportClose = null;
  state.stopping = false;
  state.playbackStarted = false;
  state.playbackStage = "idle";
  state.playbackHasVideo = false;
  state.playbackHasAudio = false;
  state.playbackEOF = false;
  state.playbackComplete = false;
  state.bundledPlayback = false;
  state.bundledMimeType = null;
  state.paused = false;
  state.playbackControlPending = false;
  state.playbackResetPending = false;
  state.playbackRateTransition = null;
  state.playbackResetTransition = null;
  state.playbackEndSeekPending = false;
  state.playbackStartPaused = false;
  state.playbackEpoch = 0;
  state.playbackRate = 1;
  state.playbackDirection = "forward";
  state.seekable = false;
  state.mediaKind = "unknown";
  state.blurayStreamInfo = null;
  state.playbackFailureText = "";
  updateSoftwareDecoderWarning();
  updateNativeMediaSession();
}

async function finishWorker(worker, details) {
  if (state.worker !== worker) return;
  const finishedMode = state.mode;
  const finishedMediaKind = state.mediaKind;
  const finishedBlurayHadStream = state.blurayStreamInfo !== null;
  const wasStopping = state.stopping;
  const playbackComplete = state.playbackComplete;
  const waitingForDisc = state.waitingForDisc;
  const refreshDrive = !state.proofSucceeded;
  const explicitFailure = playDVDButton.dataset.state === "failed";
  const playbackFailureText = state.playbackFailureText;
  const failedSectorProof = state.mode === modeSectorProof && !state.proofSucceeded && !state.stopping;
  stopKeepalive();
  if (state.stopTimer !== null) clearTimeout(state.stopTimer);
  state.stopTimer = null;
  hardAbandonMailbox();
  commands.disabled = true;
  connectButton.disabled = false;
  cancelButton.disabled = true;
  stopPlaybackButton.disabled = true;
  const lease = state.lease;
  state.lease = "";
  startLeaseRelease(lease);
  const mediaWorker = state.mediaWorker;
  stopPlaybackOutput({ clear: finishedMode !== modeDVDPlayback || !playbackComplete });
  if (finishedMediaKind === "bluray" && finishedBlurayHadStream && wasStopping &&
      !explicitFailure && typeof debugOverlay.finishBluraySnapshot === "function" &&
      !debugOverlay.finishBluraySnapshot({
        transport: "closed",
        audioContext: debugAudioContextState(),
      })) {
    debugOverlay.recordError("media metrics rejected");
  }
  resetConnectionState();
  if (finishedMode === modeDVDPlayback) {
    // Teardown may complete well after the Stop gesture. Re-arm from the
    // settled player state so no intermediate cleanup can strand the idle
    // controller in its playback-suppressed state.
    idleScreensaver.setPlaying(false);
    idleScreensaver.noteActivity();
  }
  if (mediaWorker !== null) mediaWorker.terminate();
  worker.terminate();
  log("socket closed", details);
  if (finishedMode === modeDVDPlayback) {
    const implicitFailure = !playbackComplete &&
      (playDVDButton.dataset.state === "running" || playDVDButton.dataset.state === "decoding" ||
        playDVDButton.dataset.state === "playing");
    if (waitingForDisc) {
      setWaitingForDisc();
    } else {
      playbackState.textContent = playbackComplete
        ? "Playback complete"
        : explicitFailure && playbackFailureText !== ""
          ? playbackFailureText
          : (explicitFailure || implicitFailure) ? "Playback failed" : "Playback stopped";
    }
    if (implicitFailure && !waitingForDisc) {
      playDVDButton.dataset.state = "failed";
      log("DVD playback failed", { code: "socket_closed", stage: "transport" });
    }
  }
  if (failedSectorProof) {
    sectorProofButton.dataset.state = "failed";
    driveState.textContent = `${state.driveLabel}: sector proof failed`;
    log("sector proof failed", {
      code: "socket_closed",
      stage: "transport",
      error: boundedText(details?.reason, "SCSI socket closed before proof completion"),
    });
  }
  refreshCapabilityState();
  const refreshed = await finishLeaseRelease({ refreshDrive });
  if (waitingForDisc && refreshed) scheduleDiscRetry();
}

function requestStop(reason, code = 1000) {
  if (state.stopping) return;
  markSectorProofFailed("browser_stop", "coordinator", reason);
  state.stopping = true;
  if (state.mediaKind === "bluray") {
    const blurayState = {
      transport: "stopping",
      audioContext: debugAudioContextState(),
    };
    if (playDVDButton.dataset.state === "failed") {
      Object.assign(blurayState, {
        playback: "failed",
        pipelineStage: "failed",
        decoder: "failed",
      });
    }
    updateBlurayDebugState(blurayState);
  }
  if (state.mode === modeDVDPlayback && !state.playbackComplete) stopPlaybackOutput();
  if (state.attempt !== null) {
    state.attempt.cancelled = true;
    state.attempt.controller.abort();
  }
  stopKeepalive();
  commands.disabled = true;
  cancelButton.disabled = true;
  stopPlaybackButton.disabled = true;
  state.connected = false;
  updateControlAvailability();
  hardAbandonMailbox();
  const worker = state.worker;
  if (worker !== null) {
    try { worker.postMessage({ type: "close", code, reason: boundedText(reason, "client stop") }); } catch (_) {}
  }
  if (state.mediaWorker !== null) {
    try { state.mediaWorker.postMessage({ type: "cancel" }); } catch (_) {}
  }
  const lease = state.lease || state.attempt?.lease || "";
  state.lease = "";
  if (state.attempt !== null) state.attempt.lease = "";
  startLeaseRelease(lease);
  if (worker !== null) {
    state.stopTimer = setTimeout(() => {
      finishWorker(worker, { code, reason: "hard Worker stop", wasClean: false });
    }, hardStopGraceMS);
  }
}

function resultViews(message) {
  if (!(message.payload instanceof ArrayBuffer) || message.result === null || typeof message.result !== "object") {
    throw new Error("Worker RESULT transfer is malformed");
  }
  const bytes = new Uint8Array(message.payload);
  const result = message.result;
  const values = [result.senseOffset, result.senseLength, result.dataOffset, result.dataLength];
  if (!values.every(Number.isInteger) || values.some(value => value < 0) ||
      result.senseOffset !== resultPayloadOffset ||
      result.senseOffset + result.senseLength !== result.dataOffset ||
      result.dataOffset + result.dataLength !== bytes.length) {
    throw new Error("Worker RESULT offsets are invalid");
  }
  return {
    sense: bytes.subarray(result.senseOffset, result.senseOffset + result.senseLength),
    data: bytes.subarray(result.dataOffset, result.dataOffset + result.dataLength),
  };
}

function maybeArmMediaWorker() {
  if ((state.mode !== modeSectorProof && state.mode !== modeDVDPlayback) ||
      !state.transportReady || state.mediaArmed ||
      state.mediaWorker === null || state.mailboxCapability === null || state.stopping) return;
  const capability = state.mailboxCapability;
  try {
    state.mediaWorker.postMessage({
      type: state.mode === modeDVDPlayback ? "arm-dvd-playback" : "arm-sector-proof",
      ...(state.mode === modeDVDPlayback ? (() => {
        // Bounded diagnostic switches for measuring each DVD improvement on
        // the same device; normal playback uses the defaults in the Worker.
        const parameters = new URLSearchParams(location.search ?? "");
        return {
          ...(parameters.get("dvdVideoQueue") === "2" ? { videoQueueDepth: 2 } : {}),
          ...(parameters.get("dvdReadPrefetch") === "off" ? { readPrefetch: false } : {}),
          // Diagnostic switch: let a protected disc's reads reach the drive
          // to record where playback stops (the drive refuses the read or the
          // stream is undecodable). No key exchange or decryption exists.
          ...(parameters.get("protectedAttempt") === "1" ? { attemptProtected: true,
            protectedTitle: Number.parseInt(parameters.get("protectedTitle") ?? "1", 10) || 1 } : {}),
          ...(parameters.get("dvdVideoOutput") === "rgba" ? { dvdVideoOutputPreference: "rgba" } : {}),
        };
      })() : {}),
      transportIncarnation: capability.transportIncarnation,
      sessionEpoch: capability.sessionEpoch,
      mediaGeneration: Uint8Array.from(capability.mediaGeneration),
      ...(state.mode === modeDVDPlayback
        ? {
            title: state.currentTitle,
            ...(state.preferMainTitle ? {} : { preferMainTitle: false }),
            paused: state.playbackStartPaused,
            ...(bundledVideoRequested ? {bundledOutput: true} : {}),
            ...(videoDecoderPreference === "software"
              ? { videoDecoderPreference: "software" }
              : {}),
          }
        : {}),
    });
    state.mediaArmed = true;
  } catch (error) {
    log("media Worker arm failed", { error: error.message });
    requestStop("media Worker arm failed", 4006);
  }
}

function acceptMailboxCapability(message) {
  if ((state.mode !== modeSectorProof && state.mode !== modeDVDPlayback) ||
      state.mailbox !== null || state.mediaWorker === null ||
      typeof message.sessionEpoch !== "bigint" || !Number.isInteger(message.transportIncarnation) ||
      !(message.mediaGeneration instanceof Uint8Array)) {
    throw new Error("unexpected mailbox capability");
  }
  const binding = {
    transportIncarnation: message.transportIncarnation,
    sessionEpoch: message.sessionEpoch,
    mediaGeneration: message.mediaGeneration,
  };
  state.mailbox = attachMailbox(message.buffer, binding);
  state.mailboxCapability = {
    ...binding,
    mediaGeneration: Uint8Array.from(message.mediaGeneration),
  };
  maybeArmMediaWorker();
}

function handleWorkerMessage(worker, message) {
  if (state.worker !== worker || message === null || typeof message !== "object") return;
  if (state.stopping) {
    if (message.type === "mailbox-capability" && state.mailbox === null) {
      try {
        acceptMailboxCapability(message);
        hardAbandonMailbox();
      } catch (_) {
        // The transport Worker also abandons its mailbox while closing. A
        // malformed late capability is never attached or made reusable.
      }
    } else if (message.type === "closed") {
      const details = { code: message.code, reason: message.reason, wasClean: message.wasClean };
      if (state.mode === modeDVDPlayback && state.mediaKind === "bluray" &&
          state.blurayStreamInfo !== null && state.mediaWorker !== null && !state.mediaStopped) {
        // Preserve the media Worker's final aggregate counters before its
        // sibling transport is torn down. The existing hard-stop timer remains
        // the bounded fallback if a wedged decoder never acknowledges cancel.
        state.pendingTransportClose = { worker, details };
      } else {
        finishWorker(worker, details);
      }
    }
    return;
  }
  switch (message.type) {
    case "debug-metrics":
      if (message.source !== "transport" || !debugOverlay.acceptTransportMetrics(message.metrics)) {
        debugOverlay.recordError("transport metrics rejected");
      } else {
        playbackHealth.observeTransport(message.metrics);
      }
      return;
    case "worker-ready":
      return;
    case "mailbox-capability":
      try {
        acceptMailboxCapability(message);
      } catch (error) {
        log("mailbox capability failed", { error: error.message });
        requestStop("invalid mailbox capability", 4006);
      }
      return;
    case "ready":
      state.connected = true;
      state.transportReady = true;
      commands.disabled = state.mode !== modeManual;
      driveState.textContent = state.mode === modeSectorProof
        ? `${state.driveLabel}: transport ready; waiting for browser probe`
        : state.mode === modeDVDPlayback
          ? `${state.driveLabel}: transport ready; inspecting disc`
          : `${state.driveLabel}: connected`;
      startKeepalive();
      log("READY", {
        maxDataIn: message.maxDataInBytes,
        policyRevision: message.policyRevision,
      });
      maybeArmMediaWorker();
      return;
    case "exec-sent":
      if (state.mode === modeManual) log("EXEC", { transferLength: message.transferLength });
      return;
    case "result": {
      try {
        if (state.mode !== modeManual) throw new Error("manual RESULT arrived during a media session");
        const views = resultViews(message);
        log("RESULT", {
          outcome: message.result.outcome,
          scsiStatus: message.result.scsiStatus,
          policyCode: message.result.policyCode,
          residual: message.result.residual,
          dataLength: views.data.length,
          senseLength: views.sense.length,
        });
        if (message.terminal) requestStop("terminal command result", 4006);
      } catch (error) {
        log("protocol failure", { error: error.message });
        requestStop("invalid Worker result", 4006);
      } finally {
        if (message.payload instanceof ArrayBuffer) new Uint8Array(message.payload).fill(0);
      }
      return;
    }
    case "event":
      commands.disabled = true;
      log("EVENT", {
        code: message.code,
        reason: message.reason,
        observedUnixMS: message.observedUnixMS,
      });
      if (message.terminal) requestStop("terminal server event", 4006);
      return;
    case "command-rejected":
      log("command rejected locally", { error: message.error });
      return;
    case "protocol-failure":
      log("protocol failure", { error: message.error });
      requestStop("transport protocol failure", 4006);
      return;
    case "connection-failure":
      log("connection failed", { error: message.error });
      requestStop("connection failure", 4006);
      return;
    case "transport-error":
      log("WebSocket transport error");
      requestStop("WebSocket transport error", 1011);
      return;
    case "closed":
      finishWorker(worker, { code: message.code, reason: message.reason, wasClean: message.wasClean });
      return;
    default:
      log("Worker protocol failure", { error: "unknown Worker message" });
      requestStop("unknown Worker message", 4006);
  }
}

function acceptPlaybackSnapshot(message) {
  if (!Number.isInteger(message.title) || !Number.isInteger(message.titleCount) ||
      message.titleCount < 1 || message.titleCount > 99 || message.title < 1 ||
      message.title > message.titleCount || !Number.isFinite(message.durationSeconds) ||
      message.durationSeconds < 0 || message.durationSeconds > 24 * 60 * 60 ||
      !Number.isFinite(message.positionSeconds) || message.positionSeconds < 0 ||
      message.positionSeconds > message.durationSeconds ||
      typeof message.seekable !== "boolean" ||
      (message.seekable && message.durationSeconds === 0) ||
      (message.state !== "playing" && message.state !== "paused") ||
      !validPlaybackRate(message.playbackRate) ||
      !Number.isInteger(message.playbackEpoch) || message.playbackEpoch < 1 ||
      message.playbackEpoch > 0x7fffffff) {
    throw new Error("DVD playback state is malformed");
  }
  updateTitleOptions(message.titleCount, message.title);
  state.durationSeconds = message.durationSeconds;
  state.positionSeconds = message.positionSeconds;
  state.seekable = message.seekable;
  state.playbackEpoch = message.playbackEpoch;
  state.playbackRate = message.playbackRate;
  state.playbackDirection = "forward";
  state.paused = message.state === "paused";
  updateTimeline();
  updateControlAvailability();
}

function acceptBlurayStreamInfo(value) {
  const layouts = new Map([
    [1, ["mono", 0x4]],
    [2, ["stereo", 0x3]],
    [6, ["5.1(side)", 0x60f]],
    [7, ["5.1(back)", 0x3f]],
  ]);
  const layoutKey = value?.audioChannelLayout === "5.1(back)" ? 7 : value?.audioChannels;
  const expectedLayout = layouts.get(layoutKey);
  const h264 = value?.videoCodec === "h264";
  const hevc = value?.videoCodec === "hevc";
  const decoderBackendMatchesCodec =
    (h264 && (value.decoderBackend === "webcodecs-h264" ||
      value.decoderBackend === "ffmpeg-wasm-h264" || value.decoderBackend === "media-source-h264")) ||
    (hevc && (value.decoderBackend === "webcodecs-hevc" ||
      value.decoderBackend === "ffmpeg-wasm-hevc" || value.decoderBackend === "media-source-hevc"));
  const codecMetadataIsValid =
    Number.isInteger(value?.profileSpace) && value.profileSpace >= 0 &&
    value.profileSpace <= 3 && Number.isInteger(value?.tierFlag) &&
    value.tierFlag >= 0 && value.tierFlag <= 1 &&
    Number.isInteger(value?.compatibilityFlags) && value.compatibilityFlags >= 0 &&
    value.compatibilityFlags <= 0xffffffff &&
    typeof value?.constraintIndicatorFlags === "string" &&
    /^[0-9A-F]{12}$/.test(value.constraintIndicatorFlags) &&
    Number.isInteger(value?.dynamicRangeType) && value.dynamicRangeType >= 0 &&
    value.dynamicRangeType <= 2 && Number.isInteger(value?.colorSpace) &&
    value.colorSpace >= 0 && value.colorSpace <= 2 &&
    typeof value?.crFlag === "boolean" && typeof value?.hdrPlusFlag === "boolean" &&
    (h264
      ? value.profileSpace === 0 && value.tierFlag === 0 &&
        value.compatibilityFlags === value.compatibilityByte &&
        value.constraintIndicatorFlags === "000000000000" &&
        value.pixelFormat === "yuv420p" && value.bitDepth === 8 &&
        value.dynamicRangeType === 0 && !value.crFlag && !value.hdrPlusFlag
      : hevc && value.profileSpace === 0 && value.tierFlag === 1 &&
        value.profileIDC === 2 && value.compatibilityByte === 0 &&
        value.levelIDC === 153 &&
        value.pixelFormat === "yuv420p10le" && value.bitDepth === 10 &&
        value.dynamicRangeType !== 2);
  if (value === null || typeof value !== "object" || value.kind !== "clear-bluray" ||
      value.container !== "bluray-m2ts" || !decoderBackendMatchesCodec ||
      !codecMetadataIsValid || !Number.isInteger(value.profileIDC) ||
      value.profileIDC < 1 || value.profileIDC > 255 ||
      !Number.isInteger(value.compatibilityByte) || value.compatibilityByte < 0 ||
      value.compatibilityByte > 255 || !Number.isInteger(value.levelIDC) ||
      value.levelIDC < 1 || value.levelIDC > 255 || !Number.isInteger(value.codedWidth) ||
      value.codedWidth < 2 || value.codedWidth > maxBlurayRasterWidth ||
      value.codedWidth % 2 !== 0 ||
      !Number.isInteger(value.codedHeight) || value.codedHeight < 2 ||
      value.codedHeight > maxBlurayRasterHeight || value.codedHeight % 2 !== 0 ||
      !Object.values(BlurayScanMode).includes(value.scanMode) ||
      !["unknown", "progressive", "tt", "bb", "tb", "bt"].includes(value.fieldOrder) ||
      value.displayAspectRatio === null || typeof value.displayAspectRatio !== "object" ||
      value.audioCodec !== "ac3" ||
      value.audioDecoderBackend !== "ffmpeg-wasm" ||
      !Number.isInteger(value.audioSampleRate) || value.audioSampleRate < minAudioSampleRate ||
      value.audioSampleRate > maxAudioSampleRate || !Number.isInteger(value.audioChannels) ||
      value.audioChannels < 1 || value.audioChannels > maxAudioChannels ||
      expectedLayout === undefined || expectedLayout[0] !== value.audioChannelLayout ||
      expectedLayout[1] !== value.audioChannelLayoutMask ||
      value.audioOutputFormat !== "f32-planar") {
    throw new Error("Blu-ray stream information is malformed");
  }
  for (const [numeratorName, denominatorName] of [
    ["frameRateNumerator", "frameRateDenominator"],
    ["avgFrameRateNumerator", "avgFrameRateDenominator"],
    ["realFrameRateNumerator", "realFrameRateDenominator"],
  ]) {
    if (!Number.isInteger(value[numeratorName]) || value[numeratorName] < 1 ||
        value[numeratorName] > 0x7fffffff || !Number.isInteger(value[denominatorName]) ||
        value[denominatorName] < 1 || value[denominatorName] > 0x7fffffff) {
      throw new Error("Blu-ray frame-rate information is malformed");
    }
  }
  const mode = matchBlurayVideoMode({
    rasterWidth: value.codedWidth,
    rasterHeight: value.codedHeight,
    scanMode: value.scanMode,
    frameRateNumerator: value.frameRateNumerator,
    frameRateDenominator: value.frameRateDenominator,
    videoCodec: value.videoCodec,
  });
  const displayGeometry = blurayDisplayGeometry(
    value.codedWidth,
    value.codedHeight,
    value.displayAspectRatio.numerator,
    value.displayAspectRatio.denominator,
  );
  for (const [numeratorName, denominatorName] of [
    ["avgFrameRateNumerator", "avgFrameRateDenominator"],
    ["realFrameRateNumerator", "realFrameRateDenominator"],
  ]) {
    if (!isEquivalentBlurayRate(
      value.frameRateNumerator,
      value.frameRateDenominator,
      value[numeratorName],
      value[denominatorName],
    ) && !(value.scanMode === BlurayScanMode.interlaced && isEquivalentBlurayRate(
      value.frameRateNumerator * 2,
      value.frameRateDenominator,
      value[numeratorName],
      value[denominatorName],
    ))) {
      throw new Error("Blu-ray frame-rate information is inconsistent");
    }
  }
  if (mode === null || displayGeometry === null) {
    throw new Error("Blu-ray video mode information is unsupported");
  }
  const stream = Object.freeze({
    ...value,
    displayAspectRatio: Object.freeze({ ...value.displayAspectRatio }),
  });
  if (videoDecoderPreference === "software" &&
      !stream.decoderBackend.startsWith("ffmpeg-wasm-")) {
    throw new Error("Blu-ray software-decoder override was not honored");
  }
  if (typeof debugOverlay.acceptBlurayStreamInfo !== "function" ||
      !debugOverlay.acceptBlurayStreamInfo(stream)) {
    throw new Error("Blu-ray diagnostics rejected valid stream information");
  }
  state.blurayStreamInfo = stream;
  updateSoftwareDecoderWarning();
}

function failBundledPlayback(error) {
  playDVDButton.dataset.state = "failed";
  playbackState.textContent = "Playback failed";
  log("BUNDLED PLAYBACK FAILED", {error: boundedText(error?.message, "encoded playback failed")});
  requestStop("encoded playback failed", 4006);
}

function appendBundledSegment(mediaWorker, message) {
  const bytes = message.data instanceof ArrayBuffer ? new Uint8Array(message.data) : null;
  if (Number.isInteger(message.playbackEpoch) && message.playbackEpoch < state.playbackEpoch) {
    bytes?.fill(0);
    return;
  }
  if (!state.bundledPlayback || !state.playbackStarted || state.playbackEOF ||
      message.playbackEpoch !== state.playbackEpoch || typeof message.initialization !== "boolean" ||
      message.mimeType !== state.bundledMimeType || bytes === null || bytes.length < 8 ||
      bytes.length > 8 * 1024 * 1024 || state.bundledPending >= 2) {
    bytes?.fill(0);
    throw new Error("Encoded segment is malformed or exceeds its bound");
  }
  const current = state.bundledGeneration;
  state.bundledPending += 1;
  const check = () => current === state.bundledGeneration && state.mediaWorker === mediaWorker &&
    !state.stopping && message.playbackEpoch === state.playbackEpoch;
  const task = state.bundledChain.then(async () => {
    if (!check()) return;
    if (message.initialization) {
      if (bundledVideoOutput.active || !Number.isFinite(message.timelineShiftSeconds) ||
          message.timelineShiftSeconds < 0 || message.timelineShiftSeconds > 16) {
        throw new Error("Encoded initialization has an invalid timeline");
      }
      state.bundledTimelineShift = message.timelineShiftSeconds;
      await bundledVideoOutput.start({mimeType: message.mimeType,
        durationSeconds: state.durationSeconds + state.bundledTimelineShift,
        startSeconds: state.positionSeconds + state.bundledTimelineShift,
        autoplay: !state.paused});
      nativeVideo.playbackRate = state.playbackRate;
      nativeVideo.volume = nativeVolume;
    } else if (!bundledVideoOutput.active) throw new Error("Encoded fragment arrived before initialization");
    if (!check()) return;
    await bundledVideoOutput.append(bytes);
    if (check() && !message.initialization) {
      state.playbackHasVideo = true;
      state.playbackHasAudio = true;
      maybeMarkPlaybackReady();
    }
  }).finally(() => {
    bytes.fill(0);
    if (!check()) return;
    state.bundledPending -= 1;
    mediaWorker.postMessage({type: "bundled-playback-credit", count: 1,
      playbackEpoch: message.playbackEpoch,
      audioHeadroomSeconds: bundledVideoOutput.snapshot().bufferedAheadSeconds,
      positionSeconds: Math.min(state.durationSeconds,
        Math.max(0, nativeVideo.currentTime - state.bundledTimelineShift))});
  });
  state.bundledChain = task;
  task.catch(error => { if (check()) failBundledPlayback(error); });
}

nativeVideo?.addEventListener("ended", () => { if (state.bundledPlayback) maybeFinishPlayback(); });
nativeVideo?.addEventListener("error", () => {
  if (state.bundledPlayback && bundledVideoOutput.active && !state.stopping && nativeVideo.error) {
    failBundledPlayback(new Error(`Native media playback failed (${nativeVideo.error.code})`));
  }
});

function handleMediaMessage(mediaWorker, message) {
  const transferredVideoFrame = ["bluray-video-frame", "dvd-video-frame"].includes(message?.type)
    ? message.frame ?? null : null;
  if (state.mediaWorker !== mediaWorker || message === null || typeof message !== "object") {
    closeVideoFrame(transferredVideoFrame);
    if (message?.data instanceof ArrayBuffer) new Uint8Array(message.data).fill(0);
    return;
  }
  if (message.type === "bluray-video-frame") {
    // Count ownership at the Worker boundary once, independent of whether the
    // current playback epoch will render or immediately discard the frame.
    debugOverlay.increment("videoFramesReceived");
  }
  if (state.stopping) {
    if (message.type === "media-worker-stopped") {
      state.mediaStopped = true;
      const pending = state.pendingTransportClose;
      state.pendingTransportClose = null;
      if (pending !== null) finishWorker(pending.worker, pending.details);
      return;
    }
    if (message.type === "debug-metrics" && message.source === "media") {
      if (!debugOverlay.acceptMediaMetrics(message.metrics)) {
        debugOverlay.recordError("media metrics rejected");
      }
      return;
    }
    if (transferredVideoFrame !== null) {
      closeVideoFrame(transferredVideoFrame);
      debugOverlay.increment("videoFramesMainDropped");
    }
    if (message.type === "dvd-audio-frame" && Array.isArray(message.planes)) {
      for (const plane of message.planes) {
        if (plane instanceof ArrayBuffer) new Uint8Array(plane).fill(0);
      }
    }
    if (message.type === "bundled-video-segment" && message.data instanceof ArrayBuffer) {
      new Uint8Array(message.data).fill(0);
    }
    return;
  }
  switch (message.type) {
    case "protected-attempt":
      log("PROTECTED DISC: CONTINUING (diagnostic)", {
        kind: String(message.kind).slice(0, 16), status: String(message.status).slice(0, 48),
        ...(message.error ? { error: String(message.error).slice(0, 160) } : {}),
      });
      return;
    case "bundled-playback-probe": {
      const expectedEpoch = state.playbackStarted ? state.playbackEpoch : 1;
      if (!bundledVideoRequested || state.mediaKind !== "bluray" ||
          message.playbackEpoch !== expectedEpoch ||
          state.playbackStarted && (state.blurayStreamInfo !== null || state.playbackHasVideo || state.playbackHasAudio) ||
          message.codec !== null && !validBundledVideoCodec(message.codec) ||
          message.audioFormat !== null && !validBundledAudioFormat(message.audioFormat)) {
        requestStop("invalid encoded playback negotiation", 4006);
        return;
      }
      const {audio, videoCodec, mimeType} = selectBundledPlayback({
        codec: message.codec, audioFormat: message.audioFormat,
        opusAvailable: message.opusAvailable === true, opusOnly, h264: bundledH264,
        available: mimeType => bundledVideoOutput.available(mimeType),
      });
      if (state.bundledPlayback && audio === "frames") directVideoFullscreen.stop();
      state.bundledPlayback = audio !== "frames";
      state.bundledMimeType = mimeType;
      mediaWorker.postMessage({type: "bundled-playback-config", videoCodec, audio});
      log("BUNDLED PLAYBACK NEGOTIATED", {mimeType, available: state.bundledPlayback});
      return;
    }
    case "bundled-video-segment":
      try { appendBundledSegment(mediaWorker, message); } catch (error) { failBundledPlayback(error); }
      return;
    case "debug-metrics":
      if (message.source !== "media" || !debugOverlay.acceptMediaMetrics(message.metrics)) {
        debugOverlay.recordError("media metrics rejected");
      } else {
        playbackHealth.observeMedia(message.metrics);
      }
      return;
    case "playback-buffer-resized": {
      const d = message.decision;
      if (d !== null && typeof d === "object" &&
          Number.isSafeInteger(d.sequence) && d.sequence > 0 &&
          ["startup", "low-audio", "read-stall", "stable", "bitrate", "playback-rate"].includes(d.reason) &&
          ["previousBytes", "targetBytes"].every(key => Number.isSafeInteger(d[key]) &&
            d[key] >= 0 && d[key] <= 32 * 1024 * 1024) &&
          Number.isFinite(d.targetSeconds) && d.targetSeconds >= 0.75 && d.targetSeconds <= 6) {
        log("CLIENT BUFFER RESIZED", {
          sequence: d.sequence, reason: d.reason,
          previousBytes: d.previousBytes, targetBytes: d.targetBytes, targetSeconds: d.targetSeconds,
        });
      }
      return;
    }
    case "media-worker-ready":
      return;
    case "sector-proof-progress": {
      const stage = boundedText(message.stage, "unknown");
      if (!proofStages.has(stage) || state.mode !== modeSectorProof || state.stopping) {
        requestStop("invalid media proof progress", 4006);
        return;
      }
      driveState.textContent = `${state.driveLabel}: browser ${stage}`;
      log("SECTOR PROOF", { stage });
      return;
    }
    case "sector-proof-complete": {
      const bindingValid = state.mailbox !== null &&
        message.transportIncarnation === state.mailbox.incarnation &&
        message.sessionEpoch === state.mailbox.sessionEpoch.toString();
      const resultValid = bindingValid && state.mode === modeSectorProof && !state.stopping &&
        message.byteLength === 2048 && message.logicalBlockSize === 2048 &&
        Number.isInteger(message.lastLba) && message.lastLba >= 0 && message.lastLba <= 0xfffffffe &&
        Number.isInteger(message.currentProfile) && message.currentProfile >= 0 && message.currentProfile <= 0xffff;
      if (!resultValid) {
        log("sector proof failed", { error: "malformed media Worker completion" });
        requestStop("invalid media proof completion", 4006);
        return;
      }
      state.proofSucceeded = true;
      sectorProofButton.dataset.state = "passed";
      driveState.textContent = `${state.driveLabel}: sector bridge ready (${message.byteLength} bytes read and wiped)`;
      log("SECTOR BRIDGE READY", {
        byteLength: message.byteLength,
        logicalBlockSize: message.logicalBlockSize,
        lastLba: message.lastLba,
        currentProfile: message.currentProfile,
      });
      requestStop("sector proof complete", 1000);
      return;
    }
    case "sector-proof-failure":
      if (state.stopping) return;
      sectorProofButton.dataset.state = "failed";
      driveState.textContent = `${state.driveLabel}: sector proof failed`;
      log("sector proof failed", {
        code: boundedText(message.code, "media_worker_failure"),
        stage: boundedText(message.stage, "runtime"),
        error: boundedText(message.error, "unknown media Worker failure"),
      });
      requestStop("sector proof failed", 4006);
      return;
    case "disc-playback-detected": {
      const validKind = message.kind === "dvd" || message.kind === "bluray";
      const validProfile = Number.isInteger(message.currentProfile) &&
        message.currentProfile >= 0 && message.currentProfile <= 0xffff;
      if (!validKind || !validProfile ||
          (message.kind === "bluray") !== (message.currentProfile === 0x40) ||
          state.mode !== modeDVDPlayback || state.playbackStarted) {
        requestStop("invalid disc playback detection", 4006);
        return;
      }
      state.mediaKind = message.kind;
      player.dataset.discKind = message.kind;
      updateSoftwareDecoderWarning();
      if (message.kind === "bluray") {
        playbackState.textContent = "Inspecting Blu-ray…";
        driveState.textContent = `${state.driveLabel}: inspecting Blu-ray`;
        updateBlurayDebugState({
          transport: state.connected ? "ready" : "connecting",
          app: "bluray-playback",
          playback: "preparing",
          pipelineStage: "classify-bluray",
          audioContext: debugAudioContextState(),
        });
        log("BLU-RAY DISC DETECTED", { currentProfile: message.currentProfile });
      }
      return;
    }
    case "bluray-classified": {
      const valid = state.mode === modeDVDPlayback && !state.playbackStarted &&
        state.mediaKind === "bluray" && typeof message.clear === "boolean" &&
        typeof message.cataloged === "boolean" &&
        typeof message.protectedOrUnsupported === "boolean" &&
        Number.isInteger(message.titleCount) && Number.isInteger(message.mainTitle) &&
        (message.cataloged
          ? message.titleCount >= 1 && message.titleCount <= 9999 &&
            message.mainTitle >= -1 && message.mainTitle < message.titleCount
          : message.titleCount === -1 && message.mainTitle === -1) &&
        message.clear !== message.protectedOrUnsupported;
      if (!valid) {
        requestStop("invalid Blu-ray classification", 4006);
        return;
      }
      player.dataset.blurayState = message.protectedOrUnsupported
        ? "protected-or-unsupported"
        : message.cataloged ? "clear-playback-pending" : "clear-playback-unavailable";
      log("BLURAY CLASSIFIED", {
        clear: message.clear,
        cataloged: message.cataloged,
        protectedOrUnsupported: message.protectedOrUnsupported,
        titleCount: message.titleCount,
        mainTitle: message.mainTitle,
      });
      state.blurayTitleCount = message.clear && message.cataloged && message.titleCount <= 99
        ? message.titleCount : 0;
      if (state.blurayTitleCount > 0) {
        const selected = state.preferMainTitle
          ? (message.mainTitle >= 0 ? message.mainTitle + 1 : 1)
          : Math.min(state.currentTitle, state.blurayTitleCount);
        updateTitleOptions(state.blurayTitleCount, selected);
      }
      updateControlAvailability();
      return;
    }
    case "dvd-playback-progress": {
      const stage = boundedText(message.stage, "unknown");
      if (!dvdStages.has(stage) || state.mode !== modeDVDPlayback) {
        requestStop("invalid DVD playback progress", 4006);
        return;
      }
      state.playbackStage = stage;
      if (state.mediaKind === "bluray" &&
          (stage === "classify-bluray" || stage === "load-player" || stage === "open-title")) {
        updateBlurayDebugState({
          transport: state.connected ? "ready" : "connecting",
          app: "bluray-playback",
          playback: "preparing",
          pipelineStage: stage,
          audioContext: debugAudioContextState(),
        });
      }
      playbackState.textContent = stage === "open-title"
        ? `Opening title ${state.currentTitle}…`
        : stage === "classify-bluray" ? "Inspecting Blu-ray…" : "Preparing playback…";
      driveState.textContent = `${state.driveLabel}: ${stage}`;
      return;
    }
    case "dvd-playback-started": {
      if (state.mode !== modeDVDPlayback || state.playbackStarted) {
        requestStop("invalid DVD playback start", 4006);
        return;
      }
      try {
        acceptPlaybackSnapshot(message);
        state.playbackStarted = true;
        state.waitingForDisc = false;
        setDriveBusy(false);
        setProtectedDiscWarning(false);
        player.dataset.mediaState = "loaded";
        playDVDButton.dataset.state = state.paused ? "paused" : "decoding";
        playbackState.textContent = state.paused
          ? "Press Play to enable sound"
          : `Decoding title ${state.currentTitle}…`;
        driveState.textContent = state.paused
          ? `${state.driveLabel}: title ${state.currentTitle} ready`
          : `${state.driveLabel}: decoding title ${state.currentTitle}`;
        idleScreensaver.setPlaying(!state.paused);
        if (state.mediaKind === "bluray") {
          updateBlurayDebugState({
            transport: "ready",
            app: "bluray-playback",
            playback: "decoding",
            pipelineStage: "demux-decode",
            decoder: "configured",
            decoderConfigSupported: true,
            audioContext: debugAudioContextState(),
          });
        }
        updateControlAvailability();
        log(state.mediaKind === "bluray" ? "BLURAY TITLE OPEN" : "DVD TITLE OPEN", {
          title: state.currentTitle,
          titleCount: state.titleCount,
          durationSeconds: state.durationSeconds,
        });
      } catch (error) {
        log("DVD playback metadata failed", { error: boundedText(error.message, "invalid metadata") });
        requestStop("invalid DVD playback start", 4006);
      }
      return;
    }
    case "dvd-playback-state":
      try {
        if (!playbackIsActive() || message.playbackEpoch !== state.playbackEpoch) {
          throw new Error("unexpected DVD playback state");
        }
        if (state.playbackControlPending && message.playbackRate !== state.playbackRate) {
          throw new Error("unexpected DVD playback rate acknowledgement");
        }
        const rateTransition = state.playbackRateTransition;
        state.playbackControlPending = false;
        acceptPlaybackSnapshot(message);
        if (rateTransition !== null) {
          log("PLAYBACK RATE ACK", {
            mediaKind: state.mediaKind,
            title: state.currentTitle,
            fromRate: rateTransition.fromRate,
            toRate: state.playbackRate,
            playbackEpoch: state.playbackEpoch,
          });
          state.playbackRateTransition = null;
        }
        playDVDButton.dataset.state = state.paused
          ? "paused" : state.playbackRate > 1 ? "trick" : "playing";
        playbackState.textContent = state.paused ? "Paused" : playbackStatusText();
        idleScreensaver.setPlaying(!state.paused);
        if (state.mediaKind === "bluray") {
          updateBlurayDebugState({
            playback: state.paused ? "decoding" : "playing",
            pipelineStage: "demux-decode",
            decoder: "configured",
            audioContext: debugAudioContextState(),
          });
        }
        if (!state.paused) showPlayerControls();
      } catch (error) {
        log("DVD playback state failed", { error: boundedText(error.message, "invalid state") });
        requestStop("invalid DVD playback state", 4006);
      }
      return;
    case "dvd-playback-reset":
      try {
        if (!playbackIsActive() || (message.reason !== "seek" && message.reason !== "title") ||
            message.playbackEpoch !== state.playbackEpoch) {
          throw new Error("unexpected DVD playback reset");
        }
        const resetTransition = state.playbackResetTransition;
        state.playbackResetPending = false;
        stopPlaybackOutput({ clear: false });
        if (state.mediaKind === "bluray") {
          state.blurayStreamInfo = null;
          updateSoftwareDecoderWarning();
          if (typeof debugOverlay.resetBlurayStreamInfo === "function") {
            debugOverlay.resetBlurayStreamInfo();
          }
        }
        acceptPlaybackSnapshot(message);
        log("PLAYBACK RESET ACK", {
          reason: message.reason,
          mediaKind: state.mediaKind,
          title: state.currentTitle,
          fromSeconds: resetTransition?.fromSeconds ?? state.positionSeconds,
          toSeconds: state.positionSeconds,
          playbackEpoch: state.playbackEpoch,
        });
        state.playbackResetTransition = null;
        state.playbackEOF = false;
        state.playbackHasVideo = false;
        state.playbackHasAudio = false;
        playDVDButton.dataset.state = state.paused ? "paused" : "decoding";
        playbackState.textContent = message.reason === "title"
          ? `Opening title ${state.currentTitle}…`
          : `Seeking to ${formatPlaybackTime(state.positionSeconds)}…`;
        driveState.textContent = `${state.driveLabel}: ${playbackState.textContent.toLowerCase()}`;
        idleScreensaver.setPlaying(!state.paused);
        if (state.mediaKind === "bluray") {
          updateBlurayDebugState({
            playback: "decoding",
            pipelineStage: "demux-decode",
            decoder: "configured",
            decoderConfigSupported: true,
            audioContext: debugAudioContextState(),
          });
        }
      } catch (error) {
        log("DVD playback reset failed", { error: boundedText(error.message, "invalid reset") });
        requestStop("invalid DVD playback reset", 4006);
      }
      return;
    case "bluray-stream-info":
      try {
        if (state.mode !== modeDVDPlayback || state.mediaKind !== "bluray" ||
            !state.playbackStarted || state.blurayStreamInfo !== null) {
          throw new Error("unexpected Blu-ray stream information");
        }
        acceptBlurayStreamInfo(message.stream);
        log("BLURAY DECODER READY", {
          decoderBackend: state.blurayStreamInfo.decoderBackend,
        });
      } catch (error) {
        log("Blu-ray stream metadata failed", {
          error: boundedText(error.message, "invalid stream metadata"),
        });
        requestStop("invalid Blu-ray stream metadata", 4006);
      }
      return;
    case "dvd-video-frame":
      if (state.mode !== modeDVDPlayback || !state.playbackStarted || state.playbackEOF) {
        if (message.frame !== undefined) closeVideoFrame(message.frame);
        if (message.rgba instanceof ArrayBuffer) new Uint8Array(message.rgba).fill(0);
        debugOverlay.increment("videoDropped");
        requestStop("unexpected decoded video frame", 4006);
        return;
      }
      if (Number.isInteger(message.playbackEpoch) && message.playbackEpoch < state.playbackEpoch) {
        if (message.frame !== undefined) closeVideoFrame(message.frame);
        if (message.rgba instanceof ArrayBuffer) new Uint8Array(message.rgba).fill(0);
        debugOverlay.increment("videoDropped");
        return;
      }
      try {
        displayVideoFrame(mediaWorker, message);
      } catch (error) {
        if (message.frame !== undefined) closeVideoFrame(message.frame);
        if (message.rgba instanceof ArrayBuffer) new Uint8Array(message.rgba).fill(0);
        debugOverlay.increment("videoDropped");
        playDVDButton.dataset.state = "failed";
        log("DVD video output failed", { error: boundedText(error.message, "invalid decoded video") });
        requestStop("DVD video output failed", 4006);
      }
      return;
    case "bluray-video-frame":
      if (state.mode !== modeDVDPlayback || state.mediaKind !== "bluray" ||
          !state.playbackStarted || state.playbackEOF) {
        closeVideoFrame(message.frame);
        debugOverlay.increment("videoDropped");
        debugOverlay.increment("videoFramesMainDropped");
        requestStop("unexpected decoded Blu-ray video frame", 4006);
        return;
      }
      if (Number.isInteger(message.playbackEpoch) && message.playbackEpoch < state.playbackEpoch) {
        closeVideoFrame(message.frame);
        debugOverlay.increment("videoDropped");
        debugOverlay.increment("videoFramesMainDropped");
        return;
      }
      try {
        displayBlurayVideoFrame(mediaWorker, message);
      } catch (error) {
        playDVDButton.dataset.state = "failed";
        log("Blu-ray video output failed", {
          error: boundedText(error.message, "invalid decoded VideoFrame"),
        });
        requestStop("Blu-ray video output failed", 4006);
      }
      return;
    case "dvd-audio-frame":
      if (state.mode !== modeDVDPlayback || !state.playbackStarted || state.playbackEOF) {
        if (Array.isArray(message.planes)) {
          for (const plane of message.planes) {
            if (plane instanceof ArrayBuffer) new Uint8Array(plane).fill(0);
          }
        }
        requestStop("unexpected decoded audio frame", 4006);
        return;
      }
      if (Number.isInteger(message.playbackEpoch) && message.playbackEpoch < state.playbackEpoch) {
        for (const plane of message.planes ?? []) {
          if (plane instanceof ArrayBuffer) new Uint8Array(plane).fill(0);
        }
        return;
      }
      try {
        scheduleAudioFrame(mediaWorker, message);
      } catch (error) {
        if (Array.isArray(message.planes)) {
          for (const plane of message.planes) {
            if (plane instanceof ArrayBuffer) new Uint8Array(plane).fill(0);
          }
        }
        playDVDButton.dataset.state = "failed";
        log("DVD audio output failed", { error: boundedText(error.message, "invalid decoded audio") });
        requestStop("DVD audio output failed", 4006);
      }
      return;
    case "dvd-playback-complete":
      if (state.mode !== modeDVDPlayback || !state.playbackStarted || state.playbackEOF) {
        requestStop("invalid DVD playback completion", 4006);
        return;
      }
      try {
        if (message.playbackEpoch !== state.playbackEpoch) {
          throw new Error("unexpected DVD playback completion epoch");
        }
        acceptPlaybackSnapshot(message);
      } catch (_) {
        requestStop("invalid DVD playback completion", 4006);
        return;
      }
      if ((!state.playbackHasVideo && state.videoTimers.size === 0) || !state.playbackHasAudio) {
        const completedEndSeek = state.playbackEndSeekPending &&
          state.positionSeconds === state.durationSeconds;
        if (completedEndSeek) {
          state.playbackEndSeekPending = false;
        } else {
          playDVDButton.dataset.state = "failed";
          playbackState.textContent = "Playback failed";
          log("DVD playback failed", {
            code: "missing_av_output",
            stage: "decode",
            error: "title did not produce both supported video and audio",
          });
          requestStop("DVD title did not produce supported audio and video", 4006);
          return;
        }
      }
      state.playbackEndSeekPending = false;
      state.playbackEOF = true;
      playbackState.textContent = "Finishing buffered playback…";
      log(state.mediaKind === "bluray" ? "BLURAY DECODE COMPLETE" : "DVD DECODE COMPLETE");
      if (state.bundledPlayback) {
        const current = state.bundledGeneration;
        state.bundledChain.then(() => bundledVideoOutput.finish()).then(maybeFinishPlayback).catch(error => {
          if (current === state.bundledGeneration && !state.stopping) failBundledPlayback(error);
        });
      }
      maybeFinishPlayback();
      return;
    case "dvd-playback-failure":
      if (state.mode !== modeDVDPlayback) {
        requestStop("unexpected DVD playback failure", 4006);
        return;
      }
      if (message.code === "no_media") setWaitingForDisc();
      else {
        state.userStopped = true;
        stopDiscRetry();
        state.waitingForDisc = false;
        player.dataset.mediaState = "error";
        playbackState.textContent = message.code === "disc_protected_or_unknown"
          ? "Protected or unsupported disc"
          : message.code === "bluray_unsupported_codec"
            ? "This Blu-ray's video or audio codec is not supported"
          : message.code === "bluray_playback_unavailable"
            ? "Blu-ray playback is not available yet"
          : message.code === "encrypted_stream"
            ? "Playback failed: libbluray reports \"Stream seems to be encrypted\""
          : message.code === "encrypted_units"
            ? "Playback failed: the video stream is encrypted (no AACS decryption)"
          : message.code === "folder_read_refused"
            ? `Playback failed: the disc refused a read (${boundedText(message.readFailure?.name, "read error").slice(0, 40)}${
              message.readFailure?.path ? ` in ${boundedText(message.readFailure.path, "").slice(0, 80)}` : ""})`
          : message.code === "folder_not_disc"
            ? "This folder is not a DVD-Video or Blu-ray disc"
          : message.code === "folder_pick_bdmv_parent"
            ? "Choose the disc's top folder (the one containing BDMV)"
            : "Playback failed";
        state.playbackFailureText = playbackState.textContent;
        if (state.mediaKind === "bluray" &&
            (player.dataset.blurayState === "inactive" ||
              player.dataset.blurayState === "clear-playback-pending")) {
          player.dataset.blurayState = message.code === "disc_protected_or_unknown"
            ? "unknown-or-protected"
            : message.code === "bluray_unsupported_codec"
              ? "unsupported-codec" : "playback-unavailable";
        }
        playDVDButton.dataset.state = "failed";
        driveState.textContent = `${state.driveLabel}: ${playbackState.textContent.toLowerCase()}`;
        idleScreensaver.setPlaying(false);
        setProtectedDiscWarning(message.code === "disc_protected_or_unknown");
      }
      log(state.mediaKind === "bluray" ? "Blu-ray playback unavailable" : "DVD playback failed", {
        ...(message.readFailure ? { readFailure: `${boundedText(message.readFailure.name, "")} ${boundedText(message.readFailure.path, "")}`.slice(0, 200) } : {}),
        code: boundedText(message.code, "dvd_playback_failure"),
        stage: boundedText(message.stage, "runtime"),
        error: boundedText(message.error, "clear DVD playback stopped"),
        ...(typeof message.detail === "string" ? { detail: message.detail.slice(0, 240) } : {}),
      });
      if (state.mediaKind === "bluray") {
        updateBlurayDebugState({
          playback: "failed",
          pipelineStage: "failed",
          decoder: "failed",
          audioContext: debugAudioContextState(),
        });
      }
      requestStop(state.mediaKind === "bluray"
        ? "Blu-ray playback unavailable" : "DVD playback failed", 4006);
      return;
    case "media-worker-stopped":
      return;
    default:
      log("media Worker protocol failure", { error: "unknown media Worker message" });
      requestStop("unknown media Worker message", 4006);
  }
}

function startWorkers(ticket, mode) {
  let worker = null;
  let mediaWorker = null;
  debugOverlay.resetConnection();
  if (mode === modeDVDPlayback && videoDecoderPreference === "software") {
    log("software video decoder forced", { source: "url" });
  }
  try {
    worker = new Worker("/scsi-worker.js", { type: "module", name: "laserweb-scsi-transport" });
    worker.addEventListener("message", event => handleWorkerMessage(worker, event.data));
    worker.addEventListener("error", event => {
      log("transport Worker failed", { error: event.message || "Worker error" });
      requestStop("transport Worker failed", 4006);
    });
    worker.addEventListener("messageerror", () => {
      log("transport Worker message failed");
      requestStop("transport Worker message failed", 4006);
    });
    state.worker = worker;

    if (mode === modeSectorProof || mode === modeDVDPlayback) {
      mediaWorker = new Worker("/media-worker.js", { type: "module", name: "laserweb-scsi-media" });
      mediaWorker.addEventListener("message", event => handleMediaMessage(mediaWorker, event.data));
      mediaWorker.addEventListener("error", event => {
        log("media Worker failed", { error: event.message || "Worker error" });
        requestStop("media Worker failed", 4006);
      });
      mediaWorker.addEventListener("messageerror", () => {
        log("media Worker message failed");
        requestStop("media Worker message failed", 4006);
      });
      state.mediaWorker = mediaWorker;
      const channel = new MessageChannel();
      mediaWorker.postMessage({ type: "attach-transport", port: channel.port1 }, [channel.port1]);
      worker.postMessage({ type: "enable-mailbox", port: channel.port2 }, [channel.port2]);
    }

    const wsScheme = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${wsScheme}//${location.host}/ws/v1/drives/drive0/scsi`;
    worker.postMessage({ type: "connect", url, ticket: ticket.buffer }, [ticket.buffer]);
  } catch (error) {
    if (ticket.byteLength !== 0) ticket.fill(0);
    if (mediaWorker !== null) mediaWorker.terminate();
    if (worker !== null) worker.terminate();
    if (state.worker === worker) resetConnectionState();
    throw error;
  }
}

// Stand-in for the SCSI transport Worker in folder mode. It owns no socket or
// mailbox; "close" simply completes the existing teardown path.
function createFolderSession() {
  const session = {
    postMessage(message) {
      if (message?.type !== "close") return;
      setTimeout(() => handleWorkerMessage(session, {
        type: "closed", code: message.code, reason: message.reason, wasClean: true,
      }), 0);
    },
    terminate() {},
    addEventListener() {},
  };
  return session;
}

function startFolderWorkers(mode) {
  const source = state.folderSource;
  if (source === null) throw new Error("no disc folder is selected");
  let mediaWorker = null;
  const session = createFolderSession();
  debugOverlay.resetConnection();
  try {
    state.worker = session;
    mediaWorker = new Worker(new URL("./media-worker.js", import.meta.url),
      { type: "module", name: "laserweb-folder-media" });
    mediaWorker.addEventListener("message", event => handleMediaMessage(mediaWorker, event.data));
    mediaWorker.addEventListener("error", event => {
      log("media Worker failed", { error: event.message || "Worker error" });
      requestStop("media Worker failed", 4006);
    });
    mediaWorker.addEventListener("messageerror", () => {
      log("media Worker message failed");
      requestStop("media Worker message failed", 4006);
    });
    state.mediaWorker = mediaWorker;
    const binding = { transportIncarnation: 1, sessionEpoch: 1n, mediaGeneration: Uint8Array.from(state.generation) };
    mediaWorker.postMessage({ type: "attach-folder", entries: source.entries, label: source.name, ...binding });
    state.mailboxCapability = binding;
    state.connected = true;
    state.transportReady = true;
    driveState.textContent = `${state.driveLabel}: inspecting disc`;
    log("FOLDER SOURCE", { entries: source.entries.length, mode });
    maybeArmMediaWorker();
  } catch (error) {
    if (mediaWorker !== null) mediaWorker.terminate();
    if (state.worker === session) resetConnectionState();
    throw error;
  }
}

async function beginConnection(mode, {
  automatic = false,
  startPaused = false,
  takeoverRequest = null,
} = {}) {
  if (state.worker !== null || state.attempt !== null || state.releasePending) {
    log("connection rejected", {
      error: state.releasePending ? "the previous drive session is still releasing" :
        "a connection is already active",
    });
    return;
  }
  const attempt = {
    cancelled: false,
    lease: "",
    expectedGeneration: "",
    controller: new AbortController(),
  };
  let ticket = null;
  try {
    if (!(state.generation instanceof Uint8Array) || state.generation.length !== 16) {
      throw new Error("drive generation is unavailable");
    }
    attempt.expectedGeneration = base64Generation(state.generation);
    if (mode === modeSectorProof || mode === modeDVDPlayback) {
      const capabilityError = mode === modeDVDPlayback ? playbackCapabilityError() : proofCapabilityError();
      if (capabilityError !== "") throw new Error(capabilityError);
    }
    stopKeepalive();
    stopDiscRetry();
    setDriveBusy(false);
    if (mode === modeDVDPlayback) setProtectedDiscWarning(false);
    commands.disabled = true;
    connectButton.disabled = true;
    sectorProofButton.disabled = true;
    cancelButton.disabled = mode === modeDVDPlayback;
    stopPlaybackButton.disabled = mode !== modeDVDPlayback;
    state.mode = mode;
    state.proofSucceeded = false;
    state.playbackStarted = false;
    state.playbackHasVideo = false;
    state.playbackHasAudio = false;
    state.playbackEOF = false;
    state.playbackComplete = false;
    state.bundledPlayback = false;
    state.bundledMimeType = null;
    state.playbackEndSeekPending = false;
    state.playbackStartPaused = mode === modeDVDPlayback && startPaused;
    state.playbackRate = 1;
    state.playbackDirection = "forward";
    state.seekable = false;
    state.mediaKind = "unknown";
    state.blurayStreamInfo = null;
    state.playbackFailureText = "";
    updateSoftwareDecoderWarning();
    state.waitingForDisc = false;
    state.paused = false;
    state.mediaStopped = false;
    state.pendingTransportClose = null;
    state.stopping = false;
    state.attempt = attempt;
    sectorProofButton.dataset.state = mode === modeSectorProof ? "running" : "idle";
    if (mode === modeDVDPlayback) {
      playDVDButton.dataset.state = "running";
      player.dataset.discKind = "unknown";
      player.dataset.blurayState = "inactive";
      playbackState.textContent = "Inspecting disc…";
      if (!automatic) idleScreensaver.noteActivity();
    }
    updateControlAvailability();
    if (folderSourceMode) {
      if (mode !== modeDVDPlayback) throw new Error("folder mode supports playback only");
      startFolderWorkers(mode);
      state.attempt = null;
      return;
    }
    const lease = await api("/api/v1/drives/drive0/leases", {
      method: "POST",
      body: JSON.stringify({ expected_generation: attempt.expectedGeneration }),
      signal: attempt.controller.signal,
    });
    attempt.lease = lease.lease_id;
    state.lease = attempt.lease;
    if (attempt.cancelled || state.attempt !== attempt) throw new Error("connection cancelled");
    const issued = await api(`/api/v1/leases/${encodeURIComponent(attempt.lease)}/tickets`, {
      method: "POST", body: "{}", signal: attempt.controller.signal,
    });
    if (attempt.cancelled || state.attempt !== attempt) throw new Error("connection cancelled");
    ticket = fromBase64URL(issued.ticket);
    if (ticket.length !== 32) {
      ticket.fill(0);
      throw new Error("server returned an invalid ticket");
    }
    if (attempt.cancelled || state.attempt !== attempt) throw new Error("connection cancelled");
    startWorkers(ticket, mode);
    ticket = null;
    state.attempt = null;
  } catch (error) {
    if (ticket !== null && ticket.byteLength !== 0) ticket.fill(0);
    const cancelled = attempt.cancelled;
    const ownsAttempt = state.attempt === attempt;
    const lease = attempt.lease;
    attempt.lease = "";
    if (lease !== "" && state.lease === lease) state.lease = "";
    startLeaseRelease(lease);
    if (ownsAttempt) {
      state.attempt = null;
      if (mode === modeDVDPlayback) {
        playDVDButton.dataset.state = cancelled ? "cancelled" : "failed";
        playbackState.textContent = cancelled ? "Playback stopped" : "Playback failed";
      }
      connectButton.disabled = false;
      cancelButton.disabled = true;
      stopPlaybackButton.disabled = true;
      resetConnectionState();
      if (!cancelled && error?.code === "drive_busy") {
        try {
          const request = takeoverRequest ?? createTakeoverRequest({
            mode,
            startPaused,
            expectedGeneration: attempt.expectedGeneration,
            requestID: randomRequestID(),
          });
          setDriveBusy(true, request,
            request.postTakeover ? driveBusyAfterTakeoverCopy : driveBusyDefaultCopy);
        } catch (requestError) {
          setDriveBusy(true, null, "LASERWEB cannot safely identify a takeover request in this browser. Reload and try again.");
          log("drive takeover unavailable", { error: boundedText(requestError?.message, "secure randomness unavailable") });
        }
        driveState.textContent = `${state.driveLabel}: drive in use`;
        if (mode === modeDVDPlayback) playbackState.textContent = "Drive in use";
      }
      if (state.releasePromise !== null) await finishLeaseRelease();
      else refreshCapabilityState();
    }
    log(cancelled ? "connection cancelled" : "connection failed",
      failureDetails(error, cancelled ? "connection cancelled" : "connection failed"));
  }
}

async function takeControl() {
  const request = state.takeoverRequest;
  if (request === null || state.takeoverInFlight || state.worker !== null || state.attempt !== null) return;
  if (typeof request.expectedGeneration !== "string" || request.expectedGeneration.length === 0) {
    setDriveBusy(true, request, "The disc changed while waiting. Refresh the page and try again.");
    return;
  }
  state.takeoverInFlight = true;
  takeControlButton.disabled = true;
  takeControlButton.textContent = "Taking control…";
  driveBusyCopy.textContent = "Ending the other LASERWEB session…";
  let takeoverCompleted = false;
  try {
    let startPaused = request.startPaused;
    if (request.mode === modeDVDPlayback && request.startPaused) {
      try {
        await primeAudioContext();
        startPaused = state.audioContext.state !== "running";
      } catch (_) {
        startPaused = true;
      }
    }
    await api("/api/v1/drives/drive0/takeover", {
      method: "POST",
      body: JSON.stringify({
        expected_generation: request.expectedGeneration,
        request_id: request.requestID,
      }),
    });
    if (state.takeoverRequest !== request) return;
    takeoverCompleted = true;
    driveBusyCopy.textContent = "Previous session revoked. Refreshing the drive…";
    await discover({ autoplay: false });
    if (state.takeoverRequest !== request) return;
    const retryRequest = createTakeoverRequest({
      ...request,
      startPaused,
      postTakeover: true,
    });
    state.takeoverInFlight = false;
    setDriveBusy(false);
    await beginConnection(request.mode, {
      automatic: false,
      startPaused,
      takeoverRequest: retryRequest,
    });
  } catch (error) {
    if (state.takeoverRequest === request) {
      const copy = takeoverCompleted
        ? "The previous LASERWEB session was revoked, but LASERWEB could not refresh the drive. Try Take control again."
        : "LASERWEB could not take control. The other command may still be finishing; try again.";
      setDriveBusy(true, request, copy);
    }
    log("drive takeover failed", failureDetails(error, "takeover failed"));
  } finally {
    state.takeoverInFlight = false;
    takeControlButton.textContent = "Take control";
    takeControlButton.disabled = player.dataset.driveBusyState !== "active";
  }
}

async function beginDVDPlayback({ automatic = false, title = state.currentTitle } = {}) {
  if (state.worker !== null || state.attempt !== null || state.playbackPreparing ||
      state.releasePending) {
    if (!automatic) log("playback rejected", {
      error: state.releasePending ? "the previous drive session is still releasing" :
        "a connection is already active",
    });
    return;
  }
  const capabilityError = playbackCapabilityError();
  if (capabilityError !== "") {
    log("playback unavailable", { error: capabilityError });
    return;
  }
    state.playbackPreparing = true;
    state.playbackStage = "acquiring";
  playDVDButton.disabled = true;
  try {
    if (!Number.isInteger(title) || title < 1 || title > Math.max(1, state.titleCount)) {
      throw new Error("selected DVD title is invalid");
    }
    state.currentTitle = title;
    titleSelect.value = String(title);
    const resumed = primeAudioContext();
    let startPaused = false;
    if (automatic) {
      await Promise.race([
        Promise.resolve(resumed).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 250)),
      ]);
      startPaused = state.audioContext.state !== "running";
    } else {
      await resumed;
      if (state.audioContext.state !== "running") throw new Error("browser blocked audio playback");
    }
    state.userStopped = false;
    stopPlaybackOutput();
    await beginConnection(modeDVDPlayback, { automatic, startPaused });
  } catch (error) {
    playDVDButton.dataset.state = "failed";
    playbackState.textContent = "Playback unavailable";
    log("playback unavailable", { error: boundedText(error.message, "Web Audio failed to start") });
  } finally {
    state.playbackPreparing = false;
    refreshCapabilityState();
  }
}

function postDVDControl(message) {
  if (!playbackIsActive() || state.mediaWorker === null) return false;
  try {
    state.mediaWorker.postMessage(message);
    return true;
  } catch (error) {
    log("DVD control failed", { error: boundedText(error?.message, "Worker message failed") });
    requestStop("DVD control failed", 4006);
    return false;
  }
}

async function togglePlaybackPause() {
  if (state.playbackControlPending || state.playbackResetPending) return;
  if (!playbackIsActive()) {
    await beginDVDPlayback({ automatic: false });
    return;
  }
  if (!state.paused && state.playbackRate > 1) {
    setPlaybackRate(1);
    return;
  }
  await setPlaybackPaused(!state.paused);
}

async function setPlaybackPaused(paused) {
  if (!playbackIsActive() || state.playbackControlPending || state.playbackResetPending ||
      paused === state.paused) return;
  if (state.bundledPlayback) {
    if (paused) nativeVideo.pause();
    else {
      const current = state.bundledGeneration;
      // Invoke inside the real Play gesture, but release the worker before
      // waiting for playback: a starved element needs more media to resolve.
      nativeVideo.play()?.catch(error => {
        if (current !== state.bundledGeneration || state.stopping || error?.name === "AbortError") return;
        log("native resume unavailable", {error: boundedText(error?.name, "play failed")});
        requestNativePlayback(true);
      });
    }
    if (!postDVDControl({type: paused ? "dvd-playback-pause" : "dvd-playback-resume"})) return;
    state.playbackControlPending = true;
    state.paused = paused;
    playDVDButton.dataset.state = paused ? "paused" : "playing";
    playbackState.textContent = paused ? "Paused" : playbackStatusText();
    idleScreensaver.setPlaying(!paused);
    updateControlAvailability();
    showPlayerControls();
    return;
  }
  if (paused) {
    if (!postDVDControl({ type: "dvd-playback-pause" })) return;
    state.playbackControlPending = true;
    state.paused = true;
    playDVDButton.dataset.state = "paused";
    playbackState.textContent = "Paused";
    // Keep the generated track alive so the same native fullscreen player can
    // resume us. Ending it removes the source behind Safari's Play control.
    directVideoFullscreen.syncPaused(true);
    // Suspending Web Audio freezes both its clock and queued sound. Retain
    // those sources and their credits so resume does not skip buffered audio
    // or establish a different timeline from the pending video frames.
    stopPlaybackOutput({ clear: false, returnCredits: true, keepNativeVideo: true,
      keepScheduledAudio: true });
    state.playbackPausedAtMS = performance.now();
    try { await state.audioContext.suspend(); } catch (_) { /* UI remains paused */ }
    if (state.audioContext.state !== "suspended") {
      // If suspension fails, silence and clear the sources as before.
      stopPlaybackOutput({ clear: false, returnCredits: true, keepNativeVideo: true });
    }
    if (state.mediaKind === "bluray") {
      updateBlurayDebugState({
        playback: "decoding",
        pipelineStage: "demux-decode",
        decoder: "configured",
        audioContext: debugAudioContextState(),
      });
    }
    idleScreensaver.setPlaying(false);
    updateControlAvailability();
    showPlayerControls();
    return;
  }

  try {
    await primeAudioContext();
    if (state.audioContext.state !== "running") throw new Error("browser blocked audio playback");
  } catch (error) {
    playbackState.textContent = "Press Play to enable sound";
    log("resume unavailable", { error: boundedText(error?.message, "audio resume failed") });
    return;
  }
  if (state.playbackPausedAtMS !== null) {
    state.playbackWallMS += Math.max(0, performance.now() - state.playbackPausedAtMS);
    state.playbackPausedAtMS = null;
  }
  nativeVideoOutput.resetTiming();
  state.videoAudioSkewMilliseconds = null;
  if (!postDVDControl({ type: "dvd-playback-resume" })) return;
  state.playbackControlPending = true;
  state.paused = false;
  playDVDButton.dataset.state = "playing";
  playbackState.textContent = playbackStatusText();
  idleScreensaver.setPlaying(true);
  if (state.mediaKind === "bluray") {
    updateBlurayDebugState({
      playback: "playing",
      pipelineStage: "demux-decode",
      decoder: "configured",
      audioContext: debugAudioContextState(),
    });
  }
  updateControlAvailability();
  showPlayerControls();
}

function setPlaybackRate(playbackRate) {
  if (!validPlaybackRate(playbackRate) || playbackRate === state.playbackRate ||
      !playbackIsActive() || state.paused || state.playbackControlPending ||
      state.playbackResetPending) return;
  const fromRate = state.playbackRate;
  if (!postDVDControl({ type: "dvd-playback-rate", playbackRate })) return;
  state.playbackControlPending = true;
  state.playbackRateTransition = { fromRate };
  state.playbackRate = playbackRate;
  state.playbackDirection = "forward";
  if (state.bundledPlayback) nativeVideo.playbackRate = playbackRate;
  else stopPlaybackOutput({ clear: false, returnCredits: true });
  playDVDButton.dataset.state = playbackRate > 1 ? "trick" : "playing";
  playbackState.textContent = playbackStatusText();
  driveState.textContent = playbackRate > 1
    ? `${state.driveLabel}: title ${state.currentTitle} at ${playbackRate}×`
    : `${state.driveLabel}: playing title ${state.currentTitle}`;
  idleScreensaver.setPlaying(true);
  updateControlAvailability();
  showPlayerControls();
  log("PLAYBACK RATE REQUEST", {
    mediaKind: state.mediaKind,
    title: state.currentTitle,
    fromRate,
    toRate: playbackRate,
    playbackEpoch: state.playbackEpoch,
  });
}

function increasePlaybackRate() {
  const currentIndex = trickPlaybackRates.indexOf(state.playbackRate);
  if (currentIndex < 0 || currentIndex >= trickPlaybackRates.length - 1) return;
  setPlaybackRate(trickPlaybackRates[currentIndex + 1]);
}

function beginPlaybackReset() {
  if (!playbackIsActive() || state.playbackControlPending || state.playbackResetPending ||
      state.playbackEpoch >= 0x7fffffff) return false;
  state.playbackResetPending = true;
  state.playbackEpoch += 1;
  stopPlaybackOutput({ clear: false });
  resetPlaybackClock();
  state.playbackEOF = false;
  playDVDButton.dataset.state = state.paused ? "paused" : "decoding";
  updateControlAvailability();
  return true;
}

// Household filter skips are ordinary seeks. While a seek is pending, or when
// the title cannot seek, callers withhold the frame so the range stays unseen.
function applyFilterSkip(positionSeconds, leadSeconds = 0) {
  const target = playbackFilter.skipTarget(positionSeconds, state.currentTitle) ??
    (leadSeconds > 0 ? playbackFilter.skipTarget(positionSeconds + leadSeconds, state.currentTitle) : null);
  if (target === null) return false;
  if (state.seekable && state.durationSeconds > 0 &&
      !state.playbackResetPending && !state.playbackControlPending) {
    log("FILTER SKIP", { title: state.currentTitle, fromSeconds: positionSeconds, toSeconds: target,
      ...(leadSeconds > 0 ? { leadSeconds } : {}) });
    playbackFilter.noteSkipApplied();
    seekPlayback(Math.min(target, state.durationSeconds));
  }
  return true;
}

// The bundled path plays audio through the video element, so filter mutes
// follow its presented position rather than individual PCM packets. The heard
// audio runs ahead of the presented-frame callback (measured at about 0.1 s in
// Chromium, Nov 2026), so ranges start early: over-filtering a fraction of a
// second is acceptable, letting filtered content through is not.
const bundledFilterMuteLeadSeconds = 0.25;
const bundledFilterSkipLeadSeconds = 0.12;

function applyBundledFilter() {
  const position = Math.max(0, nativeVideo.currentTime - state.bundledTimelineShift);
  applyFilterSkip(position, bundledFilterSkipLeadSeconds);
  const muted = playbackFilter.mutedAt(position, state.currentTitle) ||
    playbackFilter.mutedAt(position + bundledFilterMuteLeadSeconds, state.currentTitle);
  if (muted !== filterMutedNativeVideo) {
    filterMutedNativeVideo = muted;
    nativeVideo.muted = muted;
  }
}

function seekPlayback(positionSeconds) {
  if (!Number.isFinite(positionSeconds) || !state.seekable || state.durationSeconds <= 0) return;
  const position = Math.max(0, Math.min(positionSeconds, state.durationSeconds));
  const fromSeconds = state.positionSeconds;
  if (!beginPlaybackReset()) return;
  state.playbackResetTransition = { fromSeconds };
  state.playbackEndSeekPending = position === state.durationSeconds;
  state.positionSeconds = position;
  updateTimeline();
  if (!postDVDControl({ type: "dvd-playback-seek", positionSeconds: position })) return;
  playbackState.textContent = `Seeking to ${formatPlaybackTime(position)}…`;
  showPlayerControls();
  log("PLAYBACK SEEK REQUEST", {
    mediaKind: state.mediaKind,
    title: state.currentTitle,
    fromSeconds,
    toSeconds: position,
    playbackEpoch: state.playbackEpoch,
  });
}

function selectTitle(title) {
  if (!Number.isInteger(title) || title < 1 || title > state.titleCount ||
      title === state.currentTitle) return;
  if (!playbackIsActive()) {
    state.preferMainTitle = false;
    state.currentTitle = title;
    beginDVDPlayback({ automatic: false, title }).catch(error =>
      log("title playback failed", { error: boundedText(error?.message, "playback failed") }));
    return;
  }
  const fromSeconds = state.positionSeconds;
  if (!beginPlaybackReset()) return;
  state.preferMainTitle = false;
  state.playbackResetTransition = { fromSeconds };
  state.playbackEndSeekPending = false;
  state.currentTitle = title;
  state.positionSeconds = 0;
  titleSelect.value = String(title);
  updateTimeline();
  if (!postDVDControl({ type: "dvd-playback-select-title", title })) return;
  playbackState.textContent = `Opening title ${title}…`;
  updateControlAvailability();
  showPlayerControls();
}

// A refused code must be visible on the pairing card, not only in the hidden
// diagnostics log, so the user knows the browser was not admitted.
function showPairingRefusal(refused) {
  const copy = document.querySelector("#pairing-copy");
  if (!copy) return;
  copy.textContent = refused
    ? "Code not accepted. This browser is not paired. Enter the current one-use code shown by LASERWEB."
    : "Enter the one-use code shown by LASERWEB.";
  copy.classList?.toggle("pairing-refused", refused);
}

document.querySelector("#pair-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.pairingInFlight) return;
  // Pairing is a user gesture, so use it to unlock Web Audio before the
  // network round trip consumes the browser's transient activation.
  try {
    if (typeof (globalThis.AudioContext ?? globalThis.webkitAudioContext) === "function") {
      primeAudioContext();
    }
  } catch (_) {
    // Pairing still succeeds; the player will offer a one-tap audio fallback.
  }
  state.pairingInFlight = true;
  const authEpoch = state.authEpoch + 1;
  state.authEpoch = authEpoch;
  try {
    const response = await api("/api/v1/pair", {
      method: "POST", body: JSON.stringify({ code: pairCode.value.trim() }),
    });
    if (state.authEpoch !== authEpoch) return;
    showPairingRefusal(false);
    acceptBrowserSession(response);
    await discover({ autoplay: true });
    if (state.authEpoch !== authEpoch) return;
    log("paired");
  } catch (error) {
    if (state.authEpoch === authEpoch) {
      log("pairing failed", { error: error.message });
      showPairingRefusal(true);
    }
  } finally {
    state.pairingInFlight = false;
  }
});

connectButton.addEventListener("click", () => beginConnection(modeManual));
sectorProofButton.addEventListener("click", () => beginConnection(modeSectorProof));
playDVDButton.addEventListener("click", () => {
  togglePlaybackPause().catch(error =>
    log("playback control failed", { error: boundedText(error?.message, "playback failed") }));
});
function stopPlaybackByUser() {
  state.userStopped = true;
  state.waitingForDisc = false;
  playDVDButton.dataset.state = "cancelled";
  playbackState.textContent = "Stopping playback…";
  driveState.textContent = `${state.driveLabel}: stopping playback`;
  idleScreensaver.setPlaying(false);
  requestStop("user stopped DVD playback", 1000);
}
stopPlaybackButton.addEventListener("click", stopPlaybackByUser);
fastForwardButton.addEventListener("click", increasePlaybackRate);
previousTitleButton.addEventListener("click", () => selectTitle(state.currentTitle - 1));
nextTitleButton.addEventListener("click", () => selectTitle(state.currentTitle + 1));
titleSelect.addEventListener("change", () => selectTitle(Number(titleSelect.value)));
scrubber.addEventListener("input", () => {
  state.scrubbing = true;
  updateTimeline(Number(scrubber.value) / 1000);
  synchronizeTimelineFlyover();
});
scrubber.addEventListener("change", () => {
  const position = Number(scrubber.value) / 1000;
  state.scrubbing = false;
  seekPlayback(position);
});
scrubber.addEventListener("pointermove", updateTimelineFlyover);
scrubber.addEventListener("pointerleave", hideTimelineFlyover);
scrubber.addEventListener("pointercancel", hideTimelineFlyover);
fullscreenButton.addEventListener("click", toggleFullscreen);
brandLink.addEventListener("pointerdown", armDebugTouchHold);
brandLink.addEventListener("pointermove", moveDebugTouchHold);
brandLink.addEventListener("pointerup", releaseDebugTouchHold);
brandLink.addEventListener("pointercancel", releaseDebugTouchHold);
brandLink.addEventListener("dragstart", event => event.preventDefault());
brandLink.addEventListener("contextmenu", event => {
  if (debugTouchPointer !== null || suppressBrandClick) event.preventDefault();
});
brandLink.addEventListener("click", event => {
  if (!suppressBrandClick) return;
  event.preventDefault();
  event.stopPropagation();
  suppressBrandClick = false;
  if (suppressBrandClickTimer !== null) clearTimeout(suppressBrandClickTimer);
  suppressBrandClickTimer = null;
});
takeControlButton.addEventListener("click", () => takeControl().catch(error =>
  log("drive takeover failed", { error: boundedText(error?.message, "takeover failed") })));
protectedDiscDismiss.addEventListener("click", () => {
  setProtectedDiscWarning(false);
  idleScreensaver.noteActivity();
  showPlayerControls();
});
player.addEventListener("pointermove", () => {
  notePointerInput();
  showPlayerControls();
}, { passive: true });
player.addEventListener("pointerdown", handlePlayerPointerDown, { passive: true });
player.addEventListener("dblclick", event => {
  if (event.target === videoCanvas || event.target === nativeVideo) toggleFullscreen();
});
document.addEventListener("keydown", event => {
  if (event.key === "F3") {
    event.preventDefault();
    if (event.repeat !== true) debugOverlay.toggle();
  }
  noteKeyboardInput(event.target);
  trapModalTab(event);
  handleDiagnosticsKey(event);
  showPlayerControls();
});
document.addEventListener("focusin", event => {
  state.keyboardFocusInChrome = state.inputModality === "keyboard" && isPlayerChrome(event.target);
  if (state.keyboardFocusInChrome) showPlayerControls();
});
document.addEventListener("fullscreenchange", handleFullscreenChange);

// The Android app opens the player in a Chrome Custom Tab, which cannot hide
// Chrome's toolbar, so it asks for ?immersive=1: a tap on the page puts the
// whole document in fullscreen, hiding the toolbar and the system bars. Back
// leaves fullscreen; the next tap returns.
//
// The request runs on click, after the tap's own handlers (a touch pointerdown
// carries no user activation), and never while a dialog is open or for taps on
// form controls: a document that enters fullscreen after a modal dialog opened
// covers it in the top layer and leaves the page inert. If fullscreen changes
// anyway, open modal dialogs are re-shown above it.
if (new URLSearchParams(location.search ?? "").get("immersive") === "1" &&
    document.fullscreenEnabled !== false && typeof document.documentElement.requestFullscreen === "function") {
  document.addEventListener("click", event => {
    if (document.fullscreenElement || document.querySelector("dialog[open]") ||
        event.target?.closest?.("dialog, select, input, label, #fullscreen")) return;
    document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
  });
  document.addEventListener("fullscreenchange", () => {
    for (const dialog of document.querySelectorAll("dialog[open]")) {
      if (!dialog.matches(":modal")) continue;
      dialog.close();
      dialog.showModal();
    }
  });
}
addEventListener("resize", fitVideoCanvas);
cancelButton.addEventListener("click", () => {
  state.proofSucceeded = false;
  sectorProofButton.dataset.state = "cancelled";
  driveState.textContent = `${state.driveLabel}: cancelling`;
  requestStop("user cancelled", 1000);
});

commands.addEventListener("click", event => {
  const name = event.target.dataset.command;
  if (!name) return;
  try {
    if (state.worker === null || !state.connected || state.stopping || state.mode !== modeManual) {
      throw new Error("manual SCSI socket is not ready");
    }
    const command = { name };
    if (name === "read") {
      const lba = Number(document.querySelector("#lba").value);
      const blocks = Number(document.querySelector("#blocks").value);
      if (!Number.isSafeInteger(lba) || lba < 0 || lba > 0xffffffff ||
          !Number.isInteger(blocks) || blocks < 1 || blocks > 64) {
        throw new Error("invalid LBA or block count");
      }
      command.lba = lba;
      command.blocks = blocks;
    }
    state.worker.postMessage({ type: "execute", command });
  } catch (error) {
    log("command rejected locally", { error: error.message });
  }
});

async function resumeSession() {
  const authEpoch = state.authEpoch;
  let failure = null;
  try {
    if (!state.csrf) {
      const session = await api("/api/v1/session");
      if (state.authEpoch !== authEpoch) return;
      acceptBrowserSession(session);
    }
    await discover({ autoplay: true });
    return;
  } catch (error) {
    failure = error;
  }
  if (state.authEpoch !== authEpoch) return;
  state.csrf = "";
  sessionStorage.removeItem("laserweb.csrf");
  if (failure?.code === "not_paired") {
    try {
      const session = await api("/api/v1/pair", {
        method: "POST",
        body: JSON.stringify({ mode: "trusted-home-auto" }),
      });
      if (state.authEpoch !== authEpoch) return;
      acceptBrowserSession(session);
      await discover({ autoplay: true });
      if (state.authEpoch !== authEpoch) return;
      log("trusted-home browser admitted");
      return;
    } catch (error) {
      failure = error;
    }
  }
  if (state.authEpoch !== authEpoch) return;
  state.csrf = "";
  sessionStorage.removeItem("laserweb.csrf");
  log("pairing is required", { error: boundedText(failure?.message, "not paired") });
}

addEventListener("pagehide", () => {
  clearInterval(playbackHealthTimer);
  playbackHealth.reset();
  cancelDebugTouchHold();
  if (suppressBrandClickTimer !== null) clearTimeout(suppressBrandClickTimer);
  suppressBrandClickTimer = null;
  suppressBrandClick = false;
  debugOverlay.stop();
  stopDiscRetry();
  clearControlsTimer();
  idleScreensaver.stop();
  stopKeepalive();
  state.stopping = true;
  if (state.attempt !== null) {
    state.attempt.cancelled = true;
    state.attempt.controller.abort();
  }
  const lease = state.lease || state.attempt?.lease || "";
  state.lease = "";
  if (state.attempt !== null) state.attempt.lease = "";
  releaseLease(lease);
  hardAbandonMailbox();
  if (state.worker !== null) {
    try { state.worker.postMessage({ type: "close", code: 1000, reason: "page hidden" }); } catch (_) {}
  }
  if (state.mediaWorker !== null) {
    try { state.mediaWorker.postMessage({ type: "cancel" }); } catch (_) {}
    state.mediaWorker.terminate();
  }
  if (state.worker !== null) state.worker.terminate();
  stopPlaybackOutput();
  if (state.audioContext !== null) {
    state.audioContext.close().catch(() => {});
    state.audioContext = null;
  }
});

async function chooseFolderSource(picked) {
  if (state.worker !== null || state.attempt !== null) {
    stopPlaybackByUser();
    for (let waited = 0; (state.worker !== null || state.attempt !== null) && waited < 5000; waited += 50) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (state.worker !== null || state.attempt !== null) throw new Error("the previous disc is still stopping");
  }
  state.folderSource = { name: String(picked.name ?? "disc").slice(0, 64), entries: picked.entries };
  discoverFolder();
  stopPlaybackOutput();
  state.userStopped = false;
  state.waitingForDisc = false;
  state.preferMainTitle = true;
  state.currentTitle = 1;
  state.titleCount = 1;
  state.blurayTitleCount = 0;
  player.dataset.mediaState = "empty";
  await beginDVDPlayback({ automatic: true, title: 1 });
}

if (folderSourceMode) {
  setPairingVisible(false);
  refreshCapabilityState();
  updateTimeline();
  idleScreensaver.start();
  import("./folder-picker.js").then(({ installFolderChooser }) => {
    installFolderChooser({
      // Unlock Web Audio inside the click gesture; the picker is asynchronous.
      beforePick: () => { try { primeAudioContext(); } catch (_) {} },
      onEntries: chooseFolderSource,
      onError: error => log("folder pick failed", { error: boundedText(error?.message, "folder pick failed") }),
    });
    log("folder mode ready");
  }).catch(error => log("folder mode unavailable", { error: boundedText(error?.message, "module load failed") }));
} else {
  setPairingVisible(true);
  refreshCapabilityState();
  updateTimeline();
  idleScreensaver.start();
  resumeSession();
}
