#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in python3 emcc em++ emar emranlib emnm make node sha256sum \
               cmp diff grep sed sort uniq wc; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required FFmpeg build tool is missing: $program" >&2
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
  echo "required FFmpeg build tool is missing: wasm-dis" >&2
  exit 2
fi
strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required FFmpeg archive scanner is missing: llvm-strings or strings" >&2
  exit 2
fi
if [[ $(emcc -dumpversion) != "$expected_emscripten" ]]; then
  echo "emcc must be version $expected_emscripten" >&2
  emcc -dumpversion >&2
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

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ -z ${EM_CACHE:-} ]]; then
  export EM_CACHE="$work/em-cache"
fi
mkdir -p "$EM_CACHE"
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"
python3 "$repo_root/build/wasm/embed_ffmpeg_fixture.py" \
  "$repo_root/build/wasm/fixtures/ffmpeg-positive.mpg" \
  "$work/ffmpeg-fixture.c"

ffmpeg="$work/source/ffmpeg"
build="$work/build"
mkdir -p "$build"
cd "$build"
"$ffmpeg/configure" \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --strip=llvm-strip --enable-cross-compile --target-os=none --arch=wasm32 \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample \
  --disable-asm --disable-runtime-cpudetect --disable-everything \
  --enable-avutil --enable-avcodec --enable-avformat \
  --enable-decoder=mpeg2video,ac3 \
  --enable-demuxer=mpegps,mpegts \
  --enable-parser=mpegvideo,ac3 \
  --enable-static --disable-shared \
  --disable-gpl --disable-version3 --disable-nonfree \
  --enable-small --disable-debug --disable-stripping \
  --extra-cflags='-Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration' \
  --extra-ldflags='-Oz -Wl,--gc-sections'

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "FFmpeg configuration invariant failed: $name must be $value" >&2
    exit 1
  fi
}
for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_AVFORMAT 1' \
  'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' 'CONFIG_SWSCALE 0' \
  'CONFIG_SWRESAMPLE 0' 'CONFIG_GPL 0' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 1' \
  'HAVE_THREADS 0' 'HAVE_PTHREADS 0'; do
  read -r name value <<<"$setting"
  require_define config.h "$name" "$value"
done

grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$output/ffmpeg-components.txt"
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_components.txt" \
    "$output/ffmpeg-components.txt"; then
  echo "FFmpeg enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_components.txt" \
    "$output/ffmpeg-components.txt" >&2 || true
  exit 1
fi

make -j2
cp libavutil/libavutil.a libavcodec/libavcodec.a libavformat/libavformat.a \
  "$output/"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|pthread_[[:alnum:]_]*|emscripten_(futex|thread)_[[:alnum:]_]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden optional, thread, or network symbol in FFmpeg archives" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" >"$archive_strings"
forbidden_text='libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose|--enable-nonfree'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden dynamic-loader, decryption, or nonfree text in FFmpeg archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

emcc -Oz -g0 -std=c17 -I"$build" -I"$ffmpeg" \
  "$repo_root/build/wasm/ffmpeg_smoke.c" "$work/ffmpeg-fixture.c" \
  -Wl,--start-group "$output/libavformat.a" "$output/libavcodec.a" \
    "$output/libavutil.a" -Wl,--end-group \
  -Wl,--gc-sections --no-entry \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=268435456 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebFFmpeg \
  "-sEXPORTED_FUNCTIONS=['_laserweb_ffmpeg_version_code','_laserweb_ffmpeg_custom_avio_probe','_laserweb_ffmpeg_positive_avio_probe']" \
  "-sEXPORTED_RUNTIME_METHODS=[]" \
  -o "$output/ffmpeg-smoke.mjs"

"$wasm_dis" "$output/ffmpeg-smoke.wasm" -o "$work/ffmpeg-smoke.wat"
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|pthread|emscripten_(futex|thread)|libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose' \
    "$work/ffmpeg-smoke.wat"; then
  echo "forbidden thread, dynamic-loader, or decryption feature in FFmpeg WebAssembly" >&2
  exit 1
fi

import_lines="$work/ffmpeg-smoke-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/ffmpeg-smoke.wat" >"$import_lines"
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/ffmpeg-smoke.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/ffmpeg-smoke.imports") ]]; then
  echo "FFmpeg WebAssembly has an unsupported or unnormalized import form" >&2
  diff -u "$import_lines" "$output/ffmpeg-smoke.imports" >&2 || true
  exit 1
fi
if [[ $(sort "$output/ffmpeg-smoke.imports" | uniq -d | wc -l) -ne 0 ]]; then
  echo "FFmpeg WebAssembly has a duplicate import" >&2
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_imports.txt" \
    "$output/ffmpeg-smoke.imports"; then
  echo "FFmpeg WebAssembly import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_imports.txt" \
    "$output/ffmpeg-smoke.imports" >&2 || true
  exit 1
fi
if grep -Eiq '"(__syscall_(socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|shutdown|getpeername|getsockname)|sock_[^"]*)"' \
    "$output/ffmpeg-smoke.imports"; then
  echo "network-capable import in FFmpeg WebAssembly" >&2
  exit 1
fi

node "$repo_root/build/wasm/ffmpeg_smoke_test.mjs" \
  "$output/ffmpeg-smoke.mjs" "$output/ffmpeg-smoke.wasm"

(
  cd "$output"
  sha256sum ffmpeg-smoke.mjs ffmpeg-smoke.wasm ffmpeg-smoke.imports \
    ffmpeg-components.txt libavformat.a libavcodec.a libavutil.a >SHA256SUMS
)
