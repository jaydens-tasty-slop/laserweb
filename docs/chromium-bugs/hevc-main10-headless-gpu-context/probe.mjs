import {
  describeAccessUnit,
  filterAccessUnit,
  splitAnnexBAccessUnits,
} from "./annexb.mjs";

const outputElement = document.querySelector("#result");
const validHardware = new Set(["prefer-hardware", "prefer-software", "no-preference"]);
const validStrips = new Set(["none", "aud", "sei", "aud-sei"]);
const validTimestamps = new Set(["pts", "dts", "sequential"]);
const validPaces = new Set(["burst", "one-at-a-time"]);
const validWebGL = new Set(["on", "off"]);
const avNoPTS = -(1n << 63n);

window.recoveryProbeResult = null;

function errorRecord(error, stage) {
  return { stage, name: error?.name ?? "Error", message: error?.message ?? String(error) };
}

function publish(report) {
  window.recoveryProbeResult = report;
  outputElement.textContent = JSON.stringify(report, null, 2);
  document.title = `Chromium HEVC repro: ${report.outcome}`;
  const reportEndpoint = new URLSearchParams(location.search).get("reportEndpoint");
  if (reportEndpoint !== null) {
    void fetch(reportEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
      keepalive: true,
    }).catch(() => {});
  }
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function integerParameter(parameters, name, fallback, minimum = 1) {
  const text = parameters.get(name);
  if (text === null || text === "") return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  }
  return value;
}

async function optionalManifest(sample, units) {
  try {
    const response = await fetch(`${sample}.json`, { cache: "no-store" });
    if (!response.ok) return null;
    const manifest = await response.json();
    if (!Array.isArray(manifest.accessUnits) || manifest.accessUnits.length !== units.length) {
      throw new Error("access-unit manifest does not match the sample");
    }
    for (const [index, record] of manifest.accessUnits.entries()) {
      if (record.size !== units[index].data.byteLength || record.index !== index) {
        throw new Error(`access-unit manifest mismatch at index ${index}`);
      }
    }
    return manifest;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

function timestampSeries(mode, count, manifest) {
  const frameDuration = 1_000_000n / 24n;
  if (mode === "sequential" || manifest === null) {
    return Array.from({ length: count }, (_, index) => BigInt(index) * frameDuration);
  }
  const field = mode === "pts" ? "pts" : "dts";
  const ticks = manifest.accessUnits.map(record => BigInt(record[field]));
  const present = ticks.filter(value => value !== avNoPTS);
  const base = present.reduce((minimum, value) => value < minimum ? value : minimum);
  let synthetic = present.reduce((maximum, value) => value > maximum ? value : maximum);
  return ticks.map(value => {
    let resolved = value;
    if (value === avNoPTS) {
      synthetic += 3750n;
      resolved = synthetic;
    }
    return (resolved - base) * 1_000_000n / 90_000n;
  });
}

function gpuRecord() {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl");
    const extension = gl?.getExtension("WEBGL_debug_renderer_info");
    return {
      renderer: extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null,
      vendor: extension ? gl.getParameter(extension.UNMASKED_VENDOR_WEBGL) : null,
    };
  } catch (error) {
    return { error: errorRecord(error, "webgl") };
  }
}

async function waitForQueue(decoder, asynchronousError) {
  const deadline = performance.now() + 5000;
  while (decoder.decodeQueueSize > 0 && asynchronousError() === null) {
    if (performance.now() > deadline) throw new DOMException("decode queue did not drain", "TimeoutError");
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

export async function runProbe(parameters = new URLSearchParams(location.search)) {
  const report = {
    outcome: "probe-error",
    userAgent: navigator.userAgent,
    gpu: null,
    source: null,
    sourceBytes: 0,
    sourceSHA256: null,
    sourceAccessUnits: 0,
    manifest: false,
    config: null,
    supportConfig: null,
    options: null,
    firstAccessUnit: null,
    submittedAccessUnits: [],
    outputs: 0,
    outputFrames: [],
    asynchronousError: null,
    synchronousError: null,
    flush: null,
  };
  let decoder = null;
  try {
    if (!("VideoDecoder" in globalThis) || !("EncodedVideoChunk" in globalThis)) {
      report.outcome = "unsupported";
      return report;
    }
    const sample = parameters.get("sample") || "fixtures/laserweb-exact.hevc";
    const codec = parameters.get("codec") || "hev1.2.4.H153.90";
    const hardware = parameters.get("hardware") || "prefer-hardware";
    const strip = parameters.get("strip") || "none";
    const timestamps = parameters.get("timestamps") || "pts";
    const pace = parameters.get("pace") || "burst";
    const webgl = parameters.get("webgl") || "on";
    const firstChunkType = parameters.get("firstChunkType") || "key";
    const count = integerParameter(parameters, "count", null);
    if (!validHardware.has(hardware)) throw new Error(`invalid hardware value ${hardware}`);
    if (!validStrips.has(strip)) throw new Error(`invalid strip value ${strip}`);
    if (!validTimestamps.has(timestamps)) throw new Error(`invalid timestamps value ${timestamps}`);
    if (!validPaces.has(pace)) throw new Error(`invalid pace value ${pace}`);
    if (!validWebGL.has(webgl)) throw new Error(`invalid webgl value ${webgl}`);
    if (!new Set(["key", "delta"]).has(firstChunkType)) {
      throw new Error(`invalid firstChunkType value ${firstChunkType}`);
    }
    report.source = sample;
    report.gpu = webgl === "on" ? gpuRecord() : null;
    report.options = { hardware, strip, timestamps, pace, webgl, firstChunkType, count };
    const config = {
      codec,
      codedWidth: 3840,
      codedHeight: 2160,
      hardwareAcceleration: hardware,
    };
    report.config = config;

    const response = await fetch(sample, { cache: "no-store" });
    if (!response.ok) throw new Error(`sample fetch returned HTTP ${response.status}`);
    const source = new Uint8Array(await response.arrayBuffer());
    report.sourceBytes = source.byteLength;
    report.sourceSHA256 = await sha256(source);
    const allUnits = splitAnnexBAccessUnits(source);
    report.sourceAccessUnits = allUnits.length;
    const units = count === null ? allUnits : allUnits.slice(0, count);
    const manifest = await optionalManifest(sample, allUnits);
    report.manifest = manifest !== null;
    const chunkTimestamps = timestampSeries(timestamps, allUnits.length, manifest);
    report.firstAccessUnit = describeAccessUnit(units[0]);

    const support = await VideoDecoder.isConfigSupported(config);
    report.supportConfig = support.config ?? null;
    if (support.supported !== true) {
      report.outcome = "unsupported";
      return report;
    }

    let asyncError = null;
    let resolveAsyncError;
    const errorSeen = new Promise(resolve => { resolveAsyncError = resolve; });
    decoder = new VideoDecoder({
      output(frame) {
        report.outputs += 1;
        report.outputFrames.push({
          timestamp: frame.timestamp,
          duration: frame.duration ?? null,
          codedWidth: frame.codedWidth,
          codedHeight: frame.codedHeight,
          format: frame.format,
        });
        frame.close();
      },
      error(error) {
        asyncError ??= errorRecord(error, "decoder-callback");
        resolveAsyncError();
      },
    });
    decoder.configure(config);

    const removedTypes = new Set();
    if (strip === "aud" || strip === "aud-sei") removedTypes.add(35);
    if (strip === "sei" || strip === "aud-sei") {
      removedTypes.add(39);
      removedTypes.add(40);
    }
    for (const [index, unit] of units.entries()) {
      const data = removedTypes.size === 0 ? unit.data : filterAccessUnit(unit, removedTypes);
      const description = describeAccessUnit({ ...unit, data,
        nals: unit.nals.filter(nal => !removedTypes.has(nal.type)) });
      decoder.decode(new EncodedVideoChunk({
        type: index === 0 ? firstChunkType : "delta",
        timestamp: Number(chunkTimestamps[index]),
        duration: 41_666,
        data,
      }));
      report.submittedAccessUnits.push({ index, timestamp: Number(chunkTimestamps[index]), ...description });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (pace === "one-at-a-time") await waitForQueue(decoder, () => asyncError);
      if (asyncError !== null) break;
    }

    if (asyncError !== null) {
      report.asynchronousError = asyncError;
      report.outcome = "async-error";
      return report;
    }
    const completion = await Promise.race([
      decoder.flush().then(() => "flush"),
      errorSeen.then(() => "error"),
      new Promise((_, reject) => setTimeout(
        () => reject(new DOMException("flush timed out", "TimeoutError")), 10_000)),
    ]);
    if (completion === "error") {
      report.asynchronousError = asyncError;
      report.outcome = "async-error";
      return report;
    }
    report.flush = "ok";
    report.outcome = "success";
    return report;
  } catch (error) {
    if (error?.name === "EncodingError") {
      report.asynchronousError ??= errorRecord(error, "flush-or-decode");
      report.outcome = "async-error";
    } else {
      report.synchronousError = errorRecord(error, "probe");
      report.outcome = "probe-error";
    }
    return report;
  } finally {
    if (decoder !== null && decoder.state !== "closed") decoder.close();
  }
}

publish(await runProbe());
