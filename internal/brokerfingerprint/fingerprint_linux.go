//go:build linux && (amd64 || arm64 || arm)

// Package brokerfingerprint constructs deterministic fingerprints for the
// development LSIP broker handshake.
//
// The schema, policy, and validator digests in this package are deliberately
// labelled development fingerprints. They are domain-separated, pinned
// descriptions of the current implementation, not independently produced
// release artifacts. A production release pipeline must replace them with
// hashes of independently generated, reviewed artifacts.
package brokerfingerprint

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"laserweb/internal/brokeripc"
	"laserweb/internal/deviceidentity"
	"laserweb/internal/scsi"
)

const (
	// DevelopmentPolicyRevision is intentionally nonzero and changes whenever
	// the development policy descriptor below changes incompatibly.
	DevelopmentPolicyRevision uint64 = 2

	developmentSchema = "laserweb/development-lsip-schema/v1\n" +
		"header=LSIP-v1-big-endian-96\n" +
		"messages=HELLO,HELLO_ACK,LEASE_OPEN,LEASE_READY,LEASE_CLOSE,EXEC,RESULT,FAULT\n" +
		"handshake-body=176;exec-body=canonical-40;result-body=canonical-v1;fault-body=8\n" +
		"ordering=synchronous-one-outstanding;peer-credentials=uid+gid"
	developmentPolicy = "laserweb/development-scsi-policy/v2\n" +
		"commands=TEST_UNIT_READY,INQUIRY,GET_CONFIGURATION,GET_EVENT_STATUS_NOTIFICATION,READ_CAPACITY_10,READ_DVD_STRUCTURE_COPYRIGHT,READ_10\n" +
		"direction=none-or-from-device;logical-block=2048;max-blocks-per-read=256\n" +
		"validation=stateful-generation-bound-byte-identical-cdb"
	developmentValidator = "laserweb/development-validator-fingerprint/v1\n" +
		"implementation=internal/scsi.Machine.Validate+Command.ValidForExecution\n" +
		"provenance=sha256-private-admission;execution=single-owner-validate-execute-observe\n" +
		"warning=not-an-independently-generated-release-validator-artifact"
	driveHashDomain = "laserweb/configured-drive-identity/v1\x00"
	maxConstraint   = 64
)

var (
	ErrInvalidConfiguration = errors.New("broker fingerprint: invalid configuration")
	ErrEmptyBuildArtifact   = errors.New("broker fingerprint: empty build artifact")
)

// DevelopmentOptions is the complete immutable input to a development
// handshake. BuildID is normally the raw SHA-256 of the running executable.
type DevelopmentOptions struct {
	BuildID            [sha256.Size]byte
	Drive              deviceidentity.ConfiguredDrive
	MaximumDataInBytes uint32
}

// DevelopmentHandshake returns a deterministic, fail-closed LSIP handshake.
// It must not be presented as a release attestation: its three shared code
// fingerprints are development descriptors maintained in this source file.
func DevelopmentHandshake(options DevelopmentOptions) (brokeripc.Handshake, error) {
	if options.BuildID == ([sha256.Size]byte{}) {
		return brokeripc.Handshake{}, fmt.Errorf("%w: build ID is zero", ErrInvalidConfiguration)
	}
	if options.MaximumDataInBytes < scsi.LogicalBlockSize ||
		options.MaximumDataInBytes > scsi.MaxDataIn ||
		options.MaximumDataInBytes%scsi.LogicalBlockSize != 0 {
		return brokeripc.Handshake{}, fmt.Errorf("%w: maximum data-in must be a bounded whole-sector size", ErrInvalidConfiguration)
	}
	driveHash, err := ConfiguredDriveHash(options.Drive)
	if err != nil {
		return brokeripc.Handshake{}, err
	}
	return brokeripc.Handshake{
		BuildID:            options.BuildID,
		SchemaHash:         sha256.Sum256([]byte(developmentSchema)),
		PolicyHash:         sha256.Sum256([]byte(developmentPolicy)),
		ValidatorHash:      sha256.Sum256([]byte(developmentValidator)),
		DriveIdentityHash:  driveHash,
		PolicyRevision:     DevelopmentPolicyRevision,
		MaximumFrameSize:   brokeripc.MaxFrameSize,
		MaximumDataInBytes: options.MaximumDataInBytes,
	}, nil
}

// ConfiguredDriveHash hashes the exact administrator-selected identity and
// constraints using an unambiguous length-prefixed encoding. It intentionally
// excludes mutable resolution results such as sgN, srN, and major:minor.
func ConfiguredDriveHash(drive deviceidentity.ConfiguredDrive) ([sha256.Size]byte, error) {
	if err := validateDrive(drive); err != nil {
		return [sha256.Size]byte{}, err
	}
	hash := sha256.New()
	_, _ = io.WriteString(hash, driveHashDomain)
	for _, field := range []string{drive.ByIDPath, drive.Vendor, drive.Model, drive.Revision, drive.SysfsPath} {
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(field)))
		_, _ = hash.Write(length[:])
		_, _ = io.WriteString(hash, field)
	}
	var result [sha256.Size]byte
	copy(result[:], hash.Sum(nil))
	return result, nil
}

// BuildArtifactID returns the raw SHA-256 of a nonempty immutable artifact.
// Passing the running executable supplies a reproducible per-binary build ID.
func BuildArtifactID(artifact io.Reader) ([sha256.Size]byte, error) {
	if artifact == nil {
		return [sha256.Size]byte{}, fmt.Errorf("%w: reader is nil", ErrInvalidConfiguration)
	}
	hash := sha256.New()
	written, err := io.Copy(hash, artifact)
	if err != nil {
		return [sha256.Size]byte{}, fmt.Errorf("hash build artifact: %w", err)
	}
	if written == 0 {
		return [sha256.Size]byte{}, ErrEmptyBuildArtifact
	}
	var result [sha256.Size]byte
	copy(result[:], hash.Sum(nil))
	return result, nil
}

func validateDrive(drive deviceidentity.ConfiguredDrive) error {
	path := drive.ByIDPath
	if path == "" || filepath.Clean(path) != path || filepath.Dir(path) != "/dev/disk/by-id" {
		return fmt.Errorf("%w: drive path must be one exact /dev/disk/by-id name", ErrInvalidConfiguration)
	}
	name := filepath.Base(path)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "\x00\r\n") {
		return fmt.Errorf("%w: drive by-id name is unsafe", ErrInvalidConfiguration)
	}
	for fieldName, value := range map[string]string{
		"vendor": drive.Vendor, "model": drive.Model, "revision": drive.Revision,
	} {
		if len(value) > maxConstraint || strings.ContainsAny(value, "\x00\r\n") ||
			(value != "" && strings.Trim(value, " \t") == "") {
			return fmt.Errorf("%w: %s constraint is unsafe", ErrInvalidConfiguration, fieldName)
		}
	}
	if drive.SysfsPath != "" && (!filepath.IsAbs(drive.SysfsPath) || filepath.Clean(drive.SysfsPath) != drive.SysfsPath ||
		strings.ContainsAny(drive.SysfsPath, "\x00\r\n")) {
		return fmt.Errorf("%w: sysfs constraint must be an absolute canonical path", ErrInvalidConfiguration)
	}
	return nil
}
