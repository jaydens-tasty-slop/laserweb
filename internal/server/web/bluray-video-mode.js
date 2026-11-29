"use strict";

// Conventional two-dimensional BD-ROM primary-video modes. Stereoscopic 3D
// and the broader recordable-BDAV mode set are deliberately outside this
// table. Ultra HD Blu-ray modes are kept in a sibling table below so the
// already-qualified AVC/VC-1/MPEG-2 contract does not silently broaden.
export const BlurayScanMode = Object.freeze({
  progressive: "progressive",
  interlaced: "interlaced",
});

const allCodecs = Object.freeze(["h264", "vc1", "mpeg2video", "mpeg1video"]);
const anamorphicCodecs = Object.freeze(["h264", "vc1"]);
const hevcOnly = Object.freeze(["hevc"]);
const widescreen = Object.freeze([Object.freeze({ numerator: 16, denominator: 9 })]);
const standardDefinitionAspects = Object.freeze([
  Object.freeze({ numerator: 4, denominator: 3 }),
  Object.freeze({ numerator: 16, denominator: 9 }),
]);

function mode(
  rasterWidth,
  rasterHeight,
  scanMode,
  frameRateNumerator,
  frameRateDenominator,
  { videoCodecs = allCodecs, displayAspectRatios = widescreen } = {},
) {
  return Object.freeze({
    rasterWidth,
    rasterHeight,
    scanMode,
    frameRateNumerator,
    frameRateDenominator,
    // BDA writes interlaced modes using field rate (59.94-i/50-i), while
    // FFmpeg reports decoded-frame rate (29.97/25). Preserve both explicitly.
    fieldRateNumerator: scanMode === BlurayScanMode.interlaced
      ? frameRateNumerator * 2 : frameRateNumerator,
    fieldRateDenominator: frameRateDenominator,
    videoCodecs,
    displayAspectRatios,
  });
}

export const conventionalBlurayVideoModes = Object.freeze([
  mode(1920, 1080, BlurayScanMode.interlaced, 30000, 1001),
  mode(1920, 1080, BlurayScanMode.interlaced, 25, 1),
  mode(1920, 1080, BlurayScanMode.progressive, 24000, 1001),
  mode(1920, 1080, BlurayScanMode.progressive, 24, 1),
  mode(1440, 1080, BlurayScanMode.interlaced, 30000, 1001, {
    videoCodecs: anamorphicCodecs,
  }),
  mode(1440, 1080, BlurayScanMode.interlaced, 25, 1, {
    videoCodecs: anamorphicCodecs,
  }),
  mode(1440, 1080, BlurayScanMode.progressive, 24000, 1001, {
    videoCodecs: anamorphicCodecs,
  }),
  mode(1440, 1080, BlurayScanMode.progressive, 24, 1, {
    videoCodecs: anamorphicCodecs,
  }),
  mode(1280, 720, BlurayScanMode.progressive, 60000, 1001),
  mode(1280, 720, BlurayScanMode.progressive, 50, 1),
  mode(1280, 720, BlurayScanMode.progressive, 24000, 1001),
  mode(1280, 720, BlurayScanMode.progressive, 24, 1),
  mode(720, 480, BlurayScanMode.interlaced, 30000, 1001, {
    displayAspectRatios: standardDefinitionAspects,
  }),
  mode(720, 576, BlurayScanMode.interlaced, 25, 1, {
    displayAspectRatios: standardDefinitionAspects,
  }),
]);

// Ultra HD Blu-ray primary video is progressive HEVC at either 1920x1080 or
// 3840x2160. BDMV's rate-code ABI aliases exact 60 and 60000/1001, so retain
// both rational cadences here and disambiguate them from the elementary
// stream metadata.
export const ultraHdBlurayVideoModes = Object.freeze([
  mode(3840, 2160, BlurayScanMode.progressive, 60, 1, { videoCodecs: hevcOnly }),
  mode(3840, 2160, BlurayScanMode.progressive, 60000, 1001, { videoCodecs: hevcOnly }),
  mode(3840, 2160, BlurayScanMode.progressive, 50, 1, { videoCodecs: hevcOnly }),
  mode(3840, 2160, BlurayScanMode.progressive, 25, 1, { videoCodecs: hevcOnly }),
  mode(3840, 2160, BlurayScanMode.progressive, 24000, 1001, { videoCodecs: hevcOnly }),
  mode(3840, 2160, BlurayScanMode.progressive, 24, 1, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 60, 1, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 60000, 1001, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 50, 1, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 25, 1, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 24000, 1001, { videoCodecs: hevcOnly }),
  mode(1920, 1080, BlurayScanMode.progressive, 24, 1, { videoCodecs: hevcOnly }),
]);

export const supportedBlurayVideoModes = Object.freeze([
  ...conventionalBlurayVideoModes,
  ...ultraHdBlurayVideoModes,
]);

// WebCodecs may expose a decoder resource whose coded dimensions include
// implementation padding unrelated to the AVC macroblock grid. Keep that
// opaque allowance small; the visible rectangle must still equal the mode's
// exact raster dimensions at the Worker boundary.
export const maximumBlurayVideoFramePadding = 16;

function positiveBoundedInteger(value) {
  return Number.isInteger(value) && value >= 1 && value <= 0x7fffffff;
}

export function isEquivalentBlurayRate(
  leftNumerator,
  leftDenominator,
  rightNumerator,
  rightDenominator,
) {
  if (![leftNumerator, leftDenominator, rightNumerator, rightDenominator]
    .every(positiveBoundedInteger)) return false;
  return BigInt(leftNumerator) * BigInt(rightDenominator) ===
    BigInt(rightNumerator) * BigInt(leftDenominator);
}

export function matchConventionalBlurayVideoMode(value) {
  return matchVideoMode(conventionalBlurayVideoModes, value);
}

export function matchBlurayVideoMode(value) {
  return matchVideoMode(supportedBlurayVideoModes, value);
}

function matchVideoMode(candidates, value) {
  if (value === null || typeof value !== "object" ||
      !positiveBoundedInteger(value.rasterWidth) ||
      !positiveBoundedInteger(value.rasterHeight) ||
      !Object.values(BlurayScanMode).includes(value.scanMode) ||
      !positiveBoundedInteger(value.frameRateNumerator) ||
      !positiveBoundedInteger(value.frameRateDenominator) ||
      (value.videoCodec !== undefined && typeof value.videoCodec !== "string")) {
    return null;
  }
  return candidates.find(candidate =>
    candidate.rasterWidth === value.rasterWidth &&
    candidate.rasterHeight === value.rasterHeight &&
    candidate.scanMode === value.scanMode &&
    (value.videoCodec === undefined || candidate.videoCodecs.includes(value.videoCodec)) &&
    isEquivalentBlurayRate(
      candidate.frameRateNumerator,
      candidate.frameRateDenominator,
      value.frameRateNumerator,
      value.frameRateDenominator,
    )) ?? null;
}

export function conventionalBlurayVideoFrameSurfaceBounds(rasterWidth, rasterHeight) {
  if (!conventionalBlurayVideoModes.some(candidate =>
    candidate.rasterWidth === rasterWidth && candidate.rasterHeight === rasterHeight &&
    candidate.videoCodecs.includes("h264"))) return null;
  return Object.freeze({
    minimumWidth: rasterWidth,
    minimumHeight: rasterHeight,
    maximumWidth: rasterWidth + maximumBlurayVideoFramePadding,
    maximumHeight: rasterHeight + maximumBlurayVideoFramePadding,
  });
}

export function blurayVideoFrameSurfaceBounds(rasterWidth, rasterHeight, videoCodec) {
  if (typeof videoCodec !== "string" || !supportedBlurayVideoModes.some(candidate =>
    candidate.rasterWidth === rasterWidth && candidate.rasterHeight === rasterHeight &&
    candidate.videoCodecs.includes(videoCodec))) return null;
  return Object.freeze({
    minimumWidth: rasterWidth,
    minimumHeight: rasterHeight,
    maximumWidth: rasterWidth + maximumBlurayVideoFramePadding,
    maximumHeight: rasterHeight + maximumBlurayVideoFramePadding,
  });
}

export function isConventionalBlurayDisplayAspect(
  rasterWidth,
  rasterHeight,
  numerator,
  denominator,
) {
  if (!positiveBoundedInteger(rasterWidth) || !positiveBoundedInteger(rasterHeight) ||
      !positiveBoundedInteger(numerator) || !positiveBoundedInteger(denominator)) return false;
  const raster = conventionalBlurayVideoModes.find(candidate =>
    candidate.rasterWidth === rasterWidth && candidate.rasterHeight === rasterHeight);
  return raster?.displayAspectRatios.some(candidate => isEquivalentBlurayRate(
    candidate.numerator,
    candidate.denominator,
    numerator,
    denominator,
  )) === true;
}

export function isBlurayDisplayAspect(
  rasterWidth,
  rasterHeight,
  numerator,
  denominator,
) {
  if (!positiveBoundedInteger(rasterWidth) || !positiveBoundedInteger(rasterHeight) ||
      !positiveBoundedInteger(numerator) || !positiveBoundedInteger(denominator)) return false;
  const raster = supportedBlurayVideoModes.find(candidate =>
    candidate.rasterWidth === rasterWidth && candidate.rasterHeight === rasterHeight);
  return raster?.displayAspectRatios.some(candidate => isEquivalentBlurayRate(
    candidate.numerator,
    candidate.denominator,
    numerator,
    denominator,
  )) === true;
}

function greatestCommonDivisor(left, right) {
  while (right !== 0) [left, right] = [right, left % right];
  return left;
}

// Resolve the descriptor's display aspect into exact, integer VideoFrame
// geometry. Prefer preserving raster height; the sole conventional case that
// cannot do so exactly (720x480 16:9) preserves width as 720x405. The returned
// sample aspect ratio remains authoritative and exact in every case.
export function conventionalBlurayDisplayGeometry(
  rasterWidth,
  rasterHeight,
  displayAspectNumerator,
  displayAspectDenominator,
) {
  if (!isConventionalBlurayDisplayAspect(
    rasterWidth,
    rasterHeight,
    displayAspectNumerator,
    displayAspectDenominator,
  )) return null;
  const sampleNumerator = displayAspectNumerator * rasterHeight;
  const sampleDenominator = displayAspectDenominator * rasterWidth;
  const sampleDivisor = greatestCommonDivisor(sampleNumerator, sampleDenominator);
  const scaledWidth = rasterHeight * displayAspectNumerator;
  let displayWidth;
  let displayHeight;
  if (scaledWidth % displayAspectDenominator === 0) {
    displayWidth = scaledWidth / displayAspectDenominator;
    displayHeight = rasterHeight;
  } else {
    const scaledHeight = rasterWidth * displayAspectDenominator;
    if (scaledHeight % displayAspectNumerator !== 0) return null;
    displayWidth = rasterWidth;
    displayHeight = scaledHeight / displayAspectNumerator;
  }
  return Object.freeze({
    displayWidth,
    displayHeight,
    sampleAspectRatio: Object.freeze({
      numerator: sampleNumerator / sampleDivisor,
      denominator: sampleDenominator / sampleDivisor,
    }),
  });
}

export function blurayDisplayGeometry(
  rasterWidth,
  rasterHeight,
  displayAspectNumerator,
  displayAspectDenominator,
) {
  if (!isBlurayDisplayAspect(
    rasterWidth,
    rasterHeight,
    displayAspectNumerator,
    displayAspectDenominator,
  )) return null;
  return displayGeometry(
    rasterWidth,
    rasterHeight,
    displayAspectNumerator,
    displayAspectDenominator,
  );
}

function displayGeometry(
  rasterWidth,
  rasterHeight,
  displayAspectNumerator,
  displayAspectDenominator,
) {
  const sampleNumerator = displayAspectNumerator * rasterHeight;
  const sampleDenominator = displayAspectDenominator * rasterWidth;
  const sampleDivisor = greatestCommonDivisor(sampleNumerator, sampleDenominator);
  const scaledWidth = rasterHeight * displayAspectNumerator;
  let displayWidth;
  let displayHeight;
  if (scaledWidth % displayAspectDenominator === 0) {
    displayWidth = scaledWidth / displayAspectDenominator;
    displayHeight = rasterHeight;
  } else {
    const scaledHeight = rasterWidth * displayAspectDenominator;
    if (scaledHeight % displayAspectNumerator !== 0) return null;
    displayWidth = rasterWidth;
    displayHeight = scaledHeight / displayAspectNumerator;
  }
  return Object.freeze({
    displayWidth,
    displayHeight,
    sampleAspectRatio: Object.freeze({
      numerator: sampleNumerator / sampleDivisor,
      denominator: sampleDenominator / sampleDivisor,
    }),
  });
}

export function isConventionalBlurayVideoFrameSurface(
  rasterWidth,
  rasterHeight,
  codedWidth,
  codedHeight,
) {
  const bounds = conventionalBlurayVideoFrameSurfaceBounds(rasterWidth, rasterHeight);
  return bounds !== null && Number.isInteger(codedWidth) && Number.isInteger(codedHeight) &&
    codedWidth >= bounds.minimumWidth && codedWidth <= bounds.maximumWidth &&
    codedHeight >= bounds.minimumHeight && codedHeight <= bounds.maximumHeight;
}
