#!/usr/bin/env python3
"""Run the isolated H.264 recovery-point WebCodecs probe in Chromium.

This file deliberately uses only the Python standard library.  It serves a
temporary copy of the repro over loopback HTTP and talks to ChromeDriver using
the W3C WebDriver HTTP protocol directly.
"""

from __future__ import annotations

import argparse
import contextlib
import functools
import http.server
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Iterator, Sequence
import urllib.error
import urllib.parse
import urllib.request


PACKAGE_DIR = Path(__file__).resolve().parent
DEFAULT_SAMPLE = PACKAGE_DIR / "fixtures" / "recovery-leading.h264"

DECODER_OUTCOMES = frozenset(
    {"success", "async-error", "synchronous-error", "unsupported"}
)
PROBE_OUTCOMES = DECODER_OUTCOMES | {"probe-error"}
EXPECTED_OUTCOMES = tuple(sorted(PROBE_OUTCOMES)) + ("any",)
HARDWARE_PREFERENCES = (
    "default",
    "no-preference",
    "prefer-software",
    "prefer-hardware",
)


class ProbeError(RuntimeError):
    """A failure in the probe infrastructure, rather than in video decoding."""


class WebDriverError(ProbeError):
    """A W3C WebDriver command failed."""


def parse_drop_relative(values: Sequence[str] | None) -> tuple[int, ...]:
    """Parse repeated and/or comma-separated relative access-unit indexes."""

    if not values:
        return ()
    parsed: list[int] = []
    for value in values:
        fields = value.split(",")
        if any(not field.strip() for field in fields):
            raise ValueError("drop-relative indexes must not be empty")
        for field in fields:
            try:
                parsed.append(int(field, 10))
            except ValueError as exc:
                raise ValueError(
                    f"drop-relative index is not an integer: {field!r}"
                ) from exc
    return tuple(parsed)


def validate_probe_options(
    *,
    sample: str,
    start: int,
    count: int | None,
    drop_relative: Sequence[int],
    hardware: str,
    codec: str,
    width: int,
    height: int,
) -> None:
    """Validate values shared by the CLI and deterministic unit tests."""

    if not sample:
        raise ValueError("sample must not be empty")
    if start < 0:
        raise ValueError("start must be zero or greater")
    if count is not None and count <= 0:
        raise ValueError("count must be greater than zero")
    if hardware not in HARDWARE_PREFERENCES:
        raise ValueError(f"unknown hardware preference: {hardware!r}")
    if not codec:
        raise ValueError("codec must not be empty")
    if width <= 0 or height <= 0:
        raise ValueError("width and height must be greater than zero")

    seen: set[int] = set()
    for index in drop_relative:
        if index <= 0:
            raise ValueError(
                "drop-relative indexes must be greater than zero; "
                "the selected recovery access unit is index 0"
            )
        if count is not None and index >= count:
            raise ValueError(
                f"drop-relative index {index} is outside count {count}"
            )
        if index in seen:
            raise ValueError(f"duplicate drop-relative index: {index}")
        seen.add(index)


def build_probe_query(
    *,
    sample: str,
    start: int = 0,
    count: int | None = None,
    drop_relative: Sequence[int] = (),
    hardware: str = "default",
    codec: str = "avc1.640029",
    width: int = 1280,
    height: int = 720,
) -> str:
    """Build the repro page's stable auto-run query string."""

    validate_probe_options(
        sample=sample,
        start=start,
        count=count,
        drop_relative=drop_relative,
        hardware=hardware,
        codec=codec,
        width=width,
        height=height,
    )
    fields: list[tuple[str, str]] = [
        ("sample", sample),
        ("start", str(start)),
    ]
    if count is not None:
        fields.append(("count", str(count)))
    if drop_relative:
        fields.append(("drop", ",".join(str(index) for index in drop_relative)))
    if hardware != "default":
        fields.append(("hardware", hardware))
    fields.extend(
        (
            ("codec", codec),
            ("width", str(width)),
            ("height", str(height)),
        )
    )
    return urllib.parse.urlencode(fields)


def validate_probe_result(value: Any) -> dict[str, Any]:
    """Validate only the result contract shared with the browser page."""

    if not isinstance(value, dict):
        raise ProbeError("window.recoveryProbeResult was not an object")
    outcome = value.get("outcome")
    if outcome not in PROBE_OUTCOMES:
        raise ProbeError(f"probe returned an unknown outcome: {outcome!r}")
    return value


def outcome_exit_code(actual: str, expected: str | None) -> int:
    """Return a process exit code for an observed and optional expected result."""

    if actual not in PROBE_OUTCOMES:
        raise ValueError(f"unknown actual outcome: {actual!r}")
    if expected is None:
        return 1 if actual == "probe-error" else 0
    if expected not in EXPECTED_OUTCOMES:
        raise ValueError(f"unknown expected outcome: {expected!r}")
    return 0 if expected == "any" or actual == expected else 2


def stable_json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def _resolve_executable(
    explicit: str | None,
    *,
    environment_name: str,
    candidates: Sequence[str],
    label: str,
) -> str:
    requested = explicit or os.environ.get(environment_name)
    names = (requested,) if requested else tuple(candidates)
    for name in names:
        if not name:
            continue
        found = shutil.which(name)
        if found:
            return str(Path(found).resolve())
        path = Path(name).expanduser()
        if path.is_file() and os.access(path, os.X_OK):
            return str(path.resolve())
    hint = f" (requested {requested!r})" if requested else ""
    raise ProbeError(f"could not find {label}{hint}")


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "text/javascript",
        ".h264": "application/octet-stream",
    }

    def log_message(self, _format: str, *args: object) -> None:
        del args


@contextlib.contextmanager
def _loopback_server(directory: Path) -> Iterator[str]:
    handler = functools.partial(_QuietHandler, directory=str(directory))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    try:
        yield f"http://{host}:{port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _unused_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _decode_json_bytes(data: bytes, context: str) -> dict[str, Any]:
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise WebDriverError(f"{context} returned invalid JSON") from exc
    if not isinstance(value, dict):
        raise WebDriverError(f"{context} returned a non-object JSON value")
    return value


def _webdriver_request(
    base_url: str,
    method: str,
    path: str,
    payload: Any | None = None,
    *,
    timeout: float = 10,
) -> Any:
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    request = urllib.request.Request(
        base_url + path,
        data=data,
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            document = _decode_json_bytes(response.read(), f"WebDriver {path}")
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            document = _decode_json_bytes(body, f"WebDriver {path}")
            detail = document.get("value", document)
        except WebDriverError:
            detail = body.decode("utf-8", errors="replace")[:1000]
        raise WebDriverError(
            f"WebDriver {method} {path} failed with HTTP {exc.code}: {detail}"
        ) from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        raise WebDriverError(f"WebDriver {method} {path} failed: {exc}") from exc

    value = document.get("value")
    if isinstance(value, dict) and value.get("error"):
        raise WebDriverError(
            f"WebDriver {method} {path} failed: "
            f"{value.get('error')}: {value.get('message', '')}"
        )
    return value


def _wait_for_driver(base_url: str, process: subprocess.Popen[bytes], timeout: float) -> None:
    deadline = time.monotonic() + timeout
    last_error = "not ready"
    while time.monotonic() < deadline:
        status = process.poll()
        if status is not None:
            raise ProbeError(f"ChromeDriver exited during startup with status {status}")
        try:
            value = _webdriver_request(base_url, "GET", "/status", timeout=1)
            if isinstance(value, dict) and value.get("ready") is not False:
                return
        except WebDriverError as exc:
            last_error = str(exc)
        time.sleep(0.05)
    raise ProbeError(f"ChromeDriver did not become ready: {last_error}")


def _start_session(
    driver_url: str,
    *,
    browser: str,
    browser_args: Sequence[str],
    browser_log: Path | None,
    timeout: float,
) -> str:
    chrome_options: dict[str, Any] = {
        "binary": browser,
        "args": list(browser_args),
    }
    if browser_log is not None:
        chrome_options["logPath"] = str(browser_log)
    value = _webdriver_request(
        driver_url,
        "POST",
        "/session",
        {
            "capabilities": {
                "alwaysMatch": {
                    "browserName": "chrome",
                    "goog:chromeOptions": chrome_options,
                }
            }
        },
        timeout=timeout,
    )
    if not isinstance(value, dict) or not isinstance(value.get("sessionId"), str):
        raise WebDriverError("ChromeDriver did not return a W3C sessionId")
    return value["sessionId"]


def _poll_page_result(
    driver_url: str,
    session_id: str,
    *,
    timeout: float,
) -> dict[str, Any]:
    session_path = "/session/" + urllib.parse.quote(session_id, safe="")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = _webdriver_request(
            driver_url,
            "POST",
            session_path + "/execute/sync",
            {
                "script": (
                    "return window.recoveryProbeResult === undefined "
                    "? null : window.recoveryProbeResult;"
                ),
                "args": [],
            },
            timeout=min(5, max(0.1, deadline - time.monotonic())),
        )
        if value is not None:
            return validate_probe_result(value)
        time.sleep(0.05)
    raise ProbeError("timed out waiting for window.recoveryProbeResult")


def _driver_log_tail(path: Path, limit: int = 2000) -> str:
    try:
        data = path.read_bytes()
    except OSError:
        return ""
    return data[-limit:].decode("utf-8", errors="replace").strip()


def _capture_chromium_diagnostics(
    driver_url: str,
    session_id: str,
    destination: Path,
    *,
    browser: str,
    driver: str,
    browser_args: Sequence[str],
) -> None:
    """Save exact browser, driver, command-line, and host metadata."""

    session_path = "/session/" + urllib.parse.quote(session_id, safe="")
    commands: dict[str, Any] = {}
    for command in ("Browser.getVersion", "Browser.getBrowserCommandLine"):
        try:
            commands[command] = _webdriver_request(
                driver_url,
                "POST",
                session_path + "/goog/cdp/execute",
                {"cmd": command, "params": {}},
                timeout=10,
            )
        except WebDriverError as error:
            commands[command] = {"captureError": str(error)}

    def executable_version(executable: str) -> str | None:
        try:
            completed = subprocess.run(
                [executable, "--version"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                check=False,
                timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
        return completed.stdout.decode("utf-8", errors="replace").strip() or None

    try:
        os_release: dict[str, str] | None = platform.freedesktop_os_release()
    except OSError:
        os_release = None
    uname = platform.uname()
    document = {
        "capturedAtUTC": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "browserExecutable": browser,
        "browserVersionOutput": executable_version(browser),
        "driverExecutable": driver,
        "driverVersionOutput": executable_version(driver),
        "host": {
            "osRelease": os_release,
            "system": uname.system,
            "release": uname.release,
            "version": uname.version,
            "machine": uname.machine,
        },
        "requestedBrowserArguments": list(browser_args),
        "cdp": commands,
    }
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(document, ensure_ascii=False, allow_nan=False, indent=2, sort_keys=True)
        + "\n",
        encoding="utf-8",
    )


def run_probe(args: argparse.Namespace) -> dict[str, Any]:
    drop_relative = parse_drop_relative(args.drop_relative)
    sample_path = Path(args.sample).expanduser().resolve(strict=True)
    if not sample_path.is_file():
        raise ProbeError(f"sample is not a regular file: {sample_path}")
    if args.timeout <= 0:
        raise ProbeError("timeout must be greater than zero")

    validate_probe_options(
        sample="__probe_sample__.h264",
        start=args.start,
        count=args.count,
        drop_relative=drop_relative,
        hardware=args.hardware,
        codec=args.codec,
        width=args.width,
        height=args.height,
    )

    browser = _resolve_executable(
        args.browser,
        environment_name="CHROMIUM",
        candidates=(
            "chromium",
            "chromium-browser",
            "google-chrome",
            "google-chrome-stable",
        ),
        label="Chromium/Chrome (use --browser)",
    )
    driver = _resolve_executable(
        args.driver,
        environment_name="CHROMEDRIVER",
        candidates=("chromedriver", "chromium.chromedriver"),
        label="ChromeDriver (use --driver)",
    )
    saved_driver_log = (
        Path(args.driver_log).expanduser().resolve()
        if getattr(args, "driver_log", None)
        else None
    )
    saved_browser_log = (
        Path(args.browser_log).expanduser().resolve()
        if getattr(args, "browser_log", None)
        else None
    )
    saved_system_info = (
        Path(args.system_info).expanduser().resolve()
        if getattr(args, "system_info", None)
        else None
    )
    if saved_browser_log is not None:
        saved_browser_log.parent.mkdir(parents=True, exist_ok=True)

    page_relative = Path(getattr(args, "page", "index.html"))
    if page_relative.is_absolute() or ".." in page_relative.parts:
        raise ProbeError(f"repro page must stay inside its package: {page_relative}")
    index_path = PACKAGE_DIR / page_relative
    if not index_path.is_file():
        raise ProbeError(f"repro page is missing: {index_path}")

    with tempfile.TemporaryDirectory(prefix="chromium-h264-recovery-") as temporary:
        temporary_path = Path(temporary)
        document_root = temporary_path / "www"
        shutil.copytree(
            PACKAGE_DIR,
            document_root,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
        )
        shutil.copy2(sample_path, document_root / "__probe_sample__.h264")

        query = build_probe_query(
            sample="__probe_sample__.h264",
            start=args.start,
            count=args.count,
            drop_relative=drop_relative,
            hardware=args.hardware,
            codec=args.codec,
            width=args.width,
            height=args.height,
        )

        driver_port = _unused_loopback_port()
        driver_url = f"http://127.0.0.1:{driver_port}"
        driver_log_path = temporary_path / "chromedriver.log"
        browser_profile = temporary_path / "browser-profile"
        browser_args = [
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-default-apps",
            "--no-default-browser-check",
            "--no-first-run",
            f"--user-data-dir={browser_profile}",
        ]
        if not args.headed:
            browser_args.insert(0, "--headless=new")
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            browser_args.append("--no-sandbox")
        browser_args.extend(args.browser_arg)

        with driver_log_path.open("wb") as driver_log:
            process = subprocess.Popen(
                [driver, f"--port={driver_port}", "--allowed-ips=127.0.0.1"],
                stdin=subprocess.DEVNULL,
                stdout=driver_log,
                stderr=subprocess.STDOUT,
            )
            session_id: str | None = None
            try:
                _wait_for_driver(driver_url, process, min(args.timeout, 15))
                session_id = _start_session(
                    driver_url,
                    browser=browser,
                    browser_args=browser_args,
                    browser_log=saved_browser_log,
                    timeout=args.timeout,
                )
                session_path = "/session/" + urllib.parse.quote(session_id, safe="")
                with _loopback_server(document_root) as origin:
                    page_name = urllib.parse.quote(page_relative.as_posix(), safe="/")
                    page_url = f"{origin}/{page_name}?{query}"
                    _webdriver_request(
                        driver_url,
                        "POST",
                        session_path + "/url",
                        {"url": page_url},
                        timeout=args.timeout,
                    )
                    result = _poll_page_result(
                        driver_url,
                        session_id,
                        timeout=args.timeout,
                    )
                    if saved_system_info is not None:
                        _capture_chromium_diagnostics(
                            driver_url,
                            session_id,
                            saved_system_info,
                            browser=browser,
                            driver=driver,
                            browser_args=browser_args,
                        )
                    return result
            except ProbeError as exc:
                driver_log.flush()
                tail = _driver_log_tail(driver_log_path)
                if tail:
                    raise ProbeError(f"{exc}; ChromeDriver log tail: {tail}") from exc
                raise
            finally:
                if session_id is not None:
                    with contextlib.suppress(ProbeError):
                        _webdriver_request(
                            driver_url,
                            "DELETE",
                            "/session/" + urllib.parse.quote(session_id, safe=""),
                            timeout=5,
                        )
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                if saved_driver_log is not None:
                    driver_log.flush()
                    saved_driver_log.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(driver_log_path, saved_driver_log)


def _argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--sample",
        default=str(DEFAULT_SAMPLE),
        help=f"Annex-B H.264 sample (default: {DEFAULT_SAMPLE.relative_to(PACKAGE_DIR)})",
    )
    parser.add_argument("--start", type=int, default=0, help="first access-unit index")
    parser.add_argument(
        "--count",
        type=int,
        help="number of access units; omitted means all remaining units",
    )
    parser.add_argument(
        "--drop-relative",
        action="append",
        default=[],
        metavar="INDEX[,INDEX...]",
        help="drop a post-cut relative AU index; repeatable (index 0 is forbidden)",
    )
    parser.add_argument(
        "--hardware",
        choices=HARDWARE_PREFERENCES,
        default="default",
        help=(
            "WebCodecs hardwareAcceleration preference hint (default omits "
            "the field); this does not identify the decoder Chromium "
            "actually selects"
        ),
    )
    parser.add_argument("--codec", default="avc1.640029")
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument(
        "--browser",
        "--chromium",
        dest="browser",
        help="Chromium/Chrome executable (or set CHROMIUM)",
    )
    parser.add_argument(
        "--driver",
        "--chromedriver",
        dest="driver",
        help="ChromeDriver executable (or set CHROMEDRIVER)",
    )
    parser.add_argument(
        "--browser-arg",
        action="append",
        default=[],
        help="extra Chromium argument; use --browser-arg=--flag for leading dashes",
    )
    parser.add_argument(
        "--driver-log",
        help="copy ChromeDriver output to this path",
    )
    parser.add_argument(
        "--browser-log",
        help="write Chromium/Chrome process logs to this path",
    )
    parser.add_argument(
        "--system-info",
        help="write exact Chromium, ChromeDriver, command-line, and OS details as JSON",
    )
    parser.add_argument("--headed", action="store_true", help="show the browser window")
    parser.add_argument("--timeout", type=float, default=30.0, help="timeout in seconds")
    parser.add_argument(
        "--expect",
        choices=EXPECTED_OUTCOMES,
        help="exit 2 unless the observed outcome matches (any accepts all outcomes)",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _argument_parser()
    args = parser.parse_args(argv)
    try:
        result = run_probe(args)
    except (OSError, ValueError, ProbeError) as exc:
        result = {
            "outcome": "probe-error",
            "error": {
                "type": type(exc).__name__,
                "message": str(exc),
            },
        }

    print(stable_json(result))
    actual = result.get("outcome")
    if actual not in PROBE_OUTCOMES:
        return 1
    exit_code = outcome_exit_code(actual, args.expect)
    if exit_code == 2:
        print(
            f"expected outcome {args.expect!r}, observed {actual!r}",
            file=sys.stderr,
        )
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
