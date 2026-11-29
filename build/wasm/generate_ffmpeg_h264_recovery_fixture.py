#!/usr/bin/env python3

"""Generate LASERWEB's tiny non-IDR open-GOP H.264 recovery fixture."""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile


FFMPEG_VERSION_PREFIX = "ffmpeg version n9.0.1 "
X264_VERSION = "x264 0.165.3222 b35605a"
EXPECTED_SHA256 = "40aff65e2a3bba76427414344af5311e29fb9861566e768d367c9077534278d7"


def require_program(name: str) -> str:
    program = shutil.which(name)
    if program is None:
        raise SystemExit(f"{name} is required to regenerate the recovery fixture")
    return program


def first_output_line(command: list[str]) -> str:
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    output = result.stdout + result.stderr
    if not output.splitlines():
        raise SystemExit(f"version command produced no output: {command[0]}")
    return output.splitlines()[0]


def require_tools() -> str:
    ffmpeg = require_program("ffmpeg")
    x264 = require_program("x264")
    ffmpeg_version = first_output_line([ffmpeg, "-version"])
    if not ffmpeg_version.startswith(FFMPEG_VERSION_PREFIX):
        raise SystemExit(f"unexpected ffmpeg version: {ffmpeg_version!r}")
    x264_version = first_output_line([x264, "--version"])
    if x264_version != X264_VERSION:
        raise SystemExit(f"unexpected x264 version: {x264_version!r}")
    return ffmpeg


def generate(output: Path) -> None:
    if output.exists():
        raise SystemExit(f"output already exists: {output}")
    ffmpeg = require_tools()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="laserweb-h264-recovery-fixture-") as tmp:
        candidate = Path(tmp) / "open-gop-recovery.h264"
        command = [
            ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel", "error",
            "-f", "lavfi",
            "-i", "color=c=black:s=1280x720:r=24",
            "-frames:v", "48",
            "-an",
            "-c:v", "libx264",
            "-preset", "medium",
            "-profile:v", "high",
            "-level:v", "4.1",
            "-pix_fmt", "yuv420p",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-colorspace", "bt709",
            "-threads", "1",
            "-x264-params",
            "threads=1:lookahead_threads=1:sliced_threads=0:aud=1:"
            "repeat-headers=1:keyint=24:min-keyint=24:scenecut=0:"
            "bframes=2:ref=2:force-cfr=1:open-gop=1",
            "-f", "h264",
            str(candidate),
        ]
        result = subprocess.run(command, check=False, capture_output=True, text=True)
        if result.returncode:
            raise SystemExit(
                f"fixture command failed ({result.returncode}): {' '.join(command)}\n"
                f"{result.stdout}{result.stderr}"
            )
        encoded = candidate.read_bytes()
        digest = hashlib.sha256(encoded).hexdigest()
        if digest != EXPECTED_SHA256:
            raise SystemExit(f"generated recovery fixture has unexpected SHA-256: {digest}")
        output.write_bytes(encoded)


def verify(fixture: Path) -> None:
    if not fixture.is_file():
        raise SystemExit(f"fixture does not exist: {fixture}")
    with tempfile.TemporaryDirectory(prefix="laserweb-h264-recovery-verify-") as tmp:
        candidate = Path(tmp) / "candidate.h264"
        generate(candidate)
        if candidate.read_bytes() != fixture.read_bytes():
            raise SystemExit("regenerated H.264 recovery fixture differs")
    print(f"verified {fixture}")


def main() -> None:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    generate_parser = subparsers.add_parser("generate")
    generate_parser.add_argument("output", type=Path)
    verify_parser = subparsers.add_parser("verify")
    verify_parser.add_argument("fixture", type=Path)
    arguments = parser.parse_args()
    if arguments.command == "generate":
        generate(arguments.output)
    else:
        verify(arguments.fixture)


if __name__ == "__main__":
    main()
