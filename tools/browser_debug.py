#!/usr/bin/env python3
"""Control explicitly opted-in browser tabs through a debug LASERWEB daemon."""
import argparse
import json
from pathlib import Path
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
import ipaddress


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", default="http://127.0.0.1:9325")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="list connected tabs and their client IDs")
    evaluate = commands.add_parser("eval", help="evaluate JavaScript in one explicitly selected tab")
    evaluate.add_argument("client", help="full client ID from list")
    evaluate.add_argument("--file", type=Path, help="JavaScript source file; omit to read stdin")
    evaluate.add_argument("--timeout", type=float, default=15, help="seconds, up to 60")
    evaluate.add_argument("--gesture", action="store_true", help="wait for a real tap on the page's Debug button")
    evaluate.add_argument("--output", type=Path, help="also save the JSON result")
    args = parser.parse_args()
    endpoint = urlsplit(args.endpoint)
    try:
        local = ipaddress.ip_address(endpoint.hostname or "").is_loopback
    except ValueError:
        local = False
    if not local or endpoint.scheme != "http" or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment or endpoint.path not in ("", "/"):
        parser.error("endpoint must be an HTTP origin with a literal loopback IP")
    body = None
    path = "/clients"
    timeout = 5
    if args.command == "eval":
        if not 0.1 <= args.timeout <= 60:
            parser.error("timeout must be between 0.1 and 60 seconds")
        source = args.file.read_text() if args.file else sys.stdin.read(64 * 1024 + 1)
        if not source or len(source.encode()) > 64 * 1024:
            parser.error("JavaScript source must contain between 1 byte and 64 KiB")
        path = f"/clients/{quote(args.client, safe='')}/eval"
        body = json.dumps({"source": source, "timeout_ms": round(args.timeout * 1000), "gesture": args.gesture}).encode()
        timeout = args.timeout + 3
    request = Request(args.endpoint.rstrip("/") + path, data=body,
                      headers={"X-Laserweb-Debug": "1", "Content-Type": "application/json"})
    # The command channel is deliberately local and must not use proxy settings.
    opener = build_opener(ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            result = json.load(response)
    except HTTPError as error:
        try:
            result = json.load(error)
        except ValueError:
            result = {"error": f"HTTP {error.code}"}
        print(json.dumps(result, indent=2))
        return 1
    except (URLError, TimeoutError) as error:
        print(f"Browser debugger unavailable: {error.reason if isinstance(error, URLError) else error}", file=sys.stderr)
        return 1
    encoded = json.dumps(result, indent=2)
    print(encoded)
    if args.command == "eval" and args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(encoded + "\n")
    return 0 if args.command == "list" or result.get("ok") else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        print(f"Browser debugger: {error}", file=sys.stderr)
        sys.exit(1)
