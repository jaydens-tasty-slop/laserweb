package scsi

import (
	"bytes"
	"encoding/binary"
	"errors"
)

var ErrInvalidImage = errors.New("scsi fake: image must contain whole 2048-byte blocks")

// FakeDevice is a deterministic, single-owner executor for policy and browser
// tests. QueueCompletion injects raw completion/fault cases before defaults.
type FakeDevice struct {
	image         []byte
	present       bool
	inquiry       []byte
	configuration []byte
	gesn          []byte
	queued        []Completion
	calls         []Command
}

func NewFakeDevice(image []byte) (*FakeDevice, error) {
	if len(image) == 0 || len(image)%int(LogicalBlockSize) != 0 {
		return nil, ErrInvalidImage
	}
	inquiry := make([]byte, 36)
	inquiry[0] = 0x05
	inquiry[1] = 0x80
	inquiry[2] = 0x06
	inquiry[3] = 0x02
	inquiry[4] = 31
	copy(inquiry[8:16], "LASERWEB")
	copy(inquiry[16:32], "VIRTUAL DVD-ROM ")
	copy(inquiry[32:36], "0001")

	return &FakeDevice{
		image:         bytes.Clone(image),
		present:       true,
		inquiry:       inquiry,
		configuration: []byte{0, 0, 0, 4, 0, 0, 0, 0x10}, // DVD-ROM current profile
		gesn:          []byte{0, 6, 0x04, 0x10, 0, 0x02, 0, 0},
	}, nil
}

// SetCurrentProfile selects the MMC profile reported by GET CONFIGURATION.
// Development-image callers use this before publishing the otherwise
// single-owner fake device; 0 means that no medium is present and is reserved
// for SetPresent(false).
func (f *FakeDevice) SetCurrentProfile(profile uint16) error {
	if profile == 0 {
		return errors.New("scsi fake: current profile must be nonzero")
	}
	binary.BigEndian.PutUint16(f.configuration[6:8], profile)
	return nil
}

// SetPresent changes deterministic media presence without synthesizing an
// unsolicited command or generation.
func (f *FakeDevice) SetPresent(present bool) { f.present = present }

// QueueCompletion injects a completion for the next Execute call.
func (f *FakeDevice) QueueCompletion(c Completion) {
	f.queued = append(f.queued, cloneCompletion(c))
}

// Calls returns a deep snapshot of admitted commands received by the fake.
func (f *FakeDevice) Calls() []Command {
	out := make([]Command, len(f.calls))
	for i, call := range f.calls {
		out[i] = cloneCommand(call)
	}
	return out
}

// Execute returns an ioctl-completed fake SCSI result. The caller remains
// responsible for running Machine.Validate before invoking the adapter.
func (f *FakeDevice) Execute(cmd Command) Completion {
	f.calls = append(f.calls, cloneCommand(cmd))
	if !recognizedCommand(cmd) {
		return Completion{}
	}
	if len(f.queued) != 0 {
		result := cloneCompletion(f.queued[0])
		f.queued = f.queued[1:]
		return result
	}

	switch cmd.Kind {
	case CommandInquiry:
		return cleanData(f.inquiry, cmd.TransferLength)
	case CommandGetConfiguration:
		config := bytes.Clone(f.configuration)
		if !f.present {
			config[6], config[7] = 0, 0
		}
		return cleanData(config, cmd.TransferLength)
	case CommandGetEventStatus:
		if !f.present {
			return Completion{IoctlCompleted: true, Data: []byte{0, 6, 0x04, 0x10, 3, 0, 0, 0}}
		}
		return cleanData(f.gesn, cmd.TransferLength)
	case CommandTestUnitReady:
		if !f.present {
			return noMedium(cmd.TransferLength)
		}
		return Completion{IoctlCompleted: true}
	case CommandReadCapacity10:
		if !f.present {
			return noMedium(cmd.TransferLength)
		}
		data := make([]byte, 8)
		binary.BigEndian.PutUint32(data[:4], uint32(len(f.image)/int(LogicalBlockSize)-1))
		binary.BigEndian.PutUint32(data[4:], LogicalBlockSize)
		return Completion{IoctlCompleted: true, Data: data}
	case CommandReadDVDStructureCopyright:
		if !f.present {
			return noMedium(cmd.TransferLength)
		}
		// Six response bytes follow the two-byte length field. CPST at byte 4
		// is zero, so the deterministic fixture is explicitly unprotected.
		return Completion{IoctlCompleted: true, Data: []byte{0, 6, 0, 0, 0, 0, 0, 0}}
	case CommandRead10:
		if !f.present {
			return noMedium(cmd.TransferLength)
		}
		start := uint64(cmd.LBA) * uint64(LogicalBlockSize)
		end := start + uint64(cmd.Blocks)*uint64(LogicalBlockSize)
		if cmd.Blocks == 0 || end > uint64(len(f.image)) {
			return mediumError(cmd.TransferLength)
		}
		return Completion{IoctlCompleted: true, Data: bytes.Clone(f.image[start:end])}
	default:
		return Completion{}
	}
}

func recognizedCommand(cmd Command) bool {
	switch cmd.Kind {
	case CommandTestUnitReady:
		return bytes.Equal(cmd.CDB, testUnitReadyCDB) && cmd.Direction == DirectionNone && cmd.TransferLength == 0
	case CommandInquiry:
		return bytes.Equal(cmd.CDB, inquiryCDB) && cmd.Direction == DirectionFromDevice && cmd.TransferLength == 36
	case CommandGetConfiguration:
		if len(cmd.CDB) != 10 || cmd.CDB[0] != 0x46 || cmd.CDB[1] != 0 || cmd.CDB[2] != 0 || cmd.CDB[3] != 0 ||
			cmd.CDB[4] != 0 || cmd.CDB[5] != 0 || cmd.CDB[6] != 0 || cmd.CDB[9] != 0 {
			return false
		}
		allocation := uint32(binary.BigEndian.Uint16(cmd.CDB[7:9]))
		return allocation >= 8 && allocation <= MaxConfigurationData && cmd.Direction == DirectionFromDevice && cmd.TransferLength == allocation
	case CommandGetEventStatus:
		return bytes.Equal(cmd.CDB, getEventCDB) && cmd.Direction == DirectionFromDevice && cmd.TransferLength == 8
	case CommandReadCapacity10:
		return bytes.Equal(cmd.CDB, readCapacityCDB) && cmd.Direction == DirectionFromDevice && cmd.TransferLength == 8
	case CommandReadDVDStructureCopyright:
		return bytes.Equal(cmd.CDB, readDVDCopyrightCDB) && cmd.Direction == DirectionFromDevice && cmd.TransferLength == 8
	case CommandRead10:
		if len(cmd.CDB) != 10 || cmd.CDB[0] != 0x28 || cmd.CDB[1] != 0 || cmd.CDB[6] != 0 || cmd.CDB[9] != 0 || cmd.Direction != DirectionFromDevice {
			return false
		}
		lba := binary.BigEndian.Uint32(cmd.CDB[2:6])
		blocks := binary.BigEndian.Uint16(cmd.CDB[7:9])
		return blocks != 0 && blocks <= MaxBlocksPerRead && cmd.LBA == lba && cmd.Blocks == blocks &&
			cmd.TransferLength == uint32(blocks)*LogicalBlockSize
	default:
		return false
	}
}

func cleanData(source []byte, requested uint32) Completion {
	count := min(uint32(len(source)), requested)
	return Completion{
		IoctlCompleted: true,
		Residual:       int32(requested - count),
		Data:           bytes.Clone(source[:count]),
	}
}

func noMedium(requested uint32) Completion {
	return checkCondition(0x02, 0x3a, 0x00, requested)
}

func mediumError(requested uint32) Completion {
	return checkCondition(0x03, 0x11, 0x00, requested)
}

func checkCondition(key, asc, ascq uint8, requested uint32) Completion {
	sense := make([]byte, 18)
	sense[0] = 0x70
	sense[2] = key
	sense[7] = 10
	sense[12] = asc
	sense[13] = ascq
	return Completion{
		IoctlCompleted: true,
		Status:         0x02,
		MaskedStatus:   0x01,
		DriverStatus:   0x08,
		Info:           sgInfoOKMask,
		Residual:       int32(requested),
		Sense:          sense,
	}
}

func cloneCompletion(c Completion) Completion {
	c.Sense = bytes.Clone(c.Sense)
	c.Data = bytes.Clone(c.Data)
	return c
}

func cloneCommand(c Command) Command {
	c.CDB = bytes.Clone(c.CDB)
	return c
}
