# Chromium H.264 recovery-point seek behavior

Status: physical-disc behavior reproduced and mitigated in LASERWEB. A small,
redistributable generated stream now reproduces a related Chromium recovery
failure, but not the exact post-filter physical-disc failure. That harder case
is not yet attributed to a specific Chromium component or reduced to a
license-clean upstream test case.

Last tested: 2026-09-09 with Chromium `151.0.7922.137` on Linux.

## Short conclusion

This is very likely a Chromium decoder interoperability bug, with two important
qualifications:

1. The non-normative WebCodecs AVC registration describes an Annex-B `key`
   chunk as being expected to contain an IDR picture. It does not establish
   portable random access from a non-IDR recovery-point SEI. The failure is
   therefore not a clear violation of the published codec registration.
2. Chromium deliberately supports more than that at two layers: Blink admits
   SEI recovery points when a key chunk is required, and at least one
   `media/gpu` H.264 path implements recovery after reset. Rejecting some
   `recovery_frame_cnt=0` access points while accepting nearby ones exposes an
   apparent interoperability gap among those components or a decoder backend.
   A standalone WebCodecs-only reproducer now confirms LASERWEB's transport and
   disc pipeline are not required to trigger it.

The strongest differential result is that a fresh WebCodecs decoder fails when
started at some recovery points, but the same decoder configuration traverses
the same source stream region successfully when LASERWEB starts at an earlier
recovery point and discards preroll output. This strongly disfavors the seeking
UI, timestamp rebasing, transport corruption, or corruption of the later source
VCL units as the primary cause.

It is not yet a byte-identical cold-versus-warm comparison. LASERWEB prepends
cached SPS/PPS to the first random-access unit after a disc seek, whereas a
later recovery unit reached during continuous preroll normally has no synthetic
prefix. Chromium's own change history notes that SPS/PPS injection on an SEI
recovery frame can itself trigger decoder errors. Decoder-picture-buffer warmth
and first-packet construction therefore remain competing explanations.

A standalone safe/unsafe cold-start comparison described below uses the same
packet construction on both samples. It shows that SPS/PPS injection is not a
sufficient explanation by itself, although an identical-VCL prefix/no-prefix
test is still needed to exclude an interaction with the particular recovery
picture.

The practical fix is to keep WebCodecs selected, seek backward, create a fresh
native decoder, decode dependency-building preroll without presenting it, and
retry progressively farther back if Chromium rejects the first restart point.
LASERWEB must not permanently switch to its FFmpeg-WASM fallback merely because
the user sought.

## Standards and implementation context

An H.264 IDR picture clears the dependency on pictures before that access unit.
An open-GOP recovery point is different: a prefix recovery-point SEI tells a
decoder how far it must decode before output is known to be correct. In the
disc tested here the candidate access units advertise:

- `recovery_frame_cnt=0`;
- `exact_match_flag=1`;
- `broken_link_flag=0`; and
- a non-IDR intra picture.

The current, non-normative
[AVC WebCodecs registration](https://www.w3.org/TR/webcodecs-avc-codec-registration/)
says an Annex-B chunk marked `key` is expected to contain an IDR picture and
the needed parameter sets. Recovery points are not included in that published
description. The open [WebCodecs issue #650](https://github.com/w3c/webcodecs/issues/650)
tracks defining recovery-point I pictures as H.264 key frames.

Chromium has already chosen to support this case:

- Current Blink
  [`VideoDecoder::MakeInput`](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/modules/webcodecs/video_decoder.cc)
  parses an H.264 Annex-B chunk and accepts
  `is_keyframe || is_sei_recovery_point` when a key frame is required.
- Chromium commit
  [`153b55631c62ee0f2bf904c86f7a0eb71cf0668e`](https://chromium.googlesource.com/chromium/src/media/+/153b55631c62ee0f2bf904c86f7a0eb71cf0668e)
  split the SEI-recovery fact from the narrower IDR key-frame fact while saying
  WebCodecs should continue to accept the former.
- One current Chromium `media/gpu` path,
  [`H264Decoder`](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/media/gpu/h264_decoder.cc)
  enters an after-reset state, permits a non-IDR slice when a recovery-point
  SEI is active, computes the recovery frame per H.264 D.2.8, and suppresses
  output before recovery. The present headless evidence does not prove that
  this was the decoder implementation Chromium selected.
- Chromium commit
  [`53b9408974772f485a8b5f318ea7795f994b934c`](https://chromium.googlesource.com/chromium/src/+/53b9408974772f485a8b5f318ea7795f994b934c)
  extended the same concept to MSE. Its rationale calls
  `recovery_frame_cnt=0` non-IDR pictures valid open-GOP random-access points
  and notes that some hardware decoders mishandle recovery-point restart.

There is therefore a specification gap and an apparent Chromium cross-component
or backend interoperability problem. LASERWEB currently depends on Chromium's
documented-in-code admission extension, not on a cross-browser WebCodecs
guarantee that every decoder backend can recover from these units.

## What LASERWEB supplied

The Blu-ray player emits complete Annex-B access units in decode order. At a
seek boundary it:

- waits for a validated IDR or prefix recovery-point SEI with
  `recovery_frame_cnt=0`;
- prepends the cached SPS and PPS exactly once;
- keeps the public `keyFrame` fact narrow (IDR/FFmpeg key only), while exposing
  `randomAccessKind` as `idr`, `recovery-point-zero`, or `none`;
- marks the validated random-access unit as a WebCodecs `key` chunk because
  Chromium requires a key chunk after `configure()`; and
- sends all subsequent access units in demux/decode order, even when their PTS
  order differs because of B pictures.

Only encoded open-GOP leading pictures whose PTS precedes the recovery anchor
are omitted. Those are presentation-leading pictures belonging before the
restart boundary. The remaining pictures are decoded so they can rebuild the
decoded-picture buffer.

That encoded-input omission needs a separate correctness audit. The recovery
semantics in Annex D of the
[H.264 Recommendation](https://www.itu.int/rec/T-REC-H.264/en) (D.2.8 in the
August 2024 edition; D.2.7 in older editions) describe guarantees in output
order and allow recovery decoding to encounter references unavailable in the
decoded-picture buffer. Pictures preceding the recovery point need not be
presented as correct, but this does not establish that their encoded access
units may be withheld from the decoder: they can still affect later DPB or
memory-management state. Decoding preroll while suppressing its output is the
conservative behavior unless dependency analysis proves an encoded access unit
unnecessary.

That encoded-input omission needs a separate correctness audit. Section D.2.7
of the [H.264 Recommendation](https://www.itu.int/rec/T-REC-H.264/en) describes
recovery guarantees in output order and allows recovery decoding to encounter
references unavailable in the decoded-picture buffer. Pictures preceding the
recovery point need not be presented as correct, but this does not establish
that their encoded access units may be withheld from the decoder: they can
still affect later DPB or memory-management state. Decoding preroll while
suppressing its output is the conservative behavior unless dependency analysis
proves an encoded access unit unnecessary.

The browser returned asynchronous `EncodingError: Decoding error.` after five
to seven submitted access units at the bad restart points. It did not report a
key-chunk validation error, malformed Annex-B, unsupported configuration, or a
LASERWEB transport error.

## Physical-disc observations

The source was a user-owned, DRM-free Creative Commons BD-R. No protected
content or decryption path was involved. The title is H.264 High@4.1,
1920x1080, progressive, 8-bit 4:2:0 with AC-3 audio. Raw transport PTS values
below use the title's transport timestamp domain and therefore do not equal the
UI position.

| Experiment | First recovery AU / action | Result |
| --- | --- | --- |
| Direct restart at UI 218 s | raw video PTS 817.875 s | Passed; native decode continued through the later region that fails when entered directly. |
| Direct restart at UI 219 s | raw video PTS 818.750 s | Chromium `EncodingError`. |
| Direct restart at UI 220 s | raw video PTS 819.625 s | Chromium `EncodingError`. |
| Direct restart at UI 221 s | nearby recovery point | Chromium `EncodingError`. |
| Direct restart at UI 222 s | raw video PTS 821.500 s | Chromium `EncodingError`; no lower-PTS leading AU explained the failure. |
| Seek to UI 222 s with hidden preroll | request 218 s; libbluray landed at 217.874 s; first raw video PTS 817.875 s | Passed on `webcodecs-h264`; 99 video and 143 audio frames were discarded before presentation, then playback advanced beyond 224 s. |
| Seek to UI 218 s with retry | initial request 214 s failed; retry request 213 s landed at 212.748 s | Passed on the second fresh native decoder; 126 video and 175 audio frames were discarded, then 40+ frames were rendered beyond the target. |
| Seek to UI 224 s with retries | requests 220 s and 219 s failed; request 218 s landed at 217.874 s | Passed on the third fresh native decoder; 147 video and 206 audio frames were discarded, then 46+ frames were rendered beyond 226 s. |

The recovered runs observed only the `webcodecs-h264` backend. Their nonzero
`videoDecodeErrors` counts record rejected attempts that were recovered; they
are not evidence of a native-to-WASM transition. No fatal marker, audio decode
error, PTS regression, transport error, or retained media payload was observed.

## Standalone WebCodecs reproduction

A temporary page removed LASERWEB's WebSocket/SCSI transport, libbluray,
demuxer, media Worker, audio path, playback clock, UI, and timestamp rebasing.
It fetched an extracted Annex-B file, split it at access-unit delimiters, made a
`VideoDecoder` with `avc1.640029` at 1920x1080, submitted the first validated
recovery access unit as `key`, submitted later units as `delta`, closed every
output frame, and flushed.

Chromium accepted the recovery unit synchronously as the required first key
chunk. With the longer rejected capture it then submitted 12 access units,
produced zero frames, and called the decoder error callback with
`EncodingError: Decoding error.` This reproduces the central failure outside
LASERWEB.

A smaller A/B used two eight-access-unit captures. Both begin with cached
SPS/PPS followed by an AUD, a recovery-point SEI with
`recovery_frame_cnt=0`, `exact_match_flag=1`, and `broken_link_flag=0`, then a
non-IDR intra picture. In both cases the three known PTS-before-anchor leading
pictures were omitted, matching LASERWEB's seek filtering:

| Standalone sample | WebCodecs result |
| --- | --- |
| Recovery AU at raw PTS 817.875 s plus four subsequent dependency-building AUs (five submitted total) | Five output frames; `flush()` succeeded. |
| Recovery AU at raw PTS 818.750 s plus the same number and class of submitted AUs | Zero output frames; asynchronous `EncodingError`; `flush()` rejected. |

The same pass/fail split reproduced with
`hardwareAcceleration: "prefer-software"`. In this headless environment,
`VideoDecoder.isConfigSupported()` returned false for
`hardwareAcceleration: "prefer-hardware"`. The WebCodecs field is formally a
user-agent hint, not decoder-name telemetry, so this establishes reproduction
under a software preference but does not by itself prove which decoder
Chromium selected or that no physical GPU path was involved.

These standalone results raise confidence substantially. They prove that
WebCodecs first-chunk admission accepts both access points, while downstream
decode handles two structurally equivalent recovery starts inconsistently.
They still do not identify the exact Chromium class or bundled codec routine
that turns the bad sample's missing-reference condition into a fatal error.

## License-clean generated adjacent reproduction

`chromium-h264-recovery-repro/` is a self-contained browser experiment using a
1,396-byte stream cut reproducibly from LASERWEB's generated CC0 black-frame
fixture. No disc-derived media is committed. The cut contains 26 Annex-B
access units and begins with NAL types AUD/SPS/PPS/recovery SEI/non-IDR I slice.
Its recovery point has `recovery_frame_cnt=0`, `exact_match_flag=1`, and
`broken_link_flag=0`.

On the tested Chromium build, submitting the full generated cut to a fresh
`VideoDecoder` was synchronously accepted as starting with a `key` chunk, then
produced zero output and an asynchronous `EncodingError`. Omitting relative
access-unit indexes 1 and 2, the two post-recovery open-GOP leading pictures,
submitted and output 24 pictures and let `flush()` succeed. The same failure
and control result reproduced with `hardwareAcceleration: "prefer-software"`;
as above, that preference is not decoder-name telemetry.

The passing omission is only a diagnostic differential. It demonstrates which
input triggers this generated stream's failure; it does not demonstrate that a
player is generally allowed to skip those encoded pictures. The H.264 recovery
guarantee controls which decoded pictures are safe to present, not which coded
access units may be discarded before decode.

The generated source also provides a byte-identical warm/cold comparison. A
fresh decoder starting at its initial IDR submitted and output all 48 access
units and flushed successfully, traversing access unit 22 and every later byte.
A different fresh decoder starting directly at access unit 22 used the exact
same recovery AU bytes, including its in-band SPS/PPS, but produced zero output
and reported asynchronous `EncodingError`. This excludes corruption of the
later generated bytes and removes SPS/PPS byte construction as the variable in
that synthetic comparison. Decoder history, first-chunk metadata, and the
post-recovery leading pictures remain intentional differences between the warm
and cold paths.

The passing omission is only a diagnostic differential. It demonstrates which
input triggers this generated stream's failure; it does not demonstrate that a
player is generally allowed to skip those encoded pictures. The H.264 recovery
guarantee controls which decoded pictures are safe to present, not which coded
access units may be discarded before decode.

This result is deliberately classified as adjacent evidence. LASERWEB already
omits encoded pictures whose PTS precedes the recovery anchor, so it would omit
those two access units before reaching WebCodecs. The generated stream proves
that Chromium can turn one recoverable open-GOP boundary condition into a fatal
WebCodecs error; it does not reproduce or explain the physical stream that
still fails after equivalent PTS filtering. A license-clean stream carrying
the latter stream's MMCO/missing-reference shape remains the important missing
reduction.

## Independent bitstream evidence

A temporary, untracked Annex-B capture made while diagnosing the failing
222-second seek began at one of the rejected recovery-point starts and had
SHA-256
`87f006b61010ffa5e902dee2a3903a1ea54cdb265d03d96d014616e908018798`.
It is intentionally not committed: it is diagnostic media copied from a disc,
not a LASERWEB source fixture.

Pinned FFmpeg 9.0.1 and the host FFmpeg decoder both accepted the capture. A
host decode produced 386 1920x1080 frames and exited successfully. FFmpeg did
warn twice with `mmco: unref short failure`. Header tracing showed MMCO 1
operations attempting to mark absent short-term references unused shortly
after the recovery picture.

That warning is useful, but it does not by itself make the restart invalid.
Chromium's current `H264Decoder::HandleMemoryManagementOps()` explicitly says a
missing short-term picture for MMCO 1 may result from a network-dropped picture
or a non-conformant/already-unused reference, and is safe to ignore because the
picture will not be used afterward. Treating the same condition as an expected
consequence of random access is our inference, not Chromium's comment. A
selected decoder path that treats it as fatal is one plausible explanation for
the observation; SPS/PPS injection or another first-packet difference is
another. The warning is correlation, not causal proof.

## Bug assessment

Confidence that this is LASERWEB transport corruption, timestamp rebasing, or
reordering among the access units it actually submits: **very low**.

- The failure is an asynchronous decoder `EncodingError`, after Chromium has
  accepted the first unit as a key/recovery unit.
- Nearby access points receive the same SPS/PPS treatment and decoder config
  but have different outcomes.
- Decoding from an earlier accepted point traverses the otherwise failing byte
  region successfully.
- FFmpeg decodes the cold-start capture to completion, albeit with the expected
  missing-reference MMCO warning.
- A standalone `VideoDecoder` page reproduces the asynchronous failure without
  LASERWEB transport, navigation, demux, audio, timing, or presentation code.
- A neighboring recovery-point sample with the same SPS/PPS/recovery packet
  shape succeeds in that standalone page.

Confidence that omitting every encoded AU whose PTS precedes the recovery
anchor is valid: **unresolved and now an explicit audit item**. The
disc-derived standalone comparisons preserved that LASERWEB filtering choice,
so they cannot exonerate it. The generated full cold-start case does submit the
leading AUs and still triggers Chromium, establishing a browser recovery gap
for that synthetic stream independently; it does not prove the omitted physical
AUs are irrelevant to the disc result.

Confidence that this violates the published WebCodecs AVC registration:
**low**. The non-normative registration currently describes an IDR plus needed
parameter sets as the expected Annex-B key chunk; it does not describe a
recovery-point key chunk.

Confidence that this is a Chromium cross-component or selected-decoder
interoperability bug: **high**. Blink intentionally recognizes this exact
random-access form, a Chromium H.264 accelerator frontend contains explicit
recovery logic, and Chromium's own change history acknowledges platform-specific
failures around non-IDR recovery starts. The standalone software-preferred A/B
removes LASERWEB as a necessary cause, but the preference alone does not prove
that Chromium avoided physical hardware. Exact component attribution still
requires Chromium decoder-name/log telemetry, and the physical failure still
needs its own minimized redistributable sample.

The full-app automated headless result proves that LASERWEB instantiated and configured
the browser's `VideoDecoder`, passed synchronous recovery/key admission, and
received rendered frames in recovered runs. It does not prove physical GPU use,
hardware acceleration, a decoder name, or selection of `media/gpu/H264Decoder`.
`webcodecs-h264` means LASERWEB did not load its FFmpeg-WASM decoder; WebCodecs
may choose a hardware or software implementation when `hardwareAcceleration`
is left at its default. A headed run with decoder-name telemetry is needed
before calling this specifically a hardware-decoder bug on this machine.

The standalone `prefer-software` result is stronger evidence about the failing
class, but remains a preference rather than proof that Chromium selected a
software decoder. It does not prove the headed default or `prefer-hardware`
path has the same defect.

## Implemented mitigation

For a title that selected native WebCodecs, LASERWEB now:

1. advances the playback epoch and destroys output from the old epoch;
2. closes the old native decoder rather than carrying stale DPB state across a
   navigation jump;
3. asks libbluray to seek to `max(0, target - 4 seconds)`;
4. records libbluray's actual seek-before landing;
5. creates a fresh `webcodecs-h264` decoder with the same configuration;
6. decodes dependency-building video and audio while discarding decoded output
   before the requested target; and
7. on a decoder error before presentation, retries one requested second earlier
   per attempt, bounded at 16 seconds of preroll.

Once presentation at the requested target begins, an error is fatal rather
than rewinding behind the user's back. Exhausting the 16-second recovery bound
also fails honestly. Neither path silently changes decoder backend. The
FFmpeg-WASM H.264 decoder remains a capability fallback for browsers that do
not support the exact native configuration at title open.

## What would make an upstream report decisive

Before filing the physical-disc failure as a Chromium issue, extend the
license-clean adjacent test into an exact reduction:

1. Extract the first failing recovery access unit and the minimum following
   dependency graph, retaining SPS/PPS and timestamps.
2. Reproduce the failing MMCO/recovery shape with generated content; do not
   redistribute the current disc-derived diagnostic captures without separate
   permission.
3. Extend the committed license-clean `VideoDecoder` test with an
   identical-VCL cold start with and without the synthetic SPS/PPS prefix, plus
   the earlier-preroll path.
4. Run with `hardwareAcceleration` set separately to `prefer-hardware`,
   `prefer-software`, and the default, and capture Chromium's selected decoder
   name from media diagnostics.
5. Retest current Chrome stable/Canary and at least one other OS/GPU. Record
   whether the failure follows Chromium's shared parser or a platform backend.
6. Attach the minimized stream, exact Chromium version, decoder name, the first
   failing AU index, and the successful earlier-preroll comparison.

Until that reduction exists, the correct project statement is “probable
Chromium/platform recovery-point bug, mitigated without disabling native
WebCodecs,” not “proven Chromium conformance bug.”
