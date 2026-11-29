#!/usr/bin/env python3
"""Serve synthetic browser playback probes to an already connected mobile device."""
import argparse
from datetime import datetime, timezone
import http.server
import json
from pathlib import Path
import re
import ssl
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "build/browser-playback"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8444)
    parser.add_argument("--tls-cert", type=Path)
    parser.add_argument("--tls-key", type=Path)
    parser.add_argument("--fixtures", type=Path, default=ROOT / "bin/browser-playback-uhd")
    parser.add_argument("--output", type=Path, default=ROOT / "bin/browser-playback-results")
    args = parser.parse_args()
    if bool(args.tls_cert) != bool(args.tls_key):
        parser.error("TLS requires both certificate and key")
    if args.listen not in ("127.0.0.1", "localhost") and not args.tls_cert:
        parser.error("a LAN test requires a browser-trusted TLS certificate")
    args.output.mkdir(parents=True, exist_ok=True)

    class Handler(http.server.BaseHTTPRequestHandler):
        def end_headers(self):
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def do_GET(self):
            name = urlsplit(self.path).path
            if name == "/":
                name = "/index.html"
            if name.startswith("/app/"):
                base, name, extensions = ROOT / "internal/server/web", name[5:], (".js",)
            elif name.startswith("/fixtures/"):
                base, name, extensions = args.fixtures, name[10:], (".json", ".mp4")
            else:
                base, name, extensions = ASSETS, name[1:], (".html", ".mjs", ".js")
            if not re.fullmatch(r"[a-zA-Z0-9_.-]+", name) or not name.endswith(extensions):
                self.send_error(404)
                return
            file = (base / name).resolve()
            if file.parent != base.resolve() or not file.is_file():
                self.send_error(404)
                return
            mime = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
                    ".json": "application/json", ".mp4": "video/mp4"}[file.suffix]
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(file.stat().st_size))
            self.end_headers()
            try:
                with file.open("rb") as stream:
                    while chunk := stream.read(65536):
                        self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_POST(self):
            try:
                count = int(self.headers.get("Content-Length", "0"))
                if self.path != "/report" or not 1 <= count <= 262144:
                    raise ValueError("invalid report size")
                report = json.loads(self.rfile.read(count))
                if not isinstance(report, dict):
                    raise ValueError("invalid report")
            except (ValueError, json.JSONDecodeError):
                self.send_error(400)
                return
            # Device-side probes can finish even when Safari's inspector drops.
            # Use a server-owned filename and retain only the bounded JSON report.
            name = datetime.now(timezone.utc).strftime("remote-%Y%m%dT%H%M%S%fZ.json")
            with (args.output / name).open("x") as saved:
                json.dump(report, saved, indent=2)
                saved.write("\n")
            self.send_response(204)
            self.end_headers()
            print(json.dumps({"outcome": report.get("outcome"), "error": report.get("error")}), flush=True)

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer((args.listen, args.port), Handler)
    if args.tls_cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(args.tls_cert, args.tls_key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
    scheme = "https" if args.tls_cert else "http"
    print(f"Playback probe: {scheme}://{args.listen}:{server.server_port}/index.html", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
