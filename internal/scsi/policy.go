// Package scsi contains LASERWEB's small, stateful SCSI/MMC policy boundary.
//
// A Machine is single-owner state. Callers must serialize validation,
// execution, and observation for a drive.
package scsi

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	LogicalBlockSize     uint32 = 2048
	MaxBlocksPerRead            = 256
	MinTimeoutMS         uint32 = 7_000
	MaxCoreTimeoutMS     uint32 = 60_000
	MaxDataIn            uint32 = MaxBlocksPerRead * LogicalBlockSize
	MaxConfigurationData uint32 = 8_192
	MaxSenseData                = 252
)

// Direction is the v1 wire direction, not the negative Linux SG_DXFER value.
type Direction uint8

const (
	DirectionNone Direction = iota
	DirectionFromDevice
)

// PolicyCode is a stable v1 policy rejection code.
type PolicyCode uint16

const (
	PolicyNone PolicyCode = iota
	PolicyInvalidCDBLength
	PolicyOpcodeDenied
	PolicyServiceActionDenied
	PolicyFieldDenied
	PolicyDirectionMismatch
	PolicyTransferLengthMismatch
	PolicyLBAOutOfRange
	PolicyTimeoutOutOfRange
	PolicyReservedNonzero
	PolicyTrayConfirmationRequired
	PolicyControlProfileDisabled
	PolicyStatePreconditionFailed
	PolicyTransferTooLarge
	PolicyRateLimited
)

var policyCodeNames = [...]string{
	"none",
	"invalid_cdb_length",
	"opcode_denied",
	"service_action_denied",
	"field_denied",
	"direction_mismatch",
	"transfer_length_mismatch",
	"lba_out_of_range",
	"timeout_out_of_range",
	"reserved_nonzero",
	"tray_confirmation_required",
	"control_profile_disabled",
	"state_precondition_failed",
	"transfer_too_large",
	"rate_limited",
}

func (c PolicyCode) String() string {
	if int(c) < len(policyCodeNames) {
		return policyCodeNames[c]
	}
	return fmt.Sprintf("policy_code_%d", c)
}

// PolicyError is a command rejected before adapter submission.
type PolicyError struct {
	Code PolicyCode
}

func (e *PolicyError) Error() string { return "scsi policy: " + e.Code.String() }

// PolicyCodeOf extracts the stable wire code from a validation error.
func PolicyCodeOf(err error) (PolicyCode, bool) {
	var policyErr *PolicyError
	if !errors.As(err, &policyErr) {
		return PolicyNone, false
	}
	return policyErr.Code, true
}

// ErrStaleGeneration is distinct from a policy rejection on the wire.
var ErrStaleGeneration = errors.New("scsi: stale media generation")

type CommandKind uint8

const (
	CommandTestUnitReady CommandKind = iota + 1
	CommandInquiry
	CommandGetConfiguration
	CommandGetEventStatus
	CommandReadCapacity10
	CommandReadDVDStructureCopyright
	CommandRead10
)

func (k CommandKind) String() string {
	switch k {
	case CommandTestUnitReady:
		return "test_unit_ready"
	case CommandInquiry:
		return "inquiry"
	case CommandGetConfiguration:
		return "get_configuration"
	case CommandGetEventStatus:
		return "get_event_status_notification"
	case CommandReadCapacity10:
		return "read_capacity_10"
	case CommandReadDVDStructureCopyright:
		return "read_dvd_structure_copyright"
	case CommandRead10:
		return "read_10"
	default:
		return fmt.Sprintf("command_%d", k)
	}
}

// Request is the policy-relevant portion of one browser EXEC.
type Request struct {
	Generation     Generation
	CDB            []byte
	Direction      Direction
	TransferLength uint32
	TimeoutMS      uint32
}

// Command is an admitted request. CDB is a byte-identical private copy of the
// request bytes; no command is reconstructed from decoded fields.
type Command struct {
	Kind           CommandKind
	CDB            []byte
	Direction      Direction
	TransferLength uint32
	TimeoutMS      uint32
	LBA            uint32
	Blocks         uint16

	generation Generation
	admission  [sha256.Size]byte
}

// Generation returns the request generation captured at admission.
func (c Command) Generation() Generation { return c.generation }

// ValidForExecution is a defense-in-depth check for adapter and broker
// boundaries. Only Machine.Validate can create a command with nonzero private
// generation provenance; every public field must still match the exact v1
// grammar in case a Command was copied and then modified.
func (c Command) ValidForExecution() bool {
	if c.generation.IsZero() || c.admission == ([sha256.Size]byte{}) ||
		c.admission != commandAdmission(c) || c.TimeoutMS < MinTimeoutMS || c.TimeoutMS > MaxCoreTimeoutMS {
		return false
	}
	switch c.Kind {
	case CommandTestUnitReady:
		return bytes.Equal(c.CDB, testUnitReadyCDB) && c.Direction == DirectionNone && c.TransferLength == 0
	case CommandInquiry:
		return bytes.Equal(c.CDB, inquiryCDB) && c.Direction == DirectionFromDevice && c.TransferLength == 36
	case CommandGetConfiguration:
		if len(c.CDB) != 10 || c.CDB[0] != 0x46 || c.CDB[1] != 0 || c.CDB[2] != 0 || c.CDB[3] != 0 ||
			c.CDB[4] != 0 || c.CDB[5] != 0 || c.CDB[6] != 0 || c.CDB[9] != 0 {
			return false
		}
		allocation := uint32(binary.BigEndian.Uint16(c.CDB[7:9]))
		return allocation >= 8 && allocation <= MaxConfigurationData &&
			c.Direction == DirectionFromDevice && c.TransferLength == allocation
	case CommandGetEventStatus:
		return bytes.Equal(c.CDB, getEventCDB) && c.Direction == DirectionFromDevice && c.TransferLength == 8
	case CommandReadCapacity10:
		return bytes.Equal(c.CDB, readCapacityCDB) && c.Direction == DirectionFromDevice && c.TransferLength == 8
	case CommandReadDVDStructureCopyright:
		return bytes.Equal(c.CDB, readDVDCopyrightCDB) && c.Direction == DirectionFromDevice && c.TransferLength == 8
	case CommandRead10:
		if len(c.CDB) != 10 || c.CDB[0] != 0x28 || c.CDB[1] != 0 || c.CDB[6] != 0 || c.CDB[9] != 0 ||
			c.Direction != DirectionFromDevice {
			return false
		}
		lba := binary.BigEndian.Uint32(c.CDB[2:6])
		blocks := binary.BigEndian.Uint16(c.CDB[7:9])
		return blocks != 0 && blocks <= MaxBlocksPerRead && c.LBA == lba && c.Blocks == blocks &&
			c.TransferLength == uint32(blocks)*LogicalBlockSize
	default:
		return false
	}
}

// commandAdmission binds every submitted field to the Machine.Validate call
// that admitted it. This is a mutation detector, not authentication: the
// separate broker remains the trust boundary and validates raw requests itself.
func commandAdmission(c Command) [sha256.Size]byte {
	buffer := make([]byte, 0, len(c.CDB)+35)
	buffer = append(buffer, c.generation[:]...)
	buffer = append(buffer, byte(c.Kind), byte(c.Direction), byte(len(c.CDB)))
	var numbers [16]byte
	binary.BigEndian.PutUint32(numbers[0:4], c.TransferLength)
	binary.BigEndian.PutUint32(numbers[4:8], c.TimeoutMS)
	binary.BigEndian.PutUint32(numbers[8:12], c.LBA)
	binary.BigEndian.PutUint16(numbers[12:14], c.Blocks)
	buffer = append(buffer, numbers[:]...)
	buffer = append(buffer, c.CDB...)
	return sha256.Sum256(buffer)
}

func reject(code PolicyCode) (Command, error) {
	return Command{}, &PolicyError{Code: code}
}

var (
	testUnitReadyCDB = []byte{0x00, 0, 0, 0, 0, 0}
	inquiryCDB       = []byte{0x12, 0, 0, 0, 36, 0}
	getEventCDB      = []byte{0x4a, 0x01, 0, 0, 0x10, 0, 0, 0, 8, 0}
	readCapacityCDB  = []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}
	// READ DVD STRUCTURE, layer 0, format 01h (Copyright Information),
	// allocation length 8, AGID 0. No key or authentication format is admitted.
	readDVDCopyrightCDB = []byte{0xad, 0, 0, 0, 0, 0, 0, 0x01, 0, 8, 0, 0}
)

// Validate applies the exact core v1 grammar and the machine's current
// generation/state/range. It never calls an adapter.
func (m *Machine) Validate(req Request) (Command, error) {
	if req.Generation.IsZero() || req.Generation != m.generation {
		return Command{}, ErrStaleGeneration
	}
	if req.TimeoutMS < MinTimeoutMS || req.TimeoutMS > MaxCoreTimeoutMS {
		return reject(PolicyTimeoutOutOfRange)
	}
	if len(req.CDB) == 0 {
		return reject(PolicyInvalidCDBLength)
	}

	var cmd Command
	switch req.CDB[0] {
	case 0x00:
		if len(req.CDB) != len(testUnitReadyCDB) {
			return reject(PolicyInvalidCDBLength)
		}
		if !bytes.Equal(req.CDB, testUnitReadyCDB) {
			return reject(PolicyFieldDenied)
		}
		if req.Direction != DirectionNone {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != 0 {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandTestUnitReady

	case 0x12:
		if len(req.CDB) != len(inquiryCDB) {
			return reject(PolicyInvalidCDBLength)
		}
		if !bytes.Equal(req.CDB, inquiryCDB) {
			return reject(PolicyFieldDenied)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != 36 {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandInquiry

	case 0x46:
		if len(req.CDB) != 10 {
			return reject(PolicyInvalidCDBLength)
		}
		if req.CDB[1] != 0 || req.CDB[2] != 0 || req.CDB[3] != 0 {
			return reject(PolicyFieldDenied)
		}
		if req.CDB[4] != 0 || req.CDB[5] != 0 || req.CDB[6] != 0 || req.CDB[9] != 0 {
			return reject(PolicyReservedNonzero)
		}
		allocation := uint32(binary.BigEndian.Uint16(req.CDB[7:9]))
		if allocation < 8 {
			return reject(PolicyFieldDenied)
		}
		if allocation > MaxConfigurationData || allocation > m.maxDataIn {
			return reject(PolicyTransferTooLarge)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != allocation {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandGetConfiguration

	case 0x4a:
		if len(req.CDB) != len(getEventCDB) {
			return reject(PolicyInvalidCDBLength)
		}
		if !bytes.Equal(req.CDB, getEventCDB) {
			return reject(PolicyFieldDenied)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != 8 {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandGetEventStatus

	case 0x25:
		if len(req.CDB) != len(readCapacityCDB) {
			return reject(PolicyInvalidCDBLength)
		}
		if !bytes.Equal(req.CDB, readCapacityCDB) {
			return reject(PolicyFieldDenied)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != 8 {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandReadCapacity10

	case 0xad:
		if len(req.CDB) != len(readDVDCopyrightCDB) {
			return reject(PolicyInvalidCDBLength)
		}
		if !bytes.Equal(req.CDB, readDVDCopyrightCDB) {
			return reject(PolicyFieldDenied)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != 8 {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandReadDVDStructureCopyright

	case 0x28:
		if len(req.CDB) != 10 {
			return reject(PolicyInvalidCDBLength)
		}
		if req.CDB[1] != 0 || req.CDB[6] != 0 || req.CDB[9] != 0 {
			return reject(PolicyFieldDenied)
		}
		blocks := binary.BigEndian.Uint16(req.CDB[7:9])
		if blocks == 0 {
			return reject(PolicyFieldDenied)
		}
		transfer := uint32(blocks) * LogicalBlockSize
		if blocks > MaxBlocksPerRead || transfer > m.maxDataIn {
			return reject(PolicyTransferTooLarge)
		}
		if req.Direction != DirectionFromDevice {
			return reject(PolicyDirectionMismatch)
		}
		if req.TransferLength != transfer {
			return reject(PolicyTransferLengthMismatch)
		}
		cmd.Kind = CommandRead10
		cmd.LBA = binary.BigEndian.Uint32(req.CDB[2:6])
		cmd.Blocks = blocks

	default:
		return reject(PolicyOpcodeDenied)
	}

	if !m.stateAllows(cmd.Kind) {
		return reject(PolicyStatePreconditionFailed)
	}
	if cmd.Kind == CommandRead10 {
		last := uint64(cmd.LBA) + uint64(cmd.Blocks) - 1
		if !m.capacityKnown || last > uint64(m.lastLBA) {
			return reject(PolicyLBAOutOfRange)
		}
	}

	cmd.CDB = bytes.Clone(req.CDB)
	cmd.Direction = req.Direction
	cmd.TransferLength = req.TransferLength
	cmd.TimeoutMS = req.TimeoutMS
	cmd.generation = req.Generation
	cmd.admission = commandAdmission(cmd)
	return cmd, nil
}
