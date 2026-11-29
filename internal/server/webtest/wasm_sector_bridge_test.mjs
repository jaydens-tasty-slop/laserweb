import assert from "node:assert/strict";
import test from "node:test";

import { createSectorReadBlocksHook } from "../web/wasm-sector-bridge.js";

test("exact synchronous reads copy into WASM memory and wipe the private result", () => {
  let source;
  const calls = [];
  const hook = createSectorReadBlocksHook({
    device: {
      readBlocks(lba, count, epoch) {
        calls.push({ lba, count, epoch });
        source = Uint8Array.from({ length: count * 2048 }, (_, index) => index & 0xff);
        return source;
      },
    },
    readEpoch: 7n,
  });
  const destination = new Uint8Array(4096).fill(0xa5);
  assert.equal(hook(0x12345, 2, destination), 2);
  assert.deepEqual(calls, [{ lba: 0x12345, count: 2, epoch: 7n }]);
  assert.equal(destination[1], 1);
  assert.equal(destination[4095], 255);
  assert(source.every(byte => byte === 0));
});

test("dynamic read epochs are sampled for each callback", () => {
  let epoch = 1n;
  const observed = [];
  const hook = createSectorReadBlocksHook({
    device: {
      readBlocks(_lba, count, currentEpoch) {
        observed.push(currentEpoch);
        return new Uint8Array(count * 2048).fill(Number(currentEpoch));
      },
    },
    readEpoch: () => epoch,
  });
  const destination = new Uint8Array(2048);
  assert.equal(hook(0, 1, destination), 1);
  epoch = 2n;
  assert.equal(hook(1, 1, destination), 1);
  assert.deepEqual(observed, [1n, 2n]);
  assert(destination.every(byte => byte === 2));
});

test("bad setup is rejected before a library can retain the hook", () => {
  for (const options of [
    null,
    {},
    { device: {} },
    { device: { readBlocks() {} }, readEpoch: 0n },
    { device: { readBlocks() {} }, readEpoch: "1" },
  ]) {
    assert.throws(() => createSectorReadBlocksHook(options), TypeError);
  }
});

test("invalid callback ranges fail before touching SectorDevice and zero the destination", () => {
  let calls = 0;
  const hook = createSectorReadBlocksHook({
    device: {
      readBlocks() {
        calls += 1;
        return new Uint8Array(2048);
      },
    },
  });
  for (const [lba, count, destination] of [
    [-1, 1, new Uint8Array(2048)],
    [0.5, 1, new Uint8Array(2048)],
    [0, 0, new Uint8Array(0)],
    [0x7fffffff, 2, new Uint8Array(4096)],
    [0, 1, new Uint8Array(2047)],
  ]) {
    destination.fill(0xa5);
    assert.equal(hook(lba, count, destination), -1);
    assert(destination.every(byte => byte === 0));
  }
  assert.equal(hook(0, 1, new DataView(new ArrayBuffer(2048))), -1);
  assert.equal(calls, 0);
});

test("read failures, malformed results, aliases, and invalid dynamic epochs fail closed", () => {
  const scenarios = [
    { readBlocks() { throw new Error("sensitive failure"); } },
    { readBlocks() { return new Uint8Array(2047).fill(0x11); } },
    { readBlocks() { return Promise.reject(new Error("not synchronous")); } },
  ];
  for (const device of scenarios) {
    const hook = createSectorReadBlocksHook({ device });
    const destination = new Uint8Array(2048).fill(0xa5);
    assert.equal(hook(0, 1, destination), -1);
    assert(destination.every(byte => byte === 0));
  }

  const shared = new Uint8Array(4096).fill(0xa5);
  const aliasHook = createSectorReadBlocksHook({
    device: { readBlocks() { return shared.subarray(2048); } },
  });
  assert.equal(aliasHook(0, 1, shared.subarray(0, 2048)), -1);
  assert(shared.subarray(0, 2048).every(byte => byte === 0));

  const epochHook = createSectorReadBlocksHook({
    device: { readBlocks() { throw new Error("must not be called"); } },
    readEpoch: () => 0n,
  });
  const destination = new Uint8Array(2048).fill(0xa5);
  assert.equal(epochHook(0, 1, destination), -1);
  assert(destination.every(byte => byte === 0));
});

