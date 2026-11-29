#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-"$repo_root/build/wasm/out"}
if [[ -e "$destination" ]] && find "$destination" -mindepth 1 -print -quit | grep -q .; then
  echo "destination must be absent or empty: $destination" >&2
  exit 2
fi
mkdir -p "$destination"

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-dvd-player-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/first" "$work/second"
"$repo_root/build/wasm/build_dvd_player.sh" "$work/first"
"$repo_root/build/wasm/build_dvd_player.sh" "$work/second"

for artifact in dvd-player.mjs dvd-player.wasm dvd-player.imports \
                dvd-player.components dvd-player.license libavformat.a \
                libavcodec.a libavutil.a libdvdnav.a libdvdread.a SHA256SUMS; do
  if ! cmp -s "$work/first/$artifact" "$work/second/$artifact"; then
    echo "non-reproducible DVD player artifact: $artifact" >&2
    exit 1
  fi
done
cp "$work/first/"* "$destination/"
echo "two clean DVD player WASM builds are byte-identical"
