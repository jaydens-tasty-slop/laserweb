#!/usr/bin/env python3
"""Serve a built folder-player directory on http://127.0.0.1:PORT for testing.

Sends COOP/COEP so the page is cross-origin isolated (SharedArrayBuffer for
the threaded FFmpeg fallback decoders) and authoritative JS/WASM MIME types.
Any plain static server also works for folder playback; only the fallback
decoders need isolation.

Usage: serve_folder_extension.py DIR [--port 8090]
"""

import argparse
import functools
import http.server


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".wasm": "application/wasm",
        ".css": "text/css",
        ".html": "text/html",
        ".json": "application/json",
    }

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("directory")
    parser.add_argument("--port", type=int, default=8090)
    args = parser.parse_args()
    handler = functools.partial(Handler, directory=args.directory)
    with http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
        print(f"serving {args.directory} at http://127.0.0.1:{args.port}/index.html")
        server.serve_forever()


if __name__ == "__main__":
    main()
