#!/usr/bin/env python3
"""Generate or verify LASERWEB's tiny clear DVD-Video sector fixture."""

from __future__ import annotations

import argparse
import binascii
import hashlib
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile


FIXED_EPOCH = 1788652800  # 2026-09-06T00:00:00Z
FIXTURE_NAME = "dvd-video-minimal.iso"
VOLUME_ID = "LASERWEB_DVD_TEST"
SECTOR_SIZE = 2048
VIDEO_FRAME_COUNT = 36
VIDEO_RATE = "30000/1001"
SAMPLE_RATE = 48000
SAMPLE_COUNT = 57600
FFMPEG_VERSIONS = ("9.0.1", "n9.0.1")
EXPECTED_DVDAUTHOR_VERSION = "DVDAuthor::dvdauthor, version 0.7.2."
EXPECTED_MKISOFS_VERSION = "mkisofs 3.02a09 (--)"
EXPECTED_SHA256 = "313d702c7ffd3055c8013e09e24890b975c4b5c20dc5e8c55d4ada52af054c3f"
FIXED_ISO_DATE = b"2026090600000000\x00"
FIXED_ISO_SHORT_DATE = bytes((126, 9, 6, 0, 0, 0, 0))
FIXED_UDF_TIMESTAMP = struct.pack(
    "<HH8B", 0x1000, 2026, 9, 6, 0, 0, 0, 0, 0, 0
)

# genisoimage's fixed DVD layout for this exact five-file VIDEO_TS tree.
# Timestamp offsets are relative to the 2,048-byte UDF descriptor.
UDF_DESCRIPTORS = {
    32: (1, (376,)),
    48: (1, (376,)),
    64: (9, (16,)),
    257: (256, (16,)),
    259: (261, (72, 84, 96)),
    261: (261, (72, 84, 96)),
    263: (261, (72, 84, 96)),
    265: (261, (72, 84, 96)),
    266: (261, (72, 84, 96)),
    267: (261, (72, 84, 96)),
    268: (261, (72, 84, 96)),
    269: (261, (72, 84, 96)),
}
ISO_DIRECTORY_SECTORS = (274, 275, 276)
UNALLOCATED_PADDING = range(281, 307)


def sha256_bytes(data: bytes | bytearray) -> str:
    return hashlib.sha256(data).hexdigest()


def program(name: str) -> str:
    executable = shutil.which(name)
    if executable is None:
        raise RuntimeError(f"{name} is required to generate the DVD fixture")
    return executable


def require_tools() -> tuple[str, str, str]:
    ffmpeg = program("ffmpeg")
    reported = subprocess.run(
        [ffmpeg, "-version"], check=True, capture_output=True, text=True
    ).stdout.splitlines()[0]
    if not any(reported.startswith(f"ffmpeg version {version} ") for version in FFMPEG_VERSIONS):
        raise RuntimeError(f"fixture generation requires FFmpeg 9.0.1; got: {reported}")

    dvdauthor = program("dvdauthor")
    version = subprocess.run(
        [dvdauthor, "-h"], check=False, capture_output=True, text=True
    )
    first_line = (version.stdout + version.stderr).splitlines()[0]
    if first_line != EXPECTED_DVDAUTHOR_VERSION:
        raise RuntimeError(
            f"dvdauthor must report {EXPECTED_DVDAUTHOR_VERSION!r}; got {first_line!r}"
        )

    genisoimage = program("genisoimage")
    version = subprocess.run(
        [genisoimage, "--version"], check=True, capture_output=True, text=True
    )
    first_line = (version.stdout + version.stderr).splitlines()[0]
    if first_line != EXPECTED_MKISOFS_VERSION:
        raise RuntimeError(
            f"genisoimage must report {EXPECTED_MKISOFS_VERSION!r}; got {first_line!r}"
        )
    return ffmpeg, dvdauthor, genisoimage


def udf_tag_is_valid(sector: memoryview) -> bool:
    crc_length = int.from_bytes(sector[10:12], "little")
    if crc_length > SECTOR_SIZE - 16:
        return False
    checksum = sum(sector[0:4]) + sum(sector[5:16])
    crc = binascii.crc_hqx(sector[16 : 16 + crc_length], 0)
    return sector[4] == checksum & 0xFF and int.from_bytes(
        sector[8:10], "little"
    ) == crc


def update_udf_tag(sector: memoryview) -> None:
    crc_length = int.from_bytes(sector[10:12], "little")
    crc = binascii.crc_hqx(sector[16 : 16 + crc_length], 0)
    sector[8:10] = crc.to_bytes(2, "little")
    sector[4] = 0
    sector[4] = (sum(sector[0:4]) + sum(sector[5:16])) & 0xFF


def normalize_iso_directory_dates(sector: memoryview, lba: int) -> None:
    cursor = 0
    records = 0
    while cursor < SECTOR_SIZE and sector[cursor] != 0:
        length = sector[cursor]
        if length < 34 or cursor + length > SECTOR_SIZE:
            raise RuntimeError(f"unexpected ISO directory record at LBA {lba}")
        sector[cursor + 18 : cursor + 25] = FIXED_ISO_SHORT_DATE

        identifier_length = sector[cursor + 32]
        system_use = cursor + 33 + identifier_length
        if system_use & 1:
            system_use += 1
        record_end = cursor + length
        while system_use + 4 <= record_end:
            entry_length = sector[system_use + 2]
            if entry_length == 0:
                break
            if entry_length < 4 or system_use + entry_length > record_end:
                raise RuntimeError(
                    f"unexpected ISO system-use entry at LBA {lba}"
                )
            if bytes(sector[system_use : system_use + 2]) == b"TF":
                if entry_length < 5:
                    raise RuntimeError(f"short ISO TF entry at LBA {lba}")
                flags = sector[system_use + 4]
                timestamp_length = 17 if flags & 0x80 else 7
                timestamp_count = (flags & 0x7F).bit_count()
                if entry_length != 5 + timestamp_count * timestamp_length:
                    raise RuntimeError(f"unexpected ISO TF entry at LBA {lba}")
                if timestamp_length != len(FIXED_ISO_SHORT_DATE):
                    raise RuntimeError(f"unexpected long ISO TF entry at LBA {lba}")
                for index in range(timestamp_count):
                    timestamp = system_use + 5 + index * timestamp_length
                    sector[
                        timestamp : timestamp + timestamp_length
                    ] = FIXED_ISO_SHORT_DATE
            system_use += entry_length
        cursor += length
        records += 1
    if records < 2:
        raise RuntimeError(f"unexpected empty ISO directory at LBA {lba}")


def normalize_image(image: bytearray) -> None:
    if len(image) != 498 * SECTOR_SIZE:
        raise RuntimeError(f"unexpected DVD image size: {len(image)}")

    pvd = memoryview(image)[16 * SECTOR_SIZE : 17 * SECTOR_SIZE]
    if bytes(pvd[0:7]) != b"\x01CD001\x01":
        raise RuntimeError("generated DVD fixture has an unexpected ISO PVD")
    for offset in (813, 830, 847, 864):
        pvd[offset : offset + len(FIXED_ISO_DATE)] = FIXED_ISO_DATE

    diagnostic = memoryview(image)[21 * SECTOR_SIZE : 22 * SECTOR_SIZE]
    if bytes(diagnostic[0:4]) != b"MKI ":
        raise RuntimeError("generated DVD fixture has an unexpected diagnostic sector")
    diagnostic[:] = bytes(SECTOR_SIZE)

    for lba, (expected_tag, timestamp_offsets) in UDF_DESCRIPTORS.items():
        sector = memoryview(image)[lba * SECTOR_SIZE : (lba + 1) * SECTOR_SIZE]
        if int.from_bytes(sector[0:2], "little") != expected_tag or not udf_tag_is_valid(sector):
            raise RuntimeError(f"unexpected UDF descriptor at LBA {lba}")
        if expected_tag == 1:
            if sector[72] != 8 or sector[199] != 17:
                raise RuntimeError(f"unexpected UDF volume-set identifier at LBA {lba}")
            sector[73:89] = b"LASERWEBFIXTURE1"
        for offset in timestamp_offsets:
            sector[offset : offset + len(FIXED_UDF_TIMESTAMP)] = FIXED_UDF_TIMESTAMP
        update_udf_tag(sector)
        if not udf_tag_is_valid(sector):
            raise RuntimeError(f"failed to update UDF descriptor at LBA {lba}")

    for lba in ISO_DIRECTORY_SECTORS:
        normalize_iso_directory_dates(
            memoryview(image)[lba * SECTOR_SIZE : (lba + 1) * SECTOR_SIZE], lba
        )

    # genisoimage 3.02a09 leaves allocator contents in this unreferenced gap
    # between VIDEO_TS.IFO and VIDEO_TS.BUP. It is outside every ISO/UDF file
    # extent; canonical zeroes avoid recording process memory in the fixture.
    for lba in UNALLOCATED_PADDING:
        image[lba * SECTOR_SIZE : (lba + 1) * SECTOR_SIZE] = bytes(SECTOR_SIZE)


def generate(destination: Path) -> None:
    if destination.exists():
        raise RuntimeError(f"refusing to overwrite existing fixture: {destination}")
    ffmpeg, dvdauthor, genisoimage = require_tools()
    environment = dict(os.environ)
    environment.update(
        {
            "LC_ALL": "C",
            "TZ": "UTC",
            "SOURCE_DATE_EPOCH": str(FIXED_EPOCH),
            "VIDEO_FORMAT": "NTSC",
        }
    )

    with tempfile.TemporaryDirectory(prefix="laserweb-dvd-fixture-") as temporary:
        work = Path(temporary)
        raw_video = work / "black-720x480-yuv420p.raw"
        raw_audio = work / "silence-mono-s16le.raw"
        title = work / "title.vob"
        disc = work / "disc"
        raw_iso = work / "raw.iso"
        (disc / "VIDEO_TS").mkdir(parents=True)
        (disc / "AUDIO_TS").mkdir()

        frame = bytes([16]) * (720 * 480) + bytes([128]) * (360 * 240 * 2)
        raw_video.write_bytes(frame * VIDEO_FRAME_COUNT)
        raw_audio.write_bytes(bytes(SAMPLE_COUNT * 2))

        subprocess.run(
            [
                ffmpeg,
                "-hide_banner", "-loglevel", "fatal", "-nostdin",
                "-cpuflags", "0", "-filter_threads", "1",
                "-filter_complex_threads", "1",
                "-f", "rawvideo", "-pixel_format", "yuv420p",
                "-video_size", "720x480", "-framerate", VIDEO_RATE,
                "-i", str(raw_video),
                "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1",
                "-i", str(raw_audio),
                "-map", "0:v:0", "-map", "1:a:0",
                "-threads:v", "1", "-threads:a", "1",
                "-c:v", "mpeg2video", "-pix_fmt", "yuv420p",
                "-r", VIDEO_RATE, "-g", "15", "-bf", "0",
                "-b:v", "1000k", "-maxrate", "9000k", "-bufsize", "1835008",
                "-c:a", "ac3", "-b:a", "96k", "-ar", str(SAMPLE_RATE), "-ac", "1",
                "-map_metadata", "-1", "-fflags", "+bitexact",
                "-flags:v", "+bitexact", "-flags:a", "+bitexact",
                "-muxpreload", "0", "-muxdelay", "0", "-f", "dvd", str(title),
            ],
            check=True,
            env=environment,
        )
        subprocess.run(
            [dvdauthor, "-o", str(disc), "-t", str(title)],
            check=True,
            env=environment,
            stdout=subprocess.DEVNULL,
        )
        subprocess.run(
            [dvdauthor, "-T", "-o", str(disc)],
            check=True,
            env=environment,
            stdout=subprocess.DEVNULL,
        )
        for path in sorted(disc.rglob("*"), reverse=True) + [disc]:
            os.utime(path, (FIXED_EPOCH, FIXED_EPOCH), follow_symlinks=False)

        subprocess.run(
            [
                genisoimage,
                "-quiet", "-dvd-video", "-udf", "-no-rr",
                "-modification-date", "2026-09-06 00:00:00 +0000",
                "-V", VOLUME_ID, "-volset", VOLUME_ID,
                "-A", "LASERWEB", "-publisher", "LASERWEB", "-preparer", "LASERWEB",
                "-uid", "0", "-gid", "0", "-dir-mode", "0555", "-file-mode", "0444",
                "-o", str(raw_iso), str(disc),
            ],
            check=True,
            env=environment,
        )
        image = bytearray(raw_iso.read_bytes())
        normalize_image(image)
        digest = sha256_bytes(image)
        if digest != EXPECTED_SHA256:
            raise RuntimeError(
                f"generated fixture SHA-256 changed: expected {EXPECTED_SHA256}, got {digest}"
            )
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(image)
        print(f"generated {destination}: {len(image)} bytes, sha256={digest}")


def verify(fixture: Path) -> None:
    if not fixture.is_file():
        raise RuntimeError(f"fixture does not exist: {fixture}")
    fixture_digest = sha256_bytes(fixture.read_bytes())
    if fixture_digest != EXPECTED_SHA256:
        raise RuntimeError(
            f"fixture SHA-256 changed: expected {EXPECTED_SHA256}, got {fixture_digest}"
        )
    with tempfile.TemporaryDirectory(prefix="laserweb-dvd-fixture-verify-") as temporary:
        candidate = Path(temporary) / FIXTURE_NAME
        generate(candidate)
        if candidate.read_bytes() != fixture.read_bytes():
            raise RuntimeError("regenerated DVD fixture differs")
    print(f"verified deterministic fixture: {fixture}, sha256={fixture_digest}")


def main() -> int:
    default_fixture = Path(__file__).resolve().parent / "fixtures" / FIXTURE_NAME
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--generate", type=Path, metavar="OUTPUT")
    group.add_argument("--verify", action="store_true")
    arguments = parser.parse_args()
    try:
        if arguments.generate is not None:
            generate(arguments.generate.resolve())
        else:
            verify(default_fixture)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"DVD fixture generation failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
