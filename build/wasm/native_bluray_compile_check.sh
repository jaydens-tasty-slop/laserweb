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

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-bluray-native.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"
clang -std=c17 -Wall -Wextra -Werror -pedantic \
  -I"$repo_root/build/wasm" -I"$work/source/libbluray/src" \
  "$repo_root/build/wasm/bluray_h264_sps_test.c" \
  -o "$work/bluray-h264-sps-test"
"$work/bluray-h264-sps-test"

bluray="$work/source/libbluray"
bluray_config="$repo_root/build/wasm/include/libbluray"
udfread_config="$repo_root/build/wasm/include/libudfread"
objects="$work/objects"
mkdir -p "$objects/libbluray" "$objects/libudfread"

common_flags=(
  -Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections
  -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration
  "-ffile-prefix-map=$work=/laserweb-bluray-native-build"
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
  clang "${udfread_flags[@]}" -c "$bluray/contrib/libudfread/src/$source" -o "$object"
  udfread_objects+=("$object")
done
llvm-ar rcsD "$work/libudfread.a" "${udfread_objects[@]}"

bluray_objects=()
for source in "${bluray_sources[@]}"; do
  object="$objects/libbluray/${source//\//_}.o"
  clang "${bluray_flags[@]}" -c "$bluray/src/$source" -o "$object"
  bluray_objects+=("$object")
done
llvm-ar rcsD "$work/libbluray.a" "${bluray_objects[@]}"

undefined_symbols="$work/undefined-symbols.txt"
llvm-nm --undefined-only "$work/libbluray.a" "$work/libudfread.a" >"$undefined_symbols"
forbidden_symbols='(^|[^[:alnum:]_])(dlopen|dlsym|dlclose|JNI_CreateJavaVM|JNI_GetCreatedJavaVMs|pthread_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)([^[:alnum:]_]|$)'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden optional dependency symbol in native Blu-ray archives" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required archive scanner is missing: llvm-strings or strings" >&2
  exit 2
fi
archive_strings="$work/archive-strings.txt"
"$strings_tool" "$work/libbluray.a" "$work/libudfread.a" >"$archive_strings"
forbidden_text='libaacs|libbdplus|libmmbd|libjvm|JNI_CreateJavaVM|LIBAACS_PATH|LIBBDPLUS_PATH'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden optional dependency text in native Blu-ray archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

clang "${common_flags[@]}" -std=c99 -DLASERWEB_NATIVE_SMOKE_MAIN=1 \
  -I"$bluray_config" -I"$bluray/src" \
  "$repo_root/build/wasm/bluray_smoke.c" \
  -Wl,--gc-sections -Wl,--start-group "$work/libbluray.a" "$work/libudfread.a" \
  -Wl,--end-group -o "$work/bluray-smoke"
"$work/bluray-smoke"

clang_version=$(clang --version)
printf 'native compiler: %s\n' "${clang_version%%$'\n'*}"
printf 'native Blu-ray compile/link/callback check passed: %d translation units (%d libbluray, %d bundled libudfread)\n' \
  "$(( ${#bluray_sources[@]} + ${#udfread_sources[@]} ))" \
  "${#bluray_sources[@]}" "${#udfread_sources[@]}"
