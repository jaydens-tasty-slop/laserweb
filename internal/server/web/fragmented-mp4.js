"use strict";

import {HEVCPictureOrder} from "./hevc-picture-order.js";

// Small, bounded ISO BMFF packager for the optional native A/V player. Video
// access units retain their decode order and composition timestamps. Audio
// uses the same timestamp origin; neither track is anchored independently.
const noTimestamp = -(1n << 63n);
const maximumBytes = 8 * 1024 * 1024;
const text = value => Uint8Array.from(value, c => c.charCodeAt(0));
const zeros = count => new Uint8Array(count);
const join = (...parts) => {
  const size = parts.reduce((n, p) => n + p.length, 0);
  if (size > maximumBytes + 65536) throw Error("MP4 segment exceeds its byte bound");
  const output = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { output.set(part, at); at += part.length; }
  return output;
};
const u16 = value => Uint8Array.of(value >>> 8 & 255, value & 255);
const u32 = value => Uint8Array.of(value >>> 24 & 255, value >>> 16 & 255, value >>> 8 & 255, value & 255);
const u64 = value => join(u32(Math.floor(value / 4294967296)), u32(value % 4294967296));
const box = (name, ...parts) => { const data = join(...parts); return join(u32(data.length + 8), text(name), data); };
const full = (name, version, flags, ...parts) => box(name, u32(version * 16777216 + flags), ...parts);
const matrix = join(u32(65536), zeros(12), u32(65536), zeros(12), u32(1073741824));

export function annexBUnits(data) {
  if (!(data instanceof Uint8Array) || data.length < 5 || data.length > 4 * 1024 * 1024) {
    throw Error("MP4 video packet is malformed");
  }
  const starts = [];
  for (let at = 0; at + 3 < data.length; at++) {
    if (data[at] || data[at + 1]) continue;
    const prefix = data[at + 2] === 1 ? 3 : data[at + 2] === 0 && data[at + 3] === 1 ? 4 : 0;
    if (prefix) { starts.push({at, payload: at + prefix}); at += prefix - 1; }
  }
  if (!starts.length || starts[0].at !== 0) throw Error("MP4 video requires Annex B access units");
  return starts.map((start, i) => {
    let end = starts[i + 1]?.at ?? data.length;
    while (end > start.payload && data[end - 1] === 0) end--;
    if (end <= start.payload) throw Error("MP4 video contains an empty NAL unit");
    return data.subarray(start.payload, end);
  });
}

function decoderConfiguration(units, codec, bitDepth) {
  if (codec.startsWith("avc1.")) {
    const sps = units.filter(n => (n[0] & 31) === 7), pps = units.filter(n => (n[0] & 31) === 8);
    if (!sps.length || !pps.length || sps[0].length < 4 || sps.length > 31 || pps.length > 255 ||
        [...sps, ...pps].some(n => n.length > 65535)) {
      throw Error("MP4 requires initial AVC parameter sets");
    }
    return box("avcC", Uint8Array.of(1, sps[0][1], sps[0][2], sps[0][3], 255, 224 | sps.length),
      ...sps.map(n => join(u16(n.length), n)), Uint8Array.of(pps.length), ...pps.map(n => join(u16(n.length), n)));
  }
  const arrays = [32, 33, 34].map(type => units.filter(n => (n[0] >> 1 & 63) === type));
  if (arrays.some(a => !a.length || a.some(n => n.length > 65535))) throw Error("MP4 requires initial HEVC parameter sets");
  const escaped = arrays[1][0].subarray(2), rbsp = [];
  for (let i = 0; i < escaped.length; i++) {
    if (i >= 2 && escaped[i] === 3 && escaped[i - 1] === 0 && escaped[i - 2] === 0) continue;
    rbsp.push(escaped[i]);
  }
  if (rbsp.length < 13) throw Error("MP4 HEVC parameter set is truncated");
  const header = new Uint8Array(23);
  header[0] = 1; header.set(rbsp.slice(1, 13), 1);
  header[13] = 240; header[15] = 252; header[16] = 253;
  header[17] = header[18] = 248 | (bitDepth - 8);
  header[21] = ((rbsp[0] >> 1 & 7) + 1) << 3 | (rbsp[0] & 1) << 2 | 3;
  header[22] = 3;
  return box("hvcC", header, ...arrays.map((a, i) => join(Uint8Array.of(128 | (32 + i)), u16(a.length),
    ...a.map(n => join(u16(n.length), n)))));
}

function track(id, timescale, entry, width = 0, height = 0) {
  const audio = id === 2;
  const table = box("stbl", full("stsd", 0, 0, u32(1), entry),
    full("stts", 0, 0, u32(0)), full("stsc", 0, 0, u32(0)),
    full("stsz", 0, 0, u32(0), u32(0)), full("stco", 0, 0, u32(0)));
  return box("trak", full("tkhd", 0, 7, zeros(8), u32(id), zeros(16),
    u16(0), u16(0), u16(audio ? 256 : 0), u16(0), matrix, u32(width * 65536), u32(height * 65536)),
    box("mdia", full("mdhd", 0, 0, zeros(8), u32(timescale), u32(0), u16(0x55c4), u16(0)),
      full("hdlr", 0, 0, u32(0), text(audio ? "soun" : "vide"), zeros(12), text("LASERWEB\0")),
      box("minf", audio ? full("smhd", 0, 0, zeros(4)) : full("vmhd", 0, 1, zeros(8)),
        box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))), table)));
}

function initialization(config, audio, configuration) {
  const visual = box(config.codec.startsWith("avc1.") ? "avc1" : config.codec.startsWith("hvc1.") ? "hvc1" : "hev1", zeros(6), u16(1), zeros(16),
    u16(config.codedWidth), u16(config.codedHeight), u32(4718592), u32(4718592), u32(0), u16(1),
    zeros(32), u16(24), u16(65535), configuration);
  const audioEntry = box(audio.codec === "opus" ? "Opus" : "fpcm",
    zeros(6), u16(1), zeros(8), u16(2), u16(16), zeros(4), u32(audio.sampleRate * 65536),
    ...(audio.codec === "opus" ? [box("dOps", Uint8Array.of(0, 2), u16(audio.preSkip),
      u32(audio.sampleRate), u16(0), Uint8Array.of(0))] : [
      full("chnl", 0, 0, Uint8Array.of(1, 2), zeros(8)), full("pcmC", 0, 0, Uint8Array.of(1, 32))]));
  return join(box("ftyp", text("iso6"), u32(1), text("iso6mp41")), box("moov",
    full("mvhd", 0, 0, zeros(8), u32(1000), u32(0), u32(65536), u16(256), zeros(10), matrix, zeros(24), u32(3)),
    track(1, 90000, visual, config.codedWidth, config.codedHeight), track(2, audio.sampleRate, audioEntry),
    box("mvex", ...[1, 2].map(id => full("trex", 0, 0, u32(id), u32(1), zeros(12))))));
}

export function sampleSeconds(value, base) {
  if (typeof value !== "bigint" || value === noTimestamp || !Number.isInteger(base?.numerator) ||
      base.numerator < 1 || !Number.isInteger(base.denominator) || base.denominator < 1) {
    throw Error("MP4 sample timestamp is unavailable");
  }
  const time = Number(value) * base.numerator / base.denominator;
  if (!Number.isFinite(time) || Math.abs(time) > 86400) throw Error("MP4 sample timestamp exceeds its bound");
  return time;
}

export function stereoPCM(frame, metrics = null) {
  const {channels, sampleRate, samples, planes} = frame;
  if (![1, 2, 6].includes(channels) || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 65535 ||
      !Number.isInteger(samples) || samples < 1 || samples > 16384 || !Array.isArray(planes) || planes.length !== channels ||
      planes.some(p => !(p instanceof Float32Array) || p.length !== samples)) throw Error("MP4 PCM audio is malformed");
  const output = new Float32Array(samples * 2);
  for (let i = 0; i < samples; i++) {
    let left = planes[0][i], right = channels === 1 ? left : planes[1][i];
    if (channels === 6) { left += Math.SQRT1_2 * (planes[2][i] + planes[4][i]); right += Math.SQRT1_2 * (planes[2][i] + planes[5][i]); }
    if (!Number.isFinite(left) || !Number.isFinite(right)) throw Error("MP4 PCM contains a nonfinite sample");
    if (metrics !== null) {
      metrics.maximumAudioPeak = Math.max(metrics.maximumAudioPeak, Math.abs(left), Math.abs(right));
      metrics.audioClippedSamples += Number(Math.abs(left) > 1) + Number(Math.abs(right) > 1);
    }
    output[i * 2] = Math.max(-1, Math.min(1, left));
    output[i * 2 + 1] = Math.max(-1, Math.min(1, right));
  }
  return output;
}

export class FragmentedMP4Muxer {
  constructor({config, bitDepth = 10, startSeconds = 0, fragmentSeconds = 0.25,
    timeline = null, audioCodec = "fpcm"}) {
    if (!/^(avc1\.[0-9a-f]{6}|(?:hev1|hvc1)\.[A-C]?\d+\.[0-9A-F]+\.[LH]\d+\.[0-9A-F]+)$/.test(config?.codec) ||
        !Number.isInteger(config.codedWidth) || config.codedWidth < 2 || config.codedWidth > 3840 ||
        !Number.isInteger(config.codedHeight) || config.codedHeight < 2 || config.codedHeight > 2160 ||
        ![8, 10].includes(bitDepth) || !["fpcm", "opus"].includes(audioCodec) || !Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > 86400 ||
        !Number.isFinite(fragmentSeconds) || fragmentSeconds < 0.1 || fragmentSeconds > 1 ||
        timeline !== null && (!Number.isFinite(timeline.origin) || Math.abs(timeline.origin) > 86400 ||
          !Number.isFinite(timeline.shift) || timeline.shift < 0 || timeline.shift > 16)) {
      throw Error("MP4 track configuration is malformed");
    }
    Object.assign(this, {config, bitDepth, startSeconds, fragmentSeconds, timeline, audioCodec});
    this.video = []; this.audio = []; this.bytes = 0; this.sequence = 0;
    this.configuration = null; this.audioConfig = null; this.origin = null; this.shift = 0;
    this.started = false; this.firstPTS = null; this.firstDTS = null;
    this.lastVideoDTS = null; this.lastAudioPTS = null;
    this.pictureOrder = config.codec.startsWith("avc1.") ? null : new HEVCPictureOrder();
    this.pictureOrigin = null; this.lastDuration = null; this.repairedTimestamps = 0;
    this.audioEndPTS = null;
    this.audioMetrics = {audioPackets: 0, audioSamples: 0, audioClippedSamples: 0,
      maximumAudioPeak: 0, maximumAudioGapSamples: 0, maximumAudioOverlapSamples: 0};
  }
  get ready() { return this.configuration !== null && this.audioConfig !== null; }
  get due() {
    return this.ready && (this.bytes >= 4 * 1024 * 1024 ||
      this.video.length && this.video.at(-1).dts - this.video[0].dts >= this.fragmentSeconds);
  }
  pushVideo(frame) {
    const units = annexBUnits(frame.data);
    const types = units.map(n => this.config.codec.startsWith("avc1.") ? n[0] & 31 : n[0] >> 1 & 63);
    // End-of-sequence, delimiters and standalone parameter sets have no
    // picture timestamp. They do not constitute an MP4 video sample.
    if (!types.some(t => this.config.codec.startsWith("avc1.") ? t >= 1 && t <= 5 : t <= 31)) return false;
    let poc = null;
    if (this.pictureOrder) {
      try { poc = this.pictureOrder.inspect(units); } catch (_) { /* complete source timestamps remain authoritative */ }
    }
    const duration = frame.duration === 0n && this.lastDuration !== null ? this.lastDuration : sampleSeconds(frame.duration, frame.timeBase);
    let dts = frame.dts === noTimestamp && this.lastVideoDTS !== null ? this.lastVideoDTS + duration : sampleSeconds(frame.dts, frame.timeBase);
    const pts = frame.pts === noTimestamp && poc !== null && this.pictureOrigin !== null
      ? this.pictureOrigin + poc * duration : sampleSeconds(frame.pts, frame.timeBase);
    if (poc !== null && frame.pts !== noTimestamp) this.pictureOrigin = pts - poc * duration;
    if (frame.pts === noTimestamp || frame.dts === noTimestamp) this.repairedTimestamps++;
    // A duplicate or backward source DTS is repaired like a missing one
    // instead of ending playback; composition offsets are signed (trun v1).
    if (this.lastVideoDTS !== null && dts <= this.lastVideoDTS && duration > 0 && duration <= 2) {
      dts = this.lastVideoDTS + duration;
      this.repairedTimestamps++;
    }
    if (duration <= 0 || duration > 2 || Math.abs(pts - dts) > 16) {
      throw Error(`MP4 decode timestamps regressed (pts ${pts.toFixed(4)} dts ${dts.toFixed(4)} ` +
        `last ${this.lastVideoDTS?.toFixed(4)} duration ${duration.toFixed(4)})`);
    }
    if (this.configuration === null) {
      if (!frame.randomAccessPoint) throw Error("MP4 requires an initial random access point");
      this.configuration = decoderConfiguration(units, this.config.codec, this.bitDepth);
      this.firstPTS = pts; this.firstDTS = dts;
    } else if (this.config.codec.startsWith("hvc1.") && types.some(t => t >= 32 && t <= 34)) {
      const next = decoderConfiguration(units, this.config.codec, this.bitDepth);
      if (next.length !== this.configuration.length || next.some((n, i) => n !== this.configuration[i])) {
        throw Error("MP4 hvc1 parameter sets changed");
      }
    }
    const selected = this.config.codec.startsWith("avc1.") ? units.filter(n => ![7, 8].includes(n[0] & 31)) :
      this.config.codec.startsWith("hvc1.") ? units.filter(n => ![32, 33, 34].includes(n[0] >> 1 & 63)) : units;
    const data = join(...selected.map(n => join(u32(n.length), n)));
    this.add(this.video, {data, pts, dts, duration, key: frame.randomAccessPoint});
    this.lastVideoDTS = dts;
    this.lastDuration = duration;
  }
  pushAudio(frame) {
    if (this.audioCodec !== "fpcm") throw Error("MP4 PCM was supplied to an encoded audio track");
    const {sampleRate, samples} = frame;
    const stereo = stereoPCM(frame, this.audioMetrics);
    if (this.audioConfig && sampleRate !== this.audioConfig.sampleRate) throw Error("MP4 audio format changed");
    this.audioConfig = {sampleRate, codec: "fpcm"};
    const data = new Uint8Array(samples * 8), view = new DataView(data.buffer);
    for (let i = 0; i < samples; i++) {
      view.setFloat32(i * 8, stereo[i * 2], true);
      view.setFloat32(i * 8 + 4, stereo[i * 2 + 1], true);
    }
    stereo.fill(0);
    const pts = sampleSeconds(frame.pts, frame.timeBase);
    if (this.lastAudioPTS !== null && pts <= this.lastAudioPTS) throw Error("MP4 audio timestamps regressed");
    if (this.audioEndPTS !== null) {
      const delta = (pts - this.audioEndPTS) * sampleRate;
      this.audioMetrics.maximumAudioGapSamples = Math.max(this.audioMetrics.maximumAudioGapSamples, delta);
      this.audioMetrics.maximumAudioOverlapSamples = Math.max(this.audioMetrics.maximumAudioOverlapSamples, -delta);
    }
    this.add(this.audio, {data, pts, dts: pts, duration: samples / sampleRate, key: true});
    this.lastAudioPTS = pts;
    this.audioEndPTS = pts + samples / sampleRate;
    this.audioMetrics.audioPackets++;
    this.audioMetrics.audioSamples += samples;
  }
  pushEncodedAudio({data, pts, duration, preSkip}) {
    if (this.audioCodec !== "opus" || !(data instanceof Uint8Array) || data.length < 1 || data.length > 65536 ||
        !Number.isFinite(pts) || Math.abs(pts) > 86400 || !Number.isFinite(duration) || duration <= 0 || duration > 0.12 ||
        !Number.isInteger(preSkip) || preSkip < 0 || preSkip > 5760 ||
        this.audioConfig && preSkip !== this.audioConfig.preSkip || this.lastAudioPTS !== null && pts <= this.lastAudioPTS) {
      data?.fill?.(0);
      throw Error("MP4 encoded audio timing or format is malformed");
    }
    this.audioConfig = {codec: "opus", sampleRate: 48000, preSkip};
    this.add(this.audio, {data, pts, dts: pts, duration, key: true});
    this.lastAudioPTS = pts;
    this.audioMetrics.audioPackets++;
    this.audioMetrics.audioSamples += Math.round(duration * 48000);
  }
  add(track, sample) {
    // Leave room for moof/mdat headers within the consumer's 8 MiB bound.
    if (this.bytes + sample.data.length > maximumBytes - 65536 || track.length >= 256) throw Error("MP4 retained samples exceed their bound");
    track.push(sample); this.bytes += sample.data.length;
  }
  take(force = false) {
    if (!this.ready || !this.bytes || !force && !this.due) return [];
    const segments = [];
    if (!this.started) {
      // Retain the common source timeline, including the audio/video offset.
      // Re-anchor a title whose transport timestamps use a different epoch.
      this.origin = this.timeline?.origin ?? (Math.abs(this.firstPTS - this.startSeconds) > 0.5 ? this.firstPTS - this.startSeconds : 0);
      this.shift = this.timeline?.shift ?? Math.max(0, this.origin - this.firstDTS, this.origin - this.audio[0].pts);
      if (this.shift > 16) throw Error("MP4 track timestamp offset exceeds its bound");
      segments.push({initialization: true, timelineShiftSeconds: this.shift,
        data: initialization(this.config, this.audioConfig, this.configuration)});
      this.started = true;
    }
    const tracks = [[1, 90000, this.video], [2, this.audioConfig.sampleRate, this.audio]].filter(t => t[2].length);
    const traf = (id, scale, samples, offset) => {
      const decodeTime = Math.round((samples[0].dts - this.origin + this.shift) * scale);
      if (!Number.isSafeInteger(decodeTime) || decodeTime < 0) throw Error("MP4 decode time is negative");
      return box("traf", full("tfhd", 0, 0x020000, u32(id)), full("tfdt", 1, 0, u64(decodeTime)),
        full("trun", 1, 0x000f01, u32(samples.length), u32(offset), ...samples.map(s => join(
          u32(Math.round(s.duration * scale)), u32(s.data.length), u32(s.key ? 0x02000000 : 0x01010000),
          u32(Math.round((s.pts - s.dts) * scale))))));
    };
    const makeMoof = offsets => box("moof", full("mfhd", 0, 0, u32(++this.sequence)), ...tracks.map((t, i) => traf(...t, offsets[i])));
    let moof = makeMoof(tracks.map(() => 0)); this.sequence--;
    let offset = moof.length + 8;
    const offsets = tracks.map(t => {const at = offset; offset += t[2].reduce((n, s) => n + s.data.length, 0); return at;});
    moof = makeMoof(offsets);
    const endSeconds = Math.max(...tracks.flatMap(t => t[2].map(s => s.pts + s.duration - this.origin + this.shift)));
    const data = join(moof, box("mdat", ...tracks.flatMap(t => t[2].map(s => s.data))));
    for (const t of tracks) for (const s of t[2]) s.data.fill(0);
    this.video = []; this.audio = []; this.bytes = 0;
    segments.push({initialization: false, data, endSeconds});
    return segments;
  }
  close() {
    for (const s of [...this.video, ...this.audio]) s.data.fill(0);
    this.video = []; this.audio = []; this.bytes = 0;
  }
  snapshot() {
    return {audioCodec: this.audioCodec, ...this.audioMetrics,
      videoSamplesPending: this.video.length, audioSamplesPending: this.audio.length,
      fragments: this.sequence, repairedVideoTimestamps: this.repairedTimestamps};
  }
}
