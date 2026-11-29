# Architecture

LASERWEB splits disc playback between a small host daemon and the browser. The
host serves the client and relays read-only drive commands; every step that
understands the disc runs in the browser.

## Components

- **`laserwebd`** (`cmd/laserwebd`, `internal/`): a static Go binary for Linux.
  It serves the web client, admits browsers, and owns one configured optical
  drive. It checks each SCSI command against a fixed allowlist of read-only
  commands, submits it with Linux `SG_IO`, and returns the status and bytes.
  It has no file-system, title, or codec logic, and it rejects every command
  outside the list, including key-exchange, security, write, and
  vendor-specific commands.
- **Web client** (`internal/server/web`): plain JavaScript modules and
  WebAssembly, embedded in `laserwebd`. A transport Worker speaks the binary
  `laserweb.scsi.v1` protocol over one WebSocket. A media Worker builds READ
  commands and runs the disc and codec libraries.
- **WebAssembly modules**: `dvd-player.wasm` (libdvdread, libdvdnav, and
  FFmpeg), `bluray-player.wasm` (libbluray and FFmpeg demuxing and audio
  decoding), `bluray-smoke.wasm` (Blu-ray classification), and two FFmpeg
  video-decoder fallbacks. The disc libraries are built in a clear-only mode,
  and no module contains a decryption backend (see `build/wasm/README.md`).
- **Folder-player extension** (`tools/build_folder_extension.py`): the same
  client packaged as a Chrome extension. It reads a disc folder that the
  operating system has already mounted, presents it to the same modules as a
  synthetic read-only UDF volume, and needs no `laserwebd`.

## Read path

1. The media Worker asks for sectors through `SectorDevice`, which builds a
   READ(10) command.
2. A one-slot `SharedArrayBuffer` mailbox hands the command to the transport
   Worker, which sends it over the WebSocket.
3. `laserwebd` validates it against the command policy, re-checks it just
   before submitting it once with `SG_IO`, and returns the completion and
   data.
4. The bytes return through the mailbox to libdvdread and libdvdnav, or to
   libbluray, which parse the disc's file system and navigation data in
   WebAssembly.
5. FFmpeg demultiplexes the stream. DVD video and audio are decoded in
   WebAssembly and drawn to a canvas and played through Web Audio. Blu-ray
   audio is decoded in WebAssembly; Blu-ray video goes to the browser's
   WebCodecs decoder, or, where supported, the compressed video and the audio
   (as PCM or encoded to Opus) are fed to a Media Source element. FFmpeg
   decodes the video in WebAssembly when the browser cannot.

Before playback, the client checks the disc's protection status. On DVD it
reads the drive's copyright information (the folder player instead samples the
title files for scrambled sectors); on Blu-ray it looks for the AACS, BD+, and
BD-J markers. A protected or unknown disc is refused.

## Pairing and the one-display lease

A browser is admitted with a one-use pairing code printed by `laserwebd` (or
without one when `laserwebd` runs with `-trusted-home-auto-pair`, as the `make`
run targets do) and receives a memory-only session. The generated code is five
base32 characters (24 random bits), matched without regard to case; it is single
use, limited to five attempts a minute, and expires in five minutes. To play, the session takes the drive's exclusive lease and opens the
WebSocket with a one-use ticket. Only one session holds a drive at a time, so
one display plays from it. Any other browser gets `drive_busy`; its **Take
control** action revokes the current lease and socket before acquiring the
drive. The lease expires if the page stops renewing it.
