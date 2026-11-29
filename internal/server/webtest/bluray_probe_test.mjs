import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import createBlurayModule from "../web/bluray-smoke.mjs";
import {
  BlurayProbeError,
  BlurayProbeErrorCode,
  BlurayProbeFlag,
  probeBluray,
} from "../web/bluray-probe.js";

const clearFlags = BlurayProbeFlag.initialized | BlurayProbeFlag.opened |
  BlurayProbeFlag.info | BlurayProbeFlag.bluray | BlurayProbeFlag.clear |
  BlurayProbeFlag.titles;
const protectedFlags = BlurayProbeFlag.initialized | BlurayProbeFlag.opened |
  BlurayProbeFlag.info | BlurayProbeFlag.bluray | BlurayProbeFlag.aacs;

function fakeDevice(result = Uint8Array.from({ length: 2048 }, (_, index) => index & 0xff)) {
  return {
    active: true,
    calls: 0,
    result,
    readBlocks(lba, blockCount, readEpoch) {
      assert.equal(lba, 16);
      assert.equal(blockCount, 1);
      assert.equal(readEpoch, 7n);
      this.calls += 1;
      return this.result;
    },
  };
}

function fakeFactory({
  version = 10500,
  flags = clearFlags,
  titleCount = 2,
  mainTitle = 1,
  read = true,
  throwProbe = false,
  duringConstruction = false,
  duringGetter = false,
} = {}) {
  return async bridge => {
    if (duringConstruction) {
      bridge.laserwebSectorReadBlocks(16, 1, new Uint8Array(2048));
    }
    return {
      _laserweb_bluray_version_code() {
        return version;
      },
      _laserweb_bluray_disc_probe() {
        if (read) {
          const destination = new Uint8Array(2048);
          if (bridge.laserwebSectorReadBlocks(16, 1, destination) !== 1) {
            throw new Error("native callback failed with sensitive detail");
          }
        }
        if (throwProbe) throw new Error("sensitive native failure");
        return flags;
      },
      _laserweb_bluray_disc_probe_title_count() {
        if (duringGetter) {
          bridge.laserwebSectorReadBlocks(16, 1, new Uint8Array(2048));
        }
        return titleCount;
      },
      _laserweb_bluray_disc_probe_main_title() {
        return mainTitle;
      },
    };
  };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, error => {
    assert(error instanceof BlurayProbeError);
    assert.equal(error.code, code);
    assert(!error.message.includes("sensitive"));
    return true;
  });
}

test("clear Blu-ray probe returns a bounded title catalog and wipes source blocks", async () => {
  const device = fakeDevice();
  const source = device.result;
  const result = await probeBluray({
    moduleFactory: fakeFactory(),
    device,
    readEpoch: 7n,
  });
  assert.deepEqual(result, {
    kind: "bluray",
    clear: true,
    cataloged: true,
    protectedOrUnsupported: false,
    protection: { aacs: false, bdplus: false, bdj: false },
    titleCount: 2,
    mainTitle: 1,
  });
  assert.equal(device.calls, 1);
  assert(source.every(byte => byte === 0));
  assert(Object.isFrozen(result));
  assert(Object.isFrozen(result.protection));
});

test("AACS, BD+, and BD-J are reported without title enumeration", async () => {
  for (const [extraFlags, protection] of [
    [BlurayProbeFlag.aacs, { aacs: true, bdplus: false, bdj: false }],
    [BlurayProbeFlag.aacs | BlurayProbeFlag.bdplus,
      { aacs: true, bdplus: true, bdj: false }],
    [BlurayProbeFlag.bdj, { aacs: false, bdplus: false, bdj: true }],
  ]) {
    const result = await probeBluray({
      moduleFactory: fakeFactory({
        flags: BlurayProbeFlag.initialized | BlurayProbeFlag.opened |
          BlurayProbeFlag.info | BlurayProbeFlag.bluray | extraFlags,
        titleCount: -1,
        mainTitle: -1,
      }),
      device: fakeDevice(),
      readEpoch: 7n,
    });
    assert.deepEqual(result.protection, protection);
    assert.equal(result.clear, false);
    assert.equal(result.cataloged, false);
    assert.equal(result.protectedOrUnsupported, true);
    assert.equal(result.titleCount, -1);
    assert.equal(result.mainTitle, -1);
  }
});

test("probe rejects bad arguments, module failures, and constructor I/O", async () => {
  await expectCode(probeBluray(null), BlurayProbeErrorCode.invalidArgument);
  await expectCode(probeBluray({ moduleFactory: async () => ({}), device: {} }),
    BlurayProbeErrorCode.invalidArgument);
  await expectCode(probeBluray({
    moduleFactory: async () => { throw new Error("sensitive load failure"); },
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleLoad);
  await expectCode(probeBluray({
    moduleFactory: fakeFactory({ duringConstruction: true }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleContract);
  await expectCode(probeBluray({
    moduleFactory: async () => ({
      _laserweb_bluray_version_code() { return 10500; },
      _laserweb_bluray_disc_probe() { return clearFlags; },
    }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleContract);
  await expectCode(probeBluray({
    get moduleFactory() { throw new Error("sensitive accessor failure"); },
    device: fakeDevice(),
  }), BlurayProbeErrorCode.invalidArgument);
  await expectCode(probeBluray({
    moduleFactory: fakeFactory({ version: 10401, read: false }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleContract);
  await expectCode(probeBluray({
    moduleFactory: fakeFactory({ duringGetter: true, read: false }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleContract);
});

test("clear classification may explicitly report that no usable title catalog exists", async () => {
  const result = await probeBluray({
    moduleFactory: fakeFactory({
      flags: BlurayProbeFlag.initialized | BlurayProbeFlag.opened |
        BlurayProbeFlag.info | BlurayProbeFlag.bluray | BlurayProbeFlag.clear,
      titleCount: -1,
      mainTitle: -1,
      read: false,
    }),
    device: fakeDevice(),
    readEpoch: 7n,
  });
  assert.equal(result.clear, true);
  assert.equal(result.cataloged, false);
  assert.equal(result.titleCount, -1);
  assert.equal(result.mainTitle, -1);
});

test("embedded generated module satisfies the production adapter contract", async () => {
  const fixture = await readFile(new URL(
    "../../../build/wasm/fixtures/bluray-minimal.iso",
    import.meta.url,
  ));
  const blockSize = 2048;
  let calls = 0;
  let blocks = 0;
  const device = {
    readBlocks(lba, blockCount, readEpoch) {
      assert.equal(readEpoch, 7n);
      assert(Number.isInteger(lba) && lba >= 0);
      assert(Number.isInteger(blockCount) && blockCount > 0);
      calls += 1;
      blocks += blockCount;
      assert(calls <= 128);
      assert(blocks <= 2048);
      const start = lba * blockSize;
      const end = start + blockCount * blockSize;
      assert(end <= fixture.byteLength);
      return Uint8Array.from(fixture.subarray(start, end));
    },
  };

  const result = await probeBluray({
    moduleFactory: createBlurayModule,
    device,
    readEpoch: 7n,
  });
  assert.deepEqual(result, {
    kind: "bluray",
    clear: true,
    cataloged: false,
    protectedOrUnsupported: false,
    protection: { aacs: false, bdplus: false, bdj: false },
    titleCount: -1,
    mainTitle: -1,
  });
  assert.equal(calls, 19);
  assert.equal(blocks, 19);
});

test("probe distinguishes sector failures from parser failures", async () => {
  await expectCode(probeBluray({
    moduleFactory: fakeFactory(),
    device: fakeDevice(new Uint8Array(0)),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.sectorRead);
  await expectCode(probeBluray({
    moduleFactory: fakeFactory({ read: false, throwProbe: true }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.catalog);
});

test("probe rejects contradictory, unknown, and malformed native results", async () => {
  const cases = [
    { flags: BlurayProbeFlag.initialized, titleCount: -1, mainTitle: -1,
      code: BlurayProbeErrorCode.notBluray },
    { flags: clearFlags | BlurayProbeFlag.aacs, titleCount: 2, mainTitle: 1 },
    { flags: protectedFlags | BlurayProbeFlag.bdplus | BlurayProbeFlag.clear,
      titleCount: -1, mainTitle: -1 },
    { flags: protectedFlags | BlurayProbeFlag.titles, titleCount: 2, mainTitle: 1 },
    { flags: clearFlags | 512, titleCount: 2, mainTitle: 1 },
    { flags: clearFlags + 0x1_0000_0000, titleCount: 2, mainTitle: 1 },
    { flags: clearFlags, titleCount: 10_000, mainTitle: 0 },
    { flags: clearFlags, titleCount: 2, mainTitle: 2 },
    { flags: clearFlags, titleCount: 0, mainTitle: 0 },
    { flags: clearFlags, titleCount: 0, mainTitle: -1 },
    { flags: protectedFlags, titleCount: 0, mainTitle: -1 },
  ];
  for (const entry of cases) {
    await expectCode(probeBluray({
      moduleFactory: fakeFactory({
        flags: entry.flags,
        titleCount: entry.titleCount,
        mainTitle: entry.mainTitle,
        read: false,
      }),
      device: fakeDevice(),
      readEpoch: 7n,
    }), entry.code ?? BlurayProbeErrorCode.moduleContract);
  }

  await expectCode(probeBluray({
    moduleFactory: fakeFactory({ flags: clearFlags, titleCount: 1.5, read: false }),
    device: fakeDevice(),
    readEpoch: 7n,
  }), BlurayProbeErrorCode.moduleContract);
});
