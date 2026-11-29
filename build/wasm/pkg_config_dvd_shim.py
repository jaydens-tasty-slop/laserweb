#!/usr/bin/env python3
"""Narrow pkg-config interface for FFmpeg's two pinned DVD probes."""

from __future__ import annotations

import os
import sys


def package(arguments: list[str]) -> str:
    values = [value for value in arguments if value not in ("--static", "--print-errors")]
    if len(values) != 1:
        raise ValueError("expected one package")
    name = values[0].split()[0]
    if name not in ("dvdread", "dvdnav"):
        raise ValueError(f"unsupported package: {name}")
    return name


def required(name: str) -> str:
    value = os.environ.get(name)
    if value is None:
        raise ValueError(f"missing {name}")
    return value


def main(arguments: list[str]) -> int:
    try:
        if arguments == ["--version"]:
            print("laserweb-dvd-pkg-config-shim-1")
            return 0
        if "--exists" in arguments:
            package([value for value in arguments if value != "--exists"])
            return 0
        name = package(arguments[1:])
        if arguments[0] == "--cflags":
            print(required(f"LASERWEB_PKG_{name.upper()}_CFLAGS"))
            return 0
        if arguments[0] == "--libs":
            print(required(f"LASERWEB_PKG_{name.upper()}_LIBS"))
            return 0
        if arguments[0] == "--variable=includedir":
            print(required(f"LASERWEB_PKG_{name.upper()}_INCLUDEDIR"))
            return 0
        raise ValueError(f"unsupported operation: {arguments[0] if arguments else ''}")
    except ValueError as error:
        print(f"pkg_config_dvd_shim: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
