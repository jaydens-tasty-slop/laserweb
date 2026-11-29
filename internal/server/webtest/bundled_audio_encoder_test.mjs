import assert from "node:assert/strict";
import test from "node:test";
import {bundledOpusSupported, createBundledAudioEncoder} from "../web/bundled-audio-encoder.js";

function fixture({blocked = false, badHeader = false, durations = []} = {}) {
  const outputs = [], inputs = [];
  let emitted = 0;
  const description = Uint8Array.of(...Buffer.from("OpusHead"), 1, 2, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0);
  if (badHeader) description[9] = 6;
  class Data {
    constructor(value) { Object.assign(this, value); inputs.push(this); }
    close() { this.closed = true; }
  }
  class Encoder extends EventTarget {
    static async isConfigSupported() { return {supported: true}; }
    constructor(callbacks) { super(); Object.assign(this, callbacks); this.encodeQueueSize = 0; }
    configure(value) { this.config = value; }
    encode() { this.encodeQueueSize++; if (!blocked) queueMicrotask(() => this.emit()); }
    emit() {
      this.encodeQueueSize--;
      this.output({byteLength: 3, duration: durations[emitted++] ?? 20000, timestamp: 9999999, copyTo: target => target.set([1, 2, 3])},
        {decoderConfig: {codec: "opus", sampleRate: 48000, numberOfChannels: 2, description}});
      this.dispatchEvent(new Event("dequeue"));
    }
    async flush() {}
    close() { this.closed = true; }
  }
  const output = createBundledAudioEncoder({Encoder, Data, onOutput: value => outputs.push(value)});
  return {output, outputs, inputs, Encoder, Data};
}
const frame = pts => ({channels: 2, sampleRate: 48000, samples: 960,
  planes: [new Float32Array(960), new Float32Array(960)], pts: BigInt(pts), timeBase: {numerator: 1, denominator: 48000}});

test("Opus capability negotiation rejects unavailable codecs", async () => {
  const f = fixture();
  assert.equal(await bundledOpusSupported(f.Encoder, f.Data), true);
  assert.equal(await bundledOpusSupported(null, f.Data), false);
  assert.equal(await bundledOpusSupported({isConfigSupported: async () => {throw Error();}}, f.Data), false);
  f.output.close();
});

test("Opus derives packet time from source PTS and pre-skip across browsers", async () => {
  const f = fixture();
  await f.output.push(frame(480000));
  await f.output.push(frame(480960));
  assert.equal(f.outputs.length, 2);
  assert.equal(f.outputs[0].pts, 10 - 312 / 48000);
  assert.equal(f.outputs[1].pts, 10 + (960 - 312) / 48000);
  assert.equal(f.outputs[0].preSkip, 312);
  assert.ok(f.inputs.every(d => d.closed && d.data.every(v => v === 0)));
  await f.output.flush();
  f.output.close();
});

test("encoder backpressure has at most eight input packets and cancellation wakes waiters", async () => {
  const f = fixture({blocked: true});
  for (let i = 0; i < 8; i++) await f.output.push(frame(i * 960));
  const ninth = f.output.push(frame(8 * 960));
  assert.equal(f.output.snapshot().queueSize, 8);
  assert.equal(f.inputs.length, 8);
  f.output.close();
  await assert.rejects(ninth, {name: "AbortError"});
});

test("Android Opus metadata rounding does not fail playback or accumulate clock drift", async () => {
  const f = fixture({durations: [20000, 19999, 20001]});
  for (let i = 0; i < 3; i++) await f.output.push(frame(i * 960));
  assert.doesNotThrow(f.output.check);
  assert.equal(f.outputs.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(f.outputs[i].duration, 0.02);
    assert.equal(f.outputs[i].pts, (i * 960 - 312) / 48000);
  }
  f.output.close();
  const invalid = fixture({durations: [19998]});
  await invalid.output.push(frame(0));
  assert.throws(invalid.output.check, /malformed packet/);
  invalid.output.close();
});

test("unsupported format and source discontinuities stop encoding", async () => {
  const f = fixture({badHeader: true});
  await f.output.push(frame(0));
  assert.throws(f.output.check, /unsupported format/);
  f.output.close();
  const valid = fixture();
  await valid.output.push(frame(0));
  await assert.rejects(valid.output.push(frame(10000)), /discontinuity/);
  await assert.rejects(valid.output.push({...frame(960), sampleRate: 96000}), /48 kHz/);
  valid.output.close();
});
