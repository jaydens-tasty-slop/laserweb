#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in python3 emcc emar emnm node sha256sum cmp diff grep sed wc; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required build tool is missing: $program" >&2
    exit 2
  fi
done
wasm_dis=$(command -v wasm-dis || true)
if [[ -z "$wasm_dis" ]]; then
  emcc_path=$(command -v emcc)
  emscripten_root=$(cd -- "$(dirname -- "$emcc_path")/.." && pwd)
  wasm_dis="$emscripten_root/bin/wasm-dis"
fi
if [[ ! -x "$wasm_dis" ]]; then
  echo "required build tool is missing: wasm-dis" >&2
  exit 2
fi
emcc_version=$(emcc -dumpversion)
if [[ "$emcc_version" != "$expected_emscripten" ]]; then
  echo "emcc must be version $expected_emscripten" >&2
  echo "$emcc_version" >&2
  exit 2
fi

mkdir -p "$output"
if find "$output" -mindepth 1 -print -quit | grep -q .; then
  echo "output directory must be empty: $output" >&2
  exit 2
fi

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
export EM_CACHE="$work/em-cache"
mkdir -p "$EM_CACHE"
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
  "-ffile-prefix-map=$work=/laserweb-build"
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
  emcc "${dvdread_flags[@]}" -c "$dvdread/src/$source" -o "$object"
  dvdread_objects+=("$object")
done
emar rcs "$output/libdvdread.a" "${dvdread_objects[@]}"

dvdnav_objects=()
for source in "${dvdnav_sources[@]}"; do
  object="$objects/dvdnav/${source//\//_}.o"
  emcc "${dvdnav_flags[@]}" -c "$dvdnav/src/$source" -o "$object"
  dvdnav_objects+=("$object")
done
emar rcs "$output/libdvdnav.a" "${dvdnav_objects[@]}"

emcc "${common_flags[@]}" -std=c17 \
  -I"$dvdread_config" -I"$dvdnav_config" \
  -I"$dvdread/src" -I"$dvdnav/src" \
  "$repo_root/build/wasm/dvd_smoke.c" \
  -Wl,--whole-archive "$output/libdvdnav.a" "$output/libdvdread.a" -Wl,--no-whole-archive \
  -Wl,--gc-sections --no-entry \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=201326592 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebDVD \
  "-sEXPORTED_FUNCTIONS=['_laserweb_dvdread_version_code','_laserweb_dvdnav_version_code','_laserweb_dvdnav_stream_probe']" \
  "-sEXPORTED_RUNTIME_METHODS=[]" \
  -o "$output/dvd-smoke.mjs"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libdvdread.a" "$output/libdvdnav.a" >"$undefined_symbols"
forbidden='libdvdcss|dvdcss_(open_stream|open|close|seek|read|crack)|dlopen|dlsym|dlclose|aacs|bdplus|bd_j|bdj|nonfree|/dev/tty'
if grep -Eiq "$forbidden" "$undefined_symbols"; then
  echo "forbidden dependency symbol in DVD archives" >&2
  grep -Ei "$forbidden" "$undefined_symbols" >&2
  exit 1
fi

strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -n "$strings_tool" ]]; then
  archive_strings="$work/archive-strings.txt"
  "$strings_tool" "$output/libdvdread.a" "$output/libdvdnav.a" >"$archive_strings"
  if grep -Eiq "$forbidden|DVDCSS_(METHOD|VERBOSE)" "$archive_strings"; then
    echo "forbidden dependency/loader string in DVD archives" >&2
    grep -Ei "$forbidden|DVDCSS_(METHOD|VERBOSE)" "$archive_strings" >&2
    exit 1
  fi
else
  echo "required archive scanner is missing: llvm-strings or strings" >&2
  exit 2
fi

"$wasm_dis" "$output/dvd-smoke.wasm" -o "$work/dvd-smoke.wat"
if grep -Eiq "$forbidden|DVDCSS_(METHOD|VERBOSE)" "$work/dvd-smoke.wat"; then
  echo "forbidden dependency/loader text in DVD WebAssembly" >&2
  exit 1
fi
import_lines="$work/dvd-smoke-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/dvd-smoke.wat" >"$import_lines"
# Binaryen gives each imported function a generated local $fimport$N name.
# Remove only that unstable local name while preserving order, duplicates,
# import kind, parameters, and result types. Fail if a future non-function or
# differently formatted import cannot be normalized instead of silently
# omitting it from the lock.
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/dvd-smoke.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/dvd-smoke.imports") ]]; then
  echo "DVD WebAssembly has an unsupported or unnormalized import form" >&2
  diff -u "$import_lines" "$output/dvd-smoke.imports" >&2 || true
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_imports.txt" \
    "$output/dvd-smoke.imports"; then
  echo "DVD WebAssembly import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_imports.txt" \
    "$output/dvd-smoke.imports" >&2 || true
  exit 1
fi
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|pthread|emscripten_futex' \
    "$work/dvd-smoke.wat"; then
  echo "shared-memory/thread operation in DVD WebAssembly" >&2
  exit 1
fi

node "$repo_root/build/wasm/dvd_smoke_test.mjs" \
  "$output/dvd-smoke.mjs" "$output/dvd-smoke.wasm"

(
  cd "$output"
  sha256sum dvd-smoke.mjs dvd-smoke.wasm dvd-smoke.imports \
    libdvdnav.a libdvdread.a >SHA256SUMS
)
