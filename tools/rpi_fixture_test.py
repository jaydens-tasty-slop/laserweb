#!/usr/bin/env python3
"""Regression checks for preserving already installed Pi certificate trust."""

import argparse
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import rpi_fixture as fixture


ENSURE_CA = fixture.ROOT / "deploy/rpi-harness/ensure-ca.sh"


class CAIdentityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = tempfile.TemporaryDirectory(prefix="laserweb-ca-source-")
        cls.original = Path(cls.source.name) / "original"
        cls.replacement = Path(cls.source.name) / "replacement"
        for directory in (cls.original, cls.replacement):
            directory.mkdir()
            subprocess.run(["bash", str(ENSURE_CA), str(directory),
                            str(directory / "ca.sha256"), "new"], check=True,
                           capture_output=True)

    @classmethod
    def tearDownClass(cls):
        cls.source.cleanup()

    def setUp(self):
        self.work = tempfile.TemporaryDirectory(prefix="laserweb-ca-test-")
        self.addCleanup(self.work.cleanup)
        self.root = Path(self.work.name)
        self.tls = self.root / "tls"
        shutil.copytree(self.original, self.tls)
        self.pin = self.tls / "ca.sha256"

    def ensure(self, existing="existing", env=None):
        return subprocess.run(["bash", str(ENSURE_CA), str(self.tls), str(self.pin), existing],
                              capture_output=True, text=True, env=env)

    def test_repeated_deploy_preserves_certificate_and_key_bytes(self):
        before = [(self.tls / name).read_bytes() for name in ("ca.pem", "ca.key", "ca.sha256")]
        for _ in range(2):
            self.assertEqual(self.ensure().returncode, 0)
        self.assertEqual(before, [(self.tls / name).read_bytes()
                                 for name in ("ca.pem", "ca.key", "ca.sha256")])

    def test_adopt_original_ca_without_replacing_it(self):
        before = (self.tls / "ca.pem").read_bytes()
        self.pin.unlink()
        self.assertEqual(self.ensure().returncode, 0)
        self.assertEqual(before, (self.tls / "ca.pem").read_bytes())
        self.assertEqual(self.pin.read_bytes(), (self.original / "ca.sha256").read_bytes())

    def test_missing_certificate_or_key_never_regenerates(self):
        for name in ("ca.pem", "ca.key"):
            with self.subTest(name=name):
                saved = (self.tls / name).read_bytes()
                (self.tls / name).unlink()
                result = self.ensure()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Refusing to generate a replacement", result.stderr)
                self.assertFalse((self.tls / name).exists())
                (self.tls / name).write_bytes(saved)

    def test_missing_both_files_never_regenerates_with_saved_pin(self):
        for name in ("ca.pem", "ca.key"):
            (self.tls / name).unlink()
        self.assertNotEqual(self.ensure(existing="new").returncode, 0)
        self.assertFalse((self.tls / "ca.pem").exists())

    def test_existing_fixture_never_regenerates_even_without_pin(self):
        for name in ("ca.pem", "ca.key", "ca.sha256"):
            (self.tls / name).unlink()
        self.assertNotEqual(self.ensure().returncode, 0)
        self.assertFalse((self.tls / "ca.pem").exists())

    def test_mismatched_private_key_is_rejected(self):
        shutil.copyfile(self.replacement / "ca.key", self.tls / "ca.key")
        result = self.ensure()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match", result.stderr)
        self.assertEqual((self.tls / "ca.pem").read_bytes(), (self.original / "ca.pem").read_bytes())

    def test_replaced_certificate_and_key_are_rejected_by_pin(self):
        for name in ("ca.pem", "ca.key"):
            shutil.copyfile(self.replacement / name, self.tls / name)
        result = self.ensure()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fingerprint changed", result.stderr)
        self.assertEqual(self.pin.read_bytes(), (self.original / "ca.sha256").read_bytes())

    def test_invalid_saved_certificate_is_rejected_without_replacement(self):
        (self.tls / "ca.pem").write_bytes(b"invalid certificate")
        self.assertNotEqual(self.ensure().returncode, 0)
        self.assertEqual((self.tls / "ca.pem").read_bytes(), b"invalid certificate")

    def test_expired_ca_is_rejected_without_automatic_rotation(self):
        # Exercise the actual verifier with a future clock, without changing
        # system time or using OpenSSL-version-specific certificate generation.
        before = (self.tls / "ca.pem").read_bytes()
        programs = self.root / "programs"
        programs.mkdir()
        openssl = shlex.quote(shutil.which("openssl"))
        wrapper = programs / "openssl"
        wrapper.write_text('#!/bin/bash\nif [ "$1" = verify ]; then\n'
                           'shift\nexec ' + openssl + ' verify -attime 2000000000 "$@"\nfi\n'
                           'exec ' + openssl + ' "$@"\n')
        wrapper.chmod(0o700)
        result = self.ensure(env=dict(os.environ, PATH=str(programs) + os.pathsep + os.environ["PATH"]))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expired", result.stderr)
        self.assertEqual((self.tls / "ca.pem").read_bytes(), before)

    def test_workstation_pin_survives_build_cleanup_and_rejects_reimage(self):
        args = argparse.Namespace(host=fixture.DEFAULT_HOST)
        build = self.root / "bin/rpi-fixture"
        build.mkdir(parents=True)
        original = (self.original / "ca.pem").read_bytes()
        replacement = (self.replacement / "ca.pem").read_bytes()
        (build / "ca.pem").write_bytes(original)
        with patch.multiple(fixture, ROOT=self.root, BUILD=build):
            # Adopt the previously distributed certificate, never a new root.
            with self.assertRaisesRegex(SystemExit, "fingerprint changed"):
                fixture.remember_ca(args, replacement)
            der = fixture.remember_ca(args, original)
            self.assertTrue(der)
            shutil.rmtree(build)
            self.assertEqual(fixture.remember_ca(args, original), der)
            with self.assertRaisesRegex(SystemExit, "fingerprint changed"):
                fixture.remember_ca(args, replacement)
            with self.assertRaisesRegex(SystemExit, "CA is missing"):
                fixture.remember_ca(args, b"")


if __name__ == "__main__":
    unittest.main()
