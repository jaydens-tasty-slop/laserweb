#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-"$repo_root/build/wasm/out"}
if [[ -e "$destination" ]] && find "$destination" -mindepth 1 -print -quit | grep -q .; then
  echo "destination must be absent or empty: $destination" >&2
  exit 2
fi
mkdir -p "$destination"

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-h264-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/first" "$work/second"
"$repo_root/build/wasm/build_ffmpeg_h264_decoder.sh" "$work/first"
"$repo_root/build/wasm/build_ffmpeg_h264_decoder.sh" "$work/second"

for artifact in ffmpeg-h264-decoder.mjs ffmpeg-h264-decoder.wasm \
                ffmpeg-h264-decoder.imports ffmpeg-h264-decoder.components \
                ffmpeg-h264-decoder.license libavcodec.a libavutil.a SHA256SUMS; do
  if ! cmp -s "$work/first/$artifact" "$work/second/$artifact"; then
    echo "non-reproducible H.264 fallback artifact: $artifact" >&2
    exit 1
  fi
done
cp "$work/first/"* "$destination/"
echo "two clean FFmpeg H.264 fallback WASM builds are byte-identical"
