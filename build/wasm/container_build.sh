#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
image='docker.io/emscripten/emsdk@sha256:96617f27fe16421588241def73908fd348a7f9d260440ed0d00b36dcf7a063cc'
mode=${1:-build}
destination=${2:-}

engine=${CONTAINER_ENGINE:-}
if [[ -z "$engine" ]]; then
  # Prefer Podman because distributions commonly install a `docker` shim that
  # actually invokes rootless Podman and therefore still needs keep-id.
  if command -v podman >/dev/null 2>&1; then
    engine=podman
  elif command -v docker >/dev/null 2>&1; then
    engine=docker
  else
    echo "docker or podman is required; no container engine was found" >&2
    exit 2
  fi
fi
case "$mode" in
  build) script=/src/build/wasm/build_dvd.sh ;;
  repro) script=/src/build/wasm/repro_check.sh ;;
  bluray-build) script=/src/build/wasm/build_bluray.sh ;;
  bluray-repro) script=/src/build/wasm/repro_bluray.sh ;;
  ffmpeg-build) script=/src/build/wasm/build_ffmpeg.sh ;;
  ffmpeg-repro) script=/src/build/wasm/repro_ffmpeg.sh ;;
  dvd-player-build) script=/src/build/wasm/build_dvd_player.sh ;;
  dvd-player-repro) script=/src/build/wasm/repro_dvd_player.sh ;;
  bluray-player-build) script=/src/build/wasm/build_bluray_player.sh ;;
  bluray-player-repro) script=/src/build/wasm/repro_bluray_player.sh ;;
  ffmpeg-h264-decoder-build) script=/src/build/wasm/build_ffmpeg_h264_decoder.sh ;;
  ffmpeg-h264-decoder-repro) script=/src/build/wasm/repro_ffmpeg_h264_decoder.sh ;;
  ffmpeg-video-decoder-build) script=/src/build/wasm/build_ffmpeg_video_decoder.sh ;;
  ffmpeg-video-decoder-repro) script=/src/build/wasm/repro_ffmpeg_video_decoder.sh ;;
  ffmpeg-audio-decoder-build) script=/src/build/wasm/build_ffmpeg_audio_decoder.sh ;;
  ffmpeg-audio-decoder-repro) script=/src/build/wasm/repro_ffmpeg_audio_decoder.sh ;;
  *) echo "usage: $0 [build|repro|bluray-build|bluray-repro|ffmpeg-build|ffmpeg-repro|dvd-player-build|dvd-player-repro|bluray-player-build|bluray-player-repro|ffmpeg-h264-decoder-build|ffmpeg-h264-decoder-repro|ffmpeg-video-decoder-build|ffmpeg-video-decoder-repro|ffmpeg-audio-decoder-build|ffmpeg-audio-decoder-repro] [OUTPUT]" >&2; exit 2 ;;
esac

output=${destination:-"$repo_root/build/wasm/out"}
mkdir -p "$output"
output=$(cd -- "$output" && pwd)
user_args=(--user "$(id -u):$(id -g)")
if [[ "$(basename -- "$engine")" == podman ]]; then
  # Rootless Podman needs keep-id so --user names the actual bind-mount owner
  # instead of a subordinate-ID mapping. Docker uses its ordinary --user map.
  user_args=(--userns=keep-id --user "$(id -u):$(id -g)")
fi
"$engine" run --rm --network none \
  "${user_args[@]}" \
  --env EM_CACHE=/tmp/laserweb-em-cache \
  --volume "$repo_root:/src:ro" \
  --volume "$output:/out:rw" \
  "$image" /bin/bash "$script" /out
