const timeBase = Object.freeze({ numerator: 1, denominator: 90000 });
const avNoPTS = -(1n << 63n);
const openGOPSeekBehaviors = new Set([
  "open-gop-seek",
  "open-gop-retry",
  "open-gop-retry-limit",
  "open-gop-near-zero",
  "open-gop-post-presentation-error",
]);

function keyPacket(pts) {
  return Object.freeze({
    kind: "video-chunk",
    data: Uint8Array.of(
      0, 0, 0, 1, 0x67, 0x64, 0, 0x29,
      0, 0, 0, 1, 0x68, 0,
      0, 0, 0, 1, 0x65, 0x80,
    ),
    keyFrame: true,
    randomAccessKind: "idr",
    randomAccessPoint: true,
    pts,
    dts: pts - 3750n,
    duration: 3750n,
    timeBase,
  });
}

function deltaPacket(pts, dts) {
  return Object.freeze({
    kind: "video-chunk",
    data: Uint8Array.of(0, 0, 0, 1, 0x41, 0x80),
    keyFrame: false,
    randomAccessKind: "none",
    randomAccessPoint: false,
    pts,
    dts,
    duration: 3750n,
    timeBase,
  });
}

function openGOPRecoveryPacket(pts) {
  return Object.freeze({
    ...deltaPacket(pts, pts),
    // Mirrors the native player's one-shot SPS/PPS prepend after a seek. The
    // prefix SEI is payload_type 6 with recovery_frame_cnt=0, exact_match=1.
    // The VCL remains non-IDR even though this is a valid random-access point.
    data: Uint8Array.of(
      0, 0, 0, 1, 0x67, 0x64, 0, 0x29,
      0, 0, 0, 1, 0x68, 0,
      0, 0, 0, 1, 0x06, 0x06, 0x01, 0xc4, 0x80,
      0, 0, 0, 1, 0x41, 0x80,
    ),
    randomAccessKind: "recovery-point-zero",
    randomAccessPoint: true,
  });
}

function audioFrame(pts) {
  return Object.freeze({
    kind: "audio",
    codec: "ac3",
    channels: 6,
    sampleRate: 48000,
    channelLayoutMask: 0x60fn,
    format: "f32-planar",
    planes: Object.freeze(Array.from(
      { length: 6 },
      (_, channel) => new Float32Array(1536).fill(channel / 20),
    )),
    samples: 1536,
    pts,
    dts: pts,
    duration: 2880n,
    timeBase,
  });
}

function hevcIDRPacket(pts) {
  return Object.freeze({
    kind: "video-chunk",
    // Annex-B VPS, SPS, PPS, then IDR_W_RADL (nal_unit_type 19).
    data: Uint8Array.of(
      0, 0, 0, 1, 0x40, 0x01, 0x80,
      0, 0, 0, 1, 0x42, 0x01, 0x80,
      0, 0, 0, 1, 0x44, 0x01, 0x80,
      0, 0, 0, 1, 0x26, 0x01, 0x80,
    ),
    keyFrame: true,
    randomAccessKind: "idr",
    randomAccessPoint: true,
    pts,
    dts: pts,
    duration: 3750n,
    timeBase,
  });
}

function hevcCRAPacket(pts) {
  return Object.freeze({
    ...hevcIDRPacket(pts),
    // Annex-B VPS, SPS, PPS, then CRA_NUT (nal_unit_type 21).
    data: Uint8Array.of(
      0, 0, 0, 1, 0x40, 0x01, 0x80,
      0, 0, 0, 1, 0x42, 0x01, 0x80,
      0, 0, 0, 1, 0x44, 0x01, 0x80,
      0, 0, 0, 1, 0x2a, 0x01, 0x80,
    ),
    randomAccessKind: "cra",
  });
}

function hevcDeltaPacket(pts, dts = pts) {
  return Object.freeze({
    kind: "video-chunk",
    // Annex-B TRAIL_R (nal_unit_type 1, nuh_temporal_id_plus1 1).
    data: Uint8Array.of(0, 0, 0, 1, 0x02, 0x01, 0x80),
    keyFrame: false,
    randomAccessKind: "none",
    randomAccessPoint: false,
    pts,
    dts,
    duration: 3750n,
    timeBase,
  });
}

function hevcEvents(positionMilliseconds = 0) {
  const origin = 54_000_000n + BigInt(positionMilliseconds) * 90n;
  if (globalThis.self?.__blurayDecoderBehavior === "hevc-cra-seek") {
    if (positionMilliseconds > 0) {
      const output = [hevcCRAPacket(origin), audioFrame(origin)];
      let nextAudioPTS = origin + 2880n;
      for (let index = 1; index <= 144; index += 1) {
        const pts = origin + BigInt(index) * 3750n;
        output.push(hevcDeltaPacket(pts));
        while (nextAudioPTS <= pts) {
          output.push(audioFrame(nextAudioPTS));
          nextAudioPTS += 2880n;
        }
      }
      return output;
    }
    // Keep the first decoder live long enough for the test to issue a seek.
    return [
      hevcIDRPacket(origin),
      audioFrame(origin),
      hevcDeltaPacket(origin + 3750n),
      hevcDeltaPacket(origin + 7500n),
      hevcDeltaPacket(origin + 11250n),
    ];
  }
  return [
    hevcIDRPacket(origin),
    audioFrame(origin),
    hevcDeltaPacket(origin + 11250n, origin),
    hevcDeltaPacket(origin + 3750n, origin + 3750n),
    hevcDeltaPacket(origin + 7500n, origin + 7500n),
    // The generated parser-only UHD fixture has one final decode-order packet
    // without a presentation timestamp. It must still reach the decoder so it
    // can contribute reference state, but its synthetic output is never shown.
    hevcDeltaPacket(avNoPTS, origin + 11250n),
    audioFrame(origin + 2880n),
    Object.freeze({ kind: "eof" }),
  ];
}

function events(positionMilliseconds = 0) {
  if (globalThis.self?.__blurayPlayerScenario === "hevc-main10") {
    return hevcEvents(positionMilliseconds);
  }
  const origin = 54_000_000n + BigInt(positionMilliseconds) * 90n;
  const seekBehavior = globalThis.self?.__blurayDecoderBehavior;
  const scenario = globalThis.self?.__blurayPlayerScenario;
  if (["bundle-prime-count", "bundle-prime-bytes", "bundle-prime-yields"].includes(scenario)) {
    if (scenario === "bundle-prime-yields") return Array.from({length: 300}, () => ({kind: "yield"}));
    const packet = keyPacket(origin);
    if (scenario === "bundle-prime-bytes") {
      return Array.from({length: 5}, () => {
        const data = new Uint8Array(3 * 1024 * 1024); data.set(packet.data);
        return {...packet, data};
      });
    }
    return [packet, ...Array.from({length: 70}, (_, i) => deltaPacket(origin + BigInt(i + 1) * 3750n))];
  }
  if (["demux-queue-count", "demux-queue-bytes", "demux-late-audio"].includes(scenario)) {
    const output = [keyPacket(origin), audioFrame(origin)];
    for (let index = 1; index < 40; index += 1) {
      const pts = origin + BigInt(index) * 3750n;
      let packet = deltaPacket(pts, pts);
      if (scenario === "demux-queue-bytes" && index >= 8) {
        const data = new Uint8Array(3 * 1024 * 1024);
        data.set(packet.data);
        packet = Object.freeze({ ...packet, data });
      }
      output.push(packet);
      if (index === 8) output.push(audioFrame(origin + 2880n));
      if (scenario === "demux-late-audio" && index === 24) output.push(audioFrame(origin + 5760n));
    }
    output.push(Object.freeze({ kind: "eof" }));
    return output;
  }
  if (openGOPSeekBehaviors.has(seekBehavior)) {
    if (positionMilliseconds > 0 || seekBehavior === "open-gop-near-zero") {
      const output = positionMilliseconds > 0
        ? [
            openGOPRecoveryPacket(origin),
            audioFrame(origin),
            // Open-GOP leading pictures follow the recovery I picture in decode
            // order but precede it in presentation order. A random-access decoder
            // does not have the previous GOP references needed for these frames.
            deltaPacket(origin - 7500n, origin + 3750n),
            deltaPacket(origin - 3750n, origin + 7500n),
          ]
        : [keyPacket(origin), audioFrame(origin)];
      if (globalThis.self?.__laserwebForceFFmpegH264Fallback === true) {
        output.push(
          deltaPacket(origin + 3750n, origin + 3750n),
          deltaPacket(origin + 7500n, origin + 7500n),
        );
        return output;
      }
      // Supply enough interleaved A/V to cross the hidden presentation floor
      // and prove that the Worker decodes the dependency chain without
      // exposing it.
      let nextAudioPTS = origin + 2880n;
      for (let index = 1; index <= 144; index += 1) {
        const pts = origin + BigInt(index) * 3750n;
        output.push(deltaPacket(pts, pts));
        while (nextAudioPTS <= pts) {
          output.push(audioFrame(nextAudioPTS));
          nextAudioPTS += 2880n;
        }
      }
      return output;
    }
    return [
      keyPacket(origin),
      audioFrame(origin),
      ...Array.from({ length: 4 }, (_, index) => {
        const pts = origin + BigInt(index + 1) * 3750n;
        return deltaPacket(pts, pts);
      }),
    ];
  }
  if (globalThis.self?.__blurayDecoderBehavior === "dequeue-before-output-burst") {
    return [
      keyPacket(origin),
      audioFrame(origin),
      ...Array.from({ length: 15 }, (_, index) => {
        const pts = origin + BigInt(index + 1) * 3750n;
        return deltaPacket(pts, pts);
      }),
      audioFrame(origin + 2880n),
      Object.freeze({ kind: "eof" }),
    ];
  }
  // Emitted in decode order: the PTS sequence intentionally regresses for B
  // pictures. The Worker must submit this order unchanged to VideoDecoder.
  return [
    keyPacket(origin),
    audioFrame(origin),
    deltaPacket(origin + 11250n, origin),
    deltaPacket(origin + 3750n, origin + 3750n),
    deltaPacket(origin + 7500n, origin + 7500n),
    audioFrame(origin + 2880n),
    Object.freeze({ kind: "eof" }),
  ];
}

const videoDecoderConfig = Object.freeze({
  codec: "avc1.640029",
  codedWidth: 1920,
  codedHeight: 1080,
});

const videoStreamMetadata = Object.freeze({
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
  displayAspectRatio: Object.freeze({ numerator: 16, denominator: 9 }),
  fieldOrder: "progressive",
  frameRateNumerator: 24,
  frameRateDenominator: 1,
  avgFrameRateNumerator: 24,
  avgFrameRateDenominator: 1,
  realFrameRateNumerator: 24,
  realFrameRateDenominator: 1,
});

const hevcVideoDecoderConfig = Object.freeze({
  codec: "hev1.2.4.H153.90",
  codedWidth: 3840,
  codedHeight: 2160,
});

const hevcVideoStreamMetadata = Object.freeze({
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
  dynamicRangeType: 0,
  colorSpace: 2,
  crFlag: false,
  hdrPlusFlag: false,
  scanMode: "progressive",
  displayAspectRatio: Object.freeze({ numerator: 16, denominator: 9 }),
  fieldOrder: "progressive",
  frameRateNumerator: 24,
  frameRateDenominator: 1,
  avgFrameRateNumerator: 24,
  avgFrameRateDenominator: 1,
  realFrameRateNumerator: 24,
  realFrameRateDenominator: 1,
});

export async function createBlurayPlayer({ moduleFactory, device, readEpoch }) {
  if (typeof moduleFactory !== "function" || typeof device?.readBlocks !== "function" ||
      typeof readEpoch !== "bigint") {
    throw new Error("fake Blu-ray player received a malformed contract");
  }
  await moduleFactory();
  const bytes = device.readBlocks(0, 1, readEpoch);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 2048) {
    throw new Error("fake Blu-ray player could not read a sector");
  }
  bytes.fill(0);
  let title = 1;
  let positionMilliseconds = 0;
  let queue = [];
  let closed = false;
  let prefetchRead = false;

  const titleEvents = (position = 0) => events(position).map(frame => {
    const scenario = globalThis.self?.__blurayPlayerScenario;
    if (frame.kind === "audio" && (scenario === "audio-96k" || scenario === "second-title-96k" && title === 2)) {
      return {...frame, sampleRate: 96000, duration: frame.duration / 2n};
    }
    return frame;
  });

  function metadata() {
    const hevc = globalThis.self?.__blurayPlayerScenario === "hevc-main10";
    return Object.freeze({
      titleCount: 3,
      currentTitle: title,
      durationMilliseconds: 120000,
      positionMilliseconds,
      durationSeconds: 120,
      positionSeconds: positionMilliseconds / 1000,
      seekable: true,
      videoDecoderConfig: hevc ? hevcVideoDecoderConfig : videoDecoderConfig,
      videoStreamMetadata: hevc ? hevcVideoStreamMetadata : videoStreamMetadata,
    });
  }

  return Object.freeze({
    open(selected) {
      title = selected;
      positionMilliseconds = 0;
      queue = titleEvents();
      return metadata();
    },
    pump() {
      if (closed) throw new Error("fake player is closed");
      if (!prefetchRead && ["prefetch", "hevc-main10"].includes(globalThis.self?.__blurayPlayerScenario)) {
        prefetchRead = true;
        device.readBlocks(256, 1, readEpoch).fill(0);
      }
      return queue.shift() ?? Object.freeze({ kind: "yield" });
    },
    seek(seconds) {
      const requestedMilliseconds = Math.round(seconds * 1000);
      positionMilliseconds = requestedMilliseconds > 0 &&
          openGOPSeekBehaviors.has(globalThis.self?.__blurayDecoderBehavior)
        ? requestedMilliseconds - 125
        : requestedMilliseconds;
      globalThis.self?.postMessage?.({
        type: "fixture-bluray-seek",
        requestedSeconds: requestedMilliseconds / 1000,
        actualSeconds: positionMilliseconds / 1000,
      });
      queue = titleEvents(positionMilliseconds);
      return metadata();
    },
    selectTitle(selected) {
      title = selected;
      positionMilliseconds = 0;
      queue = titleEvents();
      return metadata();
    },
    status: metadata,
    close() { closed = true; },
  });
}
