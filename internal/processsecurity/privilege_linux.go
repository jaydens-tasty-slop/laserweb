//go:build linux

// Package processsecurity verifies that a process cannot regain root or a
// capability after it crosses a LASERWEB privilege boundary.
package processsecurity

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
)

var ErrExcessPrivilege = errors.New("processsecurity: excess privilege")

var requiredCapabilityFields = [...]string{"CapInh", "CapPrm", "CapEff", "CapAmb"}

// CheckCurrent reads the kernel's credential snapshot for this process. It
// requires a non-root, fixed real/effective/saved/filesystem uid and gid, no
// inherited/permitted/effective/ambient capabilities, and no_new_privs.
func CheckCurrent() error {
	effectiveUID, effectiveGID := os.Geteuid(), os.Getegid()
	status, err := os.Open("/proc/self/status")
	if err != nil {
		return rejectf("open /proc/self/status: %v", err)
	}
	defer status.Close()
	return CheckStatus(effectiveUID, effectiveGID, status)
}

// CheckStatus exposes the parser for deterministic tests. The supplied IDs
// must be the process's independently obtained effective IDs.
func CheckStatus(effectiveUID, effectiveGID int, status io.Reader) error {
	if effectiveUID <= 0 || effectiveGID <= 0 || uint64(effectiveUID) > math.MaxUint32 ||
		uint64(effectiveGID) > math.MaxUint32 || status == nil {
		return rejectf("cannot establish non-root effective credentials")
	}

	seen := make(map[string]bool, 8)
	scanner := bufio.NewScanner(status)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) == 0 {
			continue
		}
		name := strings.TrimSuffix(fields[0], ":")
		switch name {
		case "Uid":
			if err := requireIDs(name, fields, uint32(effectiveUID)); err != nil {
				return err
			}
		case "Gid":
			if err := requireIDs(name, fields, uint32(effectiveGID)); err != nil {
				return err
			}
		case "Groups":
			for _, encoded := range fields[1:] {
				value, err := strconv.ParseUint(encoded, 10, 32)
				if err != nil || value == 0 || uint32(value) != uint32(effectiveGID) {
					return rejectf("supplementary groups are not fixed to %d", effectiveGID)
				}
			}
		case "NoNewPrivs":
			if len(fields) != 2 || fields[1] != "1" {
				return rejectf("NoNewPrivs must be exactly 1")
			}
		case "CapInh", "CapPrm", "CapEff", "CapAmb":
			if len(fields) != 2 {
				return rejectf("malformed %s field", name)
			}
			value, err := strconv.ParseUint(fields[1], 16, 64)
			if err != nil || value != 0 {
				return rejectf("%s must be exactly zero", name)
			}
		default:
			continue
		}
		if seen[name] {
			return rejectf("duplicate %s field", name)
		}
		seen[name] = true
	}
	if err := scanner.Err(); err != nil {
		return rejectf("read /proc/self/status: %v", err)
	}
	for _, name := range []string{"Uid", "Gid", "Groups", "NoNewPrivs"} {
		if !seen[name] {
			return rejectf("missing %s field", name)
		}
	}
	for _, name := range requiredCapabilityFields {
		if !seen[name] {
			return rejectf("missing %s field", name)
		}
	}
	return nil
}

func requireIDs(name string, fields []string, expected uint32) error {
	if len(fields) != 5 {
		return rejectf("malformed %s field", name)
	}
	for _, encoded := range fields[1:] {
		value, err := strconv.ParseUint(encoded, 10, 32)
		if err != nil || uint32(value) != expected || value == 0 {
			return rejectf("%s identities are not fixed to %d", name, expected)
		}
	}
	return nil
}

func rejectf(format string, arguments ...any) error {
	return fmt.Errorf("%w: %s", ErrExcessPrivilege, fmt.Sprintf(format, arguments...))
}
