# Chromium H.264 recovery-point WebCodecs repro

This directory is a standalone, license-clean Chromium experiment. It uses
only generated black H.264 pictures and does not contain bytes captured from a
disc. It does not import LASERWEB's player, transport, demuxer, Worker, or test
harness.

## What it proves

In Chromium 151.0.7922.137 on Linux, a fresh `VideoDecoder` accepted the first
non-IDR recovery-point access unit synchronously as a `key` chunk. A sequence
that included the post-recovery open-GOP leading pictures then produced zero
frames and called its asynchronous error callback. Omitting relative
access-unit indexes 1 and 2 submitted and output 24 pictures and let the same
decoder configuration flush successfully.

That omission is a diagnostic A/B, not a recommended decoder algorithm. H.264
recovery correctness is defined in output order: pictures before the recovery
point need not be displayed as correct, but that alone does not show that their
encoded access units are safe to withhold from the decoder. A player should
normally decode preroll and suppress unwanted output unless it has separately
proved an access unit unnecessary to later decoder state.

That omission is a diagnostic A/B, not a recommended decoder algorithm. H.264
recovery correctness is defined in output order: pictures before the recovery
point need not be displayed as correct, but that alone does not show that their
encoded access units are safe to withhold from the decoder. A player should
normally decode preroll and suppress unwanted output unless it has separately
proved an access unit unnecessary to later decoder state.

This is a related recovery-boundary failure, not a reproduction of the exact
physical-disc failure documented in `RESEARCH.md`.
The physical-disc path under test had already withheld encoded pictures whose
PTS preceded its recovery anchor, yet one real-disc recovery point still
failed. The generated fixture therefore proves that Chromium can turn one
class of decodable recovery-boundary dependency into a fatal WebCodecs error.
It does not prove that the same missing-reference operation causes the
post-filter disc failure, nor does it establish a WebCodecs specification
violation.

`hardwareAcceleration: "prefer-software"` and `"prefer-hardware"` are
user-agent preferences. A result under either setting is not proof of the
decoder implementation Chromium selected without separate decoder telemetry.

## Verify the fixture and parser

From this directory:

```sh
node --test annexb_test.mjs
node generate_fixture.mjs verify
python3 -m unittest -v run_probe_test
```

The 1,396-byte committed fixture is deterministically cut from the repository's
CC0 generated open-GOP fixture. `generate_fixture.mjs` checks both SHA-256
digests, exact access-unit counts, and the recovery-point fields before it will
write or verify anything. To demonstrate the derivation without overwriting
the committed file:

```sh
node generate_fixture.mjs generate \
  ../fixtures/ffmpeg-h264-open-gop-recovery.h264 /tmp/recovery-leading.h264
cmp fixtures/recovery-leading.h264 /tmp/recovery-leading.h264
```

The full source fixture can itself be regenerated with the pinned FFmpeg/x264
recipe at `../generate_ffmpeg_h264_recovery_fixture.py`.

## Run manually

Serve this directory from a loopback origin (WebCodecs is unavailable from a
plain `file:` URL):

```sh
python3 -m http.server --bind 127.0.0.1 8000
```

Then open these URLs in Chromium:

- `http://127.0.0.1:8000/` — submit all 26 access units; expected
  `outcome: "async-error"` on the tested Chromium build.
- `http://127.0.0.1:8000/?drop=1%2C2` — omit the two presentation-leading
  pictures; expected `outcome: "success"`.
- Add `&hardware=prefer-software` to record a software preference, while
  retaining the telemetry caveat above.

The page publishes the complete JSON object as
`window.recoveryProbeResult`. Query parameters also support `sample`, `start`,
`count`, `drop`, `codec`, `width`, `height`, and `hardware` for controlled
experiments.

The accompanying Python runner provides an automated command-line form of the
same test. It uses only the standard library, creates a temporary loopback
document root, and talks directly to ChromeDriver:

```sh
python3 run_probe.py --expect async-error
python3 run_probe.py --drop-relative 1,2 --expect success
```

The uncut generated source supplies a useful byte-identical warm/cold
differential. The first command below decodes all 48 pictures beginning with
the IDR. The second creates a fresh decoder at access unit 22; its first AU is
byte-for-byte the same recovery AU that succeeded in the warm run:

```sh
python3 run_probe.py \
  --sample ../fixtures/ffmpeg-h264-open-gop-recovery.h264 \
  --expect success
python3 run_probe.py \
  --sample ../fixtures/ffmpeg-h264-open-gop-recovery.h264 \
  --start 22 --expect async-error
```

On the tested Chromium build the warm run submitted and output all 48 pictures
and flushed; the cold run produced no output and reported asynchronous
`EncodingError`. This removes mutation of the later source bytes as an
explanation for the generated failure. It does not remove the leading-picture
boundary noted above or turn this into the exact physical-disc reduction.

Run `python3 run_probe.py --help` for browser/driver paths, codec dimensions,
hardware preference hints, and other controlled options.
