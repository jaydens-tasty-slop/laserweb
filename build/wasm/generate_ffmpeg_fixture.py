#!/usr/bin/env python3
"""Generate or verify LASERWEB's tiny synthetic MPEG-PS decode fixture."""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


FFMPEG_VERSIONS = ("9.0.1", "n9.0.1")
EXPECTED_SHA256 = "d6d352168c3018a42e84735a11a6fc32b18030aabff8fa715f109519963cbb1f"
FIXTURE_NAME = "ffmpeg-positive.mpg"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(64 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require_ffmpeg() -> str:
    executable = shutil.which("ffmpeg")
    if executable is None:
        raise RuntimeError("ffmpeg is required to generate the fixture")
    version = subprocess.run(
        [executable, "-version"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.splitlines()[0]
    if not any(version.startswith(f"ffmpeg version {candidate} ")
               for candidate in FFMPEG_VERSIONS):
        raise RuntimeError(
            f"fixture generation requires FFmpeg 9.0.1; got: {version}"
        )
    return executable


def generate(destination: Path) -> None:
    ffmpeg = require_ffmpeg()
    environment = dict(os.environ)
    environment.update(
        {
            "LC_ALL": "C",
            "TZ": "UTC",
            "SOURCE_DATE_EPOCH": "1787341820",
        }
    )

    with tempfile.TemporaryDirectory(prefix="laserweb-ffmpeg-fixture.") as temporary:
        work = Path(temporary)
        video = work / "black-16x16-yuv420p.raw"
        audio = work / "silence-mono-s16le.raw"
        encoded = work / FIXTURE_NAME

        # Two 16x16 limited-range YUV420P black frames: Y=16, U=V=128.
        video_frame = bytes([16]) * (16 * 16) + bytes([128]) * (8 * 8 * 2)
        video.write_bytes(video_frame * 2)
        # Two complete 1,536-sample AC-3 frames of mono signed-16-bit silence.
        audio.write_bytes(bytes(2 * 1536 * 2))

        command = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "fatal",
            "-nostdin",
            "-cpuflags",
            "0",
            "-filter_threads",
            "1",
            "-filter_complex_threads",
            "1",
            "-f",
            "rawvideo",
            "-pixel_format",
            "yuv420p",
            "-video_size",
            "16x16",
            "-framerate",
            "25",
            "-i",
            str(video),
            "-f",
            "s16le",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-i",
            str(audio),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-threads:v",
            "1",
            "-threads:a",
            "1",
            "-c:v",
            "mpeg2video",
            "-g",
            "1",
            "-bf",
            "0",
            "-q:v",
            "2",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "ac3",
            "-b:a",
            "32k",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-map_metadata",
            "-1",
            "-fflags",
            "+bitexact",
            "-flags:v",
            "+bitexact",
            "-flags:a",
            "+bitexact",
            "-muxpreload",
            "0",
            "-muxdelay",
            "0",
            "-f",
            "vob",
            str(encoded),
        ]
        subprocess.run(command, check=True, env=environment)

        digest = sha256(encoded)
        if digest != EXPECTED_SHA256:
            raise RuntimeError(
                f"generated fixture SHA-256 changed: expected {EXPECTED_SHA256}, got {digest}"
            )
        if destination.exists():
            raise RuntimeError(f"refusing to overwrite existing fixture: {destination}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(encoded, destination)
        print(f"generated {destination}: {encoded.stat().st_size} bytes, sha256={digest}")


def verify(fixture: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="laserweb-ffmpeg-fixture-verify.") as temporary:
        regenerated = Path(temporary) / FIXTURE_NAME
        generate(regenerated)
        expected = fixture.read_bytes()
        actual = regenerated.read_bytes()
        if actual != expected:
            raise RuntimeError(
                f"fixture differs from the deterministic recipe: {fixture}"
            )
        print(f"verified deterministic fixture: {fixture}, sha256={sha256(fixture)}")


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    default_fixture = script_dir / "fixtures" / FIXTURE_NAME
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--generate", type=Path, metavar="OUTPUT")
    group.add_argument(
        "--verify",
        action="store_true",
        help=f"regenerate and compare {default_fixture}",
    )
    arguments = parser.parse_args()
    try:
        if arguments.generate is not None:
            generate(arguments.generate.resolve())
        else:
            verify(default_fixture)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"fixture generation failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
