#!/usr/bin/env python3
"""Fetch the pinned upstream native sources into third_party/src/.

The public repository does not carry the upstream source snapshots. This
script downloads each archive named in third_party/manifest.lock from its
official upstream origin, checks the archive SHA-256, unpacks it with the
recorded normalization, and then checks the canonical tree hash. A tree whose
hash differs from the lock is rejected, so the result is byte-for-byte the
snapshot the locked patches, recipes, and shipped WebAssembly were built from.

Usage: build/wasm/fetch_sources.py [--cache DIR] [--force]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MANIFEST = REPO / "third_party" / "manifest.lock"
SOURCE_ROOT = REPO / "third_party" / "src"
USER_AGENT = "laserweb-fetch-sources/1"

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_vendor import tree_sha256  # noqa: E402


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, destination: Path) -> None:
    if not url.startswith("https://"):
        raise SystemExit(f"refusing non-HTTPS source URL: {url}")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=120) as response, destination.open("wb") as out:
        shutil.copyfileobj(response, out)


def unpack(archive: Path, target: Path) -> None:
    """Unpack archive into target, dropping the single outer directory."""
    with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
        scratch_path = Path(scratch)
        with tarfile.open(archive) as bundle:
            bundle.extractall(scratch_path, filter="tar")
        entries = [entry for entry in scratch_path.iterdir() if entry.name != "pax_global_header"]
        if len(entries) != 1 or not entries[0].is_dir():
            raise SystemExit(f"{archive.name}: expected one top-level directory")
        entries[0].rename(target)


def fetch(component: dict, cache: Path, force: bool) -> None:
    name = component["name"]
    upstream = component["upstream"]
    target = REPO / component["source"]["path"]
    want_tree = component["source"]["tree_sha256"]
    if target.exists():
        if not force and tree_sha256(target) == want_tree:
            print(f"{name}: already present and verified")
            return
        shutil.rmtree(target)

    url = upstream["archive_url"]
    archive = cache / url.rsplit("/", 1)[-1]
    if not archive.is_file():
        print(f"{name}: downloading {url}")
        download(url, archive)
    archive_hash = sha256_file(archive)
    if archive_hash != upstream["archive_sha256"]:
        # GitLab regenerates commit archives, so their compressed bytes can
        # change while the contents do not. The tree hash below is decisive.
        print(f"{name}: note: archive SHA-256 {archive_hash} differs from the "
              f"recorded {upstream['archive_sha256']}; checking the tree hash")

    target.parent.mkdir(parents=True, exist_ok=True)
    unpack(archive, target)
    if name == "libbluray":
        # Recorded normalization: omit the inert top-level .gitmodules.
        (target / ".gitmodules").unlink(missing_ok=True)

    got_tree = tree_sha256(target)
    if got_tree != want_tree:
        shutil.rmtree(target)
        raise SystemExit(f"{name}: tree SHA-256 {got_tree}, want {want_tree}; removed")
    print(f"{name}: verified {target.relative_to(REPO)}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cache", type=Path, help="directory for downloaded archives (kept)")
    parser.add_argument("--force", action="store_true", help="replace trees that already verify")
    args = parser.parse_args()
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory() as temporary:
        cache = args.cache.resolve() if args.cache else Path(temporary)
        cache.mkdir(parents=True, exist_ok=True)
        for component in manifest["components"]:
            fetch(component, cache, args.force)
    return 0


if __name__ == "__main__":
    sys.exit(main())
