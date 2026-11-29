#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)

for program in python3 clang llvm-ar llvm-nm; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required native-check tool is missing: $program" >&2
    exit 2
  fi
done

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-native.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"

dvdread="$work/source/libdvdread"
dvdnav="$work/source/libdvdnav"
dvdread_config="$repo_root/build/wasm/include/libdvdread"
dvdnav_config="$repo_root/build/wasm/include/libdvdnav"
objects="$work/objects"
mkdir -p "$objects/dvdread" "$objects/dvdnav"

common_flags=(
  -Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections
  -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration
  "-ffile-prefix-map=$work=/laserweb-native-build"
  "-ffile-prefix-map=$repo_root=/laserweb"
  -D_DEFAULT_SOURCE -D_LARGEFILE64_SOURCE
)
dvdread_flags=(
  "${common_flags[@]}" -std=c11 -DDVDREAD_API_EXPORT
  -DLASERWEB_DVDREAD_CLEAR_ONLY=1
  -I"$dvdread_config" -I"$dvdread" -I"$dvdread/src" -I"$dvdread/src/dvdread"
)
dvdnav_flags=(
  "${common_flags[@]}" -std=c17 -DHAVE_CONFIG_H -DDVDNAV_API_EXPORT
  -I"$dvdnav_config" -I"$dvdread_config"
  -I"$dvdnav" -I"$dvdnav/src" -I"$dvdnav/src/dvdnav" -I"$dvdnav/src/vm"
  -I"$dvdread/src"
)

dvdread_sources=(
  bitreader.c dvd_input.c dvd_reader.c dvd_udf.c ifo_print.c ifo_read.c
  logger.c md5.c nav_print.c nav_read.c file/file_posix.c
)
dvdnav_sources=(
  dvdnav.c highlight.c logger.c navigation.c read_cache.c searching.c settings.c
  vm/decoder.c vm/getset.c vm/play.c vm/vm.c vm/vmcmd.c vm/vmget.c
)

dvdread_objects=()
for source in "${dvdread_sources[@]}"; do
  object="$objects/dvdread/${source//\//_}.o"
  clang "${dvdread_flags[@]}" -c "$dvdread/src/$source" -o "$object"
  dvdread_objects+=("$object")
done
llvm-ar rcsD "$work/libdvdread.a" "${dvdread_objects[@]}"

dvdnav_objects=()
for source in "${dvdnav_sources[@]}"; do
  object="$objects/dvdnav/${source//\//_}.o"
  clang "${dvdnav_flags[@]}" -c "$dvdnav/src/$source" -o "$object"
  dvdnav_objects+=("$object")
done
llvm-ar rcsD "$work/libdvdnav.a" "${dvdnav_objects[@]}"

undefined_symbols="$work/undefined-symbols.txt"
llvm-nm --undefined-only "$work/libdvdread.a" "$work/libdvdnav.a" >"$undefined_symbols"
forbidden='libdvdcss|dvdcss_(open_stream|open|close|seek|read|crack)|dlopen|dlsym|dlclose|aacs|bdplus|bd_j|bdj|nonfree|/dev/tty'
if grep -Eiq "$forbidden" "$undefined_symbols"; then
  echo "forbidden dependency symbol in native DVD archives" >&2
  grep -Ei "$forbidden" "$undefined_symbols" >&2
  exit 1
fi

strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -n "$strings_tool" ]]; then
  archive_strings="$work/archive-strings.txt"
  "$strings_tool" "$work/libdvdread.a" "$work/libdvdnav.a" >"$archive_strings"
  if grep -Eiq "$forbidden|DVDCSS_(METHOD|VERBOSE)" "$archive_strings"; then
    echo "forbidden dependency/loader string in native DVD archives" >&2
    grep -Ei "$forbidden|DVDCSS_(METHOD|VERBOSE)" "$archive_strings" >&2
    exit 1
  fi
else
  echo "required archive scanner is missing: llvm-strings or strings" >&2
  exit 2
fi

clang "${common_flags[@]}" -std=c17 -DLASERWEB_NATIVE_SMOKE_MAIN=1 \
  -I"$dvdread_config" -I"$dvdnav_config" \
  -I"$dvdread/src" -I"$dvdnav/src" \
  "$repo_root/build/wasm/dvd_smoke.c" \
  -Wl,--gc-sections -Wl,--start-group "$work/libdvdnav.a" "$work/libdvdread.a" \
  -Wl,--end-group -pthread -o "$work/dvd-smoke"
"$work/dvd-smoke"

clang_version=$(clang --version)
printf 'native compiler: %s\n' "${clang_version%%$'\n'*}"
printf 'native DVD compile/link/callback check passed: %d translation units (%d libdvdread, %d libdvdnav)\n' \
  "$(( ${#dvdread_sources[@]} + ${#dvdnav_sources[@]} ))" \
  "${#dvdread_sources[@]}" "${#dvdnav_sources[@]}"
