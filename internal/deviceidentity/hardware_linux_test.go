//go:build linux && (amd64 || arm64 || arm)

package deviceidentity

import (
	"os"
	"syscall"
	"testing"
)

// TestHardwareIdentity is an opt-in topology/open-identity smoke test. It
// resolves sysfs and fstats read-only descriptors; it issues no ioctl and reads
// no media. The by-id mode exercises the production admission boundary. The
// sg mode is retained as a topology diagnostic.
//
//	LASERWEB_TEST_DRIVE_BY_ID=/dev/disk/by-id/<name> go test ./internal/deviceidentity -run TestHardwareIdentity -v
//	LASERWEB_TEST_SG_DEVICE=/dev/sgN go test ./internal/deviceidentity -run TestHardwareIdentity -v
func TestHardwareIdentity(t *testing.T) {
	byIDPath := os.Getenv("LASERWEB_TEST_DRIVE_BY_ID")
	sgPath := os.Getenv("LASERWEB_TEST_SG_DEVICE")
	if byIDPath == "" && sgPath == "" {
		t.Skip("set LASERWEB_TEST_DRIVE_BY_ID or LASERWEB_TEST_SG_DEVICE to an optical drive")
	}

	resolver, err := NewHost()
	if err != nil {
		t.Fatal(err)
	}
	if byIDPath != "" {
		t.Run("configured-by-id", func(t *testing.T) {
			file, identity, err := resolver.OpenConfigured(ConfiguredDrive{ByIDPath: byIDPath})
			if err != nil {
				t.Fatalf("open configured %s: %v", byIDPath, err)
			}
			defer file.Close()
			t.Logf("opened %s as %s (%s), removable %s (%s), vendor=%q model=%q revision=%q, sysfs=%s",
				identity.ByIDPath, identity.SGPath, identity.SGDevice,
				identity.BlockPath, identity.BlockDevice, identity.Vendor,
				identity.Model, identity.Revision, identity.SysfsDevice)
		})
	}

	if sgPath != "" {
		t.Run("sg-topology", func(t *testing.T) {
			identity, err := resolver.Resolve(sgPath)
			if err != nil {
				t.Fatalf("resolve %s: %v", sgPath, err)
			}
			file, err := os.OpenFile(identity.SGPath, os.O_RDONLY|syscall.O_CLOEXEC, 0)
			if err != nil {
				t.Fatalf("open %s: %v", identity.SGPath, err)
			}
			defer file.Close()
			if err := identity.VerifyOpened(file); err != nil {
				t.Fatal(err)
			}

			t.Logf("resolved %s (%s) to removable %s (%s) through %s",
				identity.SGPath, identity.SGDevice, identity.BlockPath,
				identity.BlockDevice, identity.SysfsDevice)
		})
	}
}
