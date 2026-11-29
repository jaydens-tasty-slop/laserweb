//go:build linux && (amd64 || arm64 || arm)

package sgio

import (
	"bytes"
	"errors"
	"os"
	"syscall"
	"testing"
	"unsafe"

	"laserweb/internal/scsi"
)

var testGeneration = scsi.Generation{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}

func testDevice(t *testing.T, ioctl ioctlFunc) *Device {
	t.Helper()
	file, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	device := newDevice(file, ioctl)
	t.Cleanup(func() { _ = device.Close() })
	return device
}

func duplicateWithName(t *testing.T, source *os.File, name string) (*os.File, int) {
	t.Helper()
	fd, err := syscall.Dup(int(source.Fd()))
	if err != nil {
		_ = source.Close()
		t.Fatal(err)
	}
	if err := source.Close(); err != nil {
		_ = syscall.Close(fd)
		t.Fatal(err)
	}
	file := os.NewFile(uintptr(fd), name)
	if file == nil {
		_ = syscall.Close(fd)
		t.Fatal("os.NewFile returned nil")
	}
	t.Cleanup(func() { _ = file.Close() })
	return file, fd
}

func namedCharacterFile(t *testing.T, name string) (*os.File, int) {
	t.Helper()
	source, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	return duplicateWithName(t, source, name)
}

func requireFDState(t *testing.T, fd int, open bool) {
	t.Helper()
	var info syscall.Stat_t
	err := syscall.Fstat(fd, &info)
	if open && err != nil {
		t.Fatalf("descriptor %d is not open: %v", fd, err)
	}
	if !open && !errors.Is(err, syscall.EBADF) {
		t.Fatalf("descriptor %d remains open: %v", fd, err)
	}
}

func candidateMachine(t *testing.T) *scsi.Machine {
	t.Helper()
	machine, err := scsi.NewMachine(scsi.MaxDataIn)
	if err != nil {
		t.Fatal(err)
	}
	if err := machine.BeginCandidate(testGeneration); err != nil {
		t.Fatal(err)
	}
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

func inquiryCommand(t *testing.T, machine *scsi.Machine) scsi.Command {
	t.Helper()
	return validate(t, machine, []byte{0x12, 0, 0, 0, 36, 0}, scsi.DirectionFromDevice, 36)
}

func readyMachine(t *testing.T) *scsi.Machine {
	t.Helper()
	machine := candidateMachine(t)
	inquiry := inquiryCommand(t, machine)
	inquiryData := make([]byte, 36)
	inquiryData[0] = 5
	machine.Observe(inquiry, scsi.Completion{IoctlCompleted: true, Data: inquiryData})
	tur := validate(t, machine, []byte{0, 0, 0, 0, 0, 0}, scsi.DirectionNone, 0)
	machine.Observe(tur, scsi.Completion{IoctlCompleted: true})
	capacity := validate(t, machine, []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, scsi.DirectionFromDevice, 8)
	machine.Observe(capacity, scsi.Completion{IoctlCompleted: true, Data: []byte{0, 0, 0, 15, 0, 0, 8, 0}})
	return machine
}

func readCommand(t *testing.T, machine *scsi.Machine) scsi.Command {
	t.Helper()
	return validate(t, machine, []byte{0x28, 0, 0, 0, 0, 2, 0, 0, 1, 0}, scsi.DirectionFromDevice, scsi.LogicalBlockSize)
}

func TestIOHeaderABI(t *testing.T) {
	const pointerSize = unsafe.Sizeof(uintptr(0))
	if got := unsafe.Sizeof(ioHeader{}); got != ioHeaderSize {
		t.Fatalf("sizeof(ioHeader) = %d, want %d", got, ioHeaderSize)
	}
	offsets := []struct {
		name string
		got  uintptr
		want uintptr
	}{
		{"InterfaceID", unsafe.Offsetof(ioHeader{}.InterfaceID), 0},
		{"Direction", unsafe.Offsetof(ioHeader{}.Direction), 4},
		{"CommandLength", unsafe.Offsetof(ioHeader{}.CommandLength), 8},
		{"MaxSense", unsafe.Offsetof(ioHeader{}.MaxSense), 9},
		{"IOVecCount", unsafe.Offsetof(ioHeader{}.IOVecCount), 10},
		{"TransferLen", unsafe.Offsetof(ioHeader{}.TransferLen), 12},
		{"Transfer", unsafe.Offsetof(ioHeader{}.Transfer), 16},
		{"Command", unsafe.Offsetof(ioHeader{}.Command), 16 + pointerSize},
		{"Sense", unsafe.Offsetof(ioHeader{}.Sense), 16 + 2*pointerSize},
		{"TimeoutMS", unsafe.Offsetof(ioHeader{}.TimeoutMS), 16 + 3*pointerSize},
		{"Flags", unsafe.Offsetof(ioHeader{}.Flags), 20 + 3*pointerSize},
		{"PackID", unsafe.Offsetof(ioHeader{}.PackID), 24 + 3*pointerSize},
		{"UserPointer", unsafe.Offsetof(ioHeader{}.UserPointer), 24 + 4*pointerSize},
		{"Status", unsafe.Offsetof(ioHeader{}.Status), 24 + 5*pointerSize},
		{"MaskedStatus", unsafe.Offsetof(ioHeader{}.MaskedStatus), 25 + 5*pointerSize},
		{"MessageStatus", unsafe.Offsetof(ioHeader{}.MessageStatus), 26 + 5*pointerSize},
		{"SenseWritten", unsafe.Offsetof(ioHeader{}.SenseWritten), 27 + 5*pointerSize},
		{"HostStatus", unsafe.Offsetof(ioHeader{}.HostStatus), 28 + 5*pointerSize},
		{"DriverStatus", unsafe.Offsetof(ioHeader{}.DriverStatus), 30 + 5*pointerSize},
		{"Residual", unsafe.Offsetof(ioHeader{}.Residual), 32 + 5*pointerSize},
		{"DurationMS", unsafe.Offsetof(ioHeader{}.DurationMS), 36 + 5*pointerSize},
		{"Info", unsafe.Offsetof(ioHeader{}.Info), 40 + 5*pointerSize},
	}
	for _, offset := range offsets {
		if offset.got != offset.want {
			t.Errorf("offsetof(%s) = %d, want %d", offset.name, offset.got, offset.want)
		}
	}
}

func TestAdoptOwnsAndUsesSameDescriptor(t *testing.T) {
	file, fd := namedCharacterFile(t, "/dev/sg7")
	calls := 0
	device, err := adopt(file, func(gotFD, request uintptr, argument unsafe.Pointer) error {
		calls++
		if gotFD != uintptr(fd) {
			t.Fatalf("ioctl descriptor = %d, want %d", gotFD, fd)
		}
		switch calls {
		case 1:
			if request != sgGetVersion {
				t.Fatalf("constructor request = %#x, want SG_GET_VERSION_NUM", request)
			}
			*(*int32)(argument) = minSGVersion
		case 2:
			if request != sgIO {
				t.Fatalf("execute request = %#x, want SG_IO", request)
			}
		default:
			t.Fatalf("unexpected ioctl call %d", calls)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if device.file != file || calls != 1 {
		t.Fatalf("adopted device = %p, file = %p, ioctl calls = %d", device.file, file, calls)
	}
	requireFDState(t, fd, true)

	machine := candidateMachine(t)
	completion := device.Execute(inquiryCommand(t, machine))
	if !completion.IoctlCompleted || !completion.Clean() || calls != 2 {
		t.Fatalf("completion = %+v, ioctl calls = %d", completion, calls)
	}
	if err := device.Close(); err != nil {
		t.Fatal(err)
	}
	requireFDState(t, fd, false)
	if err := device.Close(); err != nil {
		t.Fatalf("second Close() = %v", err)
	}
	if calls != 2 {
		t.Fatalf("Close issued an ioctl; calls = %d", calls)
	}
}

func TestAdoptFailureClosesDescriptorAndBoundsIOCTLs(t *testing.T) {
	t.Run("nil", func(t *testing.T) {
		calls := 0
		device, err := adopt(nil, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error {
			calls++
			return nil
		})
		if device != nil || !errors.Is(err, ErrDevicePath) || calls != 0 {
			t.Fatalf("adopt(nil) = %v, %v, calls=%d", device, err, calls)
		}
	})

	t.Run("invalid name", func(t *testing.T) {
		file, fd := namedCharacterFile(t, "/dev/null")
		calls := 0
		device, err := adopt(file, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error {
			calls++
			return nil
		})
		if device != nil || !errors.Is(err, ErrDevicePath) || calls != 0 {
			t.Fatalf("adopt(invalid name) = %v, %v, calls=%d", device, err, calls)
		}
		requireFDState(t, fd, false)
	})

	t.Run("regular descriptor", func(t *testing.T) {
		source, err := os.CreateTemp(t.TempDir(), "regular")
		if err != nil {
			t.Fatal(err)
		}
		file, fd := duplicateWithName(t, source, "/dev/sg8")
		calls := 0
		device, err := adopt(file, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error {
			calls++
			return nil
		})
		if device != nil || !errors.Is(err, ErrDevicePath) || calls != 0 {
			t.Fatalf("adopt(regular) = %v, %v, calls=%d", device, err, calls)
		}
		requireFDState(t, fd, false)
	})

	t.Run("closed descriptor", func(t *testing.T) {
		file, fd := namedCharacterFile(t, "/dev/sg9")
		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
		calls := 0
		device, err := adopt(file, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error {
			calls++
			return nil
		})
		if device != nil || !errors.Is(err, ErrDevicePath) || !errors.Is(err, os.ErrClosed) || calls != 0 {
			t.Fatalf("adopt(closed) = %v, %v, calls=%d", device, err, calls)
		}
		requireFDState(t, fd, false)
	})

	for _, tc := range []struct {
		name    string
		version int32
		err     error
	}{
		{name: "ioctl failure", err: syscall.EIO},
		{name: "old sg version", version: minSGVersion - 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, fd := namedCharacterFile(t, "/dev/sg10")
			calls := 0
			device, err := adopt(file, func(gotFD, request uintptr, argument unsafe.Pointer) error {
				calls++
				if gotFD != uintptr(fd) || request != sgGetVersion {
					t.Fatalf("ioctl(%d, %#x), want (%d, %#x)", gotFD, request, fd, sgGetVersion)
				}
				*(*int32)(argument) = tc.version
				return tc.err
			})
			if device != nil || !errors.Is(err, ErrSGVersion) || calls != 1 {
				t.Fatalf("adopt = %v, %v, calls=%d", device, err, calls)
			}
			requireFDState(t, fd, false)
		})
	}
}

func TestAdoptUsesSystemIOCTLAndClosesOnFailure(t *testing.T) {
	file, fd := namedCharacterFile(t, "/dev/sg11")
	device, err := Adopt(file)
	if device != nil || !errors.Is(err, ErrSGVersion) {
		t.Fatalf("Adopt(/dev/null fd) = %v, %v", device, err)
	}
	requireFDState(t, fd, false)
}

func TestExecuteBuildsExactHeaderAndNormalizesSuccess(t *testing.T) {
	machine := candidateMachine(t)
	command := inquiryCommand(t, machine)
	wantCDB := append([]byte(nil), command.CDB...)
	called := 0
	device := testDevice(t, func(fd, request uintptr, argument unsafe.Pointer) error {
		called++
		if fd == ^uintptr(0) || request != sgIO {
			t.Fatalf("ioctl fd/request = %d/%#x", fd, request)
		}
		header := (*ioHeader)(argument)
		if header.InterfaceID != sgInterfaceID || header.Direction != sgDxferFromDev ||
			header.CommandLength != 6 || header.MaxSense != scsi.MaxSenseData || header.IOVecCount != 0 ||
			header.TransferLen != 36 || header.TimeoutMS != scsi.MinTimeoutMS || header.Flags != 0 ||
			header.PackID != 0 || header.UserPointer != nil {
			t.Fatalf("unexpected SG header: %+v", *header)
		}
		gotCDB := unsafe.Slice((*byte)(header.Command), int(header.CommandLength))
		if !bytes.Equal(gotCDB, wantCDB) {
			t.Fatalf("CDB = %x, want %x", gotCDB, wantCDB)
		}
		data := unsafe.Slice((*byte)(header.Transfer), int(header.TransferLen))
		sense := unsafe.Slice((*byte)(header.Sense), int(header.MaxSense))
		if !allZero(data) || !allZero(sense) {
			t.Fatal("SG buffers were not zero initialized")
		}
		for index := range data {
			data[index] = byte(index)
		}
		header.DurationMS = 17
		return nil
	})

	completion := device.Execute(command)
	if called != 1 || !completion.IoctlCompleted || !completion.Clean() || completion.DurationMS != 17 ||
		completion.Residual != 0 || len(completion.Data) != 36 || len(completion.Sense) != 0 {
		t.Fatalf("completion = %+v, calls=%d", completion, called)
	}
	if !bytes.Equal(completion.Data, []byte{
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
		18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
	}) {
		t.Fatalf("data = %x", completion.Data)
	}
	if !bytes.Equal(command.CDB, wantCDB) {
		t.Fatal("Execute modified caller CDB")
	}
}

func TestExecuteUsesNilTransferForNoData(t *testing.T) {
	machine := readyMachine(t)
	command := validate(t, machine, []byte{0, 0, 0, 0, 0, 0}, scsi.DirectionNone, 0)
	device := testDevice(t, func(_ uintptr, request uintptr, argument unsafe.Pointer) error {
		header := (*ioHeader)(argument)
		if request != sgIO || header.Direction != sgDxferNone || header.TransferLen != 0 || header.Transfer != nil {
			t.Fatalf("no-data header = %+v", *header)
		}
		return nil
	})
	if completion := device.Execute(command); !completion.IoctlCompleted || !completion.Clean() || len(completion.Data) != 0 {
		t.Fatalf("TUR completion = %+v", completion)
	}
}

func TestExecuteWithTimeoutTightensBudgetAndPreservesAdmission(t *testing.T) {
	command := inquiryCommand(t, candidateMachine(t))
	calls := 0
	device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
		calls++
		header := (*ioHeader)(argument)
		if header.TimeoutMS != 17 {
			t.Fatalf("timeout=%d", header.TimeoutMS)
		}
		return nil
	})
	for _, timeout := range []uint32{0, command.TimeoutMS + 1} {
		got := device.ExecuteWithTimeout(command, timeout)
		if got.IoctlCompleted || got.OSErrno != uint32(syscall.EINVAL) || calls != 0 {
			t.Fatalf("invalid timeout: %+v, calls=%d", got, calls)
		}
	}
	got := device.ExecuteWithTimeout(command, 17)
	defer clear(got.Data)
	if calls != 1 || !got.Clean() || !got.Consistent(command.TransferLength, false) || !command.ValidForExecution() || command.TimeoutMS != scsi.MinTimeoutMS {
		t.Fatalf("tightened timeout: %+v, calls=%d", got, calls)
	}
	mutated := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
		(*ioHeader)(argument).TimeoutMS++
		return nil
	})
	if got := mutated.ExecuteWithTimeout(command, 17); got.Failure != scsi.TransportFailureResultInconsistent || len(got.Data) != 0 {
		t.Fatalf("tampered timeout accepted: %+v", got)
	}
}

func TestNormalizeShortAndAbnormalCompletions(t *testing.T) {
	t.Run("short inquiry returns initialized prefix", func(t *testing.T) {
		machine := candidateMachine(t)
		device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
			header := (*ioHeader)(argument)
			data := unsafe.Slice((*byte)(header.Transfer), int(header.TransferLen))
			copy(data, bytes.Repeat([]byte{0x5a}, 32))
			header.Residual = 4
			return nil
		})
		completion := device.Execute(inquiryCommand(t, machine))
		if len(completion.Data) != 32 || completion.Residual != 4 || !completion.Consistent(36, false) {
			t.Fatalf("short inquiry = %+v", completion)
		}
	})

	t.Run("short read suppresses entire payload", func(t *testing.T) {
		machine := readyMachine(t)
		device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
			header := (*ioHeader)(argument)
			data := unsafe.Slice((*byte)(header.Transfer), int(header.TransferLen))
			for index := range data {
				data[index] = 0xa5
			}
			header.Residual = 1
			return nil
		})
		completion := device.Execute(readCommand(t, machine))
		if len(completion.Data) != 0 || completion.Residual != 1 || !completion.Consistent(scsi.LogicalBlockSize, true) {
			t.Fatalf("short READ = %+v", completion)
		}
	})

	t.Run("check condition suppresses data and preserves sense", func(t *testing.T) {
		machine := readyMachine(t)
		device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
			header := (*ioHeader)(argument)
			data := unsafe.Slice((*byte)(header.Transfer), int(header.TransferLen))
			for index := range data {
				data[index] = 0xcc
			}
			sense := unsafe.Slice((*byte)(header.Sense), int(header.MaxSense))
			copy(sense, []byte{0x70, 0, 0x03, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x11, 0, 0, 0, 0, 0})
			header.Status = 2
			header.MaskedStatus = 1
			header.DriverStatus = 8
			header.Info = 1
			header.Residual = int32(header.TransferLen)
			header.SenseWritten = 18
			return nil
		})
		completion := device.Execute(readCommand(t, machine))
		if len(completion.Data) != 0 || len(completion.Sense) != 18 || completion.Sense[12] != 0x11 ||
			!completion.Consistent(scsi.LogicalBlockSize, true) {
			t.Fatalf("CHECK CONDITION = %+v", completion)
		}
	})
}

func TestNormalizeRejectsImpossibleKernelOutput(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*ioHeader)
	}{
		{"negative residual", func(header *ioHeader) { header.Residual = -1 }},
		{"large residual", func(header *ioHeader) { header.Residual = int32(header.TransferLen) + 1 }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			machine := candidateMachine(t)
			device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
				tc.mutate((*ioHeader)(argument))
				return nil
			})
			completion := device.Execute(inquiryCommand(t, machine))
			if completion.Consistent(36, false) {
				t.Fatalf("impossible completion considered consistent: %+v", completion)
			}
		})
	}
}

func TestNormalizeClassifiesImpossibleSenseMetadata(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*ioHeader)
	}{
		{"sense overrun", func(header *ioHeader) { header.SenseWritten = 253 }},
		{"unexplained sense", func(header *ioHeader) {
			unsafe.Slice((*byte)(header.Sense), int(header.MaxSense))[0] = 0x70
			header.SenseWritten = 1
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			machine := candidateMachine(t)
			device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
				tc.mutate((*ioHeader)(argument))
				return nil
			})
			completion := device.Execute(inquiryCommand(t, machine))
			if completion.IoctlCompleted || completion.Failure != scsi.TransportFailureResultInconsistent ||
				!completion.Consistent(36, false) || len(completion.Data) != 0 || len(completion.Sense) != 0 {
				t.Fatalf("impossible sense metadata completion = %+v", completion)
			}
		})
	}
}

func TestNormalizeRejectsMutatedRequestInputs(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*ioHeader)
	}{
		{"interface", func(header *ioHeader) { header.InterfaceID = 0 }},
		{"direction", func(header *ioHeader) { header.Direction = sgDxferNone }},
		{"command length", func(header *ioHeader) { header.CommandLength++ }},
		{"sense length", func(header *ioHeader) { header.MaxSense-- }},
		{"iovec", func(header *ioHeader) { header.IOVecCount = 1 }},
		{"transfer length", func(header *ioHeader) { header.TransferLen++ }},
		{"transfer pointer", func(header *ioHeader) { header.Transfer = nil }},
		{"command pointer", func(header *ioHeader) { header.Command = nil }},
		{"sense pointer", func(header *ioHeader) { header.Sense = nil }},
		{"timeout", func(header *ioHeader) { header.TimeoutMS++ }},
		{"flags", func(header *ioHeader) { header.Flags = 1 }},
		{"pack ID", func(header *ioHeader) { header.PackID = 1 }},
		{"user pointer", func(header *ioHeader) { header.UserPointer = unsafe.Pointer(header) }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			machine := candidateMachine(t)
			device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
				tc.mutate((*ioHeader)(argument))
				return nil
			})
			completion := device.Execute(inquiryCommand(t, machine))
			if completion.IoctlCompleted || completion.Failure != scsi.TransportFailureResultInconsistent ||
				!completion.Consistent(36, false) {
				t.Fatalf("mutated request header completion = %+v", completion)
			}
		})
	}

	t.Run("CDB storage", func(t *testing.T) {
		machine := candidateMachine(t)
		device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
			header := (*ioHeader)(argument)
			unsafe.Slice((*byte)(header.Command), int(header.CommandLength))[1] = 1
			return nil
		})
		completion := device.Execute(inquiryCommand(t, machine))
		if completion.IoctlCompleted || completion.Failure != scsi.TransportFailureResultInconsistent {
			t.Fatalf("mutated CDB completion = %+v", completion)
		}
	})
}

func TestExecuteClassifiesErrorsAndQuarantinesEINTR(t *testing.T) {
	for _, tc := range []struct {
		name    string
		err     error
		failure scsi.TransportFailure
		errno   uint32
	}{
		{"ioctl", syscall.EIO, scsi.TransportFailureIOCTL, uint32(syscall.EIO)},
		{"removed ENODEV", syscall.ENODEV, scsi.TransportFailureDeviceRemoved, uint32(syscall.ENODEV)},
		{"removed ENXIO", syscall.ENXIO, scsi.TransportFailureDeviceRemoved, uint32(syscall.ENXIO)},
		{"non-errno", errors.New("boom"), scsi.TransportFailureIOCTL, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			machine := candidateMachine(t)
			device := testDevice(t, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error { return tc.err })
			completion := device.Execute(inquiryCommand(t, machine))
			if completion.IoctlCompleted || completion.Failure != tc.failure || completion.OSErrno != tc.errno {
				t.Fatalf("completion = %+v", completion)
			}
		})
	}

	machine := candidateMachine(t)
	calls := 0
	device := testDevice(t, func(_ uintptr, _ uintptr, argument unsafe.Pointer) error {
		calls++
		header := (*ioHeader)(argument)
		unsafe.Slice((*byte)(header.Command), int(header.CommandLength))[0] = 0x12
		return syscall.EINTR
	})
	retainedOrphans.Lock()
	before := len(retainedOrphans.requests)
	retainedOrphans.Unlock()
	first := device.Execute(inquiryCommand(t, machine))
	second := device.Execute(inquiryCommand(t, machine))
	if calls != 1 || first.Failure != scsi.TransportFailureInterruptedAmbiguous ||
		second.Failure != scsi.TransportFailureInterruptedAmbiguous || first.OSErrno != uint32(syscall.EINTR) {
		t.Fatalf("EINTR results = %+v / %+v, calls=%d", first, second, calls)
	}
	retainedOrphans.Lock()
	after := len(retainedOrphans.requests)
	if after != before+1 {
		retainedOrphans.Unlock()
		t.Fatalf("retained orphan count = %d, want %d", after, before+1)
	}
	retained := retainedOrphans.requests[after-1]
	retainedOrphans.Unlock()
	if len(retained.cdb) == 0 || retained.cdb[0] != 0x12 {
		t.Fatal("ambiguous request storage was not retained intact")
	}
}

func TestInvalidCommandCloseAndHelpers(t *testing.T) {
	calls := 0
	device := testDevice(t, func(_ uintptr, _ uintptr, _ unsafe.Pointer) error {
		calls++
		return nil
	})
	completion := device.Execute(scsi.Command{})
	if calls != 0 || completion.Failure != scsi.TransportFailureIOCTL || completion.OSErrno != uint32(syscall.EINVAL) {
		t.Fatalf("invalid command = %+v, calls=%d", completion, calls)
	}
	if err := device.Close(); err != nil {
		t.Fatal(err)
	}
	if err := device.Close(); err != nil {
		t.Fatalf("second Close() = %v", err)
	}
	completion = device.Execute(scsi.Command{})
	if completion.OSErrno != uint32(syscall.EBADF) {
		t.Fatalf("closed completion = %+v", completion)
	}

	if firstPointer(nil) != nil || errnoOf(errors.New("plain")) != 0 || errnoOf(syscall.EPERM) != uint32(syscall.EPERM) {
		t.Fatal("pointer/errno helper returned unexpected value")
	}
}

func TestPathValidationAndSystemIOCTLFailure(t *testing.T) {
	for _, path := range []string{"/dev/sg0", "/dev/sg12"} {
		if !validPath(path) {
			t.Errorf("validPath(%q) = false", path)
		}
	}
	for _, path := range []string{
		"", "sg0", "/dev/sg", "/dev/sg00", "/dev/sg01", "/dev/sgx",
		"/dev/../dev/sg0", "/tmp/sg0", "/dev/null",
	} {
		if validPath(path) {
			t.Errorf("validPath(%q) = true", path)
		}
		if _, err := Open(path); !errors.Is(err, ErrDevicePath) {
			t.Errorf("Open(%q) = %v, want ErrDevicePath", path, err)
		}
	}
	if _, err := Open("/dev/sg999999"); !errors.Is(err, ErrDevicePath) {
		t.Fatalf("Open(missing sg path) = %v", err)
	}

	file, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var version int32
	if err := systemIOCTL(file.Fd(), sgGetVersion, unsafe.Pointer(&version)); !errors.Is(err, syscall.ENOTTY) {
		t.Fatalf("SG_GET_VERSION_NUM on /dev/null = %v, want ENOTTY", err)
	}
}

func allZero(data []byte) bool {
	for _, value := range data {
		if value != 0 {
			return false
		}
	}
	return true
}
