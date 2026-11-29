#!/usr/bin/env bash
set -euo pipefail

# Lazy LGPL FFmpeg optical-disc audio decoder. Callers provide complete framed
# elementary-stream packets; libswresample normalizes output to f32-planar.

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in emcc em++ emar emranlib emnm make node sha256sum cmp diff \
               grep sed sort uniq wc find; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required generic audio fallback build tool is missing: $program" >&2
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
  echo "required generic audio fallback build tool is missing: wasm-dis" >&2
  exit 2
fi
strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required generic audio fallback archive scanner is missing" >&2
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

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-audio-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ -z ${EM_CACHE:-} ]]; then
  export EM_CACHE="$work/em-cache"
fi
mkdir -p "$EM_CACHE"
if [[ -n ${LASERWEB_FFMPEG_AUDIO_SOURCE:-} ]]; then
  ffmpeg_source=$LASERWEB_FFMPEG_AUDIO_SOURCE
else
  "$repo_root/build/wasm/prepare_sources.sh" "$work/source"
  ffmpeg_source="$work/source/ffmpeg"
fi
if [[ ! -x "$ffmpeg_source/configure" ]]; then
  echo "FFmpeg source tree is missing configure: $ffmpeg_source" >&2
  exit 2
fi

build="$work/build"
mkdir -p "$build"
cd "$build"
extra_cflags="-Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration -DLASERWEB_FFMPEG_NO_HOST_LOGGING=1 -DLASERWEB_FFMPEG_RESTRICTED_H264_DECODER=1 -DLASERWEB_FFMPEG_RESTRICTED_AUDIO_DECODER=1"
"$ffmpeg_source/configure" \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --strip=llvm-strip --enable-cross-compile --target-os=none --arch=wasm32 \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-avformat --disable-swscale \
  --disable-asm --disable-runtime-cpudetect --disable-everything \
  --enable-avutil --enable-avcodec --enable-swresample \
  --enable-decoder=pcm_dvd,pcm_bluray,ac3,eac3,truehd,mp1,mp2,dca \
  --enable-static --disable-shared \
  --disable-gpl --disable-version3 --disable-nonfree \
  --enable-small --disable-debug --disable-stripping \
  --extra-cflags="$extra_cflags" \
  --extra-ldflags='-Oz -Wl,--gc-sections'

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "generic audio fallback invariant failed: $name must be $value" >&2
    exit 1
  fi
}
for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_SWRESAMPLE 1' \
  'CONFIG_AVFORMAT 0' 'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' \
  'CONFIG_SWSCALE 0' 'CONFIG_GPL 0' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 1' \
  'HAVE_THREADS 0' 'HAVE_PTHREADS 0'; do
  read -r name value <<<"$setting"
  require_define config.h "$name" "$value"
done
for setting in \
  'CONFIG_PCM_DVD_DECODER 1' 'CONFIG_PCM_BLURAY_DECODER 1' \
  'CONFIG_AC3_DECODER 1' 'CONFIG_EAC3_DECODER 1' \
  'CONFIG_TRUEHD_DECODER 1' 'CONFIG_MP1_DECODER 1' \
  'CONFIG_MP2_DECODER 1' 'CONFIG_DCA_DECODER 1' \
  'CONFIG_AC3_PARSER 1' 'CONFIG_DCA_PARSER 0' 'CONFIG_MLP_PARSER 1' \
  'CONFIG_MPEGAUDIO_PARSER 0' 'CONFIG_MPEGTS_DEMUXER 0'; do
  read -r name value <<<"$setting"
  require_define config_components.h "$name" "$value"
done

grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$output/ffmpeg-audio-decoder.components"
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_components.txt" \
    "$output/ffmpeg-audio-decoder.components"; then
  echo "generic audio fallback enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_components.txt" \
    "$output/ffmpeg-audio-decoder.components" >&2 || true
  exit 1
fi

make -j2
cp libavutil/libavutil.a libavcodec/libavcodec.a \
  libswresample/libswresample.a "$output/"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libswresample.a" >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|pthread_[[:alnum:]_]*|emscripten_(futex|thread)_[[:alnum:]_]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden thread, network, loader, or decryption symbol" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libswresample.a" >"$archive_strings"
forbidden_text='libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose|--enable-nonfree'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden loader, decryption, or nonfree text in audio decoder archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

exports="['_laserweb_ffmpeg_audio_decoder_support','_laserweb_ffmpeg_audio_decoder_open','_laserweb_ffmpeg_audio_decoder_input_pointer','_laserweb_ffmpeg_audio_decoder_input_capacity','_laserweb_ffmpeg_audio_decoder_send','_laserweb_ffmpeg_audio_decoder_receive','_laserweb_ffmpeg_audio_decoder_flush','_laserweb_ffmpeg_audio_decoder_reset','_laserweb_ffmpeg_audio_decoder_close','_laserweb_ffmpeg_audio_decoder_error_code','_laserweb_ffmpeg_audio_decoder_codec','_laserweb_ffmpeg_audio_decoder_frame_count','_laserweb_ffmpeg_audio_decoder_sample_rate','_laserweb_ffmpeg_audio_decoder_channels','_laserweb_ffmpeg_audio_decoder_samples','_laserweb_ffmpeg_audio_decoder_sample_format','_laserweb_ffmpeg_audio_decoder_source_sample_format','_laserweb_ffmpeg_audio_decoder_channel_id','_laserweb_ffmpeg_audio_decoder_channel_layout_mask','_laserweb_ffmpeg_audio_decoder_plane_pointer','_laserweb_ffmpeg_audio_decoder_plane_bytes','_laserweb_ffmpeg_audio_decoder_pts','_laserweb_ffmpeg_audio_decoder_duration']"
emcc -Oz -g0 -std=c17 \
  -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident \
  -fno-record-gcc-switches -Werror=implicit-function-declaration \
  "-ffile-prefix-map=$work=/laserweb-ffmpeg-audio-build" \
  "-ffile-prefix-map=$repo_root=/laserweb" \
  -I"$repo_root/build/wasm" -I"$build" -I"$ffmpeg_source" \
  "$repo_root/build/wasm/ffmpeg_audio_decoder.c" \
  -Wl,--start-group "$output/libavcodec.a" \
    "$output/libswresample.a" "$output/libavutil.a" -Wl,--end-group \
  -Wl,--gc-sections -Wl,-Map="$output/ffmpeg-audio-decoder.map" --no-entry \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sEXIT_RUNTIME=0 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 \
  -sMAXIMUM_MEMORY=134217728 -sSTACK_SIZE=1048576 -sWASM_BIGINT=1 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebFFmpegAudioDecoder \
  "-sEXPORTED_FUNCTIONS=$exports" \
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']" \
  -o "$output/ffmpeg-audio-decoder.mjs"

"$wasm_dis" "$output/ffmpeg-audio-decoder.wasm" \
  -o "$work/ffmpeg-audio-decoder.wat"
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|pthread|emscripten_(futex|thread)|libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose' \
    "$work/ffmpeg-audio-decoder.wat"; then
  echo "forbidden thread, loader, or decryption feature in audio decoder WASM" >&2
  exit 1
fi

import_lines="$work/ffmpeg-audio-decoder-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/ffmpeg-audio-decoder.wat" >"$import_lines"
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/ffmpeg-audio-decoder.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/ffmpeg-audio-decoder.imports") ]]; then
  echo "generic audio fallback WASM has an unsupported import form" >&2
  exit 1
fi
if [[ $(sort "$output/ffmpeg-audio-decoder.imports" | uniq -d | wc -l) -ne 0 ]]; then
  echo "generic audio fallback WASM has a duplicate import" >&2
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_imports.txt" \
    "$output/ffmpeg-audio-decoder.imports"; then
  echo "generic audio fallback WASM import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_imports.txt" \
    "$output/ffmpeg-audio-decoder.imports" >&2 || true
  exit 1
fi
if grep -Eiq '"([^" ]*(fd_|path|file|open|close|read|write|seek|sync|stat|ioctl|fcntl|getdents|socket|connect|accept|bind|listen|send|recv|pthread|thread|futex)[^" ]*)"' \
    "$output/ffmpeg-audio-decoder.imports"; then
  echo "host filesystem, network, or thread import in audio fallback WASM" >&2
  exit 1
fi

node "$repo_root/build/wasm/ffmpeg_audio_decoder_test.mjs" \
  generated "$output/ffmpeg-audio-decoder.mjs"
node "$repo_root/build/wasm/ffmpeg_audio_decoder_test.mjs" \
  raw "$output/ffmpeg-audio-decoder.wasm"

printf '%s\n' \
  'SPDX-License-Identifier: LGPL-2.1-or-later' \
  'Combined components: FFmpeg libavcodec/libavutil/libswresample' \
  'Scope: framed DVD/BD/UHD PCM, AC-3, E-AC-3, TrueHD, MP1, MP2, and DTS elementary audio to bounded same-rate/same-layout f32-planar; no demuxing API, filesystem, network, threads, video, or disc decryption' \
  'Explicitly unsupported: DRA/DRA Extension, Sony SDDS, MPEG-2 BC multichannel extension' \
  >"$output/ffmpeg-audio-decoder.license"
(
  cd "$output"
  sha256sum ffmpeg-audio-decoder.mjs ffmpeg-audio-decoder.wasm \
    ffmpeg-audio-decoder.imports ffmpeg-audio-decoder.components \
    ffmpeg-audio-decoder.license libavcodec.a libavutil.a \
    libswresample.a >SHA256SUMS
)
