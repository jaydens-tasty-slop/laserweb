#!/usr/bin/env python3

"""Generate the minimal clear UDF/BDMV image used by the libbluray callback proof."""

from __future__ import annotations

import argparse
import binascii
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile


FIXED_EPOCH = 1788652800  # 2026-09-06T00:00:00Z
VOLUME_ID = "LASERWEB_BD_TEST"
SECTOR_SIZE = 2048
EXPECTED_MKISOFS_VERSION = "mkisofs 3.02a09 (--)"
FIXED_ISO_DATE = b"2026090600000000\x00"
FIXED_UDF_TIMESTAMP = struct.pack(
    "<HH8B", 0x1000, 2026, 9, 6, 0, 0, 0, 0, 0, 0
)
UDF_DESCRIPTORS = {
    32: (1, (376,)),
    48: (1, (376,)),
    64: (9, (16,)),
    257: (256, (16,)),
    259: (261, (72, 84, 96)),
    261: (261, (72, 84, 96)),
    263: (261, (72, 84, 96)),
    265: (261, (72, 84, 96)),
}
ISO_DIRECTORY_SECTORS = {
    270: 12,
    271: 16,
    272: 8,
}
FIXED_ISO_SHORT_DATE = bytes((126, 9, 6, 0, 0, 0, 0))


def minimal_index() -> bytes:
    data = bytearray(108)
    data[0:4] = b"INDX"
    data[4:8] = b"0200"
    data[8:12] = (78).to_bytes(4, "big")
    data[12:16] = (0).to_bytes(4, "big")

    data[40:44] = (34).to_bytes(4, "big")
    # The 34-byte application-info body remains zero: 2D output, SDR, and
    # unspecified video format/frame rate with zero provider data.

    cursor = 78
    data[cursor : cursor + 4] = (26).to_bytes(4, "big")
    cursor += 4

    # First play is an HDMV movie object with id_ref 0. It need not exist for
    # bd_open_stream() detection; this proof never starts playback.
    data[cursor] = 0x40  # two-bit object_type = 1 (HDMV)
    data[cursor + 6 : cursor + 8] = (0).to_bytes(2, "big")
    cursor += 12
    # Top menu is absent (HDMV id_ref 0xffff).
    data[cursor] = 0x40
    data[cursor + 6 : cursor + 8] = (0xFFFF).to_bytes(2, "big")
    cursor += 12
    data[cursor : cursor + 2] = (0).to_bytes(2, "big")
    return bytes(data)


def require_genisoimage() -> str:
    program = shutil.which("genisoimage")
    if program is None:
        raise SystemExit("genisoimage is required to regenerate the Blu-ray fixture")
    version = subprocess.run(
        [program, "--version"], check=True, capture_output=True, text=True
    )
    reported = (version.stdout + version.stderr).splitlines()[0]
    if reported != EXPECTED_MKISOFS_VERSION:
        raise SystemExit(
            f"genisoimage must report {EXPECTED_MKISOFS_VERSION!r}, got {reported!r}"
        )
    return program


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


def normalize_image(image: bytearray) -> None:
    if len(image) % SECTOR_SIZE:
        raise SystemExit("generated Blu-ray fixture is not sector aligned")

    pvd = memoryview(image)[16 * SECTOR_SIZE : 17 * SECTOR_SIZE]
    if bytes(pvd[0:7]) != b"\x01CD001\x01":
        raise SystemExit("generated Blu-ray fixture has an unexpected ISO PVD")
    for offset in (813, 830, 864):
        pvd[offset : offset + len(FIXED_ISO_DATE)] = FIXED_ISO_DATE

    # mkisofs writes its wall clock, output path, and complete command line in
    # an unreferenced diagnostic system-area sector. It is not part of either
    # filesystem and is deliberately omitted from the canonical fixture.
    diagnostic = memoryview(image)[21 * SECTOR_SIZE : 22 * SECTOR_SIZE]
    if bytes(diagnostic[0:4]) != b"MKI ":
        raise SystemExit("generated Blu-ray fixture has an unexpected diagnostic sector")
    diagnostic[:] = bytes(SECTOR_SIZE)

    # ISO directory records and their mkisofs TF extensions repeat atime,
    # mtime, and ctime. POSIX does not permit setting ctime, so canonicalize
    # the twelve short-form timestamps in each of this fixed fixture's two
    # directory sectors.
    for lba, expected_timestamp_count in ISO_DIRECTORY_SECTORS.items():
        sector = memoryview(image)[lba * SECTOR_SIZE : (lba + 1) * SECTOR_SIZE]
        offsets = []
        for offset in range(SECTOR_SIZE - len(FIXED_ISO_SHORT_DATE) + 1):
            year, month, day, hour, minute, second, timezone = sector[
                offset : offset + len(FIXED_ISO_SHORT_DATE)
            ]
            signed_timezone = timezone if timezone < 128 else timezone - 256
            if (
                70 <= year <= 200
                and 1 <= month <= 12
                and 1 <= day <= 31
                and hour < 24
                and minute < 60
                and second < 60
                and -48 <= signed_timezone <= 52
            ):
                offsets.append(offset)
        if len(offsets) != expected_timestamp_count:
            raise SystemExit(
                f"unexpected ISO timestamp layout at LBA {lba}: "
                f"found {len(offsets)}, expected {expected_timestamp_count}"
            )
        for offset in offsets:
            sector[offset : offset + len(FIXED_ISO_SHORT_DATE)] = FIXED_ISO_SHORT_DATE

    for lba, (expected_tag, timestamp_offsets) in UDF_DESCRIPTORS.items():
        sector = memoryview(image)[lba * SECTOR_SIZE : (lba + 1) * SECTOR_SIZE]
        tag = int.from_bytes(sector[0:2], "little")
        if tag != expected_tag or not udf_tag_is_valid(sector):
            raise SystemExit(f"unexpected UDF descriptor at LBA {lba}")
        if tag == 1:
            if sector[72] != 8 or sector[199] != 17:
                raise SystemExit(f"unexpected UDF volume-set identifier at LBA {lba}")
            sector[73:89] = b"LASERWEBFIXTURE1"
        for offset in timestamp_offsets:
            sector[offset : offset + len(FIXED_UDF_TIMESTAMP)] = FIXED_UDF_TIMESTAMP
        update_udf_tag(sector)
        if not udf_tag_is_valid(sector):
            raise SystemExit(f"failed to update UDF descriptor at LBA {lba}")


def generate(output: Path) -> None:
    if output.exists():
        raise SystemExit(f"output already exists: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="laserweb-bluray-fixture-") as temporary:
        raw_output = Path(temporary, "raw.iso")
        root = Path(temporary, "root")
        bdmv = root / "BDMV"
        bdmv.mkdir(parents=True)
        playlist = bdmv / "PLAYLIST"
        playlist.mkdir()
        index = bdmv / "index.bdmv"
        index.write_bytes(minimal_index())
        for path in (index, playlist, bdmv, root):
            os.utime(path, (FIXED_EPOCH, FIXED_EPOCH), follow_symlinks=False)

        environment = dict(os.environ)
        environment.update({
            "LC_ALL": "C",
            "TZ": "UTC",
            "SOURCE_DATE_EPOCH": str(FIXED_EPOCH),
        })
        subprocess.run([
            require_genisoimage(),
            "-quiet",
            "-udf",
            "-iso-level", "3",
            "-no-rr",
            "-modification-date", "2026-09-06 00:00:00 +0000",
            "-sysid", "LASERWEB",
            "-V", VOLUME_ID,
            "-volset", VOLUME_ID,
            "-A", "LASERWEB",
            "-publisher", "LASERWEB",
            "-preparer", "LASERWEB",
            "-uid", "0",
            "-gid", "0",
            "-dir-mode", "0555",
            "-file-mode", "0444",
            "-o", str(raw_output),
            str(root),
        ], check=True, env=environment)
        image = bytearray(raw_output.read_bytes())
        normalize_image(image)
        output.write_bytes(image)


def verify(fixture: Path) -> None:
    if not fixture.is_file():
        raise SystemExit(f"fixture does not exist: {fixture}")
    with tempfile.TemporaryDirectory(prefix="laserweb-bluray-verify-") as temporary:
        candidate = Path(temporary, "candidate.iso")
        generate(candidate)
        if candidate.read_bytes() != fixture.read_bytes():
            raise SystemExit("regenerated Blu-ray fixture differs")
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
