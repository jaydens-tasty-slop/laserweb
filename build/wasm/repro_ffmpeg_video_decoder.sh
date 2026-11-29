#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/repro-out"}
if [[ -e "$output" ]]; then
  echo "repro output already exists: $output" >&2
  exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-video-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
"$repo_root/build/wasm/build_ffmpeg_video_decoder.sh" "$work/first"
"$repo_root/build/wasm/build_ffmpeg_video_decoder.sh" "$work/second"
for artifact in ffmpeg-video-decoder.mjs ffmpeg-video-decoder.wasm \
                ffmpeg-video-decoder.imports ffmpeg-video-decoder.components \
                ffmpeg-video-decoder.license libavcodec.a libavutil.a SHA256SUMS; do
  cmp "$work/first/$artifact" "$work/second/$artifact"
done
mkdir -p "$output"
cp "$work/first/"* "$output/"
