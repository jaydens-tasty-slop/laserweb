<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="laserweb-white.png">
    <img src="laserweb.png" alt="LASERWEB logo" width="320">
  </picture>
</p>

# LASERWEB - Play unancrypted 4K UHD, Blu-Ray, and DVD in your browser or Android or ChromeOS

This is a little proof of concept showing that you can in fact play optical media
from a web browser. There is no re-encoding here, the device with the disc drive
can be as underpowered as an RPI Model B 512mb, since all it is doing is 
acting as an SCSI proxy.

Note that this project can only play unencrypted discs, `libdvdcss` and `libaacs` 
are not included, but it seems likely that they could be added in very easily.

This was created as part of a filing for [Optical Endgame](https://opticalendgame.jayd.ml),
an advocacy project pushing for reasonable bypass of disc drm.

## [Here is a demo video showing it off playing on a bunch of platforms!](https://youtu.be/M2-owak_3Cs)

### [Blog Post](https://jayd.ml/2026/11/29/laserweb-playing-4k-uhd-in-browser.html) here

Laserweb has been tested with:
- DVD
- H.264 Blu-ray at 1080p
- 4K UHD Blu-ray

On:
- Chrome and Firefox (note that on Linux, you may have to do hackery to enable 
  H.265 decoding)
- On Linux, Windows 10, ChromeOS, MacOS
- On a 9 year old Galaxy Tab S3 running Android
- iPhone 12 on iOS 27
- Moto G 2021 running latest LineageOS via browser/rpi
- Same moto G but running the native APK

> **COGNITOHAZARD WARNING:** The rest of this README was written by a robot. Beware!

Browser-based player for unencrypted DVD and Blu-ray discs.

> [!WARNING]
> **Beta software.** Expect bugs, limited disc, drive, and browser support,
> and breaking changes.

## What it does

LASERWEB plays an unencrypted DVD-Video or Blu-ray disc from an optical drive
on a Linux machine in a web browser, on that machine or another device on your
home network. The Go daemon `laserwebd` serves the player and relays
read-only drive commands; the browser reads the disc and decodes it with
WebAssembly builds of libdvdread, libdvdnav, libbluray, and FFmpeg, plus its
own video decoders. One browser holds the drive at a time, so one display
plays it. Playback is by title; disc menus are not supported.

The ChromeOS folder-player extension plays an unencrypted disc folder that the
operating system has already mounted, without `laserwebd`.

LASERWEB has no CSS, AACS, or BD+ authentication, key exchange, or decryption
code. Protected discs are refused.

## Build and run

Needs Linux and Go 1.24 or newer; the tests also need a C compiler, Node.js,
and Python 3.

```sh
make test                                 # Go, browser-module, and tool tests
make run                                  # fake drive at http://127.0.0.1:8080
make container-run-drive DRIVE=/dev/sr0   # a real drive, in rootless Podman
make dist                                 # static laserwebd, linux-amd64 and linux-armv6
make extension                            # dist/laserweb-folder-player/ and .zip
```

Each push to `master` publishes a beta release with the `laserwebd` binaries,
the web client, the extension, and the third-party sources; see
[Releases](https://github.com/jaydens-tasty-slop/laserweb/releases).

To install the extension, open `chrome://extensions`, turn on Developer mode,
choose **Load unpacked**, and select `dist/laserweb-folder-player/`. Run
`make help` for LAN (HTTPS) targets and options, and see `deploy/systemd/` for
a service install. [`ARCHITECTURE.md`](ARCHITECTURE.md) explains the design.

The `?protectedAttempt=1` page parameter is a diagnostic: it lets a protected
disc's reads reach the drive to log where playback stops, and it decrypts
nothing.

## License

Copyright (C) 2026 LASERWEB contributors. LASERWEB is licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE)
(`AGPL-3.0-or-later`). Third-party components keep their own licenses; see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
