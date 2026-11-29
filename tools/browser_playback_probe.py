#!/usr/bin/env python3
"""Run a local native video or bundled A/V experiment in a fresh browser profile."""
import argparse
import functools
import http.server
import json
import os
from pathlib import Path
import queue
import re
import socket
import subprocess
import tempfile
import threading
from urllib.parse import urlencode, urlsplit

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("browser", choices=("chromium", "firefox"))
    parser.add_argument("--mode", choices=("capabilities", "native", "bundled", "audio-encode", "app"), default="capabilities")
    parser.add_argument("--fixture", default="hevc-24-aac")
    parser.add_argument("--rate", type=int, choices=(24, 60), default=24)
    parser.add_argument("--frame-source", choices=("canvas", "static-frame"), default="canvas",
                        help="reuse a VideoFrame surface to separate timer throttling from canvas cost")
    parser.add_argument("--fixtures", type=Path, default=ROOT / "bin/browser-playback")
    parser.add_argument("--output", type=Path, default=ROOT / "bin/browser-playback-results")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--fullscreen", action="store_true")
    parser.add_argument("--measure-sync", action="store_true")
    parser.add_argument("--controls", action="store_true", help="exercise real app pause/resume and seek controls")
    parser.add_argument("--audio-codec", choices=("opus", "mp4a.40.2"), default="opus")
    parser.add_argument("--round-trip", action="store_true", help="include native audio decoding in the encoder benchmark")
    parser.add_argument("--hevc-webcodecs", action="store_true", help="enable Firefox's experimental HEVC WebCodecs in this temporary profile")
    parser.add_argument("--app-url", default="http://127.0.0.1:8389/")
    parser.add_argument("--timeout", type=float, default=120)
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", args.fixture):
        parser.error("fixture names may contain letters, digits, underscores, and hyphens")
    if args.fullscreen and args.headless:
        parser.error("fullscreen validation requires a visible browser")
    if args.measure_sync and args.mode not in ("bundled", "app"):
        parser.error("sync instrumentation is only available for bundled or app playback")
    if args.controls and args.mode != "app":
        parser.error("--controls requires --mode app")
    reports = queue.Queue()
    args.output.mkdir(parents=True, exist_ok=True)
    asset_root = ROOT / "build/browser-playback"

    class Handler(http.server.SimpleHTTPRequestHandler):
        def translate_path(self, path):
            name = urlsplit(path).path
            if name.startswith("/app/") and "/" not in name[5:] and name[5:] not in ("", ".", ".."):
                return str(ROOT / "internal/server/web" / name[5:])
            if name.startswith("/fixtures/") and "/" not in name[10:] and name[10:] not in ("", ".", ".."):
                return str(args.fixtures / name[10:])
            return super().translate_path(path)

        def end_headers(self):
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def do_POST(self):
            count = int(self.headers.get("Content-Length", "0"))
            if self.path != "/report" or count < 1 or count > 262144:
                self.send_error(400)
                return
            reports.put(json.loads(self.rfile.read(count)))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(asset_root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    case = args.fixture if args.mode == "bundled" else urlsplit(args.app_url).port if args.mode == "app" else args.rate
    name = f"{args.browser}-{args.mode}-{case}" + (f"-{args.audio_codec}" if args.mode == "audio-encode" and args.audio_codec != "opus" else "") + ("-round-trip" if args.round_trip else "") + ("-hevc-webcodecs" if args.hevc_webcodecs else "") + ("-static-frame" if args.frame_source == "static-frame" else "") + ("-fullscreen" if args.fullscreen else "") + ("-controls" if args.controls else "") + ("-sync" if args.measure_sync else "")
    report_file = args.output / f"{name}.json"
    report_file.unlink(missing_ok=True)
    query = urlencode({"mode": args.mode, "fixture": args.fixture, "rate": args.rate, "source": args.frame_source, "fullscreen": int(args.fullscreen), "sync": int(args.measure_sync), "audioCodec": args.audio_codec, "roundTrip": int(args.round_trip)})
    page = args.app_url if args.mode == "app" else f"http://127.0.0.1:{server.server_port}/index.html?{query}"
    with socket.socket() as port:
        port.bind(("127.0.0.1", 0))
        debugging_port = port.getsockname()[1]
    try:
        with tempfile.TemporaryDirectory(prefix="laserweb-playback-browser-") as state:
            profile = Path(state) / "profile"
            profile.mkdir()
            if args.browser == "chromium":
                command = ["chromium", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
                           "--autoplay-policy=no-user-gesture-required", f"--user-data-dir={profile}",
                           f"--remote-debugging-port={debugging_port}"]
            else:
                preferences = {"media.autoplay.default": 0, "media.autoplay.block-webaudio": False,
                               "browser.shell.checkDefaultBrowser": False, "browser.startup.homepage_override.mstone": "ignore",
                               "datareporting.policy.dataSubmissionEnabled": False, "toolkit.telemetry.reportingpolicy.firstRun": False}
                if args.hevc_webcodecs:
                    preferences["dom.media.webcodecs.h265.enabled"] = True
                (profile / "user.js").write_text("\n".join(f"user_pref({json.dumps(k)},{json.dumps(v)});" for k, v in preferences.items()))
                command = ["firefox", "--no-remote", "--profile", str(profile), "--remote-debugging-port", str(debugging_port)]
            if args.headless:
                command.append("--headless")
            command.append(page)
            environment = os.environ.copy()
            environment.setdefault("MOZ_CRASHREPORTER_DISABLE", "1")
            with (args.output / f"{name}.log").open("w") as log:
                process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env=environment)
                try:
                    if args.fullscreen or args.mode == "app":
                        action = "app" if args.mode == "app" else "fullscreen"
                        driver = ["node", str(ROOT / "tools/browser_playback_driver.mjs"), args.browser,
                                  str(debugging_port), action, page]
                        if args.fullscreen:
                            driver.append("--fullscreen")
                        if args.controls:
                            driver.append("--controls")
                        if args.measure_sync and args.mode == "app":
                            driver.append("--measure-sync")
                        driven = json.loads(subprocess.check_output(driver, text=True, timeout=args.timeout))
                        result = driven if args.mode == "app" else reports.get(timeout=args.timeout)
                    else:
                        result = reports.get(timeout=args.timeout)
                    result.update(browser=args.browser, headed=not args.headless)
                    report_file.write_text(json.dumps(result, indent=2) + "\n")
                    print(json.dumps(result, indent=2), flush=True)
                    if result.get("outcome") == "error":
                        raise SystemExit(1)
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
