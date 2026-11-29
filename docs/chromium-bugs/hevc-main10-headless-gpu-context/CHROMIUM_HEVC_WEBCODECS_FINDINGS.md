# Chromium 151 HEVC Main10 WebCodecs findings

Date: 2026-09-10

> Update, 2026-10-04: the failure is now isolated to the tested **headless**
> VA-API frame-conversion path. Updated Chromium 153 and Chrome Canary 157
> still fail; both headed controls pass. Apple's public Bip Bop Main10 sample
> reproduces the same GPU-context loss. See
> [the current bug report](CHROMIUM_BUG_REPORT.md) for versions, logs,
> independent-sample commands and filing instructions. The broader diagnosis
> below is retained as historical evidence.

## Conclusion

The observed failure is very likely in Chromium's Linux HEVC WebCodecs path
(or its interaction with the VA-API/Mesa video stack), not in LASERWEB's
demuxing or Annex-B packetization.

Chromium accepts the exact UHD configuration, accepts an Annex-B `key` chunk
whose first picture is an HEVC type-20 `IDR_N_LP`, and successfully outputs
several 3840x2160 frames. It then reports a generic asynchronous
`EncodingError` after a variable number of otherwise valid access units. The
failure point is nondeterministic across fresh browser processes. A malformed
initial key access unit or unsupported type-20 IDR would fail at the first
chunk, not decode 4-12 correct frames first with a changing failure boundary.

The default Arch Chromium build returning `supported: false` without the test
feature is also not evidence that the RX 9070 XT lacks HEVC support. The same
machine's Mesa VA-API path decodes all 24 frames. Chromium's exposure of clear
HEVC is separately gated by browser build/runtime policy; in this build,
`--enable-clear-hevc-for-testing` is needed before WebCodecs advertises this
configuration.

## Reproduced environment

- Chromium `151.0.7922.137` (Arch Linux)
- ChromeDriver `151.0.7922.137`
- AMD Radeon RX 9070 XT, Mesa/radeonsi
- WebGL renderer reported by the repro:
  `ANGLE (AMD, AMD Radeon RX 9070 XT (radeonsi gfx1201 ACO), OpenGL ES 3.2)`
- Headless Chromium, loopback HTTP
- Browser flags:
  `--use-gl=angle --use-angle=gl --enable-clear-hevc-for-testing`
- WebCodecs config:
  `hev1.2.4.H153.90`, Main10 High Tier Level 5.1, 3840x2160,
  `hardwareAcceleration: "prefer-hardware"`

The compliant High-Tier source in this repro is 6,675 bytes, 24 complete
access units, SHA-256
`9814dd7c4739bd6f4d2fa78feed5c427572292f4abec4ca51ce8609596dcd938`.
Its first access unit is exactly:

```text
AUD(35), VPS(32), SPS(33), PPS(34), prefix-SEI(39), IDR_N_LP(20)
```

No `VideoDecoderConfig.description` is supplied, so the input is Annex B as
specified by the WebCodecs HEVC registration. The first `EncodedVideoChunk` is
`key`; every later chunk is `delta`.

## Evidence separating LASERWEB from the browser

For the immediately preceding Main-Tier fixture, the concatenation of the 24
packets emitted by LASERWEB was byte-for-byte identical to FFmpeg's direct
HEVC elementary-stream extraction from `BDMV/STREAM/00000.m2ts`:

```text
size:    6555 bytes for each path
SHA-256: 14edb38b2067bcf93b9566a193330da24dda6989af5dca2d6f749f4cb4182e9d
cmp:     no differing bytes
```

The current High-Tier repro is regenerated through that same parser-only path
and records every LASERWEB packet boundary, PTS, DTS, duration, random-access
classification, NAL list, and per-packet SHA-256 in
`fixtures/laserweb-exact.hevc.json`.

The browser result for the High-Tier stream is not an immediate rejection:

- `VideoDecoder.isConfigSupported()` returns `supported: true` and echoes
  `hev1.2.4.H153.90`, 3840x2160, `prefer-hardware`.
- An 8-AU run flushes successfully and outputs all 8 BGRA 3840x2160 frames.
- Single 9-, 10-, and 11-AU runs also flushed and output every frame.
- Five fresh 12-AU runs produced one complete success and four asynchronous
  failures. Failed runs output 8 or 9 valid frames before `Decoding error.` or
  `Error during flush.`
- Full 24-AU runs failed only after partial success. One High-Tier run output
  7 frames and accepted 16 AUs before the callback error. The older Main-Tier
  control output 8 frames and accepted 17 AUs before the same error.
- Using monotonically increasing synthetic timestamps did not fix it.
- Waiting for `decodeQueueSize` to return to zero between AUs did not fix it.

These results also show that PTS reordering is accepted for shorter complete
runs and that type-20 `IDR_N_LP` is a usable WebCodecs random-access chunk in
this implementation.

AUD/SEI removal, alternate `hvc1` spelling, and DTS timestamps are exposed as
repro switches for follow-up, but were not needed to distinguish the initial
AU contract from the later nondeterministic failure.

## Bug assessment

Confidence: **high** that this is not a LASERWEB packetization bug; **moderate
to high** that it is a Chromium/VA-API resource, surface-lifetime, or flush bug.

The most suggestive facts are the moving failure boundary, successful short
flushes, correctly shaped output frames before failure, and native VA-API's
ability to decode the complete elementary stream. WebCodecs only exposes the
generic `EncodingError`, so this repro alone cannot say whether the defect is
in Chromium's HEVC accelerator adapter, VA-API surface management, Mesa, or a
Chromium flush path.

## Recommended LASERWEB behavior

1. Keep the standards-conforming Annex-B key access unit. Do not strip the
   VPS/SPS/PPS or rewrite type-20 IDR merely to mask this failure.
2. Continue to probe the exact config, but treat a successful support query as
   advisory: configuration support does not guarantee sustained decode.
3. Bound in-flight UHD chunks/frames aggressively and record the callback
   error plus queue/reservation counts. This may reduce pressure but is not a
   complete fix: the one-at-a-time control still failed.
4. On asynchronous HEVC failure, offer the FFmpeg/WASM software decoder rather
   than claiming the disc or GPU is unsupported. A debug URL option that forces
   software decode is useful for comparison.
5. Do not disable hardware permanently after a seek. This defect is unrelated
   to the separate H.264 recovery-point behavior.

## Suggested Chromium report

Attach this directory (the fixture is tiny and deterministic) and report both
the 8-AU success and repeated 12-/24-AU runs. Include:

- the exact Chromium/ChromeDriver versions and command above;
- `isConfigSupported()`'s echoed supported config;
- Mesa, kernel, and `vainfo` versions/output from the reporter's host;
- `chrome://gpu` and `chrome://media-internals` captured during a headed run;
- whether `--hardware=prefer-software` is supported and behaves differently;
- repeated-run counts, because the failure is nondeterministic;
- confirmation that `ffmpeg -hwaccel vaapi` decodes all 24 frames from the same
  elementary stream.

The concise bug title should be:

> Linux HEVC Main10 WebCodecs: supported config decodes several UHD frames,
> then fails nondeterministically with EncodingError
