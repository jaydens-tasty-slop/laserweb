import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createBlurayPlayer } from "../web/bluray-player.js";
import createGeneratedModule from "../web/bluray-player.mjs";

const blockSize = 2048;

test("shipped Blu-ray module satisfies the browser adapter ABI on the clear fixture", async () => {
  const fixture = await readFile(new URL(
    "../../../build/wasm/fixtures/bluray-player-minimal.iso",
    import.meta.url,
  ));
  assert.equal(fixture.byteLength % blockSize, 0);
  const blockCount = fixture.byteLength / blockSize;
  let reads = 0;
  const device = {
    active: true,
    readBlocks(lba, count, epoch) {
      assert.equal(epoch, 1n);
      assert(Number.isInteger(lba) && lba >= 0 && lba < blockCount);
      assert(Number.isInteger(count) && count >= 1 && count <= 64);
      assert(count <= blockCount - lba);
      reads += 1;
      return Uint8Array.from(fixture.subarray(
        lba * blockSize,
        (lba + count) * blockSize,
      ));
    },
  };
  const player = await createBlurayPlayer({
    moduleFactory: createGeneratedModule,
    device,
    readEpoch: 1n,
  });

  try {
    const opened = player.open(1);
    assert.equal(opened.titleCount, 1);
    assert.equal(opened.currentTitle, 1);
    assert(opened.durationMilliseconds >= 900 && opened.durationMilliseconds <= 1100);
    assert.equal(opened.seekable, true);
    assert.deepEqual(opened.videoDecoderConfig, {
      codec: "avc1.640029",
      codedWidth: 1920,
      codedHeight: 1080,
    });
    assert.deepEqual(opened.videoStreamMetadata, {
      videoCodec: "h264",
      profileSpace: 0,
      tierFlag: 0,
      profileIDC: 100,
      compatibilityByte: 0,
      compatibilityFlags: 0,
      constraintIndicatorFlags: "000000000000",
      levelIDC: 41,
      codedWidth: 1920,
      codedHeight: 1080,
      pixelFormat: "yuv420p",
      chroma: "4:2:0",
      bitDepth: 8,
      dynamicRangeType: 0,
      colorSpace: 0,
      crFlag: false,
      hdrPlusFlag: false,
      scanMode: "progressive",
      displayAspectRatio: { numerator: 16, denominator: 9 },
      fieldOrder: "progressive",
      frameRateNumerator: 24,
      frameRateDenominator: 1,
      avgFrameRateNumerator: 24,
      avgFrameRateDenominator: 1,
      realFrameRateNumerator: 24,
      realFrameRateDenominator: 1,
    });
    assert(player.memoryBytes() >= 16 * 1024 * 1024);
    assert(player.memoryBytes() <= 192 * 1024 * 1024);

    let videos = 0;
    let audios = 0;
    let reachedEOF = false;
    for (let iteration = 0; iteration < 4096; iteration += 1) {
      const output = player.pump(8);
      if (output.kind === "yield") continue;
      if (output.kind === "video-chunk") {
        videos += 1;
        assert(output.data instanceof Uint8Array && output.data.byteLength > 0);
        assert.equal(output.timeBase.numerator, 1);
        assert.equal(output.timeBase.denominator, 90000);
        output.data.fill(0);
        continue;
      }
      if (output.kind === "audio") {
        audios += 1;
        assert.equal(output.channels, 6);
        assert.equal(output.sampleRate, 48000);
        assert.equal(output.channelLayoutMask, 0x60fn);
        assert.equal(output.format, "f32-planar");
        assert.equal(output.samples, 1536);
        assert.equal(output.planes.length, 6);
        for (const plane of output.planes) {
          assert(plane instanceof Float32Array);
          assert.equal(plane.length, 1536);
          plane.fill(0);
        }
        continue;
      }
      assert.equal(output.kind, "eof");
      reachedEOF = true;
      break;
    }
    assert.equal(reachedEOF, true);
    assert.equal(videos, 24);
    assert.equal(audios, 32);
    assert(reads > 0);
  } finally {
    player.close();
  }
});

test("shipped Blu-ray module emits bounded UHD Main10 HEVC for WebCodecs", async () => {
  const fixture = await readFile(new URL(
    "../../../build/wasm/fixtures/bluray-player-uhd-hevc.iso",
    import.meta.url,
  ));
  assert.equal(fixture.byteLength % blockSize, 0);
  const blockCount = fixture.byteLength / blockSize;
  let reads = 0;
  const device = {
    active: true,
    readBlocks(lba, count, epoch) {
      assert.equal(epoch, 2n);
      assert(Number.isInteger(lba) && lba >= 0 && lba < blockCount);
      assert(Number.isInteger(count) && count >= 1 && count <= 64);
      assert(count <= blockCount - lba);
      reads += 1;
      return Uint8Array.from(fixture.subarray(
        lba * blockSize,
        (lba + count) * blockSize,
      ));
    },
  };
  const player = await createBlurayPlayer({
    moduleFactory: createGeneratedModule,
    device,
    readEpoch: 2n,
  });

  try {
    const opened = player.open(1);
    assert.deepEqual(opened.videoDecoderConfig, {
      codec: "hev1.2.4.H153.90",
      codedWidth: 3840,
      codedHeight: 2160,
    });
    assert.deepEqual(opened.videoStreamMetadata, {
      videoCodec: "hevc",
      profileSpace: 0,
      tierFlag: 1,
      profileIDC: 2,
      compatibilityByte: 0,
      compatibilityFlags: 4,
      constraintIndicatorFlags: "900000000000",
      levelIDC: 153,
      codedWidth: 3840,
      codedHeight: 2160,
      pixelFormat: "yuv420p10le",
      chroma: "4:2:0",
      bitDepth: 10,
      scanMode: "progressive",
      displayAspectRatio: { numerator: 16, denominator: 9 },
      fieldOrder: "progressive",
      dynamicRangeType: 0,
      colorSpace: 0,
      crFlag: false,
      hdrPlusFlag: false,
      frameRateNumerator: 24,
      frameRateDenominator: 1,
      avgFrameRateNumerator: 24,
      avgFrameRateDenominator: 1,
      realFrameRateNumerator: 24,
      realFrameRateDenominator: 1,
    });

    let videos = 0;
    let audios = 0;
    let untimestampedVideos = 0;
    let reachedEOF = false;
    for (let iteration = 0; iteration < 4096; iteration += 1) {
      const output = player.pump(8);
      if (output.kind === "yield") continue;
      if (output.kind === "video-chunk") {
        videos += 1;
        if (output.pts === -(1n << 63n)) untimestampedVideos += 1;
        assert(output.data instanceof Uint8Array && output.data.byteLength > 0);
        output.data.fill(0);
        continue;
      }
      if (output.kind === "audio") {
        audios += 1;
        for (const plane of output.planes) plane.fill(0);
        continue;
      }
      assert.equal(output.kind, "eof");
      reachedEOF = true;
      break;
    }
    assert.equal(reachedEOF, true);
    assert.equal(videos, 24);
    assert.equal(untimestampedVideos, 1);
    assert.equal(audios, 32);
    assert(reads > 0);
  } finally {
    player.close();
  }
});

for (const [rate, accepted] of [[0, true], [3, false], [5, false]]) {
  test(`shipped HEVC module ${accepted ? "recovers missing" : "rejects contradictory"} playlist rate ${rate}`, async () => {
    const fixture = await readFile(new URL(
      "../../../build/wasm/fixtures/bluray-player-uhd-hevc.iso", import.meta.url,
    ));
    let changed = 0;
    for (const signature of ["MPLS0300", "HDMV0300"]) {
      for (let start = fixture.indexOf(signature); start >= 0;
           start = fixture.indexOf(signature, start + signature.length)) {
        const descriptor = fixture.subarray(start, start + blockSize);
        const offset = descriptor.indexOf(Buffer.from([0x24, 0x82]));
        assert(offset >= 0, "fixture metadata must contain the HEVC 2160p/24 descriptor");
        descriptor[offset + 1] = 0x80 | rate;
        changed += 1;
      }
    }
    assert.equal(changed, 4, "both playlist and clip metadata copies must be changed");
    const player = await createBlurayPlayer({
      moduleFactory: createGeneratedModule,
      device: {
        active: true,
        readBlocks(lba, count) {
          assert(lba >= 0 && count > 0 && (lba + count) * blockSize <= fixture.length);
          return Uint8Array.from(fixture.subarray(lba * blockSize, (lba + count) * blockSize));
        },
      },
      readEpoch: 1n,
    });
    try {
      if (accepted) {
        const opened = player.open(1);
        assert.equal(opened.videoStreamMetadata.frameRateNumerator, 24);
        assert.equal(opened.videoStreamMetadata.frameRateDenominator, 1);
        assert.equal(opened.videoStreamMetadata.bitDepth, 10);
        let videos = 0;
        for (let iteration = 0; iteration < 4096; iteration += 1) {
          const output = player.pump(8);
          if (output.kind === "eof") break;
          if (output.kind === "video-chunk") { videos += 1; output.data.fill(0); }
          if (output.kind === "audio") for (const plane of output.planes) plane.fill(0);
        }
        assert.equal(videos, 24);
      } else {
        assert.throws(() => player.open(1), {
          name: "BlurayPlayerError",
          code: rate === 3 ? "unsupported_stream" : "bluray_unsupported_codec",
        });
      }
    } finally {
      player.close();
    }
  });
}
