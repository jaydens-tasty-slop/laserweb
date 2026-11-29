#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
generated=${1:-}
raw=${2:-}
if [[ -z "$generated" || -z "$raw" || ! -f "$generated" || ! -f "$raw" ]]; then
  echo "usage: $0 FFMPEG-AUDIO-DECODER.mjs FFMPEG-AUDIO-DECODER.wasm" >&2
  exit 2
fi
for program in ffmpeg dd node; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required compressed audio fixture tool is missing: $program" >&2
    exit 2
  fi
done

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-audio-packets.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.032' \
  -ac 2 -c:a ac3 -b:a 192k -f ac3 -y "$work/ac3.ac3"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.032' \
  -ac 2 -c:a eac3 -b:a 192k -f eac3 -y "$work/eac3.eac3"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.024' \
  -ac 2 -c:a mp2 -b:a 192k -f mp2 -y "$work/mp2.mp2"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.021333' \
  -ac 2 -c:a dca -strict -2 -b:a 768k -f dts -y "$work/dts.dts"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.02' \
  -ac 2 -c:a truehd -strict -2 -f truehd -y "$work/truehd-stream.thd"
dd if="$work/truehd-stream.thd" of="$work/truehd.thd" \
  bs=1 count=114 status=none

fixtures=(
  3 "$work/ac3.ac3"
  4 "$work/eac3.eac3"
  5 "$work/truehd.thd"
  7 "$work/mp2.mp2"
  8 "$work/dts.dts"
)
node "$repo_root/build/wasm/ffmpeg_audio_decoder_test.mjs" \
  generated "$generated" "${fixtures[@]}"
node "$repo_root/build/wasm/ffmpeg_audio_decoder_test.mjs" \
  raw "$raw" "${fixtures[@]}"
