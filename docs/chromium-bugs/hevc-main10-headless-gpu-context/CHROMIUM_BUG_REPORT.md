# Linux headless HEVC Main10 WebCodecs loses GPU context

Apple's public [Bip Bop HEVC sample](https://developer.apple.com/streaming/examples/)
decodes successfully in a normal window, but fails headless with
`EncodingError: Decoding error.` and a GPU process restart.

| Browser (tested 2026-10-04) | Headless | Headed |
| --- | --- | --- |
| Arch Chromium 153.0.8010.52 | Partial output, then EncodingError | 60/60 frames, flush OK |
| Google Chrome Canary 157.0.8084.0 | Partial output, then EncodingError | 60/60 frames, flush OK |
| Firefox 157.0, HEVC WebCodecs enabled | Not tested | 60/60 frames, flush OK (VA-API hardware) |

Firefox's enabled test uses `dom.media.webcodecs.h265.enabled=true`.

## Reproduce

Attach [minimal-repro.html](minimal-repro.html). It embeds the first 60 frames
of Apple's 1920x1080 Main10 stream, copied without re-encoding, and FFprobe's
packet sizes. It runs locally without a server, helper scripts or additional files.
Every output frame is closed immediately; no rendering is performed.

Replace the file path below with the downloaded HTML's absolute path:

```sh
chromium --headless=new --user-data-dir="$(mktemp -d)" \
  --use-gl=angle --use-angle=gl --enable-clear-hevc-for-testing \
  --enable-logging=stderr file:///absolute/path/minimal-repro.html
chromium --user-data-dir="$(mktemp -d)" \
  --use-gl=angle --use-angle=gl --enable-clear-hevc-for-testing \
  --enable-logging=stderr file:///absolute/path/minimal-repro.html
firefox --no-remote --profile "$(mktemp -d)" file:///absolute/path/minimal-repro.html
```

Repeat with `google-chrome-canary`. Stop the headless process with Ctrl-C
after the GPU error appears. The headed page displays its result as JSON.
In the fresh Firefox window, set the Boolean preference
`dom.media.webcodecs.h265.enabled` to `true` in `about:config`, then reload
the HTML to run the enabled test.

Expected: configuration supported, 60 frames decoded, flush succeeds.
Actual headless: partial output followed by this GPU error:

```text
Could not find SharedImageBackingFactory with params: usage: Gles2Read|RasterRead|DisplayRead, format: BGRA_8888, share_between_threads: 0, gmb_type: platform, size: 1920x1080, debug_label: MailboxVideoFrameConverter
Restarting GPU process due to unrecoverable error. Context was lost.
DecoderStatus::5
GPU process exited unexpectedly: exit_code=8704
```

Headless selects `VaapiImageProcessor`; headed logs `No ImageProcessor needed`.
Native FFmpeg VA-API decoding also succeeds for all 60 frames.
This suggests a headless frame-conversion/shared-image failure; the exact
cause is unconfirmed. Tests explicitly enable the clear-HEVC testing flag.

## Environment

- Arch Linux rolling, x86_64; running kernel `7.2.7-arch1-1`; KDE Plasma Wayland.
- AMD Ryzen 9 5950X; Radeon RX 9070 XT 16 GB, PCI `1002:7550` rev `c0`, subsystem `1849:5417`.
- `amdgpu`, DRM 3.64; Mesa `26.2.4-arch1.1`, radeonsi/gfx1201/ACO; accelerated OpenGL 4.6 / GLES 3.2.
- Packages: Mesa `1:26.2.4-1`, libva `2.24.1-1`, libdrm `2.4.134-1`, AMD firmware `20260916-1`, FFmpeg `2:9.0.2-2`.
- Browser packages: Chromium `153.0.8010.52-1`; Chrome Canary `157.0.8084.0-1`; Firefox `157.0-1`. Chromium revision: `78e5e45d4bb41035e17ea4da2cc257f496416ac9`.
- No automation driver is required. Config: `hvc1.2.4.L123.B0`, 1920x1080, `prefer-hardware`, Annex B.

Embedded HEVC: 824,684 bytes; SHA-256
`6ae2a477328dd3738867e80437c1775390cf15661814ec5336447d40a8078de9`.
[Source rendition](https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_adv_example_hevc/v18/prog_index.m3u8).

## Post

Open [Chromium's issue form](https://issues.chromium.org/new), search for
`MailboxVideoFrameConverter headless`, then paste this report and attach the
HTML. Suggested component: `Internals>GPU>Video`; OS: Linux.
Include the [Chromium log](artifacts/2026-10-04/apple-chromium-headless.txt)
and [Canary log](artifacts/2026-10-04/apple-canary-headless.txt).
