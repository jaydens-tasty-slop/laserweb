//go:build linux && (arm64 || amd64)

package usbfs

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// handoffVersion prefixes the one-line message the Android app sends with the
// descriptor: "laserweb-usbfs-v1 iface=N in=N out=N".
const handoffVersion = "laserweb-usbfs-v1"

// ValidSocketName accepts the app's random abstract socket name.
func ValidSocketName(name string) bool {
	if len(name) < 16 || len(name) > 96 {
		return false
	}
	for _, r := range name {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}

// Receive connects to the app's abstract Unix socket, requires the peer to be
// this process's own UID (the app that spawned it), and receives exactly one
// usbfs descriptor and its endpoint description.
func Receive(name string) (*Device, error) {
	if !ValidSocketName(name) {
		return nil, errors.New("usbfs: invalid handoff socket name")
	}
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: "@" + name, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("usbfs: connect handoff socket: %w", err)
	}
	defer conn.Close()
	if err := requirePeerUID(conn, os.Getuid()); err != nil {
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	message := make([]byte, 256)
	oob := make([]byte, syscall.CmsgSpace(4*4))
	n, oobn, _, _, err := conn.ReadMsgUnix(message, oob)
	if err != nil {
		return nil, fmt.Errorf("usbfs: receive descriptor: %w", err)
	}
	fds, err := unixRights(oob[:oobn])
	if err != nil {
		return nil, err
	}
	if len(fds) != 1 {
		for _, fd := range fds {
			_ = syscall.Close(fd)
		}
		return nil, fmt.Errorf("usbfs: expected one descriptor, got %d", len(fds))
	}
	ep, err := parseHandoff(string(message[:n]))
	if err != nil {
		_ = syscall.Close(fds[0])
		return nil, err
	}
	device, err := Adopt(fds[0], ep)
	if err != nil {
		_ = syscall.Close(fds[0])
		return nil, err
	}
	return device, nil
}

func requirePeerUID(conn *net.UnixConn, uid int) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return fmt.Errorf("usbfs: peer credentials: %w", err)
	}
	var credentials *syscall.Ucred
	var credentialErr error
	if err := raw.Control(func(fd uintptr) {
		credentials, credentialErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return fmt.Errorf("usbfs: peer credentials: %w", err)
	}
	if credentialErr != nil {
		return fmt.Errorf("usbfs: peer credentials: %w", credentialErr)
	}
	if credentials == nil || int(credentials.Uid) != uid {
		return errors.New("usbfs: handoff peer is not this app")
	}
	return nil
}

func unixRights(oob []byte) ([]int, error) {
	messages, err := syscall.ParseSocketControlMessage(oob)
	if err != nil {
		return nil, fmt.Errorf("usbfs: control message: %w", err)
	}
	var fds []int
	for _, message := range messages {
		rights, err := syscall.ParseUnixRights(&message)
		if err != nil {
			continue
		}
		fds = append(fds, rights...)
	}
	return fds, nil
}

func parseHandoff(message string) (Endpoints, error) {
	fields := strings.Fields(message)
	if len(fields) != 4 || fields[0] != handoffVersion {
		return Endpoints{}, errors.New("usbfs: malformed handoff message")
	}
	values := map[string]uint32{}
	for _, field := range fields[1:] {
		key, value, ok := strings.Cut(field, "=")
		if !ok {
			return Endpoints{}, errors.New("usbfs: malformed handoff field")
		}
		parsed, err := strconv.ParseUint(value, 10, 8)
		if err != nil {
			return Endpoints{}, errors.New("usbfs: malformed handoff value")
		}
		values[key] = uint32(parsed)
	}
	iface, okI := values["iface"]
	in, okIn := values["in"]
	out, okOut := values["out"]
	ep := Endpoints{Interface: iface, In: in, Out: out}
	if !okI || !okIn || !okOut || !ep.valid() {
		return Endpoints{}, errors.New("usbfs: invalid handoff endpoints")
	}
	return ep, nil
}
