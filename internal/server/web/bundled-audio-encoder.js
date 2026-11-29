"use strict";

import {sampleSeconds, stereoPCM} from "./fragmented-mp4.js";

const config = Object.freeze({codec: "opus", sampleRate: 48000, numberOfChannels: 2,
  bitrate: 128000, opus: {format: "opus", frameDuration: 20000}});

export async function bundledOpusSupported(Encoder = globalThis.AudioEncoder,
  Data = globalThis.AudioData) {
  if (typeof Encoder?.isConfigSupported !== "function" || typeof Data !== "function") return false;
  try { return (await Encoder.isConfigSupported(config)).supported === true; } catch (_) { return false; }
}

// A bounded native codec queue. Output timestamps are derived from the common
// input PTS and Opus pre-skip: browsers differ in how they report priming in
// EncodedAudioChunk.timestamp, so packet time is counted in 48 kHz samples.
export function createBundledAudioEncoder({onOutput, onWake = () => {},
  Encoder = globalThis.AudioEncoder, Data = globalThis.AudioData} = {}) {
  let closed = false, failure = null, firstPTS = null, inputSamples = 0, outputSamples = 0;
  let preSkip = null;
  const mixMetrics = {audioClippedSamples: 0, maximumAudioPeak: 0};
  const waiters = new Set();
  const wake = () => { for (const resolve of [...waiters]) resolve(); waiters.clear(); onWake(); };
  const encoder = new Encoder({
    output(chunk, metadata) {
      if (closed || failure) return;
      try {
        if (metadata?.decoderConfig) {
          const description = new Uint8Array(metadata.decoderConfig.description);
          if (metadata.decoderConfig.codec !== "opus" || metadata.decoderConfig.sampleRate !== 48000 ||
              metadata.decoderConfig.numberOfChannels !== 2 || description.length !== 19 ||
              String.fromCharCode(...description.subarray(0, 8)) !== "OpusHead" ||
              description[8] !== 1 || description[9] !== 2 || description[18] !== 0) {
            throw new Error("Native Opus encoder returned an unsupported format");
          }
          const skip = new DataView(description.buffer, description.byteOffset).getUint16(10, true);
          if (skip > 5760 || preSkip !== null && skip !== preSkip) throw new Error("Native Opus priming changed");
          preSkip = skip;
        }
        if (preSkip === null || firstPTS === null || chunk.byteLength < 1 || chunk.byteLength > 65536 ||
            !Number.isInteger(chunk.duration) || Math.abs(chunk.duration - 20000) > 1) {
          throw new Error("Native Opus encoder returned a malformed packet");
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        onOutput({data, pts: firstPTS + (outputSamples - preSkip) / 48000,
          duration: 0.02, preSkip});
        // Older Chromium rounds some native duration metadata to 19999/20001
        // microseconds. Count the configured 960 samples; never accumulate that
        // rounding into the shared audio/video timeline.
        outputSamples += 960;
      } catch (error) { failure = error; }
      wake();
    },
    error() { failure = new Error("Native Opus encoding failed"); wake(); },
  });
  encoder.addEventListener("dequeue", wake);
  encoder.configure(config);
  function check() {
    if (failure) throw failure;
    if (closed) throw new DOMException("Audio encoding was stopped", "AbortError");
  }
  return {
    async push(frame) {
      check();
      while (encoder.encodeQueueSize >= 8) {
        await new Promise(resolve => waiters.add(resolve));
        check();
      }
      if (frame.sampleRate !== 48000) throw new Error("Bundled Opus currently requires 48 kHz source audio");
      const pts = sampleSeconds(frame.pts, frame.timeBase);
      if (firstPTS === null) firstPTS = pts;
      if (Math.abs(pts - firstPTS - inputSamples / 48000) > 0.002) {
        throw new Error("Source audio has a timestamp discontinuity");
      }
      const samples = stereoPCM(frame, mixMetrics);
      let audio = null;
      try {
        audio = new Data({format: "f32", sampleRate: 48000, numberOfFrames: frame.samples,
          numberOfChannels: 2, timestamp: Math.round(pts * 1000000), data: samples});
        encoder.encode(audio);
        inputSamples += frame.samples;
      } finally { audio?.close(); samples.fill(0); }
    },
    async flush() { check(); await encoder.flush(); check(); },
    check,
    close() {
      closed = true;
      encoder.removeEventListener("dequeue", wake);
      try { encoder.close(); } catch (_) { /* already failed */ }
      wake();
    },
    snapshot: () => ({queueSize: encoder.encodeQueueSize, inputSamples, outputSamples, preSkip, ...mixMetrics}),
  };
}
