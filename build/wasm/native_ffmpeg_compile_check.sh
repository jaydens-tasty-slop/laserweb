#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
for program in python3 clang llvm-ar llvm-ranlib llvm-nm make cmp diff grep; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "required native FFmpeg check tool is missing: $program" >&2
    exit 2
  fi
done

export LC_ALL=C
export TZ=UTC
export SOURCE_DATE_EPOCH=1787341820
export ZERO_AR_DATE=1

work=$(mktemp -d "${TMPDIR:-/tmp}/laserweb-ffmpeg-native.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
"$repo_root/build/wasm/prepare_sources.sh" "$work/source"
python3 "$repo_root/build/wasm/embed_ffmpeg_fixture.py" \
  "$repo_root/build/wasm/fixtures/ffmpeg-positive.mpg" \
  "$work/ffmpeg-fixture.c"
ffmpeg="$work/source/ffmpeg"
build="$work/build"
mkdir -p "$build"
cd "$build"

"$ffmpeg/configure" \
  --cc=clang --ar=llvm-ar --ranlib=llvm-ranlib --nm=llvm-nm \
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
  --extra-ldflags='-Wl,--gc-sections'

for setting in \
  'CONFIG_AVUTIL 1' 'CONFIG_AVCODEC 1' 'CONFIG_AVFORMAT 1' \
  'CONFIG_AVDEVICE 0' 'CONFIG_AVFILTER 0' 'CONFIG_SWSCALE 0' \
  'CONFIG_SWRESAMPLE 0' 'CONFIG_GPL 0' 'CONFIG_VERSION3 0' \
  'CONFIG_NONFREE 0' 'CONFIG_NETWORK 0' 'CONFIG_ICONV 0' \
  'CONFIG_STATIC 1' 'CONFIG_SHARED 0' 'CONFIG_SMALL 1' \
  'HAVE_THREADS 0' 'HAVE_PTHREADS 0'; do
  read -r name value <<<"$setting"
  if ! grep -Fqx "#define $name $value" config.h; then
    echo "native FFmpeg configuration invariant failed: $name must be $value" >&2
    exit 1
  fi
done
grep -E '^#define CONFIG_[A-Z0-9_]+ 1$' config_components.h \
  >"$work/ffmpeg-components.txt"
if ! cmp -s "$repo_root/build/wasm/expected_ffmpeg_components.txt" \
    "$work/ffmpeg-components.txt"; then
  echo "native FFmpeg enabled-component inventory changed" >&2
  diff -u "$repo_root/build/wasm/expected_ffmpeg_components.txt" \
    "$work/ffmpeg-components.txt" >&2 || true
  exit 1
fi

make -j2
undefined_symbols="$work/undefined-symbols.txt"
llvm-nm --undefined-only libavutil/libavutil.a libavcodec/libavcodec.a \
  libavformat/libavformat.a >"$undefined_symbols"
forbidden_symbols='(^|[[:space:]])U[[:space:]]+(dlopen|dlsym|dlclose|pthread_[[:alnum:]_]*|socket|socketpair|connect|accept|accept4|bind|listen|send|sendto|recv|recvfrom|getaddrinfo|freeaddrinfo|dvdcss_[[:alnum:]_]*|aacs_[[:alnum:]_]*|bdplus_[[:alnum:]_]*)$'
if grep -Eiq "$forbidden_symbols" "$undefined_symbols"; then
  echo "forbidden optional, thread, or network symbol in native FFmpeg archives" >&2
  grep -Ei "$forbidden_symbols" "$undefined_symbols" >&2
  exit 1
fi

clang -std=c17 -Oz -g0 -DLASERWEB_NATIVE_SMOKE_MAIN=1 \
  -I"$build" -I"$ffmpeg" "$repo_root/build/wasm/ffmpeg_smoke.c" \
  "$work/ffmpeg-fixture.c" \
  -Wl,--gc-sections -Wl,--start-group libavformat/libavformat.a \
    libavcodec/libavcodec.a libavutil/libavutil.a -Wl,--end-group -lm \
  -o "$work/ffmpeg-smoke"
"$work/ffmpeg-smoke"

clang_version=$(clang --version)
printf 'native compiler: %s\n' "${clang_version%%$'\n'*}"
printf 'native FFmpeg custom-AVIO EOF and MPEG-2/AC-3 decode check passed: 6 enabled components\n'
