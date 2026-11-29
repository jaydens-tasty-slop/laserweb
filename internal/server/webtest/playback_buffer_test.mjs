import assert from "node:assert/strict";
import test from "node:test";
import { PlaybackBuffer } from "../web/playback-buffer.js";

test("buffering grows for stalls, shrinks only after sustained health, and remains bounded at UHD rates", () => {
  const buffer = new PlaybackBuffer({ kind: "bluray", commandBytes: 122880 });
  assert.equal(buffer.targetSeconds, 0.75);
  const initial = buffer.targetBytes();
  buffer.observeHealth(1000, { audioHeadroomSeconds: 0.05, waitFraction: 0 });
  assert(buffer.targetBytes() > initial);
  buffer.observeHealth(1500, { audioHeadroomSeconds: 0, waitFraction: 1 });
  assert.equal(buffer.targetSeconds, 1.25, "no growth on every returned frame");
  for (let now = 2000; now < 20000; now += 1000) {
    buffer.observeHealth(now, { audioHeadroomSeconds: 0.4, waitFraction: 0.3 });
  }
  assert.equal(buffer.targetSeconds, 6);
  assert.equal(buffer.targetBytes(), 32 * 1024 * 1024);
  assert.equal(buffer.targetBytes(16), 32 * 1024 * 1024);
  buffer.observeHealth(20000, { audioHeadroomSeconds: 0.4, waitFraction: 0 });
  buffer.observeHealth(49000, { audioHeadroomSeconds: 0.4, waitFraction: 0 });
  assert.equal(buffer.targetSeconds, 6);
  buffer.observeHealth(50000, { audioHeadroomSeconds: 0.4, waitFraction: 0 });
  assert.equal(buffer.targetSeconds, 5.875);
});

test("compressed byte-rate follows source time, resets across seeks, and respects DVD memory limits", () => {
  const buffer = new PlaybackBuffer({ kind: "dvd", commandBytes: 122880, byteRate: 1024 * 1024 });
  buffer.observeDemand(0, 0);
  buffer.observeDemand(2 * 1024 * 1024, 1);
  assert.equal(buffer.byteRate, 1.2 * 1024 * 1024);
  const before = buffer.byteRate;
  buffer.reset();
  buffer.observeDemand(100 * 1024 * 1024, 600);
  assert.equal(buffer.byteRate, before, "seek metadata does not appear as streaming demand");
  assert(buffer.targetBytes(16) <= 8 * 1024 * 1024);
  buffer.byteRate = 1;
  assert.equal(buffer.targetBytes(), 245760);
});
