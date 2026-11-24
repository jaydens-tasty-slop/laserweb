//go:build linux && (amd64 || arm64 || arm)

// Package sgio is the narrow Linux SG_IO adapter used by the local drive
// broker. It accepts only Commands carrying private Machine.Validate
// provenance and performs exactly one ioctl without semantic retries.
package sgio

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"laserweb/internal/scsi"
)

const (
	sgInterfaceID  = int32('S')
	sgDxferNone    = int32(-1)
	sgDxferFromDev = int32(-3)
	sgGetVersion   = uintptr(0x2282)
	sgIO           = uintptr(0x2285)
	minSGVersion   = int32(30000)
)

var (
	ErrDevicePath = errors.New("sgio: device path must be an exact /dev/sgN character device")
	ErrSGVersion  = errors.New("sgio: Linux SCSI generic v3 is required")
)

// ioHeader mirrors sg_io_hdr_t from <scsi/sg.h> on the supported 32-bit and 64-bit
// Linux ABIs. It is native syscall memory and is never serialized.
type ioHeader struct {
	InterfaceID   int32
	Direction     int32
	CommandLength uint8
	MaxSense      uint8
	IOVecCount    uint16
	TransferLen   uint32
	Transfer      unsafe.Pointer
	Command       unsafe.Pointer
	Sense         unsafe.Pointer
	TimeoutMS     uint32
	Flags         uint32
	PackID        int32
	UserPointer   unsafe.Pointer
	Status        uint8
	MaskedStatus  uint8
	MessageStatus uint8
	SenseWritten  uint8
	HostStatus    uint16
	DriverStatus  uint16
	Residual      int32
	DurationMS    uint32
	Info          uint32
}

// ARM uses the 64-byte layout; amd64 and arm64 use the 88-byte layout.
// Offset assertions live in tests, and tools/sgabi/check.c verifies them
// against the installed C header.
const ioHeaderSize = 40 + 6*unsafe.Sizeof(uintptr(0))

var (
	_ [int(ioHeaderSize) - int(unsafe.Sizeof(ioHeader{}))]byte
	_ [int(unsafe.Sizeof(ioHeader{})) - int(ioHeaderSize)]byte
)

type ioctlFunc func(fd uintptr, request uintptr, argument unsafe.Pointer) error

type requestStorage struct {
	header ioHeader
	cdb    []byte
	sense  []byte
	data   []byte
}

// Ambiguous EINTR storage must remain live until process teardown because the
// sg-char request may still refer to it. This is an intentional, bounded leak:
// a Device quarantines after its first ambiguous interrupt and submits no more.
var retainedOrphans struct {
	sync.Mutex
	requests []*requestStorage
	v4       []*requestStorageV4
}

// Device owns one already-verified /dev/sgN descriptor. Execute and Close are
// serialized; after EINTR it remains permanently quarantined.
type Device struct {
	mu          sync.Mutex
	file        *os.File
	ioctl       ioctlFunc
	closed      bool
	quarantined bool
	orphanErrno uint32
	bsg         bool
}

// Open opens an exact, non-symlink /dev/sgN character node read-only and
// verifies that it implements the sg v3 interface. Device identity/PDT checks
// still belong to the broker's generation state machine before READ authority.
func Open(path string) (*Device, error) {
	if !validPath(path) {
		return nil, ErrDevicePath
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDevicePath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeCharDevice == 0 {
		return nil, ErrDevicePath
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("sgio: open %s: %w", path, err)
	}
	openedInfo, err := file.Stat()
	if err != nil || openedInfo.Mode()&os.ModeCharDevice == 0 || !os.SameFile(info, openedInfo) {
		_ = file.Close()
		return nil, ErrDevicePath
	}
	return Adopt(file)
}

// Adopt takes ownership of an already-open file whose name is an exact
// /dev/sgN path. It verifies that the descriptor is a character device and
// implements the sg v3 interface without reopening it. Adopt closes file on
// failure; on success, Device.Close closes it. The caller must establish the
// descriptor's device identity before handoff; File.Name is only an API guard.
func Adopt(file *os.File) (*Device, error) {
	return adopt(file, systemIOCTL)
}

func adopt(file *os.File, ioctl ioctlFunc) (*Device, error) {
	if file == nil {
		return nil, ErrDevicePath
	}
	fail := func(err error) (*Device, error) {
		if closeErr := file.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("sgio: close adopted descriptor: %w", closeErr))
		}
		return nil, err
	}
	if !validPath(file.Name()) {
		return fail(ErrDevicePath)
	}
	info, err := file.Stat()
	if err != nil {
		return fail(fmt.Errorf("%w: %v", ErrDevicePath, err))
	}
	if info.Mode()&os.ModeCharDevice == 0 {
		return fail(ErrDevicePath)
	}

	device := newDevice(file, ioctl)
	var version int32
	if err := device.call(sgGetVersion, unsafe.Pointer(&version)); err != nil {
		return fail(fmt.Errorf("%w: %v", ErrSGVersion, err))
	}
	if version < minSGVersion {
		return fail(fmt.Errorf("%w: got %d", ErrSGVersion, version))
	}
	return device, nil
}

func validPath(path string) bool {
	if filepath.Clean(path) != path || filepath.Dir(path) != "/dev" {
		return false
	}
	name := filepath.Base(path)
	if !strings.HasPrefix(name, "sg") || len(name) == 2 {
		return false
	}
	number := name[2:]
	if len(number) > 1 && number[0] == '0' {
		return false
	}
	for _, character := range number {
		if character < '0' || character > '9' {
			return false
		}
	}
	return true
}

func newDevice(file *os.File, ioctl ioctlFunc) *Device {
	return &Device{file: file, ioctl: ioctl}
}

// Execute performs one synchronous SG_IO. The caller must serialize policy,
// generation validation, this call, and Machine.Observe.
func (d *Device) Execute(command scsi.Command) scsi.Completion {
	return d.ExecuteWithTimeout(command, command.TimeoutMS)
}

// ExecuteWithTimeout performs one SG_IO with a timeout no larger than the
// admitted command's budget. Batched reads use the remaining logical budget.
func (d *Device) ExecuteWithTimeout(command scsi.Command, timeoutMS uint32) scsi.Completion {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed || d.file == nil {
		return failed(scsi.TransportFailureIOCTL, syscall.EBADF)
	}
	if d.quarantined {
		return scsi.Completion{
			Failure: scsi.TransportFailureInterruptedAmbiguous,
			OSErrno: d.orphanErrno,
		}
	}
	if !command.ValidForExecution() || timeoutMS == 0 || timeoutMS > command.TimeoutMS {
		return failed(scsi.TransportFailureIOCTL, syscall.EINVAL)
	}
	if d.bsg {
		return d.executeV4Locked(command, timeoutMS)
	}

	storage := newRequest(command)
	storage.header.TimeoutMS = timeoutMS
	err := d.call(sgIO, unsafe.Pointer(&storage.header))
	runtime.KeepAlive(storage)
	if err != nil {
		errno := errnoOf(err)
		if errors.Is(err, syscall.EINTR) {
			d.quarantined = true
			d.orphanErrno = errno
			retainOrphan(storage)
			return scsi.Completion{
				Failure: scsi.TransportFailureInterruptedAmbiguous,
				OSErrno: errno,
			}
		}
		clearRequest(storage)
		failure := scsi.TransportFailureIOCTL
		if errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENXIO) {
			failure = scsi.TransportFailureDeviceRemoved
		}
		return scsi.Completion{Failure: failure, OSErrno: errno}
	}

	completion := normalizeWithTimeout(storage, command, timeoutMS)
	clearRequest(storage)
	return completion
}

func newRequest(command scsi.Command) *requestStorage {
	storage := &requestStorage{
		cdb:   bytes.Clone(command.CDB),
		sense: make([]byte, scsi.MaxSenseData),
		data:  make([]byte, command.TransferLength),
	}
	direction := sgDxferFromDev
	if command.Direction == scsi.DirectionNone {
		direction = sgDxferNone
	}
	storage.header = ioHeader{
		InterfaceID:   sgInterfaceID,
		Direction:     direction,
		CommandLength: uint8(len(storage.cdb)),
		MaxSense:      uint8(len(storage.sense)),
		TransferLen:   command.TransferLength,
		Transfer:      firstPointer(storage.data),
		Command:       firstPointer(storage.cdb),
		Sense:         firstPointer(storage.sense),
		TimeoutMS:     command.TimeoutMS,
	}
	return storage
}

func normalize(storage *requestStorage, command scsi.Command) scsi.Completion {
	return normalizeWithTimeout(storage, command, command.TimeoutMS)
}

func normalizeWithTimeout(storage *requestStorage, command scsi.Command, timeoutMS uint32) scsi.Completion {
	header := storage.header
	requested := uint32(len(storage.data))
	if !requestHeaderIntactWithTimeout(storage, command, timeoutMS) {
		return scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}
	}
	completion := scsi.Completion{
		IoctlCompleted: true,
		Status:         header.Status,
		MaskedStatus:   header.MaskedStatus,
		MessageStatus:  header.MessageStatus,
		HostStatus:     header.HostStatus,
		DriverStatus:   header.DriverStatus,
		Info:           header.Info,
		Residual:       header.Residual,
		DurationMS:     header.DurationMS,
	}
	if int(header.SenseWritten) > len(storage.sense) {
		return scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}
	}
	completion.Sense = bytes.Clone(storage.sense[:header.SenseWritten])
	// Autosense bytes without any status/info indication are not a coherent
	// completion. Do not pair possibly initialized data with unexplained sense.
	if len(completion.Sense) != 0 && completion.Clean() {
		clear(completion.Sense)
		return scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}
	}
	if !completion.Clean() || header.Residual < 0 || uint32(header.Residual) > requested {
		return completion
	}
	transferred := requested - uint32(header.Residual)
	if command.Kind == scsi.CommandRead10 && header.Residual != 0 {
		return completion
	}
	completion.Data = bytes.Clone(storage.data[:transferred])
	return completion
}

func requestHeaderIntact(storage *requestStorage, command scsi.Command) bool {
	return requestHeaderIntactWithTimeout(storage, command, command.TimeoutMS)
}

func requestHeaderIntactWithTimeout(storage *requestStorage, command scsi.Command, timeoutMS uint32) bool {
	header := storage.header
	direction := sgDxferFromDev
	if command.Direction == scsi.DirectionNone {
		direction = sgDxferNone
	}
	return header.InterfaceID == sgInterfaceID && header.Direction == direction &&
		header.CommandLength == uint8(len(storage.cdb)) && header.MaxSense == uint8(len(storage.sense)) &&
		header.IOVecCount == 0 && header.TransferLen == uint32(len(storage.data)) &&
		header.Transfer == firstPointer(storage.data) && header.Command == firstPointer(storage.cdb) &&
		header.Sense == firstPointer(storage.sense) && header.TimeoutMS == timeoutMS &&
		header.Flags == 0 && header.PackID == 0 && header.UserPointer == nil &&
		bytes.Equal(storage.cdb, command.CDB)
}

func firstPointer(data []byte) unsafe.Pointer {
	if len(data) == 0 {
		return nil
	}
	return unsafe.Pointer(&data[0])
}

func (d *Device) call(request uintptr, argument unsafe.Pointer) error {
	return d.ioctl(d.file.Fd(), request, argument)
}

func systemIOCTL(fd uintptr, request uintptr, argument unsafe.Pointer) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(argument))
	if errno != 0 {
		return errno
	}
	return nil
}

func errnoOf(err error) uint32 {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return uint32(errno)
	}
	return 0
}

func failed(failure scsi.TransportFailure, errno syscall.Errno) scsi.Completion {
	return scsi.Completion{Failure: failure, OSErrno: uint32(errno)}
}

func retainOrphan(storage *requestStorage) {
	retainedOrphans.Lock()
	retainedOrphans.requests = append(retainedOrphans.requests, storage)
	retainedOrphans.Unlock()
}

func clearRequest(storage *requestStorage) {
	clear(storage.cdb)
	clear(storage.sense)
	clear(storage.data)
	storage.header = ioHeader{}
}

// Close closes the descriptor. Any EINTR-ambiguous request storage remains
// intentionally retained until process exit.
func (d *Device) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return nil
	}
	d.closed = true
	if d.file == nil {
		return nil
	}
	return d.file.Close()
}
