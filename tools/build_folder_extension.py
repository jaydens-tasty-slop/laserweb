#!/usr/bin/env python3
"""Package LASERWEB's folder-source player as an unpacked MV3 Chrome extension.

The extension page plays a clear DVD-Video or Blu-ray folder that the OS has
already mounted (ChromeOS Files app), with no laserwebd. The same directory
can be served as static files from http://localhost (see
serve_folder_extension.py). The page is generated from the daemon's
internal/server/web/index.html; each edit must match exactly once so markup
drift fails the build instead of producing a broken page.

Usage: build_folder_extension.py OUT_DIR [--zip OUT.zip]
"""

import argparse
import hashlib
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "internal/server/web"
EXCLUDED = {"index.html", "package.json", "scsi-worker.js", "read-worker.js"}
ZIP_TIME = (1980, 1, 1, 0, 0, 0)

PAGE_EDITS = [
    ('<html lang="en">', '<html lang="en" data-laserweb-source="folder">'),
    ("<title>LASERWEB optical drive</title>", "<title>LASERWEB folder player</title>"),
    ('<link rel="stylesheet" href="/app.css">',
     '<link rel="stylesheet" href="app.css">\n  <link rel="stylesheet" href="folder-source.css">'),
    ('<a class="brand" href="/" aria-label="LASERWEB home">',
     '<a class="brand" href="index.html" aria-label="LASERWEB home">'),
    ('<a class="license-link player-chrome" href="/licenses.html">',
     '<a class="license-link player-chrome" href="licenses.html">'),
    ('<script type="module" src="/app.js"></script>', '<script type="module" src="app.js"></script>'),
]

MANIFEST = {
    "manifest_version": 3,
    "name": "LASERWEB folder player",
    "version": "0.1.0",
    "description": "Plays a clear (unencrypted) DVD-Video or Blu-ray folder already mounted by the OS. "
                   "No decryption of any kind.",
    "action": {"default_title": "Open LASERWEB folder player"},
    "background": {"service_worker": "background.js"},
    "content_security_policy": {
        "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    # Cross-origin isolation enables SharedArrayBuffer for the threaded FFmpeg
    # fallback decoders. Folder playback itself does not require it.
    "cross_origin_embedder_policy": {"value": "require-corp"},
    "cross_origin_opener_policy": {"value": "same-origin"},
}

BACKGROUND = """chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});
"""


def build_page() -> str:
    page = (WEB / "index.html").read_text(encoding="utf-8")
    for old, new in PAGE_EDITS:
        count = page.count(old)
        if count != 1:
            raise SystemExit(f"index.html edit matched {count} times: {old!r}")
        page = page.replace(old, new)
    count = page.count('src="/laserweb.png"')
    if count != 2:
        raise SystemExit(f"expected two logo references, found {count}")
    page = page.replace('src="/laserweb.png"', 'src="laserweb.png"')
    if '="/' in page:
        raise SystemExit("folder page still contains a root-relative URL")
    return page


def build(out: Path) -> None:
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for source in sorted(WEB.iterdir()):
        if source.is_file() and source.name not in EXCLUDED and not source.name.startswith("."):
            shutil.copyfile(source, out / source.name)
    (out / "index.html").write_text(build_page(), encoding="utf-8")
    (out / "manifest.json").write_text(json.dumps(MANIFEST, indent=2) + "\n", encoding="utf-8")
    (out / "background.js").write_text(BACKGROUND, encoding="utf-8")


def write_zip(directory: Path, destination: Path) -> str:
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        destination.unlink()
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in sorted(p for p in directory.rglob("*") if p.is_file()):
            info = zipfile.ZipInfo(path.relative_to(directory).as_posix(), ZIP_TIME)
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, path.read_bytes())
    return hashlib.sha256(destination.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("out", type=Path, help="unpacked extension directory (replaced)")
    parser.add_argument("--zip", type=Path, help="also write a deterministic zip here")
    args = parser.parse_args()
    out = args.out.resolve()
    if out == ROOT or ROOT in out.parents and out.parent == ROOT:
        raise SystemExit("refusing to replace a repository directory")
    build(out)
    print(f"unpacked extension: {out}")
    if args.zip:
        digest = write_zip(out, args.zip.resolve())
        print(f"zip: {args.zip.resolve()}")
        print(f"sha256: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
