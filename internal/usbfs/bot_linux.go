//go:build linux && (arm64 || amd64)

// Package usbfs operates a USB Mass Storage Bulk-Only Transport optical drive
// through a usbfs descriptor that an Android app obtained from UsbManager and
// handed to laserwebd over a Unix socket. It speaks the CBW / data / CSW
// protocol itself, so the kernel needs neither sr nor sg and the process needs
// no access to any device node: Android grants the one descriptor only after
// the user allows the app to use the drive.
package usbfs

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"laserweb/internal/scsi"
)

// usbfs ioctl numbers and argument layouts for 64-bit Linux.
const (
	usbdevfsControl   = 0xC0185500 // _IOWR('U', 0, struct usbdevfs_ctrltransfer)
	usbdevfsBulk      = 0xC0185502 // _IOWR('U', 2, struct usbdevfs_bulktransfer)
	usbdevfsClearHalt = 0x80045515 // _IOR('U', 21, unsigned int)

	usbDeviceMajor = 189

	cbwSignature = 0x43425355 // "USBC"
	cswSignature = 0x53425355 // "USBS"
	cbwLength    = 31
	cswLength    = 13

	// chunkBytes bounds one bulk-in ioctl; usbfs allocates a kernel buffer of
	// this size per call.
	chunkBytes = 64 * 1024
)

type bulkTransfer struct {
	endpoint uint32
	length   uint32
	timeout  uint32
	_        uint32
	data     unsafe.Pointer
}

type controlTransfer struct {
	requestType uint8
	request     uint8
	value       uint16
	index       uint16
	length      uint16
	timeout     uint32
	_           uint32
	data        unsafe.Pointer
}

// Endpoints names the claimed Bulk-Only interface and its bulk endpoints.
type Endpoints struct {
	Interface uint32
	In        uint32 // bulk-in endpoint address, including the 0x80 direction bit
	Out       uint32 // bulk-out endpoint address
}

func (e Endpoints) valid() bool {
	return e.Interface < 256 && e.In&0x80 != 0 && e.In < 0x90 && e.Out&0x80 == 0 && e.Out > 0 && e.Out < 0x10
}

// port is the USB transfer surface the Bulk-Only protocol needs; usbfsPort is
// the real one, and tests substitute a scripted device.
type port interface {
	bulk(endpoint uint32, buffer []byte, timeoutMS uint32) (int, error)
	clearHalt(endpoint uint32) error
	control(requestType, request uint8, value, index uint16, timeoutMS uint32) error
	close() error
}

// usbfsPort issues transfers on one usbfs descriptor.
type usbfsPort struct{ fd int }

// Device owns one usbfs descriptor. Execute and Close are serialized.
type Device struct {
	mu     sync.Mutex
	port   port
	ep     Endpoints
	tag    uint32
	closed bool
	// broken is set after a transport failure that reset recovery could not
	// clear; later commands fail closed.
	broken bool
}

// Adopt takes ownership of fd, which must be a usbfs character device whose
// Bulk-Only interface the caller has already claimed.
func Adopt(fd int, ep Endpoints) (*Device, error) {
	if fd < 0 || !ep.valid() {
		return nil, errors.New("usbfs: invalid descriptor or endpoints")
	}
	var stat syscall.Stat_t
	if err := syscall.Fstat(fd, &stat); err != nil {
		return nil, fmt.Errorf("usbfs: fstat: %w", err)
	}
	major := uint32((stat.Rdev>>8)&0xfff | (stat.Rdev >> 32 & 0xfffff000))
	if stat.Mode&syscall.S_IFMT != syscall.S_IFCHR || major != usbDeviceMajor {
		return nil, errors.New("usbfs: descriptor is not a USB device node")
	}
	syscall.CloseOnExec(fd)
	return &Device{port: usbfsPort{fd: fd}, ep: ep}, nil
}

// Close releases the descriptor. The app that claimed the interface keeps its
// own descriptor and releases the claim.
func (d *Device) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return nil
	}
	d.closed = true
	return d.port.close()
}

// Execute implements drive.Adapter.
func (d *Device) Execute(command scsi.Command) scsi.Completion {
	return d.ExecuteWithTimeout(command, command.TimeoutMS)
}

// ExecuteWithTimeout implements drive.DeadlineAdapter. It submits the admitted
// CDB exactly once and normalizes the outcome the way the sg backend does.
func (d *Device) ExecuteWithTimeout(command scsi.Command, timeoutMS uint32) scsi.Completion {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return failed(scsi.TransportFailureIOCTL, syscall.EBADF)
	}
	if d.broken {
		return scsi.Completion{Failure: scsi.TransportFailureInterruptedAmbiguous, OSErrno: uint32(syscall.EIO)}
	}
	if !command.ValidForExecution() || timeoutMS == 0 || timeoutMS > command.TimeoutMS {
		return failed(scsi.TransportFailureIOCTL, syscall.EINVAL)
	}
	requested := command.TransferLength
	if command.Direction == scsi.DirectionNone {
		requested = 0
	}
	data := make([]byte, requested)
	start := time.Now()
	result, err := d.transact(command.CDB, data, timeoutMS)
	if err != nil {
		clear(data)
		return d.transportFailure(err)
	}
	completion := scsi.Completion{
		IoctlCompleted: true,
		Residual:       int32(requested - result.transferred),
		DurationMS:     uint32(max(1, time.Since(start).Milliseconds())),
	}
	if result.status != 0 {
		clear(data)
		sense, senseErr := d.requestSense(timeoutMS)
		completion.Status = 0x02       // CHECK CONDITION
		completion.MaskedStatus = 0x01 // CHECK CONDITION >> 1
		completion.Info = 0x1          // SG_INFO_CHECK
		if senseErr == nil && len(sense) > 0 {
			completion.DriverStatus = 0x08 // DRIVER_SENSE
			completion.Sense = sense
		}
		return completion
	}
	if result.residue > uint32(completion.Residual) && result.residue <= requested {
		completion.Residual = int32(result.residue)
	}
	if command.Kind == scsi.CommandRead10 && completion.Residual != 0 {
		clear(data)
		return completion
	}
	completion.Data = bytes.Clone(data[:requested-uint32(completion.Residual)])
	clear(data)
	return completion
}

// Inquiry issues a standard INQUIRY outside the browser command path, the way
// the kernel does when it registers a SCSI device, and returns the peripheral
// device type, vendor and product.
func (d *Device) Inquiry() (deviceType uint8, vendor, product string, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	data := make([]byte, 36)
	result, err := d.transact([]byte{0x12, 0, 0, 0, 36, 0}, data, 10000)
	if err != nil {
		return 0, "", "", err
	}
	if result.status != 0 || result.transferred < 36 {
		return 0, "", "", errors.New("usbfs: INQUIRY failed")
	}
	trim := func(b []byte) string { return strings.TrimRight(string(b), " \x00") }
	return data[0] & 0x1f, trim(data[8:16]), trim(data[16:32]), nil
}

// SettleAfterAttach clears the conditions a drive reports on its first
// commands after it is attached: UNIT ATTENTION (power-on reset, media
// changed) and NOT READY while it becomes ready. Outside the browser command
// path, it issues only TEST UNIT READY and REQUEST SENSE until the drive is
// ready, reports anything else (such as no medium), or the budget ends.
// Otherwise each one-time attention would invalidate the media generation of
// the first browser session and fail its probe.
func (d *Device) SettleAfterAttach(budget time.Duration) (attentions int, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	deadline := time.Now().Add(budget)
	for time.Now().Before(deadline) {
		if d.closed || d.broken {
			return attentions, errors.New("usbfs: device unavailable")
		}
		result, err := d.transact([]byte{0, 0, 0, 0, 0, 0}, nil, 10000)
		if err != nil {
			return attentions, err
		}
		if result.status == 0 {
			return attentions, nil
		}
		raw, err := d.requestSense(10000)
		if err != nil {
			return attentions, err
		}
		sense, ok := scsi.ParseSense(raw)
		clear(raw)
		switch {
		case ok && sense.Key == 0x06:
			attentions++
		case ok && sense.Key == 0x02 && sense.ASC == 0x04 && sense.ASCQ == 0x01:
			time.Sleep(becomingReadyPoll)
		default:
			return attentions, nil
		}
	}
	return attentions, nil
}

// becomingReadyPoll paces TEST UNIT READY while the drive spins up.
var becomingReadyPoll = 250 * time.Millisecond

type transaction struct {
	status      byte
	transferred uint32
	residue     uint32
}

// transact runs one Bulk-Only command: CBW out, optional data in, CSW in.
func (d *Device) transact(cdb, data []byte, timeoutMS uint32) (transaction, error) {
	d.tag++
	tag := d.tag
	var cbw [cbwLength]byte
	binary.LittleEndian.PutUint32(cbw[0:], cbwSignature)
	binary.LittleEndian.PutUint32(cbw[4:], tag)
	binary.LittleEndian.PutUint32(cbw[8:], uint32(len(data)))
	if len(data) > 0 {
		cbw[12] = 0x80
	}
	cbw[13] = 0 // LUN
	cbw[14] = byte(len(cdb))
	copy(cbw[15:], cdb)
	if n, err := d.port.bulk(d.ep.Out, cbw[:], timeoutMS); err != nil || n != cbwLength {
		d.recover()
		if err == nil {
			err = syscall.EIO
		}
		return transaction{}, err
	}

	var transferred uint32
	for transferred < uint32(len(data)) {
		want := min(uint32(len(data))-transferred, chunkBytes)
		n, err := d.port.bulk(d.ep.In, data[transferred:transferred+want], timeoutMS)
		if n > 0 {
			transferred += uint32(n)
		}
		if errors.Is(err, syscall.EPIPE) {
			// The device stalled the data phase; clear it and read the CSW.
			_ = d.port.clearHalt(d.ep.In)
			break
		}
		if err != nil {
			d.recover()
			return transaction{}, err
		}
		if uint32(n) < want {
			break // short packet ends the data phase
		}
	}

	var csw [cswLength]byte
	n, err := d.port.bulk(d.ep.In, csw[:], timeoutMS)
	if errors.Is(err, syscall.EPIPE) {
		_ = d.port.clearHalt(d.ep.In)
		n, err = d.port.bulk(d.ep.In, csw[:], timeoutMS)
	}
	if err != nil || n != cswLength ||
		binary.LittleEndian.Uint32(csw[0:]) != cswSignature ||
		binary.LittleEndian.Uint32(csw[4:]) != tag || csw[12] > 1 {
		d.recover()
		if err == nil {
			err = syscall.EIO
		}
		return transaction{}, err
	}
	return transaction{
		status:      csw[12],
		transferred: transferred,
		residue:     binary.LittleEndian.Uint32(csw[8:]),
	}, nil
}

func (d *Device) requestSense(timeoutMS uint32) ([]byte, error) {
	sense := make([]byte, scsi.MaxSenseData)
	result, err := d.transact([]byte{0x03, 0, 0, 0, byte(len(sense)), 0}, sense, timeoutMS)
	if err != nil {
		return nil, err
	}
	if result.status != 0 || result.transferred < 8 {
		return nil, errors.New("usbfs: REQUEST SENSE failed")
	}
	length := min(result.transferred, 8+uint32(sense[7]))
	return bytes.Clone(sense[:length]), nil
}

// recover performs Bulk-Only reset recovery: a class-specific reset of the
// interface, then clearing both bulk endpoints.
func (d *Device) recover() {
	if err := d.port.control(0x21, 0xff, 0, uint16(d.ep.Interface), 5000); err != nil {
		d.broken = true
		return
	}
	errIn := d.port.clearHalt(d.ep.In)
	errOut := d.port.clearHalt(d.ep.Out)
	if errIn != nil || errOut != nil {
		d.broken = true
	}
}

func (d *Device) transportFailure(err error) scsi.Completion {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		errno = syscall.EIO
	}
	switch errno {
	case syscall.ENODEV, syscall.ENXIO, syscall.ESHUTDOWN:
		d.broken = true
		return failed(scsi.TransportFailureDeviceRemoved, errno)
	case syscall.EINTR:
		d.broken = true
		return scsi.Completion{Failure: scsi.TransportFailureInterruptedAmbiguous, OSErrno: uint32(errno)}
	}
	return failed(scsi.TransportFailureIOCTL, errno)
}

func (p usbfsPort) bulk(endpoint uint32, buffer []byte, timeoutMS uint32) (int, error) {
	transfer := bulkTransfer{endpoint: endpoint, length: uint32(len(buffer)), timeout: timeoutMS}
	if len(buffer) > 0 {
		transfer.data = unsafe.Pointer(&buffer[0])
	}
	n, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(p.fd), usbdevfsBulk, uintptr(unsafe.Pointer(&transfer)))
	runtime.KeepAlive(buffer)
	if errno != 0 {
		return 0, errno
	}
	return int(n), nil
}

func (p usbfsPort) clearHalt(endpoint uint32) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(p.fd), usbdevfsClearHalt, uintptr(unsafe.Pointer(&endpoint)))
	if errno != 0 {
		return errno
	}
	return nil
}

func (p usbfsPort) control(requestType, request uint8, value, index uint16, timeoutMS uint32) error {
	transfer := controlTransfer{requestType: requestType, request: request, value: value, index: index, timeout: timeoutMS}
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(p.fd), usbdevfsControl, uintptr(unsafe.Pointer(&transfer)))
	if errno != 0 {
		return errno
	}
	return nil
}

func (p usbfsPort) close() error { return syscall.Close(p.fd) }

func failed(failure scsi.TransportFailure, errno syscall.Errno) scsi.Completion {
	return scsi.Completion{Failure: failure, OSErrno: uint32(errno)}
}
