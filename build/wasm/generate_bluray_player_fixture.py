#!/usr/bin/env python3

"""Generate LASERWEB's tiny clear AVC/HEVC and AC-3 Blu-ray fixtures."""

from __future__ import annotations

import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile


FFMPEG_VERSION_PREFIX = "ffmpeg version n9.0.1 "
X264_VERSION = "x264 0.165.3222 b35605a"
X265_VERSION = "x265 [info]: HEVC encoder version 4.3"
TSMUXER_VERSION = (
    "tsMuxeR version 2.6.16-git-c6b1186. github.com/justdan96/tsMuxer"
)
MODES = {
    "progressive": {
        "volume_id": "LASERWEB_BD_PLAYER_TEST",
        "rate": "24",
        "frames": "24",
        "keyint": "24",
        "bframes": "2",
        "mux_rate": "24",
        "interlaced": False,
        "codec": "h264",
        "resolution": "1920x1080",
    },
    "interlaced": {
        "volume_id": "LASERWEB_BD_INTERLACE_TEST",
        "rate": "30000/1001",
        "frames": "30",
        "keyint": "30",
        "bframes": "2",
        "mux_rate": "29.970",
        "interlaced": True,
        "codec": "h264",
        "resolution": "1920x1080",
    },
    "uhd-hevc": {
        "volume_id": "LASERWEB_BD_HEVC_TEST",
        "rate": "24",
        "frames": "24",
        "keyint": "24",
        "bframes": "2",
        "mux_rate": "24",
        "interlaced": False,
        "codec": "hevc",
        "resolution": "3840x2160",
    },
}
SECTOR_SIZE = 2048


def require_program(name: str) -> str:
    program = shutil.which(name)
    if program is None:
        raise SystemExit(f"{name} is required to regenerate the Blu-ray player fixture")
    return program


def first_output_line(command: list[str]) -> str:
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    output = result.stdout + result.stderr
    if not output.splitlines():
        raise SystemExit(f"version command produced no output: {command[0]}")
    return output.splitlines()[0]


def require_tools(codec: str) -> tuple[str, str]:
    ffmpeg = require_program("ffmpeg")
    tsmuxer = require_program("tsmuxer")
    ffmpeg_version = first_output_line([ffmpeg, "-version"])
    if not ffmpeg_version.startswith(FFMPEG_VERSION_PREFIX):
        raise SystemExit(f"unexpected ffmpeg version: {ffmpeg_version!r}")
    encoder = require_program("x265" if codec == "hevc" else "x264")
    encoder_version = first_output_line([encoder, "--version"])
    expected_encoder_version = X265_VERSION if codec == "hevc" else X264_VERSION
    if encoder_version != expected_encoder_version:
        raise SystemExit(f"unexpected encoder version: {encoder_version!r}")
    tsmuxer_version = first_output_line([tsmuxer])
    if tsmuxer_version != TSMUXER_VERSION:
        raise SystemExit(f"unexpected tsMuxeR version: {tsmuxer_version!r}")
    return ffmpeg, tsmuxer


def run(command: list[str]) -> None:
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(
            f"fixture command failed ({result.returncode}): {' '.join(command)}\n"
            f"{result.stdout}{result.stderr}"
        )


def generate(output: Path, mode_name: str) -> None:
    if output.exists():
        raise SystemExit(f"output already exists: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    mode = MODES[mode_name]
    ffmpeg, tsmuxer = require_tools(str(mode["codec"]))
    with tempfile.TemporaryDirectory(prefix="laserweb-bluray-player-fixture-") as tmp:
        temporary = Path(tmp)
        video = temporary / ("video.265" if mode["codec"] == "hevc" else "video.264")
        audio = temporary / "audio.ac3"
        meta = temporary / "fixture.meta"
        candidate = temporary / "fixture.iso"

        video_command = [
            ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel", "error",
            "-f", "lavfi",
            "-i", f"color=c=black:s={mode['resolution']}:r={mode['rate']}",
            "-frames:v", str(mode["frames"]),
            "-an",
            "-c:v", "libx265" if mode["codec"] == "hevc" else "libx264",
            "-preset", "medium",
            "-profile:v", "main10" if mode["codec"] == "hevc" else "high",
            "-level:v", "5.1" if mode["codec"] == "hevc" else "4.1",
            "-pix_fmt", "yuv420p10le" if mode["codec"] == "hevc" else "yuv420p",
        ]
        if mode["interlaced"]:
            # Mark the synthetic source frames as top-field-first before x264
            # sees them. Without this, x264's MBAFF POC starts on an odd value
            # and the pinned tsMuxeR build doubles PTS spacing at mux time.
            video_command.extend(["-vf", "setfield=tff", "-flags", "+ilme+ildct"])
        video_command.extend([
            "-color_primaries", "bt2020" if mode["codec"] == "hevc" else "bt709",
            "-color_trc", "bt2020-10" if mode["codec"] == "hevc" else "bt709",
            "-colorspace", "bt2020nc" if mode["codec"] == "hevc" else "bt709",
            "-threads", "1",
            "-x265-params" if mode["codec"] == "hevc" else "-x264-params",
            (
                "pools=none:frame-threads=1:wpp=0:high-tier=1:level-idc=5.1:"
                "aud=1:repeat-headers=1:"
                f"keyint={mode['keyint']}:min-keyint={mode['keyint']}:"
                f"scenecut=0:bframes={mode['bframes']}:ref=2:open-gop=0"
                if mode["codec"] == "hevc" else
                "threads=1:lookahead_threads=1:sliced_threads=0:aud=1:"
                f"repeat-headers=1:keyint={mode['keyint']}:"
                f"min-keyint={mode['keyint']}:scenecut=0:"
                f"bframes={mode['bframes']}:ref=2:force-cfr=1" +
                (":interlaced=1:tff=1" if mode["interlaced"] else "")
            ),
            "-f", "hevc" if mode["codec"] == "hevc" else "h264",
            str(video),
        ])
        run(video_command)
        run([
            ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel", "error",
            "-f", "lavfi",
            "-i", "anullsrc=channel_layout=5.1(side):sample_rate=48000",
            "-t", "1",
            "-vn",
            "-c:a", "ac3",
            "-b:a", "448k",
            "-threads", "1",
            "-f", "ac3",
            str(audio),
        ])
        meta.write_text(
            "MUXOPT --blu-ray --constant-iso-hdr --no-asyncio "
            f"--label={mode['volume_id']} --custom-chapters=00:00:00.000\n"
            f"{'V_MPEGH/ISO/HEVC' if mode['codec'] == 'hevc' else 'V_MPEG4/ISO/AVC'}, "
            f"{video}, fps={mode['mux_rate']}, "
            "insertSEI, contSPS, lang=und\n"
            f"A_AC3, {audio}, lang=eng, default\n",
            encoding="utf-8",
        )
        run([tsmuxer, str(meta), str(candidate)])
        image = candidate.read_bytes()
        if len(image) == 0 or len(image) % SECTOR_SIZE:
            raise SystemExit("generated Blu-ray player fixture is not sector aligned")
        if b"BDMV" not in image or str(mode["volume_id"]).encode("ascii") not in image:
            raise SystemExit("generated Blu-ray player fixture lacks its locked BDMV identity")
        output.write_bytes(image)


def verify(fixture: Path, mode_name: str) -> None:
    if not fixture.is_file():
        raise SystemExit(f"fixture does not exist: {fixture}")
    with tempfile.TemporaryDirectory(prefix="laserweb-bluray-player-verify-") as tmp:
        candidate = Path(tmp) / "candidate.iso"
        generate(candidate, mode_name)
        if candidate.read_bytes() != fixture.read_bytes():
            raise SystemExit("regenerated Blu-ray player fixture differs")
    print(f"verified {fixture}")


def main() -> None:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    generate_parser = subparsers.add_parser("generate")
    generate_parser.add_argument("output", type=Path)
    generate_parser.add_argument("--mode", choices=MODES, default="progressive")
    verify_parser = subparsers.add_parser("verify")
    verify_parser.add_argument("fixture", type=Path)
    verify_parser.add_argument("--mode", choices=MODES, default="progressive")
    arguments = parser.parse_args()
    if arguments.command == "generate":
        generate(arguments.output, arguments.mode)
    else:
        verify(arguments.fixture, arguments.mode)


if __name__ == "__main__":
    main()
