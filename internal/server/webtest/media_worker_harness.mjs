import { parentPort, workerData } from "node:worker_threads";
import { ReadWorkerShim } from "./read_worker_shim.mjs";
if (workerData.enableReadWorker === true) globalThis.Worker = ReadWorkerShim;

class FakeEncodedVideoChunk {
  constructor(init) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.data = Uint8Array.from(init.data);
    this.byteLength = this.data.byteLength;
  }
}

class FakeVideoFrame {
  constructor(chunk, width, height, codedWidth = width, codedHeight = height) {
    if (chunk instanceof Uint8Array && width !== null && typeof width === "object") {
      const init = width;
      this.timestamp = init.timestamp;
      this.duration = init.duration;
      this.codedWidth = init.codedWidth;
      this.codedHeight = init.codedHeight;
      this.visibleRect = Object.freeze({ x: 0, y: 0, width: init.codedWidth, height: init.codedHeight, ...init.visibleRect });
      this.displayWidth = init.displayWidth ?? init.codedWidth;
      this.displayHeight = init.displayHeight ?? init.codedHeight;
      this.format = init.format;
      this.data = Uint8Array.from(chunk);
      this.closed = false;
      return;
    }
    this.timestamp = chunk.timestamp;
    this.duration = chunk.duration;
    this.codedWidth = codedWidth;
    this.codedHeight = codedHeight;
    this.visibleRect = Object.freeze({ x: 0, y: 0, width, height });
    this.displayWidth = width;
    this.displayHeight = height;
    this.closed = false;
  }

  close() { this.closed = true; }
}

function annexBContainsNALUnitType(data, expectedType) {
  for (let index = 0; index + 3 < data.length; index += 1) {
    if (data[index] !== 0 || data[index + 1] !== 0) continue;
    if (data[index + 2] === 1 &&
        (data[index + 3] & 0x1f) === expectedType) return true;
    if (index + 4 < data.length && data[index + 2] === 0 &&
        data[index + 3] === 1 &&
        (data[index + 4] & 0x1f) === expectedType) return true;
  }
  return false;
}

function annexBContainsHEVCNALUnitType(data, expectedType) {
  for (let index = 0; index + 4 < data.length; index += 1) {
    if (data[index] !== 0 || data[index + 1] !== 0) continue;
    if (data[index + 2] === 1 &&
        ((data[index + 3] >> 1) & 0x3f) === expectedType) return true;
    if (index + 5 < data.length && data[index + 2] === 0 &&
        data[index + 3] === 1 &&
        ((data[index + 4] >> 1) & 0x3f) === expectedType) return true;
  }
  return false;
}

const openGOPSeekBehaviors = new Set([
  "open-gop-seek",
  "open-gop-retry",
  "open-gop-retry-limit",
  "open-gop-near-zero",
  "open-gop-post-presentation-error",
]);

class FakeVideoDecoder extends EventTarget {
  static async isConfigSupported(config) {
    return { supported: globalThis.self?.__blurayProbeScenario !== "unsupported-codec", config };
  }

  constructor({ output, error }) {
    super();
    this.output = output;
    this.reportError = error;
    this.decodeQueueSize = 0;
    this.chunks = [];
    this.config = null;
    this.state = "unconfigured";
    this.drainScheduled = false;
    this.flushCount = 0;
    this.configureCount = 0;
    this.resetCount = 0;
    this.requiresKeyChunk = true;
    this.submissionCount = 0;
    this.retryErrorReported = false;
    globalThis.self.__fakeVideoDecoderConstructions =
      (globalThis.self.__fakeVideoDecoderConstructions ?? 0) + 1;
    this.constructionIndex = globalThis.self.__fakeVideoDecoderConstructions;
    globalThis.self.postMessage({ type: "fixture-webcodecs-construction" });
  }

  configure(config) {
    if (this.state === "closed") throw new Error("fake decoder is closed");
    this.config = { ...config };
    this.state = "configured";
    this.configureCount += 1;
    globalThis.self.postMessage({
      type: "fixture-webcodecs-configure",
      count: this.configureCount,
      config: { ...this.config },
    });
  }

  decode(chunk) {
    if (this.state !== "configured") throw new Error("fake decoder is not configured");
    if (this.requiresKeyChunk && chunk.type !== "key") {
      throw new Error("fake decoder requires an initial key chunk");
    }
    if (chunk.type === "key") this.requiresKeyChunk = false;
    this.submissionCount += 1;
    if (globalThis.self?.__blurayDecoderBehavior === "sync-decode-error") {
      const error = new Error("simulated synchronous decode rejection");
      error.name = "DataError";
      error.stack = "sensitive synchronous fake decoder stack";
      throw error;
    }
    this.chunks.push(chunk);
    this.decodeQueueSize += 1;
    globalThis.self.postMessage({
      type: "fixture-webcodecs-submission",
      timestamp: chunk.timestamp,
      chunkType: chunk.type,
      byteLength: chunk.byteLength,
      containsIDR: annexBContainsNALUnitType(chunk.data, 5),
      containsHEVCIDR: annexBContainsHEVCNALUnitType(chunk.data, 19) ||
        annexBContainsHEVCNALUnitType(chunk.data, 20),
      containsHEVCCRA: annexBContainsHEVCNALUnitType(chunk.data, 21),
      containsHEVCParameters: [32, 33, 34].every(
        type => annexBContainsHEVCNALUnitType(chunk.data, type),
      ),
    });
    if (globalThis.self?.__blurayDecoderBehavior === "decode-error") {
      queueMicrotask(() => {
        if (this.state !== "configured") return;
        this.decodeQueueSize = 0;
        this.dispatchEvent(new Event("dequeue"));
        const error = new Error("simulated platform decode failure");
        error.name = "OperationError";
        error.stack = "sensitive fake decoder stack";
        this.reportError(error);
      });
      return;
    }
    if (globalThis.self?.__blurayDecoderBehavior === "dequeue-before-output-burst" &&
        !this.drainScheduled) {
      this.drainScheduled = true;
      queueMicrotask(() => {
        this.drainScheduled = false;
        if (this.state !== "configured") return;
        this.decodeQueueSize = 0;
        this.dispatchEvent(new Event("dequeue"));
        if (this.chunks.length >= 8) this.outputChunks(this.chunks.splice(0, 8));
      });
    }
    const seekBehavior = globalThis.self?.__blurayDecoderBehavior;
    if ((openGOPSeekBehaviors.has(seekBehavior) || seekBehavior === "hevc-cra-seek") &&
        !this.drainScheduled) {
      this.drainScheduled = true;
      queueMicrotask(() => {
        this.drainScheduled = false;
        if (this.state !== "configured") return;
        this.decodeQueueSize = 0;
        this.dispatchEvent(new Event("dequeue"));
        // Before the seek, model delayed output retained in the old decoder.
        // A replacement decoder emits normally so hidden preroll can advance
        // well beyond the eight-frame reservation bound.
        const chunks = this.constructionIndex > 1 ? this.chunks.splice(0) : [];
        const reachedPresentationTarget = chunks.some(
          chunk => chunk.timestamp >= 660_000_000,
        );
        if (this.constructionIndex > 1) {
          this.outputChunks(chunks);
        }
        const rejectSingleRecovery = seekBehavior === "open-gop-retry" &&
          this.constructionIndex === 2;
        const rejectEveryRecovery = seekBehavior === "open-gop-retry-limit" &&
          this.constructionIndex > 1;
        const rejectAfterPresentation =
          seekBehavior === "open-gop-post-presentation-error" &&
          this.constructionIndex === 2 && reachedPresentationTarget;
        if ((((rejectSingleRecovery || rejectEveryRecovery) &&
              this.submissionCount >= 7) || rejectAfterPresentation) &&
            !this.retryErrorReported) {
          this.retryErrorReported = true;
          const error = new Error(rejectAfterPresentation
            ? "simulated decoder failure after presentation"
            : "simulated cold recovery-point rejection");
          error.name = "EncodingError";
          this.reportError(error);
        }
      });
    }
  }

  outputChunks(chunks) {
    chunks.sort((left, right) => left.timestamp - right.timestamp);
    for (const chunk of chunks) {
      const geometry = globalThis.self?.__blurayFrameGeometry;
      const macroblockPadded = geometry === "macroblock-padding";
      const opaquePadding = geometry === "opaque-padding" ? 10 :
        geometry === "oversized-padding" ? 24 : 0;
      this.output(new FakeVideoFrame(
        chunk,
        this.config.codedWidth,
        this.config.codedHeight,
        macroblockPadded
          ? Math.ceil(this.config.codedWidth / 16) * 16 : this.config.codedWidth,
        macroblockPadded
          ? Math.ceil(this.config.codedHeight / 16) * 16
          : this.config.codedHeight + opaquePadding,
      ));
    }
  }

  async flush() {
    if (globalThis.self?.__blurayProbeScenario === "decode-error") {
      this.reportError(new Error("sensitive fake decoder failure"));
      throw new Error("sensitive fake decoder flush failure");
    }
    this.flushCount += 1;
    globalThis.self.postMessage({
      type: "fixture-webcodecs-flush",
      count: this.flushCount,
    });
    const chunks = this.chunks.splice(0);
    this.decodeQueueSize = 0;
    this.dispatchEvent(new Event("dequeue"));
    this.outputChunks(chunks);
    this.requiresKeyChunk = true;
  }

  reset() {
    if (this.state === "closed") throw new Error("fake decoder is closed");
    this.state = "unconfigured";
    this.config = null;
    this.chunks = [];
    this.decodeQueueSize = 0;
    this.drainScheduled = false;
    this.requiresKeyChunk = true;
    this.resetCount += 1;
    globalThis.self.postMessage({
      type: "fixture-webcodecs-reset",
      count: this.resetCount,
    });
  }

  close() {
    if (workerData.observeFailureCleanup === true) {
      globalThis.self.postMessage({ type: "fixture-decoder-close" });
    }
    this.state = "closed";
    this.chunks = [];
    this.decodeQueueSize = 0;
  }
}

class WorkerScope extends EventTarget {
  constructor() {
    super();
    this.crossOriginIsolated = workerData.crossOriginIsolated !== false;
    this.__laserwebDVDPlayerAdapterURL = workerData.dvdPlayerAdapterURL;
    this.__laserwebDVDPlayerModuleURL = workerData.dvdPlayerModuleURL;
    this.__laserwebBlurayProbeAdapterURL = workerData.blurayProbeAdapterURL;
    this.__laserwebBlurayProbeModuleURL = workerData.blurayProbeModuleURL;
    this.__laserwebBlurayPlayerAdapterURL = workerData.blurayPlayerAdapterURL;
    this.__laserwebBlurayPlayerModuleURL = workerData.blurayPlayerModuleURL;
    this.__laserwebFFmpegH264DecoderAdapterURL = workerData.ffmpegH264DecoderAdapterURL;
    this.__laserwebFFmpegH264DecoderModuleURL = workerData.ffmpegH264DecoderModuleURL;
    this.__laserwebFFmpegVideoDecoderAdapterURL = workerData.ffmpegVideoDecoderAdapterURL;
    this.__laserwebFFmpegVideoDecoderModuleURL = workerData.ffmpegVideoDecoderModuleURL;
    this.__laserwebForceFFmpegH264Fallback = workerData.forceFFmpegH264Fallback === true;
    this.__blurayProbeScenario = workerData.blurayProbeScenario;
    this.__blurayPlayerScenario = workerData.blurayPlayerScenario;
    this.__blurayFrameGeometry = workerData.blurayFrameGeometry;
    this.__blurayDecoderBehavior = workerData.blurayDecoderBehavior;
    this.__dvdFixtureScenario = workerData.dvdFixtureScenario;
    this.VideoDecoder = FakeVideoDecoder;
    this.EncodedVideoChunk = FakeEncodedVideoChunk;
    this.VideoFrame = workerData.disableVideoFrameConstruction === true
      ? undefined : FakeVideoFrame;
  }

  postMessage(message, transfer = []) {
    if (["bluray-video-frame", "dvd-video-frame"].includes(message?.type) && message.frame instanceof FakeVideoFrame) {
      parentPort.postMessage({
        ...message,
        frame: {
          __fakeVideoFrame: true,
          format: message.frame.format,
          data: message.frame.data,
          timestamp: message.frame.timestamp,
          duration: message.frame.duration,
          codedWidth: message.frame.codedWidth,
          codedHeight: message.frame.codedHeight,
          visibleRect: message.frame.visibleRect,
          displayWidth: message.frame.displayWidth,
          displayHeight: message.frame.displayHeight,
        },
      });
      return;
    }
    parentPort.postMessage(message, transfer);
  }

  close() {
    parentPort.close();
  }
}

const scope = new WorkerScope();
globalThis.self = scope;
if (workerData.captureConsoleErrors === true) {
  globalThis.console.error = (...values) => {
    parentPort.postMessage({
      type: "fixture-console-error",
      text: values.map(value => String(value)).join(" "),
    });
  };
}
parentPort.on("message", message => {
  scope.dispatchEvent(new MessageEvent("message", { data: message }));
});

await import(new URL("../web/media-worker.js", import.meta.url));
