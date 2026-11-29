import assert from "node:assert/strict";
import test from "node:test";
import { createDVDVideoOutput } from "../web/dvd-video-output.js";

function video() {
  return {
    width: 2, height: 2, sampleAspectRatio: { numerator: 32, denominator: 27 },
    ptsSeconds: 4, durationSeconds: 1 / 24,
    y: Uint8Array.of(16, 81, 145, 235), u: Uint8Array.of(128), v: Uint8Array.of(128),
  };
}

test("I420 output copies all three planes, preserves timing, and wipes temporary pixels", () => {
  let temporary;
  class Frame {
    constructor(bytes, init) {
      temporary = bytes;
      this.bytes = Uint8Array.from(bytes);
      this.init = init;
    }
  }
  const input = video();
  const output = createDVDVideoOutput(input, Frame);
  assert.deepEqual([...output.frame.bytes], [16, 81, 145, 235, 128, 128]);
  assert.equal(output.frame.init.format, "I420");
  assert.equal(output.frame.init.timestamp, 4_000_000);
  assert.equal(output.frame.init.duration, 41667);
  assert.deepEqual(output.frame.init.colorSpace, { matrix: "smpte170m", fullRange: false });
  assert.deepEqual(output.sampleAspectRatio, input.sampleAspectRatio);
  assert.equal(output.rgba, undefined);
  for (const bytes of [temporary, input.y, input.u, input.v]) assert(bytes.every(v => v === 0));
});

test("missing or rejected VideoFrame construction preserves the RGBA fallback's colors", () => {
  for (const Constructor of [null, class { constructor() { throw new Error("unsupported"); } }]) {
    const input = video();
    const output = createDVDVideoOutput(input, Constructor);
    assert.equal(output.frame, undefined);
    assert.deepEqual([...output.rgba], [
      0, 0, 0, 255, 76, 76, 76, 255, 150, 150, 150, 255, 255, 255, 255, 255,
    ]);
    for (const plane of [input.y, input.u, input.v]) assert(plane.every(v => v === 0));
  }
});
