"use strict";

// Keep the default and diagnostic overrides in one place. The decoded-frame
// pipeline remains necessary when a disc or browser cannot supply native A/V.
export function playbackOutputPreferences(search = "",
  {managedMediaSource = typeof globalThis.ManagedMediaSource === "function"} = {}) {
  const query = new URLSearchParams(search);
  const output = query.get("videoOutput");
  const videoDecoder = query.get("videoDecoder") === "software" ? "software" : "auto";
  const bundled = videoDecoder !== "software" && !["frames", "canvas"].includes(output);
  return {
    videoDecoder,
    nativeVideo: output !== "canvas",
    bundled,
    // Chromium's Media Source trusts H.264 slice types over MP4 sync flags.
    // Blu-ray H.264 marks random access with recovery-point I-frames, so after
    // the opening IDR the whole title looks like one GOP: trimming played media
    // empties the buffer and the browser cannot free space. Decode those
    // streams as frames unless bundled output is asked for or the browser is
    // Safari's Managed Media Source.
    bundledH264: bundled && (output === "bundled" || managedMediaSource),
    opusOnly: query.get("bundledAudio") === "opus",
  };
}

export function validBundledVideoCodec(codec) {
  return typeof codec === "string" &&
    /^(avc1\.[0-9a-f]{6}|hev1\.[A-C]?\d+\.[0-9A-F]+\.[LH]\d+\.[0-9A-F]+)$/.test(codec);
}

export function validBundledAudioFormat(format) {
  return format !== null && typeof format === "object" &&
    Number.isInteger(format.sampleRate) && format.sampleRate >= 8000 && format.sampleRate <= 192000 &&
    Number.isInteger(format.channels) && format.channels >= 1 && format.channels <= 8 &&
    Number.isSafeInteger(format.channelLayoutMask) && format.channelLayoutMask >= 0 &&
    format.channelLayoutMask <= 0xffffffff;
}

export function bundledAudioCandidates(format, {opusAvailable = false, opusOnly = false} = {}) {
  if (!validBundledAudioFormat(format)) return [];
  const {channels, channelLayoutMask, sampleRate} = format;
  const downmixSupported = channels === 1 && channelLayoutMask === 0x4 ||
    channels === 2 && channelLayoutMask === 0x3 ||
    channels === 6 && [0x60f, 0x3f].includes(channelLayoutMask);
  if (!downmixSupported) return [];
  const candidates = [];
  // Our MP4 sample entry currently uses the 16.16 sample-rate field.
  if (!opusOnly && sampleRate <= 65535) candidates.push("fpcm");
  if (sampleRate === 48000 && opusAvailable) candidates.push("opus");
  return candidates;
}

export function selectBundledPlayback({codec, audioFormat, opusAvailable = false,
  opusOnly = false, h264 = true, available = () => false}) {
  if (validBundledVideoCodec(codec) && (h264 || !codec.startsWith("avc1."))) {
    const codecs = codec.startsWith("hev1.") ? [codec, codec.replace(/^hev1\./, "hvc1.")] : [codec];
    for (const audio of bundledAudioCandidates(audioFormat, {opusAvailable, opusOnly})) {
      for (const videoCodec of codecs) {
        const mimeType = `video/mp4; codecs="${videoCodec},${audio}"`;
        if (available(mimeType)) return {audio, videoCodec, mimeType};
      }
    }
  }
  return {audio: "frames", videoCodec: codec, mimeType: null};
}
