#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/repro-audio-out"}
if [[ -e "$output" ]]; then
  echo "repro output already exists: $output" >&2
  exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-audio-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
"$repo_root/build/wasm/build_ffmpeg_audio_decoder.sh" "$work/first"
"$repo_root/build/wasm/build_ffmpeg_audio_decoder.sh" "$work/second"
for artifact in ffmpeg-audio-decoder.mjs ffmpeg-audio-decoder.wasm \
                ffmpeg-audio-decoder.imports \
                ffmpeg-audio-decoder.components \
                ffmpeg-audio-decoder.license libavcodec.a libavutil.a \
                libswresample.a SHA256SUMS; do
  cmp "$work/first/$artifact" "$work/second/$artifact"
done
mkdir -p "$output"
cp "$work/first/"* "$output/"
