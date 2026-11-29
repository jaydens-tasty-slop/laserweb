#!/usr/bin/env python3
"""Verify LASERWEB's pristine native-source and patch provenance lock."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import Any


REPO = Path(__file__).resolve().parents[2]
MANIFEST = REPO / "third_party" / "manifest.lock"
FORBIDDEN_COMPONENTS = {
    "libdvdcss",
    "libaacs",
    "libbdplus",
    "bdj",
    "bd-j",
    "nonfree",
}
ALLOWED_LICENSE_EXPRESSIONS = {
    "GPL-2.0-or-later",
    "LGPL-2.1-or-later",
}


class VerificationError(RuntimeError):
    pass


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tree_sha256(root: Path) -> str:
    if not root.is_dir():
        raise VerificationError(f"tree does not exist: {root}")
    records: list[tuple[str, str, int, str]] = []
    for path in root.rglob("*"):
        relative = path.relative_to(root).as_posix()
        mode = stat.S_IMODE(path.lstat().st_mode)
        if path.is_symlink():
            records.append(("symlink", relative, mode, os.readlink(path)))
        elif path.is_file():
            records.append(("file", relative, mode, sha256_file(path)))
        elif not path.is_dir():
            raise VerificationError(f"unsupported filesystem entry: {path}")
    digest = hashlib.sha256()
    for record in sorted(records, key=lambda item: item[1].encode("utf-8")):
        encoded = json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        digest.update(encoded)
        digest.update(b"\n")
    return digest.hexdigest()


def require_hex_digest(value: Any, label: str) -> str:
    if not isinstance(value, str) or len(value) != 64:
        raise VerificationError(f"{label} is not a SHA-256 hex digest")
    try:
        int(value, 16)
    except ValueError as error:
        raise VerificationError(f"{label} is not hexadecimal") from error
    return value.lower()


def load_manifest() -> dict[str, Any]:
    try:
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise VerificationError(f"cannot load {MANIFEST}: {error}") from error
    if manifest.get("schema_version") != 1:
        raise VerificationError("unsupported manifest schema")
    components = manifest.get("components")
    if not isinstance(components, list) or not components:
        raise VerificationError("manifest has no components")
    return manifest


def load_series(path: Path) -> list[str]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as error:
        raise VerificationError(f"cannot read patch series {path}: {error}") from error
    names: list[str] = []
    for line_number, raw in enumerate(lines, 1):
        value = raw.strip()
        if not value or value.startswith("#"):
            continue
        if value != raw or "/" in value or value in {".", ".."}:
            raise VerificationError(f"unsafe series entry {path}:{line_number}: {raw!r}")
        names.append(value)
    if len(names) != len(set(names)):
        raise VerificationError(f"duplicate patch in {path}")
    return names


def apply_patch(tree: Path, patch_path: Path) -> None:
    patch = shutil.which("patch")
    if patch is None:
        raise VerificationError("the 'patch' program is required for a nonempty series")
    command = [patch, "--batch", "--forward", "--fuzz=0", "-p1"]
    content = patch_path.read_bytes()
    dry = subprocess.run(
        [*command, "--dry-run"], cwd=tree, input=content,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False,
    )
    report = dry.stdout.decode("utf-8", errors="replace")
    if dry.returncode != 0:
        raise VerificationError(f"patch dry run failed for {patch_path}:\n{report}")
    if "offset" in report.lower() or "fuzz" in report.lower():
        raise VerificationError(f"patch needs offset/fuzz for {patch_path}:\n{report}")
    applied = subprocess.run(
        command, cwd=tree, input=content,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False,
    )
    report = applied.stdout.decode("utf-8", errors="replace")
    if applied.returncode != 0 or "offset" in report.lower() or "fuzz" in report.lower():
        raise VerificationError(f"patch application was not exact for {patch_path}:\n{report}")


def verify_file_hash(path: Path, expected: Any, label: str) -> None:
    expected_digest = require_hex_digest(expected, label)
    if not path.is_file():
        raise VerificationError(f"missing {label}: {path}")
    actual = sha256_file(path)
    if actual != expected_digest:
        raise VerificationError(f"{label} hash {actual}, want {expected_digest}: {path}")


def verify_component(component: dict[str, Any]) -> None:
    name = component.get("name")
    if not isinstance(name, str) or not name or "/" in name:
        raise VerificationError(f"invalid component name: {name!r}")
    if name.lower() in FORBIDDEN_COMPONENTS:
        raise VerificationError(f"forbidden component in manifest: {name}")

    upstream = component.get("upstream", {})
    provenance_files = upstream.get("provenance_files", [])
    if not isinstance(provenance_files, list):
        raise VerificationError(f"{name} provenance files is not a list")
    for item in provenance_files:
        verify_file_hash(
            REPO / item.get("path", ""), item.get("sha256"), f"{name} provenance"
        )

    source = component.get("source", {})
    source_path = REPO / source.get("path", "")
    expected_source_hash = require_hex_digest(source.get("tree_sha256"), f"{name} source tree")
    nested_git = [
        entry for entry in source_path.rglob("*")
        if entry.name in {".git", ".gitmodules"}
    ]
    if nested_git:
        raise VerificationError(f"nested Git state in pristine source: {nested_git[0]}")
    actual_source_hash = tree_sha256(source_path)
    if actual_source_hash != expected_source_hash:
        raise VerificationError(
            f"{name} pristine tree hash {actual_source_hash}, want {expected_source_hash}"
        )

    license_data = component.get("license", {})
    expression = license_data.get("expression")
    if expression not in ALLOWED_LICENSE_EXPRESSIONS:
        raise VerificationError(f"unreviewed {name} license expression: {expression!r}")
    license_files = license_data.get("files")
    if not isinstance(license_files, list) or not license_files:
        raise VerificationError(f"{name} has no locked license files")
    for item in license_files:
        verify_file_hash(REPO / item.get("path", ""), item.get("sha256"), f"{name} license")
    unbuilt_bundled = license_data.get("unbuilt_bundled_source")
    if unbuilt_bundled is not None:
        if not isinstance(unbuilt_bundled, dict):
            raise VerificationError(f"{name} unbuilt bundled license is not an object")
        verify_file_hash(
            REPO / unbuilt_bundled.get("license_path", ""),
            unbuilt_bundled.get("license_sha256"),
            f"{name} unbuilt bundled license",
        )

    patch_data = component.get("patches", {})
    series_path = REPO / patch_data.get("series", "")
    series = load_series(series_path)
    patches = patch_data.get("ordered")
    if not isinstance(patches, list):
        raise VerificationError(f"{name} ordered patches is not a list")
    locked_names = [item.get("file") for item in patches]
    if series != locked_names:
        raise VerificationError(f"{name} series {series!r}, lock has {locked_names!r}")
    patch_dir = series_path.parent
    actual_patch_files = sorted(path.name for path in patch_dir.glob("*.patch"))
    if actual_patch_files != sorted(series):
        raise VerificationError(
            f"{name} unlisted/missing patch files: disk={actual_patch_files!r}, series={series!r}"
        )
    for item in patches:
        verify_file_hash(patch_dir / item["file"], item.get("sha256"), f"{name} patch")

    expected_patched_hash = require_hex_digest(
        patch_data.get("patch_set_tree_sha256"), f"{name} patched tree"
    )
    with tempfile.TemporaryDirectory(prefix=f"laserweb-verify-{name}-") as temporary:
        patched_tree = Path(temporary) / name
        shutil.copytree(source_path, patched_tree, symlinks=True)
        for filename in series:
            apply_patch(patched_tree, patch_dir / filename)
        actual_patched_hash = tree_sha256(patched_tree)
    if actual_patched_hash != expected_patched_hash:
        raise VerificationError(
            f"{name} patched tree hash {actual_patched_hash}, want {expected_patched_hash}"
        )

    features = component.get("build", {}).get("features", {})
    for forbidden in ("libdvdcss", "libaacs", "libbdplus", "bd_j", "nonfree"):
        if features.get(forbidden) is not False:
            raise VerificationError(f"{name} must explicitly disable {forbidden}")
    if name == "ffmpeg":
        for forbidden in (
            "gpl", "version3", "network", "protocols", "devices", "filters",
            "encoders", "muxers", "programs", "pthread_build",
        ):
            if features.get(forbidden) is not False:
                raise VerificationError(f"ffmpeg must explicitly disable {forbidden}")
        if features.get("custom_avio") is not True:
            raise VerificationError("ffmpeg must explicitly enable custom AVIO")
        for required_proof in (
            "positive_custom_avio_eof",
            "positive_mpeg2video_decode",
            "positive_ac3_decode",
            "positive_probe_denies_io_imports",
            "probes_call_no_host_imports_after_ctors",
            "forced_stream_codec_ids",
        ):
            if features.get(required_proof) is not True:
                raise VerificationError(f"ffmpeg must require {required_proof}")
        if features.get("fixture_sha256") != (
            "d6d352168c3018a42e84735a11a6fc32"
            "b18030aabff8fa715f109519963cbb1f"
        ):
            raise VerificationError("ffmpeg positive fixture policy changed")
        expected_fixture = {
            "fixture_path": "build/wasm/fixtures/ffmpeg-positive.mpg",
            "fixture_generator": "build/wasm/generate_ffmpeg_fixture.py",
            "fixture_size": 4096,
            "fixture_mpeg2_frames": 2,
            "fixture_ac3_frames": 2,
            "fixture_ac3_samples": 3072,
        }
        for key, expected in expected_fixture.items():
            if features.get(key) != expected:
                raise VerificationError(f"ffmpeg {key} policy changed")
        expected_components = [
            "mpeg2video_decoder", "ac3_decoder", "ac3_parser",
            "mpegvideo_parser", "mpegps_demuxer", "mpegts_demuxer",
        ]
        if features.get("enabled_components") != expected_components:
            raise VerificationError("ffmpeg enabled-component policy changed")

    build = component.get("build", {})
    verify_file_hash(
        REPO / build.get("recipe", ""), build.get("recipe_sha256"), f"{name} build recipe"
    )
    manifest = load_manifest()
    if build.get("toolchain_digest") != manifest.get("toolchain", {}).get("image_digest"):
        raise VerificationError(f"{name} build and manifest toolchain digests differ")


def verify() -> None:
    manifest = load_manifest()
    components = manifest["components"]
    names = [component.get("name") for component in components]
    if len(names) != len(set(names)):
        raise VerificationError("duplicate component name")

    source_root = REPO / "third_party" / "src"
    disk_sources = sorted(path.name for path in source_root.iterdir() if path.is_dir())
    if disk_sources != sorted(names):
        raise VerificationError(f"source directories {disk_sources!r}, manifest has {sorted(names)!r}")
    for component in components:
        verify_component(component)

    recipes = manifest.get("build_recipe_files")
    if not isinstance(recipes, list) or not recipes:
        raise VerificationError("manifest has no build recipe hashes")
    for recipe in recipes:
        verify_file_hash(
            REPO / recipe.get("path", ""), recipe.get("sha256"), "build recipe"
        )

    toolchain = json.loads((REPO / "build" / "wasm" / "toolchain.lock").read_text(encoding="utf-8"))
    locked_digest = manifest.get("toolchain", {}).get("image_digest")
    if locked_digest != toolchain.get("image_digest"):
        raise VerificationError("manifest and toolchain.lock image digests differ")
    if not isinstance(locked_digest, str) or not locked_digest.startswith("sha256:"):
        raise VerificationError("toolchain image is not content-addressed")
    provenance = toolchain.get("archived_provenance")
    if not isinstance(provenance, list) or not provenance:
        raise VerificationError("toolchain has no archived recipe/SBOM provenance")
    for item in provenance:
        verify_file_hash(
            REPO / item.get("path", ""), item.get("sha256"), "toolchain provenance"
        )
    if toolchain.get("sbom_scope") != "provenance-minimum":
        raise VerificationError("unexpected toolchain SBOM scope")


def main() -> int:
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(dest="command", required=True)
    subcommands.add_parser("verify", help="verify manifest, sources, patches, and recipes")
    tree_parser = subcommands.add_parser("tree-hash", help="print the canonical SHA-256 of a tree")
    tree_parser.add_argument("path", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "tree-hash":
            print(tree_sha256(args.path.resolve()))
        else:
            verify()
            print(f"verified {MANIFEST.relative_to(REPO)}")
    except (VerificationError, OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"vendor verification failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
