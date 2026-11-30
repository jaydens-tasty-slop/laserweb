//go:build linux && (arm64 || amd64)

package usbfs

import (
	"bytes"
	"encoding/binary"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"laserweb/internal/scsi"
)

var testGeneration = scsi.Generation{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}

var testEndpoints = Endpoints{Interface: 0, In: 0x81, Out: 0x02}

// step is one expected transfer. For bulk-in, reply is copied into the
// caller's buffer; for bulk-out, the sent bytes are recorded.
type step struct {
	op       string
	endpoint uint32
	reply    []byte
	err      error
}

type scriptedPort struct {
	t      *testing.T
	steps  []step
	sent   [][]byte
	closed bool
}

func (p *scriptedPort) next(op string, endpoint uint32) step {
	p.t.Helper()
	if len(p.steps) == 0 {
		p.t.Fatalf("unexpected %s on endpoint %#x", op, endpoint)
	}
	s := p.steps[0]
	p.steps = p.steps[1:]
	if s.op != op || s.endpoint != endpoint {
		p.t.Fatalf("got %s on %#x, want %s on %#x", op, endpoint, s.op, s.endpoint)
	}
	return s
}

func (p *scriptedPort) bulk(endpoint uint32, buffer []byte, _ uint32) (int, error) {
	s := p.next("bulk", endpoint)
	if endpoint&0x80 == 0 {
		p.sent = append(p.sent, bytes.Clone(buffer))
		if s.err != nil {
			return 0, s.err
		}
		return len(buffer), nil
	}
	return copy(buffer, s.reply), s.err
}

func (p *scriptedPort) clearHalt(endpoint uint32) error { return p.next("clearHalt", endpoint).err }

func (p *scriptedPort) control(requestType, request uint8, _, index uint16, _ uint32) error {
	if requestType != 0x21 || request != 0xff || index != uint16(testEndpoints.Interface) {
		p.t.Fatalf("control %#x/%#x/%d is not a Bulk-Only reset", requestType, request, index)
	}
	return p.next("control", 0).err
}

func (p *scriptedPort) close() error {
	p.closed = true
	return nil
}

func (p *scriptedPort) done() {
	p.t.Helper()
	if len(p.steps) != 0 {
		p.t.Fatalf("%d scripted transfers were not used: %+v", len(p.steps), p.steps)
	}
}

func scripted(t *testing.T, steps ...step) (*Device, *scriptedPort) {
	port := &scriptedPort{t: t, steps: steps}
	return &Device{port: port, ep: testEndpoints}, port
}

func out() step                     { return step{op: "bulk", endpoint: testEndpoints.Out} }
func in(reply []byte) step          { return step{op: "bulk", endpoint: testEndpoints.In, reply: reply} }
func inErr(err syscall.Errno) step  { return step{op: "bulk", endpoint: testEndpoints.In, err: err} }
func halt(endpoint uint32) step     { return step{op: "clearHalt", endpoint: endpoint} }
func reset(err syscall.Errno) step  { return step{op: "control", err: errOrNil(err)} }
func outErr(err syscall.Errno) step { return step{op: "bulk", endpoint: testEndpoints.Out, err: err} }

func errOrNil(err syscall.Errno) error {
	if err == 0 {
		return nil
	}
	return err
}

func csw(tag, residue uint32, status byte) []byte {
	b := make([]byte, cswLength)
	binary.LittleEndian.PutUint32(b[0:], cswSignature)
	binary.LittleEndian.PutUint32(b[4:], tag)
	binary.LittleEndian.PutUint32(b[8:], residue)
	b[12] = status
	return b
}

func fixedSense(key, asc, ascq byte) []byte {
	sense := make([]byte, 18)
	sense[0], sense[2], sense[7], sense[12], sense[13] = 0x70, key, 10, asc, ascq
	return sense
}

func readyMachine(t *testing.T) *scsi.Machine {
	t.Helper()
	machine, err := scsi.NewMachine(scsi.MaxDataIn)
	if err != nil {
		t.Fatal(err)
	}
	if err := machine.BeginCandidate(testGeneration); err != nil {
		t.Fatal(err)
	}
	inquiry := validate(t, machine, []byte{0x12, 0, 0, 0, 36, 0}, scsi.DirectionFromDevice, 36)
	inquiryData := make([]byte, 36)
	inquiryData[0] = 5
	machine.Observe(inquiry, scsi.Completion{IoctlCompleted: true, Data: inquiryData})
	tur := validate(t, machine, []byte{0, 0, 0, 0, 0, 0}, scsi.DirectionNone, 0)
	machine.Observe(tur, scsi.Completion{IoctlCompleted: true})
	capacity := validate(t, machine, []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, scsi.DirectionFromDevice, 8)
	machine.Observe(capacity, scsi.Completion{IoctlCompleted: true, Data: []byte{0, 0, 0, 15, 0, 0, 8, 0}})
	return machine
}

func validate(t *testing.T, machine *scsi.Machine, cdb []byte, direction scsi.Direction, length uint32) scsi.Command {
	t.Helper()
	command, err := machine.Validate(scsi.Request{
		Generation: testGeneration, CDB: cdb, Direction: direction,
		TransferLength: length, TimeoutMS: scsi.MinTimeoutMS,
	})
	if err != nil {
		t.Fatal(err)
	}
	return command
}

func readCommand(t *testing.T, machine *scsi.Machine) scsi.Command {
	t.Helper()
	return validate(t, machine, []byte{0x28, 0, 0, 0, 0, 2, 0, 0, 1, 0}, scsi.DirectionFromDevice, scsi.LogicalBlockSize)
}

func TestTransferABI(t *testing.T) {
	if got := unsafe.Sizeof(bulkTransfer{}); got != 24 {
		t.Fatalf("sizeof(usbdevfs_bulktransfer) = %d, want 24", got)
	}
	if got := unsafe.Offsetof(bulkTransfer{}.data); got != 16 {
		t.Fatalf("bulktransfer.data offset = %d, want 16", got)
	}
	if got := unsafe.Sizeof(controlTransfer{}); got != 24 {
		t.Fatalf("sizeof(usbdevfs_ctrltransfer) = %d, want 24", got)
	}
	if got := unsafe.Offsetof(controlTransfer{}.timeout); got != 8 {
		t.Fatalf("ctrltransfer.timeout offset = %d, want 8", got)
	}
	if got := unsafe.Offsetof(controlTransfer{}.data); got != 16 {
		t.Fatalf("ctrltransfer.data offset = %d, want 16", got)
	}
	ioc := func(dir, nr, size uintptr) uintptr { return dir<<30 | size<<16 | 'U'<<8 | nr }
	if usbdevfsControl != ioc(3, 0, 24) || usbdevfsBulk != ioc(3, 2, 24) || usbdevfsClearHalt != ioc(2, 21, 4) {
		t.Fatal("usbfs ioctl numbers do not match their _IOC encodings")
	}
}

func TestInquirySendsCBWAndParsesIdentity(t *testing.T) {
	inquiry := make([]byte, 36)
	inquiry[0] = 5
	copy(inquiry[8:], "BUFFALO Optical Drive   ")
	device, port := scripted(t, out(), in(inquiry), in(csw(1, 0, 0)))
	deviceType, vendor, product, err := device.Inquiry()
	if err != nil {
		t.Fatal(err)
	}
	if deviceType != 5 || vendor != "BUFFALO" || product != "Optical Drive" {
		t.Fatalf("Inquiry = %d %q %q", deviceType, vendor, product)
	}
	cbw := port.sent[0]
	if len(cbw) != cbwLength || binary.LittleEndian.Uint32(cbw[0:]) != cbwSignature ||
		binary.LittleEndian.Uint32(cbw[4:]) != 1 || binary.LittleEndian.Uint32(cbw[8:]) != 36 ||
		cbw[12] != 0x80 || cbw[13] != 0 || cbw[14] != 6 || !bytes.Equal(cbw[15:21], []byte{0x12, 0, 0, 0, 36, 0}) {
		t.Fatalf("CBW = % x", cbw)
	}
	port.done()
}

func TestReadCompletesClean(t *testing.T) {
	machine := readyMachine(t)
	sector := bytes.Repeat([]byte{0xa5}, int(scsi.LogicalBlockSize))
	device, port := scripted(t, out(), in(sector), in(csw(1, 0, 0)))
	completion := device.Execute(readCommand(t, machine))
	if !completion.Clean() || completion.Residual != 0 || !bytes.Equal(completion.Data, sector) ||
		!completion.Consistent(scsi.LogicalBlockSize, true) {
		t.Fatalf("completion = %+v", completion)
	}
	if port.sent[0][12] != 0x80 || binary.LittleEndian.Uint32(port.sent[0][8:]) != scsi.LogicalBlockSize {
		t.Fatalf("CBW = % x", port.sent[0])
	}
	port.done()
}

func TestShortReadReportsResidualWithoutData(t *testing.T) {
	machine := readyMachine(t)
	device, port := scripted(t, out(), in(make([]byte, 1024)), in(csw(1, 1024, 0)))
	completion := device.Execute(readCommand(t, machine))
	if !completion.Clean() || completion.Residual != 1024 || len(completion.Data) != 0 ||
		!completion.Consistent(scsi.LogicalBlockSize, true) {
		t.Fatalf("completion = %+v", completion)
	}
	port.done()
}

func TestCheckConditionFetchesSense(t *testing.T) {
	machine := readyMachine(t)
	tur := validate(t, machine, []byte{0, 0, 0, 0, 0, 0}, scsi.DirectionNone, 0)
	sense := fixedSense(0x02, 0x3a, 0x01)
	device, port := scripted(t,
		out(), in(csw(1, 0, 1)),
		out(), in(sense), in(csw(2, scsi.MaxSenseData-18, 0)),
	)
	completion := device.Execute(tur)
	if completion.Status != 0x02 || completion.MaskedStatus != 0x01 || completion.DriverStatus != 0x08 ||
		completion.Info&1 != 1 || !bytes.Equal(completion.Sense, sense) || len(completion.Data) != 0 ||
		!completion.Consistent(0, false) {
		t.Fatalf("completion = %+v", completion)
	}
	if port.sent[0][12] != 0 || binary.LittleEndian.Uint32(port.sent[0][8:]) != 0 {
		t.Fatalf("TEST UNIT READY CBW = % x", port.sent[0])
	}
	if !bytes.Equal(port.sent[1][15:21], []byte{0x03, 0, 0, 0, scsi.MaxSenseData, 0}) {
		t.Fatalf("REQUEST SENSE CBW = % x", port.sent[1])
	}
	port.done()
}

func TestSettleAfterAttachClearsAttentionsAndWaitsForReady(t *testing.T) {
	becomingReadyPoll = time.Millisecond
	device, port := scripted(t,
		out(), in(csw(1, 0, 1)), out(), in(fixedSense(0x06, 0x29, 0x00)), in(csw(2, scsi.MaxSenseData-18, 0)),
		out(), in(csw(3, 0, 1)), out(), in(fixedSense(0x06, 0x28, 0x00)), in(csw(4, scsi.MaxSenseData-18, 0)),
		out(), in(csw(5, 0, 1)), out(), in(fixedSense(0x02, 0x04, 0x01)), in(csw(6, scsi.MaxSenseData-18, 0)),
		out(), in(csw(7, 0, 0)),
	)
	attentions, err := device.SettleAfterAttach(5 * time.Second)
	if err != nil || attentions != 2 {
		t.Fatalf("SettleAfterAttach = %d, %v", attentions, err)
	}
	for i, cdb := range [][]byte{{0, 0, 0, 0, 0, 0}, {0x03, 0, 0, 0, scsi.MaxSenseData, 0}} {
		if !bytes.Equal(port.sent[i][15:21], cdb) {
			t.Fatalf("CBW %d = % x", i, port.sent[i])
		}
	}
	port.done()
}

func TestSettleAfterAttachStopsAtNoMedium(t *testing.T) {
	device, port := scripted(t,
		out(), in(csw(1, 0, 1)), out(), in(fixedSense(0x02, 0x3a, 0x00)), in(csw(2, scsi.MaxSenseData-18, 0)),
	)
	if attentions, err := device.SettleAfterAttach(5 * time.Second); err != nil || attentions != 0 {
		t.Fatalf("SettleAfterAttach = %d, %v", attentions, err)
	}
	port.done()
}

func TestDataStallClearsHaltThenReadsCSW(t *testing.T) {
	machine := readyMachine(t)
	sense := fixedSense(0x03, 0x11, 0x00)
	device, port := scripted(t,
		out(), inErr(syscall.EPIPE), halt(testEndpoints.In), in(csw(1, scsi.LogicalBlockSize, 1)),
		out(), in(sense), in(csw(2, 0, 0)),
	)
	completion := device.Execute(readCommand(t, machine))
	if completion.Status != 0x02 || completion.Residual != int32(scsi.LogicalBlockSize) || len(completion.Data) != 0 ||
		!bytes.Equal(completion.Sense, sense) || !completion.Consistent(scsi.LogicalBlockSize, true) {
		t.Fatalf("completion = %+v", completion)
	}
	port.done()
}

func TestBadCSWResetsAndFailsClosed(t *testing.T) {
	machine := readyMachine(t)
	sector := make([]byte, scsi.LogicalBlockSize)
	device, port := scripted(t,
		out(), in(sector), in(csw(99, 0, 0)),
		reset(0), halt(testEndpoints.In), halt(testEndpoints.Out),
		out(), in(sector), in(csw(2, 0, 0)),
	)
	completion := device.Execute(readCommand(t, machine))
	if completion.IoctlCompleted || completion.Failure != scsi.TransportFailureIOCTL ||
		completion.OSErrno != uint32(syscall.EIO) || len(completion.Data) != 0 {
		t.Fatalf("completion = %+v", completion)
	}
	if again := device.Execute(readCommand(t, machine)); !again.Clean() {
		t.Fatalf("command after reset recovery = %+v", again)
	}
	port.done()
}

func TestDeviceRemovalIsTerminal(t *testing.T) {
	machine := readyMachine(t)
	device, port := scripted(t, outErr(syscall.ENODEV), reset(syscall.ENODEV))
	completion := device.Execute(readCommand(t, machine))
	if completion.Failure != scsi.TransportFailureDeviceRemoved || completion.OSErrno != uint32(syscall.ENODEV) {
		t.Fatalf("completion = %+v", completion)
	}
	if again := device.Execute(readCommand(t, machine)); again.Failure != scsi.TransportFailureInterruptedAmbiguous {
		t.Fatalf("command after removal = %+v", again)
	}
	if err := device.Close(); err != nil || !port.closed {
		t.Fatalf("Close = %v, closed = %v", err, port.closed)
	}
	if closed := device.Execute(readCommand(t, machine)); closed.OSErrno != uint32(syscall.EBADF) {
		t.Fatalf("command after Close = %+v", closed)
	}
	port.done()
}

func TestRejectsUnadmittedCommand(t *testing.T) {
	device, port := scripted(t)
	if completion := device.Execute(scsi.Command{CDB: []byte{0x28}}); completion.OSErrno != uint32(syscall.EINVAL) {
		t.Fatalf("completion = %+v", completion)
	}
	port.done()
}

func TestParseHandoff(t *testing.T) {
	ep, err := parseHandoff("laserweb-usbfs-v1 iface=0 in=129 out=2\n")
	if err != nil || ep != testEndpoints {
		t.Fatalf("parseHandoff = %+v, %v", ep, err)
	}
	for _, bad := range []string{
		"", "laserweb-usbfs-v2 iface=0 in=129 out=2", "laserweb-usbfs-v1 iface=0 in=1 out=2",
		"laserweb-usbfs-v1 iface=0 in=129 out=130", "laserweb-usbfs-v1 iface=0 in=129",
		"laserweb-usbfs-v1 iface=0 in=129 out=2 extra=1", "laserweb-usbfs-v1 iface=x in=129 out=2",
		"laserweb-usbfs-v1 iface=0 in=129 bus=2",
	} {
		if _, err := parseHandoff(bad); err == nil {
			t.Errorf("parseHandoff(%q) accepted", bad)
		}
	}
}

func TestValidSocketName(t *testing.T) {
	if !ValidSocketName("laserweb-usbfs-0123456789abcdef0123456789abcdef") {
		t.Fatal("rejected the app's socket name")
	}
	for _, bad := range []string{"", "short", "laserweb-usbfs-ABCDEF0123456789", "laserweb usbfs 0123456789",
		"laserweb-usbfs-/../0123456789abcdef"} {
		if ValidSocketName(bad) {
			t.Errorf("accepted %q", bad)
		}
	}
}
