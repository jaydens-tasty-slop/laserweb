#!/usr/bin/env bash
set -euo pipefail

# This target is intentionally separate from the LGPL FFmpeg smoke build.
# Linking FFmpeg's dvdvideo demuxer with libdvdnav/libdvdread produces a
# combined GPL-2.0-or-later work; shipping these artifacts must follow GPLv2+.

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in python3 emcc em++ emar emranlib emnm make node ln \
               sha256sum cmp diff grep sed sort uniq wc; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required DVD player build tool is missing: $program" >&2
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
  echo "required DVD player build tool is missing: wasm-dis" >&2
  exit 2
fi
strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required DVD player archive scanner is missing: llvm-strings or strings" >&2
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

fixture="$repo_root/build/wasm/fixtures/dvd-video-minimal.iso"
(
  cd "$(dirname -- "$fixture")"
  sha256sum --check "$repo_root/build/wasm/expected_dvd_fixture_sha256.txt"
)

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-dvd-player-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ -z ${EM_CACHE:-} ]]; then
  export EM_CACHE="$work/em-cache"
fi
mkdir -p "$EM_CACHE"
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"

dvdread="$work/source/libdvdread"
dvdnav="$work/source/libdvdnav"
ffmpeg="$work/source/ffmpeg"
dvdread_config="$repo_root/build/wasm/include/libdvdread"
dvdnav_config="$repo_root/build/wasm/include/libdvdnav"
objects="$work/objects"
mkdir -p "$objects/dvdread" "$objects/dvdnav"

if ! grep -Fq 'dvdnav_jump_to_sector_by_time(c->play_state.dvdnav, timestamp, 0)' \
    "$ffmpeg/libavformat/dvdvideodec.c" ||
   grep -Fq 'dvdnav_time_search(c->play_state.dvdnav, timestamp)' \
    "$ffmpeg/libavformat/dvdvideodec.c"; then
  echo "patched DVD demuxer must use libdvdnav's time-map/VOBU seek API" >&2
  exit 1
fi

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

build="$work/build"
mkdir -p "$build"
ln -s "$dvdread_config" "$build/dvdread-config"
ln -s "$dvdread/src" "$build/dvdread-src"
ln -s "$dvdnav_config" "$build/dvdnav-config"
ln -s "$dvdnav/src" "$build/dvdnav-src"
ln -s "$output" "$build/dvd-output"

# FFmpeg records its configure arguments in compiled objects. Use stable paths
# rooted at the build directory so two otherwise clean temporary builds do not
# differ only by mktemp/output directory names.
export LASERWEB_PKG_DVDREAD_CFLAGS="-Idvdread-config -Idvdread-src"
export LASERWEB_PKG_DVDREAD_LIBS="-Ldvd-output -ldvdread"
export LASERWEB_PKG_DVDREAD_INCLUDEDIR="dvdread-src"
export LASERWEB_PKG_DVDNAV_CFLAGS="-Idvdnav-config -Idvdnav-src -Idvdread-config -Idvdread-src"
export LASERWEB_PKG_DVDNAV_LIBS="-Ldvd-output -ldvdnav -ldvdread"
export LASERWEB_PKG_DVDNAV_INCLUDEDIR="dvdnav-src"

cd "$build"
extra_cflags="-Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration -Idvdread-config -Idvdread-src -Idvdnav-config -Idvdnav-src"
"$ffmpeg/configure" \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --strip=llvm-strip --enable-cross-compile --target-os=none --arch=wasm32 \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-swscale --enable-swresample \
  --disable-asm --disable-runtime-cpudetect --disable-everything \
  --enable-avutil --enable-avcodec --enable-avformat \
  --enable-gpl --enable-libdvdread --enable-libdvdnav \
  --enable-decoder=mpeg1video,mpeg2video,pcm_dvd,ac3,mp1,mp2,dca \
  --enable-demuxer=dvdvideo,mpegps,mpegvideo \
  --enable-parser=mpegvideo,ac3,mpegaudio,dca \
  --enable-static --disable-shared \
  --disable-version3 --disable-nonfree \
  --enable-small --disable-debug --disable-stripping \
  --pkg-config="$repo_root/build/wasm/pkg_config_dvd_shim.py" \
  --pkg-config-flags=--static \
  --extra-cflags="$extra_cflags" \
  --extra-ldflags="-Oz -Wl,--gc-sections -Ldvd-output"

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "DVD player FFmpeg invariant failed: $name must be $value" >&2
    exit 1
  fi
}
for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_AVFORMAT 1' \
  'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' 'CONFIG_SWSCALE 0' \
  'CONFIG_SWRESAMPLE 1' 'CONFIG_GPL 1' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_LIBDVDREAD 1' 'CONFIG_LIBDVDNAV 1' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 1' \
  'HAVE_THREADS 0' 'HAVE_PTHREADS 0'; do
  read -r name value <<<"$setting"
  require_define config.h "$name" "$value"
done

grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$output/dvd-player.components"
if ! cmp -s "$repo_root/build/wasm/expected_dvd_player_components.txt" \
    "$output/dvd-player.components"; then
  echo "DVD player enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_dvd_player_components.txt" \
    "$output/dvd-player.components" >&2 || true
  exit 1
fi

make -j2
cp libavutil/libavutil.a libavcodec/libavcodec.a libavformat/libavformat.a \
  libswresample/libswresample.a \
  "$output/"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" "$output/libswresample.a" >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|emscripten_(futex|thread)_[[:alnum:]_]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden optional, thread, network, or decryption symbol in FFmpeg" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" "$output/libswresample.a" \
  "$output/libdvdnav.a" "$output/libdvdread.a" \
  >"$archive_strings"
forbidden_text='libaacs|libbdplus|libmmbd|--enable-nonfree|/dev/tty'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden decryption or nonfree text in DVD player archives" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

exports="['_laserweb_dvd_player_open','_laserweb_dvd_player_pump','_laserweb_dvd_player_seek','_laserweb_dvd_player_select_title','_laserweb_dvd_player_close','_laserweb_dvd_player_error_code','_laserweb_dvd_player_video_frame_count','_laserweb_dvd_player_audio_frame_count','_laserweb_dvd_player_title_count','_laserweb_dvd_player_current_title','_laserweb_dvd_player_duration_ms','_laserweb_dvd_player_position_ms','_laserweb_dvd_player_video_codec','_laserweb_dvd_player_audio_codec','_laserweb_dvd_player_video_coded_width','_laserweb_dvd_player_video_coded_height','_laserweb_dvd_player_video_bitrate','_laserweb_dvd_player_audio_stream_channels','_laserweb_dvd_player_audio_stream_sample_rate','_laserweb_dvd_player_audio_bitrate','_laserweb_dvd_player_video_width','_laserweb_dvd_player_video_height','_laserweb_dvd_player_video_sar_num','_laserweb_dvd_player_video_sar_den','_laserweb_dvd_player_video_format','_laserweb_dvd_player_video_plane_pointer','_laserweb_dvd_player_video_linesize','_laserweb_dvd_player_audio_channels','_laserweb_dvd_player_audio_sample_rate','_laserweb_dvd_player_audio_format','_laserweb_dvd_player_audio_samples','_laserweb_dvd_player_audio_plane_pointer','_laserweb_dvd_player_frame_pts','_laserweb_dvd_player_frame_duration','_laserweb_dvd_player_time_base_num','_laserweb_dvd_player_time_base_den']"
emcc "${common_flags[@]}" -std=c17 \
  -I"$build" -I"$ffmpeg" -I"$dvdread_config" -I"$dvdnav_config" \
  -I"$dvdread/src" -I"$dvdnav/src" \
  "$repo_root/build/wasm/dvd_player.c" \
  -Wl,--start-group "$output/libavformat.a" "$output/libavcodec.a" \
    "$output/libswresample.a" "$output/libavutil.a" \
    "$output/libdvdnav.a" "$output/libdvdread.a" \
    -Wl,--end-group \
  -Wl,--wrap=DVDOpen2 -Wl,--wrap=dvdnav_open2 -Wl,--gc-sections --no-entry \
  --js-library "$repo_root/build/wasm/dvd_player_bridge.js" \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=268435456 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebDVDPlayer \
  "-sEXPORTED_FUNCTIONS=$exports" \
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPF32']" \
  -o "$output/dvd-player.mjs"

"$wasm_dis" "$output/dvd-player.wasm" -o "$work/dvd-player.wat"
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|emscripten_(futex|thread)|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose|/dev/tty' \
    "$work/dvd-player.wat"; then
  echo "forbidden thread, loader, or decryption feature in DVD player WASM" >&2
  exit 1
fi

import_lines="$work/dvd-player-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/dvd-player.wat" >"$import_lines"
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/dvd-player.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/dvd-player.imports") ]]; then
  echo "DVD player WASM has an unsupported or unnormalized import form" >&2
  diff -u "$import_lines" "$output/dvd-player.imports" >&2 || true
  exit 1
fi
if [[ $(sort "$output/dvd-player.imports" | uniq -d | wc -l) -ne 0 ]]; then
  echo "DVD player WASM has a duplicate import" >&2
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_dvd_player_imports.txt" \
    "$output/dvd-player.imports"; then
  echo "DVD player WASM import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_dvd_player_imports.txt" \
    "$output/dvd-player.imports" >&2 || true
  exit 1
fi
if grep -Eiq '"(__syscall_(socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|shutdown|getpeername|getsockname)|sock_[^"]*)"' \
    "$output/dvd-player.imports"; then
  echo "network-capable import in DVD player WASM" >&2
  exit 1
fi

node "$repo_root/build/wasm/dvd_player_sector_device_test.mjs" \
  "$output/dvd-player.mjs" "$output/dvd-player.wasm" "$fixture"

printf '%s\n' \
  'SPDX-License-Identifier: GPL-2.0-or-later' \
  'Combined components: FFmpeg dvdvideo demuxer/decoders/libswresample, libdvdnav, libdvdread' \
  'Scope: clear DVD-Video MPEG-1/MPEG-2 video and LPCM/AC-3/MPEG/DTS audio; no CSS/AACS/BD+ implementation is linked' \
  >"$output/dvd-player.license"
(
  cd "$output"
  sha256sum dvd-player.mjs dvd-player.wasm dvd-player.imports \
    dvd-player.components dvd-player.license libavformat.a libavcodec.a \
    libavutil.a libswresample.a libdvdnav.a libdvdread.a >SHA256SUMS
)
