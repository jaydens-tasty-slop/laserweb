//go:build linux && (amd64 || arm64 || arm)

package sgio

import (
	"encoding/binary"
	"os"
	"testing"

	"laserweb/internal/deviceidentity"
	"laserweb/internal/scsi"
)

// TestHardwareReadSizes is an explicit, fixed-size read-only transfer diagnostic.
// It reads LBA 0 once at 8 KiB and once at 128 KiB, wipes every returned buffer,
// and logs only completion scalars. It never retries a failed command.
func TestHardwareReadSizes(t *testing.T) {
	if os.Getenv("LASERWEB_TEST_READ_SIZES") != "1" {
		t.Skip("set LASERWEB_TEST_READ_SIZES=1 and LASERWEB_TEST_DRIVE_BY_ID for the fixed read-size diagnostic")
	}
	resolver, err := deviceidentity.NewHost()
	if err != nil {
		t.Fatal(err)
	}
	file, _, err := resolver.OpenConfigured(deviceidentity.ConfiguredDrive{ByIDPath: os.Getenv("LASERWEB_TEST_DRIVE_BY_ID")})
	if err != nil {
		t.Fatal(err)
	}
	device, err := Adopt(file)
	if err != nil {
		t.Fatal(err)
	}
	defer device.Close()
	machine, err := scsi.NewMachine(128 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	if err := machine.BeginCandidate(testGeneration); err != nil {
		t.Fatal(err)
	}
	execute := func(cdb []byte, direction scsi.Direction, length uint32) scsi.Completion {
		command := validate(t, machine, cdb, direction, length)
		completion := device.Execute(command)
		t.Logf("opcode=0x%02x requested=%d returned=%d ioctl=%t failure=%d errno=%d status=%d host=%d driver=%d residual=%d duration_ms=%d sense_length=%d",
			cdb[0], length, len(completion.Data), completion.IoctlCompleted, completion.Failure,
			completion.OSErrno, completion.Status, completion.HostStatus, completion.DriverStatus,
			completion.Residual, completion.DurationMS, len(completion.Sense))
		if !completion.Consistent(length, cdb[0] == 0x28) || !completion.Clean() ||
			completion.Residual != 0 || uint32(len(completion.Data)) != length {
			clear(completion.Data)
			clear(completion.Sense)
			t.Fatal("fixed read-size diagnostic stopped at a failed completion; no retry")
		}
		machine.Observe(command, completion)
		return completion
	}
	inquiry := execute([]byte{0x12, 0, 0, 0, 36, 0}, scsi.DirectionFromDevice, 36)
	clear(inquiry.Data)
	execute([]byte{0, 0, 0, 0, 0, 0}, scsi.DirectionNone, 0)
	capacity := execute([]byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, scsi.DirectionFromDevice, 8)
	lastLBA := binary.BigEndian.Uint32(capacity.Data[:4])
	blockSize := binary.BigEndian.Uint32(capacity.Data[4:])
	clear(capacity.Data)
	if lastLBA < 63 || lastLBA == 0xffffffff || blockSize != 2048 {
		t.Fatal("medium cannot support the fixed 64-sector diagnostic")
	}
	for _, blocks := range []byte{4, 64} {
		completion := execute([]byte{0x28, 0, 0, 0, 0, 0, 0, 0, blocks, 0}, scsi.DirectionFromDevice, uint32(blocks)*2048)
		clear(completion.Data)
		clear(completion.Sense)
	}
}
