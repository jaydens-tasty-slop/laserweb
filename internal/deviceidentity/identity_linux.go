//go:build linux && (amd64 || arm64 || arm)

// Package deviceidentity resolves configured Linux optical drives without
// issuing a SCSI command or reading media.
package deviceidentity

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const (
	maxAttributeBytes = 64
	maxLinuxMajor     = 1<<12 - 1
	maxLinuxMinor     = 1<<20 - 1
)

var (
	ErrRoots          = errors.New("device identity: invalid filesystem roots")
	ErrDevicePath     = errors.New("device identity: expected an exact /dev/sgN path")
	ErrDeviceNode     = errors.New("device identity: unsafe or missing device node")
	ErrSysfs          = errors.New("device identity: invalid sysfs topology")
	ErrNotOptical     = errors.New("device identity: SCSI peripheral is not optical")
	ErrBlockSibling   = errors.New("device identity: expected exactly one removable srN sibling")
	ErrDeviceNumber   = errors.New("device identity: invalid Linux device number")
	ErrOpenedMismatch = errors.New("device identity: opened descriptor does not match resolved sg device")
	ErrConfiguredPath = errors.New("device identity: expected an exact /dev/disk/by-id name")
	ErrConstraint     = errors.New("device identity: configured drive constraint mismatch")
	ErrIdentityChange = errors.New("device identity: configured drive changed while opening")
)

// Roots names trusted filesystem roots. Dev is normally /dev and Sys is
// normally /sys. Alternate roots exist only for hermetic fixture tests.
type Roots struct {
	Dev string
	Sys string
}

// Resolver holds canonical, non-symlink filesystem roots.
type Resolver struct {
	devRoot               string
	sysRoot               string
	allowRegularTestNodes bool
	openFile              func(string, int, os.FileMode) (*os.File, error)
}

// New constructs a resolver. Both roots must already exist as absolute,
// canonical directories and must not themselves be symbolic links.
func New(roots Roots) (*Resolver, error) {
	devRoot, err := checkedRoot(roots.Dev)
	if err != nil {
		return nil, fmt.Errorf("%w: dev root: %v", ErrRoots, err)
	}
	sysRoot, err := checkedRoot(roots.Sys)
	if err != nil {
		return nil, fmt.Errorf("%w: sys root: %v", ErrRoots, err)
	}
	return &Resolver{devRoot: devRoot, sysRoot: sysRoot}, nil
}

// NewHost constructs a resolver for the host's standard Linux paths.
func NewHost() (*Resolver, error) {
	return New(Roots{Dev: "/dev", Sys: "/sys"})
}

// DeviceNumber is the major:minor identity exported by Linux sysfs.
type DeviceNumber struct {
	Major uint32
	Minor uint32
}

func (n DeviceNumber) String() string {
	return strconv.FormatUint(uint64(n.Major), 10) + ":" + strconv.FormatUint(uint64(n.Minor), 10)
}

func (n DeviceNumber) valid() bool {
	return n.Major <= maxLinuxMajor && n.Minor <= maxLinuxMinor
}

// Identity binds one sg node to the sole removable sr sibling below the same
// SCSI PDT-5 sysfs device. SysfsDevice is diagnostic state, not a stable
// hardware identifier.
type Identity struct {
	ByIDPath    string
	SGName      string
	SGPath      string
	SGDevice    DeviceNumber
	BlockName   string
	BlockPath   string
	BlockDevice DeviceNumber
	SysfsDevice string
	Vendor      string
	Model       string
	Revision    string

	resolvedSG DeviceNumber
	resolved   bool
}

// ConfiguredDrive names one administrator-selected optical drive. ByIDPath
// must be exactly /dev/disk/by-id/<one-name>. Empty constraint fields are omitted;
// nonempty vendor/model/revision fields are compared exactly after surrounding
// ASCII space/tab padding and the sysfs trailing newline are removed. The by-id
// name itself is opaque and is never parsed as a serial number.
type ConfiguredDrive struct {
	ByIDPath string
	// BSGPath, used instead of ByIDPath, names an exact /dev/bsg/H:C:T:L node
	// for kernels that expose the drive with neither sr nor sg (ChromeOS's
	// Linux container). See OpenConfigured.
	BSGPath string
	// SGPath, used instead of ByIDPath, names an exact /dev/sgN node for
	// kernels that have the sg driver but no sr driver (Android).
	SGPath    string
	Vendor    string
	Model     string
	Revision  string
	SysfsPath string
}

// ValidateConfigured checks the administrator-supplied identity without
// touching /dev or /sys. OpenConfigured repeats this validation before it
// resolves or opens anything.
func ValidateConfigured(config ConfiguredDrive) error {
	if config.BSGPath != "" || config.SGPath != "" {
		set := 0
		for _, path := range []string{config.ByIDPath, config.BSGPath, config.SGPath} {
			if path != "" {
				set++
			}
		}
		if set != 1 {
			return fmt.Errorf("%w: by-id, bsg and sg paths are mutually exclusive", ErrConfiguredPath)
		}
		if _, ok := config.direct(); !ok {
			return ErrConfiguredPath
		}
		return validateConstraints(config)
	}
	if _, ok := exactByIDPath(config.ByIDPath); !ok {
		return ErrConfiguredPath
	}
	return validateConstraints(config)
}

// Resolve validates a fixed sg path and its current sysfs topology. It exists
// for topology diagnostics and tests; /dev/sgN is not a stable configured
// identity and this method must not be used for production admission. Use
// OpenConfigured to obtain a command descriptor.
func (r *Resolver) Resolve(path string) (Identity, error) {
	if r == nil {
		return Identity{}, ErrRoots
	}
	sgName, ok := exactDevicePath(path, "sg")
	if !ok {
		return Identity{}, ErrDevicePath
	}

	sgPath := filepath.Join(r.devRoot, sgName)
	if err := checkNodePath(sgPath, r.allowRegularTestNodes); err != nil {
		return Identity{}, err
	}

	devicesRoot := filepath.Join(r.sysRoot, "devices")
	if err := requireDirectory(devicesRoot); err != nil {
		return Identity{}, fmt.Errorf("%w: devices root: %v", ErrSysfs, err)
	}
	classPath := filepath.Join(r.sysRoot, "class", "scsi_generic", sgName)
	classTarget, err := resolveRequiredLink(classPath, devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: sg class entry: %v", ErrSysfs, err)
	}
	deviceLink := filepath.Join(classPath, "device")
	deviceTarget, err := resolveRequiredLink(deviceLink, devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: sg device link: %v", ErrSysfs, err)
	}
	if classTarget != filepath.Join(deviceTarget, "scsi_generic", sgName) {
		return Identity{}, fmt.Errorf("%w: sg class entry is not a child of its device", ErrSysfs)
	}

	typeValue, err := readAttribute(filepath.Join(deviceTarget, "type"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: SCSI type: %v", ErrSysfs, err)
	}
	if typeValue != "5" {
		return Identity{}, fmt.Errorf("%w: got PDT %q", ErrNotOptical, typeValue)
	}

	sgDev, err := readDeviceNumber(filepath.Join(classTarget, "dev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: sg dev: %v", ErrDeviceNumber, err)
	}

	blockRoot := filepath.Join(deviceTarget, "block")
	entries, err := os.ReadDir(blockRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: %v", ErrBlockSibling, err)
	}
	if len(entries) != 1 {
		return Identity{}, fmt.Errorf("%w: found %d block entries", ErrBlockSibling, len(entries))
	}
	blockName := entries[0].Name()
	if !canonicalKernelName(blockName, "sr") || entries[0].Type()&os.ModeSymlink != 0 || !entries[0].IsDir() {
		return Identity{}, fmt.Errorf("%w: invalid sibling %q", ErrBlockSibling, blockName)
	}
	blockPath := filepath.Join(blockRoot, blockName)
	blockTarget, err := filepath.EvalSymlinks(blockPath)
	if err != nil || blockTarget != blockPath || !isBelow(deviceTarget, blockTarget) {
		return Identity{}, fmt.Errorf("%w: unsafe sibling %q", ErrBlockSibling, blockName)
	}
	removable, err := readAttribute(filepath.Join(blockTarget, "removable"))
	if err != nil || removable != "1" {
		return Identity{}, fmt.Errorf("%w: sibling %q is not removable", ErrBlockSibling, blockName)
	}
	blockDev, err := readDeviceNumber(filepath.Join(blockTarget, "dev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: block dev: %v", ErrDeviceNumber, err)
	}

	return Identity{
		SGName: sgName, SGPath: sgPath, SGDevice: sgDev,
		BlockName: blockName, BlockPath: filepath.Join(r.devRoot, blockName),
		BlockDevice: blockDev, SysfsDevice: deviceTarget,
		resolvedSG: sgDev, resolved: true,
	}, nil
}

// OpenConfigured resolves one stable configured block identity, opens its sole
// SCSI-generic sibling read-only without following a final symlink, verifies
// the opened descriptor, and then resolves the stable identity again. It
// returns no descriptor unless the complete before/after identity is equal.
// The caller owns the returned file.
func (r *Resolver) OpenConfigured(config ConfiguredDrive) (*os.File, Identity, error) {
	if config.BSGPath != "" || config.SGPath != "" {
		return r.openDirect(config)
	}
	before, err := r.resolveConfigured(config)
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
		return nil, Identity{}, fmt.Errorf("open configured sg node: %w", err)
	}
	if file == nil {
		return nil, Identity{}, fmt.Errorf("%w: opener returned no descriptor", ErrOpenedMismatch)
	}
	fail := func(primary error) (*os.File, Identity, error) {
		if closeErr := file.Close(); closeErr != nil {
			primary = errors.Join(primary, fmt.Errorf("close configured sg node: %w", closeErr))
		}
		return nil, Identity{}, primary
	}
	if err := before.VerifyOpened(file); err != nil {
		return fail(err)
	}
	after, err := r.resolveConfigured(config)
	if err != nil {
		return fail(fmt.Errorf("re-resolve configured drive: %w", err))
	}
	if before != after {
		return fail(ErrIdentityChange)
	}
	if err := after.VerifyOpened(file); err != nil {
		return fail(err)
	}
	return file, after, nil
}

func (r *Resolver) resolveConfigured(config ConfiguredDrive) (Identity, error) {
	if r == nil {
		return Identity{}, ErrRoots
	}
	if err := ValidateConfigured(config); err != nil {
		return Identity{}, err
	}
	name, _ := exactByIDPath(config.ByIDPath)

	byIDRoot := filepath.Join(r.devRoot, "disk", "by-id")
	if err := requireDirectory(filepath.Join(r.devRoot, "disk")); err != nil {
		return Identity{}, fmt.Errorf("%w: disk directory: %v", ErrConfiguredPath, err)
	}
	if err := requireDirectory(byIDRoot); err != nil {
		return Identity{}, fmt.Errorf("%w: by-id directory: %v", ErrConfiguredPath, err)
	}
	byIDPath := filepath.Join(byIDRoot, name)
	info, err := os.Lstat(byIDPath)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		return Identity{}, fmt.Errorf("%w: configured name is not a symlink", ErrConfiguredPath)
	}
	linkTarget, err := os.Readlink(byIDPath)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: read configured name: %v", ErrConfiguredPath, err)
	}
	blockNode := linkTarget
	if filepath.IsAbs(blockNode) {
		if filepath.Clean(blockNode) != blockNode {
			return Identity{}, fmt.Errorf("%w: absolute target is not canonical", ErrConfiguredPath)
		}
	} else {
		blockNode = filepath.Join(byIDRoot, blockNode)
		canonicalRelative, relativeErr := filepath.Rel(byIDRoot, blockNode)
		if relativeErr != nil || canonicalRelative != linkTarget {
			return Identity{}, fmt.Errorf("%w: relative target is not direct and canonical", ErrConfiguredPath)
		}
	}
	blockName, ok := directKernelNode(r.devRoot, blockNode, "sr")
	if !ok {
		return Identity{}, fmt.Errorf("%w: target is not a non-partition srN node", ErrConfiguredPath)
	}

	devicesRoot := filepath.Join(r.sysRoot, "devices")
	if err := requireDirectory(devicesRoot); err != nil {
		return Identity{}, fmt.Errorf("%w: devices root: %v", ErrSysfs, err)
	}
	blockClass := filepath.Join(r.sysRoot, "class", "block", blockName)
	blockTarget, err := resolveRequiredLink(blockClass, devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: block class entry: %v", ErrSysfs, err)
	}
	deviceTarget, err := resolveRequiredLink(filepath.Join(blockClass, "device"), devicesRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: block device link: %v", ErrSysfs, err)
	}
	if blockTarget != filepath.Join(deviceTarget, "block", blockName) {
		return Identity{}, fmt.Errorf("%w: block class entry is not a child of its SCSI device", ErrSysfs)
	}

	typeValue, err := readAttribute(filepath.Join(deviceTarget, "type"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: SCSI type: %v", ErrSysfs, err)
	}
	if typeValue != "5" {
		return Identity{}, fmt.Errorf("%w: got PDT %q", ErrNotOptical, typeValue)
	}
	removable, err := readAttribute(filepath.Join(blockTarget, "removable"))
	if err != nil || removable != "1" {
		return Identity{}, fmt.Errorf("%w: block %q is not removable", ErrBlockSibling, blockName)
	}
	blockDev, err := readDeviceNumber(filepath.Join(blockTarget, "dev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: block dev: %v", ErrDeviceNumber, err)
	}
	if err := checkNodeDevice(blockNode, blockDev, false, r.allowRegularTestNodes); err != nil {
		return Identity{}, err
	}

	sgRoot := filepath.Join(deviceTarget, "scsi_generic")
	entries, err := os.ReadDir(sgRoot)
	if err != nil {
		return Identity{}, fmt.Errorf("%w: generic sibling: %v", ErrSysfs, err)
	}
	if len(entries) != 1 {
		return Identity{}, fmt.Errorf("%w: found %d generic siblings", ErrSysfs, len(entries))
	}
	sgName := entries[0].Name()
	if !canonicalKernelName(sgName, "sg") || entries[0].Type()&os.ModeSymlink != 0 || !entries[0].IsDir() {
		return Identity{}, fmt.Errorf("%w: invalid generic sibling %q", ErrSysfs, sgName)
	}
	sgTarget := filepath.Join(sgRoot, sgName)
	resolvedSGTarget, err := filepath.EvalSymlinks(sgTarget)
	if err != nil || resolvedSGTarget != sgTarget || !isBelow(deviceTarget, resolvedSGTarget) {
		return Identity{}, fmt.Errorf("%w: unsafe generic sibling %q", ErrSysfs, sgName)
	}
	sgDev, err := readDeviceNumber(filepath.Join(sgTarget, "dev"))
	if err != nil {
		return Identity{}, fmt.Errorf("%w: sg dev: %v", ErrDeviceNumber, err)
	}
	sgClass := filepath.Join(r.sysRoot, "class", "scsi_generic", sgName)
	classTarget, err := resolveRequiredLink(sgClass, devicesRoot)
	if err != nil || classTarget != sgTarget {
		return Identity{}, fmt.Errorf("%w: generic class entry does not match block device", ErrSysfs)
	}
	classDevice, err := resolveRequiredLink(filepath.Join(sgClass, "device"), devicesRoot)
	if err != nil || classDevice != deviceTarget {
		return Identity{}, fmt.Errorf("%w: generic device link does not match block device", ErrSysfs)
	}
	sgNode := filepath.Join(r.devRoot, sgName)
	if err := checkNodeDevice(sgNode, sgDev, true, r.allowRegularTestNodes); err != nil {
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
	// Some USB bridges (for example Buffalo's BRXL-PUS6U3B) report a blank
	// revision. Vendor and model still identify the drive; an empty revision
	// can only match an unconfigured revision constraint.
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
		ByIDPath: config.ByIDPath,
		SGName:   sgName, SGPath: sgNode, SGDevice: sgDev,
		BlockName: blockName, BlockPath: blockNode, BlockDevice: blockDev,
		SysfsDevice: deviceTarget, Vendor: vendor, Model: model, Revision: revision,
		resolvedSG: sgDev, resolved: true,
	}, nil
}

// VerifyOpened uses fstat through os.File.Stat and requires an opened character
// descriptor whose rdev equals the sg major:minor captured by Resolve.
func (i Identity) VerifyOpened(file *os.File) error {
	if file == nil || !i.resolved || !i.resolvedSG.valid() || i.SGDevice != i.resolvedSG {
		return ErrOpenedMismatch
	}
	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("%w: fstat: %v", ErrOpenedMismatch, err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Mode&syscall.S_IFMT != syscall.S_IFCHR {
		return fmt.Errorf("%w: descriptor is not a character device", ErrOpenedMismatch)
	}
	opened := decodeLinuxDevice(uint64(stat.Rdev))
	if opened != i.resolvedSG {
		return fmt.Errorf("%w: opened %s, resolved %s", ErrOpenedMismatch, opened, i.resolvedSG)
	}
	return nil
}

func checkedRoot(path string) (string, error) {
	if path == "" || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return "", errors.New("path is not absolute and canonical")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", errors.New("path is not a non-symlink directory")
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != path {
		return "", errors.New("path contains a symbolic-link component")
	}
	return path, nil
}

func exactDevicePath(path, prefix string) (string, bool) {
	if filepath.Clean(path) != path || filepath.Dir(path) != "/dev" {
		return "", false
	}
	name := filepath.Base(path)
	return name, canonicalKernelName(name, prefix)
}

func exactByIDPath(path string) (string, bool) {
	if path == "" || filepath.Clean(path) != path || filepath.Dir(path) != "/dev/disk/by-id" {
		return "", false
	}
	name := filepath.Base(path)
	return name, name != "." && name != ".." && name != ""
}

func directKernelNode(root, path, prefix string) (string, bool) {
	relative, err := filepath.Rel(root, path)
	if err != nil || filepath.Dir(relative) != "." {
		return "", false
	}
	return relative, canonicalKernelName(relative, prefix)
}

func validateConstraints(config ConfiguredDrive) error {
	for name, value := range map[string]string{
		"vendor": config.Vendor, "model": config.Model, "revision": config.Revision,
	} {
		if len(value) > maxAttributeBytes || strings.ContainsAny(value, "\x00\r\n") {
			return fmt.Errorf("%w: invalid %s value", ErrConstraint, name)
		}
		if value != "" && canonicalIdentityText(value) == "" {
			return fmt.Errorf("%w: empty %s value", ErrConstraint, name)
		}
	}
	if config.SysfsPath != "" && (!filepath.IsAbs(config.SysfsPath) || filepath.Clean(config.SysfsPath) != config.SysfsPath) {
		return fmt.Errorf("%w: sysfs path is not absolute and canonical", ErrConstraint)
	}
	return nil
}

func canonicalKernelName(name, prefix string) bool {
	if !strings.HasPrefix(name, prefix) {
		return false
	}
	digits := strings.TrimPrefix(name, prefix)
	if digits == "" || (len(digits) > 1 && digits[0] == '0') {
		return false
	}
	for _, character := range digits {
		if character < '0' || character > '9' {
			return false
		}
	}
	value, err := strconv.ParseUint(digits, 10, 32)
	return err == nil && prefix+strconv.FormatUint(value, 10) == name
}

func checkNodePath(path string, allowRegular bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrDeviceNode, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || (info.Mode()&os.ModeCharDevice == 0 && !(allowRegular && info.Mode().IsRegular())) {
		return ErrDeviceNode
	}
	return nil
}

func checkNodeDevice(path string, expected DeviceNumber, character, allowRegular bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrDeviceNode, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return ErrDeviceNode
	}
	if allowRegular && info.Mode().IsRegular() {
		return nil
	}
	isCharacter := info.Mode()&os.ModeCharDevice != 0
	isBlock := info.Mode()&os.ModeDevice != 0 && !isCharacter
	if (character && !isCharacter) || (!character && !isBlock) {
		return ErrDeviceNode
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ErrDeviceNode
	}
	if actual := decodeLinuxDevice(uint64(stat.Rdev)); actual != expected {
		return fmt.Errorf("%w: node %s has %s, sysfs has %s", ErrDeviceNode, path, actual, expected)
	}
	return nil
}

func requireDirectory(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("not a non-symlink directory")
	}
	return nil
}

func resolveRequiredLink(path, allowedRoot string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return "", errors.New("expected symbolic link")
	}
	target, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	if !isBelow(allowedRoot, target) {
		return "", errors.New("link target escapes sysfs devices")
	}
	info, err = os.Stat(target)
	if err != nil || !info.IsDir() {
		return "", errors.New("link target is not a directory")
	}
	return target, nil
}

func isBelow(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != "." && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func readAttribute(path string) (string, error) {
	value, err := readBoundedAttribute(path)
	if err != nil {
		return "", err
	}
	if value == "" || strings.ContainsAny(value, "\r\n\t ") {
		return "", errors.New("attribute is not a canonical scalar")
	}
	return value, nil
}

func readIdentityAttribute(path string) (string, error) {
	value, err := readBoundedAttribute(path)
	if err != nil {
		return "", err
	}
	value = canonicalIdentityText(value)
	if value == "" || strings.ContainsAny(value, "\x00\r\n") {
		return "", errors.New("attribute is not a single nonempty line")
	}
	return value, nil
}

func readOptionalIdentityAttribute(path string) (string, error) {
	value, err := readBoundedAttribute(path)
	if err != nil {
		return "", err
	}
	value = canonicalIdentityText(value)
	if strings.ContainsAny(value, "\x00\r\n") {
		return "", errors.New("attribute is not a single line")
	}
	return value, nil
}

func canonicalIdentityText(value string) string {
	return strings.Trim(value, " \t")
}

func readBoundedAttribute(path string) (string, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if before.Mode()&os.ModeSymlink != 0 || !before.Mode().IsRegular() {
		return "", errors.New("attribute is not a regular file")
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	after, err := file.Stat()
	if err != nil || !os.SameFile(before, after) {
		return "", errors.New("attribute changed while opening")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxAttributeBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxAttributeBytes {
		return "", errors.New("attribute is too long")
	}
	value := string(data)
	if strings.HasSuffix(value, "\n") {
		value = strings.TrimSuffix(value, "\n")
	}
	return value, nil
}

func readDeviceNumber(path string) (DeviceNumber, error) {
	value, err := readAttribute(path)
	if err != nil {
		return DeviceNumber{}, err
	}
	parts := strings.Split(value, ":")
	if len(parts) != 2 {
		return DeviceNumber{}, errors.New("expected major:minor")
	}
	major, err := parseCanonicalUint(parts[0], maxLinuxMajor)
	if err != nil {
		return DeviceNumber{}, fmt.Errorf("major: %v", err)
	}
	minor, err := parseCanonicalUint(parts[1], maxLinuxMinor)
	if err != nil {
		return DeviceNumber{}, fmt.Errorf("minor: %v", err)
	}
	return DeviceNumber{Major: major, Minor: minor}, nil
}

func parseCanonicalUint(value string, maximum uint32) (uint32, error) {
	if value == "" || (len(value) > 1 && value[0] == '0') {
		return 0, errors.New("non-canonical decimal")
	}
	parsed, err := strconv.ParseUint(value, 10, 32)
	if err != nil || parsed > uint64(maximum) || strconv.FormatUint(parsed, 10) != value {
		return 0, errors.New("decimal out of range")
	}
	return uint32(parsed), nil
}

// decodeLinuxDevice mirrors Linux/glibc's 64-bit dev_t major/minor encoding.
func decodeLinuxDevice(device uint64) DeviceNumber {
	return DeviceNumber{
		Major: uint32((device>>8)&0xfff | (device >> 32 & 0xfffff000)),
		Minor: uint32(device&0xff | (device >> 12 & 0xffffff00)),
	}
}
