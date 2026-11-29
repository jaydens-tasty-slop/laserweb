#!/usr/bin/env bash
set -euo pipefail

# Standalone LGPL FFmpeg H.264 decoder fallback. This intentionally does not
# share a link or build configuration with bluray-player.wasm, whose H.264
# decoder invariant remains disabled.

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in emcc em++ emar emranlib emnm make node sha256sum cmp diff \
               grep sed sort uniq wc; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required H.264 fallback build tool is missing: $program" >&2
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
  echo "required H.264 fallback build tool is missing: wasm-dis" >&2
  exit 2
fi
strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required H.264 fallback archive scanner is missing" >&2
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

recovery_fixture="$repo_root/build/wasm/fixtures/ffmpeg-h264-open-gop-recovery.h264"
(
  cd "$(dirname -- "$recovery_fixture")"
  sha256sum --check \
    "$repo_root/build/wasm/expected_ffmpeg_h264_recovery_fixture_sha256.txt"
)

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-h264-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ -z ${EM_CACHE:-} ]]; then
  export EM_CACHE="$work/em-cache"
fi
mkdir -p "$EM_CACHE"
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"

ffmpeg="$work/source/ffmpeg"
build="$work/build"
mkdir -p "$build"
cd "$build"
# FFmpeg records this complete string in avutil_configuration(). Keep it free
# of checkout- and mktemp-specific paths so the intermediate static archives,
# not merely the final GC'd WASM, are reproducible. The out-of-tree FFmpeg
# makefiles compile through their deterministic relative `src/` symlink.
extra_cflags="-O3 -msimd128 -pthread -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration -DLASERWEB_FFMPEG_NO_HOST_LOGGING=1 -DLASERWEB_FFMPEG_RESTRICTED_H264_DECODER=1"
"$ffmpeg/configure" \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --strip=llvm-strip --enable-cross-compile --target-os=none --arch=wasm32 \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --enable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-avformat --disable-swscale \
  --disable-swresample --enable-simd128 --disable-runtime-cpudetect \
  --disable-everything --enable-avutil --enable-avcodec \
  --enable-decoder=h264 \
  --enable-static --disable-shared \
  --disable-gpl --disable-version3 --disable-nonfree \
  --disable-small --disable-debug --disable-stripping \
  --extra-cflags="$extra_cflags" \
  --extra-ldflags='-O3 -msimd128 -pthread -Wl,--gc-sections'

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "H.264 fallback FFmpeg invariant failed: $name must be $value" >&2
    exit 1
  fi
}
for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_AVFORMAT 0' \
  'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' 'CONFIG_SWSCALE 0' \
  'CONFIG_SWRESAMPLE 0' 'CONFIG_GPL 0' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 0' \
  'HAVE_THREADS 1' 'HAVE_PTHREADS 1' 'HAVE_SIMD128 1'; do
  read -r name value <<<"$setting"
  require_define config.h "$name" "$value"
done
for setting in \
  'CONFIG_H264_DECODER 1' 'CONFIG_H264_PARSER 0' \
  'CONFIG_MPEGTS_DEMUXER 0' 'CONFIG_AC3_DECODER 0'; do
  read -r name value <<<"$setting"
  require_define config_components.h "$name" "$value"
done

grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$output/ffmpeg-h264-decoder.components"
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_h264_decoder_components.txt" \
    "$output/ffmpeg-h264-decoder.components"; then
  echo "H.264 fallback enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_h264_decoder_components.txt" \
    "$output/ffmpeg-h264-decoder.components" >&2 || true
  exit 1
fi

make -j2
cp libavutil/libavutil.a libavcodec/libavcodec.a "$output/"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libavutil.a" "$output/libavcodec.a" \
  >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden network, loader, or decryption symbol" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libavutil.a" "$output/libavcodec.a" >"$archive_strings"
forbidden_text='libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose|--enable-nonfree'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden loader, decryption, or nonfree text in decoder archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

exports="['_laserweb_ffmpeg_h264_decoder_open','_laserweb_ffmpeg_h264_decoder_input_pointer','_laserweb_ffmpeg_h264_decoder_input_capacity','_laserweb_ffmpeg_h264_decoder_send','_laserweb_ffmpeg_h264_decoder_receive','_laserweb_ffmpeg_h264_decoder_flush','_laserweb_ffmpeg_h264_decoder_reset','_laserweb_ffmpeg_h264_decoder_close','_laserweb_ffmpeg_h264_decoder_error_code','_laserweb_ffmpeg_h264_decoder_frame_count','_laserweb_ffmpeg_h264_decoder_width','_laserweb_ffmpeg_h264_decoder_height','_laserweb_ffmpeg_h264_decoder_interlaced','_laserweb_ffmpeg_h264_decoder_top_field_first','_laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_numerator','_laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_denominator','_laserweb_ffmpeg_h264_decoder_key_frame','_laserweb_ffmpeg_h264_decoder_plane_pointer','_laserweb_ffmpeg_h264_decoder_plane_stride','_laserweb_ffmpeg_h264_decoder_pts','_laserweb_ffmpeg_h264_decoder_duration']"
emcc -O3 -msimd128 -pthread -g0 -std=c17 \
  -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident \
  -fno-record-gcc-switches -Werror=implicit-function-declaration \
  "-ffile-prefix-map=$work=/laserweb-ffmpeg-h264-build" \
  "-ffile-prefix-map=$repo_root=/laserweb" \
  -I"$build" -I"$ffmpeg" \
  "$repo_root/build/wasm/ffmpeg_h264_decoder.c" \
  -Wl,--start-group "$output/libavcodec.a" "$output/libavutil.a" \
    -Wl,--end-group \
  -Wl,--gc-sections -Wl,-Map="$output/ffmpeg-h264-decoder.map" --no-entry \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 -sEXIT_RUNTIME=0 \
  -sALLOW_MEMORY_GROWTH=0 -sINITIAL_MEMORY=134217728 -sSTACK_SIZE=1048576 \
  -sPTHREAD_POOL_SIZE=4 -sPTHREAD_POOL_SIZE_STRICT=2 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebFFmpegH264Decoder \
  "-sEXPORTED_FUNCTIONS=$exports" \
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']" \
  -o "$output/ffmpeg-h264-decoder.mjs"

"$wasm_dis" "$output/ffmpeg-h264-decoder.wasm" \
  -o "$work/ffmpeg-h264-decoder.wat"
if grep -Eiq 'libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose' \
    "$work/ffmpeg-h264-decoder.wat"; then
  echo "forbidden loader or decryption feature in decoder WASM" >&2
  exit 1
fi

import_lines="$work/ffmpeg-h264-decoder-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/ffmpeg-h264-decoder.wat" >"$import_lines"
sed -nE \
  -e 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  -e 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(memory) \$mimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/ffmpeg-h264-decoder.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/ffmpeg-h264-decoder.imports") ]]; then
  echo "H.264 fallback WASM has an unsupported import form" >&2
  exit 1
fi
if [[ $(sort "$output/ffmpeg-h264-decoder.imports" | uniq -d | wc -l) -ne 0 ]]; then
  echo "H.264 fallback WASM has a duplicate import" >&2
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_h264_decoder_imports.txt" \
    "$output/ffmpeg-h264-decoder.imports"; then
  echo "H.264 fallback WASM import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_h264_decoder_imports.txt" \
    "$output/ffmpeg-h264-decoder.imports" >&2 || true
  exit 1
fi
if grep -Eiq '"(wasi_snapshot_preview1|fd_[^"]*|path_[^"]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo)"' \
    "$output/ffmpeg-h264-decoder.imports"; then
  echo "host filesystem or network import in H.264 fallback WASM" >&2
  exit 1
fi

player_module="$repo_root/internal/server/web/bluray-player.mjs"
fixture="$repo_root/build/wasm/fixtures/bluray-player-minimal.iso"
interlaced_fixture="$repo_root/build/wasm/fixtures/bluray-player-interlaced.iso"
node "$repo_root/build/wasm/ffmpeg_h264_decoder_test.mjs" \
  "$output/ffmpeg-h264-decoder.mjs" "$output/ffmpeg-h264-decoder.wasm" \
  "$player_module" "$fixture"
node "$repo_root/build/wasm/ffmpeg_h264_decoder_test.mjs" \
  "$output/ffmpeg-h264-decoder.mjs" "$output/ffmpeg-h264-decoder.wasm" \
  "$player_module" "$interlaced_fixture"
node "$repo_root/build/wasm/ffmpeg_h264_open_gop_recovery_test.mjs" \
  generated "$output/ffmpeg-h264-decoder.mjs" "$recovery_fixture"

printf '%s\n' \
  'SPDX-License-Identifier: LGPL-2.1-or-later' \
  'Combined components: FFmpeg libavcodec/libavutil' \
  'Scope: decoder-only H.264 Annex-B to bounded 8-bit yuv420p I420 with four decode threads; no demuxer, parser, filesystem, network, audio, scaling, or disc decryption' \
  >"$output/ffmpeg-h264-decoder.license"
(
  cd "$output"
  sha256sum ffmpeg-h264-decoder.mjs ffmpeg-h264-decoder.wasm \
    ffmpeg-h264-decoder.imports ffmpeg-h264-decoder.components \
    ffmpeg-h264-decoder.license libavcodec.a libavutil.a >SHA256SUMS
)
