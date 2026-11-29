#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-"$repo_root/build/wasm/out"}
if [[ -e "$destination" ]] && find "$destination" -mindepth 1 -print -quit | grep -q .; then
  echo "destination must be absent or empty: $destination" >&2
  exit 2
fi
mkdir -p "$destination"

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/first" "$work/second"
"$repo_root/build/wasm/build_ffmpeg.sh" "$work/first"
"$repo_root/build/wasm/build_ffmpeg.sh" "$work/second"

for artifact in ffmpeg-smoke.mjs ffmpeg-smoke.wasm ffmpeg-smoke.imports \
                ffmpeg-components.txt libavformat.a libavcodec.a libavutil.a \
                SHA256SUMS; do
  if ! cmp -s "$work/first/$artifact" "$work/second/$artifact"; then
    echo "non-reproducible FFmpeg artifact: $artifact" >&2
    exit 1
  fi
done
cp "$work/first/"* "$destination/"
echo "two clean FFmpeg WASM builds are byte-identical"
