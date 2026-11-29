#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["pymobiledevice3==11.23.0"]
# ///
"""Inspect Safari on an explicitly selected, already paired iPhone.

Run with uv to install the pinned inspector dependency automatically:
    uv run tools/iphone_debug.py --help
"""

import argparse
import asyncio
import contextlib
import json
import logging
from pathlib import Path
import tempfile

WIRELESS_DOMAIN = "com.apple.mobile.wireless_lockdown"
WIRELESS_KEYS = ("EnableWifiConnections", "EnableWifiDebugging")


class DebugSetupError(RuntimeError):
    """An actionable message containing no device response or pairing data."""


class DebugConnectionLost(DebugSetupError):
    """The selected phone's previously working inspector disconnected."""


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("status", "Check the existing pairing and Wi-Fi debugging settings."),
        ("enable-wifi", "Enable persistent Wi-Fi debugging over a trusted USB connection."),
        ("serve", "Expose Safari inspection on localhost over USB or Wi-Fi."),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("--udid", required=True, help="The paired iPhone's UDID (idevice_id -l).")
        if name != "enable-wifi":
            command.add_argument("--address", help="iPhone LAN address; omit to use USB.")
        if name == "serve":
            command.add_argument("--port", type=int, default=9323, help="Local inspector port (default: 9323).")
            command.add_argument("--reconnect", action="store_true", help="Retry the same paired device after a connection drop.")
        command.add_argument("--timeout", type=float, default=30, help="Connection timeout in seconds (default: 30).")
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if args.command == "serve" and not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    return args


async def connect(args, cache):
    from pymobiledevice3.lockdown import create_using_tcp, create_using_usbmux
    from pymobiledevice3.pair_records import get_usbmux_pairing_record

    # Read only this phone's existing record from usbmuxd. Never create a new
    # pairing, export the record, or search unrelated credential directories.
    record = await get_usbmux_pairing_record(args.udid)
    if record is None:
        raise DebugSetupError("No existing pairing for this UDID. Pair and trust the computer over USB first.")
    options = dict(
        identifier=args.udid, pair_record=record, autopair=False,
        pairing_records_cache_folder=Path(cache), label="laserweb-safari-debug",
    )
    address = getattr(args, "address", None)
    if address:
        client = await create_using_tcp(hostname=address, keep_alive=True, **options)
    else:
        client = await create_using_usbmux(serial=args.udid, connection_type="USB", **options)
    if not client.paired or client.udid != args.udid:
        await client.close()
        raise DebugSetupError("The selected iPhone did not accept this computer's existing pairing.")
    return client


async def wireless_status(client):
    return {key: await client.get_value(domain=WIRELESS_DOMAIN, key=key) for key in WIRELESS_KEYS}


async def serve(client, port, timeout):
    import uvicorn
    from pymobiledevice3.services.webinspector import WebinspectorService
    from pymobiledevice3.services.web_protocol.cdp_server import app

    inspector = WebinspectorService(lockdown=client)
    disconnected = asyncio.Event()
    inspector.on_connection_lost = disconnected.set
    app.state.inspector = inspector
    app.state.pause_new_targets = False
    app.state.chrome_path = None
    server = uvicorn.Server(uvicorn.Config(
        app, host="127.0.0.1", port=port, ws="wsproto", ws_ping_timeout=None,
        log_level="warning", access_log=False,
    ))
    server_task = None
    disconnected_task = None
    try:
        await asyncio.wait_for(inspector.connect(), timeout)
        print(f"Safari inspector: http://127.0.0.1:{port}/ (Ctrl-C to stop)", flush=True)
        server_task = asyncio.create_task(server.serve())
        disconnected_task = asyncio.create_task(disconnected.wait())
        await asyncio.wait((server_task, disconnected_task), return_when=asyncio.FIRST_COMPLETED)
        if disconnected.is_set():
            server.should_exit = True
            await server_task
            raise DebugConnectionLost("The iPhone disconnected. Unlock it and restart this command.")
        await server_task
    finally:
        server.should_exit = True
        for task in (server_task, disconnected_task):
            if task is not None and not task.done():
                task.cancel()
            if task is not None:
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        await inspector.close()


async def run_once(args):
    # The package needs a cache directory, but this helper does not save
    # pairing material there. Existing keys stay with the system usbmuxd.
    with tempfile.TemporaryDirectory(prefix="laserweb-iphone-debug-") as cache:
        client = await asyncio.wait_for(connect(args, cache), args.timeout)
        async with client:
            if args.command == "enable-wifi":
                for key in WIRELESS_KEYS:
                    await asyncio.wait_for(client.set_value(True, domain=WIRELESS_DOMAIN, key=key), args.timeout)
                status = await asyncio.wait_for(wireless_status(client), args.timeout)
                print(json.dumps(status, indent=2))
                if any(status[key] is not True for key in WIRELESS_KEYS):
                    raise DebugSetupError("The iPhone did not confirm both Wi-Fi debugging settings.")
            elif args.command == "status":
                status = await asyncio.wait_for(wireless_status(client), args.timeout)
                print(json.dumps({"paired": True, "transport": "wifi" if args.address else "usb", **status}, indent=2))
            else:
                await serve(client, args.port, args.timeout)


async def run(args):
    if args.command != "serve" or not args.reconnect:
        return await run_once(args)
    while True:
        try:
            await run_once(args)
            return
        except (ImportError, DebugSetupError) as error:
            if not isinstance(error, DebugConnectionLost):
                raise
            print("Inspector disconnected; retrying the same paired iPhone in 3 seconds.", flush=True)
        except Exception as error:
            print(f"Inspector unavailable ({type(error).__name__}); retrying the same paired iPhone in 3 seconds.", flush=True)
        await asyncio.sleep(3)


def main():
    args = arguments()
    logging.basicConfig(level=logging.WARNING)
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        return 0
    except ImportError:
        print("Install the pinned dependency with: uv run tools/iphone_debug.py --help")
        return 1
    except DebugSetupError as error:
        print(error)
        return 1
    except Exception as error:
        # Protocol exceptions can contain device responses. Keep key material
        # and arbitrary response bodies out of terminal output.
        print(f"iPhone debugging failed: {type(error).__name__}. Check USB trust, unlock state, and the LAN address.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
