# Third-party native sources

LASERWEB's WebAssembly modules are built from four upstream projects:
libdvdread, libdvdnav, libbluray (with its bundled libudfread), and FFmpeg.

| Path | Contents |
|---|---|
| `manifest.lock` | Upstream URLs, archive and tree hashes, license hashes, patch order, and build-recipe hashes |
| `patches/<name>/` | LASERWEB patches, applied in the order listed in `series` (empty for libdvdnav) |
| `licenses/<name>/` | Copies of the upstream license texts |
| `provenance/` | Release signatures, signing keys, and published checksums |
| `src/<name>/` | Upstream source, fetched on demand and not tracked |

## Fetch and verify

```sh
python3 build/wasm/fetch_sources.py
python3 build/wasm/verify_vendor.py verify
```

`fetch_sources.py` downloads each archive from its official upstream origin,
checks its SHA-256, and checks the canonical tree hash below. The only
normalization is removing libbluray's top-level `.gitmodules`.
`verify_vendor.py` then checks every recorded hash and confirms that each patch
applies with zero fuzz.

## Patches

- **libdvdread:** a clear-disc-only build mode that compiles out every
  libdvdcss declaration, loader call, and loader string; a fix that skips a
  redundant type probe in `DVDOpenStream2`; and a no-op fallback logger.
- **libbluray:** a clear-only, single-thread build mode that replaces the AACS,
  BD+, and BD-J backends with unavailable stubs and loads no library; a
  synchronous sector-read bridge for the browser; inert logging; and disabled
  local playlist properties.
- **FFmpeg:** two DVD-Video demuxer fixes (a missing link dependency and
  time-map seeking), plus opt-in logging and option-parser cutoffs for the
  decoder-only modules.
- **libdvdnav:** none.

Each patch header records its rationale, license, and tests. Upstream source
is never edited in place.

## Canonical tree hash

`build/wasm/verify_vendor.py` hashes a sorted sequence of canonical JSON records
for every regular file and symbolic link below a tree. A file record contains
`["file", relative POSIX path, permission bits, SHA-256(content)]`; a symlink
record contains `["symlink", relative POSIX path, permission bits, target]`.
Records use compact JSON, UTF-8, one LF terminator, and bytewise path order.
Directories are excluded.

## Updating a component

1. Record the new upstream archive URL and SHA-256 in `manifest.lock`.
2. Fetch it with `fetch_sources.py` and record its tree hash.
3. Rebase every patch in `series`; never edit `src/<name>`.
4. Update license and patch hashes, rebuild the modules (see
   `build/wasm/README.md`), and run `make test`.
