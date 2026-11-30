//go:build linux && (amd64 || arm64 || arm)

package deviceidentity

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Physical reports whether a physical drive is configured by any path.
func (c ConfiguredDrive) Physical() bool {
	return c.ByIDPath != "" || c.BSGPath != "" || c.SGPath != ""
}

// directNode names a SCSI pass-through node that is bound to its device
// through one sysfs class directory, with no sr block sibling required.
type directNode struct {
	class  string // sysfs class directory and device child directory
	devDir string // directory under /dev that holds the node
	name   string
}

func (c ConfiguredDrive) direct() (directNode, bool) {
	switch {
	case c.BSGPath != "":
		name, ok := exactBSGPath(c.BSGPath)
		return directNode{class: "bsg", devDir: "bsg", name: name}, ok
	case c.SGPath != "":
		name, ok := exactDevicePath(c.SGPath, "sg")
		return directNode{class: "scsi_generic", devDir: "", name: name}, ok
	}
	return directNode{}, false
}

func exactBSGPath(path string) (string, bool) {
	if path == "" || filepath.Clean(path) != path || filepath.Dir(path) != "/dev/bsg" {
		return "", false
	}
	name := filepath.Base(path)
	parts := strings.Split(name, ":")
	if len(parts) != 4 {
		return "", false
	}
	for _, part := range parts {
		if part == "" || len(part) > 5 || (len(part) > 1 && part[0] == '0') ||
			strings.Trim(part, "0123456789") != "" {
			return "", false
		}
	}
	return name, true
}

// resolveDirect binds /dev/bsg/<name> (through /sys/class/bsg/<name>) or
// /dev/sgN (through /sys/class/scsi_generic/sgN) to its SCSI device, requires
// peripheral device type 5 (optical), and applies the vendor/model/revision/
// sysfs constraints. No block sibling is required: the kernels this exists for
// have no sr driver (ChromeOS's Linux container; Android).
func (r *Resolver) resolveDirect(config ConfiguredDrive) (Identity, error) {
	if r == nil {
		return Identity{}, ErrRoots
	}
	if err := ValidateConfigured(config); err != nil {
		return Identity{}, err
	}
	direct, ok := config.direct()
	if !ok {
		return Identity{}, ErrConfiguredPath
	}
	name, class := direct.name, direct.class
	devicesRoot := filepath.Join(r.sysRoot, "devices")
	if err := requireDirectory(devicesRoot); err != nil {
		return Identity{}, fmt.Errorf("%w: devices root: %v", ErrSysfs, err)
	}
	classPath := filepath.Join(r.sysRoot, "class", class, name)
	classTarget, err := resolveRequiredLink(classPath, devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: %s class entry: %v", ErrSysfs, class, err)
	}
	deviceTarget, err := resolveRequiredLink(filepath.Join(classPath, "device"), devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: %s device link: %v", ErrSysfs, class, err)
	}
	if classTarget != filepath.Join(deviceTarget, class, name) {
		return Identity{}, fmt.Errorf("%w: %s class entry is not a child of its device", ErrSysfs, class)
	}
	typeValue, err := readAttribute(filepath.Join(deviceTarget, "type"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: SCSI type: %v", ErrSysfs, err)
	}
	if typeValue != "5" {
		return Identity{}, fmt.Errorf("%w: got PDT %q", ErrNotOptical, typeValue)
	}
	bsgDev, err := readDeviceNumber(filepath.Join(classTarget, "dev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: %s dev: %v", ErrDeviceNumber, class, err)
	}
	node := filepath.Join(r.devRoot, direct.devDir, name)
	if err := checkNodeDevice(node, bsgDev, true, r.allowRegularTestNodes); err != nil {
		return Identity{}, err
	}
	vendor, err := readIdentityAttribute(filepath.Join(deviceTarget, "vendor"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: vendor: %v", ErrSysfs, err)
	}
	model, err := readIdentityAttribute(filepath.Join(deviceTarget, "model"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: model: %v", ErrSysfs, err)
	}
	revision, err := readOptionalIdentityAttribute(filepath.Join(deviceTarget, "rev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: revision: %v", ErrSysfs, err)
	}
	if (config.Vendor != "" && canonicalIdentityText(config.Vendor) != vendor) ||
		(config.Model != "" && canonicalIdentityText(config.Model) != model) ||
		(config.Revision != "" && canonicalIdentityText(config.Revision) != revision) ||
		(config.SysfsPath != "" && config.SysfsPath != deviceTarget) {
		return Identity{}, ErrConstraint
	}
	return Identity{
		SGName: name, SGPath: node, SGDevice: bsgDev,
		SysfsDevice: deviceTarget, Vendor: vendor, Model: model, Revision: revision,
		resolvedSG: bsgDev, resolved: true,
	}, nil
}

// openDirect mirrors OpenConfigured for a bsg or bare sg node: resolve, open
// read-only without following a final symlink, verify the descriptor,
// re-resolve.
func (r *Resolver) openDirect(config ConfiguredDrive) (*os.File, Identity, error) {
	before, err := r.resolveDirect(config)
	if err != nil {
		return nil, Identity{}, err
	}
	opener := os.OpenFile
	if r.openFile != nil {
		opener = r.openFile
	}
	file, err := opener(before.SGPath, os.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if file != nil {
			_ = file.Close()
		}
		return nil, Identity{}, fmt.Errorf("open configured pass-through node: %w", err)
	}
	if file == nil {
		return nil, Identity{}, fmt.Errorf("%w: opener returned no descriptor", ErrOpenedMismatch)
	}
	fail := func(primary error) (*os.File, Identity, error) {
		if closeErr := file.Close(); closeErr != nil {
			primary = errors.Join(primary, fmt.Errorf("close configured pass-through node: %w", closeErr))
		}
		return nil, Identity{}, primary
	}
	if err := before.VerifyOpened(file); err != nil {
		return fail(err)
	}
	after, err := r.resolveDirect(config)
	if err != nil {
		return fail(fmt.Errorf("re-resolve configured drive: %w", err))
	}
	if before != after {
		return fail(ErrIdentityChange)
	}
	return file, after, nil
}
