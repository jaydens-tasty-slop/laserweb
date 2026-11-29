#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
destination=${1:-}

if [[ -z "$destination" ]]; then
  echo "usage: $0 DESTINATION" >&2
  exit 2
fi
if [[ -e "$destination" ]]; then
  echo "destination already exists: $destination" >&2
  exit 2
fi

python3 "$repo_root/build/wasm/verify_vendor.py" verify
mkdir -p "$destination"

for component in libdvdread libdvdnav libbluray ffmpeg; do
  source_tree="$repo_root/third_party/src/$component"
  patch_dir="$repo_root/third_party/patches/$component"
  target_tree="$destination/$component"
  cp -a "$source_tree" "$target_tree"

  while IFS= read -r patch_name || [[ -n "$patch_name" ]]; do
    [[ -z "$patch_name" || "$patch_name" == \#* ]] && continue
    patch_file="$patch_dir/$patch_name"
    if ! report=$(patch --batch --forward --fuzz=0 --dry-run -p1 -d "$target_tree" <"$patch_file" 2>&1); then
      echo "$report" >&2
      exit 1
    fi
    if grep -Eiq 'offset|fuzz' <<<"$report"; then
      echo "patch requires offset or fuzz: $patch_file" >&2
      echo "$report" >&2
      exit 1
    fi
    if ! report=$(patch --batch --forward --fuzz=0 -p1 -d "$target_tree" <"$patch_file" 2>&1); then
      echo "$report" >&2
      exit 1
    fi
    if grep -Eiq 'offset|fuzz' <<<"$report"; then
      echo "patch applied with offset or fuzz: $patch_file" >&2
      echo "$report" >&2
      exit 1
    fi
  done <"$patch_dir/series"
done
