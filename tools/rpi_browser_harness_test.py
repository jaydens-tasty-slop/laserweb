#!/usr/bin/env python3

import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock


MODULE_PATH = Path(__file__).with_name("rpi_browser_harness.py")
SPEC = importlib.util.spec_from_file_location("rpi_browser_harness", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
harness = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(harness)


def short_dvd_control_snapshot(state="passed"):
    return {
        "playbackButtonState": state,
        "playbackState": "Playback complete",
        "positionMS": 1200,
        "durationMS": 1200,
        "currentText": "0:01",
        "durationText": "0:01",
        "fastForwardDisabled": True,
        "scrubberDisabled": True,
        "titleDisabled": False,
        "titleCount": 1,
        "titleValue": 1,
        "titleText": "Title 1",
        "titleVisibility": "visible",
        "previousDisabled": True,
        "nextDisabled": True,
        "fullscreenDisabled": False,
        "fullscreen": False,
        "controlsHidden": False,
        "controlsVisibility": "visible",
        "fullscreenFocused": False,
        "autoHideMS": 3000,
    }


def bluray_debug_document(stage="initial"):
    counters = {
        "videoPacketsDemuxed": 10,
        "videoChunksSubmitted": 10,
        "videoFramesDecoded": 8,
        "videoFramesTransferred": 8,
        "videoFramesWorkerDropped": 0,
        "videoFramesReceived": 8,
        "videoFramesRendered": 8,
        "videoFramesMainDropped": 0,
        "videoFramesClosed": 8,
        "videoDecodeErrors": 0,
        "videoPTSRegressions": 0,
        "audioFramesDecoded": 40,
        "audioSamplesDecoded": 368_640,
        "audioFramesScheduled": 35,
        "audioSamplesScheduled": 322_560,
        "audioFramesEnded": 5,
        "audioSamplesEnded": 46_080,
        "audioDecodeErrors": 0,
        "audioUnderruns": 0,
        "wsBytesSent": 100_000,
        "wsBytesReceived": 2_000_000,
        "scsiExecSent": 100,
        "scsiResultsReceived": 100,
        "transportErrors": 0,
        "dataInBytes": 1_500_000,
    }
    gauges = {
        "videoDecodeQueueSize": 2,
        "videoEncodedBytesQueued": 1_048_576,
        "videoFramesPending": 2,
        "videoFramesOutstanding": 3,
        "videoMainQueueSize": 0,
        "audioFramesPending": 30,
        "audioBufferedMilliseconds": 960,
        "wsBufferedBytes": 0,
        "wasmHeapBytes": 64 * 1024 * 1024,
        "retainedMediaPayloadBytes": 0,
    }
    peaks = {
        "videoDecodeQueueSize": 4,
        "videoEncodedBytesQueued": 8 * 1024 * 1024,
        "videoFramesPending": 6,
        "videoFramesOutstanding": 8,
        "videoMainQueueSize": 2,
        "audioFramesPending": 32,
        "audioBufferedMilliseconds": 1024,
        "wsBufferedBytes": 16 * 1024,
        "wasmHeapBytes": 96 * 1024 * 1024,
        "retainedMediaPayloadBytes": 0,
    }
    states = {
        "transport": "ready",
        "app": "bluray-playback",
        "playback": "playing",
        "pipelineStage": "demux-decode",
        "decoder": "configured",
        "decoderConfigSupported": True,
        "decoderCanaryPassed": True,
        "audioContext": "running",
    }
    if stage in {"sampled", "terminal"}:
        counters.update({
            "videoPacketsDemuxed": 220,
            "videoChunksSubmitted": 210,
            "videoFramesDecoded": 201,
            "videoFramesTransferred": 201,
            "videoFramesReceived": 201,
            "videoFramesRendered": 200,
            "videoFramesMainDropped": 1,
            "videoFramesClosed": 201,
            "audioFramesDecoded": 300,
            "audioSamplesDecoded": 2_764_800,
            "audioFramesScheduled": 285,
            "audioSamplesScheduled": 2_626_560,
            "audioFramesEnded": 245,
            "audioSamplesEnded": 2_257_920,
            "wsBytesSent": 165_536,
            "wsBytesReceived": 2_000_000 + 34 * 1024 * 1024,
            "scsiExecSent": 500,
            "scsiResultsReceived": 500,
            "dataInBytes": 1_500_000 + 32 * 1024 * 1024,
        })
    if stage == "terminal":
        counters.update({
            "videoPacketsDemuxed": 221,
            "videoChunksSubmitted": 211,
            "videoFramesDecoded": 202,
            "videoFramesWorkerDropped": 1,
        })
        states.update({
            "transport": "idle",
            "app": "idle",
            "playback": "stopped",
            "pipelineStage": "idle",
            "decoder": "closed",
        })
        gauges = dict.fromkeys(gauges, 0)
        gauges["wasmHeapBytes"] = 64 * 1024 * 1024
    return {
        "version": 1,
        "stream": {
            "kind": "clear-bluray",
            "container": "bluray-m2ts",
            "decoderBackend": "webcodecs-h264",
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
        },
        "states": states,
        "counters": counters,
        "gauges": gauges,
        "peaks": peaks,
    }


def bluray_hevc_debug_document(
    stage="initial", *, frame_rate_numerator=24, frame_rate_denominator=1,
    coded_width=3840, coded_height=2160, decoder_backend="webcodecs-hevc"
):
    document = bluray_debug_document(stage)
    document["stream"].update({
        "decoderBackend": decoder_backend,
        "videoCodec": "hevc",
        "profileSpace": 0,
        "tierFlag": 1,
        "profileIDC": 2,
        "compatibilityByte": 0,
        "compatibilityFlags": 4,
        "constraintIndicatorFlags": "900000000000",
        "levelIDC": 153,
        "codedWidth": coded_width,
        "codedHeight": coded_height,
        "pixelFormat": "yuv420p10le",
        "bitDepth": 10,
        "scanMode": "progressive",
        "displayAspectRatio": {"numerator": 16, "denominator": 9},
        "fieldOrder": "progressive",
        "dynamicRangeType": 0,
        "colorSpace": 2,
        "crFlag": False,
        "hdrPlusFlag": False,
        "frameRateNumerator": frame_rate_numerator,
        "frameRateDenominator": frame_rate_denominator,
        "avgFrameRateNumerator": frame_rate_numerator,
        "avgFrameRateDenominator": frame_rate_denominator,
        "realFrameRateNumerator": frame_rate_numerator,
        "realFrameRateDenominator": frame_rate_denominator,
    })
    if stage == "sampled" and frame_rate_numerator / frame_rate_denominator > 30:
        rendered_delta = round(
            harness.BLURAY_SAMPLE_SECONDS
            * frame_rate_numerator
            / frame_rate_denominator
        )
        initial = bluray_debug_document("initial")["counters"]
        document["counters"].update({
            "videoPacketsDemuxed": initial["videoPacketsDemuxed"] + rendered_delta,
            "videoChunksSubmitted": initial["videoChunksSubmitted"] + rendered_delta,
            "videoFramesDecoded": initial["videoFramesDecoded"] + rendered_delta,
            "videoFramesTransferred": initial["videoFramesTransferred"] + rendered_delta,
            "videoFramesReceived": initial["videoFramesReceived"] + rendered_delta,
            "videoFramesRendered": initial["videoFramesRendered"] + rendered_delta,
            "videoFramesClosed": initial["videoFramesClosed"] + rendered_delta,
            "videoFramesMainDropped": initial["videoFramesMainDropped"],
        })
    return document


def encoded_bluray_debug_document(stage="initial"):
    return json.dumps(bluray_debug_document(stage), separators=(",", ":"), sort_keys=True)


class ValidationTests(unittest.TestCase):
    def test_reference_deployment_has_one_process_and_exact_device_gate(self):
        repository = MODULE_PATH.parent.parent
        service = (repository / "deploy/systemd/laserwebd@.service").read_text()
        self.assertEqual(service.count("ExecStart="), 1)
        self.assertIn("ExecStart=/usr/local/bin/laserwebd", service)
        self.assertIn("DevicePolicy=closed", service)
        self.assertIn("PrivateDevices=no", service)
        self.assertNotIn("laserweb-broker", service)
        self.assertFalse((repository / "deploy/systemd/laserweb-broker@.service").exists())
        self.assertFalse((repository / "deploy/systemd/laserweb-broker@.socket").exists())

    def test_instance_and_unit_names_are_bounded(self):
        self.assertEqual(
            harness.unit_names("drive0"),
            ("laserwebd@drive0.service",),
        )
        for bad in ("", "../drive0", "drive@0", "x" * 65, "-drive"):
            with self.subTest(bad=bad), self.assertRaises(harness.HarnessError):
                harness.validate_instance(bad)

    def test_origin_allows_only_home_addresses_and_explicit_loopback_http(self):
        self.assertEqual(
            harness.validate_origin("https://192.168.1.4:8443", resolve=False),
            "https://192.168.1.4:8443",
        )
        self.assertEqual(
            harness.validate_origin(
                "http://127.0.0.1:8080", allow_loopback_http=True, resolve=False
            ),
            "http://127.0.0.1:8080",
        )
        rejected = (
            "http://192.168.1.4:8080",
            "http://127.0.0.1:8080",
            "https://8.8.8.8",
            "https://user@192.168.1.4",
            "https://192.168.1.4/path",
            "https://192.168.1.4?query",
        )
        for origin in rejected:
            with self.subTest(origin=origin), self.assertRaises(harness.HarnessError):
                harness.validate_origin(origin, resolve=False)

    def test_device_paths_are_exact_and_non_general(self):
        by_id = "/dev/disk/by-id/ata-EXACT_OPTICAL"
        self.assertEqual(harness.validate_by_id(by_id), by_id)
        self.assertEqual(harness.validate_sg_device("/dev/sg0"), "/dev/sg0")
        self.assertEqual(harness.validate_sg_device("/dev/sg17"), "/dev/sg17")
        for path in ("/dev/sr0", "/dev/disk/by-id/../sr0", by_id + "/", "relative"):
            with self.subTest(path=path), self.assertRaises(harness.HarnessError):
                harness.validate_by_id(path)
        for path in ("/dev/sg", "/dev/sg01", "/dev/sda", "/dev/sg0/extra"):
            with self.subTest(path=path), self.assertRaises(harness.HarnessError):
                harness.validate_sg_device(path)

    def test_origin_comparison_normalizes_case_and_default_port(self):
        self.assertEqual(
            harness.canonical_origin("https://LASERWEB.local:443"),
            "https://laserweb.local",
        )
        self.assertEqual(
            harness.canonical_origin("https://[fd00::1]:8443"),
            "https://[fd00::1]:8443",
        )


class SafetyPrimitiveTests(unittest.TestCase):
    def test_secret_redaction_is_a_noop_for_an_empty_secret(self):
        message = "401 /api/v1/session\n404 /favicon.ico\n"
        self.assertEqual(harness.redact_secret(message, ""), message)
        self.assertEqual(
            harness.redact_secret("before PAIR-CODE after", "PAIR-CODE"),
            "before [REDACTED] after",
        )

    def test_environment_scrubs_secrets_and_pair_code(self):
        with mock.patch.dict(
            os.environ,
            {
                "SAFE_NAME": "kept",
                "LASERWEB_PAIR_CODE": "remove",
                "API_TOKEN": "remove",
                "PASSWORD_FILE": "remove",
            },
            clear=True,
        ):
            result = harness.scrub_environment({"FIXED": "value"})
        self.assertEqual(result["SAFE_NAME"], "kept")
        self.assertEqual(result["FIXED"], "value")
        self.assertEqual(result["LC_ALL"], "C")
        self.assertNotIn("LASERWEB_PAIR_CODE", result)
        self.assertNotIn("API_TOKEN", result)
        self.assertNotIn("PASSWORD_FILE", result)

    def test_capture_is_bounded_and_utf8_safe(self):
        text, truncated = harness.bounded_text(b"abcdef", 3)
        self.assertEqual(text, "abc")
        self.assertTrue(truncated)
        text, truncated = harness.bounded_text(b"ok")
        self.assertEqual(text, "ok")
        self.assertFalse(truncated)

    def test_fixed_command_drain_retains_at_most_the_hard_cap(self):
        class FakeProcess:
            def __init__(self):
                self.stdout = io.BytesIO(b"x" * (harness.MAX_CAPTURE_BYTES + 4096))
                self.returncode = 0
                self.pid = 123

            def wait(self, timeout=None):
                return self.returncode

        with mock.patch.object(harness.subprocess, "Popen", return_value=FakeProcess()):
            result = harness.run_command(["fixed-command"], timeout=1)
        self.assertEqual(len(result["output"].encode()), harness.MAX_CAPTURE_BYTES)
        self.assertTrue(result["output_truncated"])

    def test_fixed_command_drain_reports_reader_failure(self):
        class BrokenStream:
            def read(self, _size):
                raise OSError("synthetic read failure")

        class FakeProcess:
            def __init__(self):
                self.stdout = BrokenStream()
                self.returncode = 0
                self.pid = 123

            def wait(self, timeout=None):
                return self.returncode

        with mock.patch.object(harness.subprocess, "Popen", return_value=FakeProcess()):
            with self.assertRaisesRegex(harness.HarnessError, "output drain failed"):
                harness.run_command(["fixed-command"], timeout=1)

    def test_artifacts_are_new_and_private(self):
        with tempfile.TemporaryDirectory() as parent:
            target = Path(parent, "run")
            sink = harness.ArtifactSink(str(target))
            with contextlib.redirect_stdout(io.StringIO()):
                sink.emit({"success": True}, {"identity": "bounded\n"})
            self.assertEqual(target.stat().st_mode & 0o777, 0o700)
            self.assertEqual((target / "summary.json").stat().st_mode & 0o777, 0o600)
            self.assertEqual((target / "identity.log").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(harness.HarnessError):
                harness.ArtifactSink(str(target))

    def test_final_screenshot_is_a_private_bounded_artifact(self):
        png = b"\x89PNG\r\n\x1a\nsynthetic"
        client = mock.Mock()
        client.screenshot.return_value = png
        with tempfile.TemporaryDirectory() as parent:
            target = Path(parent, "run")
            sink = harness.ArtifactSink(str(target))
            result = harness.save_final_screenshot(client, str(target))
            with contextlib.redirect_stdout(io.StringIO()):
                sink.emit({"success": True, "final_screenshot": result})
            self.assertEqual((target / "browser-final.png").read_bytes(), png)
            self.assertEqual((target / "browser-final.png").stat().st_mode & 0o777, 0o600)
            persisted = __import__("json").loads((target / "summary.json").read_text())
            self.assertIn("browser-final.png", persisted["artifacts"])
            with self.assertRaises(OSError):
                harness.save_final_screenshot(client, str(target))


class BrowserContractTests(unittest.TestCase):
    def test_driver_wait_requires_explicit_true_ready_status(self):
        class FakeClient:
            def __init__(self):
                self.responses = iter(({}, {"ready": None}, {"ready": True}))

            def request(self, _method, _path, timeout=None):
                return next(self.responses)

        process = mock.Mock()
        process.poll.return_value = None
        harness.wait_for_driver(FakeClient(), process, timeout=1)
        self.assertEqual(process.poll.call_count, 3)

    def test_sector_bridge_contract_matches_shipped_control(self):
        self.assertEqual(
            harness.SELECTORS["sector_bridge"], '[data-harness="sector-bridge-smoke"]'
        )
        self.assertEqual(
            harness.SELECTORS["diagnostics"],
            '[data-diagnostics-panel][data-reveal-hook="secret-sequence"]',
        )
        self.assertEqual(
            harness.DIAGNOSTIC_UNLOCK_KEYS,
            (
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
            ),
        )
        self.assertEqual(harness.SECTOR_BRIDGE_LOG_MARKER, "SECTOR BRIDGE READY")
        self.assertEqual(harness.SECTOR_BRIDGE_STATE_MARKER, "sector bridge ready")

    def test_dvd_playback_contract_matches_shipped_control(self):
        self.assertEqual(harness.SELECTORS["pairing"], "#pairing")
        self.assertEqual(
            harness.SELECTORS["dvd_playback"],
            '[data-harness="clear-dvd-playback"]',
        )
        self.assertEqual(harness.DVD_PLAYBACK_READY_MARKER, "PLAYBACK READY")
        self.assertEqual(harness.DVD_PLAYBACK_COMPLETE_MARKER, "PLAYBACK COMPLETE")
        self.assertEqual(harness.SELECTORS["dvd_stop"], "#stop-playback")
        self.assertEqual(harness.SELECTORS["playback_state"], "#playback-state")
        self.assertEqual(harness.SELECTORS["player"], "#player")
        self.assertEqual(harness.SELECTORS["dvd_fast_forward"], "#fast-forward")
        self.assertEqual(harness.SELECTORS["dvd_scrubber"], "#playback-scrubber")
        self.assertEqual(harness.SELECTORS["dvd_title"], "#title-select")
        self.assertEqual(harness.SELECTORS["dvd_previous_title"], "#previous-title")
        self.assertEqual(harness.SELECTORS["dvd_next_title"], "#next-title")
        self.assertEqual(harness.SELECTORS["dvd_fullscreen"], "#fullscreen")
        self.assertEqual(harness.SELECTORS["dvd_controls"], ".player-controls")
        self.assertEqual(harness.SELECTORS["protected_warning"], "#protected-disc-warning")
        self.assertEqual(harness.SELECTORS["protected_copy"], "#protected-disc-copy")
        self.assertEqual(harness.BLURAY_CLASSIFIED_MARKER, "BLURAY CLASSIFIED")

    def test_bluray_classification_log_accepts_only_bounded_semantic_results(self):
        protected_log = (
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":false,"cataloged":false,"protectedOrUnsupported":true,'
            '"titleCount":-1,"mainTitle":-1}\n'
        )
        self.assertEqual(
            harness.bluray_classification_details(protected_log),
            {
                "kind": "bluray",
                "outcome": "protected-or-unsupported",
                "clear": False,
                "cataloged": False,
                "protected_or_unsupported": True,
                "title_count": -1,
                "main_title": -1,
            },
        )
        clear_log = (
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":true,"cataloged":true,"protectedOrUnsupported":false,'
            '"titleCount":3,"mainTitle":1}\n'
        )
        clear = harness.bluray_classification_details(clear_log)
        self.assertEqual(clear["outcome"], "clear-playback-unavailable")
        self.assertEqual(clear["title_count"], 3)
        self.assertEqual(clear["main_title"], 1)

        malformed = (
            protected_log + protected_log,
            protected_log.replace('"mainTitle":-1', '"mainTitle":-1,"extra":0'),
            protected_log.replace('"clear":false', '"clear":0'),
            protected_log.replace('"cataloged":false', '"cataloged":true')
            .replace('"titleCount":-1', '"titleCount":1')
            .replace('"mainTitle":-1', '"mainTitle":0'),
            clear_log.replace('"titleCount":3', '"titleCount":10000'),
            clear_log.replace('"protectedOrUnsupported":false', '"protectedOrUnsupported":true'),
            protected_log + '2026-01-01T00:00:02Z PLAYBACK READY {}\n',
            protected_log + '2026-01-01T00:00:02Z DVD TITLE OPEN {}\n',
        )
        for value in malformed:
            with self.subTest(value=value), self.assertRaises(harness.HarnessError):
                harness.bluray_classification_details(value)

    def test_clear_bluray_expectation_accepts_cataloged_or_uncataloged_clear_only(self):
        clear_cataloged = harness.bluray_classification_details(
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":true,"cataloged":true,"protectedOrUnsupported":false,'
            '"titleCount":3,"mainTitle":1}\n'
        )
        clear_uncataloged = harness.bluray_classification_details(
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":true,"cataloged":false,"protectedOrUnsupported":false,'
            '"titleCount":-1,"mainTitle":-1}\n'
        )
        protected = harness.bluray_classification_details(
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":false,"cataloged":false,"protectedOrUnsupported":true,'
            '"titleCount":-1,"mainTitle":-1}\n'
        )

        for classification in (clear_cataloged, clear_uncataloged):
            harness.require_clear_bluray_classification(
                classification, required=True
            )
        harness.require_clear_bluray_classification(protected, required=False)
        with self.assertRaisesRegex(harness.HarnessError, "expected a clear Blu-ray"):
            harness.require_clear_bluray_classification(protected, required=True)
        with self.assertRaisesRegex(harness.HarnessError, "must be boolean"):
            harness.require_clear_bluray_classification(
                clear_cataloged, required=1
            )

    def test_bluray_sample_marker_has_bounded_backend_and_classification_is_isolated(self):
        value = (
            '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
            '{"clear":true,"cataloged":true,"protectedOrUnsupported":false,'
            '"titleCount":2,"mainTitle":0}\n'
            '2026-01-01T00:00:02Z BLURAY PLAYBACK READY '
            '{"kind":"clear-bluray","title":1,'
            '"decoderBackend":"webcodecs-h264"}\n'
        )
        classification = harness.bluray_sample_classification_details(value)
        ready = harness.bluray_playback_ready_details(value)
        self.assertEqual(classification["main_title"], 0)
        self.assertEqual(ready["decoderBackend"], "webcodecs-h264")
        fallback = harness.bluray_playback_ready_details(
            value.replace("webcodecs-h264", "ffmpeg-wasm-h264")
        )
        self.assertEqual(fallback["decoderBackend"], "ffmpeg-wasm-h264")
        hevc = harness.bluray_playback_ready_details(
            value.replace("webcodecs-h264", "webcodecs-hevc")
        )
        self.assertEqual(hevc["decoderBackend"], "webcodecs-hevc")
        with self.assertRaisesRegex(harness.HarnessError, "required webcodecs-h264"):
            harness.bluray_playback_ready_details(
                value.replace("webcodecs-h264", "ffmpeg-wasm-h264"),
                required_decoder_backend="webcodecs-h264",
            )
        with self.assertRaisesRegex(harness.HarnessError, "backend is invalid"):
            harness.bluray_playback_ready_details(
                value, required_decoder_backend="not-a-decoder"
            )
        with self.assertRaisesRegex(harness.HarnessError, "unexpectedly reported"):
            harness.bluray_classification_details(value)

        rejected = (
            value.replace("webcodecs-h264", "ffmpeg-wasm"),
            value.replace('"title":1', '"title":true'),
            value
            + '2026-01-01T00:00:03Z BLURAY PLAYBACK READY '
            '{"kind":"clear-bluray","title":1,'
            '"decoderBackend":"webcodecs-h264"}\n',
            value + '2026-01-01T00:00:03Z DVD TITLE OPEN {}\n',
            value + '2026-01-01T00:00:03Z PLAYBACK READY '
            '{"kind":"clear-dvd","title":1}\n',
        )
        for malformed in rejected:
            with self.subTest(malformed=malformed), self.assertRaises(harness.HarnessError):
                harness.bluray_playback_ready_details(malformed)

    def test_bluray_natural_completion_is_explicit_typed_and_ordered(self):
        ready = (
            '2026-01-01T00:00:01Z BLURAY PLAYBACK READY '
            '{"kind":"clear-bluray","title":1,'
            '"decoderBackend":"webcodecs-hevc"}\n'
        )
        complete = (
            '2026-01-01T00:00:02Z PLAYBACK COMPLETE '
            '{"kind":"clear-bluray","title":1}\n'
        )
        expected_ready = {
            "kind": "clear-bluray",
            "title": 1,
            "decoderBackend": "webcodecs-hevc",
        }
        details = harness.bluray_playback_completion_details(
            ready + complete, expected_ready=expected_ready
        )
        self.assertTrue(details["complete"])
        self.assertEqual(details["decoder_backend"], "webcodecs-hevc")

        # The fixed-duration sample remains fail-closed on natural EOF.
        with self.assertRaisesRegex(harness.HarnessError, "unexpectedly reported"):
            harness.bluray_playback_ready_details(ready + complete)

        for malformed in (
            complete + ready,
            ready + complete + complete,
            ready + complete.replace("clear-bluray", "clear-dvd"),
            ready + complete.replace('"title":1', '"title":2'),
            ready.replace("webcodecs-hevc", "ffmpeg-wasm-hevc") + complete,
        ):
            with self.subTest(malformed=malformed), self.assertRaises(
                harness.HarnessError
            ):
                harness.bluray_playback_completion_details(
                    malformed, expected_ready=expected_ready
                )

    def test_bluray_multiseek_ready_epochs_require_one_stable_ready_per_seek(self):
        ready = (
            '2026-01-01T00:00:01Z BLURAY PLAYBACK READY '
            '{"kind":"clear-bluray","title":1,'
            '"decoderBackend":"webcodecs-h264"}\n'
        )

        def seek(index):
            return (
                f"2026-01-01T00:00:0{index + 1}Z PLAYBACK SEEK REQUEST "
                f'{{"mediaKind":"bluray","title":1,"playbackEpoch":{index + 1}}}\n'
            )

        events = [ready]
        for index in range(1, 4):
            events.extend((seek(index), ready))
        value = "".join(events)
        expected_ready = {
            "kind": "clear-bluray",
            "title": 1,
            "decoderBackend": "webcodecs-h264",
        }

        details = harness.bluray_multi_seek_ready_epoch_details(
            value,
            expected_ready=expected_ready,
            expected_seek_count=3,
        )
        self.assertEqual(details["ready_epoch_count"], 4)
        self.assertEqual(details["successful_seek_count"], 3)
        self.assertTrue(details["one_ready_per_epoch"])
        self.assertTrue(details["metadata_stable"])
        with self.assertRaisesRegex(harness.HarnessError, "duplicated"):
            harness.bluray_playback_ready_details(value)

        rejected = (
            "".join(events[:-1]),
            "".join((ready, ready, *events[1:])),
            "".join((ready, seek(1), seek(2), ready, *events[4:])),
            value.rsplit(ready, 1)[0]
            + ready.replace('"title":1', '"title":2'),
            value.rsplit(ready, 1)[0]
            + ready.replace("webcodecs-h264", "ffmpeg-wasm-h264"),
        )
        for malformed in rejected:
            with self.subTest(malformed=malformed), self.assertRaises(
                harness.HarnessError
            ):
                harness.bluray_multi_seek_ready_epoch_details(
                    malformed,
                    expected_ready=expected_ready,
                    expected_seek_count=3,
                )

        for invalid_count in (False, 0, 4):
            with self.subTest(invalid_count=invalid_count), self.assertRaisesRegex(
                harness.HarnessError, "count is invalid"
            ):
                harness.bluray_multi_seek_ready_epoch_details(
                    value,
                    expected_ready=expected_ready,
                    expected_seek_count=invalid_count,
                )

    def test_bluray_debug_snapshot_requires_supported_pipeline_metadata_and_bounds(self):
        snapshot = harness.parse_bluray_debug_snapshot(encoded_bluray_debug_document())
        self.assertEqual(snapshot["stream"]["decoderBackend"], "webcodecs-h264")
        self.assertEqual(snapshot["stream"]["codedWidth"], 1920)
        self.assertEqual(snapshot["stream"]["scanMode"], "progressive")
        self.assertEqual(
            snapshot["stream"]["displayAspectRatio"],
            {"numerator": 16, "denominator": 9},
        )
        self.assertEqual(snapshot["stream"]["audioChannelLayoutMask"], 0x60F)
        harness.require_bluray_playing_snapshot(snapshot)
        harness.require_physical_bluray_canary_stream(snapshot)

        fallback_document = bluray_debug_document()
        fallback_document["stream"]["decoderBackend"] = "ffmpeg-wasm-h264"
        fallback = harness.parse_bluray_debug_snapshot(json.dumps(fallback_document))
        self.assertEqual(fallback["stream"]["decoderBackend"], "ffmpeg-wasm-h264")
        harness.require_physical_bluray_canary_stream(fallback)

        mutations = []
        for mutate in (
            lambda value: value["stream"].update(decoderBackend="ffmpeg-wasm"),
            lambda value: value["stream"].update(decoderBackend="webcodecs-hevc"),
            lambda value: value["stream"].update(profileSpace=1),
            lambda value: value["stream"].update(tierFlag=1),
            lambda value: value["stream"].update(compatibilityFlags=4),
            lambda value: value["stream"].update(
                constraintIndicatorFlags="900000000000"
            ),
            lambda value: value["stream"].update(dynamicRangeType=1),
            lambda value: value["stream"].update(crFlag=True),
            lambda value: value["stream"].update(hdrPlusFlag=True),
            lambda value: value["stream"].update(codedWidth=1280),
            lambda value: value["stream"].update(scanMode="segmented-frame"),
            lambda value: value["stream"].pop("scanMode"),
            lambda value: value["stream"].update(fieldOrder="top-first"),
            lambda value: value["stream"].update(frameRateNumerator=True),
            lambda value: value["stream"].update(avgFrameRateNumerator=24000),
            lambda value: value["stream"].update(
                displayAspectRatio={"numerator": 3, "denominator": 2}
            ),
            lambda value: value["stream"]["displayAspectRatio"].update(payload="forbidden"),
            lambda value: value["stream"].update(payload=b"payload".hex()),
            lambda value: value["counters"].update(videoFramesDecoded=True),
            lambda value: value["gauges"].update(videoDecodeQueueSize=5),
            lambda value: value["peaks"].update(wasmHeapBytes=192 * 1024 * 1024 + 1),
            lambda value: value["peaks"].update(retainedMediaPayloadBytes=1),
            lambda value: value.update(extra="not allowed"),
        ):
            candidate = bluray_debug_document()
            mutate(candidate)
            mutations.append(candidate)
        mutations.append("{" + "x" * harness.MAX_BLURAY_DEBUG_SNAPSHOT_CHARACTERS + "}")
        for malformed in mutations:
            encoded = malformed if isinstance(malformed, str) else json.dumps(malformed)
            with self.subTest(encoded=encoded[:80]), self.assertRaises(harness.HarnessError):
                harness.parse_bluray_debug_snapshot(encoded)

    def test_hevc_uhd_debug_snapshot_accepts_both_rasters_all_six_cadences_and_strict_profile(self):
        self.assertEqual(len(harness.BLURAY_ULTRA_HD_VIDEO_MODES), 12)
        for width, height, _, numerator, denominator in harness.BLURAY_ULTRA_HD_VIDEO_MODES:
            with self.subTest(raster=(width, height), rate=(numerator, denominator)):
                document = bluray_hevc_debug_document(
                    frame_rate_numerator=numerator,
                    frame_rate_denominator=denominator,
                    coded_width=width,
                    coded_height=height,
                )
                snapshot = harness.parse_bluray_debug_snapshot(json.dumps(document))
                self.assertEqual(snapshot["stream"]["decoderBackend"], "webcodecs-hevc")
                self.assertEqual(snapshot["stream"]["videoCodec"], "hevc")
                self.assertEqual(snapshot["stream"]["profileIDC"], 2)
                self.assertEqual(snapshot["stream"]["bitDepth"], 10)
                harness.require_qualified_bluray_stream(snapshot)
                with self.assertRaisesRegex(
                    harness.HarnessError, "physical 1080p24 canary"
                ):
                    harness.require_physical_bluray_canary_stream(snapshot)

        software = bluray_hevc_debug_document(decoder_backend="ffmpeg-wasm-hevc")
        snapshot = harness.parse_bluray_debug_snapshot(json.dumps(software))
        harness.require_qualified_bluray_stream(snapshot)

        for mutate in (
            lambda value: value["stream"].update(decoderBackend="webcodecs-h264"),
            lambda value: value["stream"].update(decoderBackend="ffmpeg-wasm-h264"),
            lambda value: value["stream"].update(tierFlag=0),
            lambda value: value["stream"].update(levelIDC=150),
            lambda value: value["stream"].update(profileSpace=1),
            lambda value: value["stream"].update(profileIDC=1),
            lambda value: value["stream"].update(compatibilityByte=1),
            lambda value: value["stream"].update(compatibilityFlags=0),
            lambda value: value["stream"].update(
                constraintIndicatorFlags="90000000000a"
            ),
            lambda value: value["stream"].update(pixelFormat="yuv420p"),
            lambda value: value["stream"].update(bitDepth=8),
            lambda value: value["stream"].update(dynamicRangeType=2),
            lambda value: value["stream"].update(scanMode="interlaced"),
            lambda value: value["stream"].update(codedWidth=1920),
        ):
            document = bluray_hevc_debug_document()
            mutate(document)
            with self.subTest(stream=document["stream"]), self.assertRaises(
                harness.HarnessError
            ):
                harness.parse_bluray_debug_snapshot(json.dumps(document))

    def test_conventional_bluray_matrix_covers_all_five_rasters_and_exact_modes(self):
        self.assertEqual(len(harness.BLURAY_CONVENTIONAL_VIDEO_MODES), 14)
        self.assertEqual(
            {(width, height) for width, height, *_ in harness.BLURAY_CONVENTIONAL_VIDEO_MODES},
            {(1920, 1080), (1440, 1080), (1280, 720), (720, 480), (720, 576)},
        )
        for width, height, scan, numerator, denominator in harness.BLURAY_CONVENTIONAL_VIDEO_MODES:
            with self.subTest(mode=(width, height, scan, numerator, denominator)):
                self.assertTrue(harness.is_conventional_bluray_video_mode(
                    width, height, scan, numerator * 2, denominator * 2
                ))
        for mode in (
            (1920, 1080, "progressive", 25, 1),
            (1920, 1080, "interlaced", 24, 1),
            (1280, 720, "interlaced", 30000, 1001),
            (720, 480, "progressive", 60000, 1001),
            (3840, 2160, "progressive", 24, 1),
            (1920, 1080, [], 24, 1),
        ):
            with self.subTest(mode=mode):
                self.assertFalse(harness.is_conventional_bluray_video_mode(*mode))

    def test_debug_parser_is_mode_generic_but_physical_canary_remains_1080p24(self):
        for width, height, scan, numerator, denominator in (
            (1280, 720, "progressive", 60000, 1001),
            (720, 480, "interlaced", 30000, 1001),
        ):
            document = bluray_debug_document()
            document["stream"].update({
                "codedWidth": width,
                "codedHeight": height,
                "scanMode": scan,
                "displayAspectRatio": {"numerator": 16, "denominator": 9},
                "fieldOrder": "tt" if scan == "interlaced" else "unknown",
                "frameRateNumerator": numerator,
                "frameRateDenominator": denominator,
                "avgFrameRateNumerator": numerator * (2 if scan == "interlaced" else 1),
                "avgFrameRateDenominator": denominator,
                "realFrameRateNumerator": numerator,
                "realFrameRateDenominator": denominator,
            })
            snapshot = harness.parse_bluray_debug_snapshot(json.dumps(document))
            self.assertEqual(snapshot["stream"]["codedWidth"], width)
            with self.assertRaisesRegex(harness.HarnessError, "physical 1080p24 canary"):
                harness.require_physical_bluray_canary_stream(snapshot)

    def test_debug_parser_accepts_exact_display_aspects_and_interlaced_rate_forms(self):
        for width, height, numerator, denominator in (
            (1920, 1080, 32, 18),
            (720, 480, 4, 3),
            (720, 576, 32, 18),
        ):
            with self.subTest(raster=(width, height), aspect=(numerator, denominator)):
                self.assertTrue(
                    harness.is_conventional_bluray_display_aspect(
                        width, height, numerator, denominator
                    )
                )
        for bad in (
            (1920, 1080, 4, 3),
            (1280, 720, 3, 2),
            (720, 480, True, 3),
            (720, 576, 16, 0),
            (3840, 2160, 16, 9),
        ):
            with self.subTest(bad=bad):
                self.assertFalse(harness.is_conventional_bluray_display_aspect(*bad))

        interlaced = bluray_debug_document()
        interlaced["stream"].update({
            "codedWidth": 1920,
            "codedHeight": 1080,
            "scanMode": "interlaced",
            "fieldOrder": "unknown",
            "frameRateNumerator": 30000,
            "frameRateDenominator": 1001,
            "avgFrameRateNumerator": 60000,
            "avgFrameRateDenominator": 1001,
            "realFrameRateNumerator": 30000,
            "realFrameRateDenominator": 1001,
        })
        parsed = harness.parse_bluray_debug_snapshot(json.dumps(interlaced))
        self.assertEqual(parsed["stream"]["scanMode"], "interlaced")
        self.assertEqual(parsed["stream"]["fieldOrder"], "unknown")

    def test_bluray_sample_metrics_require_real_frames_pcm_and_transport(self):
        initial = harness.parse_bluray_debug_snapshot(encoded_bluray_debug_document("initial"))
        sampled = harness.parse_bluray_debug_snapshot(encoded_bluray_debug_document("sampled"))
        result = harness.validate_bluray_sample_delta(initial, sampled)
        self.assertEqual(result["video_frames_rendered"], 192)
        self.assertEqual(result["audio_samples_scheduled"], 2_304_000)
        self.assertEqual(result["audio_samples_ended"], 2_211_840)
        self.assertEqual(result["audio_worker_snapshot_lag_frames"], 0)
        self.assertEqual(result["scsi_commands_sent"], 400)

        hevc_initial = harness.parse_bluray_debug_snapshot(json.dumps(
            bluray_hevc_debug_document(
                "initial", frame_rate_numerator=60000, frame_rate_denominator=1001
            )
        ))
        hevc_sampled = harness.parse_bluray_debug_snapshot(json.dumps(
            bluray_hevc_debug_document(
                "sampled", frame_rate_numerator=60000, frame_rate_denominator=1001
            )
        ))
        hevc_result = harness.validate_bluray_sample_delta(
            hevc_initial, hevc_sampled
        )
        self.assertEqual(hevc_result["video_frames_rendered"], 480)

        # Worker counters and main-thread Web Audio counters are sampled on
        # separate message turns. One delivered AC-3 frame of bounded lag is
        # acceptable during playback; terminal validation remains exact.
        stale_worker = bluray_debug_document("sampled")
        stale_worker["counters"]["audioFramesDecoded"] = 284
        stale_worker["counters"]["audioSamplesDecoded"] = 2_617_344
        stale_result = harness.validate_bluray_sample_delta(
            initial, harness.parse_bluray_debug_snapshot(json.dumps(stale_worker))
        )
        self.assertEqual(stale_result["audio_worker_snapshot_lag_frames"], 1)

        excessive_worker_lag = bluray_debug_document("sampled")
        excessive_worker_lag["counters"]["audioFramesDecoded"] = 252
        excessive_worker_lag["counters"]["audioSamplesDecoded"] = 2_322_432
        with self.assertRaisesRegex(harness.HarnessError, "PCM ownership counters"):
            harness.validate_bluray_sample_delta(
                initial,
                harness.parse_bluray_debug_snapshot(json.dumps(excessive_worker_lag)),
            )

        too_few_frames = bluray_debug_document("sampled")
        too_few_frames["counters"]["videoFramesRendered"] = 100
        too_few_frames["counters"]["videoFramesMainDropped"] = 101
        too_few_frames["counters"]["videoFramesClosed"] = 201
        with self.assertRaisesRegex(harness.HarnessError, "rendered-frame cadence"):
            harness.validate_bluray_sample_delta(
                initial, harness.parse_bluray_debug_snapshot(json.dumps(too_few_frames))
            )

        decoder_error = bluray_debug_document("sampled")
        decoder_error["counters"]["videoDecodeErrors"] = 1
        with self.assertRaisesRegex(harness.HarnessError, "videoDecodeErrors"):
            harness.validate_bluray_sample_delta(
                initial, harness.parse_bluray_debug_snapshot(json.dumps(decoder_error))
            )

        missing_peak = bluray_debug_document("sampled")
        missing_peak["peaks"]["wasmHeapBytes"] = 0
        missing_peak["gauges"]["wasmHeapBytes"] = 0
        no_heap_initial = bluray_debug_document("initial")
        no_heap_initial["peaks"]["wasmHeapBytes"] = 0
        no_heap_initial["gauges"]["wasmHeapBytes"] = 0
        with self.assertRaisesRegex(harness.HarnessError, "heap peaks"):
            harness.validate_bluray_sample_delta(
                harness.parse_bluray_debug_snapshot(json.dumps(no_heap_initial)),
                harness.parse_bluray_debug_snapshot(json.dumps(missing_peak)),
            )

    def test_bluray_sample_observer_waits_for_media_time_and_has_wall_timeout(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        initial_document = bluray_debug_document("initial")
        partial_document = json.loads(json.dumps(initial_document))
        partial_document["counters"]["audioSamplesScheduled"] += 5 * 48_000 * 6
        sampled_document = bluray_debug_document("sampled")
        ready_log = (
            "startup\n"
            '2026-01-01T00:00:01Z BLURAY PLAYBACK READY '
            '{"kind":"clear-bluray","title":1,'
            '"decoderBackend":"webcodecs-h264"}\n'
        )

        class FakeClient:
            def __init__(self, clock, *, stalled=False):
                self.clock = clock
                self.stalled = stalled

            def execute(self, _script, arguments=None):
                selector = (arguments or [None])[0]
                if selector == harness.SELECTORS["log"]:
                    return ready_log
                if selector != harness.SELECTORS["debug_overlay"]:
                    raise AssertionError(f"unexpected selector {selector!r}")
                if self.stalled or self.clock.now < 108:
                    document = initial_document
                elif self.clock.now < 112:
                    document = partial_document
                else:
                    document = sampled_document
                return {
                    "hidden": False,
                    "ariaHidden": "false",
                    "snapshot": json.dumps(document, separators=(",", ":")),
                }

        initial = harness.parse_bluray_debug_snapshot(
            json.dumps(initial_document, separators=(",", ":"))
        )
        clock = FakeClock()
        with mock.patch.object(
            harness.time, "monotonic", clock.monotonic
        ), mock.patch.object(harness.time, "sleep", clock.sleep):
            harness.observe_bluray_sample(
                FakeClient(clock), "startup\n", initial, "webcodecs-h264"
            )
        self.assertAlmostEqual(clock.now, 112.0)

        stalled_clock = FakeClock()
        with mock.patch.object(
            harness, "BLURAY_SAMPLE_TIMEOUT_SECONDS", 1
        ), mock.patch.object(
            harness.time, "monotonic", stalled_clock.monotonic
        ), mock.patch.object(harness.time, "sleep", stalled_clock.sleep), self.assertRaisesRegex(
            harness.HarnessError, "observed=0.000s; required=8s"
        ):
            harness.observe_bluray_sample(
                FakeClient(stalled_clock, stalled=True),
                "startup\n",
                initial,
                "webcodecs-h264",
            )

    def test_bluray_terminal_metrics_enforce_video_frame_ownership_and_zero_retention(self):
        sampled = harness.parse_bluray_debug_snapshot(encoded_bluray_debug_document("sampled"))
        terminal = harness.parse_bluray_debug_snapshot(encoded_bluray_debug_document("terminal"))
        result = harness.validate_bluray_terminal_snapshot(sampled, terminal)
        self.assertEqual(result["decoder_backend"], "webcodecs-h264")
        self.assertTrue(all(result["ownership"].values()))
        self.assertEqual(result["retained_media_payload_bytes"], 0)
        self.assertEqual(result["states"]["decoder"], "closed")

        leaked = bluray_debug_document("terminal")
        leaked["counters"]["videoFramesClosed"] += 1
        with self.assertRaisesRegex(harness.HarnessError, "ownership equations"):
            harness.validate_bluray_terminal_snapshot(
                sampled, harness.parse_bluray_debug_snapshot(json.dumps(leaked))
            )

    def test_short_bluray_completion_requires_meaningful_av_and_transport_progress(self):
        for make_document in (bluray_debug_document, bluray_hevc_debug_document):
            with self.subTest(codec=make_document()["stream"]["videoCodec"]):
                initial = harness.parse_bluray_debug_snapshot(
                    json.dumps(make_document("initial"))
                )
                terminal = harness.parse_bluray_debug_snapshot(
                    json.dumps(make_document("terminal"))
                )
                details = harness.validate_bluray_completed_playback(
                    initial, terminal
                )
                self.assertGreater(details["video_frames_decoded"], 0)
                self.assertGreater(details["video_frames_rendered"], 0)
                self.assertGreater(details["audio_samples_ended"], 0)
                self.assertEqual(details["retained_media_payload_bytes"], 0)

        for missing in (
            "videoFramesDecoded",
            "videoFramesRendered",
            "audioFramesEnded",
            "audioSamplesEnded",
            "scsiExecSent",
            "dataInBytes",
        ):
            initial_document = bluray_debug_document("initial")
            terminal_document = bluray_debug_document("terminal")
            initial_document["counters"][missing] = 0
            terminal_document["counters"][missing] = 0
            # Maintain ownership equations when zeroing a video ownership total.
            if missing == "videoFramesDecoded":
                for name in (
                    "videoFramesTransferred",
                    "videoFramesReceived",
                    "videoFramesRendered",
                    "videoFramesClosed",
                    "videoFramesWorkerDropped",
                    "videoFramesMainDropped",
                ):
                    initial_document["counters"][name] = 0
                    terminal_document["counters"][name] = 0
            elif missing == "videoFramesRendered":
                terminal_document["counters"]["videoFramesMainDropped"] = (
                    terminal_document["counters"]["videoFramesReceived"]
                )
            elif missing == "audioFramesEnded":
                initial_document["counters"]["audioFramesEnded"] = 0
            with self.subTest(missing=missing), self.assertRaises(
                harness.HarnessError
            ):
                harness.validate_bluray_completed_playback(
                    harness.parse_bluray_debug_snapshot(json.dumps(initial_document)),
                    harness.parse_bluray_debug_snapshot(json.dumps(terminal_document)),
                )

    def test_bluray_multiseek_targets_and_progress_allow_only_recovered_video_errors(self):
        self.assertEqual(
            harness.bluray_multiseek_targets(888_000),
            (222_000, 666_000, 444_000),
        )
        with self.assertRaisesRegex(harness.HarnessError, "too short"):
            harness.bluray_multiseek_targets(59_999)

        before = harness.parse_bluray_debug_snapshot(
            encoded_bluray_debug_document("initial")
        )
        after_document = bluray_debug_document("sampled")
        after_document["counters"]["videoDecodeErrors"] = 2
        after = harness.parse_bluray_debug_snapshot(json.dumps(after_document))
        details = harness.validate_bluray_seek_progress(
            before,
            after,
            expected_decoder_backend="webcodecs-h264",
        )
        self.assertEqual(details["recovered_video_decode_errors"], 2)
        self.assertGreater(details["video_frames_rendered"], 0)
        self.assertEqual(details["retained_media_payload_bytes"], 0)

        drifted = bluray_debug_document("sampled")
        drifted["stream"]["decoderBackend"] = "ffmpeg-wasm-h264"
        with self.assertRaisesRegex(harness.HarnessError, "metadata changed"):
            harness.validate_bluray_seek_progress(
                before,
                harness.parse_bluray_debug_snapshot(json.dumps(drifted)),
                expected_decoder_backend="webcodecs-h264",
            )

        excessive = bluray_debug_document("sampled")
        excessive["counters"]["videoDecodeErrors"] = (
            harness.BLURAY_MAX_RECOVERED_VIDEO_ERRORS_PER_SEEK + 1
        )
        with self.assertRaisesRegex(harness.HarnessError, "error bound"):
            harness.validate_bluray_seek_progress(
                before,
                harness.parse_bluray_debug_snapshot(json.dumps(excessive)),
                expected_decoder_backend="webcodecs-h264",
            )

        with self.assertRaisesRegex(harness.HarnessError, "did not make progress"):
            harness.validate_bluray_seek_progress(
                before,
                before,
                expected_decoder_backend="webcodecs-h264",
            )

    def test_bluray_multiseek_terminal_allows_bounded_hidden_preroll_ownership(self):
        sampled_document = bluray_debug_document("sampled")
        sampled_document["counters"].update(
            videoFramesDecoded=205,
            videoDecodeErrors=2,
        )
        terminal_document = bluray_debug_document("terminal")
        terminal_document["counters"].update(
            videoFramesDecoded=206,
            videoDecodeErrors=2,
        )
        sampled = harness.parse_bluray_debug_snapshot(json.dumps(sampled_document))
        terminal = harness.parse_bluray_debug_snapshot(json.dumps(terminal_document))

        with self.assertRaisesRegex(harness.HarnessError, "ownership equations"):
            harness.validate_bluray_terminal_snapshot(
                sampled,
                terminal,
                allowed_video_decode_errors=2,
            )
        details = harness.validate_bluray_terminal_snapshot(
            sampled,
            terminal,
            allowed_video_decode_errors=2,
            allow_hidden_preroll_frames=True,
        )
        self.assertEqual(details["hidden_preroll_frames"], 4)
        self.assertEqual(details["recovered_video_decode_errors"], 2)
        self.assertFalse(
            details["ownership"][
                "decoded_equals_transferred_plus_worker_dropped"
            ]
        )
        self.assertTrue(
            details["ownership"][
                "decoded_equals_transferred_plus_worker_dropped_plus_hidden_preroll"
            ]
        )
        self.assertEqual(details["retained_media_payload_bytes"], 0)

    def test_bluray_seek_console_capture_is_allowlisted_and_bounded(self):
        pair_code = "SYNTHETIC-SECRET"
        entries = [
            {
                "level": "WARNING",
                "message": (
                    "media-worker.js 1275 "
                    + harness.BLURAY_SEEK_RETRY_CONSOLE_MARKER
                    + json.dumps(
                        {
                            "targetSeconds": 222,
                            "failedSeekSeconds": 218,
                            "nextSeekSeconds": 217,
                            "attempt": 2,
                            "decoderError": f"EncodingError {pair_code}",
                        },
                        separators=(",", ":"),
                    )
                ),
                "forbidden": "discard me",
            },
            {
                "level": "INFO",
                "message": (
                    harness.BLURAY_SEEK_COMPLETE_CONSOLE_MARKER
                    + json.dumps(
                        {
                            "targetSeconds": 222,
                            "requestedSeekSeconds": 217,
                            "actualStartSeconds": 216.5,
                            "attempts": 2,
                            "videoFramesDiscarded": 132,
                            "audioFramesDiscarded": 160,
                        },
                        separators=(",", ":"),
                    )
                ),
            },
            {"level": "SEVERE", "message": "unrelated payload must not be retained"},
        ]
        result = harness.bluray_seek_console_diagnostics(entries, pair_code)
        self.assertEqual(result["retry_count"], 1)
        self.assertEqual(result["completion_count"], 1)
        self.assertEqual(result["retries"][0]["decoder_error"], "EncodingError [REDACTED]")
        self.assertNotIn("forbidden", json.dumps(result))
        self.assertNotIn("unrelated payload", json.dumps(result))
        self.assertEqual(result["retained_media_payload_bytes"], 0)

        malformed = [{"message": harness.BLURAY_SEEK_RETRY_CONSOLE_MARKER + "{}"}]
        with self.assertRaisesRegex(harness.HarnessError, "retry console"):
            harness.bluray_seek_console_diagnostics(malformed, pair_code)

    def test_bluray_post_control_stream_requires_stable_decoder_backend(self):
        sampled = harness.parse_bluray_debug_snapshot(
            encoded_bluray_debug_document("sampled")
        )
        unchanged = harness.validate_bluray_post_control_snapshot(
            sampled,
            harness.parse_bluray_debug_snapshot(
                encoded_bluray_debug_document("sampled")
            ),
            seek_performed=False,
        )
        self.assertEqual(unchanged["decoder_backend"], "webcodecs-h264")
        self.assertEqual(
            unchanged["decoder_backend_transition"],
            {
                "occurred": False,
                "reason": "none",
                "from": "webcodecs-h264",
                "to": "webcodecs-h264",
            },
        )

        fallback_document = bluray_debug_document("sampled")
        fallback_document["stream"]["decoderBackend"] = "ffmpeg-wasm-h264"
        fallback = harness.parse_bluray_debug_snapshot(json.dumps(fallback_document))
        with self.assertRaisesRegex(harness.HarnessError, "must remain stable"):
            harness.validate_bluray_post_control_snapshot(
                sampled,
                fallback,
                seek_performed=True,
            )

        stable_fallback = harness.validate_bluray_post_control_snapshot(
            fallback,
            harness.parse_bluray_debug_snapshot(json.dumps(fallback_document)),
            seek_performed=True,
        )
        self.assertEqual(stable_fallback["decoder_backend"], "ffmpeg-wasm-h264")
        self.assertEqual(
            stable_fallback["decoder_backend_transition"],
            {
                "occurred": False,
                "reason": "none",
                "from": "ffmpeg-wasm-h264",
                "to": "ffmpeg-wasm-h264",
            },
        )

        with self.assertRaisesRegex(harness.HarnessError, "must remain stable"):
            harness.validate_bluray_post_control_snapshot(
                fallback,
                sampled,
                seek_performed=True,
            )

        stream_drifts = (
            {"profileIDC": 77},
            {"codedWidth": 1440},
            {
                "frameRateNumerator": 24000,
                "frameRateDenominator": 1001,
                "avgFrameRateNumerator": 24000,
                "avgFrameRateDenominator": 1001,
                "realFrameRateNumerator": 24000,
                "realFrameRateDenominator": 1001,
            },
            {
                "scanMode": "interlaced",
                "fieldOrder": "tt",
                "frameRateNumerator": 25,
                "avgFrameRateNumerator": 50,
                "realFrameRateNumerator": 25,
            },
            {"displayAspectRatio": {"numerator": 32, "denominator": 18}},
        )
        for drift in stream_drifts:
            document = bluray_debug_document("sampled")
            document["stream"].update(drift)
            candidate = harness.parse_bluray_debug_snapshot(json.dumps(document))
            with self.subTest(drift=drift), self.assertRaisesRegex(
                harness.HarnessError, "must remain stable"
            ):
                harness.validate_bluray_post_control_snapshot(
                    sampled,
                    candidate,
                    seek_performed=True,
                )

    def test_trusted_home_admission_waits_for_hidden_pairing_and_visible_drive(self):
        class FakeClient:
            def __init__(self):
                self.executions = []

            def execute(self, script, arguments=None):
                self.executions.append((script, arguments))
                return True

            def clear(self, _selector):
                raise AssertionError("trusted-home admission must not clear the pairing form")

            def send_keys(self, _selector, _value):
                raise AssertionError("trusted-home admission must not enter a pairing code")

            def click(self, _selector):
                raise AssertionError("trusted-home admission must not submit the pairing form")

        client = FakeClient()
        harness.wait_for_admission(
            client,
            "",
            trusted_home_auto=True,
            baseline_log="",
        )
        self.assertEqual(len(client.executions), 1)
        script, arguments = client.executions[0]
        self.assertIn("p.hidden === true", script)
        self.assertIn("!d.hidden", script)
        self.assertEqual(
            arguments,
            [harness.SELECTORS["pairing"], harness.SELECTORS["drive"]],
        )

    def test_playback_control_clicks_only_restartable_enabled_states(self):
        class FakeClient:
            def __init__(self, state, enabled):
                self.control = {"state": state, "enabled": enabled}
                self.clicks = []

            def execute(self, _script, arguments=None):
                self.arguments = arguments
                return self.control

            def click(self, selector):
                self.clicks.append(selector)

        for state in ("idle", "failed", "cancelled", "paused"):
            with self.subTest(state=state, enabled=True):
                client = FakeClient(state, True)
                self.assertIs(harness.start_or_observe_clear_dvd(client), True)
                self.assertEqual(client.clicks, [harness.SELECTORS["dvd_playback"]])
        for state, enabled in (
            ("idle", False),
            ("running", False),
            ("decoding", False),
            ("playing", False),
            ("paused", False),
            ("passed", True),
        ):
            with self.subTest(state=state, enabled=enabled):
                client = FakeClient(state, enabled)
                self.assertIs(harness.start_or_observe_clear_dvd(client), False)
                self.assertEqual(client.clicks, [])

        malformed = FakeClient("idle", True)
        malformed.control = True
        with self.assertRaisesRegex(harness.HarnessError, "valid clear-DVD"):
            harness.start_or_observe_clear_dvd(malformed)

    def test_playback_start_waits_for_async_autoplay_pause_before_clicking(self):
        class FakeClock:
            def __init__(self):
                self.now = 0.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class AutoplayClient:
            def __init__(self, clock):
                self.clock = clock
                self.clicks = []

            def execute(self, _script, arguments=None):
                selector = (arguments or [None])[0]
                if selector == harness.SELECTORS["log"]:
                    return ""
                if selector != harness.SELECTORS["dvd_playback"]:
                    raise AssertionError(f"unexpected selector {selector!r}")
                if self.clock.now < 0.2:
                    return {"state": "running", "enabled": False}
                if self.clock.now < 0.4:
                    return {"state": "decoding", "enabled": True}
                return {"state": "paused", "enabled": True}

            def click(self, selector):
                self.clicks.append(selector)

        clock = FakeClock()
        client = AutoplayClient(clock)
        with mock.patch.object(
            harness.time, "monotonic", clock.monotonic
        ), mock.patch.object(harness.time, "sleep", clock.sleep):
            clicked = harness.wait_to_start_or_observe_clear_dvd(
                client, "", timeout=2
            )

        self.assertIs(clicked, True)
        self.assertEqual(client.clicks, [harness.SELECTORS["dvd_playback"]])
        self.assertAlmostEqual(clock.now, 0.4)

    def test_playback_start_allows_active_or_ready_and_times_out_transition(self):
        class FakeClock:
            def __init__(self):
                self.now = 0.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class Client:
            def __init__(self, state, log=""):
                self.state = state
                self.log = log
                self.clicks = []

            def execute(self, _script, arguments=None):
                selector = (arguments or [None])[0]
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["dvd_playback"]:
                    return {"state": self.state, "enabled": False}
                raise AssertionError(f"unexpected selector {selector!r}")

            def click(self, selector):
                self.clicks.append(selector)

        for client in (
            Client("playing"),
            Client(
                "running",
                '2026-01-01T00:00:01Z BLURAY PLAYBACK READY '
                '{"kind":"clear-bluray","title":1,'
                '"decoderBackend":"webcodecs-h264"}\n',
            ),
        ):
            with self.subTest(state=client.state, ready=bool(client.log)):
                self.assertIs(
                    harness.wait_to_start_or_observe_clear_dvd(
                        client, "", timeout=1
                    ),
                    False,
                )
                self.assertEqual(client.clicks, [])

        clock = FakeClock()
        stalled = Client("running")
        with mock.patch.object(
            harness.time, "monotonic", clock.monotonic
        ), mock.patch.object(
            harness.time, "sleep", clock.sleep
        ), self.assertRaisesRegex(
            harness.HarnessError, "timed out waiting for clear-disc playback"
        ):
            harness.wait_to_start_or_observe_clear_dvd(
                stalled, "", timeout=0.5
            )
        self.assertEqual(stalled.clicks, [])

    def test_dvd_playback_markers_are_exact_typed_and_ordered(self):
        ready = (
            '2026-01-01T00:00:00Z PLAYBACK READY '
            '{"kind":"clear-dvd","title":1}\n'
        )
        complete = (
            '2026-01-01T00:00:01Z PLAYBACK COMPLETE '
            '{"kind":"clear-dvd","title":1}\n'
        )
        self.assertEqual(
            harness.dvd_playback_details("unrelated\n" + ready + complete),
            {
                "kind": "clear-dvd",
                "title": 1,
                "ready": True,
                "complete": True,
            },
        )
        self.assertEqual(
            harness.dvd_sample_details("unrelated\n" + ready),
            {
                "kind": "clear-dvd",
                "title": 1,
                "ready": True,
                "complete": False,
                "sample_seconds": 8,
            },
        )
        with self.assertRaisesRegex(harness.HarnessError, "reached completion"):
            harness.dvd_sample_details(ready + complete)
        self.assertEqual(
            harness.dvd_playback_details(
                ready + ready + complete, allow_restarts=True
            )["complete"],
            True,
        )
        with self.assertRaisesRegex(harness.HarnessError, "restarted after"):
            harness.dvd_playback_details(
                ready + complete + ready, allow_restarts=True
            )

        invalid_logs = (
            ready,
            complete + ready,
            ready + ready + complete,
            ready + complete + complete,
            ready.replace('"title":1', '"title":true') + complete,
            ready.replace('"title":1', '"title":1,"extra":0') + complete,
            ready.replace('{"kind":"clear-dvd","title":1}', "not-json") + complete,
        )
        for value in invalid_logs:
            with self.subTest(value=value), self.assertRaises(harness.HarnessError):
                harness.dvd_playback_details(value)

    def test_browser_capabilities_do_not_bypass_tls_or_sandbox(self):
        for kind, binary in (("chromium", "/usr/bin/chromium"), ("firefox", "/usr/bin/firefox")):
            with self.subTest(kind=kind):
                capabilities = harness.browser_capabilities(kind, binary, "/tmp/profile", False)
                encoded = repr(capabilities)
                self.assertIs(capabilities["acceptInsecureCerts"], False)
                self.assertNotIn("ignore-certificate-errors", encoded)
                self.assertNotIn("no-sandbox", encoded)
                self.assertIn("headless", encoded)
                self.assertIn("proxy", encoded)
                self.assertNotIn("performance", encoded.lower())
                if kind == "chromium":
                    self.assertEqual(
                        capabilities["goog:loggingPrefs"], {"browser": "ALL"}
                    )
                else:
                    self.assertNotIn("goog:loggingPrefs", capabilities)

    def test_linux_hevc_vaapi_flags_are_exact_opt_in_and_chromium_only(self):
        for kind in ("chromium", "chrome"):
            with self.subTest(kind=kind):
                ordinary = harness.browser_capabilities(
                    kind, "/browser", "/tmp/profile", False
                )["goog:chromeOptions"]["args"]
                enabled = harness.browser_capabilities(
                    kind,
                    "/browser",
                    "/tmp/profile",
                    False,
                    linux_hevc_vaapi=True,
                )["goog:chromeOptions"]["args"]
                self.assertEqual(
                    [argument for argument in enabled if argument not in ordinary],
                    list(harness.LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS),
                )
                for argument in harness.LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS:
                    self.assertEqual(enabled.count(argument), 1)
                    self.assertNotIn(argument, ordinary)

        with self.assertRaisesRegex(harness.HarnessError, "Chromium/Chrome"):
            harness.browser_capabilities(
                "firefox",
                "/firefox",
                "/tmp/profile",
                False,
                linux_hevc_vaapi=True,
            )

    def test_browser_console_endpoint_is_fixed_to_browser_logs(self):
        client = harness.WebDriver(9515)
        client.session_id = "session/one"
        with mock.patch.object(client, "request", return_value=[]) as request:
            self.assertEqual(client.browser_console(), [])
        request.assert_called_once_with(
            "POST",
            "/session/session%2Fone/log",
            {"type": "browser"},
        )

    def test_pointer_actions_are_fixed_and_screenshot_is_bounded_png(self):
        client = harness.WebDriver(9515)
        client.session_id = "session/one"
        with mock.patch.object(client, "find", return_value="element%2Fone"), mock.patch.object(
            client, "request"
        ) as request:
            client.pointer_move(harness.SELECTORS["player"])
        payload = request.call_args.args[2]
        self.assertEqual(request.call_args.args[:2], ("POST", "/session/session%2Fone/actions"))
        moves = payload["actions"][0]["actions"]
        self.assertEqual([move["x"] for move in moves], [-1, 1])
        self.assertEqual(
            moves[0]["origin"], {harness.ELEMENT_KEY: "element/one"}
        )

        png = b"\x89PNG\r\n\x1a\nsynthetic"
        with mock.patch.object(
            client, "request", return_value=base64.b64encode(png).decode("ascii")
        ) as request:
            self.assertEqual(client.screenshot(), png)
        request.assert_called_once_with(
            "GET",
            "/session/session%2Fone/screenshot",
            timeout=30,
            response_limit=harness.MAX_WEBDRIVER_SCREENSHOT_RESPONSE_BYTES,
        )

        with mock.patch.object(client, "request", return_value="not-base64"):
            with self.assertRaisesRegex(harness.HarnessError, "encoding"):
                client.screenshot()

    def test_browser_console_text_is_allowlisted_redacted_and_bounded(self):
        pair_code = "SYNTHETIC-SECRET"
        text, truncated = harness.browser_console_text(
            [
                {
                    "level": "SEVERE",
                    "source": "console-api",
                    "message": f"worker abort {pair_code}\x1b[31m",
                    "timestamp": 1234.5,
                    "networkRequest": {"secret": pair_code},
                },
                {
                    "level": "INFO",
                    "source": "console-api",
                    "message": "x" * (harness.MAX_CAPTURE_BYTES + 100),
                },
            ],
            pair_code,
        )
        self.assertIs(truncated, True)
        self.assertNotIn(pair_code, text)
        self.assertIn("[REDACTED]", text)
        self.assertNotIn("networkRequest", text)
        self.assertIn("\\u001b", text)
        self.assertLessEqual(len(text.encode()), harness.MAX_CAPTURE_BYTES)

    def test_sector_bridge_result_contract(self):
        log = (
            '2026-01-01T00:00:00Z SECTOR BRIDGE READY '
            '{"byteLength":2048,"logicalBlockSize":2048,"lastLba":99,"currentProfile":16}\n'
        )
        self.assertEqual(
            harness.sector_bridge_details(log),
            {
                "byte_length": 2048,
                "logical_block_size": 2048,
                "last_lba": 99,
                "current_profile": 16,
            },
        )
        with self.assertRaises(harness.HarnessError):
            harness.sector_bridge_details(log.replace("2048", "4096", 1))

    def test_sector_orchestration_never_starts_manual_connection_first(self):
        class FakeDriver:
            def __init__(self):
                self.clicks = []
                self.log = ""
                self.state = "available"
                self.paired = False
                self.unlock_keys = None
                self.actions = []
                self.diagnostics_hidden = True

            def navigate(self, origin):
                self.origin = origin
                self.actions.append("navigate")

            def execute(self, script, arguments=None):
                arguments = arguments or []
                if "panel.hidden=true" in script:
                    self.diagnostics_hidden = True
                    self.actions.append("hide")
                    return True
                if "KeyboardEvent('keydown'" in script:
                    self.unlock_keys = tuple(arguments[1])
                    self.diagnostics_hidden = False
                    self.actions.append("unlock")
                    return True
                if script.startswith("return {origin:location.origin"):
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                    }
                selector = arguments[0] if arguments else None
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["sector_bridge"]:
                    return True
                if selector == harness.SELECTORS["drive_state"]:
                    return self.state
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, selector):
                self.cleared = selector

            def send_keys(self, selector, value):
                self.sent = (selector, value)

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["pair_form"]:
                    if not self.diagnostics_hidden:
                        raise AssertionError("diagnostics overlay intercepted Pair")
                    self.paired = True
                    self.log += "2026-01-01T00:00:00Z paired\n"
                elif selector == harness.SELECTORS["sector_bridge"]:
                    if self.diagnostics_hidden:
                        raise AssertionError("sector control remained hidden")
                    self.state = "sector bridge ready"
                    self.log += (
                        '2026-01-01T00:00:01Z SECTOR BRIDGE READY '
                        '{"byteLength":2048,"logicalBlockSize":2048,'
                        '"lastLba":99,"currentProfile":16}\n'
                    )
                else:
                    raise AssertionError(f"unexpected click {selector}")

        driver = FakeDriver()
        _, details = harness.exercise_sector_bridge(
            driver, "https://192.168.1.4:8443", "A" * 16
        )
        self.assertEqual(
            driver.clicks,
            [harness.SELECTORS["pair_form"], harness.SELECTORS["sector_bridge"]],
        )
        self.assertEqual(driver.unlock_keys, harness.DIAGNOSTIC_UNLOCK_KEYS)
        self.assertEqual(driver.actions, ["navigate", "unlock", "hide", "unlock"])
        self.assertEqual(details["byte_length"], 2048)

    def test_dvd_orchestration_uses_only_pair_and_playback_controls(self):
        class FakeDriver:
            def __init__(self):
                self.clicks = []
                self.clears = []
                self.log = "startup\n"
                self.paired = False
                self.unlock_keys = None
                self.actions = []
                self.diagnostics_hidden = True

            def navigate(self, origin):
                self.origin = origin
                self.actions.append("navigate")

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "dvd-control-snapshot-v1" in script:
                    return short_dvd_control_snapshot()
                if "panel.hidden=true" in script:
                    self.diagnostics_hidden = True
                    self.actions.append("hide")
                    return True
                if "KeyboardEvent('keydown'" in script:
                    self.unlock_keys = tuple(arguments[1])
                    self.diagnostics_hidden = False
                    self.actions.append("unlock")
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"] and "getImageData" in script:
                    return {
                        "state": "passed",
                        "width": 720,
                        "height": 480,
                        "pixel": [16, 32, 48, 255],
                    }
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": "idle", "enabled": True}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, selector):
                self.clears.append(selector)

            def send_keys(self, selector, value):
                self.sent = (selector, value)

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["pair_form"]:
                    if not self.diagnostics_hidden:
                        raise AssertionError("diagnostics overlay intercepted Pair")
                    self.paired = True
                    self.log += "2026-01-01T00:00:00Z paired\n"
                elif selector == harness.SELECTORS["dvd_playback"]:
                    self.log += (
                        '2026-01-01T00:00:01Z PLAYBACK READY '
                        '{"kind":"clear-dvd","title":1}\n'
                        '2026-01-01T00:00:02Z PLAYBACK COMPLETE '
                        '{"kind":"clear-dvd","title":1}\n'
                    )
                else:
                    raise AssertionError(f"unexpected click {selector}")

        driver = FakeDriver()
        facts, details = harness.exercise_clear_dvd_playback(
            driver, "https://192.168.1.4:8443", "A" * 16
        )
        self.assertEqual(
            driver.clicks,
            [harness.SELECTORS["pair_form"], harness.SELECTORS["dvd_playback"]],
        )
        self.assertEqual(driver.clears, [harness.SELECTORS["pair_code"]])
        self.assertEqual(driver.sent, (harness.SELECTORS["pair_code"], "A" * 16))
        self.assertEqual(driver.unlock_keys, harness.DIAGNOSTIC_UNLOCK_KEYS)
        self.assertEqual(driver.actions, ["navigate", "unlock", "hide"])
        self.assertTrue(facts["audioContext"])
        self.assertEqual(
            details["canvas"],
            {"width": 720, "height": 480, "sample_rgba": [16, 32, 48, 255]},
        )
        self.assertEqual(details["controls"]["status"], "skipped")
        self.assertEqual(details["controls"]["reason"], "insufficient_duration")
        self.assertEqual(details["controls"]["title_selector"]["status"], "passed")
        self.assertTrue(details["controls"]["title_selector"]["previous_disabled"])
        self.assertTrue(details["controls"]["title_selector"]["next_disabled"])

    def test_dvd_orchestration_observes_autoplay_from_the_pre_pair_baseline(self):
        class FakeDriver:
            def __init__(self):
                self.clicks = []
                self.log = "startup\n"
                self.paired = False
                self.state = "idle"

            def navigate(self, origin):
                self.origin = origin

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "dvd-control-snapshot-v1" in script:
                    return short_dvd_control_snapshot(self.state)
                if "panel.hidden=true" in script:
                    return True
                if "KeyboardEvent('keydown'" in script:
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"] and "getImageData" in script:
                    return {
                        "state": self.state,
                        "width": 720,
                        "height": 480,
                        "pixel": [24, 48, 72, 255],
                    }
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": self.state, "enabled": False}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                self.clicks.append(selector)
                if selector != harness.SELECTORS["pair_form"]:
                    raise AssertionError("active autoplay must be observed without another click")
                self.paired = True
                self.state = "passed"
                self.log += (
                    "2026-01-01T00:00:00Z paired\n"
                    '2026-01-01T00:00:01Z PLAYBACK READY {"kind":"clear-dvd","title":1}\n'
                    '2026-01-01T00:00:02Z PLAYBACK COMPLETE {"kind":"clear-dvd","title":1}\n'
                )

        driver = FakeDriver()
        _, details = harness.exercise_clear_dvd_playback(
            driver, "https://192.168.1.4:8443", "A" * 16
        )
        self.assertEqual(driver.clicks, [harness.SELECTORS["pair_form"]])
        self.assertTrue(details["ready"])
        self.assertTrue(details["complete"])
        self.assertEqual(details["canvas"]["sample_rgba"], [24, 48, 72, 255])
        self.assertEqual(details["controls"]["reason"], "insufficient_duration")

    def test_bluray_classification_accepts_protected_and_clear_autoplay_dom_evidence(self):
        class FakeDriver:
            def __init__(self, protected, trusted_home_auto):
                self.protected = protected
                self.trusted_home_auto = trusted_home_auto
                self.paired = trusted_home_auto
                self.clicks = []
                self.log = "startup\n"

            def _classify(self):
                if harness.BLURAY_CLASSIFIED_MARKER in self.log:
                    return
                values = (
                    '{"clear":false,"cataloged":false,'
                    '"protectedOrUnsupported":true,"titleCount":-1,"mainTitle":-1}'
                    if self.protected
                    else '{"clear":true,"cataloged":false,'
                    '"protectedOrUnsupported":false,"titleCount":-1,"mainTitle":-1}'
                )
                self.log += (
                    f"2026-01-01T00:00:01Z BLURAY CLASSIFIED {values}\n"
                    "2026-01-01T00:00:02Z Blu-ray playback unavailable {}\n"
                )

            def navigate(self, origin):
                self.origin = origin
                if self.trusted_home_auto:
                    self._classify()

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "panel.hidden=true" in script or "KeyboardEvent('keydown'" in script:
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                    }
                if "p.hidden === true" in script:
                    return self.trusted_home_auto
                if "bluray-classification-dom-v1" in script:
                    return {
                        "discKind": "bluray",
                        "blurayState": (
                            "protected-or-unsupported"
                            if self.protected
                            else "clear-playback-unavailable"
                        ),
                        "mediaState": "error",
                        "protectionState": "active" if self.protected else "inactive",
                        "playbackButtonState": "failed",
                        "playbackState": (
                            "Protected or unsupported disc"
                            if self.protected
                            else "Blu-ray playback is not available yet"
                        ),
                        "warningAriaHidden": "false" if self.protected else "true",
                        "warningInert": not self.protected,
                        "warningRole": "alertdialog",
                        "warningVisible": self.protected,
                        "humorousCopy": True,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"]:
                    if "!== null" in script:
                        return True
                    if "enabled:" in script:
                        return {"state": "failed", "enabled": True}
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                self.clicks.append(selector)
                if selector != harness.SELECTORS["pair_form"]:
                    raise AssertionError("Blu-ray autoplay must not be restarted")
                self.paired = True
                self._classify()

        for protected, trusted_home_auto in ((True, False), (False, True)):
            with self.subTest(
                protected=protected, trusted_home_auto=trusted_home_auto
            ):
                driver = FakeDriver(protected, trusted_home_auto)
                _, details = harness.exercise_bluray_classification(
                    driver,
                    "https://192.168.1.4:8443",
                    "A" * 16,
                    trusted_home_auto=trusted_home_auto,
                )
                self.assertEqual(
                    details["outcome"],
                    (
                        "protected-or-unsupported"
                        if protected
                        else "clear-playback-unavailable"
                    ),
                )
                self.assertIs(details["dom"]["protected_alert_visible"], protected)
                self.assertTrue(details["dom"]["humorous_copy_present"])
                self.assertFalse(details["playback_ready_seen"])
                self.assertFalse(details["dvd_title_open_seen"])
                self.assertEqual(
                    driver.clicks,
                    [] if trusted_home_auto else [harness.SELECTORS["pair_form"]],
                )

    def test_long_dvd_control_checks_cover_seek_fullscreen_and_title_boundaries(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class FakeDriver:
            def __init__(self, clock):
                self.clock = clock
                self.position = 10_000
                self.duration = 120_000
                self.playback_rate = 1
                self.control_pending_snapshots = 0
                self.last_position_clock = clock.now
                self.fullscreen = False
                self.focused = False
                self.controls_hidden = False
                self.hide_at = None
                self.clicks = []
                self.pointer_moves = []
                self.log = (
                    '2026-01-01T00:00:01Z PLAYBACK READY '
                    '{"kind":"clear-dvd","title":1}\n'
                )

            def _time_text(self, milliseconds):
                seconds = milliseconds // 1000
                return f"{seconds // 60}:{seconds % 60:02d}"

            def _snapshot(self):
                now = self.clock.now
                if self.control_pending_snapshots == 0:
                    elapsed = now - self.last_position_clock
                    self.position = min(
                        self.duration,
                        self.position + round(elapsed * 1000 * self.playback_rate),
                    )
                self.last_position_clock = now
                if (
                    self.fullscreen
                    and self.hide_at is not None
                    and self.clock.now >= self.hide_at
                ):
                    self.controls_hidden = True
                    # Chromium drops focus when the focused control becomes
                    # visibility:hidden. That is valid browser behavior and
                    # must not prevent the chrome from being considered hidden.
                    self.focused = False
                control_pending = self.control_pending_snapshots > 0
                if control_pending:
                    self.control_pending_snapshots -= 1
                return {
                    "playbackButtonState": (
                        "trick" if self.playback_rate > 1 else "playing"
                    ),
                    "playbackState": (
                        f"Fast-forwarding {self.playback_rate}×"
                        if self.playback_rate > 1
                        else "Playing clear DVD"
                    ),
                    "positionMS": self.position,
                    "durationMS": self.duration,
                    "currentText": self._time_text(self.position),
                    "durationText": self._time_text(self.duration),
                    "fastForwardDisabled": control_pending or self.playback_rate == 16,
                    "scrubberDisabled": control_pending,
                    "titleDisabled": False,
                    "titleCount": 1,
                    "titleValue": 1,
                    "titleText": "Title 1",
                    "titleVisibility": "visible",
                    "previousDisabled": True,
                    "nextDisabled": True,
                    "fullscreenDisabled": False,
                    "fullscreen": self.fullscreen,
                    "controlsHidden": self.controls_hidden,
                    "controlsVisibility": (
                        "hidden" if self.controls_hidden else "visible"
                    ),
                    "fullscreenFocused": self.focused,
                    "autoHideMS": 3000,
                }

            def execute(self, script, arguments=None):
                arguments = arguments or []
                if "dvd-control-snapshot-v1" in script:
                    return self._snapshot()
                if "dvd-fullscreen-focus-v1" in script:
                    self.focused = True
                    return True
                if "dvd-scrubber-submit-v1" in script:
                    target = arguments[3]
                    self.position = target
                    self.last_position_clock = self.clock.now
                    return {
                        "previewValueMS": target,
                        "previewText": self._time_text(target),
                        "submittedValueMS": target,
                        "playbackState": f"Seeking to {self._time_text(target)}…",
                    }
                if arguments and arguments[0] == harness.SELECTORS["log"]:
                    return self.log
                raise AssertionError(f"unexpected script: {script!r}")

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["dvd_fast_forward"]:
                    rates = (1, *harness.DVD_TRICK_RATES)
                    current = rates.index(self.playback_rate)
                    self.playback_rate = rates[current + 1]
                    self.control_pending_snapshots = 2
                elif selector == harness.SELECTORS["dvd_playback"]:
                    self.playback_rate = 1
                    self.control_pending_snapshots = 2
                elif selector == harness.SELECTORS["dvd_fullscreen"]:
                    self.fullscreen = not self.fullscreen
                    self.focused = self.fullscreen
                    self.controls_hidden = False
                    self.hide_at = self.clock.now + 3 if self.fullscreen else None
                else:
                    raise AssertionError(f"unexpected click: {selector}")

            def pointer_move(self, selector):
                self.pointer_moves.append(selector)
                self.controls_hidden = False
                self.hide_at = self.clock.now + 3

        clock = FakeClock()
        driver = FakeDriver(clock)
        with mock.patch.object(harness.time, "monotonic", clock.monotonic), mock.patch.object(
            harness.time, "sleep", clock.sleep
        ):
            details = harness.exercise_dvd_playback_controls(driver, "")

        self.assertEqual(details["status"], "passed")
        self.assertEqual(details["fast_forward"]["requested_rates"], [2, 4, 8, 16])
        self.assertEqual(details["fast_forward"]["maximum_rate"], 16)
        self.assertEqual(details["fast_forward"]["two_x_media_advance"]["status"], "passed")
        self.assertGreaterEqual(
            details["fast_forward"]["two_x_media_advance"]["observed_multiplier"],
            harness.DVD_TRICK_ADVANCE_MINIMUM_MULTIPLIER,
        )
        self.assertEqual(
            [step["visible_state"] for step in details["fast_forward"]["ramp"]],
            [
                "Fast-forwarding 2×",
                "Fast-forwarding 4×",
                "Fast-forwarding 8×",
                "Fast-forwarding 16×",
            ],
        )
        self.assertEqual(
            [step["acknowledged_state"] for step in details["fast_forward"]["ramp"]],
            [
                "Fast-forwarding 2×",
                "Fast-forwarding 4×",
                "Fast-forwarding 8×",
                "Fast-forwarding 16×",
            ],
        )
        self.assertEqual(
            [
                step["fast_forward_disabled_after_ack"]
                for step in details["fast_forward"]["ramp"]
            ],
            [False, False, False, True],
        )
        self.assertTrue(all(
            step["scrubber_enabled_after_ack"]
            for step in details["fast_forward"]["ramp"]
        ))
        self.assertEqual(details["fast_forward"]["normal_state"], "Playing clear DVD")
        self.assertTrue(details["fast_forward"]["normal_fast_forward_enabled"])
        self.assertTrue(details["fast_forward"]["normal_scrubber_enabled"])
        self.assertTrue(details["fullscreen"]["hidden_after_timeout"])
        self.assertFalse(details["fullscreen"]["focus_after_hide"])
        self.assertEqual(details["scrubber"]["target_position_ms"], 105_000)
        self.assertEqual(
            driver.clicks,
            [
                harness.SELECTORS["dvd_fast_forward"],
                harness.SELECTORS["dvd_fast_forward"],
                harness.SELECTORS["dvd_fast_forward"],
                harness.SELECTORS["dvd_fast_forward"],
                harness.SELECTORS["dvd_playback"],
                harness.SELECTORS["dvd_fullscreen"],
                harness.SELECTORS["dvd_fullscreen"],
            ],
        )
        self.assertEqual(
            driver.pointer_moves,
            [harness.SELECTORS["player"], harness.SELECTORS["player"]],
        )
        self.assertGreaterEqual(clock.now, 104.0)

    def test_control_timeout_retains_only_bounded_scalar_control_and_debug_state(self):
        control = short_dvd_control_snapshot("decoding")
        control.update({
            "playbackState": "Seeking to 7:24…",
            "positionMS": 444_000,
            "durationMS": 888_000,
            "fastForwardDisabled": True,
            "scrubberDisabled": True,
            "titleCount": 2,
            "titleValue": 1,
        })
        debug = bluray_debug_document()
        debug["stream"]["kind"] = "MEDIA_PAYLOAD_SENTINEL"
        debug["states"].update({
            "playback": "decoding",
            "pipelineStage": "demux-decode",
        })

        with mock.patch.object(
            harness,
            "wait_for_page",
            side_effect=harness.HarnessError("timed out waiting for Blu-ray scrubber restart"),
        ), mock.patch.object(
            harness, "dvd_control_snapshot", return_value=control
        ), mock.patch.object(
            harness, "bluray_debug_snapshot", return_value=debug
        ), self.assertRaises(harness.HarnessError) as caught:
            harness.wait_for_playback_control(
                object(),
                "Blu-ray scrubber restart",
                lambda: False,
                timeout=30,
                baseline_log="",
            )

        message = str(caught.exception)
        self.assertIn("final bounded control/debug state=", message)
        evidence = json.loads(message.split("state=", 1)[1])
        self.assertEqual(evidence["control"]["positionMS"], 444_000)
        self.assertEqual(evidence["control"]["playbackState"], "Seeking to 7:24…")
        self.assertEqual(evidence["debug"]["states"]["playback"], "decoding")
        self.assertEqual(evidence["debug"]["decoderBackend"], "webcodecs-h264")
        self.assertEqual(evidence["debug"]["errors"]["videoDecodeErrors"], 0)
        self.assertEqual(evidence["debug"]["gauges"]["retainedMediaPayloadBytes"], 0)
        self.assertNotIn("stream", evidence["debug"])
        self.assertNotIn("MEDIA_PAYLOAD_SENTINEL", message)
        self.assertLess(len(message), 2048)

    def test_two_x_measurement_rejects_normal_speed_media_progress(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class SlowDriver:
            def __init__(self, clock):
                self.clock = clock

            def execute(self, script, arguments=None):
                arguments = arguments or []
                if "dvd-control-snapshot-v1" in script:
                    position = 10_000 + round((self.clock.now - 100) * 1000)
                    snapshot = short_dvd_control_snapshot("trick")
                    snapshot.update(
                        {
                            "playbackState": "Fast-forwarding 2×",
                            "positionMS": position,
                            "durationMS": 120_000,
                            "currentText": f"0:{position // 1000:02d}",
                            "durationText": "2:00",
                            "fastForwardDisabled": False,
                            "scrubberDisabled": False,
                        }
                    )
                    return snapshot
                if arguments and arguments[0] == harness.SELECTORS["log"]:
                    return ""
                raise AssertionError(f"unexpected script: {script!r}")

        clock = FakeClock()
        with mock.patch.object(harness.time, "monotonic", clock.monotonic), mock.patch.object(
            harness.time, "sleep", clock.sleep
        ), self.assertRaisesRegex(
            harness.HarnessError, "did not advance media position faster"
        ):
            harness.measure_dvd_two_x_advance(
                SlowDriver(clock), "", {"positionMS": 10_000}
            )

    def test_dvd_orchestration_stops_on_page_failure_marker(self):
        class FailingDriver:
            def __init__(self):
                self.log = ""
                self.paired = False

            def navigate(self, origin):
                self.origin = origin

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "panel.hidden=true" in script:
                    return True
                if "KeyboardEvent('keydown'" in script:
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": "idle", "enabled": True}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                if selector == harness.SELECTORS["pair_form"]:
                    self.paired = True
                else:
                    self.log += "2026-01-01T00:00:01Z DVD audio output failed {}\n"

        with self.assertRaisesRegex(harness.HarnessError, "DVD audio output failed"):
            harness.exercise_clear_dvd_playback(
                FailingDriver(), "https://192.168.1.4:8443", "A" * 16
            )

    def test_fixed_dvd_sample_runs_eight_seconds_and_stops_cleanly(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class FakeDriver:
            def __init__(self):
                self.clicks = []
                self.log = "startup\n"
                self.paired = False
                self.state = "idle"
                self.stop_disabled = True
                self.playback_state = "Idle"

            def navigate(self, origin):
                self.origin = origin

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "panel.hidden=true" in script:
                    return True
                if "KeyboardEvent('keydown'" in script:
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if "getImageData" in script:
                    return {
                        "state": self.state,
                        "width": 720,
                        "height": 480,
                        "pixel": [64, 96, 128, 255],
                    }
                if "stopDisabled" in script:
                    return {
                        "state": self.state,
                        "stopDisabled": self.stop_disabled,
                        "playbackState": self.playback_state,
                    }
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": self.state, "enabled": self.state == "idle"}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["pair_form"]:
                    self.paired = True
                elif selector == harness.SELECTORS["dvd_playback"]:
                    self.state = "playing"
                    self.stop_disabled = False
                    self.playback_state = "Playing title 1"
                    self.log += (
                        '2026-01-01T00:00:01Z PLAYBACK READY '
                        '{"kind":"clear-dvd","title":1}\n'
                    )
                elif selector == harness.SELECTORS["dvd_stop"]:
                    self.state = "cancelled"
                    self.stop_disabled = True
                    self.playback_state = "Playback stopped"
                else:
                    raise AssertionError(f"unexpected click {selector}")

        clock = FakeClock()
        driver = FakeDriver()
        with mock.patch.object(harness.time, "monotonic", clock.monotonic), mock.patch.object(
            harness.time, "sleep", clock.sleep
        ):
            facts, details = harness.exercise_clear_dvd_sample(
                driver, "https://192.168.1.4:8443", "A" * 16
            )

        self.assertEqual(
            driver.clicks,
            [
                harness.SELECTORS["pair_form"],
                harness.SELECTORS["dvd_playback"],
                harness.SELECTORS["dvd_stop"],
            ],
        )
        self.assertAlmostEqual(clock.now, 108.0)
        self.assertTrue(facts["audioContext"])
        self.assertEqual(details["sample_seconds"], 8)
        self.assertIs(details["complete"], False)
        self.assertEqual(details["terminal_state"], "cancelled")
        self.assertIs(details["stopped"], True)
        self.assertEqual(
            details["canvas"],
            {"width": 720, "height": 480, "sample_rgba": [64, 96, 128, 255]},
        )

    def test_fixed_bluray_sample_runs_eight_seconds_and_stops_without_retention(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class FakeDriver:
            def __init__(self, clock, decoder_backend):
                self.clock = clock
                self.decoder_backend = decoder_backend
                self.clicks = []
                self.log = "startup\n"
                self.paired = False
                self.state = "idle"
                self.overlay_visible = False

            def navigate(self, origin):
                self.origin = origin

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "panel.hidden=true" in script or "KeyboardEvent('keydown'" in script and "F3" not in script:
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                        "videoDecoder": True,
                        "encodedVideoChunk": True,
                        "videoFrame": True,
                    }
                if "bluray-debug-overlay-enable-v1" in script:
                    self.overlay_visible = True
                    return {"hidden": False, "ariaHidden": "false"}
                if "bluray-debug-snapshot-v1" in script:
                    stage = (
                        "terminal"
                        if self.state == "cancelled"
                        else "sampled" if self.clock.now >= 108 else "initial"
                    )
                    document = (
                        bluray_hevc_debug_document(stage)
                        if self.decoder_backend == "webcodecs-hevc"
                        else bluray_debug_document(stage)
                    )
                    document["stream"]["decoderBackend"] = self.decoder_backend
                    return {
                        "hidden": not self.overlay_visible,
                        "ariaHidden": "false" if self.overlay_visible else "true",
                        "snapshot": json.dumps(
                            document, separators=(",", ":"), sort_keys=True
                        ),
                    }
                if "bluray-playback-dom-v1" in script:
                    stopped = self.state == "cancelled"
                    return {
                        "discKind": "bluray",
                        "blurayState": "playing",
                        "mediaState": "loaded",
                        "protectionState": "inactive",
                        "playbackButtonState": "cancelled" if stopped else "playing",
                        "stopDisabled": stopped,
                        "playbackState": "Playback stopped" if stopped else "Playing clear Blu-ray",
                        "warningAriaHidden": "true",
                        "warningInert": True,
                        "warningVisible": False,
                        "canvasWidth": (
                            3840 if self.decoder_backend == "webcodecs-hevc" else 1920
                        ),
                        "canvasHeight": (
                            2160 if self.decoder_backend == "webcodecs-hevc" else 1080
                        ),
                        "pixel": [0, 0, 0, 0] if stopped else [16, 32, 48, 255],
                        "titleCount": 2,
                        "titleValue": 1,
                    }
                if selector == harness.SELECTORS["log"]:
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": self.state, "enabled": self.state == "idle"}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["pair_form"]:
                    self.paired = True
                    self.log += (
                        '2026-01-01T00:00:01Z BLURAY CLASSIFIED '
                        '{"clear":true,"cataloged":true,'
                        '"protectedOrUnsupported":false,"titleCount":2,"mainTitle":0}\n'
                    )
                elif selector == harness.SELECTORS["dvd_playback"]:
                    self.state = "playing"
                    self.log += (
                        '2026-01-01T00:00:02Z BLURAY PLAYBACK READY '
                        '{"kind":"clear-bluray","title":1,'
                        f'"decoderBackend":"{self.decoder_backend}"}}\n'
                    )
                elif selector == harness.SELECTORS["dvd_stop"]:
                    self.state = "cancelled"
                    self.log += "2026-01-01T00:00:11Z socket closed {}\n"
                else:
                    raise AssertionError(f"unexpected click {selector}")

        controls = {
            "status": "passed",
            "fast_forward": {"status": "passed"},
            "scrubber": {"status": "passed"},
        }

        def exercise_controls_with_seek(client, _baseline):
            client.log += (
                '2026-01-01T00:00:09Z PLAYBACK SEEK REQUEST '
                '{"mediaKind":"bluray","title":1,"playbackEpoch":2}\n'
                '2026-01-01T00:00:10Z BLURAY PLAYBACK READY '
                '{"kind":"clear-bluray","title":1,'
                f'"decoderBackend":"{client.decoder_backend}"}}\n'
            )
            return controls

        for decoder_backend in (
            "webcodecs-h264",
            "ffmpeg-wasm-h264",
            "webcodecs-hevc",
        ):
            with self.subTest(decoder_backend=decoder_backend):
                clock = FakeClock()
                driver = FakeDriver(clock, decoder_backend)
                with mock.patch.object(
                    harness.time, "monotonic", clock.monotonic
                ), mock.patch.object(
                    harness.time, "sleep", clock.sleep
                ), mock.patch.object(
                    harness,
                    "exercise_bluray_playback_controls",
                    side_effect=exercise_controls_with_seek,
                ) as exercise_controls:
                    facts, details = harness.exercise_clear_bluray_sample(
                        driver, "https://192.168.1.4:8443", "A" * 16
                    )

                self.assertEqual(
                    driver.clicks,
                    [
                        harness.SELECTORS["pair_form"],
                        harness.SELECTORS["dvd_playback"],
                        harness.SELECTORS["dvd_stop"],
                    ],
                )
                self.assertAlmostEqual(clock.now, 108.0)
                self.assertTrue(facts["videoDecoder"])
                self.assertEqual(details["decoder_backend"], decoder_backend)
                self.assertEqual(details["sample_seconds"], 8)
                self.assertEqual(details["sample_wall_timeout_seconds"], 30)
                self.assertEqual(details["sample"]["video_frames_rendered"], 192)
                self.assertEqual(details["controls"], controls)
                self.assertEqual(details["ready_epochs"]["ready_epoch_count"], 2)
                self.assertEqual(details["ready_epochs"]["successful_seek_count"], 1)
                self.assertTrue(details["ready_epochs"]["metadata_stable"])
                exercise_controls.assert_called_once_with(driver, "startup\n")
                self.assertEqual(
                    details["stream"]["codedWidth"],
                    3840 if decoder_backend == "webcodecs-hevc" else 1920,
                )
                self.assertEqual(
                    details["stream"]["decoderBackend"], decoder_backend
                )
                self.assertEqual(
                    details["post_control_decoder_backend"], decoder_backend
                )
                self.assertEqual(
                    details["decoder_backend_transition"],
                    {
                        "occurred": False,
                        "reason": "none",
                        "from": decoder_backend,
                        "to": decoder_backend,
                    },
                )
                self.assertEqual(details["terminal_state"], "cancelled")
                self.assertEqual(
                    details["terminal"]["decoder_backend"], decoder_backend
                )
                self.assertEqual(
                    details["terminal"]["retained_media_payload_bytes"], 0
                )
                self.assertTrue(all(details["terminal"]["ownership"].values()))
                self.assertFalse(details["dvd_only_marker_seen"])

    def test_short_hevc_bluray_playback_runs_to_natural_completion(self):
        class FakeClock:
            def __init__(self):
                self.now = 100.0

            def monotonic(self):
                return self.now

            def sleep(self, seconds):
                self.now += seconds

        class FakeDriver:
            def __init__(self, clock):
                self.clock = clock
                self.origin = ""
                self.clicks = []
                self.log = "startup\n"
                self.paired = False
                self.state = "idle"
                self.overlay_visible = False

            def navigate(self, origin):
                self.origin = origin

            def execute(self, script, arguments=None):
                arguments = arguments or []
                selector = arguments[0] if arguments else None
                if "panel.hidden=true" in script or (
                    "KeyboardEvent('keydown'" in script and "F3" not in script
                ):
                    return True
                if "secureContext:self.isSecureContext" in script:
                    return {
                        "origin": self.origin,
                        "secureContext": True,
                        "isolated": True,
                        "worker": True,
                        "webSocket": True,
                        "sharedArrayBuffer": True,
                        "audioContext": True,
                        "canvas2d": True,
                        "videoDecoder": True,
                        "encodedVideoChunk": True,
                        "videoFrame": True,
                    }
                if "bluray-debug-overlay-enable-v1" in script:
                    self.overlay_visible = True
                    return {"hidden": False, "ariaHidden": "false"}
                if "bluray-debug-snapshot-v1" in script:
                    stage = "terminal" if self.state == "passed" else "initial"
                    return {
                        "hidden": not self.overlay_visible,
                        "ariaHidden": "false" if self.overlay_visible else "true",
                        "snapshot": json.dumps(
                            bluray_hevc_debug_document(stage),
                            separators=(",", ":"),
                            sort_keys=True,
                        ),
                    }
                if "bluray-playback-dom-v1" in script:
                    complete = self.state == "passed"
                    return {
                        "discKind": "bluray",
                        "blurayState": "playing",
                        "mediaState": "loaded",
                        "protectionState": "inactive",
                        "playbackButtonState": "passed" if complete else "playing",
                        "stopDisabled": complete,
                        "playbackState": (
                            "Playback complete" if complete else "Playing clear Blu-ray"
                        ),
                        "warningAriaHidden": "true",
                        "warningInert": True,
                        "warningVisible": False,
                        "canvasWidth": 3840,
                        "canvasHeight": 2160,
                        "pixel": [16, 32, 48, 255],
                        "titleCount": 2,
                        "titleValue": 1,
                    }
                if selector == harness.SELECTORS["log"]:
                    if self.state == "playing" and self.clock.now >= 100.4:
                        self.state = "passed"
                        self.log += (
                            '2026-01-01T00:00:02Z PLAYBACK COMPLETE '
                            '{"kind":"clear-bluray","title":1}\n'
                        )
                    return self.log
                if selector == harness.SELECTORS["drive"]:
                    return self.paired
                if selector == harness.SELECTORS["dvd_playback"] and "enabled:" in script:
                    return {"state": self.state, "enabled": self.state == "idle"}
                if selector == harness.SELECTORS["dvd_playback"]:
                    return True
                if selector == harness.SELECTORS["pair_code"]:
                    return None
                raise AssertionError(f"unexpected script/selector: {script!r} {selector!r}")

            def clear(self, _selector):
                pass

            def send_keys(self, _selector, _value):
                pass

            def click(self, selector):
                self.clicks.append(selector)
                if selector == harness.SELECTORS["pair_form"]:
                    self.paired = True
                    self.log += (
                        '2026-01-01T00:00:00Z BLURAY CLASSIFIED '
                        '{"clear":true,"cataloged":true,'
                        '"protectedOrUnsupported":false,"titleCount":2,"mainTitle":0}\n'
                    )
                elif selector == harness.SELECTORS["dvd_playback"]:
                    self.state = "playing"
                    self.log += (
                        '2026-01-01T00:00:01Z BLURAY PLAYBACK READY '
                        '{"kind":"clear-bluray","title":1,'
                        '"decoderBackend":"webcodecs-hevc"}\n'
                    )
                elif selector == harness.SELECTORS["dvd_stop"]:
                    self.state = "cancelled"
                else:
                    raise AssertionError(f"unexpected click {selector}")

        clock = FakeClock()
        driver = FakeDriver(clock)
        with mock.patch.object(
            harness.time, "monotonic", clock.monotonic
        ), mock.patch.object(harness.time, "sleep", clock.sleep):
            facts, details = harness.exercise_clear_bluray_playback(
                driver, "https://192.168.1.4:8443", "A" * 16
            )

        self.assertTrue(facts["videoDecoder"])
        self.assertEqual(
            driver.clicks,
            [harness.SELECTORS["pair_form"], harness.SELECTORS["dvd_playback"]],
        )
        self.assertEqual(details["decoder_backend"], "webcodecs-hevc")
        self.assertTrue(details["complete"])
        self.assertEqual(details["terminal_state"], "passed")
        self.assertEqual(details["stream"]["codedWidth"], 3840)
        self.assertGreater(details["terminal"]["video_frames_rendered"], 0)
        self.assertEqual(details["retained_media_payload_bytes"], 0)

    def test_bluray_multi_seek_controls_run_forward_forward_backward_in_one_session(self):
        class FakeClient:
            pass

        initial = harness.parse_bluray_debug_snapshot(
            encoded_bluray_debug_document("initial")
        )
        snapshots = []
        for index, errors in enumerate((0, 1, 2), start=1):
            document = json.loads(json.dumps(bluray_debug_document("initial")))
            document["counters"].update(
                videoPacketsDemuxed=10 + index * 20,
                videoChunksSubmitted=10 + index * 20,
                videoFramesDecoded=8 + index * 18,
                videoFramesTransferred=8 + index * 18,
                videoFramesReceived=8 + index * 18,
                videoFramesRendered=8 + index * 18,
                videoFramesClosed=8 + index * 18,
                videoDecodeErrors=errors,
                wsBytesReceived=2_000_000 + index * 1_000_000,
                dataInBytes=1_500_000 + index * 900_000,
            )
            snapshots.append(harness.parse_bluray_debug_snapshot(json.dumps(document)))

        controls = []
        for position in (10_000, 10_000, 222_100, 666_100):
            control = short_dvd_control_snapshot("playing")
            control.update(
                playbackState="Playing clear Blu-ray",
                positionMS=position,
                durationMS=888_000,
                currentText="0:10",
                durationText="14:48",
                fastForwardDisabled=False,
                scrubberDisabled=False,
            )
            controls.append(control)

        acknowledgements = []

        def scrubber(_client, _baseline, _before, **kwargs):
            target = kwargs["target_ms"]
            acknowledged = dict(controls[0], positionMS=target + 100)
            acknowledgements.append(target)
            return acknowledged, {"status": "passed", "target_position_ms": target}

        progress_results = [
            (
                snapshot,
                {
                    "decoder_backend": "webcodecs-h264",
                    "video_frames_rendered": 18,
                    "recovered_video_decode_errors": errors,
                    "retained_media_payload_bytes": 0,
                },
            )
            for snapshot, errors in zip(snapshots, (0, 1, 1), strict=True)
        ]
        with mock.patch.object(
            harness, "dvd_control_snapshot", side_effect=controls
        ), mock.patch.object(
            harness, "exercise_dvd_scrubber", side_effect=scrubber
        ), mock.patch.object(
            harness,
            "wait_for_bluray_seek_progress",
            side_effect=progress_results,
        ):
            final, details = harness.exercise_bluray_multi_seek_controls(
                FakeClient(), "baseline", initial
            )

        self.assertEqual(acknowledgements, [222_000, 666_000, 444_000])
        self.assertEqual(
            [seek["direction"] for seek in details["seeks"]],
            ["forward", "forward", "backward"],
        )
        self.assertEqual(details["decoder_backend"], "webcodecs-h264")
        self.assertEqual(details["recovered_video_decode_errors"], 2)
        self.assertEqual(details["retained_media_payload_bytes"], 0)
        self.assertIs(final, snapshots[-1])

    def test_driver_arguments_are_fixed_loopback_forms(self):
        self.assertEqual(
            harness.driver_arguments("chromium", "/usr/bin/chromedriver", 9515),
            [
                "/usr/bin/chromedriver",
                "--port=9515",
                "--allowed-ips=127.0.0.1",
                "--log-level=WARNING",
            ],
        )
        self.assertIn("127.0.0.1", harness.driver_arguments("firefox", "geckodriver", 9515))


class CLITests(unittest.TestCase):
    def test_default_is_plan_and_launches_nothing(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.object(
            harness, "run_command", side_effect=AssertionError("must not run")
        ), mock.patch.object(
            harness.subprocess, "Popen", side_effect=AssertionError("must not launch")
        ):
            self.assertEqual(harness.main([]), 0)
        document = __import__("json").loads(output.getvalue())
        self.assertEqual(document["command"], "plan")
        self.assertEqual(document["side_effects"], "none")
        self.assertIn(
            "browser --mode=clear-dvd-playback",
            "\n".join(document["sequence"]),
        )
        self.assertIn(
            "browser --mode=clear-dvd-sample",
            "\n".join(document["sequence"]),
        )
        self.assertIn(
            "browser --mode=bluray-classification",
            "\n".join(document["sequence"]),
        )
        self.assertIn(
            "browser --mode=clear-bluray-playback",
            "\n".join(document["sequence"]),
        )
        self.assertIn(
            "browser --mode=clear-bluray-sample",
            "\n".join(document["sequence"]),
        )
        self.assertIn(
            "browser --mode=clear-bluray-multi-seek",
            "\n".join(document["sequence"]),
        )
        self.assertIs(
            document["bounds"]["browser_dvd_playback_requires_explicit_mode"],
            True,
        )
        self.assertIs(
            document["bounds"]["browser_dvd_sample_requires_explicit_mode"],
            True,
        )
        self.assertIs(
            document["bounds"]["browser_bluray_classification_requires_explicit_mode"],
            True,
        )
        self.assertIs(
            document["bounds"]["browser_bluray_playback_requires_explicit_mode"],
            True,
        )
        self.assertIs(
            document["bounds"]["browser_bluray_sample_requires_explicit_mode"],
            True,
        )
        self.assertIs(
            document["bounds"]["browser_bluray_multiseek_requires_explicit_mode"],
            True,
        )
        linux_hevc = document["bounds"]["linux_hevc_vaapi_browser_flag"]
        self.assertFalse(linux_hevc["default_enabled"])
        self.assertEqual(
            linux_hevc["arguments"],
            list(harness.LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS),
        )
        self.assertFalse(linux_hevc["hardware_backend_asserted"])

    def test_inquiry_refuses_before_any_hardware_test_without_confirmation(self):
        args = harness.build_parser().parse_args(
            [
                "--drive-by-id=/dev/disk/by-id/ata-test",
                "--sg-device=/dev/sg0",
                "inquiry",
            ]
        )
        with mock.patch.object(
            harness, "identity_test", side_effect=AssertionError("must not touch device")
        ), self.assertRaises(harness.HarnessError):
            harness.inquiry(args)

    def test_browser_refuses_before_driver_launch_without_origin(self):
        args = harness.build_parser().parse_args(["browser", "--mode=sector-bridge"])
        with mock.patch.object(
            harness.subprocess, "Popen", side_effect=AssertionError("must not launch")
        ), self.assertRaises(harness.HarnessError):
            harness.browser(args)

    def test_browser_requires_explicit_sector_mode(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            harness.build_parser().parse_args(["browser"])

    def test_browser_parser_accepts_only_the_seven_explicit_bounded_modes(self):
        parser = harness.build_parser()
        browser_help = parser._subparsers._group_actions[0].choices["browser"].format_help()
        self.assertIn("AVC/HEVC", browser_help)
        self.assertNotIn("8-second H.264", browser_help)
        for mode in (
            "sector-bridge",
            "clear-dvd-playback",
            "clear-dvd-sample",
            "bluray-classification",
            "clear-bluray-playback",
            "clear-bluray-sample",
            "clear-bluray-multi-seek",
        ):
            with self.subTest(mode=mode):
                args = parser.parse_args(["browser", f"--mode={mode}"])
                self.assertEqual(args.command, "browser")
                self.assertEqual(args.mode, mode)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parser.parse_args(["browser", "--mode=manual"])

        self.assertEqual(
            harness.bluray_decoder_effect("webcodecs-hevc"),
            "native WebCodecs HEVC Main 10",
        )
        with self.assertRaisesRegex(harness.HarnessError, "invalid decoder backend"):
            harness.bluray_decoder_effect("ffmpeg-wasm-hevc")

        hevc_args = parser.parse_args([
            "browser",
            "--mode=clear-bluray-playback",
            "--linux-hevc-vaapi",
        ])
        self.assertTrue(hevc_args.linux_hevc_vaapi)

    def test_linux_hevc_vaapi_flag_rejects_firefox_before_launch(self):
        args = harness.build_parser().parse_args([
            "--origin=http://127.0.0.1:8080",
            "--allow-loopback-http",
            "browser",
            "--mode=clear-bluray-playback",
            "--browser-kind=firefox",
            "--linux-hevc-vaapi",
            "--trusted-home-auto",
        ])
        with mock.patch.object(
            harness, "health_check", side_effect=AssertionError("must not probe")
        ), self.assertRaisesRegex(harness.HarnessError, "Chromium/Chrome"):
            harness.browser(args)

    def test_expect_clear_bluray_is_explicit_and_scoped_to_classification_mode(self):
        parser = harness.build_parser()
        ordinary = parser.parse_args(["browser", "--mode=bluray-classification"])
        required = parser.parse_args([
            "browser",
            "--mode=bluray-classification",
            "--expect-clear-bluray",
        ])
        self.assertIs(ordinary.expect_clear_bluray, False)
        self.assertIs(required.expect_clear_bluray, True)

        wrong_mode = parser.parse_args([
            "--origin=http://127.0.0.1:8080",
            "--allow-loopback-http",
            "browser",
            "--mode=sector-bridge",
            "--trusted-home-auto",
            "--expect-clear-bluray",
        ])
        with mock.patch.object(
            harness,
            "health_check",
            side_effect=AssertionError("mode validation must precede browser I/O"),
        ), self.assertRaisesRegex(
            harness.HarnessError,
            "requires --mode=bluray-classification",
        ):
            harness.browser(wrong_mode)

    def test_trusted_home_auto_is_an_explicit_browser_only_opt_in(self):
        parser = harness.build_parser()
        ordinary = parser.parse_args(["browser", "--mode=sector-bridge"])
        automatic = parser.parse_args(
            ["browser", "--mode=sector-bridge", "--trusted-home-auto"]
        )
        self.assertIs(ordinary.trusted_home_auto, False)
        self.assertIs(automatic.trusted_home_auto, True)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parser.parse_args(["--trusted-home-auto", "plan"])

    def test_trusted_home_auto_does_not_require_pair_code_before_health_check(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=sector-bridge",
                "--trusted-home-auto",
            ]
        )
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness,
            "health_check",
            side_effect=harness.HarnessError("health reached"),
        ) as health, mock.patch.object(
            harness.subprocess,
            "Popen",
            side_effect=AssertionError("must not launch after failed health check"),
        ):
            with self.assertRaisesRegex(harness.HarnessError, "health reached"):
                harness.browser(args)
        health.assert_called_once_with("http://127.0.0.1:8080")

    def test_browser_orchestrates_bounded_bluray_classification_and_screenshot(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=bluray-classification",
                "--trusted-home-auto",
                "--expect-clear-bluray",
            ]
        )

        class FakeProcess:
            pid = 123

            def poll(self):
                return 0

        class FakeClient:
            def __init__(self):
                self.closed = False

            def create_session(self, _capabilities):
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def close(self):
                self.closed = True

        client = FakeClient()
        page = {
            "origin": "http://127.0.0.1:8080",
            "secureContext": True,
            "isolated": True,
        }
        classification = {
            "kind": "bluray",
            "outcome": "clear-playback-unavailable",
            "clear": True,
            "protected_or_unsupported": False,
        }
        screenshot = {
            "status": "captured",
            "artifact": "browser-final.png",
            "bytes": 128,
        }
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_bluray_classification",
            return_value=(page, classification),
        ) as exercise, mock.patch.object(
            harness, "save_final_screenshot", return_value=screenshot
        ) as capture:
            summary, logs = harness.browser(args)

        exercise.assert_called_once_with(
            client,
            "http://127.0.0.1:8080",
            "",
            trusted_home_auto=True,
            expect_clear=True,
        )
        capture.assert_called_once_with(client, None)
        self.assertEqual(logs, {})
        self.assertEqual(summary["mode"], "bluray-classification")
        self.assertIs(summary["expect_clear_bluray"], True)
        self.assertEqual(summary["bluray_classification"], classification)
        self.assertEqual(summary["final_screenshot"], screenshot)
        self.assertTrue(summary["bluray_classification_control_present"])
        self.assertFalse(summary["dvd_playback_control_present"])
        self.assertIn("bounded read-only Blu-ray", summary["device_effect"])
        self.assertIn("no title playback", summary["device_effect"])
        self.assertEqual(summary["retained_media_payload_bytes"], 0)
        self.assertTrue(client.closed)

    def test_browser_routes_short_bluray_playback_and_reports_hevc_flag_intent(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=clear-bluray-playback",
                "--browser-kind=chromium",
                "--linux-hevc-vaapi",
                "--trusted-home-auto",
            ]
        )

        class FakeProcess:
            pid = 123

            def poll(self):
                return 0

        class FakeClient:
            def __init__(self):
                self.closed = False
                self.requested_capabilities = None

            def create_session(self, capabilities):
                self.requested_capabilities = capabilities
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def close(self):
                self.closed = True

        client = FakeClient()
        page = {
            "origin": "http://127.0.0.1:8080",
            "secureContext": True,
            "isolated": True,
            "videoDecoder": True,
        }
        playback = {
            "kind": "clear-bluray",
            "decoder_backend": "webcodecs-hevc",
            "complete": True,
            "stopped": True,
            "retained_media_payload_bytes": 0,
        }
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_clear_bluray_playback",
            return_value=(page, playback),
        ) as exercise:
            summary, logs = harness.browser(args)

        exercise.assert_called_once_with(
            client,
            "http://127.0.0.1:8080",
            "",
            trusted_home_auto=True,
        )
        self.assertEqual(logs, {})
        self.assertEqual(summary["mode"], "clear-bluray-playback")
        self.assertEqual(summary["bluray_playback"], playback)
        self.assertTrue(summary["bluray_playback_control_present"])
        self.assertFalse(summary["bluray_sample_control_present"])
        self.assertIn("natural title EOF", summary["device_effect"])
        self.assertIn("native WebCodecs HEVC Main 10", summary["device_effect"])
        self.assertEqual(
            summary["linux_hevc_vaapi"],
            {
                "enabled": True,
                "arguments": list(harness.LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS),
                "intent": "enable clear-HEVC WebCodecs qualification on Linux",
                "hardware_backend_asserted": False,
            },
        )
        browser_arguments = client.requested_capabilities["goog:chromeOptions"]["args"]
        for argument in harness.LINUX_HEVC_VAAPI_BROWSER_ARGUMENTS:
            self.assertEqual(browser_arguments.count(argument), 1)
        self.assertTrue(client.closed)

    def test_browser_routes_clear_bluray_sample_to_native_bounded_mode(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=clear-bluray-sample",
                "--trusted-home-auto",
            ]
        )

        class FakeProcess:
            pid = 123

            def poll(self):
                return 0

        class FakeClient:
            def __init__(self):
                self.closed = False

            def create_session(self, _capabilities):
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def close(self):
                self.closed = True

        client = FakeClient()
        page = {
            "origin": "http://127.0.0.1:8080",
            "secureContext": True,
            "isolated": True,
            "videoDecoder": True,
        }
        playback = {
            "kind": "clear-bluray",
            "decoder_backend": "webcodecs-h264",
            "sample_seconds": 8,
            "stopped": True,
            "retained_media_payload_bytes": 0,
        }
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_clear_bluray_sample",
            return_value=(page, playback),
        ) as exercise:
            summary, logs = harness.browser(args)

        exercise.assert_called_once_with(
            client,
            "http://127.0.0.1:8080",
            "",
            trusted_home_auto=True,
        )
        self.assertEqual(logs, {})
        self.assertEqual(summary["mode"], "clear-bluray-sample")
        self.assertEqual(summary["bluray_playback"], playback)
        self.assertTrue(summary["bluray_sample_control_present"])
        self.assertTrue(summary["dvd_playback_control_present"])
        self.assertFalse(summary["bluray_classification_control_present"])
        self.assertIn("native WebCodecs H.264", summary["device_effect"])
        self.assertIn("8-media-second", summary["device_effect"])
        self.assertEqual(summary["retained_media_payload_bytes"], 0)
        self.assertTrue(client.closed)

    def test_browser_routes_clear_bluray_multiseek_to_bounded_mode(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=clear-bluray-multi-seek",
                "--trusted-home-auto",
            ]
        )

        class FakeProcess:
            pid = 123

            def poll(self):
                return 0

        class FakeClient:
            def __init__(self):
                self.closed = False

            def create_session(self, _capabilities):
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def close(self):
                self.closed = True

        client = FakeClient()
        page = {
            "origin": "http://127.0.0.1:8080",
            "secureContext": True,
            "isolated": True,
            "videoDecoder": True,
        }
        playback = {
            "kind": "clear-bluray",
            "decoder_backend": "webcodecs-h264",
            "multi_seek": {
                "status": "passed",
                "targets_ms": [222_000, 666_000, 444_000],
            },
            "stopped": True,
            "retained_media_payload_bytes": 0,
        }
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_clear_bluray_multi_seek",
            return_value=(page, playback),
        ) as exercise:
            summary, logs = harness.browser(args)

        exercise.assert_called_once_with(
            client,
            "http://127.0.0.1:8080",
            "",
            trusted_home_auto=True,
        )
        self.assertEqual(logs, {})
        self.assertEqual(summary["mode"], "clear-bluray-multi-seek")
        self.assertEqual(summary["bluray_playback"], playback)
        self.assertTrue(summary["bluray_multiseek_control_present"])
        self.assertFalse(summary["bluray_sample_control_present"])
        self.assertTrue(summary["dvd_playback_control_present"])
        self.assertIn("three forward/backward", summary["device_effect"])
        self.assertIn("native WebCodecs H.264", summary["device_effect"])
        self.assertEqual(summary["retained_media_payload_bytes"], 0)
        self.assertTrue(client.closed)

    def test_trusted_home_auto_failure_retains_page_log_with_empty_pair_code(self):
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=sector-bridge",
                "--trusted-home-auto",
            ]
        )
        page_text = "401 /api/v1/session\n404 /favicon.ico\nplayback failed\n"

        class FakeProcess:
            pid = 123

            def poll(self):
                return 0

        class FakeClient:
            def create_session(self, _capabilities):
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def execute(self, script, _arguments=None):
                if script == "return location.origin;":
                    return "http://127.0.0.1:8080"
                if "querySelector" in script:
                    return page_text
                raise AssertionError(f"unexpected script: {script!r}")

            def browser_console(self):
                return []

            def close(self):
                pass

        client = FakeClient()
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_sector_bridge",
            side_effect=harness.HarnessError("synthetic failure"),
        ):
            with self.assertRaises(harness.RunFailure) as caught:
                harness.browser(args)

        self.assertEqual(caught.exception.logs["browser-page"], page_text)
        self.assertNotIn("[REDACTED]", caught.exception.logs["browser-page"])
        self.assertIs(caught.exception.summary["trusted_home_auto"], True)

    def test_post_session_browser_failure_retains_bounded_redacted_diagnostics(self):
        pair_code = "SYNTHETIC-SECRET"
        args = harness.build_parser().parse_args(
            [
                "--origin=http://127.0.0.1:8080",
                "--allow-loopback-http",
                "browser",
                "--mode=clear-dvd-playback",
            ]
        )

        class FakeProcess:
            pid = 123
            returncode = 0

            def poll(self):
                return 0

        class FakeClient:
            def __init__(self):
                self.closed = False

            def create_session(self, _capabilities):
                return {
                    "browserName": "chrome",
                    "browserVersion": "synthetic-1",
                    "platformName": "linux",
                    "acceptInsecureCerts": False,
                }

            def execute(self, script, _arguments=None):
                if script == "return location.origin;":
                    return "http://127.0.0.1:8080"
                if "querySelector" in script:
                    return pair_code + "\n" + "x" * (harness.MAX_CAPTURE_BYTES + 100)
                raise AssertionError(f"unexpected script: {script!r}")

            def browser_console(self):
                return [
                    {
                        "level": "SEVERE",
                        "source": "console-api",
                        "message": f"worker aborted after {pair_code}",
                        "timestamp": 1234,
                        "performance": "must be discarded",
                    }
                ]

            def close(self):
                self.closed = True

        client = FakeClient()
        with mock.patch.dict(os.environ, {"LASERWEB_PAIR_CODE": pair_code}), mock.patch.object(
            harness, "health_check", return_value={"status": 200}
        ), mock.patch.object(
            harness, "browser_programs", return_value=("/driver", "/browser")
        ), mock.patch.object(
            harness, "free_loopback_port", return_value=9515
        ), mock.patch.object(
            harness.subprocess, "Popen", return_value=FakeProcess()
        ), mock.patch.object(
            harness, "wait_for_driver"
        ), mock.patch.object(
            harness, "WebDriver", return_value=client
        ), mock.patch.object(
            harness,
            "exercise_clear_dvd_playback",
            side_effect=harness.HarnessError(f"failed after {pair_code}"),
        ):
            with self.assertRaises(harness.RunFailure) as caught:
                harness.browser(args)

        failure = caught.exception
        self.assertNotIn(pair_code, str(failure))
        self.assertIn("[REDACTED]", str(failure))
        self.assertIs(failure.summary["success"], False)
        self.assertEqual(failure.summary["mode"], "clear-dvd-playback")
        self.assertEqual(
            failure.summary["observed_page_origin"], "http://127.0.0.1:8080"
        )
        self.assertEqual(failure.summary["browser"]["name"], "chrome")
        self.assertIs(failure.summary["page_log_truncated"], True)
        retained = failure.logs["browser-page"]
        self.assertNotIn(pair_code, retained)
        self.assertIn("[REDACTED]", retained)
        self.assertLessEqual(len(retained.encode()), harness.MAX_CAPTURE_BYTES)
        console = failure.logs["browser-console"]
        self.assertNotIn(pair_code, console)
        self.assertIn("worker aborted after [REDACTED]", console)
        self.assertNotIn("performance", console)
        self.assertEqual(
            failure.summary["browser_console"],
            {"status": "captured", "truncated": False},
        )
        self.assertTrue(client.closed)


if __name__ == "__main__":
    unittest.main()
