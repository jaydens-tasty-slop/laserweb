#!/usr/bin/env python3
"""Run the isolated Chromium HEVC WebCodecs probe.

The WebDriver plumbing is shared with the adjacent, already-tested H.264
browser repro. This directory owns the HEVC page, inputs, options, and report.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import sys
from typing import Sequence
import urllib.parse


PACKAGE_DIR = Path(__file__).resolve().parent
BASE_RUNNER = PACKAGE_DIR.parent / "chromium-h264-recovery-repro" / "run_probe.py"
DEFAULT_SAMPLE = PACKAGE_DIR / "fixtures" / "laserweb-exact.hevc"


def _load_base():
    spec = importlib.util.spec_from_file_location("_laserweb_h264_probe_runner", BASE_RUNNER)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load shared WebDriver runner: {BASE_RUNNER}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample", default=str(DEFAULT_SAMPLE))
    parser.add_argument("--codec", default="hev1.2.4.H153.90")
    parser.add_argument("--hardware", choices=("prefer-hardware", "prefer-software", "no-preference"), default="prefer-hardware")
    parser.add_argument("--strip", choices=("none", "aud", "sei", "aud-sei"), default="none")
    parser.add_argument("--timestamps", choices=("pts", "dts", "sequential"), default="pts")
    parser.add_argument("--pace", choices=("burst", "one-at-a-time"), default="burst")
    parser.add_argument("--webgl", choices=("on", "off"), default="on")
    parser.add_argument("--first-chunk-type", choices=("key", "delta"), default="key")
    parser.add_argument("--count", type=int)
    parser.add_argument(
        "--minimal",
        action="store_true",
        help="run the self-contained minimal-repro.html page",
    )
    parser.add_argument("--browser", "--chromium", dest="browser")
    parser.add_argument("--driver", "--chromedriver", dest="driver")
    parser.add_argument("--browser-arg", action="append", default=[])
    parser.add_argument(
        "--browser-log",
        help="write Chromium/Chrome process logs to this path",
    )
    parser.add_argument(
        "--system-info",
        help="write exact Chromium, ChromeDriver, command-line, and OS details as JSON",
    )
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--timeout", type=float, default=30.0)
    parser.add_argument("--expect", choices=("success", "async-error", "synchronous-error", "unsupported", "probe-error", "any"))
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if args.count is not None and args.count < 1:
        raise SystemExit("--count must be at least 1")
    sample = Path(args.sample).expanduser().resolve()
    base = _load_base()
    base.PACKAGE_DIR = PACKAGE_DIR

    original_query = base.build_probe_query
    extras = {
        "strip": args.strip,
        "timestamps": args.timestamps,
        "pace": args.pace,
        "webgl": args.webgl,
        "firstChunkType": args.first_chunk_type,
    }
    if args.count is not None:
        extras["count"] = str(args.count)

    def build_query(**values):
        query = original_query(**values)
        return query + "&" + urllib.parse.urlencode(extras)

    base.build_probe_query = build_query
    original_copy2 = base.shutil.copy2

    def copy_with_manifest(source, destination, *copy_args, **copy_kwargs):
        result = original_copy2(source, destination, *copy_args, **copy_kwargs)
        source_path = Path(source).resolve()
        if source_path == sample:
            manifest = Path(str(source_path) + ".json")
            if manifest.is_file():
                original_copy2(manifest, Path(str(destination) + ".json"))
        return result

    base.shutil.copy2 = copy_with_manifest
    base_args = argparse.Namespace(
        sample=str(sample), start=0, count=None, drop_relative=[],
        hardware=args.hardware, codec=args.codec, width=3840, height=2160,
        browser=args.browser, driver=args.driver, browser_arg=args.browser_arg,
        driver_log=None, browser_log=args.browser_log, system_info=args.system_info,
        headed=args.headed, timeout=args.timeout, expect=args.expect,
        page="minimal-repro.html" if args.minimal else "index.html",
    )
    try:
        result = base.run_probe(base_args)
    except (OSError, ValueError, base.ProbeError) as error:
        result = {"outcome": "probe-error", "error": {
            "type": type(error).__name__, "message": str(error)}}
    print(base.stable_json(result))
    return base.outcome_exit_code(result.get("outcome"), args.expect)


if __name__ == "__main__":
    raise SystemExit(main())
