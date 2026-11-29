#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
for program in clang llvm-ar llvm-ranlib llvm-nm make ffmpeg dd grep; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required native audio decoder check tool is missing: $program" >&2
    exit 2
  fi
done

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-audio-native.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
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

"$ffmpeg_source/configure" \
  --cc=clang --ar=llvm-ar --ranlib=llvm-ranlib --nm=llvm-nm \
  --disable-programs --disable-doc --disable-autodetect --disable-iconv \
  --disable-network --disable-pthreads --disable-w32threads --disable-os2threads \
  --disable-avdevice --disable-avfilter --disable-avformat --disable-swscale \
  --disable-asm --disable-runtime-cpudetect --disable-everything \
  --enable-avutil --enable-avcodec --enable-swresample \
  --enable-decoder=pcm_dvd,pcm_bluray,ac3,eac3,truehd,mp1,mp2,dca \
  --enable-static --disable-shared \
  --disable-gpl --disable-version3 --disable-nonfree \
  --enable-small --disable-debug --disable-stripping \
  --extra-cflags='-Oz -g0 -fvisibility=hidden -ffunction-sections -fdata-sections -fno-ident -fno-record-gcc-switches -Werror=implicit-function-declaration -DLASERWEB_FFMPEG_NO_HOST_LOGGING=1 -DLASERWEB_FFMPEG_RESTRICTED_H264_DECODER=1' \
  --extra-ldflags='-Wl,--gc-sections'

require_define() {
  local file=$1
  local name=$2
  local value=$3
  if ! grep -Fqx "#define $name $value" "$file"; then
    echo "native audio decoder invariant failed: $name must be $value" >&2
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
  >"$work/ffmpeg-audio-decoder.components"
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_components.txt" \
    "$work/ffmpeg-audio-decoder.components"; then
  echo "native audio decoder enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_audio_decoder_components.txt" \
    "$work/ffmpeg-audio-decoder.components" >&2 || true
  exit 1
fi

make -j2

fixture_dir="$work/fixtures"
mkdir -p "$fixture_dir"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.032' \
  -ac 2 -c:a ac3 -b:a 192k -f ac3 -y "$fixture_dir/ac3.ac3"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.032' \
  -ac 2 -c:a eac3 -b:a 192k -f eac3 -y "$fixture_dir/eac3.eac3"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.024' \
  -ac 2 -c:a mp2 -b:a 192k -f mp2 -y "$fixture_dir/mp2.mp2"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.021333' \
  -ac 2 -c:a dca -strict -2 -b:a 768k -f dts \
  -y "$fixture_dir/dts.dts"
ffmpeg -v error -f lavfi \
  -i 'sine=frequency=997:sample_rate=48000:duration=0.02' \
  -ac 2 -c:a truehd -strict -2 -f truehd \
  -y "$fixture_dir/truehd-stream.thd"
# The TrueHD length field is 12 bits in 16-bit words. The deterministic major
# sync generated above begins 0x8039, so its first complete AU is 0x039*2=114.
dd if="$fixture_dir/truehd-stream.thd" of="$fixture_dir/truehd.thd" \
  bs=1 count=114 status=none

clang -std=c17 -Oz -g0 \
  -I"$repo_root/build/wasm" -I"$build" -I"$ffmpeg_source" \
  "$repo_root/build/wasm/ffmpeg_audio_decoder.c" \
  "$repo_root/build/wasm/ffmpeg_audio_decoder_native_test.c" \
  -Wl,--gc-sections -Wl,--start-group libavcodec/libavcodec.a \
    libswresample/libswresample.a libavutil/libavutil.a -Wl,--end-group -lm \
  -o "$work/ffmpeg-audio-decoder-test"
"$work/ffmpeg-audio-decoder-test" \
  3 "$fixture_dir/ac3.ac3" \
  4 "$fixture_dir/eac3.eac3" \
  5 "$fixture_dir/truehd.thd" \
  7 "$fixture_dir/mp2.mp2" \
  8 "$fixture_dir/dts.dts"

printf '%s\n' \
  'native FFmpeg audio decoder check passed:' \
  '  synthetic DVD LPCM 16/20/24-bit, Blu-ray LPCM 16-bit and 24-bit/7.1' \
  '  generated AC-3, E-AC-3, TrueHD, MP2, and DTS elementary frames' \
  '  MP1 linked/open-tested; no encoder is available in the host FFmpeg build'
