.DEFAULT_GOAL := help

GO ?= go
PODMAN ?= podman
PORT ?= 8080
IMAGE ?= localhost/laserweb:dev
CONTAINER ?= laserweb-local
TRUSTED_HOME_AUTO_PAIR ?= 1
LAN_TRUSTED_HOME_AUTO_PAIR ?= 1
MAX_DATA_IN ?= 131072
PHYSICAL_READ_BYTES ?= 0
DEBUG ?= 0
BROWSER_DEBUG_PORT ?= 9325

ifeq ($(DEBUG),1)
BUILD_TAG_ARGS := -tags=laserweb_debug
BROWSER_DEBUG_ARGS := -browser-debug-listen 127.0.0.1:$(BROWSER_DEBUG_PORT)
BROWSER_DEBUG_PUBLISH := --publish 127.0.0.1:$(BROWSER_DEBUG_PORT):$(BROWSER_DEBUG_PORT)/tcp
else ifeq ($(DEBUG),0)
BUILD_TAG_ARGS :=
BROWSER_DEBUG_ARGS :=
BROWSER_DEBUG_PUBLISH :=
else
$(error DEBUG must be 0 or 1)
endif

ifeq ($(TRUSTED_HOME_AUTO_PAIR),1)
TRUSTED_HOME_PAIR_ARG := -trusted-home-auto-pair
PAIRING_NOTE := the browser will be admitted automatically
else ifeq ($(TRUSTED_HOME_AUTO_PAIR),0)
TRUSTED_HOME_PAIR_ARG :=
PAIRING_NOTE := enter the pairing code printed below
else
$(error TRUSTED_HOME_AUTO_PAIR must be 0 or 1)
endif

BIN_DIR := bin
BINARY := $(BIN_DIR)/laserwebd
DIST_DIR := dist
EXTENSION_DIR := $(DIST_DIR)/laserweb-folder-player

.PHONY: help licenses build dist web extension android source-tarball run run-image test test-go test-web test-tools container-build container-run container-run-image container-run-drive container-run-drive-lan pi-build pi-deploy pi-smoke pi-dvd-sample pi-status pi-restart pi-stop

help:
	@printf '%s\n' \
		'LASERWEB development targets:' \
		'  make build                  Build bin/laserwebd locally' \
		'  make dist                   Cross-build laserwebd for linux-amd64 and linux-armv6 into dist/' \
		'  make web                    Package the static web client as dist/laserweb-web.tar.gz' \
		'  make extension              Build the ChromeOS folder-player extension (dir + zip) in dist/' \
		'  make android                Build the no-root Android app (arm64 APK) into dist/' \
		'                              Needs a JDK and the Android SDK (platform 36, build-tools)' \
		'  make source-tarball         Fetch the upstream native sources; package them with patches and recipes' \
		'  make licenses               Regenerate the embedded license page' \
		'  make run [PORT=8080]        Build and run the fake drive locally' \
		'  make run-image DEV_IMAGE=disc.iso [PORT=8080]' \
		'                              Run a synthetic sector image locally' \
		'  make test                   Run Go, browser-module, and harness unit tests' \
		'  make pi-deploy              Cross-build ARMv6, verify, install and start the test Pi' \
		'  make pi-smoke               Test the Pi drive through LAN TLS/WSS in Chromium' \
		'  make pi-dvd-sample          Play eight seconds of the clear DVD, then Stop' \
		'  make pi-status              Show Pi service state and memory usage' \
		'  make container-build        Build the minimal local Podman image' \
		'  make container-run [PORT=8080]' \
		'                              Run it at http://127.0.0.1:PORT' \
		'  make container-run-image DEV_IMAGE=disc.iso [PORT=8080]' \
		'                              Run one read-only sector image in Podman' \
		'  make container-run-drive DRIVE=/dev/srN [PORT=8080]' \
		'                              Run one physical drive in Podman' \
		'  make container-run-drive-lan DRIVE=/dev/srN LAN_IP=... LAN_ORIGIN=... [PORT=8443]' \
		'                              Run one physical drive over LAN HTTPS' \
		'                              Set LAN_TLS_CERT and LAN_TLS_KEY to certificate files' \
		'  TRUSTED_HOME_AUTO_PAIR=0    Require the one-use pairing code' \
		'  LAN_TRUSTED_HOME_AUTO_PAIR=0 Require the one-use pairing code on the LAN' \
		'  DEBUG=1                   Compile browser debugging; open /?debug=1 to connect' \
		'  BROWSER_DEBUG_PORT=9325    Host loopback command port for debug builds' \
		'  MAX_DATA_IN=131072         Maximum bytes per logical drive READ (up to 524288)' \
		'  PHYSICAL_READ_BYTES=0     Optionally split logical READs into bounded drive commands' \
		'                              LAN defaults: 524288 logical bytes, 131072 physical bytes' \
		'' \
		'container-run targets stay in the foreground; press Ctrl-C to stop them.'

licenses:
	python3 tools/generate_licenses.py

build:
	@mkdir -p "$(BIN_DIR)"
	CGO_ENABLED=0 "$(GO)" build -mod=vendor -trimpath $(BUILD_TAG_ARGS) -o "$(BINARY)" ./cmd/laserwebd

# Release binaries: the container image (linux-amd64) and the Raspberry Pi
# fixture (linux-armv6) targets. Both are static and embed the web client.
dist:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 "$(GO)" build -mod=vendor -trimpath $(BUILD_TAG_ARGS) -o "$(DIST_DIR)/laserwebd-linux-amd64" ./cmd/laserwebd
	CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=6 "$(GO)" build -mod=vendor -trimpath $(BUILD_TAG_ARGS) -o "$(DIST_DIR)/laserwebd-linux-armv6" ./cmd/laserwebd
	cd "$(DIST_DIR)" && sha256sum laserwebd-linux-amd64 laserwebd-linux-armv6 >SHA256SUMS.laserwebd

# The browser client exactly as laserwebd embeds it.
web:
	@mkdir -p "$(DIST_DIR)"
	tar --sort=name --mtime='1980-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
		-czf "$(DIST_DIR)/laserweb-web.tar.gz" -C internal/server web

extension:
	python3 tools/build_folder_extension.py "$(EXTENSION_DIR)" --zip "$(DIST_DIR)/laserweb-folder-player.zip"

# Corresponding source for the shipped WebAssembly modules: the pinned upstream
# GPL/LGPL sources (fetched and hash-checked), our patches, and the recipes.
android:
	@mkdir -p "$(DIST_DIR)"
	OUT="$(CURDIR)/bin/android" deploy/android/app/build.sh
	cp bin/android/laserweb.apk "$(DIST_DIR)/laserweb-android-arm64.apk"
	cd "$(DIST_DIR)" && sha256sum laserweb-android-arm64.apk >SHA256SUMS.android

source-tarball:
	python3 build/wasm/fetch_sources.py
	python3 build/wasm/verify_vendor.py verify
	@mkdir -p "$(DIST_DIR)"
	tar --sort=name --mtime='1980-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
		--exclude='__pycache__' --exclude='build/wasm/out' \
		--transform='s,^,laserweb-third-party-sources/,' -I 'xz -T0' \
		-cf "$(DIST_DIR)/laserweb-third-party-sources.tar.xz" \
		LICENSE THIRD_PARTY_NOTICES.md third_party build/wasm

run: build
	"$(BINARY)" -dev-http -listen "127.0.0.1:$(PORT)" $(TRUSTED_HOME_PAIR_ARG) $(BROWSER_DEBUG_ARGS)

run-image: build
	@test -n "$(DEV_IMAGE)" || { printf '%s\n' 'DEV_IMAGE is required' >&2; exit 2; }
	"$(BINARY)" -dev-http -listen "127.0.0.1:$(PORT)" $(TRUSTED_HOME_PAIR_ARG) $(BROWSER_DEBUG_ARGS) -dev-image "$(DEV_IMAGE)"

test: test-go test-web test-tools

test-go:
	"$(GO)" test -race $(BUILD_TAG_ARGS) ./...

test-web:
	node --test internal/server/webtest/*_test.mjs

test-tools:
	python3 tools/rpi_browser_harness_test.py
	python3 tools/rpi_fixture_test.py

# The disposable Pi fixture uses ./ssh/id_agent by default. Optional arguments
# such as --host and --identity can be supplied through PI_ARGS.
pi-build pi-deploy pi-status pi-restart pi-stop:
	python3 tools/rpi_fixture.py $(PI_ARGS) $(patsubst pi-%,%,$@)

pi-smoke:
	python3 tools/rpi_fixture.py $(PI_ARGS) smoke

pi-dvd-sample:
	python3 tools/rpi_fixture.py $(PI_ARGS) --mode=clear-dvd-sample smoke

container-build: build
	"$(PODMAN)" build --network=none --file Containerfile --tag "$(IMAGE)" .

container-run: container-build
	@printf 'Open http://127.0.0.1:%s; %s.\n' "$(PORT)" "$(PAIRING_NOTE)"
	"$(PODMAN)" run --rm --replace --pull=never \
		--name "$(CONTAINER)" \
		--read-only \
		--cap-drop=all \
		--security-opt=no-new-privileges \
		--network=pasta:--host-lo-to-ns-lo \
		--publish "127.0.0.1:$(PORT):$(PORT)/tcp" \
		$(BROWSER_DEBUG_PUBLISH) \
		"$(IMAGE)" \
		-dev-http $(TRUSTED_HOME_PAIR_ARG) $(BROWSER_DEBUG_ARGS) \
		-listen "127.0.0.1:$(PORT)"

container-run-image: container-build
	@test -n "$(DEV_IMAGE)" || { printf '%s\n' 'DEV_IMAGE is required' >&2; exit 2; }
	@test -f "$(DEV_IMAGE)" || { printf '%s\n' 'DEV_IMAGE must name a regular file' >&2; exit 2; }
	@printf 'Open http://127.0.0.1:%s; %s.\n' "$(PORT)" "$(PAIRING_NOTE)"
	"$(PODMAN)" run --rm --replace --pull=never \
		--name "$(CONTAINER)" \
		--read-only \
		--cap-drop=all \
		--security-opt=no-new-privileges \
		--network=pasta:--host-lo-to-ns-lo \
		--publish "127.0.0.1:$(PORT):$(PORT)/tcp" \
		$(BROWSER_DEBUG_PUBLISH) \
		--mount "type=bind,source=$(abspath $(DEV_IMAGE)),target=/disc.iso,ro" \
		"$(IMAGE)" \
		-dev-http $(TRUSTED_HOME_PAIR_ARG) $(BROWSER_DEBUG_ARGS) \
		-listen "127.0.0.1:$(PORT)" \
		-dev-image /disc.iso

container-run-drive container-run-drive-lan: container-build
	@set -eu; \
	fail() { printf '%s\n' "$$1" >&2; exit 2; }; \
	max_data_in="$(MAX_DATA_IN)"; \
	case "$$max_data_in" in ''|0*|*[!0-9]*) fail 'MAX_DATA_IN must be a whole-sector byte count between 2048 and 524288' ;; esac; \
	[ "$$max_data_in" -ge 2048 ] && [ "$$max_data_in" -le 524288 ] && [ "$$((max_data_in % 2048))" -eq 0 ] || fail 'MAX_DATA_IN must be a whole-sector byte count between 2048 and 524288'; \
	physical_read_bytes="$(PHYSICAL_READ_BYTES)"; \
	case "$$physical_read_bytes" in 0) ;; ''|0*|*[!0-9]*) fail 'PHYSICAL_READ_BYTES must be 0 or a whole-sector byte count within MAX_DATA_IN' ;; *) [ "$$physical_read_bytes" -ge 2048 ] && [ "$$physical_read_bytes" -le "$$max_data_in" ] && [ "$$((physical_read_bytes % 2048))" -eq 0 ] || fail 'PHYSICAL_READ_BYTES must be 0 or a whole-sector byte count within MAX_DATA_IN';; esac; \
	drive="$(DRIVE)"; \
	drive_by_id="$(DRIVE_BY_ID)"; \
	drive_device="$(DRIVE_DEVICE)"; \
	sg_device="$(SG_DEVICE)"; \
	drive_vendor="$(DRIVE_VENDOR)"; \
	drive_model="$(DRIVE_MODEL)"; \
	drive_revision="$(DRIVE_REVISION)"; \
	if [ -n "$$drive" ]; then \
		[ -z "$$drive_by_id$$drive_device$$sg_device" ] || fail 'DRIVE cannot be combined with DRIVE_BY_ID, DRIVE_DEVICE, or SG_DEVICE'; \
		drive_device="$$drive"; \
		drive_name=$${drive_device#/dev/}; \
		case "$$drive_name" in sr0|sr[1-9]|sr[1-9][0-9]*) ;; *) fail 'DRIVE must have the form /dev/srN';; esac; \
		[ "$$drive_device" = "/dev/$$drive_name" ] || fail 'DRIVE must have the form /dev/srN'; \
		[ -b "$$drive_device" ] || fail 'DRIVE must name a block device'; \
		sg_root="/sys/class/block/$$drive_name/device/scsi_generic"; \
		[ -d "$$sg_root" ] || fail 'DRIVE has no SCSI-generic sibling in sysfs'; \
		for entry in "$$sg_root"/sg*; do \
			[ -d "$$entry" ] || continue; \
			[ -z "$$sg_device" ] || fail 'DRIVE has more than one SCSI-generic sibling'; \
			sg_device="/dev/$${entry##*/}"; \
		done; \
		[ -n "$$sg_device" ] || fail 'DRIVE has no SCSI-generic sibling in sysfs'; \
		for candidate in /dev/disk/by-id/ata-* /dev/disk/by-id/usb-* /dev/disk/by-id/*; do \
			[ -L "$$candidate" ] || continue; \
			case "$$candidate" in *-part[0-9]*) continue;; esac; \
			[ "$$candidate" -ef "$$drive_device" ] || continue; \
			drive_by_id="$$candidate"; \
			break; \
		done; \
		[ -n "$$drive_by_id" ] || fail 'DRIVE has no stable /dev/disk/by-id symlink'; \
	fi; \
	[ -n "$$drive_by_id" ] || fail 'DRIVE=/dev/srN is required (or use the legacy three-variable form)'; \
	[ -n "$$drive_device" ] || fail 'DRIVE_DEVICE is required by the legacy form'; \
	[ -n "$$sg_device" ] || fail 'SG_DEVICE is required by the legacy form'; \
	case "$$drive_by_id" in /dev/disk/by-id/*) ;; *) fail 'DRIVE_BY_ID must be an absolute /dev/disk/by-id symlink' ;; esac; \
	case "$${drive_by_id#/dev/disk/by-id/}" in ''|*/*) fail 'DRIVE_BY_ID must name one symlink directly under /dev/disk/by-id' ;; esac; \
	[ -L "$$drive_by_id" ] || fail 'DRIVE_BY_ID must name a symlink'; \
	drive_number=$${drive_device#/dev/sr}; \
	[ "$$drive_number" != "$$drive_device" ] || fail 'DRIVE_DEVICE must have the form /dev/srN'; \
	case "$$drive_number" in ''|*[!0-9]*) fail 'DRIVE_DEVICE must have the form /dev/srN' ;; esac; \
	[ -b "$$drive_device" ] || fail 'DRIVE_DEVICE must name a block device'; \
	sg_number=$${sg_device#/dev/sg}; \
	[ "$$sg_number" != "$$sg_device" ] || fail 'SG_DEVICE must have the form /dev/sgN'; \
	case "$$sg_number" in ''|*[!0-9]*) fail 'SG_DEVICE must have the form /dev/sgN' ;; esac; \
	[ -c "$$sg_device" ] || fail 'SG_DEVICE must name a character device'; \
	[ "$$drive_by_id" -ef "$$drive_device" ] || fail 'DRIVE_BY_ID must resolve to DRIVE_DEVICE'; \
	drive_name=$${drive_device#/dev/}; \
	sg_name=$${sg_device#/dev/}; \
	[ -d "/sys/class/block/$$drive_name/device/scsi_generic/$$sg_name" ] || fail 'SG_DEVICE must be the SCSI-generic sibling of DRIVE_DEVICE'; \
	if [ "$(DRIVE_LAN)" = 1 ]; then \
		[ -n "$(LAN_IP)" ] || fail 'LAN_IP is required (the host LAN address to bind)'; \
		[ -n "$(LAN_ORIGIN)" ] || fail 'LAN_ORIGIN is required (for example https://laserweb.home:8443)'; \
		[ -n "$(LAN_TLS_CERT)" ] || fail 'LAN_TLS_CERT is required (a browser-trusted PEM certificate)'; \
		[ -n "$(LAN_TLS_KEY)" ] || fail 'LAN_TLS_KEY is required (the matching PEM private key)'; \
		[ -r "$(LAN_TLS_CERT)" ] && [ -f "$(LAN_TLS_CERT)" ] || fail 'LAN_TLS_CERT must be a readable regular file'; \
		[ -r "$(LAN_TLS_KEY)" ] && [ -f "$(LAN_TLS_KEY)" ] || fail 'LAN_TLS_KEY must be a readable regular file'; \
		case "$(LAN_TRUSTED_HOME_AUTO_PAIR)" in 0) lan_pair_arg=;; 1) lan_pair_arg=-trusted-home-auto-pair;; *) fail 'LAN_TRUSTED_HOME_AUTO_PAIR must be 0 or 1';; esac; \
		set -- -listen "$(LAN_IP):$(PORT)" -origin "$(LAN_ORIGIN)" -tls-cert /tls.crt -tls-key /tls.key $$lan_pair_arg -drive-by-id "$$drive_by_id"; \
	else \
		set -- -dev-http -listen "127.0.0.1:$(PORT)" $(TRUSTED_HOME_PAIR_ARG) -drive-by-id "$$drive_by_id"; \
	fi; \
	set -- "$$@" -max-data-in "$$max_data_in"; \
	if [ "$(DEBUG)" = 1 ]; then set -- "$$@" $(BROWSER_DEBUG_ARGS); fi; \
	if [ "$$physical_read_bytes" -ne 0 ]; then set -- "$$@" -physical-read-bytes "$$physical_read_bytes"; fi; \
	if [ -n "$$drive_vendor" ]; then set -- "$$@" -drive-vendor "$$drive_vendor"; fi; \
	if [ -n "$$drive_model" ]; then set -- "$$@" -drive-model "$$drive_model"; fi; \
	if [ -n "$$drive_revision" ]; then set -- "$$@" -drive-revision "$$drive_revision"; fi; \
	if [ "$(DRIVE_LAN)" = 1 ]; then \
		if [ "$(LAN_TRUSTED_HOME_AUTO_PAIR)" = 1 ]; then lan_pairing='trusted-home auto-admission is enabled'; else lan_pairing='enter the one-use pairing code printed below'; fi; \
		printf 'Open %s; %s.\n' "$(LAN_ORIGIN)" "$$lan_pairing"; \
		exec "$(PODMAN)" run --rm --replace --pull=never \
			--name "$(CONTAINER)" \
			--read-only \
			--cap-drop=all \
			--security-opt=no-new-privileges \
			--userns=keep-id \
			--user "$$(id -u):$$(id -g)" \
			--network=host \
			--mount "type=bind,source=$(abspath $(LAN_TLS_CERT)),target=/tls.crt,ro" \
			--mount "type=bind,source=$(abspath $(LAN_TLS_KEY)),target=/tls.key,ro" \
			--mount "type=bind,source=/dev/disk/by-id,target=/dev/disk/by-id,ro" \
			--device "$$drive_device:$$drive_device:r" \
			--device "$$sg_device:$$sg_device:r" \
			"$(IMAGE)" "$$@"; \
	else \
		printf 'Open http://127.0.0.1:%s; %s.\n' "$(PORT)" "$(PAIRING_NOTE)"; \
		exec "$(PODMAN)" run --rm --replace --pull=never \
			--name "$(CONTAINER)" \
			--read-only \
			--cap-drop=all \
			--security-opt=no-new-privileges \
			--userns=keep-id \
			--user "$$(id -u):$$(id -g)" \
			--network=pasta:--host-lo-to-ns-lo \
			--publish "127.0.0.1:$(PORT):$(PORT)/tcp" \
			$(BROWSER_DEBUG_PUBLISH) \
			--mount "type=bind,source=/dev/disk/by-id,target=/dev/disk/by-id,ro" \
			--device "$$drive_device:$$drive_device:r" \
			--device "$$sg_device:$$sg_device:r" \
			"$(IMAGE)" "$$@"; \
	fi

container-run-drive-lan: DRIVE_LAN := 1
container-run-drive-lan: MAX_DATA_IN = 524288
container-run-drive-lan: PHYSICAL_READ_BYTES = 131072
