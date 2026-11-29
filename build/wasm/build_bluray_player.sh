#!/usr/bin/env bash
set -euo pipefail

# LGPL clear-disc pipeline: libbluray title navigation, FFmpeg MPEG-TS framing
# for every BD-ROM video codec, and FFmpeg decoding/conversion for every
# BD-ROM audio codec. Encoded video access units cross to the browser decoder.

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-"$repo_root/build/wasm/out"}
expected_emscripten=6.0.9

for program in python3 cc emcc em++ emar emranlib emnm make node ln \
               sha256sum cmp diff grep sed sort uniq wc; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required Blu-ray player build tool is missing: $program" >&2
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
  echo "required Blu-ray player build tool is missing: wasm-dis" >&2
  exit 2
fi
strings_tool=$(command -v llvm-strings || command -v strings || true)
if [[ -z "$strings_tool" ]]; then
  echo "required Blu-ray player archive scanner is missing" >&2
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

fixture="$repo_root/build/wasm/fixtures/bluray-player-minimal.iso"
interlaced_fixture="$repo_root/build/wasm/fixtures/bluray-player-interlaced.iso"
uhd_hevc_fixture="$repo_root/build/wasm/fixtures/bluray-player-uhd-hevc.iso"
(
  cd "$(dirname -- "$fixture")"
  sha256sum --check "$repo_root/build/wasm/expected_bluray_player_fixture_sha256.txt"
)

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-bluray-player-wasm.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ -z ${EM_CACHE:-} ]]; then
  export EM_CACHE="$work/em-cache"
fi
mkdir -p "$EM_CACHE"
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"
cc -std=c17 -Wall -Wextra -Werror -pedantic \
  -I"$repo_root/build/wasm" -I"$work/source/libbluray/src" \
  "$repo_root/build/wasm/bluray_h264_sps_test.c" \
  -o "$work/bluray-h264-sps-test"
"$work/bluray-h264-sps-test"
cc -std=c17 -Wall -Wextra -Werror -pedantic \
  -I"$repo_root/build/wasm" \
  "$repo_root/build/wasm/bluray_hevc_sps_test.c" \
  -o "$work/bluray-hevc-sps-test"
"$work/bluray-hevc-sps-test"

bluray="$work/source/libbluray"
ffmpeg="$work/source/ffmpeg"
bluray_config="$repo_root/build/wasm/include/libbluray"
udfread_config="$repo_root/build/wasm/include/libudfread"
objects="$work/objects"
mkdir -p "$objects/libbluray" "$objects/libudfread"

common_flags=(
  -O3 -g0 -fvisibility=hidden -ffunction-sections -fdata-sections
  -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration
  "-ffile-prefix-map=$work=/laserweb-bluray-player-build"
  "-ffile-prefix-map=$repo_root=/laserweb"
  -D_DEFAULT_SOURCE -D_POSIX_C_SOURCE=200809L
)
udfread_flags=(
  "${common_flags[@]}" -std=c99 -DHAVE_CONFIG_H=1
  -DLASERWEB_LIBBLURAY_CLEAR_ONLY=1
  -I"$udfread_config" -I"$udfread_config/udfread"
  -I"$bluray/contrib/libudfread" -I"$bluray/contrib/libudfread/src"
)
bluray_flags=(
  "${common_flags[@]}" -std=c99 -DHAVE_CONFIG_H=1 -DBLURAY_API_EXPORT
  -DLASERWEB_LIBBLURAY_CLEAR_ONLY=1
  -DLASERWEB_LIBBLURAY_SINGLE_THREAD=1
  -I"$bluray_config" -I"$bluray_config/libbluray"
  -I"$udfread_config" -I"$udfread_config/udfread"
  -I"$bluray" -I"$bluray/src" -I"$bluray/src/libbluray"
  -I"$bluray/src/libbluray/disc" -I"$bluray/contrib/libudfread/src"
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

build="$work/build"
mkdir -p "$build"
cd "$build"
extra_cflags="-O3 -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration"
"$ffmpeg/configure" \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --strip=llvm-strip --enable-cross-compile --target-os=none --arch=wasm32 \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-swscale --enable-swresample \
  --disable-asm --disable-runtime-cpudetect --disable-everything \
  --enable-avutil --enable-avcodec --enable-avformat \
  --enable-decoder=pcm_bluray,ac3,eac3,truehd,mp1,mp2,dca \
  --enable-demuxer=mpegts \
  --enable-parser=h264,hevc,vc1,mpegvideo,ac3,mpegaudio,dca,mlp \
  --enable-bsf=extract_extradata \
  --enable-static --disable-shared \
  --disable-gpl --disable-version3 --disable-nonfree \
  --enable-small --disable-debug --disable-stripping \
  --extra-cflags="$extra_cflags" \
  --extra-ldflags='-O3 -Wl,--gc-sections'

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "Blu-ray player FFmpeg invariant failed: $name must be $value" >&2
    exit 1
  fi
}
for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_AVFORMAT 1' \
  'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' 'CONFIG_SWSCALE 0' \
  'CONFIG_SWRESAMPLE 1' 'CONFIG_GPL 0' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 1' \
  'HAVE_THREADS 0' 'HAVE_PTHREADS 0'; do
  read -r name value <<<"$setting"
  require_define config.h "$name" "$value"
done
for setting in \
  'CONFIG_H264_DECODER 0' 'CONFIG_HEVC_DECODER 0' 'CONFIG_VC1_DECODER 0' \
  'CONFIG_MPEG1VIDEO_DECODER 0' 'CONFIG_MPEG2VIDEO_DECODER 0' \
  'CONFIG_PCM_BLURAY_DECODER 1' 'CONFIG_AC3_DECODER 1' \
  'CONFIG_EAC3_DECODER 1' 'CONFIG_TRUEHD_DECODER 1' \
  'CONFIG_MP1_DECODER 1' 'CONFIG_MP2_DECODER 1' 'CONFIG_DCA_DECODER 1' \
  'CONFIG_H264_PARSER 1' 'CONFIG_HEVC_PARSER 1' 'CONFIG_VC1_PARSER 1' \
  'CONFIG_MPEGVIDEO_PARSER 1' 'CONFIG_AC3_PARSER 1' \
  'CONFIG_MPEGAUDIO_PARSER 1' 'CONFIG_DCA_PARSER 1' 'CONFIG_MLP_PARSER 1' \
  'CONFIG_MPEGTS_DEMUXER 1' 'CONFIG_EXTRACT_EXTRADATA_BSF 1'; do
  read -r name value <<<"$setting"
  require_define config_components.h "$name" "$value"
done

grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$output/bluray-player.components"
if ! cmp -s "$repo_root/build/wasm/expected_bluray_player_components.txt" \
    "$output/bluray-player.components"; then
  echo "Blu-ray player enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_bluray_player_components.txt" \
    "$output/bluray-player.components" >&2 || true
  exit 1
fi

make -j2
cp libavutil/libavutil.a libavcodec/libavcodec.a libavformat/libavformat.a \
  libswresample/libswresample.a \
  "$output/"

undefined_symbols="$work/undefined-symbols.txt"
emnm --undefined-only "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" "$output/libswresample.a" \
  "$output/libbluray.a" "$output/libudfread.a" \
  >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|pthread_[[:alnum:]_]*|emscripten_(futex|thread)_[[:alnum:]_]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden optional, thread, network, or decryption symbol" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

archive_strings="$work/archive-strings.txt"
"$strings_tool" "$output/libavutil.a" "$output/libavcodec.a" \
  "$output/libavformat.a" "$output/libswresample.a" \
  "$output/libbluray.a" "$output/libudfread.a" \
  >"$archive_strings"
forbidden_text='libdvdcss|libaacs|libbdplus|libmmbd|libjvm|JNI_CreateJavaVM|--enable-nonfree|/bluray/properties/'
if grep -Eiq "$forbidden_text" "$archive_strings"; then
  echo "forbidden decryption, loader, nonfree, or local-property text" >&2
  grep -Ei "$forbidden_text" "$archive_strings" >&2
  exit 1
fi

exports="['_laserweb_bluray_player_open','_laserweb_bluray_player_pump','_laserweb_bluray_player_seek','_laserweb_bluray_player_select_title','_laserweb_bluray_player_close','_laserweb_bluray_player_error_code','_laserweb_bluray_player_diagnostic_stage','_laserweb_bluray_player_video_packet_count','_laserweb_bluray_player_audio_frame_count','_laserweb_bluray_player_title_count','_laserweb_bluray_player_current_title','_laserweb_bluray_player_duration_ms','_laserweb_bluray_player_position_ms','_laserweb_bluray_player_seekable','_laserweb_bluray_player_video_codec','_laserweb_bluray_player_video_codec_profile_space','_laserweb_bluray_player_video_codec_tier_flag','_laserweb_bluray_player_video_codec_profile_idc','_laserweb_bluray_player_video_codec_compatibility_byte','_laserweb_bluray_player_video_codec_compatibility_flags','_laserweb_bluray_player_video_codec_constraint_indicator_byte','_laserweb_bluray_player_video_codec_level_idc','_laserweb_bluray_player_video_coded_width','_laserweb_bluray_player_video_coded_height','_laserweb_bluray_player_video_pixel_format','_laserweb_bluray_player_video_bit_depth','_laserweb_bluray_player_video_scan_mode','_laserweb_bluray_player_video_field_order','_laserweb_bluray_player_video_bdmv_format','_laserweb_bluray_player_video_bdmv_rate','_laserweb_bluray_player_video_bdmv_aspect','_laserweb_bluray_player_video_dynamic_range_type','_laserweb_bluray_player_video_color_space','_laserweb_bluray_player_video_cr_flag','_laserweb_bluray_player_video_hdr_plus_flag','_laserweb_bluray_player_video_avg_frame_rate_num','_laserweb_bluray_player_video_avg_frame_rate_den','_laserweb_bluray_player_video_r_frame_rate_num','_laserweb_bluray_player_video_r_frame_rate_den','_laserweb_bluray_player_video_packet_pointer','_laserweb_bluray_player_video_packet_size','_laserweb_bluray_player_video_packet_keyframe','_laserweb_bluray_player_video_packet_random_access_kind','_laserweb_bluray_player_audio_stream_channels','_laserweb_bluray_player_audio_stream_sample_rate','_laserweb_bluray_player_audio_bitrate','_laserweb_bluray_player_audio_channels','_laserweb_bluray_player_audio_sample_rate','_laserweb_bluray_player_audio_format','_laserweb_bluray_player_audio_samples','_laserweb_bluray_player_audio_plane_pointer','_laserweb_bluray_player_audio_channel_layout_mask_low','_laserweb_bluray_player_audio_channel_layout_mask_high','_laserweb_bluray_player_frame_pts','_laserweb_bluray_player_frame_dts','_laserweb_bluray_player_frame_duration','_laserweb_bluray_player_time_base_num','_laserweb_bluray_player_time_base_den','_laserweb_bluray_player_diagnostic_stat']"
exports=${exports/\'_laserweb_bluray_player_audio_frame_count\'/\'_laserweb_bluray_player_audio_frame_count\',\'_laserweb_bluray_player_audio_codec\'}
emcc "${common_flags[@]}" -std=c17 \
  -I"$build" -I"$ffmpeg" -I"$bluray_config" -I"$bluray/src" \
  "$repo_root/build/wasm/bluray_player.c" \
  -Wl,--start-group "$output/libavformat.a" "$output/libavcodec.a" \
    "$output/libswresample.a" "$output/libavutil.a" \
    "$output/libbluray.a" "$output/libudfread.a" \
    -Wl,--end-group \
  -Wl,--gc-sections --no-entry \
  --js-library "$repo_root/build/wasm/bluray_sector_bridge.js" \
  -sSTRICT=1 -sASSERTIONS=1 -sENVIRONMENT=worker,node -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 \
  -sMAXIMUM_MEMORY=201326592 -sSTACK_SIZE=1048576 \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=LaserwebBlurayPlayer \
  "-sEXPORTED_FUNCTIONS=$exports" \
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPF32']" \
  -o "$output/bluray-player.mjs"

"$wasm_dis" "$output/bluray-player.wasm" -o "$work/bluray-player.wat"
if grep -Eiq '\(memory[^)]*shared|[.]atomic[.]|memory[.]atomic|pthread|emscripten_(futex|thread)|libdvdcss|libaacs|libbdplus|libmmbd|dlopen|dlsym|dlclose|/bluray/properties/' \
    "$work/bluray-player.wat"; then
  echo "forbidden thread, loader, decryption, or local-property feature in WASM" >&2
  exit 1
fi

import_lines="$work/bluray-player-import-lines.txt"
grep -E '^[[:space:]]*\(import ' "$work/bluray-player.wat" >"$import_lines"
sed -nE 's/^[[:space:]]*(\(import "[^"]*" "[^"]*" \(func) \$fimport\$[0-9]+(.*)$/\1\2/p' \
  "$import_lines" >"$output/bluray-player.imports"
if [[ $(wc -l <"$import_lines") -ne $(wc -l <"$output/bluray-player.imports") ]]; then
  echo "Blu-ray player WASM has an unsupported import form" >&2
  exit 1
fi
if [[ $(sort "$output/bluray-player.imports" | uniq -d | wc -l) -ne 0 ]]; then
  echo "Blu-ray player WASM has a duplicate import" >&2
  exit 1
fi
if ! cmp -s "$repo_root/build/wasm/expected_bluray_player_imports.txt" \
    "$output/bluray-player.imports"; then
  echo "Blu-ray player WASM import inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_bluray_player_imports.txt" \
    "$output/bluray-player.imports" >&2 || true
  exit 1
fi
if grep -Eiq '"(__syscall_(socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|shutdown|getpeername|getsockname)|sock_[^"]*)"' \
    "$output/bluray-player.imports"; then
  echo "network-capable import in Blu-ray player WASM" >&2
  exit 1
fi

node "$repo_root/build/wasm/bluray_player_test.mjs" \
  "$output/bluray-player.mjs" "$output/bluray-player.wasm" "$fixture"
node "$repo_root/build/wasm/bluray_player_test.mjs" \
  "$output/bluray-player.mjs" "$output/bluray-player.wasm" \
  "$interlaced_fixture" interlaced
node "$repo_root/build/wasm/bluray_player_test.mjs" \
  "$output/bluray-player.mjs" "$output/bluray-player.wasm" \
  "$uhd_hevc_fixture" uhd-hevc
node "$repo_root/build/wasm/bluray_player_raw_test.mjs" \
  "$output/bluray-player.wasm" "$fixture"
node "$repo_root/build/wasm/bluray_player_raw_test.mjs" \
  "$output/bluray-player.wasm" "$interlaced_fixture" interlaced
node "$repo_root/build/wasm/bluray_player_raw_test.mjs" \
  "$output/bluray-player.wasm" "$uhd_hevc_fixture" uhd-hevc

printf '%s\n' \
  'SPDX-License-Identifier: LGPL-2.1-or-later' \
  'Combined components: libbluray, bundled libudfread, FFmpeg libavformat/libavcodec/libavutil/libswresample' \
  'Scope: clear Blu-ray MPEG-1/MPEG-2/AVC/HEVC/VC-1 demux plus LPCM/AC-3/E-AC-3/TrueHD/MPEG/DTS audio decode; no video decoder, AACS, BD+, or BD-J' \
  >"$output/bluray-player.license"
(
  cd "$output"
  sha256sum bluray-player.mjs bluray-player.wasm bluray-player.imports \
    bluray-player.components bluray-player.license libavformat.a libavcodec.a \
    libavutil.a libswresample.a libbluray.a libudfread.a >SHA256SUMS
)
