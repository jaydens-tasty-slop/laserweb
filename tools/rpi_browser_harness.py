#!/usr/bin/env python3
"""Bounded Raspberry Pi and real-browser smoke harness for LASERWEB.

The default command is ``plan`` and performs no I/O. Operational commands are
typed and intentionally expose no arbitrary shell, CDB, JavaScript, URL path,
systemd unit, or artifact filename input.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import datetime as dt
import ipaddress
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request


REPO_ROOT = Path(__file__).resolve().parents[1]
MAX_CAPTURE_BYTES = 256 * 1024
MAX_WEBDRIVER_BYTES = 1024 * 1024
MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
MAX_WEBDRIVER_SCREENSHOT_RESPONSE_BYTES = 6 * 1024 * 1024
MAX_BROWSER_CONSOLE_ENTRIES = 512
MAX_BROWSER_CONSOLE_MESSAGE_CHARACTERS = 32 * 1024
INQUIRY_CONFIRMATION = "ONE_STANDARD_INQUIRY"
ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf"
LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS = (
    "--use-gl=angle",
    "--use-angle=gl",
    "--enable-clear-hevc-for-testing",
)

# Keep the shipped-page browser contracts in one place.
SELECTORS = {
    "pairing": "#pairing",
    "pair_code": "#pair-code",
    "pair_form": "#pair-form button",
    "drive": "#drive",
    "drive_state": "#drive-state",
    "log": "#log",
    "diagnostics": '[data-diagnostics-panel][data-reveal-hook="secret-sequence"]',
    "sector_bridge": '[data-harness="sector-bridge-smoke"]',
    "dvd_playback": '[data-harness="clear-dvd-playback"]',
    "dvd_stop": "#stop-playback",
    "playback_state": "#playback-state",
    "player": "#player",
    "dvd_fast_forward": "#fast-forward",
    "dvd_scrubber": "#playback-scrubber",
    "dvd_current_time": "#playback-time-current",
    "dvd_duration": "#playback-time-duration",
    "dvd_title": "#title-select",
    "dvd_previous_title": "#previous-title",
    "dvd_next_title": "#next-title",
    "dvd_fullscreen": "#fullscreen",
    "dvd_controls": ".player-controls",
    "protected_warning": "#protected-disc-warning",
    "protected_copy": "#protected-disc-copy",
    "debug_overlay": "#debug-overlay",
}
DIAGNOSTIC_UNLOCK_KEYS = (
    "ArrowUp",
    "ArrowUp",
    "ArrowDown",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "ArrowLeft",
    "ArrowRight",
    "b",
    "a",
)
DVD_RESTARTABLE_STATES = frozenset(("idle", "failed", "cancelled"))
DVD_USER_ACTIVATABLE_STATES = DVD_RESTARTABLE_STATES | frozenset(("paused",))
DVD_ACTIVE_STATES = frozenset(("playing", "trick", "passed"))
DVD_START_ACTION_TIMEOUT_SECONDS = 30
SECTOR_BRIDGE_LOG_MARKER = "SECTOR BRIDGE READY"
SECTOR_BRIDGE_STATE_MARKER = "sector bridge ready"
DVD_PLAYBACK_READY_MARKER = "PLAYBACK READY"
DVD_PLAYBACK_COMPLETE_MARKER = "PLAYBACK COMPLETE"
DVD_TITLE_OPEN_MARKER = "DVD TITLE OPEN"
BLURAY_CLASSIFIED_MARKER = "BLURAY CLASSIFIED"
BLURAY_PLAYBACK_READY_MARKER = "BLURAY PLAYBACK READY"
PLAYBACK_SEEK_REQUEST_MARKER = "PLAYBACK SEEK REQUEST"
BLURAY_UNAVAILABLE_MARKER = "Blu-ray playback unavailable"
BLURAY_CLASSIFICATION_TIMEOUT_SECONDS = 180
BLURAY_DOM_TIMEOUT_SECONDS = 20
DVD_SAMPLE_SECONDS = 8
BLURAY_SAMPLE_SECONDS = 8
BLURAY_SAMPLE_TIMEOUT_SECONDS = 30
BLURAY_PLAYBACK_TIMEOUT_SECONDS = 60
BLURAY_MULTI_SEEK_FRACTIONS = ((1, 4), (3, 4), (1, 2))
BLURAY_MULTI_SEEK_MINIMUM_DURATION_MS = 60_000
BLURAY_MULTI_SEEK_TIMEOUT_SECONDS = 60
BLURAY_MAX_RECOVERED_VIDEO_ERRORS_PER_SEEK = 16
BLURAY_SEEK_RETRY_CONSOLE_MARKER = (
    "[LASERWEB media] retrying native H.264 seek from an earlier access point "
)
BLURAY_SEEK_COMPLETE_CONSOLE_MARKER = (
    "[LASERWEB media] native H.264 seek preroll complete "
)
MAX_BLURAY_DEBUG_SNAPSHOT_CHARACTERS = 32 * 1024
MAX_SAFE_BROWSER_INTEGER = (1 << 53) - 1
BLURAY_MAX_VIDEO_DECODE_QUEUE = 4
BLURAY_MAX_VIDEO_ENCODED_QUEUE_BYTES = 8 * 1024 * 1024
BLURAY_MAX_VIDEO_FRAMES_PENDING = 6
BLURAY_MAX_VIDEO_FRAMES_OUTSTANDING = 8
BLURAY_MAX_MAIN_VIDEO_QUEUE = 2
BLURAY_MAX_AUDIO_FRAMES_PENDING = 32
BLURAY_MAX_AUDIO_BUFFERED_MS = 1_200
BLURAY_MAX_WS_BUFFERED_BYTES = 64 * 1024
BLURAY_MAX_WASM_HEAP_BYTES = 192 * 1024 * 1024
BLURAY_MAX_RETAINED_MEDIA_PAYLOAD_BYTES = 0
BLURAY_MAX_SAMPLE_DATA_IN_BYTES = 128 * 1024 * 1024
BLURAY_MAX_SAMPLE_WS_RECEIVED_BYTES = 160 * 1024 * 1024
BLURAY_MAX_SAMPLE_WS_SENT_BYTES = 8 * 1024 * 1024
BLURAY_MIN_RENDERED_FRAMES = 160
BLURAY_MAX_RENDERED_FRAMES = 240
# PCM telemetry counts scalar channel values, so 48 kHz 5.1 yields 288k/s.
BLURAY_MIN_PCM_SAMPLES = 1_800_000
BLURAY_MAX_PCM_SAMPLES = 2_880_000
# Conventional two-dimensional BD-ROM/BDMV modes. Interlaced entries use
# decoded-frame rate here; their BDA labels are the corresponding doubled
# field rates (59.94-i and 50-i).
BLURAY_CONVENTIONAL_VIDEO_MODES = frozenset(
    (
        (1920, 1080, "interlaced", 30000, 1001),
        (1920, 1080, "interlaced", 25, 1),
        (1920, 1080, "progressive", 24000, 1001),
        (1920, 1080, "progressive", 24, 1),
        (1440, 1080, "interlaced", 30000, 1001),
        (1440, 1080, "interlaced", 25, 1),
        (1440, 1080, "progressive", 24000, 1001),
        (1440, 1080, "progressive", 24, 1),
        (1280, 720, "progressive", 60000, 1001),
        (1280, 720, "progressive", 50, 1),
        (1280, 720, "progressive", 24000, 1001),
        (1280, 720, "progressive", 24, 1),
        (720, 480, "interlaced", 30000, 1001),
        (720, 576, "interlaced", 25, 1),
    )
)
BLURAY_ULTRA_HD_VIDEO_MODES = frozenset(
    (
        (3840, 2160, "progressive", 60, 1),
        (3840, 2160, "progressive", 60000, 1001),
        (3840, 2160, "progressive", 50, 1),
        (3840, 2160, "progressive", 25, 1),
        (3840, 2160, "progressive", 24000, 1001),
        (3840, 2160, "progressive", 24, 1),
        (1920, 1080, "progressive", 60, 1),
        (1920, 1080, "progressive", 60000, 1001),
        (1920, 1080, "progressive", 50, 1),
        (1920, 1080, "progressive", 25, 1),
        (1920, 1080, "progressive", 24000, 1001),
        (1920, 1080, "progressive", 24, 1),
    )
)
BLURAY_DECODER_BACKENDS = frozenset(
    ("webcodecs-h264", "ffmpeg-wasm-h264", "webcodecs-hevc", "ffmpeg-wasm-hevc")
)
BLURAY_CODEC_DECODER_BACKENDS = {
    "h264": frozenset(("webcodecs-h264", "ffmpeg-wasm-h264")),
    "hevc": frozenset(("webcodecs-hevc", "ffmpeg-wasm-hevc")),
}
BLURAY_FIELD_ORDERS = frozenset(("unknown", "progressive", "tt", "bb", "tb", "bt"))
BLURAY_STREAM_FIELDS = frozenset(
    (
        "kind",
        "container",
        "decoderBackend",
        "videoCodec",
        "profileSpace",
        "tierFlag",
        "profileIDC",
        "compatibilityByte",
        "compatibilityFlags",
        "constraintIndicatorFlags",
        "levelIDC",
        "codedWidth",
        "codedHeight",
        "pixelFormat",
        "bitDepth",
        "scanMode",
        "displayAspectRatio",
        "fieldOrder",
        "dynamicRangeType",
        "colorSpace",
        "crFlag",
        "hdrPlusFlag",
        "frameRateNumerator",
        "frameRateDenominator",
        "avgFrameRateNumerator",
        "avgFrameRateDenominator",
        "realFrameRateNumerator",
        "realFrameRateDenominator",
        "audioCodec",
        "audioDecoderBackend",
        "audioSampleRate",
        "audioChannels",
        "audioChannelLayout",
        "audioChannelLayoutMask",
        "audioOutputFormat",
    )
)
BLURAY_PHYSICAL_CANARY_STREAM = {
    "kind": "clear-bluray",
    "container": "bluray-m2ts",
    "videoCodec": "h264",
    "profileSpace": 0,
    "tierFlag": 0,
    "profileIDC": 100,
    "compatibilityByte": 0,
    "compatibilityFlags": 0,
    "constraintIndicatorFlags": "000000000000",
    "levelIDC": 41,
    "codedWidth": 1920,
    "codedHeight": 1080,
    "pixelFormat": "yuv420p",
    "bitDepth": 8,
    "scanMode": "progressive",
    "displayAspectRatio": {"numerator": 16, "denominator": 9},
    "fieldOrder": "progressive",
    "dynamicRangeType": 0,
    "colorSpace": 1,
    "crFlag": False,
    "hdrPlusFlag": False,
    "frameRateNumerator": 24,
    "frameRateDenominator": 1,
    "avgFrameRateNumerator": 24,
    "avgFrameRateDenominator": 1,
    "realFrameRateNumerator": 24,
    "realFrameRateDenominator": 1,
    "audioCodec": "ac3",
    "audioDecoderBackend": "ffmpeg-wasm",
    "audioSampleRate": 48000,
    "audioChannels": 6,
    "audioChannelLayout": "5.1(side)",
    "audioChannelLayoutMask": 0x60F,
    "audioOutputFormat": "f32-planar",
}
BLURAY_ULTRA_HD_HEVC_QUALIFICATION_STREAM = {
    "kind": "clear-bluray",
    "container": "bluray-m2ts",
    "videoCodec": "hevc",
    "profileSpace": 0,
    "tierFlag": 1,
    "profileIDC": 2,
    "compatibilityByte": 0,
    "compatibilityFlags": 4,
    "constraintIndicatorFlags": "900000000000",
    "levelIDC": 153,
    "pixelFormat": "yuv420p10le",
    "bitDepth": 10,
    "scanMode": "progressive",
    "displayAspectRatio": {"numerator": 16, "denominator": 9},
    "fieldOrder": "progressive",
    "audioCodec": "ac3",
    "audioDecoderBackend": "ffmpeg-wasm",
    "audioSampleRate": 48000,
    "audioOutputFormat": "f32-planar",
}
BLURAY_COUNTER_NAMES = (
    "videoPacketsDemuxed",
    "videoChunksSubmitted",
    "videoFramesDecoded",
    "videoFramesTransferred",
    "videoFramesWorkerDropped",
    "videoFramesReceived",
    "videoFramesRendered",
    "videoFramesMainDropped",
    "videoFramesClosed",
    "videoDecodeErrors",
    "videoPTSRegressions",
    "audioFramesDecoded",
    "audioSamplesDecoded",
    "audioFramesScheduled",
    "audioSamplesScheduled",
    "audioFramesEnded",
    "audioSamplesEnded",
    "audioDecodeErrors",
    "audioUnderruns",
    "wsBytesSent",
    "wsBytesReceived",
    "scsiExecSent",
    "scsiResultsReceived",
    "transportErrors",
    "dataInBytes",
)
BLURAY_GAUGE_LIMITS = {
    "videoDecodeQueueSize": BLURAY_MAX_VIDEO_DECODE_QUEUE,
    "videoEncodedBytesQueued": BLURAY_MAX_VIDEO_ENCODED_QUEUE_BYTES,
    "videoFramesPending": BLURAY_MAX_VIDEO_FRAMES_PENDING,
    "videoFramesOutstanding": BLURAY_MAX_VIDEO_FRAMES_OUTSTANDING,
    "videoMainQueueSize": BLURAY_MAX_MAIN_VIDEO_QUEUE,
    "audioFramesPending": BLURAY_MAX_AUDIO_FRAMES_PENDING,
    "audioBufferedMilliseconds": BLURAY_MAX_AUDIO_BUFFERED_MS,
    "wsBufferedBytes": BLURAY_MAX_WS_BUFFERED_BYTES,
    "wasmHeapBytes": BLURAY_MAX_WASM_HEAP_BYTES,
    "retainedMediaPayloadBytes": BLURAY_MAX_RETAINED_MEDIA_PAYLOAD_BYTES,
}
DVD_TRICK_RATES = (2, 4, 8, 16)
DVD_FIRST_TRICK_RATE = DVD_TRICK_RATES[0]
DVD_TRICK_RATE_ACK_TIMEOUT_SECONDS = 15
DVD_TRICK_ADVANCE_WARMUP_TIMEOUT_SECONDS = 5
DVD_TRICK_ADVANCE_SAMPLE_SECONDS = 1.25
DVD_TRICK_ADVANCE_MINIMUM_MULTIPLIER = 1.35
DVD_SCRUB_TAIL_MS = 15_000
DVD_CONTROL_MARGIN_MS = 5_000
DVD_CONTROL_SETTLE_ALLOWANCE_MS = 10_000
DVD_CONTROL_STABILITY_SECONDS = 1.0
FATAL_LOG_MARKERS = (
    "pairing failed",
    "connection failed",
    "protocol failure",
    "transport Worker failed",
    "WebSocket transport error",
    "sector proof failed",
    "media Worker failed",
    "media Worker message failed",
    "media Worker protocol failure",
    "DVD playback failed",
    "DVD video output failed",
    "DVD audio output failed",
    "Blu-ray stream metadata failed",
    "Blu-ray video output failed",
    "playback unavailable",
)


class HarnessError(RuntimeError):
    """An expected fail-closed harness error."""


class RunFailure(HarnessError):
    """A failed bounded run whose diagnostic artifacts should still be saved."""

    def __init__(self, message: str, summary: dict[str, Any], logs: dict[str, str]):
        super().__init__(message)
        self.summary = summary
        self.logs = logs


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def validate_instance(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", value):
        raise HarnessError("instance must contain only 1-64 safe systemd-instance characters")
    return value


def trusted_ip(value: str) -> bool:
    address = ipaddress.ip_address(value)
    if address.is_loopback or address.is_link_local:
        return True
    if address.version == 4:
        return any(
            address in network
            for network in (
                ipaddress.ip_network("10.0.0.0/8"),
                ipaddress.ip_network("172.16.0.0/12"),
                ipaddress.ip_network("192.168.0.0/16"),
            )
        )
    return address in ipaddress.ip_network("fc00::/7")


def validate_origin(origin: str, allow_loopback_http: bool = False, resolve: bool = True) -> str:
    parsed = urllib.parse.urlsplit(origin)
    if (
        parsed.scheme not in ("https", "http")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise HarnessError("origin must contain only an http(s) scheme and host")
    try:
        port = parsed.port
    except ValueError as error:
        raise HarnessError("origin has an invalid port") from error
    if parsed.scheme == "http":
        try:
            loopback = ipaddress.ip_address(parsed.hostname).is_loopback
        except ValueError:
            loopback = False
        if not allow_loopback_http or not loopback:
            raise HarnessError("plain HTTP requires --allow-loopback-http and a literal loopback IP")

    try:
        literal_address = ipaddress.ip_address(parsed.hostname)
    except ValueError:
        literal_address = None
    if literal_address is not None and not trusted_ip(str(literal_address)):
        raise HarnessError("origin IP must be loopback, RFC-private, or link-local")
    if resolve:
        service = port or (443 if parsed.scheme == "https" else 80)
        try:
            resolved = socket.getaddrinfo(parsed.hostname, service, type=socket.SOCK_STREAM)
        except OSError as error:
            raise HarnessError(f"origin resolution failed: {error}") from error
        addresses = {entry[4][0].split("%", 1)[0] for entry in resolved}
        if not addresses or any(not trusted_ip(address) for address in addresses):
            raise HarnessError("origin must resolve only to loopback, RFC-private, or link-local addresses")
    return origin


def canonical_origin(origin: str) -> str:
    parsed = urllib.parse.urlsplit(origin)
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise HarnessError("browser returned an invalid origin")
    try:
        port = parsed.port
    except ValueError as error:
        raise HarnessError("browser returned an invalid origin port") from error
    host = parsed.hostname.lower()
    try:
        if ipaddress.ip_address(host).version == 6:
            host = f"[{host}]"
    except ValueError:
        pass
    default_port = 443 if parsed.scheme == "https" else 80
    suffix = "" if port is None or port == default_port else f":{port}"
    return f"{parsed.scheme}://{host}{suffix}"


def validate_by_id(path: str) -> str:
    candidate = Path(path)
    if (
        not candidate.is_absolute()
        or os.path.normpath(path) != path
        or candidate.parent != Path("/dev/disk/by-id")
        or not candidate.name
        or any(ord(character) < 0x20 for character in candidate.name)
    ):
        raise HarnessError("drive must be one canonical /dev/disk/by-id/<name> path")
    return path


def validate_sg_device(path: str) -> str:
    if not re.fullmatch(r"/dev/sg(?:0|[1-9][0-9]*)", path):
        raise HarnessError("SG device must be an exact /dev/sgN path")
    return path


def scrub_environment(extra: dict[str, str] | None = None) -> dict[str, str]:
    environment = {}
    sensitive = re.compile(r"(?:TOKEN|PASSWORD|SECRET|COOKIE|PAIR_CODE)", re.IGNORECASE)
    for key, value in os.environ.items():
        if not sensitive.search(key):
            environment[key] = value
    if extra:
        environment.update(extra)
    environment["LC_ALL"] = "C"
    return environment


def bounded_text(data: bytes, limit: int = MAX_CAPTURE_BYTES) -> tuple[str, bool]:
    truncated = len(data) > limit
    if truncated:
        data = data[:limit]
    return data.decode("utf-8", errors="replace"), truncated


def run_command(
    arguments: list[str],
    *,
    timeout: float,
    environment: dict[str, str] | None = None,
) -> dict[str, Any]:
    started = time.monotonic()
    process = subprocess.Popen(
        arguments,
        cwd=REPO_ROOT,
        env=environment or scrub_environment(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    assert process.stdout is not None
    retained = bytearray()
    output_truncated = [False]
    drain_errors: list[BaseException] = []

    def drain_output() -> None:
        try:
            while True:
                chunk = process.stdout.read(64 * 1024)
                if not chunk:
                    return
                remaining = MAX_CAPTURE_BYTES - len(retained)
                if remaining > 0:
                    retained.extend(chunk[:remaining])
                if len(chunk) > remaining:
                    output_truncated[0] = True
        except BaseException as error:
            drain_errors.append(error)

    drain = threading.Thread(target=drain_output, name="laserweb-harness-output", daemon=True)
    drain.start()
    timed_out = False
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    drain.join(timeout=2)
    if drain.is_alive():
        process.stdout.close()
        raise HarnessError("fixed command output drain did not terminate")
    if drain_errors:
        raise HarnessError("fixed command output drain failed") from drain_errors[0]
    text = bytes(retained).decode("utf-8", errors="replace")
    return {
        "argv": arguments,
        "returncode": process.returncode,
        "timed_out": timed_out,
        "duration_ms": round((time.monotonic() - started) * 1000),
        "output": text,
        "output_truncated": output_truncated[0],
    }


class ArtifactSink:
    def __init__(self, raw_path: str | None):
        self.path: Path | None = None
        if raw_path is None:
            return
        candidate = Path(raw_path)
        if candidate.exists():
            raise HarnessError("output directory must not already exist")
        candidate.mkdir(mode=0o700, parents=True, exist_ok=False)
        os.chmod(candidate, 0o700)
        self.path = candidate

    def _write(self, name: str, payload: bytes) -> None:
        if self.path is None:
            return
        descriptor = os.open(
            self.path / name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            output.write(payload)

    def emit(self, summary: dict[str, Any], logs: dict[str, str] | None = None) -> None:
        logs = logs or {}
        if self.path is None:
            printable = dict(summary)
            if logs:
                printable["logs"] = logs
            print(json.dumps(printable, indent=2, sort_keys=True))
            return
        artifact_names = []
        screenshot = summary.get("final_screenshot")
        if (
            isinstance(screenshot, dict)
            and screenshot.get("status") == "captured"
            and screenshot.get("artifact") == "browser-final.png"
            and (self.path / "browser-final.png").is_file()
        ):
            artifact_names.append("browser-final.png")
        for label, value in sorted(logs.items()):
            name = f"{label}.log"
            self._write(name, value.encode("utf-8"))
            artifact_names.append(name)
        persisted = dict(summary)
        persisted["artifacts"] = artifact_names
        self._write("summary.json", (json.dumps(persisted, indent=2, sort_keys=True) + "\n").encode())
        print(str(self.path / "summary.json"))


def command_path(names: tuple[str, ...]) -> str | None:
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    return None


def unit_names(instance: str) -> tuple[str]:
    safe = validate_instance(instance)
    return (f"laserwebd@{safe}.service",)


def health_check(origin: str) -> dict[str, Any]:
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, request, file_pointer, code, message, headers, new_url):  # type: ignore[no-untyped-def]
            return None

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(origin + "/healthz", method="GET")
    try:
        with opener.open(request, timeout=10) as response:
            body = response.read(4097)
            headers = response.headers
            status = response.status
    except (OSError, urllib.error.URLError) as error:
        raise HarnessError(f"trusted HTTPS health check failed: {error}") from error
    if status != 200 or body != b"ok\n":
        raise HarnessError(f"health endpoint returned status={status} body_length={len(body)}")
    expected = {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cache-control": "no-store",
    }
    observed = {key: headers.get(key, "") for key in expected}
    if observed != expected or not headers.get("content-security-policy"):
        raise HarnessError(f"health endpoint isolation headers are incomplete: {observed}")
    return {"status": status, "body": "ok", "headers": observed, "csp_present": True}


def base_summary(command: str) -> dict[str, Any]:
    return {
        "schema": "laserweb.rpi-browser-harness.v1",
        "command": command,
        "observed_at": utc_now(),
        "success": True,
    }


def plan(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    summary = base_summary("plan")
    summary["side_effects"] = "none"
    summary["sequence"] = [
        "diagnose: metadata, fixed unit properties, optional trusted health check; no device open",
        "identity: existing exact-by-id identity test; read-only opens, no SCSI command",
        "inquiry: explicit confirmation, identity binding, one existing standard INQUIRY smoke",
        "browser --mode=sector-bridge: fresh-profile W3C session, validated probe, one LBA-0 sector read",
        "browser --mode=clear-dvd-playback: fresh-profile W3C session, clear-disc gate, bounded title-1 playback",
        "browser --mode=clear-dvd-sample: fresh-profile W3C session, clear-disc gate, fixed 8-second playback then Stop",
        "browser --mode=bluray-classification: fresh-profile W3C session, read-only Blu-ray classification with no playback",
        "browser --mode=clear-bluray-playback: fresh-profile W3C session, strict clear-disc/codec gate, bounded short-title playback through natural EOF",
        "browser --mode=clear-bluray-sample: fresh-profile W3C session, clear-disc gate, native AVC/HEVC or AVC fallback decoder proof for 8 media seconds (30-second wall timeout) then Stop",
        "browser --mode=clear-bluray-multi-seek: fresh-profile W3C session, clear-disc gate, three codec-matched seek/recovery proofs then Stop",
        "diagnose again and review summary/log artifacts locally",
    ]
    summary["bounds"] = {
        "arbitrary_shell": False,
        "arbitrary_cdb": False,
        "tray_commands": False,
        "default_media_reads": False,
        "browser_sector_read_requires_explicit_mode": True,
        "browser_dvd_playback_requires_explicit_mode": True,
        "browser_dvd_sample_requires_explicit_mode": True,
        "browser_bluray_classification_requires_explicit_mode": True,
        "browser_bluray_playback_requires_explicit_mode": True,
        "browser_bluray_sample_requires_explicit_mode": True,
        "browser_bluray_multiseek_requires_explicit_mode": True,
        "linux_hevc_vaapi_browser_flag": {
            "default_enabled": False,
            "browser_kinds": ["chromium", "chrome"],
            "arguments": list(LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS),
            "intent": "enable clear-HEVC WebCodecs qualification on Linux",
            "hardware_backend_asserted": False,
        },
        "journals_or_browser_traces": False,
    }
    return summary, {}


def diagnose(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    summary = base_summary("diagnose")
    summary["platform"] = {
        "system": platform.system(),
        "release": platform.release(),
        "machine": platform.machine(),
        "python": platform.python_version(),
    }
    logs: dict[str, str] = {}
    versions: dict[str, Any] = {}
    version_commands = {
        "go": (("go",), ["version"]),
        "systemd": (("systemd-analyze",), ["--version"]),
        "chromium": (("chromium", "chromium-browser"), ["--version"]),
        "chrome": (("google-chrome", "google-chrome-stable"), ["--version"]),
        "firefox": (("firefox",), ["--version"]),
        "chromedriver": (("chromedriver",), ["--version"]),
        "geckodriver": (("geckodriver",), ["--version"]),
    }
    for label, (names, suffix) in version_commands.items():
        executable = command_path(names)
        if executable is None:
            versions[label] = {"available": False}
            continue
        result = run_command([executable, *suffix], timeout=10)
        logs[f"version-{label}"] = result.pop("output")
        versions[label] = {"available": True, **result}
    summary["versions"] = versions

    systemctl = command_path(("systemctl",))
    units: dict[str, Any] = {}
    if systemctl:
        properties = (
            "LoadState,ActiveState,SubState,User,Group,SupplementaryGroups,MainPID,"
            "NoNewPrivileges,CapabilityBoundingSet,AmbientCapabilities,PrivateNetwork,"
            "PrivateDevices,ProtectSystem,RestrictAddressFamilies,RestrictNamespaces,"
            "DevicePolicy,DeviceAllow,MemorySwapMax,LimitCORE,UMask,FragmentPath,DropInPaths"
        )
        for unit in unit_names(args.instance):
            result = run_command(
                [systemctl, "show", f"--property={properties}", "--", unit], timeout=10
            )
            logs[f"unit-{unit}"] = result.pop("output")
            units[unit] = result
    summary["units"] = units

    systemd_analyze = command_path(("systemd-analyze",))
    if systemd_analyze:
        verification = run_command(
            [
                systemd_analyze,
                "verify",
                "deploy/systemd/laserwebd@.service",
            ],
            timeout=20,
        )
        logs["systemd-reference-verify"] = verification.pop("output")
        summary["systemd_reference_verify"] = verification

    model_path = Path("/proc/device-tree/model")
    if model_path.is_file():
        summary["board_model"] = model_path.read_bytes()[:256].rstrip(b"\x00").decode("utf-8", "replace")
    thermal_path = Path("/sys/class/thermal/thermal_zone0/temp")
    if thermal_path.is_file():
        try:
            summary["temperature_c"] = round(int(thermal_path.read_text().strip()) / 1000, 1)
        except (OSError, ValueError):
            summary["temperature_c"] = None

    if args.origin:
        origin = validate_origin(args.origin, args.allow_loopback_http)
        summary["origin"] = origin
        summary["health"] = health_check(origin)
    summary["device_io"] = "none"
    browser_ready = (
        versions.get("chromedriver", {}).get("returncode") == 0
        and (
            versions.get("chromium", {}).get("returncode") == 0
            or versions.get("chrome", {}).get("returncode") == 0
        )
    ) or (
        versions.get("geckodriver", {}).get("returncode") == 0
        and versions.get("firefox", {}).get("returncode") == 0
    )
    summary["collection_checks_succeeded"] = bool(
        units
        and all(unit.get("returncode") == 0 for unit in units.values())
        and summary.get("systemd_reference_verify", {}).get("returncode") == 0
        and versions.get("systemd", {}).get("returncode") == 0
        and versions.get("go", {}).get("returncode") == 0
        and browser_ready
    )
    return summary, logs


def identity_test(by_id: str, sg_device: str | None) -> dict[str, Any]:
    go = command_path(("go",))
    if go is None:
        raise HarnessError("go is required for the repository hardware identity test")
    extra = {"LASERWEB_TEST_DRIVE_BY_ID": validate_by_id(by_id)}
    if sg_device:
        extra["LASERWEB_TEST_SG_DEVICE"] = validate_sg_device(sg_device)
    return run_command(
        [
            go,
            "test",
            "./internal/deviceidentity",
            "-run",
            "^TestHardwareIdentity$",
            "-count=1",
            "-timeout=2m",
            "-v",
        ],
        timeout=150,
        environment=scrub_environment(extra),
    )


def identity(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    if not args.drive_by_id:
        raise HarnessError("identity requires --drive-by-id")
    result = identity_test(args.drive_by_id, args.sg_device)
    output = result.pop("output")
    summary = base_summary("identity")
    summary.update(result)
    summary["drive_by_id"] = args.drive_by_id
    summary["sg_device"] = args.sg_device
    summary["scope"] = "read-only descriptor identity checks; no SCSI command"
    if result["returncode"] != 0 or result["timed_out"]:
        summary["success"] = False
        raise RunFailure("hardware identity test failed", summary, {"identity": output})
    summary["success"] = True
    return summary, {"identity": output}


def inquiry(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    if args.confirm != INQUIRY_CONFIRMATION:
        raise HarnessError(f"inquiry requires --confirm {INQUIRY_CONFIRMATION}")
    if not args.drive_by_id or not args.sg_device:
        raise HarnessError("inquiry requires --drive-by-id and --sg-device")
    by_id = validate_by_id(args.drive_by_id)
    sg_device = validate_sg_device(args.sg_device)

    admission = identity_test(by_id, None)
    admission_output = admission.pop("output")
    if admission["returncode"] != 0 or admission["timed_out"]:
        summary = base_summary("inquiry")
        summary.update({
            "success": False,
            "drive_by_id": by_id,
            "sg_device": sg_device,
            "admission": admission,
            "inquiry_attempted": False,
        })
        raise RunFailure(
            "configured-drive identity admission failed; INQUIRY was not attempted",
            summary,
            {"identity": admission_output},
        )
    binding_marker = f"opened {by_id} as {sg_device} ("
    if binding_marker not in admission_output:
        summary = base_summary("inquiry")
        summary.update({
            "success": False,
            "drive_by_id": by_id,
            "sg_device": sg_device,
            "admission": admission,
            "inquiry_attempted": False,
        })
        raise RunFailure(
            "configured by-id test did not resolve to the explicitly named SG device",
            summary,
            {"identity": admission_output},
        )

    go = command_path(("go",))
    if go is None:
        raise HarnessError("go is required for the repository hardware INQUIRY test")
    smoke = run_command(
        [
            go,
            "test",
            "./internal/sgio",
            "-run",
            "^TestHardwareInquiry$",
            "-count=1",
            "-timeout=3m",
            "-v",
        ],
        timeout=210,
        environment=scrub_environment({"LASERWEB_TEST_SG_DEVICE": sg_device}),
    )
    smoke_output = smoke.pop("output")
    summary = base_summary("inquiry")
    summary["drive_by_id"] = by_id
    summary["sg_device"] = sg_device
    summary["admission"] = admission
    summary["inquiry"] = smoke
    summary["scope"] = "SG-v3 version ioctl followed by exactly one standard 36-byte INQUIRY"
    if smoke["returncode"] != 0 or smoke["timed_out"]:
        summary["success"] = False
        raise RunFailure(
            "one-command hardware INQUIRY failed",
            summary,
            {"identity": admission_output, "inquiry": smoke_output},
        )
    summary["success"] = True
    return summary, {"identity": admission_output, "inquiry": smoke_output}


class WebDriver:
    def __init__(self, port: int):
        self.base = f"http://127.0.0.1:{port}"
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.session_id: str | None = None

    def request(
        self,
        method: str,
        path: str,
        payload: Any = None,
        timeout: float = 15,
        *,
        response_limit: int = MAX_WEBDRIVER_BYTES,
    ) -> Any:
        if response_limit < 1 or response_limit > MAX_WEBDRIVER_SCREENSHOT_RESPONSE_BYTES:
            raise HarnessError("WebDriver response limit is invalid")
        data = None if payload is None else json.dumps(payload, separators=(",", ":")).encode()
        request = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        try:
            with self.opener.open(request, timeout=timeout) as response:
                raw = response.read(response_limit + 1)
        except urllib.error.HTTPError as error:
            raw = error.read(MAX_WEBDRIVER_BYTES + 1)
            detail, _ = bounded_text(raw, MAX_WEBDRIVER_BYTES)
            raise HarnessError(f"WebDriver {method} {path} failed with HTTP {error.code}: {detail}") from error
        except OSError as error:
            raise HarnessError(f"WebDriver {method} {path} failed: {error}") from error
        if len(raw) > response_limit:
            raise HarnessError("WebDriver response exceeded its fixed size limit")
        if not raw:
            return None
        try:
            document = json.loads(raw)
        except json.JSONDecodeError as error:
            raise HarnessError("WebDriver returned malformed JSON") from error
        if not isinstance(document, dict):
            raise HarnessError("WebDriver returned a non-object response")
        value = document.get("value")
        if isinstance(value, dict) and value.get("error"):
            raise HarnessError(f"WebDriver rejected {method} {path}: {value.get('error')}: {value.get('message', '')}")
        return value

    def create_session(self, capabilities: dict[str, Any]) -> dict[str, Any]:
        value = self.request("POST", "/session", {"capabilities": {"alwaysMatch": capabilities}}, timeout=30)
        if not isinstance(value, dict) or not isinstance(value.get("sessionId"), str):
            raise HarnessError("WebDriver did not return a W3C session ID")
        self.session_id = value["sessionId"]
        returned = value.get("capabilities")
        return returned if isinstance(returned, dict) else {}

    def session_path(self, suffix: str) -> str:
        if self.session_id is None:
            raise HarnessError("WebDriver session is not established")
        quoted = urllib.parse.quote(self.session_id, safe="")
        return f"/session/{quoted}{suffix}"

    def navigate(self, url: str) -> None:
        self.request("POST", self.session_path("/url"), {"url": url}, timeout=30)

    def execute(self, script: str, arguments: list[Any] | None = None) -> Any:
        return self.request(
            "POST",
            self.session_path("/execute/sync"),
            {"script": script, "args": arguments or []},
        )

    def find(self, selector: str) -> str:
        value = self.request(
            "POST",
            self.session_path("/element"),
            {"using": "css selector", "value": selector},
        )
        if not isinstance(value, dict):
            raise HarnessError(f"WebDriver did not find {selector}")
        element = value.get(ELEMENT_KEY, value.get("ELEMENT"))
        if not isinstance(element, str):
            raise HarnessError(f"WebDriver returned an invalid element for {selector}")
        return urllib.parse.quote(element, safe="")

    def click(self, selector: str) -> None:
        self.request("POST", self.session_path(f"/element/{self.find(selector)}/click"), {})

    def clear(self, selector: str) -> None:
        self.request("POST", self.session_path(f"/element/{self.find(selector)}/clear"), {})

    def send_keys(self, selector: str, value: str) -> None:
        self.request(
            "POST",
            self.session_path(f"/element/{self.find(selector)}/value"),
            {"text": value, "value": list(value)},
        )

    def pointer_move(self, selector: str) -> None:
        element = urllib.parse.unquote(self.find(selector))
        self.request(
            "POST",
            self.session_path("/actions"),
            {
                "actions": [
                    {
                        "type": "pointer",
                        "id": "laserweb-pointer",
                        "parameters": {"pointerType": "mouse"},
                        "actions": [
                            {
                                "type": "pointerMove",
                                "duration": 0,
                                "origin": {ELEMENT_KEY: element},
                                "x": -1,
                                "y": 0,
                            },
                            {
                                "type": "pointerMove",
                                "duration": 0,
                                "origin": {ELEMENT_KEY: element},
                                "x": 1,
                                "y": 0,
                            },
                        ],
                    }
                ]
            },
        )

    def screenshot(self) -> bytes:
        encoded = self.request(
            "GET",
            self.session_path("/screenshot"),
            timeout=30,
            response_limit=MAX_WEBDRIVER_SCREENSHOT_RESPONSE_BYTES,
        )
        if not isinstance(encoded, str):
            raise HarnessError("WebDriver returned a malformed screenshot")
        try:
            payload = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError) as error:
            raise HarnessError("WebDriver returned an invalid screenshot encoding") from error
        if len(payload) > MAX_SCREENSHOT_BYTES:
            raise HarnessError("WebDriver screenshot exceeded four MiB")
        if not payload.startswith(b"\x89PNG\r\n\x1a\n"):
            raise HarnessError("WebDriver screenshot is not a PNG")
        return payload

    def browser_console(self) -> Any:
        # This fixed legacy WebDriver endpoint intentionally cannot request
        # performance, DevTools, or network logs.
        return self.request(
            "POST",
            self.session_path("/log"),
            {"type": "browser"},
        )

    def close(self) -> None:
        if self.session_id is None:
            return
        try:
            self.request("DELETE", self.session_path(""), timeout=10)
        finally:
            self.session_id = None


def save_final_screenshot(client: WebDriver, raw_output_dir: str | None) -> dict[str, Any]:
    if raw_output_dir is None:
        return {"status": "not_requested"}
    output_dir = Path(raw_output_dir)
    if not output_dir.is_dir():
        raise HarnessError("screenshot output directory is unavailable")
    payload = client.screenshot()
    if (
        not isinstance(payload, bytes)
        or len(payload) > MAX_SCREENSHOT_BYTES
        or not payload.startswith(b"\x89PNG\r\n\x1a\n")
    ):
        raise HarnessError("WebDriver returned a malformed bounded PNG screenshot")
    name = "browser-final.png"
    descriptor = os.open(
        output_dir / name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
        0o600,
    )
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        output.write(payload)
    return {"status": "captured", "artifact": name, "bytes": len(payload)}


def free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def browser_programs(kind: str) -> tuple[str, str]:
    if kind == "chromium":
        driver = command_path(("chromedriver",))
        binary = command_path(("chromium", "chromium-browser"))
    elif kind == "chrome":
        driver = command_path(("chromedriver",))
        binary = command_path(("google-chrome", "google-chrome-stable"))
    elif kind == "firefox":
        driver = command_path(("geckodriver",))
        binary = command_path(("firefox",))
    else:
        raise HarnessError(f"unsupported browser {kind}")
    if not driver or not binary:
        raise HarnessError(f"{kind} and its matching WebDriver must both be installed on PATH")
    return driver, binary


def browser_capabilities(
    kind: str,
    binary: str,
    profile: str,
    headed: bool,
    *,
    linux_hevc_vaapi: bool = False,
) -> dict[str, Any]:
    if type(linux_hevc_vaapi) is not bool:
        raise HarnessError("Linux HEVC browser flag policy is invalid")
    if linux_hevc_vaapi and kind not in ("chromium", "chrome"):
        raise HarnessError("--linux-hevc-vaapi is supported only by Chromium/Chrome")
    if kind in ("chromium", "chrome"):
        arguments = [
            f"--user-data-dir={profile}",
            "--no-first-run",
            "--disable-sync",
            "--disable-background-networking",
            "--no-proxy-server",
        ]
        if linux_hevc_vaapi:
            arguments.extend(LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS)
        if not headed:
            arguments.append("--headless=new")
        return {
            "browserName": "chrome",
            "acceptInsecureCerts": False,
            "goog:chromeOptions": {"binary": binary, "args": arguments},
            "goog:loggingPrefs": {"browser": "ALL"},
        }
    arguments = ["-profile", profile]
    if not headed:
        arguments.append("-headless")
    return {
        "browserName": "firefox",
        "acceptInsecureCerts": False,
        "moz:firefoxOptions": {
            "binary": binary,
            "args": arguments,
            "prefs": {
                "network.proxy.type": 0,
                "browser.shell.checkDefaultBrowser": False,
                "datareporting.healthreport.uploadEnabled": False,
                "toolkit.telemetry.reportingpolicy.firstRun": False,
            },
        },
    }


def driver_arguments(kind: str, driver: str, port: int) -> list[str]:
    if kind in ("chromium", "chrome"):
        return [driver, f"--port={port}", "--allowed-ips=127.0.0.1", "--log-level=WARNING"]
    return [driver, "--host", "127.0.0.1", "--port", str(port), "--log", "fatal"]


def wait_for_driver(client: WebDriver, process: subprocess.Popen[bytes], timeout: float = 10) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessError(f"WebDriver exited before becoming ready (status {process.returncode})")
        try:
            value = client.request("GET", "/status", timeout=1)
            if isinstance(value, dict) and value.get("ready") is True:
                return
        except HarnessError:
            pass
        time.sleep(0.1)
    raise HarnessError("WebDriver did not become ready within 10 seconds")


def page_log(client: WebDriver) -> str:
    value = client.execute(
        "const node=document.querySelector(arguments[0]); return node ? node.textContent : '';",
        [SELECTORS["log"]],
    )
    return value if isinstance(value, str) else ""


def reveal_diagnostics(client: WebDriver) -> None:
    revealed = client.execute(
        "const panel=document.querySelector(arguments[0]);if(!panel)return false;"
        "if(panel.hidden){for(const key of arguments[1])document.dispatchEvent("
        "new KeyboardEvent('keydown',{key,bubbles:true}));}return panel.hidden===false;",
        [SELECTORS["diagnostics"], list(DIAGNOSTIC_UNLOCK_KEYS)],
    )
    if revealed is not True:
        raise HarnessError("shipped page did not reveal its bounded diagnostic controls")


def hide_diagnostics(client: WebDriver) -> None:
    hidden = client.execute(
        "const panel=document.querySelector(arguments[0]);if(!panel)return false;"
        "panel.hidden=true;return panel.hidden===true;",
        [SELECTORS["diagnostics"]],
    )
    if hidden is not True:
        raise HarnessError("shipped page did not hide its bounded diagnostic controls")


def start_or_observe_clear_dvd(client: WebDriver) -> bool:
    control = client.execute(
        "const n=document.querySelector(arguments[0]);"
        "return n?{state:n.dataset.state||'',enabled:n.disabled===false}:null;",
        [SELECTORS["dvd_playback"]],
    )
    if (
        not isinstance(control, dict)
        or not isinstance(control.get("state"), str)
        or type(control.get("enabled")) is not bool
    ):
        raise HarnessError("shipped page does not expose a valid clear-DVD playback control")
    if control["state"] in DVD_USER_ACTIVATABLE_STATES and control["enabled"]:
        client.click(SELECTORS["dvd_playback"])
        return True
    return False


def wait_to_start_or_observe_clear_dvd(
    client: WebDriver,
    baseline_log: str,
    *,
    timeout: float = DVD_START_ACTION_TIMEOUT_SECONDS,
) -> bool:
    """Wait through autoplay setup, clicking once if playback needs a gesture."""
    clicked = False

    def started_or_observed() -> bool:
        nonlocal clicked
        delta = log_delta(baseline_log, page_log(client))
        if any(
            f" {marker} " in delta
            for marker in (DVD_PLAYBACK_READY_MARKER, BLURAY_PLAYBACK_READY_MARKER)
        ):
            return True
        control = client.execute(
            "const n=document.querySelector(arguments[0]);"
            "return n?{state:n.dataset.state||'',enabled:n.disabled===false}:null;",
            [SELECTORS["dvd_playback"]],
        )
        if (
            not isinstance(control, dict)
            or not isinstance(control.get("state"), str)
            or type(control.get("enabled")) is not bool
        ):
            raise HarnessError(
                "shipped page does not expose a valid clear-DVD playback control"
            )
        if control["state"] in DVD_ACTIVE_STATES:
            return True
        if (
            control["state"] in DVD_USER_ACTIVATABLE_STATES
            and control["enabled"]
        ):
            client.click(SELECTORS["dvd_playback"])
            clicked = True
            return True
        return False

    wait_for_page(
        client,
        "clear-disc playback start or resumable autoplay",
        started_or_observed,
        timeout=timeout,
        baseline_log=baseline_log,
    )
    return clicked


def redact_secret(value: str, secret: str) -> str:
    return value.replace(secret, "[REDACTED]") if secret else value


def browser_console_text(value: Any, pair_code: str) -> tuple[str, bool]:
    if not isinstance(value, list):
        raise HarnessError("WebDriver returned malformed browser console entries")
    truncated = len(value) > MAX_BROWSER_CONSOLE_ENTRIES
    lines = []
    for entry in value[:MAX_BROWSER_CONSOLE_ENTRIES]:
        if not isinstance(entry, dict) or not isinstance(entry.get("message"), str):
            continue
        record: dict[str, Any] = {}
        for name, limit in (
            ("level", 64),
            ("source", 64),
            ("message", MAX_BROWSER_CONSOLE_MESSAGE_CHARACTERS),
        ):
            field = entry.get(name)
            if not isinstance(field, str):
                continue
            field = redact_secret(field, pair_code)
            if len(field) > limit:
                field = field[:limit]
                truncated = True
            record[name] = field
        timestamp = entry.get("timestamp")
        if (
            isinstance(timestamp, (int, float))
            and not isinstance(timestamp, bool)
            and math.isfinite(timestamp)
        ):
            record["timestamp"] = timestamp
        lines.append(json.dumps(record, ensure_ascii=True, separators=(",", ":")))
    encoded = (("\n".join(lines) + "\n") if lines else "").encode("ascii")
    text, size_truncated = bounded_text(encoded)
    return text, truncated or size_truncated


def _bounded_bluray_seek_console_number(value: Any, name: str) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
        or value < 0
        or value > 24 * 60 * 60
    ):
        raise HarnessError(f"Blu-ray seek console field {name!r} is invalid")
    return float(value)


def bluray_seek_console_diagnostics(value: Any, pair_code: str) -> dict[str, Any]:
    """Retain only bounded scalar retry/completion evidence from browser logs."""
    if not isinstance(value, list):
        raise HarnessError("WebDriver returned malformed browser console entries")
    retries: list[dict[str, Any]] = []
    completions: list[dict[str, Any]] = []
    truncated = len(value) > MAX_BROWSER_CONSOLE_ENTRIES
    for entry in value[:MAX_BROWSER_CONSOLE_ENTRIES]:
        if not isinstance(entry, dict) or not isinstance(entry.get("message"), str):
            continue
        message = redact_secret(entry["message"], pair_code)
        if len(message) > MAX_BROWSER_CONSOLE_MESSAGE_CHARACTERS:
            message = message[:MAX_BROWSER_CONSOLE_MESSAGE_CHARACTERS]
            truncated = True
        marker = next(
            (
                candidate
                for candidate in (
                    BLURAY_SEEK_RETRY_CONSOLE_MARKER,
                    BLURAY_SEEK_COMPLETE_CONSOLE_MARKER,
                )
                if candidate in message
            ),
            None,
        )
        if marker is None:
            continue
        try:
            record = json.loads(message.split(marker, 1)[1])
        except json.JSONDecodeError as error:
            raise HarnessError("Blu-ray seek console diagnostic is malformed") from error
        if marker == BLURAY_SEEK_RETRY_CONSOLE_MARKER:
            expected = {
                "targetSeconds",
                "failedSeekSeconds",
                "nextSeekSeconds",
                "attempt",
                "decoderError",
            }
            if (
                not isinstance(record, dict)
                or set(record) != expected
                or type(record.get("attempt")) is not int
                or record["attempt"] < 2
                or record["attempt"] > BLURAY_MAX_RECOVERED_VIDEO_ERRORS_PER_SEEK + 1
                or not isinstance(record.get("decoderError"), str)
                or not record["decoderError"]
                or len(record["decoderError"]) > 240
                or any(character in record["decoderError"] for character in "\r\n\t")
            ):
                raise HarnessError("Blu-ray seek retry console diagnostic is invalid")
            target = _bounded_bluray_seek_console_number(
                record["targetSeconds"], "targetSeconds"
            )
            failed = _bounded_bluray_seek_console_number(
                record["failedSeekSeconds"], "failedSeekSeconds"
            )
            next_seek = _bounded_bluray_seek_console_number(
                record["nextSeekSeconds"], "nextSeekSeconds"
            )
            if not next_seek < failed < target:
                raise HarnessError("Blu-ray seek retry did not move backward")
            retries.append(
                {
                    "target_seconds": target,
                    "failed_seek_seconds": failed,
                    "next_seek_seconds": next_seek,
                    "attempt": record["attempt"],
                    "decoder_error": record["decoderError"],
                }
            )
            continue

        expected = {
            "targetSeconds",
            "requestedSeekSeconds",
            "actualStartSeconds",
            "attempts",
            "videoFramesDiscarded",
            "audioFramesDiscarded",
        }
        if (
            not isinstance(record, dict)
            or set(record) != expected
            or type(record.get("attempts")) is not int
            or record["attempts"] < 1
            or record["attempts"] > BLURAY_MAX_RECOVERED_VIDEO_ERRORS_PER_SEEK + 1
            or type(record.get("videoFramesDiscarded")) is not int
            or record["videoFramesDiscarded"] < 0
            or record["videoFramesDiscarded"] > 1024
            or type(record.get("audioFramesDiscarded")) is not int
            or record["audioFramesDiscarded"] < 0
            or record["audioFramesDiscarded"] > 1024
        ):
            raise HarnessError("Blu-ray seek completion console diagnostic is invalid")
        target = _bounded_bluray_seek_console_number(
            record["targetSeconds"], "targetSeconds"
        )
        requested = _bounded_bluray_seek_console_number(
            record["requestedSeekSeconds"], "requestedSeekSeconds"
        )
        actual = _bounded_bluray_seek_console_number(
            record["actualStartSeconds"], "actualStartSeconds"
        )
        if requested >= target or actual > target:
            raise HarnessError("Blu-ray seek completion preroll is invalid")
        completions.append(
            {
                "target_seconds": target,
                "requested_seek_seconds": requested,
                "actual_start_seconds": actual,
                "attempts": record["attempts"],
                "video_frames_discarded": record["videoFramesDiscarded"],
                "audio_frames_discarded": record["audioFramesDiscarded"],
            }
        )
    return {
        "status": "captured",
        "entries_examined": min(len(value), MAX_BROWSER_CONSOLE_ENTRIES),
        "truncated": truncated,
        "retry_count": len(retries),
        "completion_count": len(completions),
        "retries": retries,
        "completions": completions,
        "retained_media_payload_bytes": 0,
    }


def capture_bluray_seek_console_diagnostics(
    client: WebDriver, pair_code: str
) -> dict[str, Any]:
    try:
        value = client.browser_console()
    except (AttributeError, HarnessError):
        return {
            "status": "unavailable",
            "entries_examined": 0,
            "truncated": False,
            "retry_count": 0,
            "completion_count": 0,
            "retries": [],
            "completions": [],
            "retained_media_payload_bytes": 0,
        }
    return bluray_seek_console_diagnostics(value, pair_code)


def log_delta(baseline: str, current: str) -> str:
    return current[len(baseline) :] if current.startswith(baseline) else current


def wait_for_page(
    client: WebDriver,
    description: str,
    predicate: Callable[[], bool],
    *,
    timeout: float,
    baseline_log: str,
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        delta = log_delta(baseline_log, page_log(client))
        marker = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None)
        if marker:
            raise HarnessError(f"browser reported {marker!r} while waiting for {description}")
        time.sleep(0.2)
    raise HarnessError(f"timed out waiting for {description}")


def wait_for_admission(
    client: WebDriver,
    pair_code: str,
    *,
    trusted_home_auto: bool,
    baseline_log: str,
) -> None:
    if trusted_home_auto:
        wait_for_page(
            client,
            "trusted-home admission and drive discovery",
            lambda: client.execute(
                "const p=document.querySelector(arguments[0]),"
                "d=document.querySelector(arguments[1]);"
                "return !!p && p.hidden === true && !!d && !d.hidden;",
                [SELECTORS["pairing"], SELECTORS["drive"]],
            )
            is True,
            timeout=20,
            baseline_log=baseline_log,
        )
        return

    client.clear(SELECTORS["pair_code"])
    client.send_keys(SELECTORS["pair_code"], pair_code)
    client.click(SELECTORS["pair_form"])
    wait_for_page(
        client,
        "pairing and drive discovery",
        lambda: client.execute(
            "const n=document.querySelector(arguments[0]); return !!n && !n.hidden;",
            [SELECTORS["drive"]],
        )
        is True,
        timeout=20,
        baseline_log=baseline_log,
    )
    client.execute(
        "const n=document.querySelector(arguments[0]); if (n) n.value='';",
        [SELECTORS["pair_code"]],
    )


def sector_bridge_details(value: str) -> dict[str, int]:
    marker = f" {SECTOR_BRIDGE_LOG_MARKER} "
    for line in reversed(value.splitlines()):
        if marker not in line:
            continue
        try:
            details = json.loads(line.split(marker, 1)[1])
        except json.JSONDecodeError as error:
            raise HarnessError("sector bridge success log is malformed") from error
        expected = {"byteLength": 2048, "logicalBlockSize": 2048}
        if not isinstance(details, dict) or any(details.get(key) != wanted for key, wanted in expected.items()):
            raise HarnessError("sector bridge success log has invalid read bounds")
        last_lba = details.get("lastLba")
        profile = details.get("currentProfile")
        if (
            not isinstance(last_lba, int)
            or isinstance(last_lba, bool)
            or last_lba < 0
            or last_lba > 0xFFFFFFFE
            or not isinstance(profile, int)
            or isinstance(profile, bool)
            or profile < 0
            or profile > 0xFFFF
        ):
            raise HarnessError("sector bridge success log has invalid capacity/profile metadata")
        return {
            "byte_length": 2048,
            "logical_block_size": 2048,
            "last_lba": last_lba,
            "current_profile": profile,
        }
    raise HarnessError("sector bridge success log marker is missing")


def _dvd_playback_markers(
    value: str, *, allow_restarts: bool = False
) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for line in value.splitlines():
        for marker in (DVD_PLAYBACK_READY_MARKER, DVD_PLAYBACK_COMPLETE_MARKER):
            token = f" {marker} "
            if token not in line:
                continue
            try:
                details = json.loads(line.split(token, 1)[1])
            except json.JSONDecodeError as error:
                raise HarnessError(f"{marker.lower()} log is malformed") from error
            if (
                not isinstance(details, dict)
                or set(details) != {"kind", "title"}
                or details.get("kind") != "clear-dvd"
                or type(details.get("title")) is not int
                or details["title"] != 1
            ):
                raise HarnessError(f"{marker.lower()} log has invalid playback metadata")
            if marker in found:
                if marker == DVD_PLAYBACK_READY_MARKER and allow_restarts:
                    if DVD_PLAYBACK_COMPLETE_MARKER in found:
                        raise HarnessError("DVD playback restarted after its completion marker")
                    continue
                raise HarnessError(f"{marker.lower()} log marker is duplicated")
            if marker == DVD_PLAYBACK_COMPLETE_MARKER and DVD_PLAYBACK_READY_MARKER not in found:
                raise HarnessError("DVD playback completed before its ready marker")
            found[marker] = details
    return found


def dvd_playback_details(value: str, *, allow_restarts: bool = False) -> dict[str, Any]:
    found = _dvd_playback_markers(value, allow_restarts=allow_restarts)
    if DVD_PLAYBACK_READY_MARKER not in found:
        raise HarnessError("DVD playback ready marker is missing")
    if DVD_PLAYBACK_COMPLETE_MARKER not in found:
        raise HarnessError("DVD playback completion marker is missing")
    return {"kind": "clear-dvd", "title": 1, "ready": True, "complete": True}


def dvd_sample_details(value: str) -> dict[str, Any]:
    found = _dvd_playback_markers(value)
    if DVD_PLAYBACK_READY_MARKER not in found:
        raise HarnessError("DVD playback ready marker is missing")
    if DVD_PLAYBACK_COMPLETE_MARKER in found:
        raise HarnessError("DVD playback reached completion during the fixed sample")
    return {
        "kind": "clear-dvd",
        "title": 1,
        "ready": True,
        "complete": False,
        "sample_seconds": DVD_SAMPLE_SECONDS,
    }


def _reject_dvd_playback_during_bluray(value: str) -> None:
    for marker in (DVD_PLAYBACK_READY_MARKER, DVD_TITLE_OPEN_MARKER):
        if f" {marker} " in value:
            raise HarnessError(
                f"Blu-ray classification unexpectedly reported {marker}"
            )


def bluray_classification_details(value: str) -> dict[str, Any]:
    _reject_dvd_playback_during_bluray(value)
    token = f" {BLURAY_CLASSIFIED_MARKER} "
    matches = [line.split(token, 1)[1] for line in value.splitlines() if token in line]
    if not matches:
        raise HarnessError("Blu-ray classification log marker is missing")
    if len(matches) != 1:
        raise HarnessError("Blu-ray classification log marker is duplicated")
    try:
        result = json.loads(matches[0])
    except json.JSONDecodeError as error:
        raise HarnessError("Blu-ray classification log is malformed") from error

    expected = {
        "clear",
        "cataloged",
        "protectedOrUnsupported",
        "titleCount",
        "mainTitle",
    }
    if (
        not isinstance(result, dict)
        or set(result) != expected
        or type(result.get("clear")) is not bool
        or type(result.get("cataloged")) is not bool
        or type(result.get("protectedOrUnsupported")) is not bool
        or type(result.get("titleCount")) is not int
        or type(result.get("mainTitle")) is not int
        or result["clear"] is result["protectedOrUnsupported"]
        or (
            result["cataloged"]
            and (
                not result["clear"]
                or result["titleCount"] < 1
                or result["titleCount"] > 9999
                or result["mainTitle"] < -1
                or result["mainTitle"] >= result["titleCount"]
            )
        )
        or (
            not result["cataloged"]
            and (result["titleCount"] != -1 or result["mainTitle"] != -1)
        )
    ):
        raise HarnessError("Blu-ray classification log has invalid bounded metadata")

    protected = result["protectedOrUnsupported"]
    if protected and result["cataloged"]:
        raise HarnessError("protected Blu-ray classification exposed a title catalog")
    return {
        "kind": "bluray",
        "outcome": (
            "protected-or-unsupported" if protected else "clear-playback-unavailable"
        ),
        "clear": result["clear"],
        "cataloged": result["cataloged"],
        "protected_or_unsupported": protected,
        "title_count": result["titleCount"],
        "main_title": result["mainTitle"],
    }


def require_clear_bluray_classification(
    classification: dict[str, Any], *, required: bool
) -> None:
    if type(required) is not bool:
        raise HarnessError("clear Blu-ray expectation must be boolean")
    if not required:
        return
    if (
        not isinstance(classification, dict)
        or classification.get("kind") != "bluray"
        or classification.get("clear") is not True
        or classification.get("protected_or_unsupported") is not False
    ):
        raise HarnessError(
            "expected a clear Blu-ray, but classification was protected or unsupported"
        )


def bluray_sample_classification_details(value: str) -> dict[str, Any]:
    """Parse only classification lines so the playback marker cannot look DVD-like."""
    token = f" {BLURAY_CLASSIFIED_MARKER} "
    lines = [line for line in value.splitlines() if token in line]
    classification = bluray_classification_details("\n".join(lines))
    if (
        classification["clear"] is not True
        or classification["cataloged"] is not True
        or classification["protected_or_unsupported"] is not False
        or classification["title_count"] < 1
        or classification["main_title"] < 0
    ):
        raise HarnessError("clear Blu-ray sample requires one cataloged clear title")
    return classification


def _reject_dvd_only_markers_during_bluray_playback(
    value: str, *, allow_bluray_completion: bool = False
) -> None:
    if type(allow_bluray_completion) is not bool:
        raise HarnessError("Blu-ray completion-marker policy is invalid")
    bluray_ready_token = f" {BLURAY_PLAYBACK_READY_MARKER} "
    for line in value.splitlines():
        if f" {DVD_TITLE_OPEN_MARKER} " in line:
            raise HarnessError("Blu-ray playback unexpectedly reported DVD TITLE OPEN")
        if f" {DVD_PLAYBACK_COMPLETE_MARKER} " in line:
            if not allow_bluray_completion:
                raise HarnessError("Blu-ray playback unexpectedly reported PLAYBACK COMPLETE")
            try:
                completion = json.loads(
                    line.split(f" {DVD_PLAYBACK_COMPLETE_MARKER} ", 1)[1]
                )
            except json.JSONDecodeError as error:
                raise HarnessError("Blu-ray playback completion marker is malformed") from error
            if (
                not isinstance(completion, dict)
                or set(completion) != {"kind", "title"}
                or completion.get("kind") != "clear-bluray"
                or type(completion.get("title")) is not int
                or completion["title"] < 1
                or completion["title"] > 9999
            ):
                raise HarnessError("Blu-ray playback completion marker has invalid metadata")
        if (
            f" {DVD_PLAYBACK_READY_MARKER} " in line
            and bluray_ready_token not in line
        ):
            raise HarnessError("Blu-ray playback unexpectedly reported DVD PLAYBACK READY")


def bluray_playback_ready_details(
    value: str,
    *,
    required_decoder_backend: str | None = None,
    allow_bluray_completion: bool = False,
) -> dict[str, Any]:
    if (
        required_decoder_backend is not None
        and required_decoder_backend not in BLURAY_DECODER_BACKENDS
    ):
        raise HarnessError("required Blu-ray decoder backend is invalid")
    _reject_dvd_only_markers_during_bluray_playback(
        value, allow_bluray_completion=allow_bluray_completion
    )
    token = f" {BLURAY_PLAYBACK_READY_MARKER} "
    matches = [line.split(token, 1)[1] for line in value.splitlines() if token in line]
    if not matches:
        raise HarnessError("Blu-ray playback ready marker is missing")
    if len(matches) != 1:
        raise HarnessError("Blu-ray playback ready marker is duplicated")
    return _bluray_playback_ready_payload_details(
        matches[0], required_decoder_backend=required_decoder_backend
    )


def bluray_playback_completion_details(
    value: str, *, expected_ready: dict[str, Any]
) -> dict[str, Any]:
    """Require one codec-stable ready event followed by one clear-BD completion."""
    if not isinstance(expected_ready, dict):
        raise HarnessError("expected Blu-ray playback readiness metadata is invalid")
    try:
        expected_payload = json.dumps(expected_ready)
    except (TypeError, ValueError) as error:
        raise HarnessError(
            "expected Blu-ray playback readiness metadata is invalid"
        ) from error
    expected = _bluray_playback_ready_payload_details(expected_payload)
    ready = bluray_playback_ready_details(
        value,
        required_decoder_backend=expected["decoderBackend"],
        allow_bluray_completion=True,
    )
    if ready != expected:
        raise HarnessError("Blu-ray playback readiness metadata changed")

    ready_token = f" {BLURAY_PLAYBACK_READY_MARKER} "
    completion_token = f" {DVD_PLAYBACK_COMPLETE_MARKER} "
    events: list[str] = []
    completions: list[dict[str, Any]] = []
    for line in value.splitlines():
        if ready_token in line:
            events.append("ready")
        if completion_token in line:
            try:
                completion = json.loads(line.split(completion_token, 1)[1])
            except json.JSONDecodeError as error:
                raise HarnessError(
                    "Blu-ray playback completion marker is malformed"
                ) from error
            completions.append(completion)
            events.append("complete")
    if events != ["ready", "complete"] or len(completions) != 1:
        raise HarnessError(
            "Blu-ray playback lifecycle must contain one ready marker followed by one completion marker"
        )
    completion = completions[0]
    if completion.get("title") != expected["title"]:
        raise HarnessError("Blu-ray playback completion title changed")
    return {
        "kind": "clear-bluray",
        "title": expected["title"],
        "decoder_backend": expected["decoderBackend"],
        "ready": True,
        "complete": True,
    }


def _bluray_playback_ready_payload_details(
    value: str,
    *,
    required_decoder_backend: str | None = None,
) -> dict[str, Any]:
    try:
        result = json.loads(value)
    except json.JSONDecodeError as error:
        raise HarnessError("Blu-ray playback ready marker is malformed") from error
    if (
        not isinstance(result, dict)
        or set(result) != {"kind", "title", "decoderBackend"}
        or result.get("kind") != "clear-bluray"
        or type(result.get("title")) is not int
        or result["title"] < 1
        or result["title"] > 9999
        or result.get("decoderBackend") not in BLURAY_DECODER_BACKENDS
    ):
        raise HarnessError("Blu-ray playback ready marker has invalid metadata")
    if (
        required_decoder_backend is not None
        and result["decoderBackend"] != required_decoder_backend
    ):
        raise HarnessError(
            f"Blu-ray playback did not use required {required_decoder_backend} backend"
        )
    return result


def bluray_multi_seek_ready_epoch_details(
    value: str,
    *,
    expected_ready: dict[str, Any],
    expected_seek_count: int,
) -> dict[str, Any]:
    """Require one stable ready marker initially and after every multi-seek."""
    if (
        type(expected_seek_count) is not int
        or expected_seek_count < 1
        or expected_seek_count > len(BLURAY_MULTI_SEEK_FRACTIONS)
    ):
        raise HarnessError("Blu-ray multi-seek readiness count is invalid")
    if not isinstance(expected_ready, dict):
        raise HarnessError("expected Blu-ray playback readiness metadata is invalid")
    try:
        expected_payload = json.dumps(expected_ready)
    except (TypeError, ValueError) as error:
        raise HarnessError(
            "expected Blu-ray playback readiness metadata is invalid"
        ) from error
    expected = _bluray_playback_ready_payload_details(expected_payload)

    _reject_dvd_only_markers_during_bluray_playback(value)
    ready_token = f" {BLURAY_PLAYBACK_READY_MARKER} "
    seek_token = f" {PLAYBACK_SEEK_REQUEST_MARKER} "
    event_kinds: list[str] = []
    readies: list[dict[str, Any]] = []
    for line in value.splitlines():
        has_ready = ready_token in line
        has_seek = seek_token in line
        if has_ready and has_seek:
            raise HarnessError("Blu-ray multi-seek readiness event is ambiguous")
        if has_ready:
            ready = _bluray_playback_ready_payload_details(
                line.split(ready_token, 1)[1],
                required_decoder_backend=expected["decoderBackend"],
            )
            if ready != expected:
                raise HarnessError("Blu-ray playback readiness metadata changed")
            event_kinds.append("ready")
            readies.append(ready)
        elif has_seek:
            event_kinds.append("seek")

    expected_events = ["ready"]
    for _ in range(expected_seek_count):
        expected_events.extend(("seek", "ready"))
    if event_kinds != expected_events:
        raise HarnessError(
            "Blu-ray multi-seek readiness epochs are invalid; expected one initial "
            "ready marker and one ready marker after each seek"
        )
    return {
        "initial_ready_count": 1,
        "successful_seek_count": expected_seek_count,
        "ready_epoch_count": len(readies),
        "one_ready_per_epoch": True,
        "metadata_stable": True,
        "title": expected["title"],
        "decoder_backend": expected["decoderBackend"],
    }


def _bounded_snapshot_integers(
    value: Any,
    names: tuple[str, ...] | dict[str, int],
    description: str,
) -> dict[str, int]:
    expected = set(names)
    if not isinstance(value, dict) or set(value) != expected:
        raise HarnessError(f"Blu-ray debug {description} shape is invalid")
    result: dict[str, int] = {}
    for name in expected:
        maximum = names[name] if isinstance(names, dict) else MAX_SAFE_BROWSER_INTEGER
        candidate = value.get(name)
        if type(candidate) is not int or candidate < 0 or candidate > maximum:
            raise HarnessError(f"Blu-ray debug {description} value {name!r} is invalid")
        result[name] = candidate
    return result


def _equivalent_bluray_rate(
    left_numerator: Any,
    left_denominator: Any,
    right_numerator: Any,
    right_denominator: Any,
) -> bool:
    values = (
        left_numerator,
        left_denominator,
        right_numerator,
        right_denominator,
    )
    return all(type(value) is int and 1 <= value <= 0x7FFFFFFF for value in values) and (
        left_numerator * right_denominator
        == right_numerator * left_denominator
    )


def is_conventional_bluray_video_mode(
    raster_width: Any,
    raster_height: Any,
    scan_mode: Any,
    frame_rate_numerator: Any,
    frame_rate_denominator: Any,
) -> bool:
    values = (raster_width, raster_height, frame_rate_numerator, frame_rate_denominator)
    if (
        any(type(value) is not int or value < 1 or value > 0x7FFFFFFF for value in values)
        or not isinstance(scan_mode, str)
        or scan_mode not in {"progressive", "interlaced"}
    ):
        return False
    return any(
        width == raster_width
        and height == raster_height
        and expected_scan == scan_mode
        and _equivalent_bluray_rate(
            numerator,
            denominator,
            frame_rate_numerator,
            frame_rate_denominator,
        )
        for width, height, expected_scan, numerator, denominator
        in BLURAY_CONVENTIONAL_VIDEO_MODES
    )


def is_ultra_hd_bluray_video_mode(
    raster_width: Any,
    raster_height: Any,
    scan_mode: Any,
    frame_rate_numerator: Any,
    frame_rate_denominator: Any,
) -> bool:
    values = (raster_width, raster_height, frame_rate_numerator, frame_rate_denominator)
    if (
        any(type(value) is not int or value < 1 or value > 0x7FFFFFFF for value in values)
        or not isinstance(scan_mode, str)
        or scan_mode != "progressive"
    ):
        return False
    return any(
        width == raster_width
        and height == raster_height
        and expected_scan == scan_mode
        and _equivalent_bluray_rate(
            numerator,
            denominator,
            frame_rate_numerator,
            frame_rate_denominator,
        )
        for width, height, expected_scan, numerator, denominator
        in BLURAY_ULTRA_HD_VIDEO_MODES
    )


def is_supported_bluray_video_mode(
    video_codec: Any,
    raster_width: Any,
    raster_height: Any,
    scan_mode: Any,
    frame_rate_numerator: Any,
    frame_rate_denominator: Any,
) -> bool:
    if video_codec == "h264":
        return is_conventional_bluray_video_mode(
            raster_width,
            raster_height,
            scan_mode,
            frame_rate_numerator,
            frame_rate_denominator,
        )
    if video_codec == "hevc":
        return is_ultra_hd_bluray_video_mode(
            raster_width,
            raster_height,
            scan_mode,
            frame_rate_numerator,
            frame_rate_denominator,
        )
    return False


def is_conventional_bluray_display_aspect(
    raster_width: Any,
    raster_height: Any,
    numerator: Any,
    denominator: Any,
) -> bool:
    values = (raster_width, raster_height, numerator, denominator)
    if any(
        type(value) is not int or value < 1 or value > 0x7FFFFFFF
        for value in values
    ):
        return False
    raster = (raster_width, raster_height)
    if raster not in {
        (width, height) for width, height, *_ in BLURAY_CONVENTIONAL_VIDEO_MODES
    }:
        return False
    expected = ((4, 3), (16, 9)) if raster in {
        (720, 480),
        (720, 576),
    } else ((16, 9),)
    return any(
        _equivalent_bluray_rate(
            expected_numerator,
            expected_denominator,
            numerator,
            denominator,
        )
        for expected_numerator, expected_denominator in expected
    )


def is_supported_bluray_display_aspect(
    video_codec: Any,
    raster_width: Any,
    raster_height: Any,
    numerator: Any,
    denominator: Any,
) -> bool:
    if video_codec == "h264":
        return is_conventional_bluray_display_aspect(
            raster_width, raster_height, numerator, denominator
        )
    return (
        video_codec == "hevc"
        and (raster_width, raster_height) in {(1920, 1080), (3840, 2160)}
        and _equivalent_bluray_rate(16, 9, numerator, denominator)
    )


def require_physical_bluray_canary_stream(snapshot: dict[str, Any]) -> None:
    stream = snapshot.get("stream") if isinstance(snapshot, dict) else None
    if not isinstance(stream, dict) or any(
        stream.get(name) != expected
        for name, expected in BLURAY_PHYSICAL_CANARY_STREAM.items()
    ):
        raise HarnessError(
            "Blu-ray debug stream metadata does not match the physical 1080p24 canary"
        )


def require_qualified_bluray_stream(snapshot: dict[str, Any]) -> None:
    """Admit either the unchanged AVC canary or the strict UHD Main 10 profile."""
    stream = snapshot.get("stream") if isinstance(snapshot, dict) else None
    if not isinstance(stream, dict):
        raise HarnessError("Blu-ray debug stream metadata is missing")
    if stream.get("videoCodec") == "h264":
        require_physical_bluray_canary_stream(snapshot)
        return
    if stream.get("videoCodec") != "hevc" or any(
        stream.get(name) != expected
        for name, expected in BLURAY_ULTRA_HD_HEVC_QUALIFICATION_STREAM.items()
    ):
        raise HarnessError(
            "Blu-ray debug stream metadata does not match the UHD Main 10 qualification profile"
        )
    if stream.get("dynamicRangeType") not in {0, 1}:
        raise HarnessError(
            "Blu-ray debug stream metadata does not match the UHD Main 10 qualification profile"
        )
    if not is_ultra_hd_bluray_video_mode(
        stream.get("codedWidth"),
        stream.get("codedHeight"),
        stream.get("scanMode"),
        stream.get("frameRateNumerator"),
        stream.get("frameRateDenominator"),
    ):
        raise HarnessError(
            "Blu-ray debug stream metadata does not match the UHD Main 10 qualification profile"
        )


def parse_bluray_debug_snapshot(value: str) -> dict[str, Any]:
    """Parse the aggregate-only overlay contract; never retain media payload."""
    if not isinstance(value, str) or not value:
        raise HarnessError("Blu-ray debug snapshot is missing")
    if len(value) > MAX_BLURAY_DEBUG_SNAPSHOT_CHARACTERS:
        raise HarnessError("Blu-ray debug snapshot exceeded its fixed size limit")
    try:
        result = json.loads(value)
    except json.JSONDecodeError as error:
        raise HarnessError("Blu-ray debug snapshot is malformed") from error
    if (
        not isinstance(result, dict)
        or set(result) != {"version", "stream", "states", "counters", "gauges", "peaks"}
        or result.get("version") != 1
        or type(result.get("version")) is not int
    ):
        raise HarnessError("Blu-ray debug snapshot envelope is invalid")

    stream = result.get("stream")
    if not isinstance(stream, dict) or set(stream) != BLURAY_STREAM_FIELDS:
        raise HarnessError("Blu-ray debug stream metadata shape is invalid")
    exact_stream = {
        "kind": "clear-bluray",
        "container": "bluray-m2ts",
        "audioCodec": "ac3",
        "audioDecoderBackend": "ffmpeg-wasm",
        "audioSampleRate": 48000,
        "audioOutputFormat": "f32-planar",
    }
    video_codec = stream.get("videoCodec")
    decoder_backend = stream.get("decoderBackend")
    if (
        video_codec not in BLURAY_CODEC_DECODER_BACKENDS
        or decoder_backend not in BLURAY_CODEC_DECODER_BACKENDS[video_codec]
        or any(stream.get(name) != expected for name, expected in exact_stream.items())
    ):
        raise HarnessError("Blu-ray debug stream metadata is outside the supported pipeline")
    if (
        type(stream.get("profileSpace")) is not int
        or stream["profileSpace"] < 0
        or stream["profileSpace"] > 3
        or type(stream.get("tierFlag")) is not int
        or stream["tierFlag"] < 0
        or stream["tierFlag"] > 1
        or type(stream.get("profileIDC")) is not int
        or stream["profileIDC"] < 1
        or stream["profileIDC"] > 255
        or type(stream.get("compatibilityByte")) is not int
        or stream["compatibilityByte"] < 0
        or stream["compatibilityByte"] > 255
        or type(stream.get("compatibilityFlags")) is not int
        or stream["compatibilityFlags"] < 0
        or stream["compatibilityFlags"] > 0xFFFFFFFF
        or not isinstance(stream.get("constraintIndicatorFlags"), str)
        or re.fullmatch(r"[0-9A-F]{12}", stream["constraintIndicatorFlags"]) is None
        or type(stream.get("levelIDC")) is not int
        or stream["levelIDC"] < 1
        or stream["levelIDC"] > 255
        or type(stream.get("dynamicRangeType")) is not int
        or stream["dynamicRangeType"] < 0
        or stream["dynamicRangeType"] > 2
        or type(stream.get("colorSpace")) is not int
        or stream["colorSpace"] < 0
        or stream["colorSpace"] > 2
        or type(stream.get("crFlag")) is not bool
        or type(stream.get("hdrPlusFlag")) is not bool
    ):
        raise HarnessError("Blu-ray video codec profile metadata is invalid")
    if video_codec == "h264":
        if (
            stream["profileSpace"] != 0
            or stream["tierFlag"] != 0
            or stream["compatibilityFlags"] != stream["compatibilityByte"]
            or stream["constraintIndicatorFlags"] != "000000000000"
            or stream.get("pixelFormat") != "yuv420p"
            or stream.get("bitDepth") != 8
            or stream["dynamicRangeType"] != 0
            or stream["crFlag"]
            or stream["hdrPlusFlag"]
        ):
            raise HarnessError("Blu-ray H.264 profile metadata is invalid")
    elif (
        stream["profileSpace"] != 0
        or stream["tierFlag"] != 1
        or stream["profileIDC"] != 2
        or stream["compatibilityByte"] != 0
        or stream["compatibilityFlags"] != 4
        or stream["constraintIndicatorFlags"] != "900000000000"
        or stream["levelIDC"] != 153
        or stream.get("pixelFormat") != "yuv420p10le"
        or stream.get("bitDepth") != 10
        or stream["dynamicRangeType"] == 2
    ):
        raise HarnessError("Blu-ray HEVC Main 10 profile metadata is invalid")
    display_aspect_ratio = stream.get("displayAspectRatio")
    if (
        not isinstance(display_aspect_ratio, dict)
        or set(display_aspect_ratio) != {"numerator", "denominator"}
        or not is_supported_bluray_display_aspect(
            video_codec,
            stream.get("codedWidth"),
            stream.get("codedHeight"),
            display_aspect_ratio.get("numerator"),
            display_aspect_ratio.get("denominator"),
        )
    ):
        raise HarnessError("Blu-ray display aspect ratio is not conventional BDMV")
    if stream.get("fieldOrder") not in BLURAY_FIELD_ORDERS:
        raise HarnessError("Blu-ray field-order diagnostic is invalid")
    if not is_supported_bluray_video_mode(
        video_codec,
        stream.get("codedWidth"),
        stream.get("codedHeight"),
        stream.get("scanMode"),
        stream.get("frameRateNumerator"),
        stream.get("frameRateDenominator"),
    ):
        raise HarnessError("Blu-ray video mode is not a supported two-dimensional BDMV mode")
    for numerator_name, denominator_name in (
        ("avgFrameRateNumerator", "avgFrameRateDenominator"),
        ("realFrameRateNumerator", "realFrameRateDenominator"),
    ):
        equivalent_frame_rate = _equivalent_bluray_rate(
            stream.get("frameRateNumerator"),
            stream.get("frameRateDenominator"),
            stream.get(numerator_name),
            stream.get(denominator_name),
        )
        equivalent_interlaced_field_rate = (
            stream.get("scanMode") == "interlaced"
            and _equivalent_bluray_rate(
                stream["frameRateNumerator"] * 2,
                stream["frameRateDenominator"],
                stream.get(numerator_name),
                stream.get(denominator_name),
            )
        )
        if not equivalent_frame_rate and not equivalent_interlaced_field_rate:
            raise HarnessError("Blu-ray frame-rate metadata is inconsistent")
    audio_layouts = (
        (1, "mono", 0x4),
        (2, "stereo", 0x3),
        (6, "5.1(side)", 0x60F),
        (6, "5.1(back)", 0x3F),
    )
    if (
        type(stream.get("audioChannels")) is not int
        or not isinstance(stream.get("audioChannelLayout"), str)
        or type(stream.get("audioChannelLayoutMask")) is not int
        or (
            stream["audioChannels"],
            stream.get("audioChannelLayout"),
            stream.get("audioChannelLayoutMask"),
        )
        not in audio_layouts
    ):
        raise HarnessError("Blu-ray AC-3 channel layout is invalid")

    states = result.get("states")
    if (
        not isinstance(states, dict)
        or set(states)
        != {
            "transport",
            "app",
            "playback",
            "pipelineStage",
            "decoder",
            "decoderConfigSupported",
            "decoderCanaryPassed",
            "audioContext",
        }
        or states.get("transport")
        not in {"idle", "connecting", "ready", "stopping", "closed", "failed"}
        or states.get("app")
        not in {"idle", "acquiring", "dvd-playback", "bluray-playback"}
        or states.get("playback")
        not in {"stopped", "preparing", "decoding", "playing", "failed"}
        or states.get("pipelineStage")
        not in {
            "idle",
            "acquiring",
            "classify-bluray",
            "load-player",
            "open-title",
            "demux-decode",
            "complete",
            "failed",
        }
        or states.get("decoder")
        not in {"unconfigured", "configured", "closed", "failed"}
        or type(states.get("decoderConfigSupported")) is not bool
        or type(states.get("decoderCanaryPassed")) is not bool
        or states.get("audioContext")
        not in {"unavailable", "suspended", "running", "closed"}
    ):
        raise HarnessError("Blu-ray debug state-machine metadata is invalid")

    counters = _bounded_snapshot_integers(
        result.get("counters"), BLURAY_COUNTER_NAMES, "counters"
    )
    gauges = _bounded_snapshot_integers(
        result.get("gauges"), BLURAY_GAUGE_LIMITS, "gauges"
    )
    peaks = _bounded_snapshot_integers(
        result.get("peaks"), BLURAY_GAUGE_LIMITS, "peaks"
    )
    if any(peaks[name] < gauges[name] for name in BLURAY_GAUGE_LIMITS):
        raise HarnessError("Blu-ray debug peak is below its current gauge")
    return {
        "version": 1,
        "stream": dict(stream),
        "states": dict(states),
        "counters": counters,
        "gauges": gauges,
        "peaks": peaks,
    }


def enable_debug_overlay(client: WebDriver) -> None:
    value = client.execute(
        "/* bluray-debug-overlay-enable-v1 */"
        "const n=document.querySelector(arguments[0]);if(!n)return null;"
        "if(n.hidden)document.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'F3',code:'F3',bubbles:true,cancelable:true,repeat:false}));"
        "return {hidden:n.hidden===true,ariaHidden:n.getAttribute('aria-hidden')||''};",
        [SELECTORS["debug_overlay"]],
    )
    if value != {"hidden": False, "ariaHidden": "false"}:
        raise HarnessError("shipped page did not expose the F3 debug overlay")


def bluray_debug_snapshot(client: WebDriver, *, allow_empty: bool = False) -> dict[str, Any] | None:
    value = client.execute(
        "/* bluray-debug-snapshot-v1 */"
        "const n=document.querySelector(arguments[0]);return n?"
        "{hidden:n.hidden===true,ariaHidden:n.getAttribute('aria-hidden')||'',"
        "snapshot:n.dataset.snapshot||''}:null;",
        [SELECTORS["debug_overlay"]],
    )
    if (
        not isinstance(value, dict)
        or set(value) != {"hidden", "ariaHidden", "snapshot"}
        or type(value.get("hidden")) is not bool
        or not isinstance(value.get("ariaHidden"), str)
        or not isinstance(value.get("snapshot"), str)
        or len(value["snapshot"]) > MAX_BLURAY_DEBUG_SNAPSHOT_CHARACTERS
    ):
        raise HarnessError("Blu-ray debug overlay evidence is malformed")
    if value["hidden"] or value["ariaHidden"] != "false":
        raise HarnessError("Blu-ray debug overlay is not visible")
    if not value["snapshot"] and allow_empty:
        return None
    return parse_bluray_debug_snapshot(value["snapshot"])


def require_bluray_playing_snapshot(snapshot: dict[str, Any]) -> None:
    states = snapshot["states"]
    if (
        states["transport"] != "ready"
        or states["app"] not in {"dvd-playback", "bluray-playback"}
        or states["playback"] != "playing"
        or states["pipelineStage"] != "demux-decode"
        or states["decoder"] != "configured"
        or states["decoderConfigSupported"] is not True
        or states["decoderCanaryPassed"] is not True
        or states["audioContext"] != "running"
    ):
        raise HarnessError("Blu-ray playback state machine is not ready")


def _require_bluray_errors(
    snapshot: dict[str, Any], *, allowed_video_decode_errors: int = 0
) -> None:
    if (
        type(allowed_video_decode_errors) is not int
        or allowed_video_decode_errors < 0
        or allowed_video_decode_errors > MAX_SAFE_BROWSER_INTEGER
    ):
        raise HarnessError("allowed Blu-ray video decode error count is invalid")
    counters = snapshot["counters"]
    if counters["videoDecodeErrors"] != allowed_video_decode_errors:
        raise HarnessError(
            "Blu-ray sample reported unexpected videoDecodeErrors "
            f"(expected={allowed_video_decode_errors}, "
            f"actual={counters['videoDecodeErrors']})"
        )
    for name in (
        "videoPTSRegressions",
        "audioDecodeErrors",
        "audioUnderruns",
        "transportErrors",
    ):
        if counters[name] != 0:
            raise HarnessError(f"Blu-ray sample reported nonzero {name}")


def _require_zero_bluray_errors(snapshot: dict[str, Any]) -> None:
    _require_bluray_errors(snapshot)


def bluray_multiseek_targets(duration_ms: int) -> tuple[int, ...]:
    if (
        type(duration_ms) is not int
        or duration_ms < BLURAY_MULTI_SEEK_MINIMUM_DURATION_MS
        or duration_ms > 24 * 60 * 60 * 1000
    ):
        raise HarnessError("Blu-ray is too short for bounded multi-seek qualification")
    targets = tuple(
        duration_ms * numerator // denominator
        for numerator, denominator in BLURAY_MULTI_SEEK_FRACTIONS
    )
    if (
        len(set(targets)) != len(targets)
        or any(target < DVD_CONTROL_MARGIN_MS for target in targets)
        or any(duration_ms - target < DVD_CONTROL_MARGIN_MS for target in targets)
        or not (targets[0] < targets[1] and targets[2] < targets[1])
    ):
        raise HarnessError("Blu-ray duration produced unsafe multi-seek targets")
    return targets


def validate_bluray_seek_progress(
    before: dict[str, Any],
    after: dict[str, Any],
    *,
    expected_decoder_backend: str,
) -> dict[str, Any]:
    """Validate one recovered seek using aggregate telemetry only."""
    if expected_decoder_backend not in BLURAY_DECODER_BACKENDS:
        raise HarnessError("required Blu-ray decoder backend is invalid")
    if before["stream"] != after["stream"]:
        raise HarnessError("Blu-ray stream metadata changed across multi-seek recovery")
    if after["stream"]["decoderBackend"] != expected_decoder_backend:
        raise HarnessError("Blu-ray decoder backend changed across multi-seek recovery")
    if any(
        after["peaks"][name] < before["peaks"][name]
        for name in BLURAY_GAUGE_LIMITS
    ):
        raise HarnessError("Blu-ray queue or heap peak regressed across multi-seek recovery")
    if any(
        after["counters"][name] < before["counters"][name]
        for name in BLURAY_COUNTER_NAMES
    ):
        raise HarnessError("Blu-ray counters regressed across multi-seek recovery")
    require_bluray_playing_snapshot(after)
    for name in (
        "videoPTSRegressions",
        "audioDecodeErrors",
        "audioUnderruns",
        "transportErrors",
    ):
        if after["counters"][name] != 0:
            raise HarnessError(f"Blu-ray multi-seek reported nonzero {name}")

    before_counters = before["counters"]
    after_counters = after["counters"]
    delta = {
        name: after_counters[name] - before_counters[name]
        for name in BLURAY_COUNTER_NAMES
    }
    if (
        delta["videoChunksSubmitted"] < 1
        or delta["videoFramesDecoded"] < 1
        or delta["videoFramesRendered"] < 1
        or delta["dataInBytes"] < 1
    ):
        raise HarnessError("Blu-ray playback did not make progress after its seek")
    if delta["videoDecodeErrors"] > BLURAY_MAX_RECOVERED_VIDEO_ERRORS_PER_SEEK:
        raise HarnessError("Blu-ray seek exceeded its recovered decoder-error bound")
    return {
        "decoder_backend": expected_decoder_backend,
        "video_chunks_submitted": delta["videoChunksSubmitted"],
        "video_frames_decoded": delta["videoFramesDecoded"],
        "video_frames_rendered": delta["videoFramesRendered"],
        "recovered_video_decode_errors": delta["videoDecodeErrors"],
        "data_in_bytes": delta["dataInBytes"],
        "retained_media_payload_bytes": after["gauges"][
            "retainedMediaPayloadBytes"
        ],
    }


def bluray_playback_dom_snapshot(client: WebDriver) -> dict[str, Any]:
    value = client.execute(
        "/* bluray-playback-dom-v1 */"
        "const player=document.querySelector(arguments[0]),"
        "button=document.querySelector(arguments[1]),"
        "stop=document.querySelector(arguments[2]),"
        "state=document.querySelector(arguments[3]),"
        "warning=document.querySelector(arguments[4]),"
        "video=document.querySelector('#video'),"
        "title=document.querySelector(arguments[5]);"
        "if(!player||!button||!stop||!state||!warning||!video||!title)return null;"
        "const style=getComputedStyle(warning),"
        "pixel=video.width>0&&video.height>0?Array.from(video.getContext('2d')."
        "getImageData(Math.floor(video.width/2),Math.floor(video.height/2),1,1).data):[];"
        "return {discKind:player.dataset.discKind||'',"
        "blurayState:player.dataset.blurayState||'',"
        "mediaState:player.dataset.mediaState||'',"
        "protectionState:player.dataset.protectionState||'',"
        "playbackButtonState:button.dataset.state||'',"
        "stopDisabled:stop.disabled===true,playbackState:state.textContent||'',"
        "warningAriaHidden:warning.getAttribute('aria-hidden')||'',"
        "warningInert:warning.inert===true,"
        "warningVisible:warning.getAttribute('aria-hidden')==='false'&&!warning.inert&&"
        "style.visibility==='visible'&&style.display!=='none'&&Number(style.opacity)>0,"
        "canvasWidth:video.width,canvasHeight:video.height,pixel,"
        "titleCount:title.options.length,titleValue:Number(title.value)};",
        [
            SELECTORS["player"],
            SELECTORS["dvd_playback"],
            SELECTORS["dvd_stop"],
            SELECTORS["playback_state"],
            SELECTORS["protected_warning"],
            SELECTORS["dvd_title"],
        ],
    )
    expected = {
        "discKind",
        "blurayState",
        "mediaState",
        "protectionState",
        "playbackButtonState",
        "stopDisabled",
        "playbackState",
        "warningAriaHidden",
        "warningInert",
        "warningVisible",
        "canvasWidth",
        "canvasHeight",
        "pixel",
        "titleCount",
        "titleValue",
    }
    string_fields = {
        "discKind",
        "blurayState",
        "mediaState",
        "protectionState",
        "playbackButtonState",
        "playbackState",
        "warningAriaHidden",
    }
    integer_fields = {"canvasWidth", "canvasHeight", "titleCount", "titleValue"}
    if (
        not isinstance(value, dict)
        or set(value) != expected
        or any(
            not isinstance(value.get(name), str) or len(value[name]) > 128
            for name in string_fields
        )
        or any(type(value.get(name)) is not bool for name in ("stopDisabled", "warningInert", "warningVisible"))
        or any(type(value.get(name)) is not int for name in integer_fields)
        or not isinstance(value.get("pixel"), list)
        or len(value["pixel"]) not in {0, 4}
        or any(type(channel) is not int or channel < 0 or channel > 255 for channel in value["pixel"])
    ):
        raise HarnessError("Blu-ray playback DOM evidence is malformed")
    return value


def require_bluray_playing_dom(
    snapshot: dict[str, Any],
    classification: dict[str, Any],
    ready: dict[str, Any],
    stream: dict[str, Any],
) -> dict[str, Any]:
    if (
        not isinstance(stream, dict)
        or stream.get("decoderBackend") != ready.get("decoderBackend")
        or type(stream.get("codedWidth")) is not int
        or type(stream.get("codedHeight")) is not int
        or snapshot["discKind"] != "bluray"
        or snapshot["blurayState"] != "playing"
        or snapshot["mediaState"] != "loaded"
        or snapshot["protectionState"] != "inactive"
        or snapshot["playbackButtonState"] != "playing"
        or snapshot["stopDisabled"] is not False
        or snapshot["playbackState"] != "Playing clear Blu-ray"
        or snapshot["warningAriaHidden"] != "true"
        or snapshot["warningInert"] is not True
        or snapshot["warningVisible"] is not False
        or snapshot["canvasWidth"] != stream["codedWidth"]
        or snapshot["canvasHeight"] != stream["codedHeight"]
        or len(snapshot["pixel"]) != 4
        or snapshot["pixel"][3] != 255
        or snapshot["titleCount"] != classification["title_count"]
        or snapshot["titleValue"] != ready["title"]
    ):
        raise HarnessError("Blu-ray playback DOM does not show clear-disc output")
    return {
        "disc_kind": snapshot["discKind"],
        "bluray_state": snapshot["blurayState"],
        "media_state": snapshot["mediaState"],
        "playback_button_state": snapshot["playbackButtonState"],
        "playback_state": snapshot["playbackState"],
        "protected_alert_visible": snapshot["warningVisible"],
        "canvas": {
            "width": snapshot["canvasWidth"],
            "height": snapshot["canvasHeight"],
            "sample_rgba": snapshot["pixel"],
        },
        "title_count": snapshot["titleCount"],
        "title": snapshot["titleValue"],
    }


def require_bluray_completed_dom(
    snapshot: dict[str, Any],
    classification: dict[str, Any],
    ready: dict[str, Any],
    stream: dict[str, Any],
) -> dict[str, Any]:
    if (
        not isinstance(stream, dict)
        or stream.get("decoderBackend") != ready.get("decoderBackend")
        or snapshot["discKind"] != "bluray"
        or snapshot["blurayState"] != "playing"
        or snapshot["mediaState"] != "loaded"
        or snapshot["protectionState"] != "inactive"
        or snapshot["playbackButtonState"] != "passed"
        or snapshot["stopDisabled"] is not True
        or snapshot["playbackState"] != "Playback complete"
        or snapshot["warningAriaHidden"] != "true"
        or snapshot["warningInert"] is not True
        or snapshot["warningVisible"] is not False
        or snapshot["canvasWidth"] != stream.get("codedWidth")
        or snapshot["canvasHeight"] != stream.get("codedHeight")
        or len(snapshot["pixel"]) != 4
        or snapshot["pixel"][3] != 255
        or snapshot["titleCount"] != classification["title_count"]
        or snapshot["titleValue"] != ready["title"]
    ):
        raise HarnessError("Blu-ray playback DOM does not show orderly completion")
    return {
        "disc_kind": snapshot["discKind"],
        "playback_button_state": snapshot["playbackButtonState"],
        "playback_state": snapshot["playbackState"],
        "protected_alert_visible": snapshot["warningVisible"],
        "canvas": {
            "width": snapshot["canvasWidth"],
            "height": snapshot["canvasHeight"],
            "sample_rgba": snapshot["pixel"],
        },
        "title_count": snapshot["titleCount"],
        "title": snapshot["titleValue"],
    }


def bluray_sample_rendered_frame_bounds(stream: dict[str, Any]) -> tuple[int, int]:
    """Keep the AVC canary bound exact while scaling the six UHD cadences."""
    if not isinstance(stream, dict) or stream.get("videoCodec") == "h264":
        return BLURAY_MIN_RENDERED_FRAMES, BLURAY_MAX_RENDERED_FRAMES
    if stream.get("videoCodec") != "hevc":
        raise HarnessError("Blu-ray sample video codec is invalid")
    numerator = stream.get("frameRateNumerator")
    denominator = stream.get("frameRateDenominator")
    if not is_ultra_hd_bluray_video_mode(
        stream.get("codedWidth"),
        stream.get("codedHeight"),
        stream.get("scanMode"),
        numerator,
        denominator,
    ):
        raise HarnessError("Blu-ray sample video mode is invalid")
    nominal_frames = BLURAY_SAMPLE_SECONDS * numerator / denominator
    return (
        max(BLURAY_MIN_RENDERED_FRAMES, math.floor(nominal_frames * 5 / 6)),
        max(BLURAY_MAX_RENDERED_FRAMES, math.ceil(nominal_frames * 5 / 4)),
    )


def validate_bluray_sample_delta(
    initial: dict[str, Any], sampled: dict[str, Any]
) -> dict[str, Any]:
    if sampled["stream"] != initial["stream"]:
        raise HarnessError("Blu-ray stream metadata changed during the fixed sample")
    if any(sampled["peaks"][name] < initial["peaks"][name] for name in BLURAY_GAUGE_LIMITS):
        raise HarnessError("Blu-ray queue or heap peak regressed during the fixed sample")
    require_bluray_playing_snapshot(initial)
    require_bluray_playing_snapshot(sampled)
    _require_zero_bluray_errors(initial)
    _require_zero_bluray_errors(sampled)
    before = initial["counters"]
    after = sampled["counters"]
    if any(after[name] < before[name] for name in BLURAY_COUNTER_NAMES):
        raise HarnessError("Blu-ray counters regressed during the fixed sample")
    delta = {name: after[name] - before[name] for name in BLURAY_COUNTER_NAMES}
    minimum_rendered_frames, maximum_rendered_frames = (
        bluray_sample_rendered_frame_bounds(sampled["stream"])
    )
    if not minimum_rendered_frames <= delta["videoFramesRendered"] <= maximum_rendered_frames:
        raise HarnessError("Blu-ray rendered-frame cadence is outside the fixed-sample bounds")
    minimum_video_pipeline_delta = max(
        1,
        delta["videoFramesRendered"]
        - BLURAY_MAX_VIDEO_FRAMES_PENDING
        - BLURAY_MAX_MAIN_VIDEO_QUEUE,
    )
    if (
        delta["videoPacketsDemuxed"] < minimum_video_pipeline_delta
        or delta["videoChunksSubmitted"] < minimum_video_pipeline_delta
        or delta["videoFramesDecoded"] < minimum_video_pipeline_delta
        or delta["videoFramesWorkerDropped"] != 0
        or delta["videoFramesMainDropped"] > 8
    ):
        raise HarnessError("Blu-ray video pipeline did not sustain bounded output")
    for name in ("audioFramesDecoded", "audioFramesScheduled", "audioFramesEnded"):
        if delta[name] < 1:
            raise HarnessError(f"Blu-ray PCM pipeline did not advance {name}")
    for name in ("audioSamplesScheduled", "audioSamplesEnded"):
        if not BLURAY_MIN_PCM_SAMPLES <= delta[name] <= BLURAY_MAX_PCM_SAMPLES:
            raise HarnessError(f"Blu-ray PCM sample count {name} is outside bounds")
    # Worker decode totals and main-thread Web Audio totals arrive on separate
    # message turns. A live snapshot may therefore show the Worker behind by
    # at most the 32 credited audio frames even though each delivered PCM frame
    # was necessarily decoded first. Stop telemetry below requires the exact
    # inequalities after both sides have quiesced.
    decoded_frame_lag = max(
        0, after["audioFramesScheduled"] - after["audioFramesDecoded"]
    )
    decoded_sample_lag = max(
        0, after["audioSamplesScheduled"] - after["audioSamplesDecoded"]
    )
    maximum_scalar_samples_per_frame = 16_384 * sampled["stream"]["audioChannels"]
    if (
        delta["audioSamplesDecoded"] < 1
        or decoded_frame_lag > BLURAY_MAX_AUDIO_FRAMES_PENDING
        or decoded_sample_lag > decoded_frame_lag * maximum_scalar_samples_per_frame
        or after["audioFramesScheduled"] < after["audioFramesEnded"]
        or after["audioSamplesScheduled"] < after["audioSamplesEnded"]
    ):
        raise HarnessError(
            "Blu-ray PCM ownership counters are inconsistent "
            f"(frames={after['audioFramesDecoded']}/"
            f"{after['audioFramesScheduled']}/{after['audioFramesEnded']}, "
            f"samples={after['audioSamplesDecoded']}/"
            f"{after['audioSamplesScheduled']}/{after['audioSamplesEnded']})"
        )
    if (
        delta["scsiExecSent"] < 1
        or delta["scsiExecSent"] > 8192
        or abs(delta["scsiExecSent"] - delta["scsiResultsReceived"]) > 1
        or delta["dataInBytes"] < 1
        or delta["dataInBytes"] > BLURAY_MAX_SAMPLE_DATA_IN_BYTES
        or delta["wsBytesReceived"] < 1
        or delta["wsBytesReceived"] < delta["dataInBytes"]
        or delta["wsBytesReceived"] > BLURAY_MAX_SAMPLE_WS_RECEIVED_BYTES
        or delta["wsBytesSent"] < 1
        or delta["wsBytesSent"] > BLURAY_MAX_SAMPLE_WS_SENT_BYTES
    ):
        raise HarnessError("Blu-ray sample transport counters are outside bounds")
    peaks = sampled["peaks"]
    if (
        peaks["videoDecodeQueueSize"] < 1
        or peaks["videoEncodedBytesQueued"] < 1
        or peaks["audioFramesPending"] < 1
        or peaks["audioBufferedMilliseconds"] < 1
        or peaks["wasmHeapBytes"] < 16 * 1024 * 1024
    ):
        raise HarnessError("Blu-ray queue or WASM heap peaks were not observed")
    return {
        "video_frames_rendered": delta["videoFramesRendered"],
        "video_frames_decoded": delta["videoFramesDecoded"],
        "video_frames_dropped": delta["videoFramesMainDropped"],
        "audio_frames_scheduled": delta["audioFramesScheduled"],
        "audio_frames_ended": delta["audioFramesEnded"],
        "audio_samples_scheduled": delta["audioSamplesScheduled"],
        "audio_samples_ended": delta["audioSamplesEnded"],
        "audio_worker_snapshot_lag_frames": decoded_frame_lag,
        "scsi_commands_sent": delta["scsiExecSent"],
        "scsi_results_received": delta["scsiResultsReceived"],
        "data_in_bytes": delta["dataInBytes"],
        "websocket_received_bytes": delta["wsBytesReceived"],
        "queue_peaks": dict(peaks),
    }


def validate_bluray_post_control_snapshot(
    sampled: dict[str, Any],
    post_control: dict[str, Any],
    *,
    seek_performed: bool,
) -> dict[str, Any]:
    """Require the selected decoder and all stream metadata to survive controls."""
    if type(seek_performed) is not bool:
        raise HarnessError("Blu-ray playback-control evidence is invalid")
    changed_stream_fields = {
        name
        for name in BLURAY_STREAM_FIELDS
        if post_control["stream"][name] != sampled["stream"][name]
    }
    if changed_stream_fields:
        raise HarnessError(
            "Blu-ray stream metadata changed across playback controls; "
            "the decoder backend must remain stable"
        )
    if any(
        post_control["peaks"][name] < sampled["peaks"][name]
        for name in BLURAY_GAUGE_LIMITS
    ):
        raise HarnessError("Blu-ray queue or heap peak regressed during control checks")
    if any(
        post_control["counters"][name] < sampled["counters"][name]
        for name in BLURAY_COUNTER_NAMES
    ):
        raise HarnessError("Blu-ray counters regressed during control checks")
    require_bluray_playing_snapshot(post_control)
    _require_zero_bluray_errors(post_control)
    return {
        "decoder_backend": post_control["stream"]["decoderBackend"],
        "decoder_backend_transition": {
            "occurred": False,
            "reason": "none",
            "from": sampled["stream"]["decoderBackend"],
            "to": post_control["stream"]["decoderBackend"],
        },
    }


def validate_bluray_terminal_snapshot(
    sampled: dict[str, Any],
    terminal: dict[str, Any],
    *,
    allowed_video_decode_errors: int = 0,
    allow_hidden_preroll_frames: bool = False,
) -> dict[str, Any]:
    if type(allow_hidden_preroll_frames) is not bool:
        raise HarnessError("Blu-ray hidden-preroll terminal policy is invalid")
    if terminal["stream"] != sampled["stream"]:
        raise HarnessError("Blu-ray stream metadata was not retained through Stop")
    if any(terminal["peaks"][name] < sampled["peaks"][name] for name in BLURAY_GAUGE_LIMITS):
        raise HarnessError("Blu-ray queue or heap peak regressed during Stop")
    _require_bluray_errors(
        terminal, allowed_video_decode_errors=allowed_video_decode_errors
    )
    states = terminal["states"]
    if (
        states["transport"] not in {"idle", "closed"}
        or states["app"] != "idle"
        or states["playback"] != "stopped"
        or states["pipelineStage"] != "idle"
        or states["decoder"] != "closed"
        or states["decoderConfigSupported"] is not True
        or states["decoderCanaryPassed"] is not True
        or states["audioContext"] not in {"running", "suspended", "closed"}
    ):
        raise HarnessError("Blu-ray state machine did not stop cleanly")
    if any(terminal["counters"][name] < sampled["counters"][name] for name in BLURAY_COUNTER_NAMES):
        raise HarnessError("Blu-ray counters regressed during Stop")
    for name, current in terminal["gauges"].items():
        if name != "wasmHeapBytes" and current != 0:
            raise HarnessError(f"Blu-ray Stop retained nonzero gauge {name}")
    counters = terminal["counters"]
    hidden_preroll_frames = (
        counters["videoFramesDecoded"]
        - counters["videoFramesTransferred"]
        - counters["videoFramesWorkerDropped"]
    )
    decoded_ownership_valid = (
        hidden_preroll_frames == 0
        if not allow_hidden_preroll_frames
        else 0
        <= hidden_preroll_frames
        <= len(BLURAY_MULTI_SEEK_FRACTIONS) * 1024
    )
    ownership = {
        "decoded_equals_transferred_plus_worker_dropped": (
            hidden_preroll_frames == 0
        ),
        "decoded_equals_transferred_plus_worker_dropped_plus_hidden_preroll": (
            counters["videoFramesDecoded"]
            == counters["videoFramesTransferred"]
            + counters["videoFramesWorkerDropped"]
            + hidden_preroll_frames
        ),
        "transferred_equals_received": (
            counters["videoFramesTransferred"] == counters["videoFramesReceived"]
        ),
        "received_equals_rendered_plus_main_dropped": (
            counters["videoFramesReceived"]
            == counters["videoFramesRendered"] + counters["videoFramesMainDropped"]
        ),
        "received_equals_closed": (
            counters["videoFramesReceived"] == counters["videoFramesClosed"]
        ),
    }
    required_ownership = dict(ownership)
    if allow_hidden_preroll_frames:
        required_ownership.pop("decoded_equals_transferred_plus_worker_dropped")
    if not decoded_ownership_valid or not all(required_ownership.values()):
        raise HarnessError("Blu-ray VideoFrame ownership equations failed after Stop")
    if (
        counters["videoPacketsDemuxed"] < counters["videoChunksSubmitted"]
        or counters["videoChunksSubmitted"] < counters["videoFramesDecoded"]
        or counters["audioFramesDecoded"] < counters["audioFramesScheduled"]
        or counters["audioFramesScheduled"] < counters["audioFramesEnded"]
        or counters["audioSamplesDecoded"] < counters["audioSamplesScheduled"]
        or counters["audioSamplesScheduled"] < counters["audioSamplesEnded"]
        or counters["audioFramesEnded"] < 1
        or counters["audioSamplesEnded"] < 1
        or counters["scsiResultsReceived"] > counters["scsiExecSent"]
        or counters["scsiExecSent"] - counters["scsiResultsReceived"] > 1
    ):
        raise HarnessError("Blu-ray terminal pipeline counters are inconsistent")
    return {
        "decoder_backend": terminal["stream"]["decoderBackend"],
        "states": dict(states),
        "ownership": ownership,
        "hidden_preroll_frames": hidden_preroll_frames,
        "gauges": dict(terminal["gauges"]),
        "recovered_video_decode_errors": terminal["counters"][
            "videoDecodeErrors"
        ],
        "retained_media_payload_bytes": terminal["gauges"]["retainedMediaPayloadBytes"],
    }


def validate_bluray_completed_playback(
    initial: dict[str, Any], terminal: dict[str, Any]
) -> dict[str, Any]:
    """Validate a short natural-EOF run without imposing the 8-second sample quota."""
    require_bluray_playing_snapshot(initial)
    require_qualified_bluray_stream(initial)
    terminal_details = validate_bluray_terminal_snapshot(initial, terminal)
    require_qualified_bluray_stream(terminal)
    counters = terminal["counters"]
    required_progress = (
        "videoPacketsDemuxed",
        "videoChunksSubmitted",
        "videoFramesDecoded",
        "videoFramesTransferred",
        "videoFramesReceived",
        "videoFramesRendered",
        "videoFramesClosed",
        "audioFramesDecoded",
        "audioFramesScheduled",
        "audioFramesEnded",
        "audioSamplesDecoded",
        "audioSamplesScheduled",
        "audioSamplesEnded",
        "scsiExecSent",
        "scsiResultsReceived",
        "wsBytesSent",
        "wsBytesReceived",
        "dataInBytes",
    )
    if any(counters[name] < 1 for name in required_progress):
        raise HarnessError(
            "Blu-ray natural completion did not produce meaningful video, audio, and transport progress"
        )
    peaks = terminal["peaks"]
    if (
        peaks["videoDecodeQueueSize"] < 1
        or peaks["videoEncodedBytesQueued"] < 1
        or peaks["audioFramesPending"] < 1
        or peaks["audioBufferedMilliseconds"] < 1
        or peaks["wasmHeapBytes"] < 16 * 1024 * 1024
    ):
        raise HarnessError("Blu-ray natural completion did not retain bounded pipeline peaks")
    return {
        **terminal_details,
        "video_frames_decoded": counters["videoFramesDecoded"],
        "video_frames_rendered": counters["videoFramesRendered"],
        "audio_frames_ended": counters["audioFramesEnded"],
        "audio_samples_ended": counters["audioSamplesEnded"],
        "scsi_commands_sent": counters["scsiExecSent"],
        "scsi_results_received": counters["scsiResultsReceived"],
        "data_in_bytes": counters["dataInBytes"],
    }


def bluray_dom_snapshot(client: WebDriver) -> dict[str, Any]:
    value = client.execute(
        "/* bluray-classification-dom-v1 */"
        "const player=document.querySelector(arguments[0]),"
        "button=document.querySelector(arguments[1]),"
        "state=document.querySelector(arguments[2]),"
        "warning=document.querySelector(arguments[3]),"
        "copy=document.querySelector(arguments[4]);"
        "if(!player||!button||!state||!warning||!copy)return null;"
        "const style=getComputedStyle(warning),text=copy.textContent||'';"
        "return {discKind:player.dataset.discKind||'',"
        "blurayState:player.dataset.blurayState||'',"
        "mediaState:player.dataset.mediaState||'',"
        "protectionState:player.dataset.protectionState||'',"
        "playbackButtonState:button.dataset.state||'',"
        "playbackState:state.textContent||'',"
        "warningAriaHidden:warning.getAttribute('aria-hidden')||'',"
        "warningInert:warning.inert===true,warningRole:warning.getAttribute('role')||'',"
        "warningVisible:warning.getAttribute('aria-hidden')==='false'&&!warning.inert&&"
        "style.visibility==='visible'&&style.display!=='none'&&Number(style.opacity)>0,"
        "humorousCopy:text.includes('This disc uses copy protection (CSS or AACS)')&&"
        "text.includes('LASERWEB does not decrypt or bypass copy protection')};",
        [
            SELECTORS["player"],
            SELECTORS["dvd_playback"],
            SELECTORS["playback_state"],
            SELECTORS["protected_warning"],
            SELECTORS["protected_copy"],
        ],
    )
    expected = {
        "discKind",
        "blurayState",
        "mediaState",
        "protectionState",
        "playbackButtonState",
        "playbackState",
        "warningAriaHidden",
        "warningInert",
        "warningRole",
        "warningVisible",
        "humorousCopy",
    }
    string_fields = expected - {"warningInert", "warningVisible", "humorousCopy"}
    if (
        not isinstance(value, dict)
        or set(value) != expected
        or any(
            not isinstance(value.get(name), str) or len(value[name]) > 128
            for name in string_fields
        )
        or any(
            type(value.get(name)) is not bool
            for name in ("warningInert", "warningVisible", "humorousCopy")
        )
    ):
        raise HarnessError("Blu-ray classification DOM evidence is malformed")
    return value


def start_or_observe_bluray_classification(
    client: WebDriver, baseline_log: str
) -> bool:
    if f" {BLURAY_CLASSIFIED_MARKER} " in log_delta(
        baseline_log, page_log(client)
    ):
        return False
    control = client.execute(
        "const n=document.querySelector(arguments[0]);"
        "return n?{state:n.dataset.state||'',enabled:n.disabled===false}:null;",
        [SELECTORS["dvd_playback"]],
    )
    if (
        not isinstance(control, dict)
        or set(control) != {"state", "enabled"}
        or not isinstance(control.get("state"), str)
        or not control["state"]
        or len(control["state"]) > 32
        or type(control.get("enabled")) is not bool
    ):
        raise HarnessError("shipped page does not expose a valid disc classification control")
    if control == {"state": "idle", "enabled": True}:
        client.click(SELECTORS["dvd_playback"])
        return True
    if control["state"] in ("playing", "trick", "passed"):
        raise HarnessError("disc playback started instead of Blu-ray classification")
    return False


def wait_for_bluray_classification(
    client: WebDriver, baseline_log: str
) -> dict[str, Any]:
    deadline = time.monotonic() + BLURAY_CLASSIFICATION_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        delta = log_delta(baseline_log, page_log(client))
        _reject_dvd_playback_during_bluray(delta)
        if f" {BLURAY_CLASSIFIED_MARKER} " in delta:
            return bluray_classification_details(delta)
        if f" {BLURAY_UNAVAILABLE_MARKER} " in delta:
            raise HarnessError("Blu-ray became unavailable before it was classified")
        marker = next(
            (
                candidate
                for candidate in FATAL_LOG_MARKERS
                if candidate != "playback unavailable" and candidate in delta
            ),
            None,
        )
        if marker:
            raise HarnessError(
                f"browser reported {marker!r} while waiting for Blu-ray classification"
            )
        time.sleep(0.2)
    raise HarnessError("timed out waiting for Blu-ray classification")


def wait_for_bluray_dom_evidence(
    client: WebDriver,
    baseline_log: str,
    classification: dict[str, Any],
) -> dict[str, Any]:
    expected_protected = classification["protected_or_unsupported"]
    expected_bluray_state = classification["outcome"]
    expected_playback_state = (
        "Protected or unsupported disc"
        if expected_protected
        else "Blu-ray playback is not available yet"
    )
    deadline = time.monotonic() + BLURAY_DOM_TIMEOUT_SECONDS
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        delta = log_delta(baseline_log, page_log(client))
        current_classification = bluray_classification_details(delta)
        if current_classification != classification:
            raise HarnessError("Blu-ray classification changed during DOM validation")
        snapshot = bluray_dom_snapshot(client)
        last = snapshot
        if snapshot["discKind"] != "bluray":
            raise HarnessError("Blu-ray classification DOM has the wrong disc kind")
        if snapshot["blurayState"] != expected_bluray_state:
            raise HarnessError("Blu-ray classification DOM has the wrong outcome state")

        common_ready = (
            snapshot["mediaState"] == "error"
            and snapshot["playbackButtonState"] == "failed"
            and snapshot["playbackState"] == expected_playback_state
            and snapshot["warningRole"] == "alertdialog"
            and snapshot["humorousCopy"]
        )
        protected_ready = (
            snapshot["protectionState"] == "active"
            and snapshot["warningAriaHidden"] == "false"
            and not snapshot["warningInert"]
            and snapshot["warningVisible"]
        )
        clear_ready = (
            snapshot["protectionState"] == "inactive"
            and snapshot["warningAriaHidden"] == "true"
            and snapshot["warningInert"]
            and not snapshot["warningVisible"]
        )
        if common_ready and (protected_ready if expected_protected else clear_ready):
            return snapshot
        time.sleep(0.2)
    raise HarnessError(
        "timed out waiting for Blu-ray classification DOM evidence; "
        f"final bounded UI state={json.dumps(last, sort_keys=True)}"
    )


def exercise_sector_bridge(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, int]]:
    client.navigate(origin)
    reveal_diagnostics(client)
    baseline = "" if trusted_home_auto else page_log(client)
    hide_diagnostics(client)
    page_facts = client.execute(
        "return {origin:location.origin,secureContext:self.isSecureContext === true,"
        "isolated:self.crossOriginIsolated === true,worker:typeof Worker === 'function',"
        "webSocket:typeof WebSocket === 'function',"
        "sharedArrayBuffer:typeof SharedArrayBuffer === 'function'};"
    )
    required = ("secureContext", "isolated", "worker", "webSocket", "sharedArrayBuffer")
    if not isinstance(page_facts, dict) or any(page_facts.get(key) is not True for key in required):
        raise HarnessError(f"browser secure/isolated prerequisites are missing: {page_facts}")
    if canonical_origin(str(page_facts.get("origin", ""))) != canonical_origin(origin):
        raise HarnessError("browser origin differs from the requested exact origin")

    wait_for_admission(
        client,
        pair_code,
        trusted_home_auto=trusted_home_auto,
        baseline_log=baseline,
    )

    reveal_diagnostics(client)
    bridge_present = client.execute(
        "return document.querySelector(arguments[0]) !== null;", [SELECTORS["sector_bridge"]]
    ) is True
    if not bridge_present:
        raise HarnessError("shipped page does not expose the required sector-bridge smoke control")
    baseline = page_log(client)
    client.click(SELECTORS["sector_bridge"])

    def bridge_ready() -> bool:
        state = client.execute(
            "const n=document.querySelector(arguments[0]); return n ? n.textContent : '';",
            [SELECTORS["drive_state"]],
        )
        log = page_log(client)
        return (
            SECTOR_BRIDGE_STATE_MARKER in str(state).lower()
            and SECTOR_BRIDGE_LOG_MARKER in log_delta(baseline, log)
        )

    wait_for_page(
        client,
        "sector bridge smoke",
        bridge_ready,
        timeout=180,
        baseline_log=baseline,
    )
    return page_facts, sector_bridge_details(log_delta(baseline, page_log(client)))


def prepare_clear_dvd_playback(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], str]:
    client.navigate(origin)
    reveal_diagnostics(client)
    baseline = "" if trusted_home_auto else page_log(client)
    hide_diagnostics(client)
    page_facts = client.execute(
        "const c=document.querySelector('#video');"
        "return {origin:location.origin,secureContext:self.isSecureContext === true,"
        "isolated:self.crossOriginIsolated === true,worker:typeof Worker === 'function',"
        "webSocket:typeof WebSocket === 'function',"
        "sharedArrayBuffer:typeof SharedArrayBuffer === 'function',"
        "audioContext:typeof (self.AudioContext || self.webkitAudioContext) === 'function',"
        "canvas2d:!!c && c.getContext('2d') !== null};"
    )
    required = (
        "secureContext",
        "isolated",
        "worker",
        "webSocket",
        "sharedArrayBuffer",
        "audioContext",
        "canvas2d",
    )
    if not isinstance(page_facts, dict) or any(page_facts.get(key) is not True for key in required):
        raise HarnessError(f"browser playback prerequisites are missing: {page_facts}")
    if canonical_origin(str(page_facts.get("origin", ""))) != canonical_origin(origin):
        raise HarnessError("browser origin differs from the requested exact origin")

    wait_for_admission(
        client,
        pair_code,
        trusted_home_auto=trusted_home_auto,
        baseline_log=baseline,
    )

    playback_present = client.execute(
        "return document.querySelector(arguments[0]) !== null;",
        [SELECTORS["dvd_playback"]],
    ) is True
    if not playback_present:
        raise HarnessError("shipped page does not expose the required clear-DVD playback control")
    return page_facts, baseline


def prepare_clear_bluray_sample(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], str]:
    client.navigate(origin)
    reveal_diagnostics(client)
    baseline = "" if trusted_home_auto else page_log(client)
    hide_diagnostics(client)
    page_facts = client.execute(
        "const c=document.querySelector('#video');"
        "return {origin:location.origin,secureContext:self.isSecureContext === true,"
        "isolated:self.crossOriginIsolated === true,worker:typeof Worker === 'function',"
        "webSocket:typeof WebSocket === 'function',"
        "sharedArrayBuffer:typeof SharedArrayBuffer === 'function',"
        "audioContext:typeof (self.AudioContext || self.webkitAudioContext) === 'function',"
        "canvas2d:!!c && c.getContext('2d') !== null,"
        "videoDecoder:typeof VideoDecoder === 'function',"
        "encodedVideoChunk:typeof EncodedVideoChunk === 'function',"
        "videoFrame:typeof VideoFrame === 'function'};"
    )
    required = (
        "secureContext",
        "isolated",
        "worker",
        "webSocket",
        "sharedArrayBuffer",
        "audioContext",
        "canvas2d",
        "videoDecoder",
        "encodedVideoChunk",
        "videoFrame",
    )
    if not isinstance(page_facts, dict) or any(page_facts.get(key) is not True for key in required):
        raise HarnessError(f"browser Blu-ray prerequisites are missing: {page_facts}")
    if canonical_origin(str(page_facts.get("origin", ""))) != canonical_origin(origin):
        raise HarnessError("browser origin differs from the requested exact origin")

    wait_for_admission(
        client,
        pair_code,
        trusted_home_auto=trusted_home_auto,
        baseline_log=baseline,
    )
    enable_debug_overlay(client)
    playback_present = client.execute(
        "return document.querySelector(arguments[0]) !== null;",
        [SELECTORS["dvd_playback"]],
    ) is True
    if not playback_present:
        raise HarnessError("shipped page does not expose the required clear-disc playback control")
    return page_facts, baseline


def exercise_bluray_classification(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
    expect_clear: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    page_facts, baseline = prepare_clear_dvd_playback(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    started = start_or_observe_bluray_classification(client, baseline)
    classification = wait_for_bluray_classification(client, baseline)
    require_clear_bluray_classification(classification, required=expect_clear)
    dom = wait_for_bluray_dom_evidence(client, baseline, classification)
    final_log = log_delta(baseline, page_log(client))
    if bluray_classification_details(final_log) != classification:
        raise HarnessError("Blu-ray classification changed before evidence capture")
    return page_facts, {
        **classification,
        "clear_required": expect_clear,
        "started_by_harness": started,
        "dom": {
            "disc_kind": dom["discKind"],
            "bluray_state": dom["blurayState"],
            "media_state": dom["mediaState"],
            "playback_button_state": dom["playbackButtonState"],
            "playback_state": dom["playbackState"],
            "protected_alert_visible": dom["warningVisible"],
            "protected_alert_aria_hidden": dom["warningAriaHidden"],
            "protected_alert_inert": dom["warningInert"],
            "protected_alert_role": dom["warningRole"],
            "humorous_copy_present": dom["humorousCopy"],
        },
        "playback_ready_seen": False,
        "dvd_title_open_seen": False,
        "retained_media_payload_bytes": 0,
    }


def dvd_canvas_details(client: WebDriver, expected_state: str) -> dict[str, Any]:
    rendered = client.execute(
        "const b=document.querySelector(arguments[0]),c=document.querySelector('#video');"
        "if(!b||!c||c.width<1||c.height<1)return null;"
        "const p=c.getContext('2d').getImageData(Math.floor(c.width/2),"
        "Math.floor(c.height/2),1,1).data;"
        "return {state:b.dataset.state,width:c.width,height:c.height,pixel:Array.from(p)};",
        [SELECTORS["dvd_playback"]],
    )
    if (
        not isinstance(rendered, dict)
        or rendered.get("state") != expected_state
        or not isinstance(rendered.get("width"), int)
        or isinstance(rendered.get("width"), bool)
        or rendered["width"] < 2
        or rendered["width"] > 720
        or rendered["width"] % 2 != 0
        or not isinstance(rendered.get("height"), int)
        or isinstance(rendered.get("height"), bool)
        or rendered["height"] < 2
        or rendered["height"] > 576
        or rendered["height"] % 2 != 0
        or not isinstance(rendered.get("pixel"), list)
        or len(rendered["pixel"]) != 4
        or any(
            not isinstance(value, int)
            or isinstance(value, bool)
            or value < 0
            or value > 255
            for value in rendered["pixel"]
        )
        or rendered["pixel"][3] != 255
    ):
        raise HarnessError("DVD playback did not retain a valid rendered frame")
    return {
        "width": rendered["width"],
        "height": rendered["height"],
        "sample_rgba": rendered["pixel"],
    }


def dvd_control_snapshot(client: WebDriver) -> dict[str, Any]:
    value = client.execute(
        "/* dvd-control-snapshot-v1 */"
        "const p=document.querySelector(arguments[0]),"
        "b=document.querySelector(arguments[1]),"
        "fastForward=document.querySelector(arguments[2]),"
        "state=document.querySelector(arguments[3]),"
        "scrubber=document.querySelector(arguments[4]),"
        "current=document.querySelector(arguments[5]),"
        "duration=document.querySelector(arguments[6]),"
        "title=document.querySelector(arguments[7]),"
        "previous=document.querySelector(arguments[8]),"
        "next=document.querySelector(arguments[9]),"
        "fullscreen=document.querySelector(arguments[10]),"
        "controls=document.querySelector(arguments[11]);"
        "if(!p||!b||!fastForward||!state||!scrubber||!current||!duration||!title||"
        "!previous||!next||!fullscreen||!controls)return null;"
        "return {playbackButtonState:b.dataset.state||'',"
        "playbackState:state.textContent||'',positionMS:Number(scrubber.value),"
        "durationMS:Number(scrubber.max),currentText:current.textContent||'',"
        "durationText:duration.textContent||'',"
        "fastForwardDisabled:fastForward.disabled===true,"
        "scrubberDisabled:scrubber.disabled===true,titleDisabled:title.disabled===true,"
        "titleCount:title.options.length,titleValue:Number(title.value),"
        "titleText:title.selectedOptions[0]?.textContent||'',"
        "titleVisibility:getComputedStyle(title).visibility,"
        "previousDisabled:previous.disabled===true,nextDisabled:next.disabled===true,"
        "fullscreenDisabled:fullscreen.disabled===true,"
        "fullscreen:document.fullscreenElement===p,"
        "controlsHidden:p.dataset.controlsHidden==='true',"
        "controlsVisibility:getComputedStyle(controls).visibility,"
        "fullscreenFocused:document.activeElement===fullscreen,"
        "autoHideMS:Number(p.dataset.autoHideMs)};",
        [
            SELECTORS["player"],
            SELECTORS["dvd_playback"],
            SELECTORS["dvd_fast_forward"],
            SELECTORS["playback_state"],
            SELECTORS["dvd_scrubber"],
            SELECTORS["dvd_current_time"],
            SELECTORS["dvd_duration"],
            SELECTORS["dvd_title"],
            SELECTORS["dvd_previous_title"],
            SELECTORS["dvd_next_title"],
            SELECTORS["dvd_fullscreen"],
            SELECTORS["dvd_controls"],
        ],
    )
    expected = {
        "playbackButtonState",
        "playbackState",
        "positionMS",
        "durationMS",
        "currentText",
        "durationText",
        "fastForwardDisabled",
        "scrubberDisabled",
        "titleDisabled",
        "titleCount",
        "titleValue",
        "titleText",
        "titleVisibility",
        "previousDisabled",
        "nextDisabled",
        "fullscreenDisabled",
        "fullscreen",
        "controlsHidden",
        "controlsVisibility",
        "fullscreenFocused",
        "autoHideMS",
    }
    integer_fields = ("positionMS", "durationMS", "titleCount", "titleValue", "autoHideMS")
    boolean_fields = (
        "fastForwardDisabled",
        "scrubberDisabled",
        "titleDisabled",
        "previousDisabled",
        "nextDisabled",
        "fullscreenDisabled",
        "fullscreen",
        "controlsHidden",
        "fullscreenFocused",
    )
    string_fields = (
        "playbackButtonState",
        "playbackState",
        "currentText",
        "durationText",
        "titleText",
        "titleVisibility",
        "controlsVisibility",
    )
    if (
        not isinstance(value, dict)
        or set(value) != expected
        or any(type(value.get(name)) is not int for name in integer_fields)
        or any(type(value.get(name)) is not bool for name in boolean_fields)
        or any(not isinstance(value.get(name), str) for name in string_fields)
        or value["durationMS"] < 1
        or value["durationMS"] > 24 * 60 * 60 * 1000
        or value["positionMS"] < 0
        or value["positionMS"] > value["durationMS"]
        or value["titleCount"] < 1
        or value["titleCount"] > 99
        or value["titleValue"] < 1
        or value["titleValue"] > value["titleCount"]
        or value["autoHideMS"] < 100
        or value["autoHideMS"] > 60_000
        or not value["playbackButtonState"]
        or len(value["playbackButtonState"]) > 32
        or not value["playbackState"]
        or len(value["playbackState"]) > 128
        or not value["currentText"]
        or len(value["currentText"]) > 16
        or not value["durationText"]
        or len(value["durationText"]) > 16
        or value["titleVisibility"] not in ("visible", "hidden", "collapse")
        or value["controlsVisibility"] not in ("visible", "hidden", "collapse")
    ):
        raise HarnessError("DVD playback controls are malformed")
    return value


def bounded_playback_control_failure_state(client: WebDriver) -> dict[str, Any]:
    """Capture scalar control/debug evidence without retaining stream or media data."""
    result: dict[str, Any] = {"control": None, "debug": None}
    try:
        control = dvd_control_snapshot(client)
        result["control"] = {
            name: control[name]
            for name in (
                "playbackButtonState",
                "playbackState",
                "positionMS",
                "durationMS",
                "fastForwardDisabled",
                "scrubberDisabled",
                "titleValue",
            )
        }
    except HarnessError:
        pass
    try:
        snapshot = bluray_debug_snapshot(client, allow_empty=True)
        if snapshot is not None:
            result["debug"] = {
                # This allowlisted scalar identifies the active decoder without
                # retaining the stream envelope or any media content.
                "decoderBackend": snapshot["stream"]["decoderBackend"],
                "states": {
                    name: snapshot["states"][name]
                    for name in (
                        "transport",
                        "app",
                        "playback",
                        "pipelineStage",
                        "decoder",
                        "audioContext",
                    )
                },
                "errors": {
                    name: snapshot["counters"][name]
                    for name in (
                        "videoDecodeErrors",
                        "videoPTSRegressions",
                        "audioDecodeErrors",
                        "audioUnderruns",
                        "transportErrors",
                    )
                },
                "gauges": {
                    name: snapshot["gauges"][name]
                    for name in (
                        "videoDecodeQueueSize",
                        "videoFramesPending",
                        "videoFramesOutstanding",
                        "audioFramesPending",
                        "retainedMediaPayloadBytes",
                    )
                },
            }
    except (HarnessError, KeyError):
        pass
    return result


def wait_for_playback_control(
    client: WebDriver,
    description: str,
    predicate: Callable[[], bool],
    *,
    timeout: float,
    baseline_log: str,
) -> None:
    try:
        wait_for_page(
            client,
            description,
            predicate,
            timeout=timeout,
            baseline_log=baseline_log,
        )
    except HarnessError as error:
        evidence = bounded_playback_control_failure_state(client)
        raise HarnessError(
            f"{error}; final bounded control/debug state="
            f"{json.dumps(evidence, sort_keys=True, separators=(',', ':'))}"
        ) from error


def dvd_title_control_details(snapshot: dict[str, Any]) -> dict[str, Any]:
    selected = snapshot["titleValue"]
    count = snapshot["titleCount"]
    if snapshot["titleDisabled"] or snapshot["titleVisibility"] != "visible":
        raise HarnessError("DVD title selector is not visibly enabled")
    if not snapshot["titleText"] or len(snapshot["titleText"]) > 64:
        raise HarnessError("DVD title selector has no visible selected title")
    expected_previous_disabled = selected == 1
    expected_next_disabled = selected == count
    if (
        snapshot["previousDisabled"] is not expected_previous_disabled
        or snapshot["nextDisabled"] is not expected_next_disabled
    ):
        raise HarnessError("DVD title navigation boundary state is inconsistent")
    return {
        "status": "passed",
        "enabled": True,
        "visible": True,
        "selected": selected,
        "count": count,
        "selected_text": snapshot["titleText"],
        "previous_disabled": snapshot["previousDisabled"],
        "next_disabled": snapshot["nextDisabled"],
    }


def _dvd_playing_after_seek(
    snapshot: dict[str, Any],
    target_ms: int,
    normal_playback_state: str = "Playing clear DVD",
) -> bool:
    return (
        snapshot["playbackButtonState"] == "playing"
        and snapshot["playbackState"] == normal_playback_state
        and not snapshot["fastForwardDisabled"]
        and not snapshot["scrubberDisabled"]
        and target_ms - 3_000 <= snapshot["positionMS"] <= target_ms + 7_000
    )


def measure_dvd_two_x_advance(
    client: WebDriver,
    baseline_log: str,
    acknowledged: dict[str, Any],
    media_label: str = "DVD",
) -> dict[str, Any]:
    started: dict[str, Any] = {}

    def media_position_started() -> bool:
        snapshot = dvd_control_snapshot(client)
        if (
            snapshot["playbackButtonState"] == "trick"
            and snapshot["playbackState"] == "Fast-forwarding 2×"
            and not snapshot["fastForwardDisabled"]
            and not snapshot["scrubberDisabled"]
            and snapshot["positionMS"] > acknowledged["positionMS"]
        ):
            started.update(snapshot)
            return True
        return False

    wait_for_playback_control(
        client,
        f"{media_label} 2x media-position warmup",
        media_position_started,
        timeout=DVD_TRICK_ADVANCE_WARMUP_TIMEOUT_SECONDS,
        baseline_log=baseline_log,
    )

    start_wall = time.monotonic()
    deadline = start_wall + DVD_TRICK_ADVANCE_SAMPLE_SECONDS
    finished = dict(started)
    while time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        time.sleep(min(0.2, remaining))
        delta = log_delta(baseline_log, page_log(client))
        marker = next(
            (candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None
        )
        if marker:
            raise HarnessError(
                f"browser reported {marker!r} during {media_label} 2x rate measurement"
            )
        snapshot = dvd_control_snapshot(client)
        if (
            snapshot["playbackButtonState"] != "trick"
            or snapshot["playbackState"] != "Fast-forwarding 2×"
            or snapshot["fastForwardDisabled"]
            or snapshot["scrubberDisabled"]
        ):
            raise HarnessError(f"{media_label} left 2x trick play during its rate measurement")
        finished = snapshot

    elapsed_seconds = time.monotonic() - start_wall
    media_advance_ms = finished["positionMS"] - started["positionMS"]
    minimum_media_advance_ms = math.ceil(
        elapsed_seconds * 1000 * DVD_TRICK_ADVANCE_MINIMUM_MULTIPLIER
    )
    if media_advance_ms < minimum_media_advance_ms:
        raise HarnessError(
            f"{media_label} 2x trick play did not advance media position faster than wall clock "
            f"({media_advance_ms} ms over {elapsed_seconds * 1000:.0f} ms; "
            f"required {minimum_media_advance_ms} ms)"
        )
    return {
        "status": "passed",
        "sample_seconds": round(elapsed_seconds, 3),
        "start_position_ms": started["positionMS"],
        "end_position_ms": finished["positionMS"],
        "media_advance_ms": media_advance_ms,
        "minimum_media_advance_ms": minimum_media_advance_ms,
        "observed_multiplier": round(media_advance_ms / (elapsed_seconds * 1000), 3),
    }


def exercise_dvd_fast_forward(
    client: WebDriver,
    baseline_log: str,
    before: dict[str, Any],
    normal_playback_state: str = "Playing clear DVD",
    media_label: str = "DVD",
) -> tuple[dict[str, Any], dict[str, Any]]:
    if before["fastForwardDisabled"] or before["scrubberDisabled"]:
        raise HarnessError(
            f"{media_label} trick-play controls are disabled after playback readiness"
        )

    ramp: list[dict[str, Any]] = []
    two_x_media_advance: dict[str, Any] | None = None
    for rate in DVD_TRICK_RATES:
        client.click(SELECTORS["dvd_fast_forward"])
        visible = dvd_control_snapshot(client)
        expected_state = f"Fast-forwarding {rate}×"
        if (
            visible["playbackButtonState"] != "trick"
            or visible["playbackState"] != expected_state
        ):
            raise HarnessError(
                f"{media_label} fast-forward had no visible {rate}x trick-play acknowledgment"
            )

        acknowledged: dict[str, Any] = {}
        at_maximum = rate == DVD_TRICK_RATES[-1]

        def fast_forward_ready() -> bool:
            snapshot = dvd_control_snapshot(client)
            if (
                snapshot["playbackButtonState"] == "trick"
                and snapshot["playbackState"] == expected_state
                and snapshot["fastForwardDisabled"] is at_maximum
                and not snapshot["scrubberDisabled"]
            ):
                acknowledged.update(snapshot)
                return True
            return False

        wait_for_playback_control(
            client,
            f"{media_label} {rate}x trick-play acknowledgment",
            fast_forward_ready,
            timeout=DVD_TRICK_RATE_ACK_TIMEOUT_SECONDS,
            baseline_log=baseline_log,
        )
        ramp.append(
            {
                "requested_rate": rate,
                "visible_position_ms": visible["positionMS"],
                "visible_time": visible["currentText"],
                "visible_state": visible["playbackState"],
                "acknowledged_position_ms": acknowledged["positionMS"],
                "acknowledged_state": acknowledged["playbackState"],
                "fast_forward_disabled_after_ack": acknowledged[
                    "fastForwardDisabled"
                ],
                "scrubber_enabled_after_ack": not acknowledged[
                    "scrubberDisabled"
                ],
            }
        )
        if rate == DVD_FIRST_TRICK_RATE:
            two_x_media_advance = measure_dvd_two_x_advance(
                client, baseline_log, acknowledged, media_label
            )

    client.click(SELECTORS["dvd_playback"])
    normalized: dict[str, Any] = {}

    def normal_speed_ready() -> bool:
        snapshot = dvd_control_snapshot(client)
        if (
            snapshot["playbackButtonState"] == "playing"
            and snapshot["playbackState"] == normal_playback_state
            and not snapshot["fastForwardDisabled"]
            and not snapshot["scrubberDisabled"]
        ):
            normalized.update(snapshot)
            return True
        return False

    wait_for_playback_control(
        client,
        f"{media_label} normal-speed restoration",
        normal_speed_ready,
        timeout=30,
        baseline_log=baseline_log,
    )
    return normalized, {
        "status": "passed",
        "requested_rates": list(DVD_TRICK_RATES),
        "maximum_rate": DVD_TRICK_RATES[-1],
        "before_position_ms": before["positionMS"],
        "ramp": ramp,
        "two_x_media_advance": two_x_media_advance,
        "normal_position_ms": normalized["positionMS"],
        "normal_state": normalized["playbackState"],
        "normal_fast_forward_enabled": not normalized["fastForwardDisabled"],
        "normal_scrubber_enabled": not normalized["scrubberDisabled"],
        "fatal_log_checked": True,
    }


def exercise_dvd_fullscreen(
    client: WebDriver, baseline_log: str, before: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    if before["fullscreenDisabled"]:
        raise HarnessError("DVD fullscreen control is disabled")
    client.click(SELECTORS["dvd_fullscreen"])
    entered: dict[str, Any] = {}

    def fullscreen_entered() -> bool:
        snapshot = dvd_control_snapshot(client)
        if snapshot["fullscreen"]:
            entered.update(snapshot)
            return True
        return False

    wait_for_page(
        client,
        "DVD fullscreen entry",
        fullscreen_entered,
        timeout=10,
        baseline_log=baseline_log,
    )
    focused = client.execute(
        "/* dvd-fullscreen-focus-v1 */"
        "const n=document.querySelector(arguments[0]);if(!n)return false;"
        "n.focus({preventScroll:true});return document.activeElement===n;",
        [SELECTORS["dvd_fullscreen"]],
    )
    if focused is not True:
        raise HarnessError("DVD fullscreen control did not retain focus")

    client.pointer_move(SELECTORS["player"])
    shown: dict[str, Any] = {}

    def controls_shown() -> bool:
        snapshot = dvd_control_snapshot(client)
        if (
            snapshot["fullscreen"]
            and not snapshot["controlsHidden"]
            and snapshot["controlsVisibility"] == "visible"
        ):
            shown.update(snapshot)
            return True
        return False

    wait_for_page(
        client,
        "DVD fullscreen pointer-visible controls",
        controls_shown,
        timeout=5,
        baseline_log=baseline_log,
    )
    hidden: dict[str, Any] = {}

    def controls_hidden() -> bool:
        snapshot = dvd_control_snapshot(client)
        hidden.clear()
        hidden.update(snapshot)
        if (
            snapshot["fullscreen"]
            and snapshot["controlsHidden"]
            and snapshot["controlsVisibility"] == "hidden"
        ):
            return True
        return False

    try:
        wait_for_page(
            client,
            "DVD fullscreen controls auto-hide",
            controls_hidden,
            timeout=shown["autoHideMS"] / 1000 + 2,
            baseline_log=baseline_log,
        )
    except HarnessError as error:
        safe_state = {
            key: hidden.get(key)
            for key in (
                "fullscreen", "fullscreenFocused", "controlsHidden",
                "controlsVisibility", "playbackButtonState", "playbackState",
                "autoHideMS",
            )
        }
        raise HarnessError(
            f"{error}; final bounded UI state={json.dumps(safe_state, sort_keys=True)}"
        ) from error

    client.pointer_move(SELECTORS["player"])
    wait_for_page(
        client,
        "DVD fullscreen controls restored by pointer",
        controls_shown,
        timeout=5,
        baseline_log=baseline_log,
    )
    client.click(SELECTORS["dvd_fullscreen"])
    exited: dict[str, Any] = {}

    def fullscreen_exited() -> bool:
        snapshot = dvd_control_snapshot(client)
        if not snapshot["fullscreen"]:
            exited.update(snapshot)
            return True
        return False

    wait_for_page(
        client,
        "DVD fullscreen exit",
        fullscreen_exited,
        timeout=10,
        baseline_log=baseline_log,
    )
    return exited, {
        "status": "passed",
        "pointer_revealed_controls": True,
        "auto_hide_ms": shown["autoHideMS"],
        "hidden_after_timeout": True,
        "focus_after_hide": hidden["fullscreenFocused"],
        "pointer_restored_controls": True,
        "exited": True,
        "fatal_log_checked": True,
    }


def exercise_dvd_scrubber(
    client: WebDriver,
    baseline_log: str,
    before: dict[str, Any],
    normal_playback_state: str = "Playing clear DVD",
    media_label: str = "DVD",
    target_ms: int | None = None,
    restart_timeout: float = 30,
) -> tuple[dict[str, Any], dict[str, Any]]:
    target = before["durationMS"] - DVD_SCRUB_TAIL_MS if target_ms is None else target_ms
    if (
        type(target) is not int
        or target < 0
        or target > before["durationMS"]
        or before["scrubberDisabled"]
        or abs(target - before["positionMS"]) < DVD_CONTROL_MARGIN_MS
    ):
        raise HarnessError(f"{media_label} became too short for the fixed scrubber check")
    preview = client.execute(
        "/* dvd-scrubber-submit-v1 */"
        "const n=document.querySelector(arguments[0]),"
        "current=document.querySelector(arguments[1]),"
        "state=document.querySelector(arguments[2]),target=arguments[3];"
        "if(!n||!current||!state||n.disabled)return null;"
        "n.value=String(target);n.dispatchEvent(new Event('input',{bubbles:true}));"
        "const value=Number(n.value),text=current.textContent||'';"
        "n.dispatchEvent(new Event('change',{bubbles:true}));"
        "return {previewValueMS:value,previewText:text,submittedValueMS:Number(n.value),"
        "playbackState:state.textContent||''};",
        [
            SELECTORS["dvd_scrubber"],
            SELECTORS["dvd_current_time"],
            SELECTORS["playback_state"],
            target,
        ],
    )
    if (
        not isinstance(preview, dict)
        or set(preview)
        != {"previewValueMS", "previewText", "submittedValueMS", "playbackState"}
        or type(preview.get("previewValueMS")) is not int
        or type(preview.get("submittedValueMS")) is not int
        or preview["previewValueMS"] != target
        or preview["submittedValueMS"] != target
        or not isinstance(preview.get("previewText"), str)
        or not preview["previewText"]
        or preview["previewText"] == before["currentText"]
        or not isinstance(preview.get("playbackState"), str)
        or not preview["playbackState"].startswith("Seeking to ")
    ):
        raise HarnessError(f"{media_label} scrubber did not visibly submit its fixed seek")

    acknowledged: dict[str, Any] = {}

    def scrubber_ready() -> bool:
        snapshot = dvd_control_snapshot(client)
        if _dvd_playing_after_seek(snapshot, target, normal_playback_state):
            acknowledged.update(snapshot)
            return True
        return False

    wait_for_playback_control(
        client,
        f"{media_label} scrubber restart",
        scrubber_ready,
        timeout=restart_timeout,
        baseline_log=baseline_log,
    )

    minimum = max(0, target - 3_000)
    maximum = min(before["durationMS"], target + 7_000)
    observed = [acknowledged["positionMS"]]
    deadline = time.monotonic() + DVD_CONTROL_STABILITY_SECONDS
    while time.monotonic() < deadline:
        delta = log_delta(baseline_log, page_log(client))
        marker = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None)
        if marker:
            raise HarnessError(f"browser reported {marker!r} during DVD scrubber stability check")
        snapshot = dvd_control_snapshot(client)
        if not minimum <= snapshot["positionMS"] <= maximum:
            raise HarnessError(
                f"{media_label} scrubber position snapped away from its submitted seek"
            )
        observed.append(snapshot["positionMS"])
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(0.2, remaining))
    return acknowledged, {
        "status": "passed",
        "before_position_ms": before["positionMS"],
        "target_position_ms": target,
        "preview_time": preview["previewText"],
        "visible_state": preview["playbackState"],
        "acknowledged_position_ms": acknowledged["positionMS"],
        "stability_seconds": DVD_CONTROL_STABILITY_SECONDS,
        "stable_minimum_position_ms": min(observed),
        "stable_maximum_position_ms": max(observed),
        "fatal_log_checked": True,
    }


def exercise_dvd_playback_controls(
    client: WebDriver, baseline_log: str
) -> dict[str, Any]:
    initial = dvd_control_snapshot(client)
    title = dvd_title_control_details(initial)
    remaining = initial["durationMS"] - initial["positionMS"]
    required = (
        initial["autoHideMS"]
        + DVD_SCRUB_TAIL_MS
        + DVD_CONTROL_MARGIN_MS
        + DVD_CONTROL_SETTLE_ALLOWANCE_MS
    )
    if remaining < required:
        skipped = {"status": "skipped", "reason": "insufficient_duration"}
        return {
            "status": "skipped",
            "reason": "insufficient_duration",
            "duration_ms": initial["durationMS"],
            "position_ms": initial["positionMS"],
            "remaining_ms": remaining,
            "required_remaining_ms": required,
            "title_selector": title,
            "fast_forward": dict(skipped),
            "fullscreen": dict(skipped),
            "scrubber": dict(skipped),
        }
    if initial["playbackButtonState"] != "playing":
        raise HarnessError("DVD is not actively playing before its control checks")

    after_forward, fast_forward = exercise_dvd_fast_forward(client, baseline_log, initial)
    after_fullscreen, fullscreen = exercise_dvd_fullscreen(
        client, baseline_log, after_forward
    )
    _, scrubber = exercise_dvd_scrubber(client, baseline_log, after_fullscreen)
    return {
        "status": "passed",
        "duration_ms": initial["durationMS"],
        "initial_position_ms": initial["positionMS"],
        "title_selector": title,
        "fast_forward": fast_forward,
        "fullscreen": fullscreen,
        "scrubber": scrubber,
    }


def exercise_bluray_playback_controls(
    client: WebDriver, baseline_log: str
) -> dict[str, Any]:
    initial = dvd_control_snapshot(client)
    remaining = initial["durationMS"] - initial["positionMS"]
    required = (
        DVD_SCRUB_TAIL_MS
        + DVD_CONTROL_MARGIN_MS
        + DVD_CONTROL_SETTLE_ALLOWANCE_MS
    )
    if remaining < required:
        return {
            "status": "skipped",
            "reason": "insufficient_duration",
            "duration_ms": initial["durationMS"],
            "position_ms": initial["positionMS"],
            "remaining_ms": remaining,
            "required_remaining_ms": required,
        }
    if initial["playbackButtonState"] != "playing":
        raise HarnessError("Blu-ray is not actively playing before its control checks")
    after_forward, fast_forward = exercise_dvd_fast_forward(
        client,
        baseline_log,
        initial,
        normal_playback_state="Playing clear Blu-ray",
        media_label="Blu-ray",
    )
    _, scrubber = exercise_dvd_scrubber(
        client,
        baseline_log,
        after_forward,
        normal_playback_state="Playing clear Blu-ray",
        media_label="Blu-ray",
        target_ms=initial["durationMS"] // 2,
    )
    return {
        "status": "passed",
        "fast_forward": fast_forward,
        "scrubber": scrubber,
    }


def wait_for_bluray_seek_progress(
    client: WebDriver,
    baseline_log: str,
    before: dict[str, Any],
    *,
    expected_decoder_backend: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    captured: dict[str, Any] | None = None
    details: dict[str, Any] | None = None

    def progressed() -> bool:
        nonlocal captured, details
        candidate = bluray_debug_snapshot(client, allow_empty=True)
        if candidate is None:
            return False
        states = candidate["states"]
        if states["decoder"] == "failed" or states["playback"] == "failed":
            raise HarnessError("Blu-ray decoder failed during multi-seek recovery")
        before_counters = before["counters"]
        after_counters = candidate["counters"]
        if not all(
            after_counters[name] > before_counters[name]
            for name in (
                "videoChunksSubmitted",
                "videoFramesDecoded",
                "videoFramesRendered",
                "dataInBytes",
            )
        ):
            return False
        details = validate_bluray_seek_progress(
            before,
            candidate,
            expected_decoder_backend=expected_decoder_backend,
        )
        captured = candidate
        return True

    wait_for_playback_control(
        client,
        "Blu-ray decoded/rendered progress after seek",
        progressed,
        timeout=BLURAY_MULTI_SEEK_TIMEOUT_SECONDS,
        baseline_log=baseline_log,
    )
    if captured is None or details is None:
        raise HarnessError("Blu-ray multi-seek progress telemetry is missing")
    return captured, details


def exercise_bluray_multi_seek_controls(
    client: WebDriver,
    baseline_log: str,
    initial_snapshot: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    expected_backend = initial_snapshot["stream"]["decoderBackend"]
    initial_control = dvd_control_snapshot(client)
    if initial_control["playbackButtonState"] != "playing":
        raise HarnessError("Blu-ray is not actively playing before multi-seek qualification")
    targets = bluray_multiseek_targets(initial_control["durationMS"])
    current_snapshot = initial_snapshot
    previous_position = initial_control["positionMS"]
    results: list[dict[str, Any]] = []

    for index, target in enumerate(targets, start=1):
        control_before = dvd_control_snapshot(client)
        acknowledged, scrubber = exercise_dvd_scrubber(
            client,
            baseline_log,
            control_before,
            normal_playback_state="Playing clear Blu-ray",
            media_label="Blu-ray",
            target_ms=target,
            restart_timeout=BLURAY_MULTI_SEEK_TIMEOUT_SECONDS,
        )
        next_snapshot, progress = wait_for_bluray_seek_progress(
            client,
            baseline_log,
            current_snapshot,
            expected_decoder_backend=expected_backend,
        )
        results.append(
            {
                "index": index,
                "direction": "forward" if target > previous_position else "backward",
                "target_position_ms": target,
                "acknowledged_position_ms": acknowledged["positionMS"],
                "scrubber": scrubber,
                "progress": progress,
            }
        )
        previous_position = target
        current_snapshot = next_snapshot

    if not any(item["direction"] == "backward" for item in results):
        raise HarnessError("Blu-ray multi-seek qualification did not seek backward")
    recovered_errors = (
        current_snapshot["counters"]["videoDecodeErrors"]
        - initial_snapshot["counters"]["videoDecodeErrors"]
    )
    if recovered_errors != sum(
        item["progress"]["recovered_video_decode_errors"] for item in results
    ):
        raise HarnessError("Blu-ray multi-seek recovered-error accounting regressed")
    return current_snapshot, {
        "status": "passed",
        "decoder_backend": expected_backend,
        "targets_ms": list(targets),
        "seeks": results,
        "recovered_video_decode_errors": recovered_errors,
        "retained_media_payload_bytes": current_snapshot["gauges"][
            "retainedMediaPayloadBytes"
        ],
    }


def exercise_clear_dvd_playback(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    page_facts, baseline = prepare_clear_dvd_playback(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    wait_to_start_or_observe_clear_dvd(client, baseline)

    wait_for_page(
        client,
        "clear DVD audio/video readiness",
        lambda: DVD_PLAYBACK_READY_MARKER in log_delta(baseline, page_log(client)),
        timeout=180,
        baseline_log=baseline,
    )
    controls = exercise_dvd_playback_controls(client, baseline)
    wait_for_page(
        client,
        "clear DVD playback completion",
        lambda: DVD_PLAYBACK_COMPLETE_MARKER in log_delta(baseline, page_log(client)),
        timeout=180,
        baseline_log=baseline,
    )
    details = dvd_playback_details(
        log_delta(baseline, page_log(client)), allow_restarts=True
    )
    details["controls"] = controls
    details["canvas"] = dvd_canvas_details(client, "passed")
    return page_facts, details


def observe_dvd_sample(client: WebDriver, baseline_log: str) -> None:
    deadline = time.monotonic() + DVD_SAMPLE_SECONDS
    while True:
        delta = log_delta(baseline_log, page_log(client))
        marker = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None)
        if marker:
            raise HarnessError(f"browser reported {marker!r} during fixed DVD sample")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.2, remaining))


def exercise_clear_dvd_sample(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    page_facts, baseline = prepare_clear_dvd_playback(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    started = False
    try:
        wait_to_start_or_observe_clear_dvd(client, baseline)
        started = True
        wait_for_page(
            client,
            "clear DVD audio/video readiness",
            lambda: DVD_PLAYBACK_READY_MARKER in log_delta(
                baseline, page_log(client)
            ),
            timeout=180,
            baseline_log=baseline,
        )
        observe_dvd_sample(client, baseline)
        details = dvd_sample_details(log_delta(baseline, page_log(client)))
        details["canvas"] = dvd_canvas_details(client, "playing")
    except HarnessError:
        if started:
            try:
                client.click(SELECTORS["dvd_stop"])
            except HarnessError:
                pass
        raise

    client.click(SELECTORS["dvd_stop"])

    def playback_stopped() -> bool:
        value = client.execute(
            "const b=document.querySelector(arguments[0]),"
            "s=document.querySelector(arguments[1]),p=document.querySelector(arguments[2]);"
            "return b&&s&&p?{state:b.dataset.state,stopDisabled:s.disabled===true,"
            "playbackState:p.textContent}:null;",
            [
                SELECTORS["dvd_playback"],
                SELECTORS["dvd_stop"],
                SELECTORS["playback_state"],
            ],
        )
        return value == {
            "state": "cancelled",
            "stopDisabled": True,
            "playbackState": "Playback stopped",
        }

    wait_for_page(
        client,
        "clean DVD sample stop",
        playback_stopped,
        timeout=20,
        baseline_log=baseline,
    )
    details["stopped"] = True
    details["terminal_state"] = "cancelled"
    return page_facts, details


def wait_for_clear_bluray_playback_ready(
    client: WebDriver,
    baseline_log: str,
    *,
    allow_bluray_completion: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if type(allow_bluray_completion) is not bool:
        raise HarnessError("Blu-ray readiness completion policy is invalid")
    deadline = time.monotonic() + BLURAY_CLASSIFICATION_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        delta = log_delta(baseline_log, page_log(client))
        _reject_dvd_only_markers_during_bluray_playback(
            delta, allow_bluray_completion=allow_bluray_completion
        )
        if f" {BLURAY_PLAYBACK_READY_MARKER} " in delta:
            classification = bluray_sample_classification_details(delta)
            ready = bluray_playback_ready_details(
                delta, allow_bluray_completion=allow_bluray_completion
            )
            if ready["title"] != classification["main_title"] + 1:
                raise HarnessError("Blu-ray ready title does not match the classified main title")
            return classification, ready
        marker = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None)
        if marker:
            raise HarnessError(
                f"browser reported {marker!r} while waiting for Blu-ray playback"
            )
        time.sleep(0.2)
    raise HarnessError("timed out waiting for Blu-ray playback readiness")


def wait_for_bluray_playing_snapshot(
    client: WebDriver, baseline_log: str
) -> dict[str, Any]:
    captured: dict[str, Any] | None = None

    def playback_snapshot_ready() -> bool:
        nonlocal captured
        snapshot = bluray_debug_snapshot(client, allow_empty=True)
        if snapshot is None:
            return False
        states = snapshot["states"]
        if states["decoder"] == "failed" or states["playback"] == "failed":
            raise HarnessError("Blu-ray decoder entered a failed state")
        try:
            require_bluray_playing_snapshot(snapshot)
        except HarnessError:
            return False
        _require_zero_bluray_errors(snapshot)
        captured = snapshot
        return True

    wait_for_page(
        client,
        "versioned Blu-ray debug telemetry",
        playback_snapshot_ready,
        timeout=20,
        baseline_log=baseline_log,
    )
    if captured is None:
        raise HarnessError("Blu-ray debug snapshot was not captured")
    return captured


def observe_bluray_sample(
    client: WebDriver,
    baseline_log: str,
    initial_snapshot: dict[str, Any],
    decoder_backend: str = "webcodecs-h264",
) -> None:
    stream = initial_snapshot["stream"]
    sample_rate = stream["audioSampleRate"]
    channels = stream["audioChannels"]
    required_scheduled_samples = BLURAY_SAMPLE_SECONDS * sample_rate * channels
    initial_scheduled_samples = initial_snapshot["counters"]["audioSamplesScheduled"]
    latest_scheduled_samples = initial_scheduled_samples
    deadline = time.monotonic() + BLURAY_SAMPLE_TIMEOUT_SECONDS
    while True:
        delta = log_delta(baseline_log, page_log(client))
        _reject_dvd_only_markers_during_bluray_playback(delta)
        bluray_playback_ready_details(
            delta, required_decoder_backend=decoder_backend
        )
        marker = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in delta), None)
        if marker:
            raise HarnessError(f"browser reported {marker!r} during fixed Blu-ray sample")
        snapshot = bluray_debug_snapshot(client, allow_empty=True)
        if snapshot is not None:
            if snapshot["stream"] != stream:
                raise HarnessError("Blu-ray stream metadata changed during the fixed sample")
            states = snapshot["states"]
            if states["decoder"] == "failed" or states["playback"] == "failed":
                raise HarnessError("Blu-ray decoder entered a failed state during the fixed sample")
            _require_zero_bluray_errors(snapshot)
            latest_scheduled_samples = snapshot["counters"]["audioSamplesScheduled"]
            if latest_scheduled_samples < initial_scheduled_samples:
                raise HarnessError("Blu-ray PCM counters regressed during the fixed sample")
            if (
                latest_scheduled_samples - initial_scheduled_samples
                >= required_scheduled_samples
            ):
                return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            observed_seconds = (
                latest_scheduled_samples - initial_scheduled_samples
            ) / (sample_rate * channels)
            raise HarnessError(
                "Blu-ray playback did not schedule the fixed media sample before "
                f"timeout (observed={observed_seconds:.3f}s; "
                f"required={BLURAY_SAMPLE_SECONDS}s)"
            )
        time.sleep(min(0.2, remaining))


def exercise_clear_bluray_playback(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Play one qualified short clear-Blu-ray title through orderly EOF."""
    page_facts, baseline = prepare_clear_bluray_sample(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    started = False
    try:
        wait_to_start_or_observe_clear_dvd(client, baseline)
        started = True
        classification, ready = wait_for_clear_bluray_playback_ready(
            client, baseline, allow_bluray_completion=True
        )
        initial = wait_for_bluray_playing_snapshot(client, baseline)
        require_qualified_bluray_stream(initial)
        if initial["stream"]["decoderBackend"] != ready["decoderBackend"]:
            raise HarnessError(
                "Blu-ray debug telemetry disagrees with the selected decoder backend"
            )
        initial_dom = require_bluray_playing_dom(
            bluray_playback_dom_snapshot(client),
            classification,
            ready,
            initial["stream"],
        )
        completion: dict[str, Any] | None = None

        def playback_completed() -> bool:
            nonlocal completion
            delta = log_delta(baseline, page_log(client))
            _reject_dvd_only_markers_during_bluray_playback(
                delta, allow_bluray_completion=True
            )
            if f" {DVD_PLAYBACK_COMPLETE_MARKER} " not in delta:
                return False
            completion = bluray_playback_completion_details(
                delta, expected_ready=ready
            )
            return True

        wait_for_page(
            client,
            "orderly clear-Blu-ray natural completion",
            playback_completed,
            timeout=BLURAY_PLAYBACK_TIMEOUT_SECONDS,
            baseline_log=baseline,
        )
        terminal: dict[str, Any] | None = None
        terminal_details: dict[str, Any] | None = None

        def terminal_telemetry_ready() -> bool:
            nonlocal terminal, terminal_details
            candidate = bluray_debug_snapshot(client, allow_empty=True)
            if candidate is None:
                return False
            try:
                details = validate_bluray_completed_playback(initial, candidate)
            except HarnessError:
                return False
            terminal = candidate
            terminal_details = details
            return True

        wait_for_page(
            client,
            "zero-retention Blu-ray natural-completion telemetry",
            terminal_telemetry_ready,
            timeout=20,
            baseline_log=baseline,
        )
        if completion is None or terminal is None or terminal_details is None:
            raise HarnessError("Blu-ray natural-completion evidence is missing")
        completed_dom = require_bluray_completed_dom(
            bluray_playback_dom_snapshot(client),
            classification,
            ready,
            terminal["stream"],
        )
        final_log = log_delta(baseline, page_log(client))
        _reject_dvd_only_markers_during_bluray_playback(
            final_log, allow_bluray_completion=True
        )
        fatal = next(
            (candidate for candidate in FATAL_LOG_MARKERS if candidate in final_log),
            None,
        )
        if fatal:
            raise HarnessError(
                f"browser reported {fatal!r} during the Blu-ray playback lifecycle"
            )
        if bluray_sample_classification_details(final_log) != classification:
            raise HarnessError("Blu-ray classification changed during playback")
        if bluray_playback_completion_details(
            final_log, expected_ready=ready
        ) != completion:
            raise HarnessError("Blu-ray completion metadata changed")
    except HarnessError:
        if started:
            try:
                client.click(SELECTORS["dvd_stop"])
            except HarnessError:
                pass
        raise

    return page_facts, {
        "kind": "clear-bluray",
        "title": ready["title"],
        "ready": True,
        "complete": True,
        "decoder_backend": ready["decoderBackend"],
        "completion_wall_timeout_seconds": BLURAY_PLAYBACK_TIMEOUT_SECONDS,
        "classification": classification,
        "stream": dict(terminal["stream"]),
        "initial_dom": initial_dom,
        "completed_dom": completed_dom,
        "terminal": terminal_details,
        "stopped": True,
        "terminal_state": "passed",
        "dvd_only_marker_seen": False,
        "protected_alert_visible": False,
        "retained_media_payload_bytes": 0,
    }


def exercise_clear_bluray_sample(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    page_facts, baseline = prepare_clear_bluray_sample(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    started = False
    try:
        wait_to_start_or_observe_clear_dvd(client, baseline)
        started = True
        classification, ready = wait_for_clear_bluray_playback_ready(client, baseline)
        initial = wait_for_bluray_playing_snapshot(client, baseline)
        require_qualified_bluray_stream(initial)
        if initial["stream"]["decoderBackend"] != ready["decoderBackend"]:
            raise HarnessError(
                "Blu-ray debug telemetry disagrees with the selected decoder backend"
            )
        initial_dom = require_bluray_playing_dom(
            bluray_playback_dom_snapshot(client), classification, ready, initial["stream"]
        )
        observe_bluray_sample(client, baseline, initial, ready["decoderBackend"])
        sampled = bluray_debug_snapshot(client)
        if sampled is None:
            raise HarnessError("Blu-ray debug snapshot disappeared during playback")
        sample_metrics = validate_bluray_sample_delta(initial, sampled)
        require_qualified_bluray_stream(sampled)
        playing_dom = require_bluray_playing_dom(
            bluray_playback_dom_snapshot(client), classification, ready, sampled["stream"]
        )
        controls = exercise_bluray_playback_controls(client, baseline)
        post_control = bluray_debug_snapshot(client)
        if post_control is None:
            raise HarnessError("Blu-ray debug snapshot disappeared after control checks")
        seek_performed = (
            controls.get("status") == "passed"
            and isinstance(controls.get("scrubber"), dict)
            and controls["scrubber"].get("status") == "passed"
        )
        post_control_details = validate_bluray_post_control_snapshot(
            sampled,
            post_control,
            seek_performed=seek_performed,
        )
    except HarnessError:
        if started:
            try:
                client.click(SELECTORS["dvd_stop"])
            except HarnessError:
                pass
        raise

    client.click(SELECTORS["dvd_stop"])

    terminal_dom: dict[str, Any] | None = None

    def playback_stopped() -> bool:
        nonlocal terminal_dom
        value = bluray_playback_dom_snapshot(client)
        if (
            value["playbackButtonState"] == "cancelled"
            and value["stopDisabled"] is True
            and value["playbackState"] == "Playback stopped"
            and value["discKind"] == "bluray"
            and value["protectionState"] == "inactive"
            and value["warningAriaHidden"] == "true"
            and value["warningInert"] is True
            and value["warningVisible"] is False
        ):
            terminal_dom = value
            return True
        return False

    wait_for_page(
        client,
        "clean Blu-ray sample stop",
        playback_stopped,
        timeout=20,
        baseline_log=baseline,
    )
    terminal: dict[str, Any] | None = None
    terminal_details: dict[str, Any] | None = None

    def terminal_telemetry_ready() -> bool:
        nonlocal terminal, terminal_details
        candidate = bluray_debug_snapshot(client, allow_empty=True)
        if candidate is None:
            return False
        try:
            details = validate_bluray_terminal_snapshot(post_control, candidate)
        except HarnessError:
            return False
        terminal = candidate
        terminal_details = details
        return True

    wait_for_page(
        client,
        "zero-retention Blu-ray terminal telemetry",
        terminal_telemetry_ready,
        timeout=5,
        baseline_log=baseline,
    )
    if terminal is None or terminal_details is None:
        raise HarnessError("Blu-ray terminal debug snapshot is missing")
    final_log = log_delta(baseline, page_log(client))
    _reject_dvd_only_markers_during_bluray_playback(final_log)
    fatal = next((candidate for candidate in FATAL_LOG_MARKERS if candidate in final_log), None)
    if fatal:
        raise HarnessError(f"browser reported {fatal!r} during the Blu-ray sample lifecycle")
    if bluray_sample_classification_details(final_log) != classification:
        raise HarnessError("Blu-ray classification changed during playback")
    if seek_performed:
        ready_epochs = bluray_multi_seek_ready_epoch_details(
            final_log,
            expected_ready=ready,
            expected_seek_count=1,
        )
    else:
        if bluray_playback_ready_details(
            final_log, required_decoder_backend=ready["decoderBackend"]
        ) != ready:
            raise HarnessError("Blu-ray playback readiness metadata changed")
        ready_epochs = {
            "initial_ready_count": 1,
            "successful_seek_count": 0,
            "ready_epoch_count": 1,
            "one_ready_per_epoch": True,
            "metadata_stable": True,
            "title": ready["title"],
            "decoder_backend": ready["decoderBackend"],
        }
    if terminal_dom is None:
        raise HarnessError("Blu-ray terminal DOM evidence is missing")

    return page_facts, {
        "kind": "clear-bluray",
        "title": ready["title"],
        "ready": True,
        "decoder_backend": ready["decoderBackend"],
        "sample_seconds": BLURAY_SAMPLE_SECONDS,
        "sample_wall_timeout_seconds": BLURAY_SAMPLE_TIMEOUT_SECONDS,
        "classification": classification,
        "stream": dict(sampled["stream"]),
        "post_control_decoder_backend": post_control_details["decoder_backend"],
        "decoder_backend_transition": post_control_details[
            "decoder_backend_transition"
        ],
        "initial_dom": initial_dom,
        "playing_dom": playing_dom,
        "ready_epochs": ready_epochs,
        "sample": sample_metrics,
        "controls": controls,
        "terminal": terminal_details,
        "stopped": True,
        "terminal_state": "cancelled",
        "dvd_only_marker_seen": False,
        "protected_alert_visible": False,
        "retained_media_payload_bytes": 0,
    }


def stop_clear_bluray_qualification(
    client: WebDriver,
    baseline_log: str,
    reference_snapshot: dict[str, Any],
    *,
    allowed_video_decode_errors: int,
) -> tuple[dict[str, Any], dict[str, Any]]:
    client.click(SELECTORS["dvd_stop"])
    terminal_dom: dict[str, Any] | None = None

    def playback_stopped() -> bool:
        nonlocal terminal_dom
        value = bluray_playback_dom_snapshot(client)
        if (
            value["playbackButtonState"] == "cancelled"
            and value["stopDisabled"] is True
            and value["playbackState"] == "Playback stopped"
            and value["discKind"] == "bluray"
            and value["protectionState"] == "inactive"
            and value["warningAriaHidden"] == "true"
            and value["warningInert"] is True
            and value["warningVisible"] is False
        ):
            terminal_dom = value
            return True
        return False

    wait_for_page(
        client,
        "clean Blu-ray multi-seek stop",
        playback_stopped,
        timeout=20,
        baseline_log=baseline_log,
    )
    terminal: dict[str, Any] | None = None
    terminal_details: dict[str, Any] | None = None

    def terminal_telemetry_ready() -> bool:
        nonlocal terminal, terminal_details
        candidate = bluray_debug_snapshot(client, allow_empty=True)
        if candidate is None:
            return False
        try:
            details = validate_bluray_terminal_snapshot(
                reference_snapshot,
                candidate,
                allowed_video_decode_errors=allowed_video_decode_errors,
                allow_hidden_preroll_frames=True,
            )
        except HarnessError:
            return False
        terminal = candidate
        terminal_details = details
        return True

    wait_for_page(
        client,
        "zero-retention Blu-ray multi-seek terminal telemetry",
        terminal_telemetry_ready,
        timeout=5,
        baseline_log=baseline_log,
    )
    if terminal_dom is None or terminal is None or terminal_details is None:
        raise HarnessError("Blu-ray multi-seek terminal evidence is missing")
    return terminal_dom, terminal_details


def exercise_clear_bluray_multi_seek(
    client: WebDriver,
    origin: str,
    pair_code: str,
    *,
    trusted_home_auto: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    page_facts, baseline = prepare_clear_bluray_sample(
        client,
        origin,
        pair_code,
        trusted_home_auto=trusted_home_auto,
    )
    started = False
    try:
        wait_to_start_or_observe_clear_dvd(client, baseline)
        started = True
        classification, ready = wait_for_clear_bluray_playback_ready(client, baseline)
        initial = wait_for_bluray_playing_snapshot(client, baseline)
        require_qualified_bluray_stream(initial)
        if initial["stream"]["decoderBackend"] != ready["decoderBackend"]:
            raise HarnessError(
                "Blu-ray debug telemetry disagrees with the selected decoder backend"
            )
        initial_dom = require_bluray_playing_dom(
            bluray_playback_dom_snapshot(client), classification, ready, initial["stream"]
        )
        post_seek, seeks = exercise_bluray_multi_seek_controls(
            client, baseline, initial
        )
        require_qualified_bluray_stream(post_seek)
        playing_dom = require_bluray_playing_dom(
            bluray_playback_dom_snapshot(client), classification, ready, post_seek["stream"]
        )
        recovered_errors = post_seek["counters"]["videoDecodeErrors"]
        if recovered_errors != seeks["recovered_video_decode_errors"]:
            raise HarnessError("Blu-ray multi-seek decoder-error accounting is inconsistent")
    except HarnessError:
        if started:
            try:
                client.click(SELECTORS["dvd_stop"])
            except HarnessError:
                pass
        raise

    terminal_dom, terminal = stop_clear_bluray_qualification(
        client,
        baseline,
        post_seek,
        allowed_video_decode_errors=recovered_errors,
    )
    final_log = log_delta(baseline, page_log(client))
    _reject_dvd_only_markers_during_bluray_playback(final_log)
    fatal = next(
        (candidate for candidate in FATAL_LOG_MARKERS if candidate in final_log),
        None,
    )
    if fatal:
        raise HarnessError(
            f"browser reported {fatal!r} during the Blu-ray multi-seek lifecycle"
        )
    if bluray_sample_classification_details(final_log) != classification:
        raise HarnessError("Blu-ray classification changed during multi-seek playback")
    ready_epochs = bluray_multi_seek_ready_epoch_details(
        final_log,
        expected_ready=ready,
        expected_seek_count=len(seeks["seeks"]),
    )
    console_diagnostics = capture_bluray_seek_console_diagnostics(
        client, pair_code
    )

    return page_facts, {
        "kind": "clear-bluray",
        "title": ready["title"],
        "ready": True,
        "decoder_backend": ready["decoderBackend"],
        "classification": classification,
        "stream": dict(post_seek["stream"]),
        "initial_dom": initial_dom,
        "playing_dom": playing_dom,
        "terminal_dom": {
            "playback_button_state": terminal_dom["playbackButtonState"],
            "playback_state": terminal_dom["playbackState"],
            "stop_disabled": terminal_dom["stopDisabled"],
        },
        "multi_seek": seeks,
        "ready_epochs": ready_epochs,
        "seek_console_diagnostics": console_diagnostics,
        "terminal": terminal,
        "stopped": True,
        "terminal_state": "cancelled",
        "dvd_only_marker_seen": False,
        "protected_alert_visible": False,
        "retained_media_payload_bytes": 0,
    }


def bluray_decoder_effect(decoder_backend: str) -> str:
    labels = {
        "webcodecs-h264": "native WebCodecs H.264",
        "ffmpeg-wasm-h264": "FFmpeg-Wasm H.264 fallback",
        "webcodecs-hevc": "native WebCodecs HEVC Main 10",
    }
    try:
        return labels[decoder_backend]
    except (KeyError, TypeError) as error:
        raise HarnessError("Blu-ray playback selected an invalid decoder backend") from error


def linux_hevc_vaapi_report(enabled: bool) -> dict[str, Any]:
    if type(enabled) is not bool:
        raise HarnessError("Linux HEVC browser flag policy is invalid")
    return {
        "enabled": enabled,
        "arguments": list(LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS) if enabled else [],
        "intent": "enable clear-HEVC WebCodecs qualification on Linux",
        "hardware_backend_asserted": False,
    }


def browser(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    if args.expect_clear_bluray and args.mode != "bluray-classification":
        raise HarnessError(
            "--expect-clear-bluray requires --mode=bluray-classification"
        )
    if not args.origin:
        raise HarnessError("browser requires --origin")
    if args.linux_hevc_vaapi and args.browser not in ("chromium", "chrome"):
        raise HarnessError("--linux-hevc-vaapi is supported only by Chromium/Chrome")
    origin = validate_origin(args.origin, args.allow_loopback_http)
    pair_code = os.environ.get("LASERWEB_PAIR_CODE", "")
    if not args.trusted_home_auto and (len(pair_code) < 16 or len(pair_code) > 128):
        raise HarnessError("set LASERWEB_PAIR_CODE to the current 16-128 character one-use code")

    # Python and the browser intentionally perform independent trust checks.
    health = health_check(origin)
    driver, binary = browser_programs(args.browser)
    port = free_loopback_port()
    process: subprocess.Popen[bytes] | None = None
    client = WebDriver(port)
    with tempfile.TemporaryDirectory(prefix="laserweb-real-browser-") as profile:
        try:
            process = subprocess.Popen(
                driver_arguments(args.browser, driver, port),
                cwd=REPO_ROOT,
                env=scrub_environment(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            wait_for_driver(client, process)
            capabilities = client.create_session(
                browser_capabilities(
                    args.browser,
                    binary,
                    profile,
                    args.headed,
                    linux_hevc_vaapi=args.linux_hevc_vaapi,
                )
            )
            try:
                if capabilities.get("acceptInsecureCerts") is True:
                    raise HarnessError(
                        "WebDriver unexpectedly enabled insecure-certificate acceptance"
                    )
                if args.mode == "sector-bridge":
                    page_facts, mode_details = exercise_sector_bridge(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    device_effect = (
                        "validated read-only probe followed by exactly one READ(10) "
                        "of LBA 0, one 2048-byte block"
                    )
                elif args.mode == "clear-dvd-playback":
                    page_facts, mode_details = exercise_clear_dvd_playback(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    final_screenshot = save_final_screenshot(client, args.output_dir)
                    device_effect = (
                        "validated read-only DVD probe and copyright-status query, "
                        "then fixed playback-control checks and bounded READ(10) "
                        "requests through a near-EOF seek on clear title 1"
                    )
                elif args.mode == "clear-dvd-sample":
                    page_facts, mode_details = exercise_clear_dvd_sample(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    device_effect = (
                        "validated read-only DVD probe and copyright-status query, "
                        "then bounded READ(10) requests during a fixed 8-second "
                        "audio/video sample followed by Stop"
                    )
                elif args.mode == "clear-bluray-playback":
                    page_facts, mode_details = exercise_clear_bluray_playback(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    decoder_effect = bluray_decoder_effect(
                        mode_details["decoder_backend"]
                    )
                    device_effect = (
                        "validated read-only BD-ROM profile, capacity, filesystem, and "
                        "strict clear-title metadata, then bounded read-only SCSI requests "
                        f"through natural title EOF using {decoder_effect}, followed by "
                        "clean zero-retention teardown"
                    )
                elif args.mode == "clear-bluray-sample":
                    page_facts, mode_details = exercise_clear_bluray_sample(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    decoder_effect = bluray_decoder_effect(
                        mode_details["decoder_backend"]
                    )
                    device_effect = (
                        "validated read-only BD-ROM profile, capacity, filesystem, and "
                        "clear-title metadata, then bounded read-only SCSI requests during "
                        f"an 8-media-second {decoder_effect} and Web Audio sample followed by Stop"
                    )
                elif args.mode == "clear-bluray-multi-seek":
                    page_facts, mode_details = exercise_clear_bluray_multi_seek(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                    )
                    decoder_effect = bluray_decoder_effect(
                        mode_details["decoder_backend"]
                    )
                    device_effect = (
                        "validated read-only BD-ROM profile, capacity, filesystem, and "
                        "clear-title metadata, then bounded read-only SCSI requests during "
                        f"three forward/backward {decoder_effect} seek/recovery proofs "
                        "followed by Stop"
                    )
                elif args.mode == "bluray-classification":
                    page_facts, mode_details = exercise_bluray_classification(
                        client,
                        origin,
                        pair_code,
                        trusted_home_auto=args.trusted_home_auto,
                        expect_clear=args.expect_clear_bluray,
                    )
                    final_screenshot = save_final_screenshot(client, args.output_dir)
                    device_effect = (
                        "validated read-only BD-ROM profile and capacity probe, then "
                        "bounded read-only Blu-ray filesystem classification; no title "
                        "playback and no retained media payload"
                    )
                else:
                    raise HarnessError(f"unsupported browser mode {args.mode}")
            except HarnessError as error:
                failure_logs: dict[str, str] = {}
                try:
                    raw_page_log = page_log(client)
                except HarnessError:
                    raw_page_log = ""
                raw_page_log = redact_secret(raw_page_log, pair_code)
                retained_log, log_truncated = bounded_text(
                    raw_page_log.encode("utf-8", errors="replace")
                )
                failure_logs["browser-page"] = retained_log
                console_status = "unavailable"
                console_truncated = False
                try:
                    console_log, console_truncated = browser_console_text(
                        client.browser_console(), pair_code
                    )
                    failure_logs["browser-console"] = console_log
                    console_status = "captured"
                except HarnessError:
                    # Geckodriver may not implement this Chromium endpoint. The
                    # original browser failure remains authoritative either way.
                    pass
                try:
                    observed_origin = client.execute("return location.origin;")
                    observed_origin = (
                        canonical_origin(observed_origin)
                        if isinstance(observed_origin, str)
                        else None
                    )
                except HarnessError:
                    observed_origin = None
                failure = base_summary("browser")
                failure.update({
                    "success": False,
                    "origin": origin,
                    "observed_page_origin": observed_origin,
                    "health": health,
                    "mode": args.mode,
                    "trusted_home_auto": args.trusted_home_auto,
                    "expect_clear_bluray": args.expect_clear_bluray,
                    "headed": args.headed,
                    "linux_hevc_vaapi": linux_hevc_vaapi_report(
                        args.linux_hevc_vaapi
                    ),
                    "browser": {
                        "name": capabilities.get("browserName"),
                        "version": capabilities.get("browserVersion"),
                        "platform": capabilities.get("platformName"),
                        "accept_insecure_certificates": capabilities.get(
                            "acceptInsecureCerts", False
                        ),
                    },
                    "page_log_truncated": log_truncated,
                    "browser_console": {
                        "status": console_status,
                        "truncated": console_truncated,
                    },
                    "retained_media_payload_bytes": 0,
                })
                raise RunFailure(
                    redact_error(str(error)),
                    failure,
                    failure_logs,
                ) from error

            summary = base_summary("browser")
            summary.update({
                "origin": origin,
                "health": health,
                "mode": args.mode,
                "trusted_home_auto": args.trusted_home_auto,
                "expect_clear_bluray": args.expect_clear_bluray,
                "sector_bridge_control_present": args.mode == "sector-bridge",
                "dvd_playback_control_present": args.mode in (
                    "clear-dvd-playback",
                    "clear-dvd-sample",
                    "clear-bluray-playback",
                    "clear-bluray-sample",
                    "clear-bluray-multi-seek",
                ),
                "bluray_classification_control_present": (
                    args.mode == "bluray-classification"
                ),
                "bluray_playback_control_present": (
                    args.mode == "clear-bluray-playback"
                ),
                "bluray_sample_control_present": args.mode == "clear-bluray-sample",
                "bluray_multiseek_control_present": (
                    args.mode == "clear-bluray-multi-seek"
                ),
                "headed": args.headed,
                "linux_hevc_vaapi": linux_hevc_vaapi_report(
                    args.linux_hevc_vaapi
                ),
                "page": page_facts,
                "browser": {
                    "name": capabilities.get("browserName"),
                    "version": capabilities.get("browserVersion"),
                    "platform": capabilities.get("platformName"),
                    "accept_insecure_certificates": capabilities.get("acceptInsecureCerts", False),
                },
                "device_effect": device_effect,
                "retained_media_payload_bytes": 0,
            })
            if args.mode == "sector-bridge":
                summary["sector_bridge"] = mode_details
            elif args.mode == "bluray-classification":
                summary["bluray_classification"] = mode_details
                summary["final_screenshot"] = final_screenshot
            elif args.mode in (
                "clear-bluray-playback",
                "clear-bluray-sample",
                "clear-bluray-multi-seek",
            ):
                summary["bluray_playback"] = mode_details
            else:
                summary["dvd_playback"] = mode_details
                if args.mode == "clear-dvd-playback":
                    summary["final_screenshot"] = final_screenshot
            return summary, {}
        finally:
            try:
                client.close()
            except HarnessError:
                pass
            if process is not None and process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Bounded, local-only Raspberry Pi and real-browser LASERWEB harness"
    )
    parser.add_argument("--instance", default="drive0", help="fixed systemd instance (default: drive0)")
    parser.add_argument("--origin", help="exact LASERWEB origin with no path")
    parser.add_argument("--drive-by-id", help="exact /dev/disk/by-id optical-drive name")
    parser.add_argument("--sg-device", help="exact /dev/sgN resolved by the identity test")
    parser.add_argument("--output-dir", help="new mode-0700 artifact directory; must not exist")
    parser.add_argument(
        "--allow-loopback-http",
        action="store_true",
        help="allow explicit loopback-only dev HTTP; never permits LAN HTTP",
    )
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("plan", help="print the bounded workflow without I/O (default)")
    commands.add_parser("diagnose", help="collect metadata, unit properties, and optional HTTPS health")
    commands.add_parser("identity", help="run the existing no-command configured-drive identity test")
    inquiry_parser = commands.add_parser("inquiry", help="run the existing one-INQUIRY hardware smoke")
    inquiry_parser.add_argument("--confirm", help=f"must equal {INQUIRY_CONFIRMATION}")
    browser_parser = commands.add_parser("browser", help="run the bounded shipped-page WebDriver smoke")
    browser_parser.add_argument(
        "--browser-kind",
        dest="browser",
        choices=("chromium", "chrome", "firefox"),
        default="chromium",
    )
    browser_parser.add_argument(
        "--mode",
        choices=(
            "sector-bridge",
            "clear-dvd-playback",
            "clear-dvd-sample",
            "bluray-classification",
            "clear-bluray-playback",
            "clear-bluray-sample",
            "clear-bluray-multi-seek",
        ),
        required=True,
        help=(
            "explicitly authorize either one 2048-byte LBA-0 proof read or "
            "bounded clear DVD title-1 playback through EOF, or a fixed "
            "8-second clear-DVD sample followed by Stop, bounded read-only "
            "Blu-ray classification without playback, strict codec-matched short "
            "clear-Blu-ray playback through natural EOF, an 8-second codec-matched "
            "AVC/HEVC clear-Blu-ray sample followed by Stop, or a bounded three-position "
            "clear-Blu-ray seek/recovery qualification followed by Stop"
        ),
    )
    browser_parser.add_argument("--headed", action="store_true", help="show the fresh-profile browser window")
    browser_parser.add_argument(
        "--linux-hevc-vaapi",
        action="store_true",
        help=(
            "Chromium/Chrome only: add the fixed Linux clear-HEVC WebCodecs "
            "qualification flags; does not assert which decode backend is used"
        ),
    )
    browser_parser.add_argument(
        "--expect-clear-bluray",
        action="store_true",
        help=(
            "in bluray-classification mode, fail unless the bounded parser reports "
            "a clear Blu-ray (cataloged or uncataloged)"
        ),
    )
    browser_parser.add_argument(
        "--trusted-home-auto",
        action="store_true",
        help=(
            "require trusted-home auto-admission and skip the one-use pairing form; "
            "disabled by default"
        ),
    )
    return parser


def dispatch(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, str]]:
    if args.command == "plan":
        return plan(args)
    if args.command == "diagnose":
        return diagnose(args)
    if args.command == "identity":
        return identity(args)
    if args.command == "inquiry":
        return inquiry(args)
    if args.command == "browser":
        return browser(args)
    raise HarnessError(f"unsupported command {args.command}")


def redact_error(value: str) -> str:
    pair_code = os.environ.get("LASERWEB_PAIR_CODE", "")
    return redact_secret(value, pair_code)


def main(arguments: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(arguments)
    if args.command is None:
        args.command = "plan"
    sink: ArtifactSink | None = None
    try:
        validate_instance(args.instance)
        if args.command == "plan" and args.output_dir is not None:
            raise HarnessError("plan performs no writes; omit --output-dir")
        if args.command != "plan" and hasattr(os, "geteuid") and os.geteuid() == 0:
            raise HarnessError("operational harness commands refuse to run as root")
        sink = ArtifactSink(args.output_dir)
        summary, logs = dispatch(args)
        sink.emit(summary, logs)
        return 0
    except RunFailure as error:
        if sink is not None:
            failure = dict(error.summary)
            failure["error"] = redact_error(str(error))
            sink.emit(failure, error.logs)
        print(f"harness failed: {redact_error(str(error))}", file=sys.stderr)
        return 1
    except (HarnessError, OSError) as error:
        message = redact_error(str(error))
        if sink is not None:
            sink.emit({**base_summary(args.command), "success": False, "error": message})
        print(f"harness refused: {message}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
