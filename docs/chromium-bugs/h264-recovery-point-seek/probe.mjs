import {
  describeAccessUnit,
  splitAnnexBAccessUnits,
} from "./annexb.mjs";

const outputElement = document.querySelector("#result");
const defaultSample = "fixtures/recovery-leading.h264";
const frameDurationMicroseconds = 41_667;
const validHardwarePreferences = new Set([
  "prefer-hardware",
  "prefer-software",
  "no-preference",
]);

window.recoveryProbeResult = null;

function errorRecord(error, stage) {
  return {
    stage,
    name: error?.name ?? "Error",
    message: error?.message ?? String(error),
  };
}

function integerParameter(parameters, name, fallback, { minimum = 0 } = {}) {
  const raw = parameters.get(name);
  if (raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  }
  return parsed;
}

function dropParameter(parameters) {
  const raw = parameters.get("drop") ?? "";
  const values = raw === "" ? [] : raw.split(",").map(value => {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new Error("drop must be a comma-separated list of relative indexes");
    }
    return Number(value);
  });
  if (new Set(values).size !== values.length) {
    throw new Error("drop indexes must be unique");
  }
  if (values.includes(0)) {
    throw new Error("the first selected recovery access unit cannot be dropped");
  }
  return values;
}

async function digest(bytes) {
  const value = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(value)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function publish(report) {
  window.recoveryProbeResult = report;
  outputElement.textContent = JSON.stringify(report, null, 2);
  document.title = `H.264 recovery repro: ${report.outcome}`;
}

export async function runProbe(parameters = new URLSearchParams(location.search)) {
  const report = {
    outcome: "probe-error",
    userAgent: navigator.userAgent,
    sample: parameters.get("sample") || defaultSample,
    sourceBytes: 0,
    sourceSHA256: null,
    sourceAccessUnits: 0,
    selectedStart: null,
    selectedAccessUnits: 0,
    droppedRelativeIndexes: [],
    firstAccessUnit: null,
    config: null,
    supportConfig: null,
    submitted: 0,
    submittedRelativeIndexes: [],
    outputs: 0,
    outputTimestamps: [],
    synchronousError: null,
    asynchronousError: null,
    flush: null,
  };

  let decoder = null;
  try {
    if (!("VideoDecoder" in globalThis) || !("EncodedVideoChunk" in globalThis)) {
      report.outcome = "unsupported";
      report.supportConfig = { reason: "WebCodecs VideoDecoder is unavailable" };
      return report;
    }
    const start = integerParameter(parameters, "start", 0);
    const count = integerParameter(parameters, "count", null, { minimum: 1 });
    const dropped = dropParameter(parameters);
    const codec = parameters.get("codec") || "avc1.640029";
    const width = integerParameter(parameters, "width", 1280, { minimum: 1 });
    const height = integerParameter(parameters, "height", 720, { minimum: 1 });
    const hardware = parameters.get("hardware");
    if (hardware && !validHardwarePreferences.has(hardware)) {
      throw new Error(`unsupported hardware preference ${hardware}`);
    }

    report.selectedStart = start;
    report.droppedRelativeIndexes = dropped;
    const config = { codec, codedWidth: width, codedHeight: height };
    if (hardware) config.hardwareAcceleration = hardware;
    report.config = { ...config, hardwareAcceleration: hardware || "default" };

    const response = await fetch(report.sample, { cache: "no-store" });
    if (!response.ok) throw new Error(`sample fetch returned HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    report.sourceBytes = bytes.byteLength;
    report.sourceSHA256 = await digest(bytes);
    const allUnits = splitAnnexBAccessUnits(bytes);
    report.sourceAccessUnits = allUnits.length;
    if (start >= allUnits.length) {
      throw new Error(`start ${start} is outside ${allUnits.length} access units`);
    }
    const selected = allUnits.slice(start,
      count === null ? undefined : start + count);
    if (dropped.some(index => index >= selected.length)) {
      throw new Error("drop index is outside the selected access units");
    }
    report.selectedAccessUnits = selected.length;
    report.firstAccessUnit = describeAccessUnit(selected[0]);

    const support = await VideoDecoder.isConfigSupported(config);
    report.supportConfig = support.config ?? null;
    if (support.supported !== true) {
      report.outcome = "unsupported";
      return report;
    }

    let asynchronousError = null;
    let resolveAsynchronousError;
    const asynchronousErrorSeen = new Promise(resolve => {
      resolveAsynchronousError = resolve;
    });
    decoder = new VideoDecoder({
      output(frame) {
        report.outputs += 1;
        report.outputTimestamps.push(frame.timestamp);
        frame.close();
      },
      error(error) {
        asynchronousError ??= errorRecord(error, "decoder-callback");
        resolveAsynchronousError();
      },
    });

    try {
      decoder.configure(config);
      for (const [relativeIndex, unit] of selected.entries()) {
        if (dropped.includes(relativeIndex)) continue;
        decoder.decode(new EncodedVideoChunk({
          type: relativeIndex === 0 ? "key" : "delta",
          timestamp: relativeIndex * frameDurationMicroseconds,
          duration: frameDurationMicroseconds,
          data: unit.data,
        }));
        report.submitted += 1;
        report.submittedRelativeIndexes.push(relativeIndex);
        // Let Chromium surface errors close to the access unit that caused
        // them instead of enqueueing the complete sample first.
        await new Promise(resolve => setTimeout(resolve, 0));
        if (asynchronousError !== null) break;
      }
    } catch (error) {
      report.synchronousError = errorRecord(error, "configure-or-decode");
      report.outcome = "synchronous-error";
      return report;
    }

    if (asynchronousError !== null) {
      report.asynchronousError = asynchronousError;
      report.outcome = "async-error";
      return report;
    }

    let flushTimeout = null;
    try {
      const completion = await Promise.race([
        decoder.flush().then(() => "flush"),
        asynchronousErrorSeen.then(() => "callback"),
        new Promise((_, reject) => {
          flushTimeout = setTimeout(
            () => reject(new DOMException(
              "decoder flush timed out after 10 seconds",
              "TimeoutError",
            )),
            10_000,
          );
        }),
      ]);
      if (completion === "callback") {
        report.asynchronousError = asynchronousError;
        report.outcome = "async-error";
        return report;
      }
      report.flush = "ok";
    } catch (error) {
      if (error?.name === "TimeoutError" && asynchronousError === null) {
        report.synchronousError = errorRecord(error, "flush-timeout");
        report.outcome = "probe-error";
        return report;
      }
      report.asynchronousError = asynchronousError ??
        errorRecord(error, "flush");
      report.flush = errorRecord(error, "flush");
      report.outcome = "async-error";
      return report;
    } finally {
      if (flushTimeout !== null) clearTimeout(flushTimeout);
    }

    if (asynchronousError !== null) {
      report.asynchronousError = asynchronousError;
      report.outcome = "async-error";
      return report;
    }
    report.outcome = "success";
    return report;
  } catch (error) {
    report.synchronousError = errorRecord(error, "probe");
    report.outcome = "probe-error";
    return report;
  } finally {
    if (decoder !== null && decoder.state !== "closed") decoder.close();
  }
}

publish(await runProbe());
