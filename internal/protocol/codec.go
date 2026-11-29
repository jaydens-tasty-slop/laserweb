package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"
)

var bigEndian = binary.BigEndian

func invalidf(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidFrame, fmt.Sprintf(format, args...))
}

// MarshalBinary returns the canonical v1 encoding of f.
func (f Frame) MarshalBinary() ([]byte, error) {
	typ := f.Type()
	if typ == 0 {
		return nil, invalidf("nil or unknown body type")
	}
	if err := validateHeader(typ, f.Header); err != nil {
		return nil, err
	}

	body, err := marshalBody(f.Body)
	if err != nil {
		return nil, err
	}
	if len(body) > MaxResultBodySize {
		return nil, invalidf("body length %d exceeds maximum", len(body))
	}

	frame := make([]byte, HeaderSize+len(body))
	copy(frame[0:4], Magic)
	frame[4] = byte(typ)
	bigEndian.PutUint16(frame[6:8], HeaderSize)
	bigEndian.PutUint32(frame[8:12], uint32(len(body)))
	bigEndian.PutUint64(frame[16:24], f.Header.MessageID)
	bigEndian.PutUint64(frame[24:32], f.Header.SessionEpoch)
	copy(frame[32:48], f.Header.MediaGeneration[:])
	copy(frame[HeaderSize:], body)
	return frame, nil
}

// ParseFrame parses one complete WebSocket application message. It rejects
// non-canonical reserved fields, truncation, trailing bytes, and all
// message-local invariant violations.
func ParseFrame(data []byte) (Frame, error) {
	if len(data) < HeaderSize {
		return Frame{}, invalidf("frame length %d is shorter than header", len(data))
	}
	if len(data) > MaxFrameSize {
		return Frame{}, invalidf("frame length %d exceeds maximum", len(data))
	}
	if string(data[0:4]) != Magic {
		return Frame{}, invalidf("bad magic")
	}
	typ := MessageType(data[4])
	if !knownMessageType(typ) {
		return Frame{}, invalidf("unknown message type 0x%02x", uint8(typ))
	}
	if data[5] != 0 {
		return Frame{}, invalidf("flags must be zero")
	}
	if got := bigEndian.Uint16(data[6:8]); got != HeaderSize {
		return Frame{}, invalidf("header length %d, want %d", got, HeaderSize)
	}
	bodyLen := bigEndian.Uint32(data[8:12])
	if bodyLen > MaxResultBodySize {
		return Frame{}, invalidf("body length %d exceeds maximum", bodyLen)
	}
	if bigEndian.Uint32(data[12:16]) != 0 {
		return Frame{}, invalidf("header reserved field must be zero")
	}
	wantLen := uint64(HeaderSize) + uint64(bodyLen)
	if wantLen != uint64(len(data)) {
		return Frame{}, invalidf("declared frame length %d, actual %d", wantLen, len(data))
	}

	var generation Generation
	copy(generation[:], data[32:48])
	header := Header{
		MessageID:       bigEndian.Uint64(data[16:24]),
		SessionEpoch:    bigEndian.Uint64(data[24:32]),
		MediaGeneration: generation,
	}
	if err := validateHeader(typ, header); err != nil {
		return Frame{}, err
	}
	body, err := parseBody(typ, data[HeaderSize:])
	if err != nil {
		return Frame{}, err
	}
	return Frame{Header: header, Body: body}, nil
}

func knownMessageType(t MessageType) bool {
	switch t {
	case TypeHello, TypeExec, TypeCancel, TypeReady, TypeResult, TypeEvent:
		return true
	default:
		return false
	}
}

func validateHeader(t MessageType, h Header) error {
	switch t {
	case TypeHello:
		if h.MessageID != 0 || h.SessionEpoch != 0 || !h.MediaGeneration.IsZero() {
			return invalidf("HELLO header IDs and generation must be zero")
		}
	case TypeReady:
		if h.MessageID != 0 || h.MediaGeneration.IsZero() {
			return invalidf("READY message ID must be zero and generation nonzero")
		}
		if h.SessionEpoch == 0 {
			return invalidf("READY session epoch must be nonzero")
		}
	case TypeExec, TypeCancel, TypeResult:
		if h.MessageID == 0 || h.SessionEpoch == 0 || h.MediaGeneration.IsZero() {
			return invalidf("%s IDs and generation must be nonzero", t)
		}
	case TypeEvent:
		if h.MessageID == 0 || h.SessionEpoch == 0 {
			return invalidf("EVENT message ID and session epoch must be nonzero")
		}
	default:
		return invalidf("unknown message type 0x%02x", uint8(t))
	}
	return nil
}

func marshalBody(body Body) ([]byte, error) {
	switch b := body.(type) {
	case *Hello:
		if b == nil {
			return nil, invalidf("nil HELLO body")
		}
		if allZero(b.Ticket[:]) {
			return nil, invalidf("HELLO ticket must be nonzero")
		}
		out := make([]byte, HelloBodySize)
		copy(out, b.Ticket[:])
		return out, nil
	case *Ready:
		if b == nil {
			return nil, invalidf("nil READY body")
		}
		if err := validateReady(b); err != nil {
			return nil, err
		}
		out := make([]byte, ReadyBodySize)
		out[0] = b.MaxCDBLength
		out[1] = b.MaxSenseLength
		bigEndian.PutUint16(out[2:4], b.MaxOutstanding)
		bigEndian.PutUint32(out[4:8], b.MaxDataInBytes)
		bigEndian.PutUint32(out[8:12], b.MaxAggregateBytes)
		bigEndian.PutUint32(out[12:16], b.MinTimeoutMS)
		bigEndian.PutUint32(out[16:20], b.MaxTimeoutMS)
		bigEndian.PutUint16(out[20:22], uint16(b.PolicyProfile))
		bigEndian.PutUint16(out[22:24], uint16(b.FeatureFlags))
		bigEndian.PutUint64(out[24:32], b.PolicyRevision)
		return out, nil
	case *Exec:
		if b == nil {
			return nil, invalidf("nil EXEC body")
		}
		if err := validateExec(b); err != nil {
			return nil, err
		}
		out := make([]byte, ExecBodySize)
		out[0] = byte(len(b.CDB))
		out[1] = byte(b.Direction)
		bigEndian.PutUint32(out[4:8], b.TimeoutMS)
		bigEndian.PutUint32(out[8:12], b.TransferLength)
		bigEndian.PutUint64(out[16:24], b.ClientReadEpoch)
		copy(out[24:40], b.CDB)
		return out, nil
	case *Cancel:
		if b == nil {
			return nil, invalidf("nil CANCEL body")
		}
		if err := validateCancel(b); err != nil {
			return nil, err
		}
		out := make([]byte, CancelBodySize)
		bigEndian.PutUint64(out[0:8], b.TargetMessageID)
		bigEndian.PutUint64(out[8:16], b.ClientReadEpoch)
		return out, nil
	case *Result:
		if b == nil {
			return nil, invalidf("nil RESULT body")
		}
		if err := validateResult(b); err != nil {
			return nil, err
		}
		out := make([]byte, ResultPrefixSize+len(b.Sense)+len(b.Data))
		out[0] = byte(b.Outcome)
		out[1] = b.SCSIStatus
		out[2] = b.MaskedStatus
		out[3] = b.MessageStatus
		bigEndian.PutUint16(out[4:6], uint16(len(b.Sense)))
		bigEndian.PutUint16(out[6:8], b.HostStatus)
		bigEndian.PutUint16(out[8:10], b.DriverStatus)
		bigEndian.PutUint16(out[10:12], uint16(b.PolicyCode))
		bigEndian.PutUint32(out[12:16], uint32(b.Residual))
		bigEndian.PutUint32(out[16:20], b.DurationMS)
		bigEndian.PutUint32(out[20:24], b.SGInfo)
		bigEndian.PutUint32(out[24:28], b.RequestedTransferLength)
		bigEndian.PutUint32(out[28:32], uint32(len(b.Data)))
		bigEndian.PutUint64(out[32:40], b.ClientReadEpoch)
		bigEndian.PutUint16(out[40:42], uint16(b.TransportCode))
		bigEndian.PutUint32(out[44:48], b.OSErrno)
		bigEndian.PutUint32(out[48:52], b.SGTimeoutMS)
		copy(out[56:], b.Sense)
		copy(out[56+len(b.Sense):], b.Data)
		return out, nil
	case *Event:
		if b == nil {
			return nil, invalidf("nil EVENT body")
		}
		if err := validateEvent(b); err != nil {
			return nil, err
		}
		out := make([]byte, EventBodySize)
		bigEndian.PutUint16(out[0:2], uint16(b.Code))
		bigEndian.PutUint16(out[2:4], uint16(b.Reason))
		bigEndian.PutUint64(out[8:16], b.ObservedUnixMS)
		return out, nil
	default:
		return nil, invalidf("nil or unknown body type")
	}
}

func parseBody(t MessageType, body []byte) (Body, error) {
	switch t {
	case TypeHello:
		if err := requireBodySize(t, body, HelloBodySize); err != nil {
			return nil, err
		}
		b := &Hello{}
		copy(b.Ticket[:], body)
		if allZero(b.Ticket[:]) {
			return nil, invalidf("HELLO ticket must be nonzero")
		}
		return b, nil
	case TypeReady:
		if err := requireBodySize(t, body, ReadyBodySize); err != nil {
			return nil, err
		}
		b := &Ready{
			MaxCDBLength:      body[0],
			MaxSenseLength:    body[1],
			MaxOutstanding:    bigEndian.Uint16(body[2:4]),
			MaxDataInBytes:    bigEndian.Uint32(body[4:8]),
			MaxAggregateBytes: bigEndian.Uint32(body[8:12]),
			MinTimeoutMS:      bigEndian.Uint32(body[12:16]),
			MaxTimeoutMS:      bigEndian.Uint32(body[16:20]),
			PolicyProfile:     PolicyProfile(bigEndian.Uint16(body[20:22])),
			FeatureFlags:      FeatureFlags(bigEndian.Uint16(body[22:24])),
			PolicyRevision:    bigEndian.Uint64(body[24:32]),
		}
		if err := validateReady(b); err != nil {
			return nil, err
		}
		return b, nil
	case TypeExec:
		if err := requireBodySize(t, body, ExecBodySize); err != nil {
			return nil, err
		}
		if body[2] != 0 || body[3] != 0 {
			return nil, invalidf("EXEC flags must be zero")
		}
		if bigEndian.Uint32(body[12:16]) != 0 {
			return nil, invalidf("EXEC reserved field must be zero")
		}
		cdbLen := int(body[0])
		if !validCDBLength(cdbLen) {
			return nil, invalidf("EXEC CDB length %d is not valid", cdbLen)
		}
		if !allZero(body[24+cdbLen : 40]) {
			return nil, invalidf("EXEC CDB padding must be zero")
		}
		b := &Exec{
			Direction:       DataDirection(body[1]),
			TimeoutMS:       bigEndian.Uint32(body[4:8]),
			TransferLength:  bigEndian.Uint32(body[8:12]),
			ClientReadEpoch: bigEndian.Uint64(body[16:24]),
			CDB:             append([]byte(nil), body[24:24+cdbLen]...),
		}
		if err := validateExec(b); err != nil {
			return nil, err
		}
		return b, nil
	case TypeCancel:
		if err := requireBodySize(t, body, CancelBodySize); err != nil {
			return nil, err
		}
		b := &Cancel{
			TargetMessageID: bigEndian.Uint64(body[0:8]),
			ClientReadEpoch: bigEndian.Uint64(body[8:16]),
		}
		if err := validateCancel(b); err != nil {
			return nil, err
		}
		return b, nil
	case TypeResult:
		if len(body) < ResultPrefixSize {
			return nil, invalidf("RESULT body length %d is shorter than prefix", len(body))
		}
		if len(body) > MaxResultBodySize {
			return nil, invalidf("RESULT body length %d exceeds maximum", len(body))
		}
		if bigEndian.Uint16(body[42:44]) != 0 || bigEndian.Uint32(body[52:56]) != 0 {
			return nil, invalidf("RESULT reserved fields must be zero")
		}
		senseLen := uint64(bigEndian.Uint16(body[4:6]))
		dataLen := uint64(bigEndian.Uint32(body[28:32]))
		if senseLen > MaxSenseLength || dataLen > MaxDataInBytes {
			return nil, invalidf("RESULT variable data exceeds bounds")
		}
		want := uint64(ResultPrefixSize) + senseLen + dataLen
		if want != uint64(len(body)) {
			return nil, invalidf("RESULT declares body length %d, actual %d", want, len(body))
		}
		senseEnd := ResultPrefixSize + int(senseLen)
		b := &Result{
			Outcome:                 Outcome(body[0]),
			SCSIStatus:              body[1],
			MaskedStatus:            body[2],
			MessageStatus:           body[3],
			HostStatus:              bigEndian.Uint16(body[6:8]),
			DriverStatus:            bigEndian.Uint16(body[8:10]),
			PolicyCode:              PolicyCode(bigEndian.Uint16(body[10:12])),
			Residual:                int32(bigEndian.Uint32(body[12:16])),
			DurationMS:              bigEndian.Uint32(body[16:20]),
			SGInfo:                  bigEndian.Uint32(body[20:24]),
			RequestedTransferLength: bigEndian.Uint32(body[24:28]),
			ClientReadEpoch:         bigEndian.Uint64(body[32:40]),
			TransportCode:           TransportCode(bigEndian.Uint16(body[40:42])),
			OSErrno:                 bigEndian.Uint32(body[44:48]),
			SGTimeoutMS:             bigEndian.Uint32(body[48:52]),
			Sense:                   append([]byte(nil), body[ResultPrefixSize:senseEnd]...),
			Data:                    append([]byte(nil), body[senseEnd:]...),
		}
		if err := validateResult(b); err != nil {
			return nil, err
		}
		return b, nil
	case TypeEvent:
		if err := requireBodySize(t, body, EventBodySize); err != nil {
			return nil, err
		}
		if bigEndian.Uint32(body[4:8]) != 0 || bigEndian.Uint64(body[16:24]) != 0 {
			return nil, invalidf("EVENT reserved fields must be zero")
		}
		b := &Event{
			Code:           EventCode(bigEndian.Uint16(body[0:2])),
			Reason:         EventReason(bigEndian.Uint16(body[2:4])),
			ObservedUnixMS: bigEndian.Uint64(body[8:16]),
		}
		if err := validateEvent(b); err != nil {
			return nil, err
		}
		return b, nil
	default:
		return nil, invalidf("unknown message type 0x%02x", uint8(t))
	}
}

func requireBodySize(t MessageType, body []byte, want int) error {
	if len(body) != want {
		return invalidf("%s body length %d, want %d", t, len(body), want)
	}
	return nil
}

func validateReady(b *Ready) error {
	if b.MaxCDBLength != MaxCDBLength || b.MaxSenseLength != MaxSenseLength || b.MaxOutstanding != 1 {
		return invalidf("READY fixed limits are not canonical")
	}
	if b.MaxDataInBytes == 0 || b.MaxDataInBytes > MaxDataInBytes {
		return invalidf("READY maximum data-in %d is out of range", b.MaxDataInBytes)
	}
	if b.MaxAggregateBytes != b.MaxDataInBytes {
		return invalidf("READY aggregate limit must equal data-in limit")
	}
	if b.MinTimeoutMS != MinTimeoutMS {
		return invalidf("READY minimum timeout %d, want %d", b.MinTimeoutMS, MinTimeoutMS)
	}
	if b.FeatureFlags&^knownFeatureFlags != 0 {
		return invalidf("READY has unknown feature flags 0x%x", uint16(b.FeatureFlags))
	}
	switch b.PolicyProfile {
	case ProfilePlaybackReadOnly:
		if b.FeatureFlags != 0 || b.MaxTimeoutMS != MaxReadTimeoutMS {
			return invalidf("READY read-only profile has inconsistent features or timeout")
		}
	case ProfileHomeControl:
		if b.FeatureFlags != FeatureTrayControl || b.MaxTimeoutMS != MaxControlTimeoutMS {
			return invalidf("READY home-control profile has inconsistent features or timeout")
		}
	default:
		return invalidf("READY policy profile %d is unknown", b.PolicyProfile)
	}
	return nil
}

func validateExec(b *Exec) error {
	if !validCDBLength(len(b.CDB)) {
		return invalidf("EXEC CDB length %d is not valid", len(b.CDB))
	}
	if b.Direction != DirectionNone && b.Direction != DirectionFromDevice {
		return invalidf("EXEC direction %d is unknown", b.Direction)
	}
	if b.TimeoutMS < MinTimeoutMS || b.TimeoutMS > MaxControlTimeoutMS {
		return invalidf("EXEC timeout %d is out of v1 range", b.TimeoutMS)
	}
	if b.TransferLength > MaxDataInBytes {
		return invalidf("EXEC transfer length %d exceeds maximum", b.TransferLength)
	}
	if (b.Direction == DirectionNone) != (b.TransferLength == 0) {
		return invalidf("EXEC direction and transfer length disagree")
	}
	if b.ClientReadEpoch == 0 {
		return invalidf("EXEC client read epoch must be nonzero")
	}
	return nil
}

// ValidateExecBody applies the v1 wire-local EXEC invariants. It does not
// apply CDB policy, session limits, or connection-state validation.
func ValidateExecBody(b *Exec) error {
	if b == nil {
		return invalidf("nil EXEC body")
	}
	return validateExec(b)
}

func validCDBLength(n int) bool {
	return n == 6 || n == 10 || n == 12 || n == 16
}

func validateCancel(b *Cancel) error {
	if b.TargetMessageID == 0 || b.ClientReadEpoch == 0 {
		return invalidf("CANCEL target ID and client read epoch must be nonzero")
	}
	return nil
}

func validateResult(b *Result) error {
	if b.Outcome > OutcomeInternalFailed {
		return invalidf("RESULT outcome %d is unknown", b.Outcome)
	}
	if b.PolicyCode > maxPolicyCode {
		return invalidf("RESULT policy code %d is unknown", b.PolicyCode)
	}
	if b.TransportCode > maxTransportCode {
		return invalidf("RESULT transport code %d is unknown", b.TransportCode)
	}
	if b.ClientReadEpoch == 0 {
		return invalidf("RESULT client read epoch must be nonzero")
	}
	if b.RequestedTransferLength > MaxDataInBytes || len(b.Data) > MaxDataInBytes || len(b.Sense) > MaxSenseLength {
		return invalidf("RESULT transfer, data, or sense exceeds v1 bounds")
	}
	if uint32(len(b.Data)) > b.RequestedTransferLength {
		return invalidf("RESULT data exceeds requested transfer length")
	}

	if b.Outcome == OutcomePolicyRejected {
		if b.PolicyCode == PolicyNone {
			return invalidf("policy-rejected RESULT requires a policy code")
		}
	} else if b.PolicyCode != PolicyNone {
		return invalidf("only policy-rejected RESULT may carry a policy code")
	}
	if b.Outcome != OutcomeTransportFailed && (b.TransportCode != TransportNone || b.OSErrno != 0) {
		return invalidf("only transport-failed RESULT may carry transport code or errno")
	}

	if b.Outcome != OutcomeIOCTLCompleted {
		if b.SCSIStatus != 0 || b.MaskedStatus != 0 || b.MessageStatus != 0 ||
			b.HostStatus != 0 || b.DriverStatus != 0 || b.Residual != 0 ||
			b.SGInfo != 0 || len(b.Sense) != 0 || len(b.Data) != 0 {
			return invalidf("non-completed RESULT carries SCSI completion data")
		}
		if b.Outcome != OutcomeTransportFailed && b.SGTimeoutMS != 0 {
			return invalidf("RESULT without an ioctl attempt carries an SG timeout")
		}
		if b.Outcome == OutcomeTransportFailed && b.SGTimeoutMS != 0 &&
			(b.SGTimeoutMS < MinTimeoutMS || b.SGTimeoutMS > MaxControlTimeoutMS) {
			return invalidf("transport-failed RESULT SG timeout is out of range")
		}
		return nil
	}

	if b.TransportCode != TransportNone || b.OSErrno != 0 {
		return invalidf("completed RESULT carries transport failure fields")
	}
	if b.SGTimeoutMS < MinTimeoutMS || b.SGTimeoutMS > MaxControlTimeoutMS {
		return invalidf("completed RESULT SG timeout is out of range")
	}
	clean := b.SCSIStatus == 0 && b.MaskedStatus == 0 && b.MessageStatus == 0 &&
		b.HostStatus == 0 && b.DriverStatus == 0 && b.SGInfo&1 == 0
	validResidual := b.Residual >= 0 && uint32(b.Residual) <= b.RequestedTransferLength
	if !clean || !validResidual {
		if len(b.Data) != 0 {
			return invalidf("abnormal completed RESULT must not carry data")
		}
		return nil
	}
	wantData := b.RequestedTransferLength - uint32(b.Residual)
	// A READ(10) short transfer is deliberately suppressed in full because the
	// wire body does not carry command kind and no partial logical block may be
	// exposed as a successful read. Inquiry-style replies carry their clean
	// initialized prefix. The client correlates this result with its EXEC.
	if uint32(len(b.Data)) != wantData && !(b.Residual > 0 && len(b.Data) == 0) {
		return invalidf("clean completed RESULT data length %d, want %d", len(b.Data), wantData)
	}
	return nil
}

// ValidateResultBody applies the v1 wire-local RESULT invariants. Stateful
// request correlation and command-specific completion rules remain separate.
func ValidateResultBody(b *Result) error {
	if b == nil {
		return invalidf("nil RESULT body")
	}
	return validateResult(b)
}

func validateEvent(b *Event) error {
	if b.Code < EventMediaChanged || b.Code > maxEventCode {
		return invalidf("EVENT code %d is unknown", b.Code)
	}
	if b.Reason > maxEventReason {
		return invalidf("EVENT reason %d is unknown", b.Reason)
	}
	// The design enumerates reasons but intentionally leaves the semantic
	// event/reason pairing to the stateful session layer.
	return nil
}

func allZero(b []byte) bool {
	for _, v := range b {
		if v != 0 {
			return false
		}
	}
	return true
}

// IsInvalidFrame reports whether err describes malformed protocol input.
func IsInvalidFrame(err error) bool { return errors.Is(err, ErrInvalidFrame) }
