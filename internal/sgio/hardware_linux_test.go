//go:build linux && (amd64 || arm64 || arm)

package sgio

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"laserweb/internal/scsi"
)

// TestHardwareInquiry is an opt-in, read-only ABI smoke test. It issues exactly
// one standard 36-byte INQUIRY after Open's SG-v3 check; it never reads media or
// operates the tray. Select an already-resolved optical sg node explicitly:
//
//	LASERWEB_TEST_SG_DEVICE=/dev/sgN go test ./internal/sgio -run TestHardwareInquiry -v
func TestHardwareInquiry(t *testing.T) {
	path := os.Getenv("LASERWEB_TEST_SG_DEVICE")
	if path == "" {
		t.Skip("set LASERWEB_TEST_SG_DEVICE to an optical /dev/sgN for the read-only smoke test")
	}
	deviceType, err := os.ReadFile(filepath.Join("/sys/class/scsi_generic", filepath.Base(path), "device/type"))
	if err != nil {
		t.Fatalf("resolve %s through sysfs before probing: %v", path, err)
	}
	if strings.TrimSpace(string(deviceType)) != "5" {
		t.Fatalf("refusing INQUIRY: %s is not an optical (PDT 5) sysfs device", path)
	}

	device, err := Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer device.Close()

	machine, err := scsi.NewMachine(scsi.MaxDataIn)
	if err != nil {
		t.Fatal(err)
	}
	generation := scsi.Generation{1}
	if err := machine.BeginCandidate(generation); err != nil {
		t.Fatal(err)
	}
	request := scsi.Request{
		Generation:     generation,
		CDB:            []byte{0x12, 0, 0, 0, 36, 0},
		Direction:      scsi.DirectionFromDevice,
		TransferLength: 36,
		TimeoutMS:      scsi.MinTimeoutMS,
	}
	command, err := machine.Validate(request)
	if err != nil {
		t.Fatal(err)
	}
	completion := device.Execute(command)
	if !completion.Consistent(request.TransferLength, false) || !completion.Clean() ||
		completion.Residual != 0 || len(completion.Data) != 36 {
		t.Fatalf("INQUIRY completion = %+v", completion)
	}
	if transition := machine.Observe(command, completion); transition != scsi.TransitionDeviceConfirmed {
		t.Fatalf("INQUIRY transition = %v, data=%x", transition, completion.Data)
	}

	vendor := strings.TrimSpace(string(bytes.Trim(completion.Data[8:16], "\x00")))
	model := strings.TrimSpace(string(bytes.Trim(completion.Data[16:32], "\x00")))
	revision := strings.TrimSpace(string(bytes.Trim(completion.Data[32:36], "\x00")))
	t.Logf("read-only INQUIRY confirmed optical device: vendor=%q model=%q revision=%q", vendor, model, revision)
}
