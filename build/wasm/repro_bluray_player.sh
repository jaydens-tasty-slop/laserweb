#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-"$repo_root/build/wasm/out"}
if [[ -e "$destination" ]] && find "$destination" -mindepth 1 -print -quit | grep -q .; then
  echo "destination must be absent or empty: $destination" >&2
  exit 2
fi
mkdir -p "$destination"

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-bluray-player-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/first" "$work/second"
"$repo_root/build/wasm/build_bluray_player.sh" "$work/first"
"$repo_root/build/wasm/build_bluray_player.sh" "$work/second"

for artifact in bluray-player.mjs bluray-player.wasm bluray-player.imports \
                bluray-player.components bluray-player.license libavformat.a \
                libavcodec.a libavutil.a libbluray.a libudfread.a SHA256SUMS; do
  if ! cmp -s "$work/first/$artifact" "$work/second/$artifact"; then
    echo "non-reproducible Blu-ray player artifact: $artifact" >&2
    exit 1
  fi
done
cp "$work/first/"* "$destination/"
echo "two clean Blu-ray player WASM builds are byte-identical"
