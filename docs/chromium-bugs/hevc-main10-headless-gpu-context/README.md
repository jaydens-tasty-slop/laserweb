# Chromium HEVC WebCodecs decode repro

This directory is an application-independent repro for Chromium's HEVC
Main10 WebCodecs behavior. It uses the deterministic, clear UHD fixture and the
exact access units emitted by LASERWEB's parser-only Blu-ray module. It does
not contact a LASERWEB server or a physical drive.

The current evidence, versions, public Apple sample control and filing
instructions are in [`CHROMIUM_BUG_REPORT.md`](CHROMIUM_BUG_REPORT.md).
The earlier investigation is retained in
[`CHROMIUM_HEVC_WEBCODECS_FINDINGS.md`](CHROMIUM_HEVC_WEBCODECS_FINDINGS.md).

## Minimal repro (no browser driver required)

[minimal-repro.html](minimal-repro.html) is a single self-contained file with
Apple's public Main10 sample embedded. Open it directly using the browser
commands in [the report](CHROMIUM_BUG_REPORT.md). Headless Chromium 153 and
Canary 157 fail with GPU context loss on the tested AMD/Mesa host; headed
runs decode all 60 frames. No server, Python runner or separate media file
is required.

Firefox control (HEVC WebCodecs preference required on tested Firefox 157):

```sh
python3 docs/chromium-bugs/hevc-main10-headless-gpu-context/run_firefox_probe.py \
  --headed --firefox-pref=dom.media.webcodecs.h265.enabled=true \
  --expect=success
```

## Original parser-based probe

Run the deterministic parser test:

```sh
node --test docs/chromium-bugs/hevc-main10-headless-gpu-context/annexb_test.mjs
```

Regenerate the exact packet stream after changing the source fixture/module:

```sh
node docs/chromium-bugs/hevc-main10-headless-gpu-context/extract_laserweb_fixture.mjs \
  build/wasm/fixtures/bluray-player-uhd-hevc.iso \
  docs/chromium-bugs/hevc-main10-headless-gpu-context/fixtures/laserweb-exact.hevc
```

Run Chromium with the Linux clear-HEVC test feature that made the exact
configuration report supported on the test machine:

```sh
python3 docs/chromium-bugs/hevc-main10-headless-gpu-context/run_probe.py \
  --browser-arg=--use-gl=angle \
  --browser-arg=--use-angle=gl \
  --browser-arg=--enable-clear-hevc-for-testing \
  --expect=any
```

Useful controlled variants include `--count=8`, `--count=12`,
`--timestamps=sequential`, `--timestamps=dts`, `--pace=one-at-a-time`,
`--strip=aud`, `--strip=sei`, `--codec=hvc1.2.4.H153.90`, and
`--hardware=prefer-software`.

`hardwareAcceleration` is only a WebCodecs preference. The report records the
returned support configuration and observed frames; it does not claim which
decoder implementation Chromium selected.
