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

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-bluray-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
export EM_CACHE="$work/em-cache"
mkdir -p "$EM_CACHE"
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"

bluray="$work/source/libbluray"
bluray_config="$repo_root/build/wasm/include/libbluray"
udfread_config="$repo_root/build/wasm/include/libudfread"
objects="$work/objects"
mkdir -p "$objects/libbluray" "$objects/libudfread"

common_flags=(
  -Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections
  -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration
  "-ffile-prefix-map=$work=/laserweb-bluray-build"
  "-ffile-prefix-map=$repo_root=/laserweb"
  -D_DEFAULT_SOURCE -D_POSIX_C_SOURCE=200809L
)
udfread_flags=(
  "${common_flags[@]}" -std=c99 -DHAVE_CONFIG_H=1
  -DLASERWEB_LIBBLURAY_CLEAR_ONLY=1
  -I"$udfread_config" -I"$udfread_config/udfread"
  -I"$bluray/contrib/libudfread"
  -I"$bluray/contrib/libudfread/src"
)
bluray_flags=(
  "${common_flags[@]}" -std=c99 -DHAVE_CONFIG_H=1 -DBLURAY_API_EXPORT
  -DLASERWEB_LIBBLURAY_CLEAR_ONLY=1
  -DLASERWEB_LIBBLURAY_SINGLE_THREAD=1
  -I"$bluray_config" -I"$bluray_config/libbluray"
  -I"$udfread_config" -I"$udfread_config/udfread"
  -I"$bluray" -I"$bluray/src" -I"$bluray/src/libbluray"
  -I"$bluray/src/libbluray/disc"
  -I"$bluray/contrib/libudfread/src"
)

udfread_sources=(
  default_blockinput.c ecma167.c udfread.c udfread-version.c
)
bluray_sources=(
  libbluray/bluray.c
  libbluray/register.c
  libbluray/bdj/bdj.c
  libbluray/bdj/bdjo_parse.c
  libbluray/bdnav/bdid_parse.c
  libbluray/bdnav/bdmv_parse.c
  libbluray/bdnav/clpi_parse.c
  libbluray/bdnav/extdata_parse.c
  libbluray/bdnav/index_parse.c
  libbluray/bdnav/meta_parse.c
  libbluray/bdnav/mpls_parse.c
  libbluray/bdnav/navigation.c
  libbluray/bdnav/sound_parse.c
  libbluray/bdnav/uo_mask.c
  libbluray/decoders/graphics_controller.c
  libbluray/decoders/graphics_processor.c
  libbluray/decoders/ig_decode.c
  libbluray/decoders/m2ts_demux.c
  libbluray/decoders/m2ts_filter.c
  libbluray/decoders/pes_buffer.c
  libbluray/decoders/pg_decode.c
  libbluray/decoders/rle.c
  libbluray/decoders/textst_decode.c
  libbluray/decoders/textst_render.c
  libbluray/disc/dec.c
  libbluray/disc/disc.c
  libbluray/disc/laserweb_sector_bridge.c
  libbluray/disc/properties.c
  libbluray/disc/udf_fs.c
  libbluray/hdmv/hdmv_vm.c
  libbluray/hdmv/mobj_parse.c
  libbluray/hdmv/mobj_print.c
  file/dir_posix.c
  file/dirs_xdg.c
  file/file.c
  file/file_posix.c
  file/filesystem.c
  file/mount.c
  util/array.c
  util/bits.c
  util/event_queue.c
  util/logging.c
  util/mutex.c
  util/refcnt.c
  util/strutl.c
  util/time.c
)

udfread_objects=()
for source in "${udfread_sources[@]}"; do
  object="$objects/libudfread/${source//\//_}.o"
  emcc "${udfread_flags[@]}" -c "$bluray/contrib/libudfread/src/$source" -o "$object"
  udfread_objects+=("$object")
done
emar rcs "$output/libudfread.a" "${udfread_objects[@]}"

bluray_objects=()
for source in "${bluray_sources[@]}"; do
  object="$objects/libbluray/${source//\//_}.o"
  emcc "${bluray_flags[@]}" -c "$bluray/src/$source" -o "$object"
  bluray_objects+=("$object")
done
emar rcs "$output/libbluray.a" "${bluray_objects[@]}"

emcc "${common_flags[@]}" -std=c99 \
  -I"$bluray_config" -I"$bluray/src" \
  "$repo_root/build/wasm/bluray_smoke.c" \
  -Wl,--start-group "$output/libbluray.a" "$output/libudfread.a" -Wl,--end-group \
  -Wl,--gc-sections --no-entry \
  --js-library "$repo_root/build/wasm/bluray_sector_bridge.js" \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=201326592 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebBluray \
  "-sEXPORTED_FUNCTIONS=['_laserweb_bluray_version_code','_laserweb_bluray_stream_probe','_laserweb_bluray_sector_bridge_probe','_laserweb_bluray_protection_marker_probe','_laserweb_bluray_property_storage_probe','_laserweb_bluray_positive_stream_probe','_laserweb_bluray_disc_probe','_laserweb_bluray_disc_probe_title_count','_laserweb_bluray_disc_probe_main_title']" \
  "-sEXPORTED_RUNTIME_METHODS=[]" \
  -o "$output/bluray-smoke.mjs"

archive_symbols="$work/archive-symbols.txt"
emnm "$output/libbluray.a" "$output/libudfread.a" >"$archive_symbols"
forbidden_symbols='(^|[^[:alnum:]_])(dlopen|dlsym|dlclose|JNI_CreateJavaVM|JNI_GetCreatedJavaVMs|pthread_[[:alnum:]_]*|bdpriv_(aacs|bdplus)_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)([^[:alnum:]_]|$)'
if grep -Eiq "$forbidden_symbols" "$archive_symbols"; then
  echo "forbidden optional dependency symbol in Blu-ray archives" >&2
  grep -Ei "$forbidden_symbols" "$archive_symbols" >&2
  exit 1
fi
forbidden_stdio_logging_symbols='(^|[^[:alnum:]_])(fopen|freopen|fdopen|fileno|fprintf|vfprintf|printf|vprintf|fwrite|fputs|puts|putchar|perror)([^[:alnum:]_]|$)'
if grep -Eiq "$forbidden_stdio_logging_symbols" "$archive_symbols"; then
  echo "stdio logging symbol in clear-only Blu-ray archives" >&2
  grep -Ei "$forbidden_stdio_logging_symbols" "$archive_symbols" >&2
  exit 1
fi

strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required archive scanner is missing: llvm-strings or strings" >&2
  exit 2
fi
archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libbluray.a" "$output/libudfread.a" >"$archive_strings"
forbidden_text='libaacs|libbdplus|libmmbd|libjvm|JNI_CreateJavaVM|LIBAACS_PATH|LIBBDPLUS_PATH|KEYDB[.]cfg|keyfile[_ -]?path'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden optional dependency text in Blu-ray archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi
forbidden_logging_text='BD_DEBUG_FILE|BD_DEBUG_MASK|UDFREAD_LOG|UDFREAD_TRACE|udfread (ERROR|LOG|TRACE)|ecma:'
if grep -Eiq "$forbidden_logging_text" "$archive_strings"; then
  echo "stdio diagnostic path in clear-only Blu-ray archives" >&2
  grep -Ei "$forbidden_logging_text" "$archive_strings" >&2
  exit 1
fi
if grep -Fq '/bluray/properties/' "$archive_strings"; then
  echo "local playlist-property path in clear-only Blu-ray archives" >&2
  exit 1
fi

"$wasm_dis" "$output/bluray-smoke.wasm" -o "$work/bluray-smoke.wat"
if grep -Eiq "$forbidden_text|$forbidden_symbols" "$work/bluray-smoke.wat"; then
  echo "forbidden optional dependency text or symbol in Blu-ray WebAssembly" >&2
  exit 1
fi
import_lines="$work/bluray-smoke-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/bluray-smoke.wat" >"$import_lines"
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/bluray-smoke.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/bluray-smoke.imports") ]]; then
  echo "Blu-ray WebAssembly has an unsupported or unnormalized import form" >&2
  diff -u "$import_lines" "$output/bluray-smoke.imports" >&2 || true
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_bluray_imports.txt" \
    "$output/bluray-smoke.imports"; then
  echo "Blu-ray WebAssembly import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_bluray_imports.txt" \
    "$output/bluray-smoke.imports" >&2 || true
  exit 1
fi
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|pthread|emscripten_futex' \
    "$work/bluray-smoke.wat"; then
  echo "shared-memory/thread operation in Blu-ray WebAssembly" >&2
  exit 1
fi

node "$repo_root/build/wasm/bluray_smoke_test.mjs" \
  "$output/bluray-smoke.mjs" "$output/bluray-smoke.wasm" \
  "$repo_root/build/wasm/fixtures/bluray-minimal.iso"
node "$repo_root/build/wasm/bluray_sector_device_test.mjs" \
  "$output/bluray-smoke.mjs" "$output/bluray-smoke.wasm" \
  "$repo_root/build/wasm/fixtures/bluray-minimal.iso"

(
  cd "$output"
  sha256sum bluray-smoke.mjs bluray-smoke.wasm bluray-smoke.imports \
    libbluray.a libudfread.a >SHA256SUMS
)
