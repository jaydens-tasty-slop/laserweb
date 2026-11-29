package scsi

import (
	"bytes"
	"errors"
	"testing"
)

func patternedImage(blocks int) []byte {
	image := make([]byte, blocks*int(LogicalBlockSize))
	for i := range image {
		image[i] = byte(i / int(LogicalBlockSize))
	}
	return image
}

func directCommand(kind CommandKind, cdb []byte, direction Direction, length uint32) Command {
	cmd := Command{Kind: kind, CDB: append([]byte(nil), cdb...), Direction: direction, TransferLength: length}
	if kind == CommandRead10 && len(cdb) == 10 {
		cmd.LBA = uint32(cdb[2])<<24 | uint32(cdb[3])<<16 | uint32(cdb[4])<<8 | uint32(cdb[5])
		cmd.Blocks = uint16(cdb[7])<<8 | uint16(cdb[8])
	}
	return cmd
}

func TestFakeDeviceRunsProbeAndReads(t *testing.T) {
	image := patternedImage(12)
	fake, err := NewFakeDevice(image)
	if err != nil {
		t.Fatal(err)
	}
	g := testGeneration(1)
	m := mustCandidate(t, MaxDataIn, g)

	inq := mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))
	inqResult := fake.Execute(inq)
	if len(inqResult.Data) != 36 || inqResult.Data[0]&0x1f != 5 {
		t.Fatalf("INQUIRY data = %x", inqResult.Data)
	}
	m.Observe(inq, inqResult)

	config := mustValidate(t, m, request(g, getConfigurationCDB(8), DirectionFromDevice, 8))
	configResult := fake.Execute(config)
	if !bytes.Equal(configResult.Data, []byte{0, 0, 0, 4, 0, 0, 0, 0x10}) {
		t.Fatalf("GET CONFIGURATION = %x", configResult.Data)
	}

	event := mustValidate(t, m, request(g, getEventCDB, DirectionFromDevice, 8))
	if result := fake.Execute(event); m.Observe(event, result) != TransitionNone {
		t.Fatalf("no-change GESN = %x", result.Data)
	}

	tur := mustValidate(t, m, request(g, testUnitReadyCDB, DirectionNone, 0))
	m.Observe(tur, fake.Execute(tur))
	capacity := mustValidate(t, m, request(g, readCapacityCDB, DirectionFromDevice, 8))
	if transition := m.Observe(capacity, fake.Execute(capacity)); transition != TransitionReady {
		t.Fatalf("capacity transition = %v", transition)
	}
	if last, ok := m.Capacity(); !ok || last != 11 {
		t.Fatalf("capacity = %d,%v", last, ok)
	}
	copyright := mustValidate(t, m, request(g, readDVDCopyrightCDB, DirectionFromDevice, 8))
	if result := fake.Execute(copyright); !bytes.Equal(result.Data, []byte{0, 6, 0, 0, 0, 0, 0, 0}) {
		t.Fatalf("READ DVD STRUCTURE copyright = %x", result.Data)
	}

	read := mustValidate(t, m, request(g, read10CDB(3, 2), DirectionFromDevice, 2*LogicalBlockSize))
	result := fake.Execute(read)
	if !result.Clean() || !result.Consistent(read.TransferLength, true) {
		t.Fatalf("READ result not clean/consistent: %+v", result)
	}
	if !bytes.Equal(result.Data, image[3*int(LogicalBlockSize):5*int(LogicalBlockSize)]) {
		t.Fatal("READ data mismatch")
	}
	if len(fake.Calls()) != 7 {
		t.Fatalf("calls = %d", len(fake.Calls()))
	}
}

func TestFakeDeviceNoMediumAndBounds(t *testing.T) {
	fake, err := NewFakeDevice(patternedImage(2))
	if err != nil {
		t.Fatal(err)
	}
	fake.SetPresent(false)

	for _, cmd := range []Command{
		directCommand(CommandTestUnitReady, testUnitReadyCDB, DirectionNone, 0),
		directCommand(CommandReadCapacity10, readCapacityCDB, DirectionFromDevice, 8),
		directCommand(CommandReadDVDStructureCopyright, readDVDCopyrightCDB, DirectionFromDevice, 8),
		directCommand(CommandRead10, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize),
	} {
		result := fake.Execute(cmd)
		sense, ok := ParseSense(result.Sense)
		if !ok || sense.Key != 2 || sense.ASC != 0x3a || result.Status != 2 {
			t.Errorf("%v no-medium result = %+v sense=%+v,%v", cmd.Kind, result, sense, ok)
		}
	}

	config := fake.Execute(directCommand(CommandGetConfiguration, getConfigurationCDB(8), DirectionFromDevice, 8))
	if config.Data[6] != 0 || config.Data[7] != 0 {
		t.Fatalf("no-medium profile = %x", config.Data[6:8])
	}
	event := fake.Execute(directCommand(CommandGetEventStatus, getEventCDB, DirectionFromDevice, 8))
	if event.Data[4] != 3 {
		t.Fatalf("no-medium GESN = %x", event.Data)
	}
	inq := fake.Execute(directCommand(CommandInquiry, inquiryCDB, DirectionFromDevice, 36))
	if len(inq.Data) != 36 {
		t.Fatal("INQUIRY should work without media")
	}

	fake.SetPresent(true)
	out := fake.Execute(directCommand(CommandRead10, read10CDB(2, 1), DirectionFromDevice, LogicalBlockSize))
	sense, ok := ParseSense(out.Sense)
	if !ok || sense.Key != 3 || sense.ASC != 0x11 {
		t.Fatalf("out-of-range READ = %+v sense=%+v,%v", out, sense, ok)
	}
	if got := fake.Execute(Command{Kind: CommandKind(99)}); got.IoctlCompleted {
		t.Fatal("unknown fake command completed")
	}
}

func TestFakeDeviceCurrentProfile(t *testing.T) {
	fake, err := NewFakeDevice(patternedImage(2))
	if err != nil {
		t.Fatal(err)
	}
	if err := fake.SetCurrentProfile(0x40); err != nil {
		t.Fatal(err)
	}
	config := fake.Execute(directCommand(CommandGetConfiguration, getConfigurationCDB(8), DirectionFromDevice, 8))
	if !bytes.Equal(config.Data[6:8], []byte{0, 0x40}) {
		t.Fatalf("BD-ROM current profile = %x", config.Data[6:8])
	}
	if err := fake.SetCurrentProfile(0); err == nil {
		t.Fatal("zero current profile accepted")
	}
	fake.SetPresent(false)
	config = fake.Execute(directCommand(CommandGetConfiguration, getConfigurationCDB(8), DirectionFromDevice, 8))
	if !bytes.Equal(config.Data[6:8], []byte{0, 0}) {
		t.Fatalf("absent-medium current profile = %x", config.Data[6:8])
	}
}

func TestFakeInjectionAndCopies(t *testing.T) {
	if _, err := NewFakeDevice(nil); !errors.Is(err, ErrInvalidImage) {
		t.Fatalf("nil image error = %v", err)
	}
	if _, err := NewFakeDevice(make([]byte, 1)); !errors.Is(err, ErrInvalidImage) {
		t.Fatalf("partial image error = %v", err)
	}

	fake, err := NewFakeDevice(patternedImage(1))
	if err != nil {
		t.Fatal(err)
	}
	injected := Completion{IoctlCompleted: true, Data: []byte{9}, Sense: []byte{8}}
	fake.QueueCompletion(injected)
	injected.Data[0], injected.Sense[0] = 0, 0
	cmd := directCommand(CommandInquiry, inquiryCDB, DirectionFromDevice, 36)
	got := fake.Execute(cmd)
	if !bytes.Equal(got.Data, []byte{9}) || !bytes.Equal(got.Sense, []byte{8}) {
		t.Fatalf("injected completion aliased: %+v", got)
	}
	got.Data[0] = 7
	calls := fake.Calls()
	cmd.CDB[0] = 0xff
	if calls[0].CDB[0] != 0x12 {
		t.Fatal("recorded call aliased caller command")
	}
	calls[0].CDB[0] = 0xee
	if fake.Calls()[0].CDB[0] != 0x12 {
		t.Fatal("Calls did not return a deep snapshot")
	}
}

func TestFakeShortConfiguration(t *testing.T) {
	fake, err := NewFakeDevice(patternedImage(1))
	if err != nil {
		t.Fatal(err)
	}
	result := fake.Execute(directCommand(CommandGetConfiguration, getConfigurationCDB(16), DirectionFromDevice, 16))
	if result.Residual != 8 || len(result.Data) != 8 || !result.Consistent(16, false) {
		t.Fatalf("short configuration = %+v", result)
	}
}
