//go:build !(linux && (arm64 || amd64))

package usbfs

import (
	"errors"
	"time"

	"laserweb/internal/scsi"
)

var errUnsupported = errors.New("usbfs: the USB handoff backend needs 64-bit Linux")

// Device is unavailable on this platform.
type Device struct{}

// ValidSocketName accepts the app's random abstract socket name.
func ValidSocketName(name string) bool { return len(name) >= 16 && len(name) <= 96 }

// Receive is unavailable on this platform.
func Receive(string) (*Device, error) { return nil, errUnsupported }

func (*Device) Execute(scsi.Command) scsi.Completion {
	return scsi.Completion{Failure: scsi.TransportFailureIOCTL}
}
func (*Device) Inquiry() (uint8, string, string, error)      { return 0, "", "", errUnsupported }
func (*Device) SettleAfterAttach(time.Duration) (int, error) { return 0, errUnsupported }
func (*Device) Close() error                                 { return nil }
