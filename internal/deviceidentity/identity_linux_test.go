//go:build linux && (amd64 || arm64 || arm)

package deviceidentity

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

type fixture struct {
	root        string
	devRoot     string
	sysRoot     string
	node        string
	blockNode   string
	byID        string
	class       string
	blockClass  string
	classTarget string
	device      string
	blockRoot   string
	block       string
	resolver    *Resolver
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	f := &fixture{
		root:        root,
		devRoot:     filepath.Join(root, "dev"),
		sysRoot:     filepath.Join(root, "sys"),
		classTarget: filepath.Join(root, "sys", "devices", "mock", "target0", "scsi_generic", "sg2"),
		device:      filepath.Join(root, "sys", "devices", "mock", "target0"),
	}
	f.node = filepath.Join(f.devRoot, "sg2")
	f.blockNode = filepath.Join(f.devRoot, "sr1")
	f.byID = filepath.Join(f.devRoot, "disk", "by-id", "laserweb-test-drive")
	f.class = filepath.Join(f.sysRoot, "class", "scsi_generic", "sg2")
	f.blockClass = filepath.Join(f.sysRoot, "class", "block", "sr1")
	f.blockRoot = filepath.Join(f.device, "block")
	f.block = filepath.Join(f.blockRoot, "sr1")

	mkdir(t, f.devRoot)
	mkdir(t, filepath.Dir(f.class))
	mkdir(t, filepath.Dir(f.blockClass))
	mkdir(t, f.classTarget)
	mkdir(t, f.block)
	mkdir(t, filepath.Dir(f.byID))
	write(t, f.node, "fixture node")
	write(t, f.blockNode, "fixture block node")
	write(t, filepath.Join(f.classTarget, "dev"), "21:2\n")
	write(t, filepath.Join(f.device, "type"), "5\n")
	write(t, filepath.Join(f.device, "vendor"), "LASER WEB\n")
	write(t, filepath.Join(f.device, "model"), "OPTICAL MODEL   \n")
	write(t, filepath.Join(f.device, "rev"), "1.0A\n")
	write(t, filepath.Join(f.block, "removable"), "1\n")
	write(t, filepath.Join(f.block, "dev"), "11:1\n")
	symlink(t, "../../devices/mock/target0/scsi_generic/sg2", f.class)
	symlink(t, "../../devices/mock/target0/block/sr1", f.blockClass)
	symlink(t, "../..", filepath.Join(f.classTarget, "device"))
	symlink(t, "../..", filepath.Join(f.block, "device"))
	symlink(t, "../../sr1", f.byID)

	resolver, err := New(Roots{Dev: f.devRoot, Sys: f.sysRoot})
	if err != nil {
		t.Fatal(err)
	}
	resolver.allowRegularTestNodes = true
	f.resolver = resolver
	return f
}

func mkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

func write(t *testing.T, path, value string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(value), 0o644); err != nil {
		t.Fatal(err)
	}
}

func symlink(t *testing.T, target, path string) {
	t.Helper()
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

func remove(t *testing.T, path string) {
	t.Helper()
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
}

func deviceNumberFor(t *testing.T, path string) DeviceNumber {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatalf("%s has no Linux stat data", path)
	}
	return decodeLinuxDevice(uint64(stat.Rdev))
}

func configuredFixture(t *testing.T) (*fixture, ConfiguredDrive) {
	t.Helper()
	f := newFixture(t)
	write(t, filepath.Join(f.classTarget, "dev"), deviceNumberFor(t, "/dev/null").String()+"\n")
	f.resolver.openFile = func(_ string, flags int, mode os.FileMode) (*os.File, error) {
		return os.OpenFile("/dev/null", flags, mode)
	}
	return f, ConfiguredDrive{
		ByIDPath:  "/dev/disk/by-id/laserweb-test-drive",
		Vendor:    "LASER WEB",
		Model:     "OPTICAL MODEL",
		Revision:  "1.0A",
		SysfsPath: f.device,
	}
}

func TestResolveOpticalIdentity(t *testing.T) {
	f := newFixture(t)
	identity, err := f.resolver.Resolve("/dev/sg2")
	if err != nil {
		t.Fatal(err)
	}
	if identity.SGName != "sg2" || identity.SGPath != f.node || identity.SGDevice != (DeviceNumber{Major: 21, Minor: 2}) ||
		identity.BlockName != "sr1" || identity.BlockPath != filepath.Join(f.devRoot, "sr1") ||
		identity.BlockDevice != (DeviceNumber{Major: 11, Minor: 1}) || identity.SysfsDevice != f.device {
		t.Fatalf("identity = %+v", identity)
	}
	if identity.SGDevice.String() != "21:2" || identity.BlockDevice.String() != "11:1" {
		t.Fatalf("device number strings = %s / %s", identity.SGDevice, identity.BlockDevice)
	}
}

func TestResolveRejectsDevicePaths(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{
		"", "sg2", "/tmp/sg2", "/dev/sg", "/dev/sgx", "/dev/sg02", "/dev/sg2/", "/dev/../dev/sg2",
		"/dev/sr2", "/dev/sg4294967296", "/dev/sg2x",
	} {
		if _, err := f.resolver.Resolve(path); !errors.Is(err, ErrDevicePath) {
			t.Errorf("Resolve(%q) = %v, want ErrDevicePath", path, err)
		}
	}
	if _, err := (*Resolver)(nil).Resolve("/dev/sg2"); !errors.Is(err, ErrRoots) {
		t.Fatalf("nil resolver = %v", err)
	}
}

func TestNewRejectsUnsafeRoots(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "directory")
	mkdir(t, directory)
	regular := filepath.Join(root, "regular")
	write(t, regular, "x")
	link := filepath.Join(root, "link")
	symlink(t, directory, link)
	linkedParent := filepath.Join(root, "linked-parent")
	symlink(t, root, linkedParent)

	tests := []Roots{
		{},
		{Dev: "relative", Sys: directory},
		{Dev: directory + "/../directory", Sys: directory},
		{Dev: filepath.Join(root, "missing"), Sys: directory},
		{Dev: regular, Sys: directory},
		{Dev: link, Sys: directory},
		{Dev: filepath.Join(linkedParent, "directory"), Sys: directory},
		{Dev: directory, Sys: regular},
	}
	for _, roots := range tests {
		if _, err := New(roots); !errors.Is(err, ErrRoots) {
			t.Errorf("New(%+v) = %v, want ErrRoots", roots, err)
		}
	}
	if host, err := NewHost(); err != nil || host.devRoot != "/dev" || host.sysRoot != "/sys" {
		t.Fatalf("NewHost() = %+v, %v", host, err)
	}
}

func TestResolveRejectsUnsafeDeviceNode(t *testing.T) {
	t.Run("production resolver rejects regular fixture", func(t *testing.T) {
		f := newFixture(t)
		f.resolver.allowRegularTestNodes = false
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrDeviceNode) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("missing", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.node)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrDeviceNode) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("symlink", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.node)
		symlink(t, "/dev/null", f.node)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrDeviceNode) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("directory", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.node)
		mkdir(t, f.node)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrDeviceNode) {
			t.Fatalf("Resolve = %v", err)
		}
	})
}

func TestResolveRejectsUnsafeSysfsLinks(t *testing.T) {
	t.Run("missing devices root", func(t *testing.T) {
		f := newFixture(t)
		remove(t, filepath.Join(f.sysRoot, "devices"))
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("class entry is not link", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.class)
		mkdir(t, f.class)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("class link escapes", func(t *testing.T) {
		f := newFixture(t)
		outside := filepath.Join(f.root, "outside")
		mkdir(t, outside)
		remove(t, f.class)
		symlink(t, outside, f.class)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("class link target is file", func(t *testing.T) {
		f := newFixture(t)
		target := filepath.Join(f.sysRoot, "devices", "file")
		write(t, target, "x")
		remove(t, f.class)
		symlink(t, target, f.class)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("device entry is not link", func(t *testing.T) {
		f := newFixture(t)
		link := filepath.Join(f.classTarget, "device")
		remove(t, link)
		mkdir(t, link)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("device link escapes", func(t *testing.T) {
		f := newFixture(t)
		outside := filepath.Join(f.root, "outside")
		mkdir(t, outside)
		link := filepath.Join(f.classTarget, "device")
		remove(t, link)
		symlink(t, outside, link)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("device and class disagree", func(t *testing.T) {
		f := newFixture(t)
		other := filepath.Join(f.sysRoot, "devices", "mock", "other")
		mkdir(t, other)
		link := filepath.Join(f.classTarget, "device")
		remove(t, link)
		symlink(t, other, link)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
}

func TestResolveRequiresPDTFive(t *testing.T) {
	for _, value := range []string{"0\n", "4\n", "05\n", "5 \n", "5\n\n", "not-a-number\n"} {
		t.Run(strings.ReplaceAll(value, "\n", "newline"), func(t *testing.T) {
			f := newFixture(t)
			write(t, filepath.Join(f.device, "type"), value)
			_, err := f.resolver.Resolve("/dev/sg2")
			if value == "0\n" || value == "4\n" || value == "05\n" || value == "not-a-number\n" {
				if !errors.Is(err, ErrNotOptical) {
					t.Fatalf("Resolve = %v, want ErrNotOptical", err)
				}
			} else if !errors.Is(err, ErrSysfs) {
				t.Fatalf("Resolve = %v, want ErrSysfs", err)
			}
		})
	}
	t.Run("attribute symlink", func(t *testing.T) {
		f := newFixture(t)
		typePath := filepath.Join(f.device, "type")
		remove(t, typePath)
		symlink(t, "/dev/null", typePath)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("oversized attribute", func(t *testing.T) {
		f := newFixture(t)
		write(t, filepath.Join(f.device, "type"), strings.Repeat("5", maxAttributeBytes+1))
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrSysfs) {
			t.Fatalf("Resolve = %v", err)
		}
	})
}

func TestResolveRequiresOneRemovableSRSibling(t *testing.T) {
	t.Run("missing block directory", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.blockRoot)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("empty block directory", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.block)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	t.Run("ambiguous", func(t *testing.T) {
		f := newFixture(t)
		mkdir(t, filepath.Join(f.blockRoot, "sr2"))
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	for _, name := range []string{"sda", "sr", "sr01", "srx"} {
		t.Run("invalid_"+name, func(t *testing.T) {
			f := newFixture(t)
			remove(t, f.block)
			mkdir(t, filepath.Join(f.blockRoot, name))
			if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
				t.Fatalf("Resolve = %v", err)
			}
		})
	}
	t.Run("symlink sibling", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.block)
		symlink(t, f.device, f.block)
		if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
			t.Fatalf("Resolve = %v", err)
		}
	})
	for _, removable := range []string{"0\n", "01\n", "1 \n"} {
		t.Run("removable_"+strings.ReplaceAll(removable, "\n", "newline"), func(t *testing.T) {
			f := newFixture(t)
			write(t, filepath.Join(f.block, "removable"), removable)
			if _, err := f.resolver.Resolve("/dev/sg2"); !errors.Is(err, ErrBlockSibling) {
				t.Fatalf("Resolve = %v", err)
			}
		})
	}
}

func TestOpenConfiguredStableIdentity(t *testing.T) {
	f, config := configuredFixture(t)
	var gotPath string
	var gotFlags int
	var gotMode os.FileMode
	f.resolver.openFile = func(path string, flags int, mode os.FileMode) (*os.File, error) {
		gotPath, gotFlags, gotMode = path, flags, mode
		return os.OpenFile("/dev/null", flags, mode)
	}

	file, identity, err := f.resolver.OpenConfigured(config)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if gotPath != f.node || gotFlags&syscall.O_ACCMODE != os.O_RDONLY ||
		gotFlags&syscall.O_CLOEXEC == 0 || gotFlags&syscall.O_NOFOLLOW == 0 || gotMode != 0 {
		t.Fatalf("open(%q, %#x, %#o)", gotPath, gotFlags, gotMode)
	}
	if identity.ByIDPath != config.ByIDPath || identity.SGName != "sg2" || identity.SGPath != f.node ||
		identity.BlockName != "sr1" || identity.BlockPath != f.blockNode ||
		identity.SysfsDevice != f.device || identity.Vendor != config.Vendor ||
		identity.Model != config.Model || identity.Revision != config.Revision {
		t.Fatalf("identity = %+v", identity)
	}
	if err := identity.VerifyOpened(file); err != nil {
		t.Fatal(err)
	}
}

func TestOpenConfiguredAcceptsBlankRevision(t *testing.T) {
	f, config := configuredFixture(t)
	write(t, filepath.Join(f.device, "rev"), "    \n")
	config.Revision = ""
	file, identity, err := f.resolver.OpenConfigured(config)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if identity.Revision != "" || identity.Vendor != config.Vendor || identity.Model != config.Model {
		t.Fatalf("identity = %+v", identity)
	}
	config.Revision = "1.0A"
	if _, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrConstraint) {
		t.Fatalf("revision constraint against blank sysfs revision: %v", err)
	}
}

func TestOpenConfiguredRejectsPaths(t *testing.T) {
	invalid := []string{
		"", "laserweb-test-drive", "/dev/sr1", "/dev/disk/by-id",
		"/dev/disk/by-id/", "/dev/disk/by-id/../sr1",
		"/dev/disk/by-id/nested/drive", "/dev/disk/by-id/drive/",
	}
	for _, path := range invalid {
		t.Run(strings.ReplaceAll(path, "/", "_"), func(t *testing.T) {
			f := newFixture(t)
			if _, _, err := f.resolver.OpenConfigured(ConfiguredDrive{ByIDPath: path}); !errors.Is(err, ErrConfiguredPath) {
				t.Fatalf("OpenConfigured(%q) = %v", path, err)
			}
		})
	}

	t.Run("entry is not symlink", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.byID)
		write(t, f.byID, "../../sr1")
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrConfiguredPath) {
			t.Fatalf("resolveConfigured = %v", err)
		}
	})
	t.Run("absolute direct target", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.byID)
		symlink(t, f.blockNode, f.byID)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); err != nil {
			t.Fatalf("resolveConfigured rejected direct absolute target: %v", err)
		}
	})
	t.Run("partition target", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.byID)
		partition := filepath.Join(f.devRoot, "sr1p1")
		write(t, partition, "partition")
		symlink(t, "../../sr1p1", f.byID)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrConfiguredPath) {
			t.Fatalf("resolveConfigured = %v", err)
		}
	})
	t.Run("escaping target", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.byID)
		symlink(t, "/dev/null", f.byID)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrConfiguredPath) {
			t.Fatalf("resolveConfigured = %v", err)
		}
	})
	t.Run("outside hop returning to block node", func(t *testing.T) {
		f := newFixture(t)
		hop := filepath.Join(f.root, "writable-hop")
		symlink(t, f.blockNode, hop)
		remove(t, f.byID)
		symlink(t, hop, f.byID)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrConfiguredPath) {
			t.Fatalf("resolveConfigured accepted outside symlink hop: %v", err)
		}
	})
	t.Run("lexical escape returning to block node", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.byID)
		symlink(t, "../../../dev/sr1", f.byID)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrConfiguredPath) {
			t.Fatalf("resolveConfigured accepted noncanonical out-and-back target: %v", err)
		}
	})
	t.Run("block node is an intermediary symlink", func(t *testing.T) {
		f := newFixture(t)
		remove(t, f.blockNode)
		write(t, filepath.Join(f.devRoot, "sr2"), "other block node")
		symlink(t, "sr2", f.blockNode)
		if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/laserweb-test-drive"}); !errors.Is(err, ErrDeviceNode) {
			t.Fatalf("resolveConfigured accepted in-dev symlink hop: %v", err)
		}
	})
}

func TestValidateConfiguredDoesNotTouchHostState(t *testing.T) {
	valid := ConfiguredDrive{
		ByIDPath: "/dev/disk/by-id/laserweb-test-drive",
		Vendor:   "VENDOR", Model: "MODEL", Revision: "1.0",
		SysfsPath: "/sys/devices/mock/target0",
	}
	if err := ValidateConfigured(valid); err != nil {
		t.Fatalf("valid configured drive: %v", err)
	}
	for name, edit := range map[string]func(*ConfiguredDrive){
		"path":    func(config *ConfiguredDrive) { config.ByIDPath = "/dev/sg0" },
		"newline": func(config *ConfiguredDrive) { config.Model += "\n" },
		"sysfs":   func(config *ConfiguredDrive) { config.SysfsPath += "/../other" },
	} {
		t.Run(name, func(t *testing.T) {
			candidate := valid
			edit(&candidate)
			if err := ValidateConfigured(candidate); err == nil {
				t.Fatal("invalid configured drive was accepted")
			}
		})
	}
}

func TestConfiguredDriveConstraintsAreExact(t *testing.T) {
	f, exact := configuredFixture(t)
	if identity, err := f.resolver.resolveConfigured(exact); err != nil || identity.Vendor != exact.Vendor {
		t.Fatalf("exact constraints = %+v, %v", identity, err)
	}
	withoutConstraints := ConfiguredDrive{ByIDPath: exact.ByIDPath}
	if _, err := f.resolver.resolveConfigured(withoutConstraints); err != nil {
		t.Fatalf("omitted constraints: %v", err)
	}

	for name, mutate := range map[string]func(*ConfiguredDrive){
		"vendor":     func(config *ConfiguredDrive) { config.Vendor += "X" },
		"model":      func(config *ConfiguredDrive) { config.Model += " X" },
		"revision":   func(config *ConfiguredDrive) { config.Revision = "1.0B" },
		"sysfs path": func(config *ConfiguredDrive) { config.SysfsPath += "-other" },
		"newline":    func(config *ConfiguredDrive) { config.Vendor += "\n" },
		"bad sysfs":  func(config *ConfiguredDrive) { config.SysfsPath += "/../target0" },
	} {
		t.Run(name, func(t *testing.T) {
			config := exact
			mutate(&config)
			if _, err := f.resolver.resolveConfigured(config); !errors.Is(err, ErrConstraint) {
				t.Fatalf("resolveConfigured = %v", err)
			}
		})
	}

	padded := exact
	padded.Vendor = "\t" + padded.Vendor + " "
	padded.Model += "\t"
	if _, err := f.resolver.resolveConfigured(padded); err != nil {
		t.Fatalf("canonical padded constraints: %v", err)
	}
	spaces := exact
	spaces.Revision = " \t "
	if _, err := f.resolver.resolveConfigured(spaces); !errors.Is(err, ErrConstraint) {
		t.Fatalf("empty canonical constraint = %v", err)
	}
}

func TestResolveConfiguredRejectsInconsistentTopology(t *testing.T) {
	path := "/dev/disk/by-id/laserweb-test-drive"
	tests := map[string]struct {
		mutate func(*testing.T, *fixture)
		want   error
	}{
		"block class is not link": {
			mutate: func(t *testing.T, f *fixture) { remove(t, f.blockClass); mkdir(t, f.blockClass) }, want: ErrSysfs,
		},
		"block and device disagree": {
			mutate: func(t *testing.T, f *fixture) {
				remove(t, filepath.Join(f.block, "device"))
				other := filepath.Join(f.sysRoot, "devices", "mock", "other")
				mkdir(t, other)
				symlink(t, other, filepath.Join(f.block, "device"))
			}, want: ErrSysfs,
		},
		"not optical": {
			mutate: func(t *testing.T, f *fixture) { write(t, filepath.Join(f.device, "type"), "0\n") }, want: ErrNotOptical,
		},
		"not removable": {
			mutate: func(t *testing.T, f *fixture) { write(t, filepath.Join(f.block, "removable"), "0\n") }, want: ErrBlockSibling,
		},
		"missing generic sibling": {
			mutate: func(t *testing.T, f *fixture) { remove(t, f.classTarget) }, want: ErrSysfs,
		},
		"ambiguous generic sibling": {
			mutate: func(t *testing.T, f *fixture) { mkdir(t, filepath.Join(f.device, "scsi_generic", "sg3")) }, want: ErrSysfs,
		},
		"generic class mismatch": {
			mutate: func(t *testing.T, f *fixture) {
				remove(t, f.class)
				other := filepath.Join(f.sysRoot, "devices", "mock", "other", "scsi_generic", "sg2")
				mkdir(t, other)
				symlink(t, "../../devices/mock/other/scsi_generic/sg2", f.class)
			}, want: ErrSysfs,
		},
		"bad generic device number": {
			mutate: func(t *testing.T, f *fixture) { write(t, filepath.Join(f.classTarget, "dev"), "bad\n") }, want: ErrDeviceNumber,
		},
		"missing vendor attribute": {
			mutate: func(t *testing.T, f *fixture) { remove(t, filepath.Join(f.device, "vendor")) }, want: ErrSysfs,
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			test.mutate(t, f)
			if _, err := f.resolver.resolveConfigured(ConfiguredDrive{ByIDPath: path}); !errors.Is(err, test.want) {
				t.Fatalf("resolveConfigured = %v, want %v", err, test.want)
			}
		})
	}
}

func TestOpenConfiguredClosesDescriptorOnFailure(t *testing.T) {
	t.Run("opener returns no descriptor", func(t *testing.T) {
		f, config := configuredFixture(t)
		f.resolver.openFile = func(string, int, os.FileMode) (*os.File, error) {
			return nil, nil
		}
		if file, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrOpenedMismatch) || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
	})

	t.Run("sg node becomes symlink", func(t *testing.T) {
		f, config := configuredFixture(t)
		f.resolver.openFile = func(path string, flags int, mode os.FileMode) (*os.File, error) {
			remove(t, path)
			symlink(t, "/dev/null", path)
			return os.OpenFile(path, flags, mode)
		}
		if file, _, err := f.resolver.OpenConfigured(config); err == nil || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
	})

	t.Run("open returns file and error", func(t *testing.T) {
		f, config := configuredFixture(t)
		leaked, err := os.Open("/dev/null")
		if err != nil {
			t.Fatal(err)
		}
		f.resolver.openFile = func(string, int, os.FileMode) (*os.File, error) {
			return leaked, errors.New("synthetic open failure")
		}
		if file, _, err := f.resolver.OpenConfigured(config); err == nil || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
		if _, err := leaked.Stat(); err == nil {
			t.Fatal("descriptor returned alongside open error was not closed")
		}
	})

	t.Run("opened device mismatch", func(t *testing.T) {
		f, config := configuredFixture(t)
		var opened *os.File
		f.resolver.openFile = func(_ string, flags int, mode os.FileMode) (*os.File, error) {
			var err error
			opened, err = os.OpenFile("/dev/zero", flags, mode)
			return opened, err
		}
		if file, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrOpenedMismatch) || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
		if _, err := opened.Stat(); err == nil {
			t.Fatal("mismatched descriptor was not closed")
		}
	})

	t.Run("identity changes after open", func(t *testing.T) {
		f, exact := configuredFixture(t)
		config := ConfiguredDrive{ByIDPath: exact.ByIDPath}
		var opened *os.File
		f.resolver.openFile = func(_ string, flags int, mode os.FileMode) (*os.File, error) {
			var err error
			opened, err = os.OpenFile("/dev/null", flags, mode)
			write(t, filepath.Join(f.device, "vendor"), "CHANGED\n")
			return opened, err
		}
		if file, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrIdentityChange) || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
		if _, err := opened.Stat(); err == nil {
			t.Fatal("descriptor from changed identity was not closed")
		}
	})

	t.Run("stable name disappears after open", func(t *testing.T) {
		f, config := configuredFixture(t)
		var opened *os.File
		f.resolver.openFile = func(_ string, flags int, mode os.FileMode) (*os.File, error) {
			var err error
			opened, err = os.OpenFile("/dev/null", flags, mode)
			remove(t, f.byID)
			return opened, err
		}
		if file, _, err := f.resolver.OpenConfigured(config); err == nil || file != nil {
			t.Fatalf("OpenConfigured = %v, %v", file, err)
		}
		if _, err := opened.Stat(); err == nil {
			t.Fatal("descriptor from vanished identity was not closed")
		}
	})
}

func TestConfiguredHelpersRejectInvalidInput(t *testing.T) {
	if _, _, err := (*Resolver)(nil).OpenConfigured(ConfiguredDrive{ByIDPath: "/dev/disk/by-id/drive"}); !errors.Is(err, ErrRoots) {
		t.Fatalf("nil OpenConfigured = %v", err)
	}
	if _, ok := directKernelNode("/dev", "/dev/disk/sr1", "sr"); ok {
		t.Fatal("nested kernel node accepted")
	}
	if err := checkNodeDevice("/dev/null", deviceNumberFor(t, "/dev/null"), true, false); err != nil {
		t.Fatal(err)
	}
	wrong := deviceNumberFor(t, "/dev/null")
	wrong.Minor++
	if err := checkNodeDevice("/dev/null", wrong, true, false); !errors.Is(err, ErrDeviceNode) {
		t.Fatalf("wrong device number = %v", err)
	}
	if err := checkNodeDevice("/dev/null", deviceNumberFor(t, "/dev/null"), false, false); !errors.Is(err, ErrDeviceNode) {
		t.Fatalf("character accepted as block = %v", err)
	}
}

func TestParseDeviceNumber(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "dev")
	for _, test := range []struct {
		value string
		want  DeviceNumber
		ok    bool
	}{
		{"0:0\n", DeviceNumber{}, true},
		{"21:2\n", DeviceNumber{21, 2}, true},
		{"4095:1048575", DeviceNumber{4095, 1048575}, true},
		{"", DeviceNumber{}, false},
		{"1", DeviceNumber{}, false},
		{"1:2:3", DeviceNumber{}, false},
		{"01:2", DeviceNumber{}, false},
		{"1:02", DeviceNumber{}, false},
		{"4096:0", DeviceNumber{}, false},
		{"1:1048576", DeviceNumber{}, false},
		{"-1:2", DeviceNumber{}, false},
		{"1: 2", DeviceNumber{}, false},
	} {
		write(t, path, test.value)
		got, err := readDeviceNumber(path)
		if test.ok && (err != nil || got != test.want) {
			t.Errorf("readDeviceNumber(%q) = %+v, %v; want %+v", test.value, got, err, test.want)
		}
		if !test.ok && err == nil {
			t.Errorf("readDeviceNumber(%q) = %+v, want error", test.value, got)
		}
	}
	remove(t, path)
	mkdir(t, path)
	if _, err := readDeviceNumber(path); err == nil {
		t.Fatal("directory attribute accepted")
	}
}

func TestVerifyOpenedDescriptor(t *testing.T) {
	null, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	info, err := null.Stat()
	if err != nil {
		t.Fatal(err)
	}
	stat := info.Sys().(*syscall.Stat_t)
	number := decodeLinuxDevice(uint64(stat.Rdev))
	identity := Identity{SGDevice: number, resolvedSG: number, resolved: true}
	if err := identity.VerifyOpened(null); err != nil {
		t.Fatalf("VerifyOpened(/dev/null) = %v", err)
	}

	mismatch := identity
	mismatch.SGDevice.Minor ^= 1
	if err := mismatch.VerifyOpened(null); !errors.Is(err, ErrOpenedMismatch) {
		t.Fatalf("mismatched VerifyOpened = %v", err)
	}
	if err := identity.VerifyOpened(nil); !errors.Is(err, ErrOpenedMismatch) {
		t.Fatalf("nil VerifyOpened = %v", err)
	}
	if err := (Identity{SGDevice: number}).VerifyOpened(null); !errors.Is(err, ErrOpenedMismatch) {
		t.Fatalf("unresolved VerifyOpened = %v", err)
	}

	regularPath := filepath.Join(t.TempDir(), "regular")
	write(t, regularPath, "x")
	regular, err := os.Open(regularPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := identity.VerifyOpened(regular); !errors.Is(err, ErrOpenedMismatch) {
		t.Fatalf("regular VerifyOpened = %v", err)
	}
	if err := regular.Close(); err != nil {
		t.Fatal(err)
	}
	if err := identity.VerifyOpened(regular); !errors.Is(err, ErrOpenedMismatch) {
		t.Fatalf("closed VerifyOpened = %v", err)
	}
}

func TestLinuxDeviceNumberDecoding(t *testing.T) {
	for _, number := range []DeviceNumber{
		{}, {Major: 1, Minor: 3}, {Major: 21, Minor: 2},
		{Major: maxLinuxMajor, Minor: maxLinuxMinor},
	} {
		encoded := uint64(number.Minor&0xff) |
			uint64(number.Major&0xfff)<<8 |
			uint64(number.Minor&^uint32(0xff))<<12 |
			uint64(number.Major&^uint32(0xfff))<<32
		if got := decodeLinuxDevice(encoded); got != number {
			t.Errorf("decodeLinuxDevice(%#x) = %+v, want %+v", encoded, got, number)
		}
	}
}

func TestOpenDirectSGNeedsNoBlockSibling(t *testing.T) {
	f, configured := configuredFixture(t)
	remove(t, f.blockRoot)
	remove(t, f.byID)
	config := ConfiguredDrive{SGPath: "/dev/sg2", Vendor: configured.Vendor, Model: configured.Model, SysfsPath: f.device}
	file, identity, err := f.resolver.OpenConfigured(config)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if identity.SGName != "sg2" || identity.SGPath != f.node || identity.BlockName != "" ||
		identity.Vendor != "LASER WEB" || identity.Model != "OPTICAL MODEL" || identity.SysfsDevice != f.device {
		t.Fatalf("identity = %+v", identity)
	}

	write(t, filepath.Join(f.device, "type"), "0\n")
	if _, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrNotOptical) {
		t.Fatalf("PDT 0 error = %v", err)
	}
	write(t, filepath.Join(f.device, "type"), "5\n")
	config.Vendor = "OTHER"
	if _, _, err := f.resolver.OpenConfigured(config); !errors.Is(err, ErrConstraint) {
		t.Fatalf("vendor constraint error = %v", err)
	}
}

func TestValidateDirectSGPath(t *testing.T) {
	for _, config := range []ConfiguredDrive{
		{SGPath: "/dev/sr0"},
		{SGPath: "/dev/sg2/../sg3"},
		{SGPath: "/dev/bsg/sg2"},
		{SGPath: "/dev/sg2", ByIDPath: "/dev/disk/by-id/drive"},
		{SGPath: "/dev/sg2", BSGPath: "/dev/bsg/0:0:0:0"},
	} {
		if err := ValidateConfigured(config); !errors.Is(err, ErrConfiguredPath) {
			t.Errorf("ValidateConfigured(%+v) = %v", config, err)
		}
	}
	if err := ValidateConfigured(ConfiguredDrive{SGPath: "/dev/sg0"}); err != nil {
		t.Fatal(err)
	}
}
