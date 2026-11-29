//go:build linux && (amd64 || arm64 || arm)

package brokerfingerprint

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"strings"
	"testing"

	"laserweb/internal/brokeripc"
	"laserweb/internal/deviceidentity"
	"laserweb/internal/scsi"
)

var testDrive = deviceidentity.ConfiguredDrive{
	ByIDPath:  "/dev/disk/by-id/ata-LASERWEB_TEST_123",
	Vendor:    "LASER WEB",
	Model:     "OPTICAL MODEL",
	Revision:  "1.0A",
	SysfsPath: "/sys/devices/pci0000:00/mock/target0",
}

func TestBuildArtifactID(t *testing.T) {
	got, err := BuildArtifactID(strings.NewReader("abc"))
	if err != nil {
		t.Fatal(err)
	}
	want := sha256.Sum256([]byte("abc"))
	if got != want || hex.EncodeToString(got[:]) != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatalf("BuildArtifactID = %x", got)
	}

	for name, reader := range map[string]io.Reader{
		"nil":   nil,
		"empty": strings.NewReader(""),
		"error": errorReader{},
	} {
		t.Run(name, func(t *testing.T) {
			result, err := BuildArtifactID(reader)
			if err == nil || result != ([sha256.Size]byte{}) {
				t.Fatalf("BuildArtifactID = %x, %v", result, err)
			}
			if name == "empty" && !errors.Is(err, ErrEmptyBuildArtifact) {
				t.Fatalf("empty error = %v", err)
			}
		})
	}
}

type errorReader struct{}

func (errorReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }

func TestConfiguredDriveHashIsCanonicalAndPinned(t *testing.T) {
	first, err := ConfiguredDriveHash(testDrive)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ConfiguredDriveHash(testDrive)
	if err != nil || first != second || first == ([sha256.Size]byte{}) {
		t.Fatalf("second hash = %x, %v", second, err)
	}
	// This fixture pins the field order, length-prefix encoding, and domain.
	const wantHex = "b827ac501191122364b22171c2c1fe20eebcb35e083bca1644ecc5e519f8dd51"
	if got := hex.EncodeToString(first[:]); got != wantHex {
		t.Fatalf("configured drive hash = %s, want %s", got, wantHex)
	}

	for name, mutate := range map[string]func(*deviceidentity.ConfiguredDrive){
		"path":     func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath += "x" },
		"vendor":   func(d *deviceidentity.ConfiguredDrive) { d.Vendor += "x" },
		"model":    func(d *deviceidentity.ConfiguredDrive) { d.Model += "x" },
		"revision": func(d *deviceidentity.ConfiguredDrive) { d.Revision += "x" },
		"sysfs":    func(d *deviceidentity.ConfiguredDrive) { d.SysfsPath += "x" },
	} {
		t.Run(name, func(t *testing.T) {
			changed := testDrive
			mutate(&changed)
			hash, err := ConfiguredDriveHash(changed)
			if err != nil || hash == first {
				t.Fatalf("changed hash = %x, %v", hash, err)
			}
		})
	}

	// Length prefixes prevent field-boundary ambiguity.
	a := testDrive
	a.Vendor, a.Model = "a", "bc"
	b := testDrive
	b.Vendor, b.Model = "ab", "c"
	aHash, err := ConfiguredDriveHash(a)
	if err != nil {
		t.Fatal(err)
	}
	bHash, err := ConfiguredDriveHash(b)
	if err != nil || aHash == bHash {
		t.Fatalf("ambiguous field hashes = %x / %x, %v", aHash, bHash, err)
	}
}

func TestConfiguredDriveHashRejectsUnsafeConfiguration(t *testing.T) {
	long := strings.Repeat("x", maxConstraint+1)
	for name, mutate := range map[string]func(*deviceidentity.ConfiguredDrive){
		"empty path":        func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath = "" },
		"relative path":     func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath = "ata-drive" },
		"wrong directory":   func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath = "/dev/ata-drive" },
		"noncanonical path": func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath = "/dev/disk/by-id/../by-id/drive" },
		"newline name":      func(d *deviceidentity.ConfiguredDrive) { d.ByIDPath += "\n" },
		"long vendor":       func(d *deviceidentity.ConfiguredDrive) { d.Vendor = long },
		"empty model":       func(d *deviceidentity.ConfiguredDrive) { d.Model = " \t" },
		"revision newline":  func(d *deviceidentity.ConfiguredDrive) { d.Revision = "1\n" },
		"relative sysfs":    func(d *deviceidentity.ConfiguredDrive) { d.SysfsPath = "devices/mock" },
		"unclean sysfs":     func(d *deviceidentity.ConfiguredDrive) { d.SysfsPath = "/sys/devices/../mock" },
		"sysfs newline":     func(d *deviceidentity.ConfiguredDrive) { d.SysfsPath += "\n" },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := testDrive
			mutate(&invalid)
			hash, err := ConfiguredDriveHash(invalid)
			if !errors.Is(err, ErrInvalidConfiguration) || hash != ([sha256.Size]byte{}) {
				t.Fatalf("ConfiguredDriveHash = %x, %v", hash, err)
			}
		})
	}
}

func TestDevelopmentHandshake(t *testing.T) {
	build := sha256.Sum256([]byte("broker executable"))
	handshake, err := DevelopmentHandshake(DevelopmentOptions{
		BuildID: build, Drive: testDrive, MaximumDataInBytes: 128 * 1024,
	})
	if err != nil {
		t.Fatal(err)
	}
	driveHash, _ := ConfiguredDriveHash(testDrive)
	if handshake.BuildID != build || handshake.DriveIdentityHash != driveHash ||
		handshake.PolicyRevision != DevelopmentPolicyRevision ||
		handshake.MaximumFrameSize != brokeripc.MaxFrameSize ||
		handshake.MaximumDataInBytes != 128*1024 {
		t.Fatalf("handshake = %+v", handshake)
	}
	if handshake.SchemaHash == handshake.PolicyHash || handshake.SchemaHash == handshake.ValidatorHash ||
		handshake.PolicyHash == handshake.ValidatorHash {
		t.Fatal("development fingerprints are not domain-separated")
	}
	// MarshalPayload applies brokeripc's independent handshake bounds checks.
	if _, body, err := brokeripc.MarshalPayload(&brokeripc.Hello{Handshake: handshake}); err != nil || len(body) != brokeripc.HandshakeBodySize {
		t.Fatalf("marshal handshake = %d bytes, %v", len(body), err)
	}

	again, err := DevelopmentHandshake(DevelopmentOptions{
		BuildID: build, Drive: testDrive, MaximumDataInBytes: 128 * 1024,
	})
	if err != nil || again != handshake {
		t.Fatalf("repeated handshake = %+v, %v", again, err)
	}

	// Pin descriptors so changing one requires an explicit compatibility review.
	for name, item := range map[string]struct {
		value [sha256.Size]byte
		want  string
	}{
		"schema":    {handshake.SchemaHash, "4ff3729f7686fac361300ca56b61d079c45c13b5ed34acf56d5c46f77107bf34"},
		"policy":    {handshake.PolicyHash, "d0875c3293d90a860cebfa96b9cefd789f9900b9adefd89e05b72194a38a8ec8"},
		"validator": {handshake.ValidatorHash, "60e32e278759d8d23b062ebf53e07f7ae7e86142a3cd027bc31c03edbb7eaaad"},
	} {
		if got := hex.EncodeToString(item.value[:]); got != item.want {
			t.Errorf("%s digest = %s, want %s", name, got, item.want)
		}
	}
}

func TestDevelopmentHandshakeRejectsInvalidInputs(t *testing.T) {
	valid := DevelopmentOptions{BuildID: [sha256.Size]byte{1}, Drive: testDrive, MaximumDataInBytes: scsi.LogicalBlockSize}
	for name, mutate := range map[string]func(*DevelopmentOptions){
		"zero build": func(o *DevelopmentOptions) { o.BuildID = [sha256.Size]byte{} },
		"small max":  func(o *DevelopmentOptions) { o.MaximumDataInBytes = scsi.LogicalBlockSize - 1 },
		"large max":  func(o *DevelopmentOptions) { o.MaximumDataInBytes = scsi.MaxDataIn + scsi.LogicalBlockSize },
		"unaligned":  func(o *DevelopmentOptions) { o.MaximumDataInBytes++ },
		"bad drive":  func(o *DevelopmentOptions) { o.Drive.ByIDPath = "/dev/sr0" },
	} {
		t.Run(name, func(t *testing.T) {
			options := valid
			mutate(&options)
			handshake, err := DevelopmentHandshake(options)
			if !errors.Is(err, ErrInvalidConfiguration) || handshake != (brokeripc.Handshake{}) {
				t.Fatalf("DevelopmentHandshake = %+v, %v", handshake, err)
			}
		})
	}
}

func TestDevelopmentDescriptorsRemainDistinct(t *testing.T) {
	if bytes.Equal([]byte(developmentSchema), []byte(developmentPolicy)) ||
		bytes.Equal([]byte(developmentSchema), []byte(developmentValidator)) ||
		bytes.Equal([]byte(developmentPolicy), []byte(developmentValidator)) {
		t.Fatal("development descriptors collide")
	}
}
