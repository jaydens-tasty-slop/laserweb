//go:build linux && (amd64 || arm64 || arm)

package sgio

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"laserweb/internal/scsi"
)

// ErrBSGPath rejects anything but an exact /dev/bsg/H:C:T:L character node.
var ErrBSGPath = errors.New("sgio: device path must be an exact /dev/bsg/H:C:T:L character device")

const bsgGuard = int32('Q')

// ioHeaderV4 mirrors struct sg_io_v4 from <linux/bsg.h>. Some VM kernels,
// such as the ChromeOS Linux container's, attach a USB optical drive as a
// SCSI device without the sr or sg drivers. Only the block-layer bsg node is
// present, and it accepts only the v4 header. Pointers are carried as uint64,
// so each call keeps its buffers alive with runtime.KeepAlive.
type ioHeaderV4 struct {
	Guard           int32
	Protocol        uint32
	Subprotocol     uint32
	RequestLen      uint32
	Request         uint64
	RequestTag      uint64
	RequestAttr     uint32
	RequestPriority uint32
	RequestExtra    uint32
	MaxResponseLen  uint32
	Response        uint64
	DoutIovecCount  uint32
	DoutXferLen     uint32
	DinIovecCount   uint32
	DinXferLen      uint32
	DoutXferp       uint64
	DinXferp        uint64
	TimeoutMS       uint32
	Flags           uint32
	UserPointer     uint64
	SpareIn         uint32
	DriverStatus    uint32
	TransportStatus uint32
	DeviceStatus    uint32
	RetryDelay      uint32
	Info            uint32
	DurationMS      uint32
	ResponseLen     uint32
	DinResid        int32
	DoutResid       int32
	GeneratedTag    uint64
	SpareOut        uint32
	Padding         uint32
}

var (
	_ [160 - int(unsafe.Sizeof(ioHeaderV4{}))]byte
	_ [int(unsafe.Sizeof(ioHeaderV4{})) - 160]byte
)

type requestStorageV4 struct {
	header ioHeaderV4
	cdb    []byte
	sense  []byte
	data   []byte
}

// AdoptBSG takes ownership of an already-open /dev/bsg/H:C:T:L descriptor.
// The kernel applies the same read-only command filter to a bsg node opened
// without write access as it does to an sg node.
func AdoptBSG(file *os.File) (*Device, error) {
	if file == nil {
		return nil, ErrBSGPath
	}
	fail := func(err error) (*Device, error) {
		_ = file.Close()
		return nil, err
	}
	if !ValidBSGPath(file.Name()) {
		return fail(ErrBSGPath)
	}
	info, err := file.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return fail(ErrBSGPath)
	}
	device := newDevice(file, systemIOCTL)
	var version int32
	if err := device.call(sgGetVersion, unsafe.Pointer(&version)); err != nil {
		return fail(fmt.Errorf("%w: %v", ErrSGVersion, err))
	}
	if version < minSGVersion {
		return fail(fmt.Errorf("%w: got %d", ErrSGVersion, version))
	}
	device.bsg = true
	return device, nil
}

// ValidBSGPath accepts exactly /dev/bsg/<host>:<channel>:<target>:<lun>.
func ValidBSGPath(path string) bool {
	if filepath.Clean(path) != path || filepath.Dir(path) != "/dev/bsg" {
		return false
	}
	parts := strings.Split(filepath.Base(path), ":")
	if len(parts) != 4 {
		return false
	}
	for _, part := range parts {
		if part == "" || len(part) > 5 || (len(part) > 1 && part[0] == '0') {
			return false
		}
		for _, character := range part {
			if character < '0' || character > '9' {
				return false
			}
		}
	}
	return true
}

// executeV4Locked is ExecuteWithTimeout's bsg path; the caller holds d.mu and
// has already validated the command and timeout.
func (d *Device) executeV4Locked(command scsi.Command, timeoutMS uint32) scsi.Completion {
	storage := &requestStorageV4{
		cdb:   bytes.Clone(command.CDB),
		sense: make([]byte, scsi.MaxSenseData),
		data:  make([]byte, command.TransferLength),
	}
	storage.header = ioHeaderV4{
		Guard:          bsgGuard,
		RequestLen:     uint32(len(storage.cdb)),
		Request:        uint64(uintptr(firstPointer(storage.cdb))),
		MaxResponseLen: uint32(len(storage.sense)),
		Response:       uint64(uintptr(firstPointer(storage.sense))),
		TimeoutMS:      timeoutMS,
	}
	if command.Direction != scsi.DirectionNone {
		storage.header.DinXferLen = command.TransferLength
		storage.header.DinXferp = uint64(uintptr(firstPointer(storage.data)))
	}
	err := d.call(sgIO, unsafe.Pointer(&storage.header))
	runtime.KeepAlive(storage)
	runtime.KeepAlive(storage.cdb)
	runtime.KeepAlive(storage.sense)
	runtime.KeepAlive(storage.data)
	if err != nil {
		errno := errnoOf(err)
		if errors.Is(err, syscall.EINTR) {
			d.quarantined = true
			d.orphanErrno = errno
			retainedOrphans.Lock()
			retainedOrphans.v4 = append(retainedOrphans.v4, storage)
			retainedOrphans.Unlock()
			return scsi.Completion{Failure: scsi.TransportFailureInterruptedAmbiguous, OSErrno: errno}
		}
		clearV4(storage)
		failure := scsi.TransportFailureIOCTL
		if errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENXIO) {
			failure = scsi.TransportFailureDeviceRemoved
		}
		return scsi.Completion{Failure: failure, OSErrno: errno}
	}
	completion := normalizeV4(storage, command)
	clearV4(storage)
	return completion
}

func normalizeV4(storage *requestStorageV4, command scsi.Command) scsi.Completion {
	header := storage.header
	requested := uint32(len(storage.data))
	if header.Guard != bsgGuard || !bytes.Equal(storage.cdb, command.CDB) ||
		header.ResponseLen > uint32(len(storage.sense)) || header.DeviceStatus > 0xff ||
		header.TransportStatus > 0xffff || header.DriverStatus > 0xffff {
		return scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}
	}
	status := uint8(header.DeviceStatus)
	completion := scsi.Completion{
		IoctlCompleted: true,
		Status:         status,
		MaskedStatus:   (status >> 1) & 0x7f,
		HostStatus:     uint16(header.TransportStatus),
		DriverStatus:   uint16(header.DriverStatus),
		Info:           header.Info,
		Residual:       header.DinResid,
		DurationMS:     header.DurationMS,
		Sense:          bytes.Clone(storage.sense[:header.ResponseLen]),
	}
	if len(completion.Sense) != 0 && completion.Clean() {
		clear(completion.Sense)
		return scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}
	}
	if !completion.Clean() || header.DinResid < 0 || uint32(header.DinResid) > requested {
		return completion
	}
	if command.Kind == scsi.CommandRead10 && header.DinResid != 0 {
		return completion
	}
	completion.Data = bytes.Clone(storage.data[:requested-uint32(header.DinResid)])
	return completion
}

func clearV4(storage *requestStorageV4) {
	clear(storage.cdb)
	clear(storage.sense)
	clear(storage.data)
	storage.header = ioHeaderV4{}
}
