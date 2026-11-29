import assert from "node:assert/strict";
import test from "node:test";
import {annexBUnits, FragmentedMP4Muxer, stereoPCM} from "../web/fragmented-mp4.js";
import {HEVCPictureOrder} from "../web/hevc-picture-order.js";

const config = {codec: "avc1.640028", codedWidth: 1920, codedHeight: 1080};
const base = {numerator: 1, denominator: 90000};
const unit = (...values) => [0, 0, 0, 1, ...values];
const video = (dts = 0n, pts = dts + 3000n, key = true) => ({
  data: Uint8Array.from(key ? [...unit(0x67, 0x64, 0, 0x28, 0x80), ...unit(0x68, 0x80), ...unit(0x65, 0x80)] : unit(0x41, 0x80)),
  dts, pts, duration: 1500n, timeBase: base, randomAccessPoint: key,
});
const audio = (pts = 0n) => ({channels: 2, sampleRate: 48000, samples: 48,
  planes: [new Float32Array(48).fill(0.25), new Float32Array(48).fill(-0.5)], pts, timeBase: base});
function boxes(data, begin = 0, end = data.length) {
  const result = [];
  while (begin < end) {
    const view = new DataView(data.buffer, data.byteOffset + begin);
    const size = view.getUint32(0), type = String.fromCharCode(...data.subarray(begin + 4, begin + 8));
    assert.ok(size >= 8 && begin + size <= end, `${type} box fits its parent`);
    result.push({type, data: data.subarray(begin + 8, begin + size)});
    begin += size;
  }
  assert.equal(begin, end);
  return result;
}
const child = (data, type) => boxes(data).find(b => b.type === type).data;
const read32 = (data, offset) => new DataView(data.buffer, data.byteOffset).getUint32(offset);
const read64 = (data, offset) => new DataView(data.buffer, data.byteOffset).getBigUint64(offset);

test("Annex B is converted with bounded, nonempty NAL units", () => {
  assert.deepEqual(annexBUnits(Uint8Array.from([...unit(0x65, 9), 0, 0, 1, 0x41, 8, 0, 0])).map(n => [...n]), [[0x65, 9], [0x41, 8]]);
  for (const bytes of [new Uint8Array(4), Uint8Array.of(8, 0, 0, 1, 0x65), new Uint8Array(4 * 1024 * 1024 + 1)]) {
    assert.throws(() => annexBUnits(bytes), /MP4/);
  }
});

test("PCM and reordered video retain their common title timeline", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8});
  mux.pushVideo(video(1080000n, 1083000n));
  mux.pushVideo(video(1081500n, 1081500n, false));
  mux.pushAudio(audio(1080900n));
  const retained = mux.video[0].data;
  const [init, fragment] = mux.take(true);
  assert.deepEqual(boxes(init.data).map(b => b.type), ["ftyp", "moov"]);
  const tracks = boxes(child(init.data, "moov")).filter(b => b.type === "trak");
  assert.equal(tracks.length, 2);
  const videoHeader = child(tracks[0].data, "tkhd");
  assert.equal(videoHeader.length, 84);
  assert.equal(read32(videoHeader, 76), 1920 * 65536);
  assert.equal(read32(videoHeader, 80), 1080 * 65536);
  const moof = child(fragment.data, "moof"), trafs = boxes(moof).filter(b => b.type === "traf");
  assert.equal(read64(child(trafs[0].data, "tfdt"), 4), 0n);
  assert.equal(read64(child(trafs[1].data, "tfdt"), 4), 480n);
  const trun = child(trafs[0].data, "trun");
  assert.equal(trun[0], 1, "signed composition offsets");
  assert.equal(read32(trun, 24), 3000);
  assert.equal(read32(trun, 40), 0);
  const mdat = child(fragment.data, "mdat");
  const audioOffset = read32(child(trafs[1].data, "trun"), 8) - (child(fragment.data, "moof").length + 16);
  assert.equal(new DataView(mdat.buffer, mdat.byteOffset + audioOffset).getFloat32(0, true), 0.25);
  assert.equal(new DataView(mdat.buffer, mdat.byteOffset + audioOffset).getFloat32(4, true), -0.5);
  assert.ok(retained.every(b => b === 0), "copied sample bytes are wiped");
  assert.ok(Math.abs(init.timelineShiftSeconds - 1 / 30) < 1e-10);
  assert.equal(mux.bytes, 0);
});

test("missing timestamps and initial random access fail explicitly; a repeated DTS is repaired", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8});
  assert.throws(() => mux.pushVideo(video(0n, 3000n, false)), /random access/);
  assert.throws(() => mux.pushVideo({...video(), pts: -(1n << 63n)}), /timestamp/);
  mux.pushVideo(video()); mux.pushAudio(audio()); mux.take(true);
  const repaired = mux.repairedTimestamps;
  mux.pushVideo(video());
  assert.equal(mux.repairedTimestamps, repaired + 1, "a repeated DTS is repaired, not fatal");
  assert.throws(() => mux.pushAudio(audio()), /regressed/);
  assert.throws(() => new FragmentedMP4Muxer({config, fragmentSeconds: Infinity}), /configuration/);
});

test("seek fragments reuse the common timeline and support signed B-frame offsets", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8, startSeconds: 10, timeline: {origin: 12, shift: 1 / 30}});
  mux.pushVideo(video(1980000n, 1980000n));
  mux.pushVideo(video(1981500n, 1980000n, false));
  mux.pushAudio(audio(1980000n));
  const [, fragment] = mux.take(true);
  const traf = boxes(child(fragment.data, "moof")).find(b => b.type === "traf");
  assert.equal(read64(child(traf.data, "tfdt"), 4), 903000n);
  const trun = child(traf.data, "trun");
  assert.equal(new DataView(trun.buffer, trun.byteOffset).getInt32(40), -1500);
  assert.ok(fragment.endSeconds > 10);
});

test("stereo downmix validates samples, excludes LFE and clips peaks", () => {
  const frame = {channels: 6, sampleRate: 48000, samples: 1,
    planes: [0.1, 0.2, 0.3, 99, 0.4, 0.5].map(v => Float32Array.of(v))};
  const mixed = stereoPCM(frame);
  assert.ok(Math.abs(mixed[0] - (0.1 + Math.SQRT1_2 * 0.7)) < 1e-6);
  assert.ok(Math.abs(mixed[1] - (0.2 + Math.SQRT1_2 * 0.8)) < 1e-6);
  frame.planes[0][0] = NaN;
  assert.throws(() => stereoPCM(frame), /nonfinite/);
});

test("audio diagnostics count clipping and source timestamp gaps without retaining samples", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8});
  const loud = {...audio(), samples: 1, channels: 6,
    planes: [1, 1, 1, 0, 1, 1].map(v => Float32Array.of(v))};
  mux.pushAudio(loud);
  mux.pushAudio({...loud, pts: 90n});
  const metrics = mux.snapshot();
  assert.equal(metrics.audioClippedSamples, 4);
  assert.equal(metrics.audioSamples, 2);
  assert.ok(metrics.maximumAudioPeak > 2.4);
  assert.ok(Math.abs(metrics.maximumAudioGapSamples - 47) < 1e-9);
  assert.ok(Object.values(metrics).every(v => typeof v === "number" || typeof v === "string"));
  mux.close();
});

test("sample count and retained bytes stay bounded and close wipes buffers", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8});
  mux.pushVideo(video());
  for (let i = 0; i < 256; i++) mux.pushAudio(audio(BigInt(i * 90)));
  assert.throws(() => mux.pushAudio(audio(256n * 90n)), /bound/);
  const retained = mux.audio[0].data;
  mux.close();
  assert.ok(retained.every(b => b === 0));
  assert.equal(mux.bytes, 0);
});

test("Opus initialization signals pre-skip and keeps encoder delay on the shared timeline", () => {
  const mux = new FragmentedMP4Muxer({config, bitDepth: 8, audioCodec: "opus"});
  mux.pushVideo(video());
  mux.pushEncodedAudio({data: Uint8Array.of(0xf8, 0xff, 0xfe), pts: -312 / 48000, duration: 0.02, preSkip: 312});
  const [init, fragment] = mux.take(true);
  assert.equal(init.timelineShiftSeconds, 312 / 48000);
  assert.ok(Buffer.from(init.data).includes(Buffer.from("dOps")));
  assert.ok(fragment.endSeconds > 0);
  assert.throws(() => mux.pushAudio(audio()), /encoded audio/);
});

const binary = (v, n) => v.toString(2).padStart(n, "0");
const ue = v => {const code = (v + 1).toString(2); return "0".repeat(code.length - 1) + code;};
function hevcNAL(type, header, temporal = 0) {
  const padded = header + "1" + "0".repeat((7 - header.length % 8) % 8);
  const bytes = [type * 2, temporal + 1];
  for (let i = 0; i < padded.length; i += 8) {
    const value = Number.parseInt(padded.slice(i, i + 8), 2);
    if (bytes.at(-1) === 0 && bytes.at(-2) === 0 && value <= 3) bytes.push(3);
    bytes.push(value);
  }
  return Uint8Array.from(bytes);
}
const hevcSPS = () => hevcNAL(33, "00000001" + "0".repeat(96) + ue(0) + ue(1) + ue(1920) + ue(1080) + "0" + ue(2) + ue(2) + ue(4));
const hevcPPS = () => hevcNAL(34, ue(0) + ue(0) + "00000");
const hevcSlice = (type, poc, temporal = 0) => hevcNAL(type, "1" + (type >= 16 ? "0" : "") + ue(0) + ue(type === 19 ? 2 : 0) + (type === 19 ? "" : binary(poc, 8)), temporal);

test("HEVC picture order repairs untimestamped B-frames without assigning decode order as presentation order", () => {
  const order = new HEVCPictureOrder();
  assert.equal(order.inspect([hevcSPS(), hevcPPS(), hevcSlice(19, 0)]), 0);
  assert.equal(order.inspect([hevcSlice(1, 3)]), 3);
  assert.equal(order.inspect([hevcSlice(0, 1, 1)]), 1);
  assert.equal(order.inspect([hevcSlice(0, 2, 1)]), 2);
  const mux = new FragmentedMP4Muxer({config: {...config, codec: "hev1.2.4.H153.90"}});
  const make = (units, pts, dts, key = false) => ({...video(dts, pts, key),
    data: Uint8Array.from(units.flatMap(n => [...unit(...n)]))});
  mux.pushVideo(make([hevcSPS(), hevcPPS(), hevcNAL(32, "1"), hevcSlice(19, 0)], 3000n, 0n, true));
  mux.pushVideo(make([hevcSlice(1, 3)], 7500n, 1500n));
  mux.pushVideo(make([hevcSlice(0, 1, 1)], -(1n << 63n), -(1n << 63n)));
  mux.pushVideo(make([hevcSlice(0, 2, 1)], -(1n << 63n), -(1n << 63n)));
  assert.ok(Math.abs(mux.video[2].pts - 0.05) < 1e-9);
  assert.ok(Math.abs(mux.video[3].pts - 1 / 15) < 1e-9);
  assert.equal(mux.repairedTimestamps, 2);
  mux.close();
});
