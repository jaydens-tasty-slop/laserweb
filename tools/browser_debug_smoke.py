#!/usr/bin/env python3
"""Validate browser debug control in isolated Chromium and Firefox profiles."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def until(callback, label):
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        try:
            result = callback()
            if result:
                return result
        except (URLError, ConnectionError):
            pass
        time.sleep(0.1)
    raise RuntimeError(f"Timed out waiting for {label}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "bin/laserwebd")
    parser.add_argument("--output", type=Path, default=ROOT / "bin/browser-playback-results/browser-debug-smoke.json")
    parser.add_argument("--headless", action="store_true")
    args = parser.parse_args()
    port, debug_port = free_port(), free_port()
    while debug_port == port:
        debug_port = free_port()
    origin = f"http://127.0.0.1:{port}"
    endpoint = f"http://127.0.0.1:{debug_port}"
    processes = []
    opener = build_opener(ProxyHandler({}))

    def control(path="/clients", body=None):
        payload = None if body is None else json.dumps(body).encode()
        request = Request(endpoint + path, data=payload, headers={"X-Laserweb-Debug": "1", "Content-Type": "application/json"})
        try:
            with opener.open(request, timeout=7) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            return error.code, json.load(error)

    def clients():
        return control()[1]["clients"]

    def evaluate(client, source, timeout=5000):
        return control(f"/clients/{client['id']}/eval", {"source": source, "timeout_ms": timeout})

    checks = []
    with tempfile.TemporaryDirectory(prefix="laserweb-browser-debug-") as temporary:
        state = Path(temporary)
        logs = []
        try:
            def launch(command, name):
                log = (state / f"{name}.log").open("w")
                logs.append(log)
                processes.append(subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT))

            launch([str(args.binary.resolve()), "-dev-http", "-listen", f"127.0.0.1:{port}",
                    "-browser-debug-listen", f"127.0.0.1:{debug_port}", "-trusted-home-auto-pair"], "daemon")
            until(lambda: control()[0] == 200, "debug controller")
            chrome = state / "chromium"
            firefox = state / "firefox"
            firefox.mkdir()
            (firefox / "user.js").write_text('\n'.join([
                'user_pref("browser.shell.checkDefaultBrowser", false);',
                'user_pref("browser.startup.homepage_override.mstone", "ignore");',
                'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
                'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
            ]))
            chromium_command = ["chromium", "--no-first-run", "--no-default-browser-check",
                                "--disable-background-networking", "--disable-popup-blocking", f"--user-data-dir={chrome}"]
            firefox_command = ["firefox", "--no-remote", "--profile", str(firefox)]
            if args.headless:
                chromium_command.append("--headless")
                firefox_command.append("--headless")
            launch(chromium_command + [origin + "/?debug=1&probe=chromium"], "chromium")
            launch(firefox_command + [origin + "/?debug=1&probe=firefox"], "firefox")
            initial = until(lambda: (rows if len(rows := clients()) == 2 else None), "both browsers")
            assert any("Firefox/" in row["user_agent"] for row in initial)
            chromium = next(row for row in initial if "Chrome/" in row["user_agent"])
            status, opened = evaluate(chromium, 'Boolean(window.open(location.origin + "/?debug=1&probe=second-tab"))')
            assert status == 200 and opened["ok"] and opened["value"]
            rows = until(lambda: (rows if len(rows := clients()) == 3 else None), "three independent tabs")
            assert len({row["id"] for row in rows}) == 3
            checks.append("Chromium and Firefox, including two tabs in one browser")

            def round_trip(item):
                row, marker, delay = item
                source = f'new Promise(resolve => setTimeout(() => resolve({{marker:{json.dumps(marker)},probe:new URL(location.href).searchParams.get("probe")}}),{delay}))'
                status, result = evaluate(row, source)
                assert status == 200 and result["client"] == row["id"] and result["ok"] and result["value"]["marker"] == marker
                return result["value"]

            commands = [(row, f"client-{i}-command-{j}", 150 if j == 0 else 5) for i, row in enumerate(rows) for j in range(2)]
            with ThreadPoolExecutor(max_workers=6) as executor:
                values = list(executor.map(round_trip, commands))
            assert {value["probe"] for value in values} == {"chromium", "firefox", "second-tab"}
            checks.append("six concurrent Promise commands return to their owning tabs")

            status, result = evaluate(chromium, '(() => {throw Error("expected smoke error");})()')
            assert status == 200 and not result["ok"] and "expected smoke error" in result["error"]
            status, result = evaluate(chromium, 'new Promise(() => {})', timeout=100)
            assert status == 504 and result["code"] == "debug_command_timeout"
            status, result = evaluate(chromium, '({afterTimeout:true})')
            assert status == 200 and result["ok"] and result["value"]["afterTimeout"]
            checks.append("exceptions and timeout recovery")

            evaluate(chromium, 'setTimeout(() => location.reload(),50); "reload scheduled"')
            after = until(lambda: (current if len(current := clients()) == 3 and all(row["id"] != chromium["id"] for row in current) else None), "reload and new client ID")
            replacement = next(row for row in after if evaluate(row, 'new URL(location.href).searchParams.get("probe")')[1].get("value") == "chromium")
            assert replacement["id"] != chromium["id"]
            checks.append("reload reconnects and stale client ID disappears")

            for query, enabled in [("/", False), ("/?debug=1", True)]:
                with opener.open(origin + query, timeout=3) as response:
                    page = response.read().decode()
                    assert ("browser-debug.js" in page) == enabled
                    assert ("'unsafe-eval'" in response.headers["Content-Security-Policy"]) == enabled
            checks.append("normal page retains CSP; opted-in page enables eval")
            report = {"outcome": "success", "clients": 3, "commands": len(commands), "checks": checks}
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(report, indent=2) + "\n")
            print(json.dumps(report, indent=2))
        finally:
            for process in reversed(processes):
                if process.poll() is None:
                    process.terminate()
            for process in reversed(processes):
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            for log in logs:
                log.close()


if __name__ == "__main__":
    main()
