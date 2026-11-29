package brokeripc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"

	"laserweb/internal/protocol"
)

const (
	HandshakeBodySize = 176
	FaultBodySize     = 8
	MaxFrameSize      = HeaderSize + MaxBodySize
)

// ErrInvalidPayload identifies a malformed typed LSIP payload.
var ErrInvalidPayload = errors.New("brokeripc: invalid payload")

// Handshake identifies compatible binaries, schemas, policy, validator, and
// fixed drive configuration. Hash and ID fields are raw 32-byte digests.
//
// Its canonical 176-byte encoding is:
//
//   - 0..31: build ID
//   - 32..63: IPC schema hash
//   - 64..95: CDB-policy hash
//   - 96..127: independently generated validator hash
//   - 128..159: configured drive-identity hash
//   - 160..167: policy revision, big endian
//   - 168..171: maximum LSIP frame size, big endian
//   - 172..175: maximum data-in size, big endian
type Handshake struct {
	BuildID            [32]byte
	SchemaHash         [32]byte
	PolicyHash         [32]byte
	ValidatorHash      [32]byte
	DriveIdentityHash  [32]byte
	PolicyRevision     uint64
	MaximumFrameSize   uint32
	MaximumDataInBytes uint32
}

// Payload is a typed LSIP semantic body. It is sealed so every accepted body
// has one canonical codec in this package.
type Payload interface {
	messageType() MessageType
}

type Hello struct{ Handshake Handshake }

func (*Hello) messageType() MessageType { return TypeHello }

type HelloAck struct{ Handshake Handshake }

func (*HelloAck) messageType() MessageType { return TypeHelloAck }

// LeaseOpen, LeaseReady, and LeaseClose each have an exactly empty body; their
// state is carried entirely by the LSIP header. LEASE_OPEN may propose zero
// generation for a user-triggered probe, but LEASE_READY always establishes a
// nonzero generation.
type LeaseOpen struct{}

func (*LeaseOpen) messageType() MessageType { return TypeLeaseOpen }

type LeaseReady struct{}

func (*LeaseReady) messageType() MessageType { return TypeLeaseReady }

type LeaseClose struct{}

func (*LeaseClose) messageType() MessageType { return TypeLeaseClose }

// Exec carries the canonical 40-byte browser EXEC body without rewriting its
// CDB.
type Exec struct{ Request protocol.Exec }

func (*Exec) messageType() MessageType { return TypeExec }

// Clear overwrites the CDB owned by a decoded EXEC and resets its metadata.
func (payload *Exec) Clear() {
	if payload == nil {
		return
	}
	clear(payload.Request.CDB)
	payload.Request = protocol.Exec{}
}

// Result carries the canonical browser RESULT prefix followed by bounded sense
// and data bytes.
type Result struct{ Response protocol.Result }

func (*Result) messageType() MessageType { return TypeResult }

// Clear overwrites the sense and data owned by a decoded RESULT and resets its
// metadata.
func (payload *Result) Clear() {
	if payload == nil {
		return
	}
	clear(payload.Response.Sense)
	clear(payload.Response.Data)
	payload.Response = protocol.Result{}
}

// FaultCode is a stable local terminal-fault category. Details belong in
// redacted diagnostics, not in the wire body.
type FaultCode uint16

const (
	FaultIncompatible FaultCode = iota + 1
	FaultProtocol
	FaultLeaseBusy
	FaultGeneration
	FaultInternal
	FaultBrokerShutdown
)

// Fault has an eight-byte body: a big-endian uint16 code followed by six zero
// reserved bytes.
type Fault struct{ Code FaultCode }

func (*Fault) messageType() MessageType { return TypeFault }

// NewFrame encodes an opaque body owned by the returned frame and fills its
// type and body length. Header correlation fields are validated by State.
func NewFrame(header Header, payload Payload) (Frame, error) {
	messageType, body, err := MarshalPayload(payload)
	if err != nil {
		return Frame{}, err
	}
	header.Type = messageType
	header.BodyLength = uint32(len(body))
	return Frame{Header: header, Body: body}, nil
}

// MarshalPayload returns a canonical opaque body owned by the caller. A body
// containing CDB, sense, or data bytes should be cleared after its final write.
func MarshalPayload(payload Payload) (MessageType, []byte, error) {
	switch value := payload.(type) {
	case *Hello:
		if value == nil {
			return 0, nil, invalidPayloadf("nil HELLO")
		}
		body, err := marshalHandshake(value.Handshake)
		return TypeHello, body, err
	case *HelloAck:
		if value == nil {
			return 0, nil, invalidPayloadf("nil HELLO_ACK")
		}
		body, err := marshalHandshake(value.Handshake)
		return TypeHelloAck, body, err
	case *LeaseOpen:
		if value == nil {
			return 0, nil, invalidPayloadf("nil LEASE_OPEN")
		}
		return TypeLeaseOpen, []byte{}, nil
	case *LeaseReady:
		if value == nil {
			return 0, nil, invalidPayloadf("nil LEASE_READY")
		}
		return TypeLeaseReady, []byte{}, nil
	case *LeaseClose:
		if value == nil {
			return 0, nil, invalidPayloadf("nil LEASE_CLOSE")
		}
		return TypeLeaseClose, []byte{}, nil
	case *Exec:
		if value == nil {
			return 0, nil, invalidPayloadf("nil EXEC")
		}
		body, err := marshalExec(value.Request)
		return TypeExec, body, err
	case *Result:
		if value == nil {
			return 0, nil, invalidPayloadf("nil RESULT")
		}
		body, err := marshalResult(value.Response)
		return TypeResult, body, err
	case *Fault:
		if value == nil {
			return 0, nil, invalidPayloadf("nil FAULT")
		}
		if !validFaultCode(value.Code) {
			return 0, nil, invalidPayloadf("unknown fault code %d", value.Code)
		}
		body := make([]byte, FaultBodySize)
		binary.BigEndian.PutUint16(body[0:2], uint16(value.Code))
		return TypeFault, body, nil
	default:
		return 0, nil, invalidPayloadf("nil or unknown payload")
	}
}

// ParsePayload validates and decodes one frame body. The returned EXEC/RESULT
// slices do not alias Frame.Body and should be cleared after their consumer is
// done.
func ParsePayload(frame Frame) (Payload, error) {
	if uint64(len(frame.Body)) != uint64(frame.Header.BodyLength) {
		return nil, invalidPayloadf("declared body length %d differs from actual %d", frame.Header.BodyLength, len(frame.Body))
	}
	if err := validateBodyLength(frame.Header.Type, frame.Header.BodyLength); err != nil {
		return nil, err
	}

	switch frame.Header.Type {
	case TypeHello:
		handshake, err := parseHandshake(frame.Body)
		if err != nil {
			return nil, err
		}
		return &Hello{Handshake: handshake}, nil
	case TypeHelloAck:
		handshake, err := parseHandshake(frame.Body)
		if err != nil {
			return nil, err
		}
		return &HelloAck{Handshake: handshake}, nil
	case TypeLeaseOpen:
		if err := requireEmpty(TypeLeaseOpen, frame.Body); err != nil {
			return nil, err
		}
		return &LeaseOpen{}, nil
	case TypeLeaseReady:
		if err := requireEmpty(TypeLeaseReady, frame.Body); err != nil {
			return nil, err
		}
		return &LeaseReady{}, nil
	case TypeLeaseClose:
		if err := requireEmpty(TypeLeaseClose, frame.Body); err != nil {
			return nil, err
		}
		return &LeaseClose{}, nil
	case TypeExec:
		request, err := parseExec(frame.Body)
		if err != nil {
			return nil, err
		}
		return &Exec{Request: request}, nil
	case TypeResult:
		response, err := parseResult(frame.Body)
		if err != nil {
			return nil, err
		}
		return &Result{Response: response}, nil
	case TypeFault:
		if len(frame.Body) != FaultBodySize {
			return nil, invalidPayloadf("FAULT body length %d, want %d", len(frame.Body), FaultBodySize)
		}
		if !allZero(frame.Body[2:]) {
			return nil, invalidPayloadf("FAULT reserved bytes are nonzero")
		}
		code := FaultCode(binary.BigEndian.Uint16(frame.Body[0:2]))
		if !validFaultCode(code) {
			return nil, invalidPayloadf("unknown fault code %d", code)
		}
		return &Fault{Code: code}, nil
	case TypeCancel, TypeDeviceObservation, TypeGeneration:
		return nil, invalidPayloadf("message type 0x%02x is reserved but unsupported by the synchronous subset", frame.Header.Type)
	default:
		return nil, invalidPayloadf("unknown message type 0x%02x", frame.Header.Type)
	}
}

func marshalHandshake(handshake Handshake) ([]byte, error) {
	if err := validateHandshake(handshake); err != nil {
		return nil, err
	}
	body := make([]byte, HandshakeBodySize)
	copy(body[0:32], handshake.BuildID[:])
	copy(body[32:64], handshake.SchemaHash[:])
	copy(body[64:96], handshake.PolicyHash[:])
	copy(body[96:128], handshake.ValidatorHash[:])
	copy(body[128:160], handshake.DriveIdentityHash[:])
	binary.BigEndian.PutUint64(body[160:168], handshake.PolicyRevision)
	binary.BigEndian.PutUint32(body[168:172], handshake.MaximumFrameSize)
	binary.BigEndian.PutUint32(body[172:176], handshake.MaximumDataInBytes)
	return body, nil
}

func parseHandshake(body []byte) (Handshake, error) {
	if len(body) != HandshakeBodySize {
		return Handshake{}, invalidPayloadf("handshake body length %d, want %d", len(body), HandshakeBodySize)
	}
	var handshake Handshake
	copy(handshake.BuildID[:], body[0:32])
	copy(handshake.SchemaHash[:], body[32:64])
	copy(handshake.PolicyHash[:], body[64:96])
	copy(handshake.ValidatorHash[:], body[96:128])
	copy(handshake.DriveIdentityHash[:], body[128:160])
	handshake.PolicyRevision = binary.BigEndian.Uint64(body[160:168])
	handshake.MaximumFrameSize = binary.BigEndian.Uint32(body[168:172])
	handshake.MaximumDataInBytes = binary.BigEndian.Uint32(body[172:176])
	if err := validateHandshake(handshake); err != nil {
		return Handshake{}, err
	}
	return handshake, nil
}

func validateHandshake(handshake Handshake) error {
	if allZero(handshake.BuildID[:]) || allZero(handshake.SchemaHash[:]) ||
		allZero(handshake.PolicyHash[:]) || allZero(handshake.ValidatorHash[:]) ||
		allZero(handshake.DriveIdentityHash[:]) {
		return invalidPayloadf("handshake IDs and hashes must be nonzero")
	}
	if handshake.PolicyRevision == 0 {
		return invalidPayloadf("policy revision must be nonzero")
	}
	if handshake.MaximumFrameSize != MaxFrameSize {
		return invalidPayloadf("maximum frame size %d, want %d", handshake.MaximumFrameSize, MaxFrameSize)
	}
	if handshake.MaximumDataInBytes < 2048 || handshake.MaximumDataInBytes > MaxDataInSize || handshake.MaximumDataInBytes%2048 != 0 {
		return invalidPayloadf("maximum data-in %d is not a bounded whole-sector size", handshake.MaximumDataInBytes)
	}
	return nil
}

func compatibleHandshake(offered, accepted Handshake) bool {
	return offered.SchemaHash == accepted.SchemaHash &&
		offered.PolicyHash == accepted.PolicyHash &&
		offered.ValidatorHash == accepted.ValidatorHash &&
		offered.DriveIdentityHash == accepted.DriveIdentityHash &&
		offered.PolicyRevision == accepted.PolicyRevision &&
		offered.MaximumFrameSize == accepted.MaximumFrameSize &&
		offered.MaximumDataInBytes == accepted.MaximumDataInBytes
}

func marshalExec(request protocol.Exec) ([]byte, error) {
	if err := protocol.ValidateExecBody(&request); err != nil {
		return nil, invalidPayloadf("canonical EXEC: %v", err)
	}
	body := make([]byte, ExecBodySize)
	body[0] = byte(len(request.CDB))
	body[1] = byte(request.Direction)
	binary.BigEndian.PutUint32(body[4:8], request.TimeoutMS)
	binary.BigEndian.PutUint32(body[8:12], request.TransferLength)
	binary.BigEndian.PutUint64(body[16:24], request.ClientReadEpoch)
	copy(body[24:40], request.CDB)
	return body, nil
}

func parseExec(body []byte) (protocol.Exec, error) {
	if len(body) != ExecBodySize {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC body length %d, want %d", len(body), ExecBodySize)
	}
	if body[2] != 0 || body[3] != 0 {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC flags must be zero")
	}
	if binary.BigEndian.Uint32(body[12:16]) != 0 {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC reserved field must be zero")
	}
	cdbLength := int(body[0])
	if cdbLength != 6 && cdbLength != 10 && cdbLength != 12 && cdbLength != 16 {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC CDB length %d is not valid", cdbLength)
	}
	if !allZero(body[24+cdbLength : 40]) {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC CDB padding must be zero")
	}
	request := protocol.Exec{
		Direction:       protocol.DataDirection(body[1]),
		TimeoutMS:       binary.BigEndian.Uint32(body[4:8]),
		TransferLength:  binary.BigEndian.Uint32(body[8:12]),
		ClientReadEpoch: binary.BigEndian.Uint64(body[16:24]),
		CDB:             body[24 : 24+cdbLength],
	}
	if err := protocol.ValidateExecBody(&request); err != nil {
		return protocol.Exec{}, invalidPayloadf("canonical EXEC: %v", err)
	}
	request.CDB = bytes.Clone(request.CDB)
	request.CDB = request.CDB[:len(request.CDB):len(request.CDB)]
	return request, nil
}

func marshalResult(response protocol.Result) ([]byte, error) {
	if err := protocol.ValidateResultBody(&response); err != nil {
		return nil, invalidPayloadf("canonical RESULT: %v", err)
	}
	body := make([]byte, ResultPrefixSize+len(response.Sense)+len(response.Data))
	body[0] = byte(response.Outcome)
	body[1] = response.SCSIStatus
	body[2] = response.MaskedStatus
	body[3] = response.MessageStatus
	binary.BigEndian.PutUint16(body[4:6], uint16(len(response.Sense)))
	binary.BigEndian.PutUint16(body[6:8], response.HostStatus)
	binary.BigEndian.PutUint16(body[8:10], response.DriverStatus)
	binary.BigEndian.PutUint16(body[10:12], uint16(response.PolicyCode))
	binary.BigEndian.PutUint32(body[12:16], uint32(response.Residual))
	binary.BigEndian.PutUint32(body[16:20], response.DurationMS)
	binary.BigEndian.PutUint32(body[20:24], response.SGInfo)
	binary.BigEndian.PutUint32(body[24:28], response.RequestedTransferLength)
	binary.BigEndian.PutUint32(body[28:32], uint32(len(response.Data)))
	binary.BigEndian.PutUint64(body[32:40], response.ClientReadEpoch)
	binary.BigEndian.PutUint16(body[40:42], uint16(response.TransportCode))
	binary.BigEndian.PutUint32(body[44:48], response.OSErrno)
	binary.BigEndian.PutUint32(body[48:52], response.SGTimeoutMS)
	copy(body[ResultPrefixSize:], response.Sense)
	copy(body[ResultPrefixSize+len(response.Sense):], response.Data)
	return body, nil
}

func parseResult(body []byte) (protocol.Result, error) {
	if len(body) < ResultPrefixSize {
		return protocol.Result{}, invalidPayloadf("canonical RESULT body length %d is shorter than prefix", len(body))
	}
	if len(body) > MaxResultBodySize {
		return protocol.Result{}, invalidPayloadf("canonical RESULT body length %d exceeds maximum", len(body))
	}
	if binary.BigEndian.Uint16(body[42:44]) != 0 || binary.BigEndian.Uint32(body[52:56]) != 0 {
		return protocol.Result{}, invalidPayloadf("canonical RESULT reserved fields must be zero")
	}
	senseLength := uint64(binary.BigEndian.Uint16(body[4:6]))
	dataLength := uint64(binary.BigEndian.Uint32(body[28:32]))
	if senseLength > MaxSenseSize || dataLength > MaxDataInSize {
		return protocol.Result{}, invalidPayloadf("canonical RESULT variable data exceeds bounds")
	}
	wantLength := uint64(ResultPrefixSize) + senseLength + dataLength
	if wantLength != uint64(len(body)) {
		return protocol.Result{}, invalidPayloadf("canonical RESULT declares body length %d, actual %d", wantLength, len(body))
	}
	senseEnd := ResultPrefixSize + int(senseLength)
	response := protocol.Result{
		Outcome:                 protocol.Outcome(body[0]),
		SCSIStatus:              body[1],
		MaskedStatus:            body[2],
		MessageStatus:           body[3],
		HostStatus:              binary.BigEndian.Uint16(body[6:8]),
		DriverStatus:            binary.BigEndian.Uint16(body[8:10]),
		PolicyCode:              protocol.PolicyCode(binary.BigEndian.Uint16(body[10:12])),
		Residual:                int32(binary.BigEndian.Uint32(body[12:16])),
		DurationMS:              binary.BigEndian.Uint32(body[16:20]),
		SGInfo:                  binary.BigEndian.Uint32(body[20:24]),
		RequestedTransferLength: binary.BigEndian.Uint32(body[24:28]),
		ClientReadEpoch:         binary.BigEndian.Uint64(body[32:40]),
		TransportCode:           protocol.TransportCode(binary.BigEndian.Uint16(body[40:42])),
		OSErrno:                 binary.BigEndian.Uint32(body[44:48]),
		SGTimeoutMS:             binary.BigEndian.Uint32(body[48:52]),
		Sense:                   body[ResultPrefixSize:senseEnd],
		Data:                    body[senseEnd:],
	}
	if err := protocol.ValidateResultBody(&response); err != nil {
		return protocol.Result{}, invalidPayloadf("canonical RESULT: %v", err)
	}
	if senseLength != 0 || dataLength != 0 {
		storage := bytes.Clone(body[ResultPrefixSize:])
		storage = storage[:len(storage):len(storage)]
		senseBytes := int(senseLength)
		if senseLength != 0 {
			response.Sense = storage[:senseBytes:senseBytes]
		} else {
			response.Sense = nil
		}
		if dataLength != 0 {
			response.Data = storage[senseBytes:len(storage):len(storage)]
		} else {
			response.Data = nil
		}
	} else {
		response.Sense = nil
		response.Data = nil
	}
	return response, nil
}

func requireEmpty(messageType MessageType, body []byte) error {
	if len(body) != 0 {
		return invalidPayloadf("message type 0x%02x body length %d, want 0", messageType, len(body))
	}
	return nil
}

func validFaultCode(code FaultCode) bool {
	return code >= FaultIncompatible && code <= FaultBrokerShutdown
}

func allZero(data []byte) bool {
	for _, value := range data {
		if value != 0 {
			return false
		}
	}
	return true
}

func invalidPayloadf(format string, arguments ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidPayload, fmt.Sprintf(format, arguments...))
}
