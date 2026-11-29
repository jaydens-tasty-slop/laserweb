#!/usr/bin/env python3
"""Run the reduced Chromium HEVC case without Selenium or ChromeDriver."""

from __future__ import annotations

import argparse
import contextlib
import datetime
import functools
import http.server
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any, Iterator, Sequence
import urllib.parse


PACKAGE_DIR = Path(__file__).resolve().parent
REPORT_PATH = "/__hevc_repro_result__"
OUTCOMES = ("success", "async-error", "unsupported", "probe-error", "any")


class ReproError(RuntimeError):
    pass


class _Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".hevc": "application/octet-stream",
    }

    def __init__(self, *args, results: queue.Queue[Any], **kwargs):
        self.results = results
        super().__init__(*args, **kwargs)

    def log_message(self, _format: str, *args: object) -> None:
        del args

    def do_POST(self) -> None:
        if urllib.parse.urlsplit(self.path).path != REPORT_PATH:
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", ""), 10)
            if size < 1 or size > 1024 * 1024:
                raise ValueError("invalid report length")
            report = json.loads(self.rfile.read(size).decode("utf-8"))
            self.results.put_nowait(report)
            self.send_response(204)
            self.end_headers()
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError, queue.Full):
            self.send_error(400)


@contextlib.contextmanager
def _server(directory: Path = PACKAGE_DIR) -> Iterator[tuple[str, queue.Queue[Any]]]:
    results: queue.Queue[Any] = queue.Queue(maxsize=1)
    handler = functools.partial(_Handler, directory=str(directory), results=results)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    try:
        yield f"http://{host}:{port}", results
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _resolve_browser(explicit: str | None) -> str:
    candidates = (explicit,) if explicit else (
        os.environ.get("CHROMIUM"),
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
    )
    for candidate in candidates:
        if not candidate:
            continue
        resolved = shutil.which(candidate)
        if resolved:
            return str(Path(resolved).resolve())
        path = Path(candidate).expanduser()
        if path.is_file() and os.access(path, os.X_OK):
            return str(path.resolve())
    raise ReproError("Chromium/Chrome was not found; pass --browser")


def _wait(
    process: subprocess.Popen[bytes],
    results: queue.Queue[Any],
    timeout: float,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            report = results.get(timeout=min(0.1, deadline - time.monotonic()))
        except queue.Empty:
            status = process.poll()
            if status is not None:
                raise ReproError(f"Chromium exited before reporting (status {status})")
            continue
        if not isinstance(report, dict) or report.get("outcome") not in OUTCOMES[:-1]:
            raise ReproError(f"page returned an invalid report: {report!r}")
        return report
    raise ReproError("timed out waiting for the repro page")


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", help="Chromium/Chrome executable")
    parser.add_argument("--browser-arg", action="append", default=[])
    parser.add_argument("--browser-log", help="save Chromium stdout/stderr here")
    parser.add_argument("--headed", action="store_true", help="run a normal window")
    parser.add_argument("--count", type=int, default=60)
    parser.add_argument("--codec", default="hvc1.2.4.L123.B0")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--timeout", type=float, default=30)
    parser.add_argument("--expect", choices=OUTCOMES)
    return parser


def run(args: argparse.Namespace) -> dict[str, Any]:
    if args.count < 1:
        raise ReproError("--count must be positive")
    if args.width < 1 or args.height < 1:
        raise ReproError("--width and --height must be positive")
    if args.timeout <= 0:
        raise ReproError("--timeout must be positive")
    browser = _resolve_browser(args.browser)
    saved_log = Path(args.browser_log).expanduser().resolve() if args.browser_log else None

    with tempfile.TemporaryDirectory(prefix="chromium-hevc-headless-repro-") as temporary:
        temporary_path = Path(temporary)
        browser_log_path = temporary_path / "chromium.log"
        browser_args = [
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-default-apps",
            "--no-default-browser-check",
            "--no-first-run",
            f"--user-data-dir={temporary_path / 'profile'}",
            "--use-gl=angle",
            "--use-angle=gl",
            "--enable-clear-hevc-for-testing",
            "--enable-logging=stderr",
            (
                "--vmodule=video_decoder_pipeline=3,vaapi_video_decoder=3,"
                "mailbox_video_frame_converter=3,vaapi_image_processor=3"
            ),
        ]
        if not args.headed:
            browser_args.insert(0, "--headless=new")
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            browser_args.append("--no-sandbox")
        browser_args.extend(args.browser_arg)

        served_directory = temporary_path / "www"
        served_directory.mkdir()
        shutil.copy2(PACKAGE_DIR / "minimal-repro.html", served_directory)
        parameters = {
            "count": args.count, "reportEndpoint": REPORT_PATH,
            "codec": args.codec, "width": args.width, "height": args.height,
        }
        with _server(served_directory) as (origin, results):
            query = urllib.parse.urlencode(parameters)
            command = [browser, *browser_args, f"{origin}/minimal-repro.html?{query}"]
            with browser_log_path.open("wb") as browser_log:
                process = subprocess.Popen(
                    command,
                    stdin=subprocess.DEVNULL,
                    stdout=browser_log,
                    stderr=subprocess.STDOUT,
                )
                try:
                    report = _wait(process, results, args.timeout)
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
                    if saved_log is not None:
                        browser_log.flush()
                        saved_log.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(browser_log_path, saved_log)

    version = subprocess.run(
        [browser, "--version"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        check=False,
        timeout=10,
    ).stdout.decode("utf-8", errors="replace").strip()
    report["browserVersion"] = version
    report["browserExecutable"] = browser
    report["browserArguments"] = [
        argument for argument in browser_args
        if not argument.startswith("--user-data-dir=")
    ]
    report["capturedAtUTC"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    return report


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        report = run(args)
    except (OSError, ReproError, subprocess.SubprocessError) as error:
        report = {
            "outcome": "probe-error",
            "failure": {"name": type(error).__name__, "message": str(error)},
        }
    print(json.dumps(report, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
    expected = args.expect or ("success" if args.headed else "async-error")
    return 0 if expected == "any" or report.get("outcome") == expected else 2


if __name__ == "__main__":
    raise SystemExit(main())
