#!/usr/bin/env python3
"""Run the isolated HEVC WebCodecs probe in Firefox without geckodriver."""

from __future__ import annotations

import argparse
import contextlib
import functools
import http.server
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any, Iterator, Sequence
import urllib.parse


PACKAGE_DIR = Path(__file__).resolve().parent
BASE_RUNNER = PACKAGE_DIR.parent / "chromium-h264-recovery-repro" / "run_probe.py"
DEFAULT_SAMPLE = PACKAGE_DIR / "fixtures" / "laserweb-exact.hevc"
REPORT_PATH = "/__firefox_probe_result__"
MAX_REPORT_BYTES = 2 * 1024 * 1024
PREFERENCE_NAME = re.compile(r"^[A-Za-z0-9._-]+$")


def _load_base():
    spec = importlib.util.spec_from_file_location("_laserweb_probe_runner", BASE_RUNNER)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load shared probe runner: {BASE_RUNNER}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _parser(base) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample", default=str(DEFAULT_SAMPLE))
    parser.add_argument("--codec", default="hev1.2.4.H153.90")
    parser.add_argument(
        "--hardware",
        choices=("prefer-hardware", "prefer-software", "no-preference"),
        default="prefer-hardware",
    )
    parser.add_argument("--strip", choices=("none", "aud", "sei", "aud-sei"), default="none")
    parser.add_argument("--timestamps", choices=("pts", "dts", "sequential"), default="pts")
    parser.add_argument("--pace", choices=("burst", "one-at-a-time"), default="burst")
    parser.add_argument("--webgl", choices=("on", "off"), default="on")
    parser.add_argument("--first-chunk-type", choices=("key", "delta"), default="key")
    parser.add_argument("--count", type=int)
    parser.add_argument("--browser", "--firefox", dest="browser")
    parser.add_argument(
        "--browser-arg",
        action="append",
        default=[],
        help="extra Firefox argument; use --browser-arg=--flag for leading dashes",
    )
    parser.add_argument(
        "--firefox-pref",
        action="append",
        default=[],
        metavar="NAME=JSON_VALUE",
        help="fresh-profile preference override, for example dom.media.webcodecs.h265.enabled=true",
    )
    parser.add_argument(
        "--browser-log",
        help="copy Firefox stdout/stderr (including MOZ_LOG output) to this path",
    )
    parser.add_argument(
        "--moz-log",
        help="set Firefox MOZ_LOG modules, for example WebCodecs:5,FFmpegVideo:5",
    )
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--timeout", type=float, default=30.0)
    parser.add_argument("--expect", choices=base.EXPECTED_OUTCOMES)
    return parser


def _parse_preferences(values: Sequence[str]) -> dict[str, bool | int | str]:
    preferences: dict[str, bool | int | str] = {}
    for value in values:
        name, separator, encoded = value.partition("=")
        if not separator or not PREFERENCE_NAME.fullmatch(name):
            raise ValueError(f"invalid Firefox preference override: {value!r}")
        try:
            decoded = json.loads(encoded)
        except json.JSONDecodeError as error:
            raise ValueError(f"invalid JSON value for Firefox preference {name!r}") from error
        if isinstance(decoded, bool) or isinstance(decoded, int) or isinstance(decoded, str):
            preferences[name] = decoded
        else:
            raise ValueError(f"Firefox preference {name!r} must be a boolean, integer, or string")
    return preferences


def _write_preferences(profile: Path, preferences: dict[str, bool | int | str]) -> None:
    defaults: dict[str, bool | int | str] = {
        "browser.shell.checkDefaultBrowser": False,
        "browser.startup.homepage_override.mstone": "ignore",
        "datareporting.policy.dataSubmissionEnabled": False,
        "toolkit.telemetry.reportingpolicy.firstRun": False,
    }
    defaults.update(preferences)
    lines = [
        f"user_pref({json.dumps(name)}, {json.dumps(value)});"
        for name, value in sorted(defaults.items())
    ]
    (profile / "user.js").write_text("\n".join(lines) + "\n", encoding="utf-8")


class _ReportHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".hevc": "application/octet-stream",
        ".mjs": "text/javascript",
    }

    def __init__(self, *args, result_queue: queue.Queue[Any], **kwargs):
        self.result_queue = result_queue
        super().__init__(*args, **kwargs)

    def log_message(self, _format: str, *args: object) -> None:
        del args

    def do_POST(self) -> None:
        if urllib.parse.urlsplit(self.path).path != REPORT_PATH:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", ""), 10)
            if length < 1 or length > MAX_REPORT_BYTES:
                raise ValueError("invalid report length")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            self.result_queue.put(payload)
            self.send_response(204)
            self.end_headers()
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as error:
            self.result_queue.put(error)
            self.send_error(400)


@contextlib.contextmanager
def _loopback_server(directory: Path) -> Iterator[tuple[str, queue.Queue[Any]]]:
    result_queue: queue.Queue[Any] = queue.Queue(maxsize=1)
    handler = functools.partial(
        _ReportHandler,
        directory=str(directory),
        result_queue=result_queue,
    )
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    try:
        yield f"http://{host}:{port}", result_queue
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _copy_repro(document_root: Path, sample: Path) -> None:
    shutil.copytree(
        PACKAGE_DIR,
        document_root,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )
    destination = document_root / "__probe_sample__.hevc"
    shutil.copy2(sample, destination)
    manifest = Path(str(sample) + ".json")
    if manifest.is_file():
        shutil.copy2(manifest, Path(str(destination) + ".json"))


def _query(args: argparse.Namespace, base) -> str:
    query = base.build_probe_query(
        sample="__probe_sample__.hevc",
        start=0,
        count=None,
        drop_relative=(),
        hardware=args.hardware,
        codec=args.codec,
        width=3840,
        height=2160,
    )
    extras = {
        "strip": args.strip,
        "timestamps": args.timestamps,
        "pace": args.pace,
        "webgl": args.webgl,
        "firstChunkType": args.first_chunk_type,
        "reportEndpoint": REPORT_PATH,
    }
    if args.count is not None:
        extras["count"] = str(args.count)
    return query + "&" + urllib.parse.urlencode(extras)


def _wait_for_result(
    process: subprocess.Popen[bytes],
    result_queue: queue.Queue[Any],
    timeout: float,
    base,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            value = result_queue.get(timeout=min(0.1, deadline - time.monotonic()))
        except queue.Empty:
            status = process.poll()
            if status is not None:
                raise base.ProbeError(f"Firefox exited before reporting a result (status {status})")
            continue
        if isinstance(value, Exception):
            raise base.ProbeError(f"Firefox returned an invalid report: {value}")
        return base.validate_probe_result(value)
    raise base.ProbeError("timed out waiting for Firefox probe result")


def run_probe(args: argparse.Namespace, base) -> dict[str, Any]:
    if args.count is not None and args.count < 1:
        raise ValueError("--count must be at least 1")
    if args.timeout <= 0:
        raise ValueError("--timeout must be greater than zero")
    sample = Path(args.sample).expanduser().resolve(strict=True)
    if not sample.is_file():
        raise base.ProbeError(f"sample is not a regular file: {sample}")
    browser = base._resolve_executable(
        args.browser,
        environment_name="FIREFOX",
        candidates=("firefox", "firefox-developer-edition", "firefox-esr"),
        label="Firefox (use --browser)",
    )
    preferences = _parse_preferences(args.firefox_pref)
    saved_browser_log = (
        Path(args.browser_log).expanduser().resolve() if args.browser_log else None
    )

    with tempfile.TemporaryDirectory(prefix="firefox-hevc-probe-") as temporary:
        temporary_path = Path(temporary)
        document_root = temporary_path / "www"
        profile = temporary_path / "profile"
        profile.mkdir()
        _copy_repro(document_root, sample)
        _write_preferences(profile, preferences)
        browser_log_path = temporary_path / "firefox.log"

        with _loopback_server(document_root) as (origin, result_queue):
            page_url = f"{origin}/index.html?{_query(args, base)}"
            command = [browser]
            if not args.headed:
                command.append("--headless")
            command.extend(("--no-remote", "--profile", str(profile)))
            command.extend(args.browser_arg)
            command.append(page_url)
            environment = os.environ.copy()
            environment.setdefault("MOZ_CRASHREPORTER_DISABLE", "1")
            if args.moz_log:
                environment["MOZ_LOG"] = args.moz_log
            with browser_log_path.open("wb") as browser_log:
                process = subprocess.Popen(
                    command,
                    stdin=subprocess.DEVNULL,
                    stdout=browser_log,
                    stderr=subprocess.STDOUT,
                    env=environment,
                )
                try:
                    return _wait_for_result(process, result_queue, args.timeout, base)
                except base.ProbeError as error:
                    browser_log.flush()
                    tail = base._driver_log_tail(browser_log_path)
                    if tail:
                        raise base.ProbeError(f"{error}; Firefox log tail: {tail}") from error
                    raise
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
                    if saved_browser_log is not None:
                        browser_log.flush()
                        saved_browser_log.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(browser_log_path, saved_browser_log)


def main(argv: Sequence[str] | None = None) -> int:
    base = _load_base()
    args = _parser(base).parse_args(argv)
    try:
        result = run_probe(args, base)
    except (OSError, ValueError, base.ProbeError) as error:
        result = {
            "outcome": "probe-error",
            "error": {"type": type(error).__name__, "message": str(error)},
        }
    print(base.stable_json(result))
    return base.outcome_exit_code(result.get("outcome"), args.expect)


if __name__ == "__main__":
    raise SystemExit(main())
