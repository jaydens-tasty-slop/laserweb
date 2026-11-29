import assert from "node:assert/strict";
import test from "node:test";

import {
  BlurayScanMode,
  blurayDisplayGeometry,
  blurayVideoFrameSurfaceBounds,
  conventionalBlurayDisplayGeometry,
  conventionalBlurayVideoFrameSurfaceBounds,
  conventionalBlurayVideoModes,
  isBlurayDisplayAspect,
  isConventionalBlurayDisplayAspect,
  isEquivalentBlurayRate,
  matchBlurayVideoMode,
  isConventionalBlurayVideoFrameSurface,
  matchConventionalBlurayVideoMode,
  maximumBlurayVideoFramePadding,
  supportedBlurayVideoModes,
  ultraHdBlurayVideoModes,
} from "../web/bluray-video-mode.js";

test("conventional 2D BDMV matrix has the five specified rasters and 14 modes", () => {
  assert.equal(Object.isFrozen(conventionalBlurayVideoModes), true);
  assert.equal(conventionalBlurayVideoModes.length, 14);
  assert.deepEqual(
    [...new Set(conventionalBlurayVideoModes.map(mode =>
      `${mode.rasterWidth}x${mode.rasterHeight}`))].sort(),
    ["1280x720", "1440x1080", "1920x1080", "720x480", "720x576"],
  );
  for (const mode of conventionalBlurayVideoModes) {
    assert.equal(Object.isFrozen(mode), true);
    assert.equal(Object.isFrozen(mode.videoCodecs), true);
    assert.equal(Object.isFrozen(mode.displayAspectRatios), true);
    assert.equal(mode.fieldRateNumerator,
      mode.frameRateNumerator * (mode.scanMode === BlurayScanMode.interlaced ? 2 : 1));
    assert.equal(mode.fieldRateDenominator, mode.frameRateDenominator);
    assert.equal(matchConventionalBlurayVideoMode({
      rasterWidth: mode.rasterWidth,
      rasterHeight: mode.rasterHeight,
      scanMode: mode.scanMode,
      frameRateNumerator: mode.frameRateNumerator,
      frameRateDenominator: mode.frameRateDenominator,
      videoCodec: "h264",
    }), mode);
  }
});

test("mode matching compares exact rational cadence and codec constraints", () => {
  const equivalent = matchConventionalBlurayVideoMode({
    rasterWidth: 1920,
    rasterHeight: 1080,
    scanMode: "progressive",
    frameRateNumerator: 48000,
    frameRateDenominator: 2002,
    videoCodec: "h264",
  });
  assert.equal(equivalent?.frameRateNumerator, 24000);
  assert.equal(equivalent?.frameRateDenominator, 1001);
  assert.equal(isEquivalentBlurayRate(48000, 2002, 24000, 1001), true);
  assert.equal(isEquivalentBlurayRate(24, 1, 24000, 1001), false);

  assert.notEqual(matchConventionalBlurayVideoMode({
    rasterWidth: 1440, rasterHeight: 1080, scanMode: "progressive",
    frameRateNumerator: 24, frameRateDenominator: 1, videoCodec: "vc1",
  }), null);
  assert.equal(matchConventionalBlurayVideoMode({
    rasterWidth: 1440, rasterHeight: 1080, scanMode: "progressive",
    frameRateNumerator: 24, frameRateDenominator: 1, videoCodec: "mpeg2video",
  }), null, "1440-wide modes are AVC/VC-1 only");
});

test("Ultra HD matrix exposes all six exact rates at both legal HEVC rasters", () => {
  assert.equal(Object.isFrozen(ultraHdBlurayVideoModes), true);
  assert.equal(ultraHdBlurayVideoModes.length, 12);
  assert.equal(supportedBlurayVideoModes.length,
    conventionalBlurayVideoModes.length + ultraHdBlurayVideoModes.length);
  assert.deepEqual(
    ultraHdBlurayVideoModes.map(mode =>
      `${mode.frameRateNumerator}/${mode.frameRateDenominator}`),
    [
      "60/1", "60000/1001", "50/1", "25/1", "24000/1001", "24/1",
      "60/1", "60000/1001", "50/1", "25/1", "24000/1001", "24/1",
    ],
  );
  for (const mode of ultraHdBlurayVideoModes) {
    assert.equal([[3840, 2160], [1920, 1080]].some(
      ([width, height]) => mode.rasterWidth === width && mode.rasterHeight === height,
    ), true);
    assert.equal(mode.scanMode, BlurayScanMode.progressive);
    assert.deepEqual(mode.videoCodecs, ["hevc"]);
    assert.equal(matchBlurayVideoMode({
      rasterWidth: mode.rasterWidth,
      rasterHeight: mode.rasterHeight,
      scanMode: mode.scanMode,
      frameRateNumerator: mode.frameRateNumerator,
      frameRateDenominator: mode.frameRateDenominator,
      videoCodec: "hevc",
    }), mode);
    assert.equal(matchConventionalBlurayVideoMode({
      ...mode,
      videoCodec: "hevc",
    }), null);
  }
});

test("Ultra HD geometry remains square-pixel 16:9 with bounded decoder padding", () => {
  assert.equal(isConventionalBlurayDisplayAspect(3840, 2160, 16, 9), false);
  assert.equal(isBlurayDisplayAspect(3840, 2160, 16, 9), true);
  assert.deepEqual(blurayDisplayGeometry(3840, 2160, 16, 9), {
    displayWidth: 3840,
    displayHeight: 2160,
    sampleAspectRatio: { numerator: 1, denominator: 1 },
  });
  assert.deepEqual(blurayVideoFrameSurfaceBounds(3840, 2160, "hevc"), {
    minimumWidth: 3840,
    minimumHeight: 2160,
    maximumWidth: 3856,
    maximumHeight: 2176,
  });
  assert.equal(blurayVideoFrameSurfaceBounds(3840, 2160, "h264"), null);
  assert.deepEqual(blurayVideoFrameSurfaceBounds(1920, 1080, "hevc"), {
    minimumWidth: 1920,
    minimumHeight: 1080,
    maximumWidth: 1936,
    maximumHeight: 1096,
  });
});

test("matrix rejects plausible but non-BDMV combinations and malformed input", () => {
  for (const value of [
    { rasterWidth: 1920, rasterHeight: 1080, scanMode: "progressive",
      frameRateNumerator: 25, frameRateDenominator: 1 },
    { rasterWidth: 1920, rasterHeight: 1080, scanMode: "interlaced",
      frameRateNumerator: 24, frameRateDenominator: 1 },
    { rasterWidth: 1280, rasterHeight: 720, scanMode: "interlaced",
      frameRateNumerator: 30000, frameRateDenominator: 1001 },
    { rasterWidth: 720, rasterHeight: 480, scanMode: "progressive",
      frameRateNumerator: 60000, frameRateDenominator: 1001 },
    { rasterWidth: 720, rasterHeight: 576, scanMode: "interlaced",
      frameRateNumerator: 30000, frameRateDenominator: 1001 },
    { rasterWidth: 3840, rasterHeight: 2160, scanMode: "progressive",
      frameRateNumerator: 24, frameRateDenominator: 1 },
    null,
    {},
    { rasterWidth: 1920, rasterHeight: 1080, scanMode: "progressive",
      frameRateNumerator: true, frameRateDenominator: 1 },
  ]) {
    assert.equal(matchConventionalBlurayVideoMode(value), null);
  }
  assert.equal(isEquivalentBlurayRate(24, 0, 24, 1), false);
  assert.equal(isEquivalentBlurayRate(24, 1, 24, 0), false);
});

test("matrix preserves anamorphic and SD display-aspect requirements", () => {
  const anamorphic = conventionalBlurayVideoModes.find(mode =>
    mode.rasterWidth === 1440 && mode.scanMode === BlurayScanMode.progressive);
  assert.deepEqual(anamorphic.displayAspectRatios, [{ numerator: 16, denominator: 9 }]);

  const ntsc = conventionalBlurayVideoModes.find(mode => mode.rasterHeight === 480);
  assert.deepEqual(ntsc.displayAspectRatios, [
    { numerator: 4, denominator: 3 }, { numerator: 16, denominator: 9 },
  ]);
  assert.equal(isConventionalBlurayDisplayAspect(1440, 1080, 16, 9), true);
  assert.equal(isConventionalBlurayDisplayAspect(1440, 1080, 4, 3), false);
  assert.equal(isConventionalBlurayDisplayAspect(720, 480, 8, 6), true);
  assert.equal(isConventionalBlurayDisplayAspect(720, 576, 32, 18), true);
  assert.equal(isConventionalBlurayDisplayAspect(1280, 720, 2, 1), false);
  assert.equal(isConventionalBlurayDisplayAspect(3840, 2160, 16, 9), false);
});

test("display geometry preserves exact anamorphic and SD sample aspect ratios", () => {
  assert.deepEqual(conventionalBlurayDisplayGeometry(1920, 1080, 16, 9), {
    displayWidth: 1920,
    displayHeight: 1080,
    sampleAspectRatio: { numerator: 1, denominator: 1 },
  });
  assert.deepEqual(conventionalBlurayDisplayGeometry(1440, 1080, 16, 9), {
    displayWidth: 1920,
    displayHeight: 1080,
    sampleAspectRatio: { numerator: 4, denominator: 3 },
  });
  assert.deepEqual(conventionalBlurayDisplayGeometry(720, 480, 16, 9), {
    displayWidth: 720,
    displayHeight: 405,
    sampleAspectRatio: { numerator: 32, denominator: 27 },
  });
  assert.deepEqual(conventionalBlurayDisplayGeometry(720, 480, 4, 3), {
    displayWidth: 640,
    displayHeight: 480,
    sampleAspectRatio: { numerator: 8, denominator: 9 },
  });
  assert.deepEqual(conventionalBlurayDisplayGeometry(720, 576, 16, 9), {
    displayWidth: 1024,
    displayHeight: 576,
    sampleAspectRatio: { numerator: 64, denominator: 45 },
  });
  assert.equal(conventionalBlurayDisplayGeometry(1280, 720, 4, 3), null);
});

test("VideoFrame coded-surface bounds allow only small opaque padding around legal rasters", () => {
  assert.equal(maximumBlurayVideoFramePadding, 16);
  assert.deepEqual(conventionalBlurayVideoFrameSurfaceBounds(1920, 1080), {
    minimumWidth: 1920, minimumHeight: 1080, maximumWidth: 1936, maximumHeight: 1096,
  });
  assert.deepEqual(conventionalBlurayVideoFrameSurfaceBounds(1440, 1080), {
    minimumWidth: 1440, minimumHeight: 1080, maximumWidth: 1456, maximumHeight: 1096,
  });
  assert.deepEqual(conventionalBlurayVideoFrameSurfaceBounds(1280, 720), {
    minimumWidth: 1280, minimumHeight: 720, maximumWidth: 1296, maximumHeight: 736,
  });
  assert.deepEqual(conventionalBlurayVideoFrameSurfaceBounds(720, 480), {
    minimumWidth: 720, minimumHeight: 480, maximumWidth: 736, maximumHeight: 496,
  });
  assert.deepEqual(conventionalBlurayVideoFrameSurfaceBounds(720, 576), {
    minimumWidth: 720, minimumHeight: 576, maximumWidth: 736, maximumHeight: 592,
  });
  assert.equal(conventionalBlurayVideoFrameSurfaceBounds(1918, 1080), null);
  assert.equal(conventionalBlurayVideoFrameSurfaceBounds(3840, 2160), null);
  assert.equal(isConventionalBlurayVideoFrameSurface(1920, 1080, 1920, 1090), true);
  assert.equal(isConventionalBlurayVideoFrameSurface(1920, 1080, 1920, 1097), false);
  assert.equal(isConventionalBlurayVideoFrameSurface(1920, 1080, 1919, 1080), false);
});
