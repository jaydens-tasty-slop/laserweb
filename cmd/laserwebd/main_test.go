package main

import (
	"bytes"
	"context"
	"encoding/base32"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"laserweb/internal/brokertransport"
	"laserweb/internal/deviceidentity"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
)

func TestValidateConfig(t *testing.T) {
	tests := []struct {
		name       string
		config     config
		wantOrigin string
		wantError  bool
	}{
		{
			name:       "loopback development default origin",
			config:     config{listen: "127.0.0.1:8080", devHTTP: true},
			wantOrigin: "http://127.0.0.1:8080",
		},
		{
			name:       "loopback trusted-home auto-pair",
			config:     config{listen: "127.0.0.1:8080", devHTTP: true, trustedHomeAutoPair: true},
			wantOrigin: "http://127.0.0.1:8080",
		},
		{
			name:       "IPv6 loopback development",
			config:     config{listen: "[::1]:8080", origin: "http://[::1]:8080", devHTTP: true},
			wantOrigin: "http://[::1]:8080",
		},
		{
			name: "TLS LAN",
			config: config{
				listen: "192.168.1.20:8443", origin: "https://laserweb.example:8443",
				certFile: "cert.pem", keyFile: "key.pem",
			},
			wantOrigin: "https://laserweb.example:8443",
		},
		{
			name:       "TLS proxy on loopback",
			config:     config{listen: "127.0.0.1:8080", origin: "https://192.168.1.20:8443", tlsProxy: true},
			wantOrigin: "https://192.168.1.20:8443",
		},
		{name: "TLS proxy on LAN listener", config: config{listen: "192.0.2.10:8080", origin: "https://192.168.1.20:8443", tlsProxy: true}, wantError: true},
		{name: "TLS proxy with HTTP origin", config: config{listen: "127.0.0.1:8080", origin: "http://127.0.0.1:8080", tlsProxy: true}, wantError: true},
		{name: "TLS proxy with dev HTTP", config: config{listen: "127.0.0.1:8080", origin: "https://192.168.1.20:8443", tlsProxy: true, devHTTP: true}, wantError: true},
		{name: "TLS proxy with certificate", config: config{listen: "127.0.0.1:8080", origin: "https://192.168.1.20:8443", tlsProxy: true, certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "TLS proxy without origin", config: config{listen: "127.0.0.1:8080", tlsProxy: true}, wantError: true},
		{name: "bad listener", config: config{listen: "no-port", devHTTP: true}, wantError: true},
		{name: "weak explicit pairing code", config: config{listen: "127.0.0.1:8080", devHTTP: true, pairCode: "short"}, wantError: true},
		{name: "auto-pair with pairing code", config: config{listen: "127.0.0.1:8080", devHTTP: true, trustedHomeAutoPair: true, pairCode: "correct horse battery staple"}, wantError: true},
		{name: "auto-pair with explicitly empty pairing code", config: config{listen: "127.0.0.1:8080", devHTTP: true, trustedHomeAutoPair: true, pairCodeSet: true}, wantError: true},
		{name: "hostname listener", config: config{listen: "localhost:8080", devHTTP: true}, wantError: true},
		{name: "wildcard listener", config: config{listen: "0.0.0.0:8080", devHTTP: true}, wantError: true},
		{name: "public IPv4 listener", config: config{listen: "8.8.8.8:8443", origin: "https://laserweb.example:8443", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "public IPv6 listener", config: config{listen: "[2001:4860:4860::8888]:8443", origin: "https://laserweb.example:8443", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "LAN plain HTTP", config: config{listen: "192.0.2.10:8080", devHTTP: true}, wantError: true},
		{name: "development HTTPS origin", config: config{listen: "127.0.0.1:8080", origin: "https://127.0.0.1:8080", devHTTP: true}, wantError: true},
		{name: "development named origin", config: config{listen: "127.0.0.1:8080", origin: "http://localhost:8080", devHTTP: true}, wantError: true},
		{name: "development TLS flags", config: config{listen: "127.0.0.1:8080", devHTTP: true, certFile: "unused"}, wantError: true},
		{name: "development image over TLS", config: config{listen: "127.0.0.1:8443", origin: "https://laserweb.test:8443", certFile: "cert", keyFile: "key", devImage: "disc.iso"}, wantError: true},
		{name: "development image and physical drive", config: config{listen: "127.0.0.1:8080", devHTTP: true, devImage: "disc.iso", drive: deviceidentity.ConfiguredDrive{ByIDPath: "/dev/disk/by-id/test-optical"}}, wantError: true},
		{name: "invalid development media", config: config{listen: "127.0.0.1:8080", devHTTP: true, devImage: "disc.iso", devMedia: "cd"}, wantError: true},
		{name: "Blu-ray without development image", config: config{listen: "127.0.0.1:8080", devHTTP: true, devMedia: "bluray"}, wantError: true},
		{name: "TLS missing origin", config: config{listen: "192.0.2.10:8443", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "TLS with HTTP origin", config: config{listen: "192.0.2.10:8443", origin: "http://laserweb.example:8443", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "TLS missing key", config: config{listen: "192.0.2.10:8443", origin: "https://laserweb.example:8443", certFile: "cert"}, wantError: true},
		{name: "origin path", config: config{listen: "192.0.2.10:8443", origin: "https://laserweb.example:8443/path", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "origin empty query", config: config{listen: "192.0.2.10:8443", origin: "https://laserweb.example:8443?", certFile: "cert", keyFile: "key"}, wantError: true},
		{name: "origin userinfo", config: config{listen: "192.0.2.10:8443", origin: "https://user@laserweb.example:8443", certFile: "cert", keyFile: "key"}, wantError: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := test.config
			err := validateConfig(&got)
			if (err != nil) != test.wantError {
				t.Fatalf("validateConfig() error = %v, wantError %v", err, test.wantError)
			}
			if !test.wantError && got.origin != test.wantOrigin {
				t.Fatalf("origin = %q, want %q", got.origin, test.wantOrigin)
			}
		})
	}
}

func TestParseConfigRejectsIgnoredAndUnexpectedArguments(t *testing.T) {
	cfg, err := parseConfig([]string{"-dev-http", "-listen=127.0.0.1:8080"})
	if err != nil || !cfg.devHTTP || cfg.listen != "127.0.0.1:8080" {
		t.Fatalf("parseConfig valid = %+v, %v", cfg, err)
	}
	for name, arguments := range map[string][]string{
		"positional":                      {"-dev-http", "unexpected"},
		"unknown":                         {"-not-a-flag"},
		"retired broker flag":             {"-dev-http", "-broker-socket=/run/laserweb/drive0.sock"},
		"maximum in fake":                 {"-dev-http", "-max-data-in=4096"},
		"batching in fake":                {"-dev-http", "-physical-read-bytes=0"},
		"constraint in fake":              {"-dev-http", "-drive-model=MODEL"},
		"empty physical opt-in":           {"-dev-http", "-drive-by-id="},
		"empty development image":         {"-dev-http", "-dev-image="},
		"development media without image": {"-dev-http", "-dev-media=bluray"},
		"invalid development media":       {"-dev-http", "-dev-image=disc.iso", "-dev-media=cd"},
		"image and physical drive":        {"-dev-http", "-dev-image=disc.iso", "-drive-by-id=/dev/disk/by-id/test-optical"},
		"auto-pair and pairing code":      {"-dev-http", "-trusted-home-auto-pair", "-pair-code=correct horse battery staple"},
		"auto-pair and empty code":        {"-dev-http", "-trusted-home-auto-pair", "-pair-code="},
	} {
		t.Run(name, func(t *testing.T) {
			if got, err := parseConfig(arguments); err == nil || got != (config{}) {
				t.Fatalf("parseConfig = %+v, %v", got, err)
			}
		})
	}

	physical, err := parseConfig([]string{
		"-dev-http", "-drive-by-id=/dev/disk/by-id/test-optical", "-max-data-in=4096", "-physical-read-bytes=2048",
	})
	if err != nil || physical.drive.ByIDPath == "" || physical.maxDataIn != 4096 || physical.physicalReadBytes != 2048 {
		t.Fatalf("parseConfig physical = %+v, %v", physical, err)
	}

	autoPair, err := parseConfig([]string{"-dev-http", "-listen=127.0.0.1:8080", "-trusted-home-auto-pair"})
	if err != nil || !autoPair.trustedHomeAutoPair || autoPair.pairCodeSet {
		t.Fatalf("parseConfig trusted-home auto-pair = %+v, %v", autoPair, err)
	}

	blurayImage, err := parseConfig([]string{
		"-dev-http", "-listen=127.0.0.1:8080", "-dev-image=disc.iso", "-dev-media=bluray",
	})
	if err != nil || blurayImage.devImage != "disc.iso" || blurayImage.devMedia != "bluray" {
		t.Fatalf("parseConfig Blu-ray image = %+v, %v", blurayImage, err)
	}
}

func TestWriteStartupNotice(t *testing.T) {
	var normal strings.Builder
	writeStartupNotice(&normal, "fake", config{
		origin: "http://127.0.0.1:8080", pairCode: "PAIRING-CODE-SECRET",
	})
	if output := normal.String(); !strings.Contains(output, "LASERWEB fake drive: http://127.0.0.1:8080") ||
		!strings.Contains(output, "PAIRING-CODE-SECRET") || strings.Contains(output, "auto-pair is enabled") {
		t.Fatalf("normal startup notice = %q", output)
	}

	var automatic strings.Builder
	writeStartupNotice(&automatic, "sgio", config{
		origin: "https://laserweb.example:8443", pairCode: "HIDDEN-PAIRING-CODE",
		trustedHomeAutoPair: true,
	})
	if output := automatic.String(); !strings.Contains(output, "LASERWEB sgio drive: https://laserweb.example:8443") ||
		!strings.Contains(output, "WARNING: trusted-home auto-pair is enabled") ||
		!strings.Contains(output, "any client that can reach https://laserweb.example:8443") ||
		strings.Contains(output, "HIDDEN-PAIRING-CODE") || strings.Contains(output, "One-use pairing code") {
		t.Fatalf("auto-pair startup notice = %q", output)
	}
}

func TestLoadDevelopmentImage(t *testing.T) {
	directory := t.TempDir()
	validPath := filepath.Join(directory, "valid.iso")
	want := make([]byte, 2*int(scsi.LogicalBlockSize))
	for index := range want {
		want[index] = byte(index % 251)
	}
	if err := os.WriteFile(validPath, want, 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := loadDevelopmentImage(validPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("development image bytes changed")
	}
	clear(got)

	unalignedPath := filepath.Join(directory, "unaligned.iso")
	if err := os.WriteFile(unalignedPath, []byte{1}, 0o600); err != nil {
		t.Fatal(err)
	}
	emptyPath := filepath.Join(directory, "empty.iso")
	if err := os.WriteFile(emptyPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	largePath := filepath.Join(directory, "large.iso")
	large, err := os.Create(largePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := large.Truncate(maxDevelopmentImageSize + int64(scsi.LogicalBlockSize)); err != nil {
		large.Close()
		t.Fatal(err)
	}
	if err := large.Close(); err != nil {
		t.Fatal(err)
	}

	for name, path := range map[string]string{
		"missing":   filepath.Join(directory, "missing.iso"),
		"directory": directory,
		"empty":     emptyPath,
		"unaligned": unalignedPath,
		"too large": largePath,
	} {
		t.Run(name, func(t *testing.T) {
			if image, err := loadDevelopmentImage(path); err == nil || image != nil {
				t.Fatalf("loadDevelopmentImage(%q) = %d bytes, %v", path, len(image), err)
			}
		})
	}
}

func TestFakeImage(t *testing.T) {
	image := fakeImage(3)
	if len(image) != 3*int(scsi.LogicalBlockSize) {
		t.Fatalf("length = %d", len(image))
	}
	if image[0] != 0 || image[int(scsi.LogicalBlockSize)+3] != 1 {
		t.Fatal("sector prefixes do not encode deterministic LBAs")
	}
	if image[4] != 4 || image[int(scsi.LogicalBlockSize)+4] != 5 {
		t.Fatal("deterministic payload pattern is wrong")
	}
	if second := fakeImage(3); string(image) != string(second) {
		t.Fatal("fake image is not deterministic")
	}
}

func TestPhysicalDeviceInfoDoesNotExposeStableIdentifier(t *testing.T) {
	info := physicalDeviceInfo(deviceidentity.Identity{}, 4096)
	if info.Backend != "sgio" || info.Vendor != "CONFIGURED" ||
		info.Model != "CONFIGURED OPTICAL DRIVE" || info.MaxDataInBytes != 4096 || info.Fake {
		t.Fatalf("fallback device info = %+v", info)
	}
	if strings.Contains(info.Model, "SECRET123") {
		t.Fatalf("browser-visible model leaks configured identity: %q", info.Model)
	}

	info = physicalDeviceInfo(deviceidentity.Identity{
		ByIDPath: "/dev/disk/by-id/usb-ACME_Optical_Serial-SECRET123",
		Vendor:   "PLEXTOR", Model: "PX-891SAF",
	}, 128*1024)
	if info.Vendor != "PLEXTOR" || info.Model != "PX-891SAF" {
		t.Fatalf("resolved device labels were not preserved: %+v", info)
	}
}

func TestValidatePhysicalConfig(t *testing.T) {
	base := config{
		listen: "127.0.0.1:8080", devHTTP: true, maxDataIn: 128 * 1024,
		drive: deviceidentity.ConfiguredDrive{
			ByIDPath: "/dev/disk/by-id/ata-test-drive", Vendor: "VENDOR", Model: "MODEL",
		},
	}
	if err := validateConfig(&base); err != nil {
		t.Fatalf("valid physical config: %v", err)
	}
	if base.origin != "http://127.0.0.1:8080" {
		t.Fatalf("default origin = %q", base.origin)
	}

	tests := []struct {
		name string
		edit func(*config)
	}{
		{"bad drive", func(cfg *config) { cfg.drive.ByIDPath = "/dev/sg0" }},
		{"bad constraint", func(cfg *config) { cfg.drive.Model = "MODEL\n" }},
		{"small transfer", func(cfg *config) { cfg.maxDataIn = 1 }},
		{"unaligned transfer", func(cfg *config) { cfg.maxDataIn = 2049 }},
		{"large transfer", func(cfg *config) { cfg.maxDataIn = uint64(scsi.MaxDataIn) + uint64(scsi.LogicalBlockSize) }},
		{"small physical read", func(cfg *config) { cfg.physicalReadBytes = 1 }},
		{"unaligned physical read", func(cfg *config) { cfg.physicalReadBytes = 2049 }},
		{"physical read exceeds logical", func(cfg *config) { cfg.physicalReadBytes = cfg.maxDataIn + uint64(scsi.LogicalBlockSize) }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			candidate := base
			test.edit(&candidate)
			if err := validateConfig(&candidate); err == nil {
				t.Fatal("invalid physical configuration was accepted")
			}
		})
	}
}

func TestLeasedDriveDefersAndRotatesGeneration(t *testing.T) {
	machine, err := scsi.NewMachine(128 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	fake, err := scsi.NewFakeDevice(make([]byte, 4*int(scsi.LogicalBlockSize)))
	if err != nil {
		t.Fatal(err)
	}
	local, err := newLeasedDrive(machine, fake, bytes.NewReader([]byte{
		1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
		16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1,
	}))
	if err != nil {
		t.Fatal(err)
	}
	if !machine.Generation().IsZero() {
		t.Fatalf("constructor created generation before a user lease: %x", machine.Generation())
	}

	lease, err := local.OpenLease(context.Background(), brokertransport.LeaseRequest{
		SessionEpoch: 99, LeaseID: [16]byte{8},
	})
	if err != nil {
		t.Fatal(err)
	}
	if lease.Generation == (protocol.Generation{}) || protocol.Generation(machine.Generation()) != lease.Generation {
		t.Fatalf("user lease generation=%x local=%x", lease.Generation, machine.Generation())
	}
	firstGeneration := lease.Generation
	if _, err := local.OpenLease(context.Background(), brokertransport.LeaseRequest{
		SessionEpoch: 100, LeaseID: [16]byte{9},
	}); err == nil {
		t.Fatal("second local lease was accepted")
	}
	result, err := local.Execute(context.Background(), 1, protocol.Exec{
		CDB: []byte{0x12, 0, 0, 0, 36, 0}, Direction: protocol.DirectionFromDevice,
		TransferLength: 36, TimeoutMS: protocol.MinTimeoutMS, ClientReadEpoch: 7,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Outcome != protocol.OutcomeIOCTLCompleted || len(result.Data) != 36 {
		t.Fatalf("lease=%+v result=%+v", lease, result)
	}
	brokertransport.ClearResult(&result)
	if err := local.CloseLease(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !machine.Generation().IsZero() {
		t.Fatalf("close retained generation %x", machine.Generation())
	}

	second, err := local.OpenLease(context.Background(), brokertransport.LeaseRequest{
		SessionEpoch: 100, LeaseID: [16]byte{9},
	})
	if err != nil {
		t.Fatal(err)
	}
	if second.Generation == firstGeneration || second.Generation == (protocol.Generation{}) {
		t.Fatalf("generation did not rotate: first=%x second=%x", firstGeneration, second.Generation)
	}
	if err := local.CloseLease(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := local.Execute(context.Background(), 2, protocol.Exec{}); err == nil {
		t.Fatal("execution without a local lease was accepted")
	}
}

func TestLeasedDriveRejectsMissingDependenciesAndLease(t *testing.T) {
	if local, err := newLeasedDrive(nil, nil, nil); err == nil || local != nil {
		t.Fatalf("invalid constructor = %v, %v", local, err)
	}
	var local *leasedDrive
	if _, err := local.OpenLease(context.Background(), brokertransport.LeaseRequest{}); err == nil {
		t.Fatal("nil local drive opened a lease")
	}
	if _, err := local.Execute(context.Background(), 1, protocol.Exec{}); err == nil {
		t.Fatal("nil local drive executed")
	}
	if err := local.CloseLease(context.Background()); err == nil {
		t.Fatal("nil local drive closed a lease")
	}
}

func TestRandomIdentifiers(t *testing.T) {
	code, err := randomPairCode()
	if err != nil {
		t.Fatal(err)
	}
	if len(code) != 16 {
		t.Fatalf("pair code length = %d, want 16", len(code))
	}
	if _, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(code); err != nil {
		t.Fatalf("pair code is not unpadded base32: %v", err)
	}
	generation, err := randomGeneration()
	if err != nil {
		t.Fatal(err)
	}
	if generation.IsZero() {
		t.Fatal("random generation is zero")
	}
}
