# Chromium bugs found while building LASERWEB

Standalone writeups and reproductions. Neither depends on LASERWEB's player.

| Bug | Writeup | Reproduction |
| --- | --- | --- |
| Linux headless Chromium loses the GPU context decoding HEVC Main10 with WebCodecs | [hevc-main10-headless-gpu-context/CHROMIUM_BUG_REPORT.md](hevc-main10-headless-gpu-context/CHROMIUM_BUG_REPORT.md) | [minimal-repro.html](hevc-main10-headless-gpu-context/minimal-repro.html) |
| WebCodecs `VideoDecoder` fails when started at an H.264 recovery-point access unit | [h264-recovery-point-seek/RESEARCH.md](h264-recovery-point-seek/RESEARCH.md) | [h264-recovery-point-seek/README.md](h264-recovery-point-seek/README.md) |
