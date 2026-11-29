// Package brokeripc implements LASERWEB's bounded local broker protocol.
//
// ReadFrame and WriteFrame validate only the fixed LSIP header and
// type-specific size envelopes and keep bodies opaque. ParsePayload and State
// provide the separate semantic layer for the intentionally synchronous v1
// subset.
package brokeripc

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const (
	Magic       = "LSIP"
	Version     = 1
	HeaderSize  = 96
	MaxBodySize = 524_608
	// MaxControlBodySize bounds messages whose semantic schemas are not yet
	// frozen. EXEC, CANCEL, and RESULT have narrower canonical envelopes below.
	MaxControlBodySize = 4 * 1024

	ExecBodySize      = 40
	CancelBodySize    = 16
	ResultPrefixSize  = 56
	MaxSenseSize      = 252
	MaxDataInSize     = 512 * 1024
	MaxResultBodySize = ResultPrefixSize + MaxSenseSize + MaxDataInSize
)

// ErrInvalidFrame identifies non-canonical or out-of-bounds LSIP framing.
var ErrInvalidFrame = errors.New("brokeripc: invalid frame")

// MessageType is one LSIP v1 message type.
type MessageType uint8

const (
	TypeHello             MessageType = 0x01
	TypeLeaseOpen         MessageType = 0x02
	TypeLeaseClose        MessageType = 0x03
	TypeExec              MessageType = 0x04
	TypeCancel            MessageType = 0x05
	TypeDeviceObservation MessageType = 0x06

	TypeHelloAck   MessageType = 0x81
	TypeLeaseReady MessageType = 0x82
	TypeResult     MessageType = 0x84
	TypeGeneration MessageType = 0x85
	TypeFault      MessageType = 0x86
)

// Header contains the variable fields of the fixed 96-byte LSIP header.
// BodyLength must exactly match its Frame body.
type Header struct {
	Type            MessageType
	BodyLength      uint32
	DaemonBootNonce [16]byte
	BrokerBootNonce [16]byte
	MessageID       uint64
	SessionEpoch    uint64
	Generation      [16]byte
	LeaseID         [16]byte
}

// Frame is one complete LSIP message. Body is an owned, opaque byte slice when
// returned by ReadFrame or NewFrame.
type Frame struct {
	Header Header
	Body   []byte
}

// Clear overwrites the frame body before releasing it and resets all header
// correlation data. ReadFrame and NewFrame return bodies owned by the frame.
func (frame *Frame) Clear() {
	if frame == nil {
		return
	}
	clear(frame.Body)
	*frame = Frame{}
}

// ReadFrame reads exactly one frame from a stream. It validates the header and
// declared size before allocating or reading the opaque body.
func ReadFrame(reader io.Reader) (Frame, error) {
	if reader == nil {
		return Frame{}, fmt.Errorf("read LSIP header: %w", ErrInvalidFrame)
	}
	var wire [HeaderSize]byte
	if _, err := io.ReadFull(reader, wire[:]); err != nil {
		return Frame{}, fmt.Errorf("read LSIP header: %w", err)
	}
	header, err := parseHeader(wire[:])
	if err != nil {
		return Frame{}, err
	}
	if err := validateBodyLength(header.Type, header.BodyLength); err != nil {
		return Frame{}, err
	}

	body := make([]byte, int(header.BodyLength))
	if _, err := io.ReadFull(reader, body); err != nil {
		clear(body)
		return Frame{}, fmt.Errorf("read LSIP body: %w", err)
	}
	return Frame{Header: header, Body: body}, nil
}

// WriteFrame writes one complete frame, retrying ordinary short writes. It
// derives no semantic fields and rejects a declared/actual body mismatch.
func WriteFrame(writer io.Writer, frame Frame) error {
	if writer == nil {
		return fmt.Errorf("write LSIP frame: %w", ErrInvalidFrame)
	}
	if uint64(len(frame.Body)) != uint64(frame.Header.BodyLength) {
		return invalidf("declared body length %d differs from actual %d", frame.Header.BodyLength, len(frame.Body))
	}
	if err := validateBodyLength(frame.Header.Type, frame.Header.BodyLength); err != nil {
		return err
	}

	wire := marshalHeader(frame.Header)
	if err := writeFull(writer, wire[:]); err != nil {
		return fmt.Errorf("write LSIP header: %w", err)
	}
	if err := writeFull(writer, frame.Body); err != nil {
		return fmt.Errorf("write LSIP body: %w", err)
	}
	return nil
}

func parseHeader(wire []byte) (Header, error) {
	if string(wire[0:4]) != Magic {
		return Header{}, invalidf("bad magic")
	}
	if wire[4] != Version {
		return Header{}, invalidf("unsupported version %d", wire[4])
	}
	messageType := MessageType(wire[5])
	if !knownType(messageType) {
		return Header{}, invalidf("unknown message type 0x%02x", wire[5])
	}
	if binary.BigEndian.Uint16(wire[6:8]) != HeaderSize {
		return Header{}, invalidf("header length is not %d", HeaderSize)
	}
	if binary.BigEndian.Uint32(wire[12:16]) != 0 {
		return Header{}, invalidf("reserved header field is nonzero")
	}

	header := Header{
		Type:         messageType,
		BodyLength:   binary.BigEndian.Uint32(wire[8:12]),
		MessageID:    binary.BigEndian.Uint64(wire[48:56]),
		SessionEpoch: binary.BigEndian.Uint64(wire[56:64]),
	}
	copy(header.DaemonBootNonce[:], wire[16:32])
	copy(header.BrokerBootNonce[:], wire[32:48])
	copy(header.Generation[:], wire[64:80])
	copy(header.LeaseID[:], wire[80:96])
	return header, nil
}

func marshalHeader(header Header) [HeaderSize]byte {
	var wire [HeaderSize]byte
	copy(wire[0:4], Magic)
	wire[4] = Version
	wire[5] = byte(header.Type)
	binary.BigEndian.PutUint16(wire[6:8], HeaderSize)
	binary.BigEndian.PutUint32(wire[8:12], header.BodyLength)
	copy(wire[16:32], header.DaemonBootNonce[:])
	copy(wire[32:48], header.BrokerBootNonce[:])
	binary.BigEndian.PutUint64(wire[48:56], header.MessageID)
	binary.BigEndian.PutUint64(wire[56:64], header.SessionEpoch)
	copy(wire[64:80], header.Generation[:])
	copy(wire[80:96], header.LeaseID[:])
	return wire
}

func validateBodyLength(messageType MessageType, length uint32) error {
	if !knownType(messageType) {
		return invalidf("unknown message type 0x%02x", uint8(messageType))
	}
	if length > MaxBodySize {
		return invalidf("body length %d exceeds maximum %d", length, MaxBodySize)
	}

	var minimum, maximum uint32
	switch messageType {
	case TypeExec:
		minimum, maximum = ExecBodySize, ExecBodySize
	case TypeCancel:
		minimum, maximum = CancelBodySize, CancelBodySize
	case TypeResult:
		minimum, maximum = ResultPrefixSize, MaxResultBodySize
	default:
		minimum, maximum = 0, MaxControlBodySize
	}
	if length < minimum || length > maximum {
		return invalidf("body length %d outside range %d..%d for message type 0x%02x", length, minimum, maximum, uint8(messageType))
	}
	return nil
}

func knownType(messageType MessageType) bool {
	switch messageType {
	case TypeHello, TypeHelloAck, TypeLeaseOpen, TypeLeaseReady, TypeLeaseClose,
		TypeExec, TypeCancel, TypeDeviceObservation, TypeResult, TypeGeneration, TypeFault:
		return true
	default:
		return false
	}
}

func writeFull(writer io.Writer, data []byte) error {
	for len(data) != 0 {
		written, err := writer.Write(data)
		if written < 0 || written > len(data) {
			return io.ErrShortWrite
		}
		data = data[written:]
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

func invalidf(format string, arguments ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidFrame, fmt.Sprintf(format, arguments...))
}
