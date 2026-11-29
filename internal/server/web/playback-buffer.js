"use strict";

// Keep network resilience in compressed bytes, rather than retaining scarce
// decoder surfaces. Targets are playback time, constrained by a byte budget.
export class PlaybackBuffer {
  constructor({ kind, commandBytes, byteRate }) {
    this.maximumBytes = (kind === "dvd" ? 8 : 32) * 1024 * 1024;
    this.minimumBytes = Math.min(this.maximumBytes, 2 * commandBytes);
    this.byteRate = byteRate ?? (kind === "dvd" ? 1024 * 1024 : 16 * 1024 * 1024);
    this.targetSeconds = 0.75;
    this.reason = "startup";
    this.sample = null;
    this.stableSinceMS = null;
    this.lastObservationMS = null;
  }

  reset() {
    this.sample = null;
    this.stableSinceMS = null;
    this.lastObservationMS = null;
  }

  observeDemand(deliveredBytes, positionSeconds) {
    if (this.sample === null) {
      this.sample = { deliveredBytes, positionSeconds };
      return;
    }
    const seconds = positionSeconds - this.sample.positionSeconds;
    const bytes = deliveredBytes - this.sample.deliveredBytes;
    if (seconds < 0 || bytes < 0) { this.sample = null; return; }
    if (seconds < 0.5) return;
    if (bytes > 0) {
      const measured = Math.min(32 * 1024 * 1024, Math.max(64 * 1024, bytes / seconds));
      this.byteRate += (measured - this.byteRate) * 0.2;
    }
    this.sample = { deliveredBytes, positionSeconds };
  }

  observeHealth(nowMS, { audioHeadroomSeconds, waitFraction }) {
    if (this.lastObservationMS !== null && nowMS - this.lastObservationMS < 1000) return;
    this.lastObservationMS = nowMS;
    if (audioHeadroomSeconds < 0.12 || waitFraction > 0.15) {
      this.targetSeconds = Math.min(6, this.targetSeconds + 0.5);
      this.reason = audioHeadroomSeconds < 0.12 ? "low-audio" : "read-stall";
      this.stableSinceMS = null;
    } else if (audioHeadroomSeconds >= 0.2 && waitFraction < 0.05) {
      this.stableSinceMS ??= nowMS;
      if (nowMS - this.stableSinceMS >= 30000) {
        this.targetSeconds = Math.max(0.75, this.targetSeconds - 0.125);
        this.reason = "stable";
        this.stableSinceMS = nowMS;
      }
    } else {
      this.stableSinceMS = null;
    }
  }

  targetBytes(playbackRate = 1) {
    return Math.min(this.maximumBytes, Math.max(this.minimumBytes,
      Math.ceil(this.byteRate * this.targetSeconds * playbackRate / 2048) * 2048));
  }
}
