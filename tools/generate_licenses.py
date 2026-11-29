#!/usr/bin/env python3
"""Generate the self-contained browser license page from vendored texts."""

from __future__ import annotations

import html
from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "internal/server/web/licenses.html"


@dataclass(frozen=True)
class Component:
    slug: str
    name: str
    version: str
    homepage: str
    usage: str
    licenses: tuple[tuple[str, str], ...]


COMPONENTS = (
    Component(
        "go",
        "Go standard library and runtime",
        "module language floor 1.24; built with the installed Go toolchain",
        "https://go.dev/",
        "Compiled into the single laserwebd executable.",
        (("Go BSD-style license", "third_party/licenses/go/LICENSE"),),
    ),
    Component(
        "coder-websocket",
        "github.com/coder/websocket",
        "v1.8.15",
        "https://github.com/coder/websocket",
        "Provides the daemon's WebSocket framing implementation.",
        (("ISC license", "vendor/github.com/coder/websocket/LICENSE.txt"),),
    ),
    Component(
        "libdvdread",
        "libdvdread",
        "7.1.1 post-release snapshot (0f30df53125b564ef45903714403ce0a1e6c5e9e)",
        "https://code.videolan.org/videolan/libdvdread",
        "Reads clear DVD structures inside the browser-owned WebAssembly player.",
        (("GNU GPL version 2", "third_party/licenses/libdvdread/COPYING"),),
    ),
    Component(
        "libdvdnav",
        "libdvdnav",
        "7.0.1 post-release snapshot (8147ccd35e5aae4afdd21171cf7b6b4d8f179d28)",
        "https://code.videolan.org/videolan/libdvdnav",
        "Navigates clear DVD titles inside the browser-owned WebAssembly player.",
        (("GNU GPL version 2", "third_party/licenses/libdvdnav/COPYING"),),
    ),
    Component(
        "ffmpeg",
        "FFmpeg",
        "9.0.1",
        "https://ffmpeg.org/",
        "Provides the complete DVD-Video and Blu-ray disc-codec decoder closures and the separately loaded H.264-only and five-codec video fallbacks. The combined DVD module is GPL-2.0-or-later; the primary Blu-ray and standalone fallback modules are LGPL-2.1-or-later.",
        (
            ("FFmpeg license inventory and notices", "third_party/licenses/ffmpeg/LICENSE.md"),
            ("GNU LGPL version 2.1", "third_party/licenses/ffmpeg/COPYING.LGPLv2.1"),
            ("GNU GPL version 2", "third_party/licenses/ffmpeg/COPYING.GPLv2"),
        ),
    ),
    Component(
        "ijg",
        "Independent JPEG Group code in FFmpeg",
        "three notices carried by FFmpeg 9.0.1",
        "https://ijg.org/",
        "FFmpeg's source and linked codec archive carry three IJG-derived DCT files and their attribution terms.",
        (("Complete notices for the three IJG-derived files", "third_party/licenses/ijg/NOTICE"),),
    ),
    Component(
        "libbluray",
        "libbluray",
        "1.5.0",
        "https://code.videolan.org/videolan/libbluray",
        "Navigates and reads supported clear Blu-ray titles inside the shipped browser-owned WebAssembly player.",
        (("GNU LGPL version 2.1", "third_party/licenses/libbluray/COPYING"),),
    ),
    Component(
        "libudfread",
        "libudfread",
        "1.2.0 (bundled with libbluray 1.5.0)",
        "https://code.videolan.org/videolan/libudfread",
        "Provides the UDF reader used by the shipped clear Blu-ray WebAssembly player.",
        (("GNU LGPL version 2.1", "third_party/licenses/libbluray/libudfread-COPYING"),),
    ),
    Component(
        "asm",
        "ObjectWeb ASM",
        "sources bundled by libbluray; not compiled by LASERWEB",
        "https://asm.ow2.io/",
        "Retained in the pristine libbluray source snapshot but excluded from the no-BD-J build.",
        (("BSD 3-Clause license", "third_party/licenses/libbluray/asm-LICENSE.txt"),),
    ),
    Component(
        "emsdk",
        "Emscripten SDK and generated runtime",
        "6.0.9 image recipe at pinned OCI digest",
        "https://emscripten.org/",
        "Builds the reproducible browser WebAssembly artifacts and supplies their generated JavaScript/WebAssembly runtime; the toolchain image itself is not shipped in laserwebd.",
        (("emsdk MIT license and notices", "build/wasm/toolchain/emsdk-LICENSE"),),
    ),
    Component(
        "musl",
        "musl libc",
        "runtime archive supplied by the pinned Emscripten 6.0.9 toolchain",
        "https://musl.libc.org/",
        "Provides portions of the C library linked into the shipped DVD, Blu-ray, and standalone video-decoder WebAssembly modules.",
        (("Complete musl copyright and license notices", "third_party/licenses/musl/COPYRIGHT"),),
    ),
    Component(
        "dlmalloc",
        "dlmalloc",
        "2.8.6-derived allocator supplied by the pinned Emscripten 6.0.9 toolchain",
        "https://gee.cs.oswego.edu/dl/html/malloc.html",
        "Provides the allocator linked into the shipped DVD, Blu-ray, and standalone video-decoder WebAssembly modules.",
        (("Public-domain notice", "third_party/licenses/dlmalloc/NOTICE"),),
    ),
    Component(
        "compiler-rt",
        "LLVM compiler-rt builtins",
        "libclang_rt.builtins supplied by the pinned Emscripten 6.0.9 toolchain",
        "https://compiler-rt.llvm.org/",
        "Provides compiler support routines and the emscripten_stack functions linked into every shipped WebAssembly module.",
        (("Apache License 2.0 with LLVM Exceptions, and legacy University of Illinois/NCSA and MIT terms", "third_party/licenses/compiler-rt/LICENSE.TXT"),),
    ),
)


def escaped_file(relative_path: str) -> str:
    path = ROOT / relative_path
    return html.escape(path.read_text(encoding="utf-8"), quote=False)


def render_component(component: Component) -> str:
    license_blocks = []
    for title, path in component.licenses:
        license_blocks.append(
            f"""<details open>
          <summary>{html.escape(title)}</summary>
          <pre>{escaped_file(path)}</pre>
        </details>"""
        )
    return f"""<article id="{component.slug}" class="component">
      <h2>{html.escape(component.name)}</h2>
      <p class="version">{html.escape(component.version)}</p>
      <p>{html.escape(component.usage)}</p>
      <p><a href="{html.escape(component.homepage, quote=True)}" rel="external noreferrer">Project homepage</a></p>
      {''.join(license_blocks)}
    </article>"""


def main() -> None:
    navigation = "".join(
        f'<li><a href="#{component.slug}">{html.escape(component.name)}</a></li>'
        for component in COMPONENTS
    )
    components = "\n".join(render_component(component) for component in COMPONENTS)
    document = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#080909">
  <title>LASERWEB third-party licenses</title>
  <link rel="stylesheet" href="/licenses.css">
</head>
<body>
  <main>
    <a class="back" href="/">← Back to player</a>
    <header>
      <img src="/laserweb.png" width="1487" height="413" alt="LASERWEB">
      <h1>Third-party software licenses</h1>
      <p>This page lists LASERWEB's directly shipped or vendored open-source components and includes their complete applicable license texts. Exact source, patch, and build provenance is retained in the repository.</p>
      <p>LASERWEB itself is free software under the GNU Affero General Public License, version 3 or (at your option) any later version. Its complete source code, including the patches and build recipes for the components below, is published at <a href="https://github.com/jaydens-tasty-slop/laserweb" rel="external noreferrer">github.com/jaydens-tasty-slop/laserweb</a>.</p>
    </header>
    <nav aria-label="Third-party projects"><ul>{navigation}</ul></nav>
    {components}
  </main>
</body>
</html>
"""
    OUTPUT.write_text(document, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
