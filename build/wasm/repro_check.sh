#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-"$repo_root/build/wasm/out"}
if [[ -e "$destination" ]] && find "$destination" -mindepth 1 -print -quit | grep -q .; then
  echo "destination must be absent or empty: $destination" >&2
  exit 2
fi
mkdir -p "$destination"

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-wasm-repro.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/first" "$work/second"
"$repo_root/build/wasm/build_dvd.sh" "$work/first"
"$repo_root/build/wasm/build_dvd.sh" "$work/second"

for artifact in dvd-smoke.mjs dvd-smoke.wasm dvd-smoke.imports \
                libdvdnav.a libdvdread.a SHA256SUMS; do
  if ! cmp -s "$work/first/$artifact" "$work/second/$artifact"; then
    echo "non-reproducible artifact: $artifact" >&2
    exit 1
  fi
done
cp "$work/first/"* "$destination/"
echo "two clean DVD WASM builds are byte-identical"
