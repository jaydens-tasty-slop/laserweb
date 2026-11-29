import assert from "node:assert/strict";
import test from "node:test";

import {
  createFFmpegH264Decoder,
  FFmpegH264DecoderError,
  FFmpegH264DecoderErrorCode,
} from "../web/ffmpeg-h264-decoder.js";
import { conventionalBlurayVideoModes } from "../web/bluray-video-mode.js";
import { createFakeFFmpegH264DecoderModuleFactory } from
  "./fake_ffmpeg_h264_decoder_module.mjs";

const progressive1080 = Object.freeze({
  codedWidth: 1920,
  codedHeight: 1080,
  pixelFormat: "yuv420p",
  chroma: "4:2:0",
  bitDepth: 8,
  scanMode: "progressive",
  fieldOrder: "progressive",
  frameRateNumerator: 24,
  frameRateDenominator: 1,
  avgFrameRateNumerator: 24,
  avgFrameRateDenominator: 1,
  realFrameRateNumerator: 24,
  realFrameRateDenominator: 1,
  displayAspectRatio: Object.freeze({ numerator: 16, denominator: 9 }),
});

function accessUnit(pts, keyFrame = false) {
  return {
    data: Uint8Array.from([0, 0, 0, 1, keyFrame ? 0x65 : 0x41, Number(pts) + 1]),
    keyFrame,
    pts,
    dts: pts,
    duration: 1n,
    timeBase: Object.freeze({ numerator: 1, denominator: 24 }),
  };
}

function expectCode(code) {
  return error => error instanceof FFmpegH264DecoderError && error.code === code;
}

test("fallback validates arguments, exact BDMV modes, aspect, module, and heap", async () => {
  await assert.rejects(
    createFFmpegH264Decoder(null),
    expectCode(FFmpegH264DecoderErrorCode.invalidArgument),
  );
  for (const videoStreamMetadata of [
    { ...progressive1080, codedWidth: 3840, codedHeight: 2160 },
    { ...progressive1080, avgFrameRateNumerator: 60 },
    { ...progressive1080, displayAspectRatio: { numerator: 4, denominator: 3 } },
    { ...progressive1080, bitDepth: 10 },
  ]) {
    await assert.rejects(createFFmpegH264Decoder({
      moduleFactory: createFakeFFmpegH264DecoderModuleFactory(),
      videoStreamMetadata,
    }), expectCode(FFmpegH264DecoderErrorCode.invalidArgument));
  }
  await assert.rejects(createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory({ rejectLoad: true }),
    videoStreamMetadata: progressive1080,
  }), expectCode(FFmpegH264DecoderErrorCode.moduleLoad));
  await assert.rejects(createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory({
      omitExport: "_laserweb_ffmpeg_h264_decoder_receive",
    }),
    videoStreamMetadata: progressive1080,
  }), expectCode(FFmpegH264DecoderErrorCode.moduleContract));
  await assert.rejects(createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory({
      heapBytes: 193 * 1024 * 1024,
    }),
    videoStreamMetadata: progressive1080,
  }), expectCode(FFmpegH264DecoderErrorCode.moduleContract));
});

test("fallback opens every conventional H.264 BDMV resolution and cadence", async () => {
  let opened = 0;
  for (const mode of conventionalBlurayVideoModes) {
    if (!mode.videoCodecs.includes("h264")) continue;
    for (const displayAspectRatio of mode.displayAspectRatios) {
      const diagnosticNumerator = mode.scanMode === "interlaced"
        ? mode.fieldRateNumerator : mode.frameRateNumerator;
      const decoder = await createFFmpegH264Decoder({
        moduleFactory: createFakeFFmpegH264DecoderModuleFactory(),
        videoStreamMetadata: {
          ...progressive1080,
          codedWidth: mode.rasterWidth,
          codedHeight: mode.rasterHeight,
          scanMode: mode.scanMode,
          fieldOrder: "unknown",
          frameRateNumerator: mode.frameRateNumerator,
          frameRateDenominator: mode.frameRateDenominator,
          avgFrameRateNumerator: diagnosticNumerator,
          avgFrameRateDenominator: mode.frameRateDenominator,
          realFrameRateNumerator: mode.frameRateNumerator,
          realFrameRateDenominator: mode.frameRateDenominator,
          displayAspectRatio,
        },
      });
      decoder.close();
      opened += 1;
    }
  }
  assert.equal(opened, 16);
});

test("fallback preserves timing and returns tightly packed presentation-ordered I420", async () => {
  const decoder = await createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory(),
    videoStreamMetadata: progressive1080,
  });
  assert.equal(decoder.memoryBytes(), 16 * 1024 * 1024);
  const units = [accessUnit(0n, true), accessUnit(2n), accessUnit(1n)];
  for (const unit of units) {
    assert.deepEqual(decoder.decode(unit), []);
    assert(unit.data.every(value => value === 0));
  }
  const frames = decoder.flush();
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map(frame => frame.timestamp), [0, 41_666, 83_333]);
  assert.deepEqual(frames.map(frame => frame.duration), [41_666, 41_666, 41_666]);
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.format, "I420");
    assert.equal(frame.codedWidth, 1920);
    assert.equal(frame.codedHeight, 1080);
    assert.deepEqual(frame.visibleRect, { x: 0, y: 0, width: 1920, height: 1080 });
    assert.equal(frame.displayWidth, 1920);
    assert.equal(frame.displayHeight, 1080);
    assert.deepEqual(frame.sampleAspectRatio, { numerator: 1, denominator: 1 });
    assert.equal(frame.data.byteLength, 1920 * 1080 * 3 / 2);
    assert.deepEqual(frame.layout, [
      { offset: 0, stride: 1920 },
      { offset: 1920 * 1080, stride: 960 },
      { offset: 1920 * 1080 + 960 * 540, stride: 960 },
    ]);
    assert.equal(frame.data[0], 16);
    assert.equal(frame.data[1920 * 1080], 128);
    assert.equal(frame.scanMode, "progressive");
    assert.equal(frame.keyFrame, index === 0);
  }
  assert.throws(() => decoder.flush(), expectCode(FFmpegH264DecoderErrorCode.state));
  decoder.close();
  decoder.close();
  assert.throws(() => decoder.memoryBytes(), expectCode(FFmpegH264DecoderErrorCode.state));
});

test("fallback propagates anamorphic HD and SD display/SAR exactly", async () => {
  const cases = [
    {
      stream: {
        ...progressive1080,
        codedWidth: 1440,
        displayAspectRatio: { numerator: 16, denominator: 9 },
      },
      sar: { numerator: 4, denominator: 3 },
      display: [1920, 1080],
    },
    {
      stream: {
        ...progressive1080,
        codedWidth: 720,
        codedHeight: 480,
        scanMode: "interlaced",
        fieldOrder: "tt",
        avgFrameRateNumerator: 60000,
        avgFrameRateDenominator: 1001,
        frameRateNumerator: 30000,
        frameRateDenominator: 1001,
        realFrameRateNumerator: 30000,
        realFrameRateDenominator: 1001,
        displayAspectRatio: { numerator: 16, denominator: 9 },
      },
      sar: { numerator: 32, denominator: 27 },
      display: [720, 405],
    },
    {
      stream: {
        ...progressive1080,
        codedWidth: 720,
        codedHeight: 576,
        scanMode: "interlaced",
        fieldOrder: "bb",
        avgFrameRateNumerator: 25,
        avgFrameRateDenominator: 1,
        frameRateNumerator: 25,
        frameRateDenominator: 1,
        realFrameRateNumerator: 25,
        realFrameRateDenominator: 1,
        displayAspectRatio: { numerator: 4, denominator: 3 },
      },
      sar: { numerator: 16, denominator: 15 },
      display: [768, 576],
      topFieldFirst: 0,
    },
  ];
  for (const { stream, sar, display, topFieldFirst } of cases) {
    const decoder = await createFFmpegH264Decoder({
      moduleFactory: createFakeFFmpegH264DecoderModuleFactory({
        sampleAspectRatio: sar,
        ...(topFieldFirst === undefined ? {} : { topFieldFirst }),
      }),
      videoStreamMetadata: stream,
    });
    decoder.decode(accessUnit(0n, true));
    const [frame] = decoder.flush();
    assert.deepEqual(frame.sampleAspectRatio, sar);
    assert.deepEqual([frame.displayWidth, frame.displayHeight], display);
    assert.equal(frame.scanMode, stream.scanMode);
    decoder.close();
  }
});

test("fallback treats decoded field flags as diagnostics, not mode authority", async () => {
  for (const [stream, interlaced, topFieldFirst] of [
    [{ ...progressive1080, fieldOrder: "unknown" }, 1, 1],
    [{ ...progressive1080, fieldOrder: "tb" }, 0, 0],
  ]) {
    const decoder = await createFFmpegH264Decoder({
      moduleFactory: createFakeFFmpegH264DecoderModuleFactory({
        interlaced,
        topFieldFirst,
      }),
      videoStreamMetadata: stream,
    });
    decoder.decode(accessUnit(0n, true));
    const [frame] = decoder.flush();
    assert.equal(frame.scanMode, "progressive");
    assert.equal(frame.interlaced, interlaced === 1);
    assert.equal(frame.topFieldFirst, topFieldFirst === 1);
    decoder.close();
  }
});

test("fallback supports reset and maps native failures without retaining AU bytes", async () => {
  const decoder = await createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory(),
    videoStreamMetadata: progressive1080,
  });
  decoder.decode(accessUnit(0n, true));
  decoder.reset();
  const replacement = accessUnit(3n, true);
  decoder.decode(replacement);
  const [frame] = decoder.flush();
  assert.equal(frame.timestamp, 125_000);
  decoder.close();

  const failing = await createFFmpegH264Decoder({
    moduleFactory: createFakeFFmpegH264DecoderModuleFactory({ failSend: 6 }),
    videoStreamMetadata: progressive1080,
  });
  const rejected = accessUnit(0n, true);
  assert.throws(
    () => failing.decode(rejected),
    expectCode(FFmpegH264DecoderErrorCode.accessUnit),
  );
  assert(rejected.data.every(value => value === 0));
  assert.throws(() => failing.reset(), expectCode(FFmpegH264DecoderErrorCode.state));
});
