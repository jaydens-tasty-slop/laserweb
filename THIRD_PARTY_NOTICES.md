# Third-party notices

LASERWEB itself is licensed under AGPL-3.0-or-later (see `LICENSE`). Every
component below keeps its own license, and each is compatible with
AGPL-3.0-or-later: the GPL-2.0-or-later and LGPL-2.1-or-later components may be
used under version 3 of those licenses, which permits combination with
AGPL-3.0, and the remaining licenses are permissive.

## Source availability

The upstream native sources (libdvdread, libdvdnav, libbluray with libudfread,
and FFmpeg) are not stored in this repository. `build/wasm/fetch_sources.py`
downloads each pinned archive from its official upstream origin into the
ignored `third_party/src/` directory and checks the hashes recorded in
`third_party/manifest.lock`. Those archives, the patches in
`third_party/patches/`, and the recipes in `build/wasm/` are the complete
corresponding source of the shipped WebAssembly modules, and they let a
recipient rebuild or relink every LGPL and GPL library. `make source-tarball`
packages the fetched sources with the patches and recipes, and CI publishes
that tarball with every build of `master`.

## Go standard library and runtime

- License: BSD-3-Clause
- Upstream: <https://go.dev/>
- License text: `third_party/licenses/go/LICENSE`

Compiled into the `laserwebd` executable.

## github.com/coder/websocket

- Version: `v1.8.15` (module checksum
  `h1:6B2JPeOGlpff2Uz6vOEH1Vzpi0iUz20A+lPVhPHtNUA=`)
- License: ISC
- Upstream: <https://github.com/coder/websocket>
- License text: `vendor/github.com/coder/websocket/LICENSE.txt`

Vendored unmodified under `vendor/` and compiled into `laserwebd`.

## libdvdread and libdvdnav

- libdvdread commit `0f30df53125b564ef45903714403ce0a1e6c5e9e` (7.1.1
  post-release); libdvdnav commit `8147ccd35e5aae4afdd21171cf7b6b4d8f179d28`
  (7.0.1 post-release)
- License: GPL-2.0-or-later
- Upstream: <https://code.videolan.org/videolan/libdvdread>,
  <https://code.videolan.org/videolan/libdvdnav>
- License texts: `third_party/licenses/libdvdread/`, `third_party/licenses/libdvdnav/`

Both are statically linked with FFmpeg into `dvd-player.wasm`, which is
therefore distributed under GPL-2.0-or-later. libdvdread carries three
GPL-2.0-or-later patches, including a clear-disc-only build mode that compiles
out all libdvdcss loading. libdvdnav is unmodified.

## libbluray and bundled libudfread

- libbluray `1.5.0` (tag commit `d75c88e54c893e5cbf4c61d356477655eb435769`),
  bundling libudfread `1.2.0`
- License: LGPL-2.1-or-later
- Upstream: <https://code.videolan.org/videolan/libbluray>
- License texts: `third_party/licenses/libbluray/`

Statically linked into `bluray-player.wasm` and `bluray-smoke.wasm`. Four
LGPL-2.1-or-later patches add a clear-only, single-thread build mode (AACS,
BD+, and BD-J replaced by unavailable stubs), a sector-read bridge, inert
logging, and disabled local playlist properties. The release archive also
contains ObjectWeb ASM Java source (BSD-3-Clause,
`third_party/licenses/libbluray/asm-LICENSE.txt`); LASERWEB does not compile
it or any other Java.

## FFmpeg

- Release `9.0.1` (archive SHA-256
  `cf38e0e28c7e5605942c4a77755349b0145804a397af37eb1fb4c77cb237f635`)
- License: LGPL-2.1-or-later; the combined DVD module is built with GPL code
  enabled and is GPL-2.0-or-later
- Upstream: <https://ffmpeg.org>
- License texts: `third_party/licenses/ffmpeg/`

Linked into `dvd-player.wasm` (GPL-2.0-or-later), `bluray-player.wasm`,
`ffmpeg-h264-decoder.wasm`, and `ffmpeg-video-decoder.wasm` (all
LGPL-2.1-or-later). No build enables version-3-only or nonfree code. Four
patches fix two DVD-Video demuxer issues and add opt-in logging and
option-parser cutoffs for the decoder-only modules. FFmpeg's libavcodec
includes three files derived from Independent JPEG Group code; their terms
are in `third_party/licenses/ijg/NOTICE` (<https://ijg.org/>).

## Emscripten runtime and system libraries

The WebAssembly modules are built with the Emscripten SDK `6.0.9`, pinned by
OCI digest in `build/wasm/toolchain.lock`. Each shipped module includes code
from these Emscripten components:

- the generated JavaScript runtime: MIT (`build/wasm/toolchain/emsdk-LICENSE`),
  <https://emscripten.org/>;
- musl libc: MIT (`third_party/licenses/musl/COPYRIGHT`),
  <https://musl.libc.org/>;
- the dlmalloc-derived allocator: public domain
  (`third_party/licenses/dlmalloc/NOTICE`),
  <https://gee.cs.oswego.edu/dl/html/malloc.html>;
- LLVM compiler-rt builtins (`libclang_rt.builtins`), which also provide the
  `emscripten_stack_*` functions each module exports: Apache-2.0 WITH
  LLVM-exception, with older portions under the University of Illinois/NCSA
  or MIT licenses (`third_party/licenses/compiler-rt/LICENSE.TXT`),
  <https://compiler-rt.llvm.org/>.

## Test fixtures

The synthetic test discs in `build/wasm/fixtures/` are LASERWEB-authored and
dedicated to the public domain under CC0-1.0.

## Development-only tools

`tools/iphone_debug.py` declares `pymobiledevice3` (GPL-3.0) as an inline `uv`
dependency. It is installed only when a developer runs that tool and is not
distributed with LASERWEB.
