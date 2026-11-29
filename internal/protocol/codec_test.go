package protocol

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

const (
	testSessionEpoch = uint64(0x0102030405060708)
	testMessageID    = uint64(0x1112131415161718)
	testReadEpoch    = uint64(0x2122232425262728)
)

var testGeneration = Generation{
	0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
	0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
}

func TestGoldenFrames(t *testing.T) {
	t.Parallel()
	want := map[string]Frame{
		"hello": {
			Body: &Hello{Ticket: sequenceTicket()},
		},
		"ready": {
			Header: validHeader(0),
			Body:   validReady(),
		},
		"exec": {
			Header: validHeader(testMessageID),
			Body: &Exec{
				Direction:       DirectionFromDevice,
				TimeoutMS:       MaxReadTimeoutMS,
				TransferLength:  8192,
				ClientReadEpoch: testReadEpoch,
				CDB:             []byte{0x28, 0, 0, 0, 0x12, 0x34, 0, 0, 4, 0},
			},
		},
		"cancel": {
			Header: validHeader(testMessageID + 1),
			Body: &Cancel{
				TargetMessageID: testMessageID,
				ClientReadEpoch: testReadEpoch,
			},
		},
		"result": {
			Header: validHeader(testMessageID),
			Body: &Result{
				Outcome:                 OutcomeIOCTLCompleted,
				DurationMS:              42,
				RequestedTransferLength: 4,
				ClientReadEpoch:         testReadEpoch,
				SGTimeoutMS:             MaxReadTimeoutMS,
				Sense:                   []byte{0x70, 0, 0},
				Data:                    []byte{0xde, 0xad, 0xbe, 0xef},
			},
		},
		"event": {
			Header: Header{MessageID: 1, SessionEpoch: testSessionEpoch},
			Body: &Event{
				Code:           EventDriveRemoved,
				Reason:         ReasonUdevOrPresenceChange,
				ObservedUnixMS: 0x0000018f3e4f5a6b,
			},
		},
	}

	for name, encoded := range readGoldenFrames(t) {
		name, encoded := name, encoded
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			frame, err := ParseFrame(encoded)
			if err != nil {
				t.Fatalf("ParseFrame: %v", err)
			}
			if !reflect.DeepEqual(frame, want[name]) {
				t.Fatalf("parsed frame\n got: %#v\nwant: %#v", frame, want[name])
			}
			got, err := want[name].MarshalBinary()
			if err != nil {
				t.Fatalf("MarshalBinary: %v", err)
			}
			if !bytes.Equal(got, encoded) {
				t.Fatalf("golden mismatch\n got: %x\nwant: %x", got, encoded)
			}
		})
	}
}

func TestRoundTripBoundaries(t *testing.T) {
	t.Parallel()
	maxData := bytes.Repeat([]byte{0xa5}, MaxDataInBytes)
	maxSense := bytes.Repeat([]byte{0x5a}, MaxSenseLength)
	cases := []Frame{
		{
			Header: validHeader(0),
			Body: &Ready{
				MaxCDBLength:      MaxCDBLength,
				MaxSenseLength:    MaxSenseLength,
				MaxOutstanding:    1,
				MaxDataInBytes:    MaxDataInBytes,
				MaxAggregateBytes: MaxDataInBytes,
				MinTimeoutMS:      MinTimeoutMS,
				MaxTimeoutMS:      MaxControlTimeoutMS,
				PolicyProfile:     ProfileHomeControl,
				FeatureFlags:      FeatureTrayControl,
				PolicyRevision:    ^uint64(0),
			},
		},
		{
			Header: validHeader(1),
			Body: &Exec{
				Direction:       DirectionNone,
				TimeoutMS:       MinTimeoutMS,
				ClientReadEpoch: 1,
				CDB:             []byte{0, 0, 0, 0, 0, 0},
			},
		},
		{
			Header: validHeader(2),
			Body: &Result{
				Outcome:                 OutcomeIOCTLCompleted,
				RequestedTransferLength: MaxDataInBytes,
				ClientReadEpoch:         1,
				SGTimeoutMS:             MaxControlTimeoutMS,
				Sense:                   maxSense,
				Data:                    maxData,
			},
		},
		{
			Header: validHeader(3),
			Body: &Result{
				Outcome:                 OutcomeIOCTLCompleted,
				SCSIStatus:              2,
				Residual:                -1,
				RequestedTransferLength: 16,
				ClientReadEpoch:         1,
				SGTimeoutMS:             MinTimeoutMS,
				Sense:                   []byte{0x70},
			},
		},
		{
			Header: Header{MessageID: 1, SessionEpoch: 1},
			Body:   &Event{Code: EventDriveUnresponsive, Reason: maxEventReason, ObservedUnixMS: ^uint64(0)},
		},
	}

	for i, tc := range cases {
		encoded, err := tc.MarshalBinary()
		if err != nil {
			t.Fatalf("case %d MarshalBinary: %v", i, err)
		}
		got, err := ParseFrame(encoded)
		if err != nil {
			t.Fatalf("case %d ParseFrame: %v", i, err)
		}
		if !reflect.DeepEqual(got, tc) {
			t.Fatalf("case %d round trip mismatch", i)
		}
	}
	if got := len(mustMarshal(t, cases[2])); got != MaxFrameSize {
		t.Fatalf("maximum RESULT frame length = %d, want %d", got, MaxFrameSize)
	}
}

func TestAllCDBLengthsAndOutcomes(t *testing.T) {
	t.Parallel()
	for _, n := range []int{6, 10, 12, 16} {
		frame := Frame{
			Header: validHeader(uint64(n)),
			Body: &Exec{
				Direction:       DirectionFromDevice,
				TimeoutMS:       MinTimeoutMS,
				TransferLength:  1,
				ClientReadEpoch: 1,
				CDB:             bytes.Repeat([]byte{byte(n)}, n),
			},
		}
		if _, err := ParseFrame(mustMarshal(t, frame)); err != nil {
			t.Errorf("CDB length %d: %v", n, err)
		}
	}

	valid := []*Result{
		{Outcome: OutcomeIOCTLCompleted, ClientReadEpoch: 1, SGTimeoutMS: MinTimeoutMS},
		{Outcome: OutcomePolicyRejected, PolicyCode: PolicyOpcodeDenied, ClientReadEpoch: 1},
		{Outcome: OutcomeCancelledBeforeSubmit, ClientReadEpoch: 1},
		{Outcome: OutcomeStaleGeneration, ClientReadEpoch: 1},
		{Outcome: OutcomeTransportFailed, TransportCode: TransportIOCTLFailed, OSErrno: 5, SGTimeoutMS: MinTimeoutMS, ClientReadEpoch: 1},
		{Outcome: OutcomeInternalFailed, ClientReadEpoch: 1},
	}
	for _, body := range valid {
		frame := Frame{Header: validHeader(9), Body: body}
		if _, err := ParseFrame(mustMarshal(t, frame)); err != nil {
			t.Errorf("outcome %d: %v", body.Outcome, err)
		}
	}
}

func TestParseRejectsMalformedHeader(t *testing.T) {
	t.Parallel()
	golden := readGoldenFrames(t)
	hello := golden["hello"]
	exec := golden["exec"]
	ready := golden["ready"]
	event := golden["event"]

	cases := map[string][]byte{
		"short":                 append([]byte(nil), hello[:HeaderSize-1]...),
		"over maximum":          make([]byte, MaxFrameSize+1),
		"bad magic":             mutate(hello, 0, 0),
		"unknown type":          mutate(hello, 4, 0x7f),
		"flags":                 mutate(hello, 5, 1),
		"header length":         mutate(hello, 7, HeaderSize-1),
		"header reserved":       mutate(hello, 15, 1),
		"truncated body":        append([]byte(nil), hello[:len(hello)-1]...),
		"trailing byte":         append(append([]byte(nil), hello...), 0),
		"HELLO message ID":      mutate(hello, 23, 1),
		"HELLO session epoch":   mutate(hello, 31, 1),
		"HELLO generation":      mutate(hello, 47, 1),
		"READY message ID":      mutate(ready, 23, 1),
		"READY session zero":    zeroRange(ready, 24, 32),
		"READY generation zero": zeroRange(ready, 32, 48),
		"EXEC message ID zero":  zeroRange(exec, 16, 24),
		"EXEC session zero":     zeroRange(exec, 24, 32),
		"EXEC generation zero":  zeroRange(exec, 32, 48),
		"EVENT message ID zero": zeroRange(event, 16, 24),
		"EVENT session zero":    zeroRange(event, 24, 32),
	}
	tooLargeBody := append([]byte(nil), hello...)
	bigEndian.PutUint32(tooLargeBody[8:12], MaxResultBodySize+1)
	cases["declared body over maximum"] = tooLargeBody

	for name, data := range cases {
		name, data := name, data
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			expectInvalid(t, func() error { _, err := ParseFrame(data); return err }())
		})
	}
}

func TestParseRejectsMalformedBodies(t *testing.T) {
	t.Parallel()
	cases := map[string][]byte{
		"HELLO size":  rawFrame(TypeHello, make([]byte, HelloBodySize-1), Header{}),
		"HELLO zero":  rawFrame(TypeHello, make([]byte, HelloBodySize), Header{}),
		"READY size":  rawFrame(TypeReady, make([]byte, ReadyBodySize-1), validHeader(0)),
		"EXEC size":   rawFrame(TypeExec, make([]byte, ExecBodySize-1), validHeader(1)),
		"CANCEL size": rawFrame(TypeCancel, make([]byte, CancelBodySize-1), validHeader(1)),
		"RESULT size": rawFrame(TypeResult, make([]byte, ResultPrefixSize-1), validHeader(1)),
		"EVENT size":  rawFrame(TypeEvent, make([]byte, EventBodySize-1), Header{MessageID: 1, SessionEpoch: 1}),
	}

	validExec := append([]byte(nil), readGoldenFrames(t)["exec"]...)
	cases["EXEC flags"] = mutate(validExec, HeaderSize+2, 1)
	cases["EXEC reserved"] = mutate(validExec, HeaderSize+15, 1)
	cases["EXEC CDB length"] = mutate(validExec, HeaderSize, 7)
	cases["EXEC CDB padding"] = mutate(validExec, HeaderSize+39, 1)

	validResult := append([]byte(nil), readGoldenFrames(t)["result"]...)
	cases["RESULT reserved short"] = mutate(validResult, HeaderSize+43, 1)
	cases["RESULT reserved long"] = mutate(validResult, HeaderSize+55, 1)
	senseTooLong := append([]byte(nil), validResult...)
	bigEndian.PutUint16(senseTooLong[HeaderSize+4:HeaderSize+6], MaxSenseLength+1)
	cases["RESULT sense bound"] = senseTooLong
	dataTooLong := append([]byte(nil), validResult...)
	bigEndian.PutUint32(dataTooLong[HeaderSize+28:HeaderSize+32], MaxDataInBytes+1)
	cases["RESULT data bound"] = dataTooLong
	badVariableLength := append([]byte(nil), validResult...)
	bigEndian.PutUint16(badVariableLength[HeaderSize+4:HeaderSize+6], 2)
	cases["RESULT variable length"] = badVariableLength

	validEvent := append([]byte(nil), readGoldenFrames(t)["event"]...)
	cases["EVENT reserved short"] = mutate(validEvent, HeaderSize+7, 1)
	cases["EVENT reserved long"] = mutate(validEvent, HeaderSize+23, 1)

	for name, data := range cases {
		name, data := name, data
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			expectInvalid(t, func() error { _, err := ParseFrame(data); return err }())
		})
	}
}

func TestMarshalRejectsNilBodies(t *testing.T) {
	t.Parallel()
	var hello *Hello
	var ready *Ready
	var exec *Exec
	var cancel *Cancel
	var result *Result
	var event *Event
	cases := []Frame{
		{Body: hello},
		{Header: validHeader(0), Body: ready},
		{Header: validHeader(1), Body: exec},
		{Header: validHeader(1), Body: cancel},
		{Header: validHeader(1), Body: result},
		{Header: Header{MessageID: 1, SessionEpoch: 1}, Body: event},
		{},
		{Body: &fakeBody{}},
	}
	for i, frame := range cases {
		if _, err := frame.MarshalBinary(); !IsInvalidFrame(err) {
			t.Errorf("case %d error = %v", i, err)
		}
	}
}

type fakeBody struct{}

func (*fakeBody) protocolBody() {}

func TestReadyValidation(t *testing.T) {
	t.Parallel()
	cases := map[string]func(*Ready){
		"CDB length":       func(b *Ready) { b.MaxCDBLength-- },
		"sense length":     func(b *Ready) { b.MaxSenseLength-- },
		"outstanding":      func(b *Ready) { b.MaxOutstanding = 2 },
		"zero data":        func(b *Ready) { b.MaxDataInBytes, b.MaxAggregateBytes = 0, 0 },
		"data over max":    func(b *Ready) { b.MaxDataInBytes, b.MaxAggregateBytes = MaxDataInBytes+1, MaxDataInBytes+1 },
		"aggregate":        func(b *Ready) { b.MaxAggregateBytes++ },
		"minimum timeout":  func(b *Ready) { b.MinTimeoutMS-- },
		"unknown feature":  func(b *Ready) { b.FeatureFlags = 2 },
		"readonly feature": func(b *Ready) { b.FeatureFlags = FeatureTrayControl },
		"readonly timeout": func(b *Ready) { b.MaxTimeoutMS-- },
		"home feature": func(b *Ready) {
			b.PolicyProfile = ProfileHomeControl
			b.MaxTimeoutMS = MaxControlTimeoutMS
		},
		"home timeout": func(b *Ready) {
			b.PolicyProfile = ProfileHomeControl
			b.FeatureFlags = FeatureTrayControl
		},
		"unknown profile": func(b *Ready) { b.PolicyProfile = 99 },
	}
	for name, change := range cases {
		name, change := name, change
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			body := validReady()
			change(body)
			expectMarshalInvalid(t, Frame{Header: validHeader(0), Body: body})
		})
	}
}

func TestExecAndCancelValidation(t *testing.T) {
	t.Parallel()
	valid := func() *Exec {
		return &Exec{Direction: DirectionFromDevice, TimeoutMS: MinTimeoutMS, TransferLength: 1, ClientReadEpoch: 1, CDB: make([]byte, 10)}
	}
	cases := map[string]func(*Exec){
		"CDB length":        func(b *Exec) { b.CDB = make([]byte, 7) },
		"direction":         func(b *Exec) { b.Direction = 2 },
		"timeout low":       func(b *Exec) { b.TimeoutMS = MinTimeoutMS - 1 },
		"timeout high":      func(b *Exec) { b.TimeoutMS = MaxControlTimeoutMS + 1 },
		"transfer too big":  func(b *Exec) { b.TransferLength = MaxDataInBytes + 1 },
		"none with data":    func(b *Exec) { b.Direction = DirectionNone },
		"from with no data": func(b *Exec) { b.TransferLength = 0 },
		"zero epoch":        func(b *Exec) { b.ClientReadEpoch = 0 },
	}
	for name, change := range cases {
		name, change := name, change
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			body := valid()
			change(body)
			expectMarshalInvalid(t, Frame{Header: validHeader(1), Body: body})
		})
	}
	for name, body := range map[string]*Cancel{
		"zero target": {ClientReadEpoch: 1},
		"zero epoch":  {TargetMessageID: 1},
	} {
		t.Run(name, func(t *testing.T) {
			expectMarshalInvalid(t, Frame{Header: validHeader(2), Body: body})
		})
	}
}

func TestResultValidation(t *testing.T) {
	t.Parallel()
	validSuccess := func() *Result {
		return &Result{
			Outcome:                 OutcomeIOCTLCompleted,
			RequestedTransferLength: 2,
			ClientReadEpoch:         1,
			SGTimeoutMS:             MinTimeoutMS,
			Data:                    []byte{1, 2},
		}
	}
	cases := map[string]func(*Result){
		"unknown outcome":        func(b *Result) { b.Outcome = 6 },
		"unknown policy":         func(b *Result) { b.PolicyCode = maxPolicyCode + 1 },
		"unknown transport":      func(b *Result) { b.TransportCode = maxTransportCode + 1 },
		"zero epoch":             func(b *Result) { b.ClientReadEpoch = 0 },
		"requested too large":    func(b *Result) { b.RequestedTransferLength = MaxDataInBytes + 1 },
		"data too large":         func(b *Result) { b.Data = make([]byte, MaxDataInBytes+1); b.RequestedTransferLength = MaxDataInBytes },
		"sense too large":        func(b *Result) { b.Sense = make([]byte, MaxSenseLength+1) },
		"data over requested":    func(b *Result) { b.RequestedTransferLength = 1 },
		"foreign policy code":    func(b *Result) { b.PolicyCode = PolicyOpcodeDenied },
		"foreign transport":      func(b *Result) { b.TransportCode = TransportIOCTLFailed },
		"foreign errno":          func(b *Result) { b.OSErrno = 5 },
		"completed timeout low":  func(b *Result) { b.SGTimeoutMS = MinTimeoutMS - 1 },
		"completed timeout high": func(b *Result) { b.SGTimeoutMS = MaxControlTimeoutMS + 1 },
		"status with data":       func(b *Result) { b.SCSIStatus = 2 },
		"masked with data":       func(b *Result) { b.MaskedStatus = 1 },
		"message with data":      func(b *Result) { b.MessageStatus = 1 },
		"host with data":         func(b *Result) { b.HostStatus = 1 },
		"driver with data":       func(b *Result) { b.DriverStatus = 1 },
		"SG info with data":      func(b *Result) { b.SGInfo = 1 },
		"negative residual data": func(b *Result) { b.Residual = -1 },
		"large residual data":    func(b *Result) { b.Residual = 3 },
		"clean missing data":     func(b *Result) { b.Data = nil },
		"clean short data":       func(b *Result) { b.Data = []byte{1} },
	}
	for name, change := range cases {
		name, change := name, change
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			body := validSuccess()
			change(body)
			expectMarshalInvalid(t, Frame{Header: validHeader(1), Body: body})
		})
	}

	noncompleted := map[string]func(*Result){
		"status":   func(b *Result) { b.SCSIStatus = 1 },
		"masked":   func(b *Result) { b.MaskedStatus = 1 },
		"message":  func(b *Result) { b.MessageStatus = 1 },
		"host":     func(b *Result) { b.HostStatus = 1 },
		"driver":   func(b *Result) { b.DriverStatus = 1 },
		"residual": func(b *Result) { b.Residual = 1 },
		"SG info":  func(b *Result) { b.SGInfo = 1 },
		"sense":    func(b *Result) { b.Sense = []byte{1} },
		"data":     func(b *Result) { b.Data = []byte{1}; b.RequestedTransferLength = 1 },
		"timeout":  func(b *Result) { b.SGTimeoutMS = MinTimeoutMS },
	}
	for name, change := range noncompleted {
		name, change := name, change
		t.Run("noncompleted "+name, func(t *testing.T) {
			t.Parallel()
			body := &Result{Outcome: OutcomeInternalFailed, ClientReadEpoch: 1}
			change(body)
			expectMarshalInvalid(t, Frame{Header: validHeader(1), Body: body})
		})
	}

	for name, body := range map[string]*Result{
		"policy without code": {Outcome: OutcomePolicyRejected, ClientReadEpoch: 1},
		"transport timeout low": {
			Outcome: OutcomeTransportFailed, ClientReadEpoch: 1, SGTimeoutMS: MinTimeoutMS - 1,
		},
		"transport timeout high": {
			Outcome: OutcomeTransportFailed, ClientReadEpoch: 1, SGTimeoutMS: MaxControlTimeoutMS + 1,
		},
	} {
		t.Run(name, func(t *testing.T) {
			expectMarshalInvalid(t, Frame{Header: validHeader(1), Body: body})
		})
	}

	partial := validSuccess()
	partial.RequestedTransferLength = 4
	partial.Residual = 2
	if _, err := (Frame{Header: validHeader(1), Body: partial}).MarshalBinary(); err != nil {
		t.Fatalf("valid partial result rejected: %v", err)
	}
	suppressedPartial := validSuccess()
	suppressedPartial.RequestedTransferLength = 4
	suppressedPartial.Residual = 2
	suppressedPartial.Data = nil
	if _, err := (Frame{Header: validHeader(1), Body: suppressedPartial}).MarshalBinary(); err != nil {
		t.Fatalf("valid suppressed partial result rejected: %v", err)
	}
}

func TestExportedBodyValidators(t *testing.T) {
	validExec := &Exec{
		Direction: DirectionFromDevice, TimeoutMS: MinTimeoutMS,
		TransferLength: 1, ClientReadEpoch: 1, CDB: make([]byte, 6),
	}
	validResult := &Result{
		Outcome: OutcomeIOCTLCompleted, RequestedTransferLength: 1,
		ClientReadEpoch: 1, SGTimeoutMS: MinTimeoutMS, Data: []byte{1},
	}
	if err := ValidateExecBody(validExec); err != nil {
		t.Fatalf("ValidateExecBody(valid): %v", err)
	}
	if err := ValidateResultBody(validResult); err != nil {
		t.Fatalf("ValidateResultBody(valid): %v", err)
	}
	if err := ValidateExecBody(nil); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("ValidateExecBody(nil) = %v", err)
	}
	if err := ValidateResultBody(nil); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("ValidateResultBody(nil) = %v", err)
	}
	invalidExec := *validExec
	invalidExec.ClientReadEpoch = 0
	if err := ValidateExecBody(&invalidExec); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("ValidateExecBody(invalid) = %v", err)
	}
	invalidResult := *validResult
	invalidResult.ClientReadEpoch = 0
	if err := ValidateResultBody(&invalidResult); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("ValidateResultBody(invalid) = %v", err)
	}
}

func TestEventValidation(t *testing.T) {
	t.Parallel()
	for name, body := range map[string]*Event{
		"zero code":      {Reason: ReasonUnspecified},
		"unknown code":   {Code: maxEventCode + 1},
		"unknown reason": {Code: EventMediaChanged, Reason: maxEventReason + 1},
	} {
		t.Run(name, func(t *testing.T) {
			expectMarshalInvalid(t, Frame{Header: Header{MessageID: 1, SessionEpoch: 1}, Body: body})
		})
	}
	// Pair semantics are intentionally stateful; all in-range pairs are wire-valid.
	body := &Event{Code: EventServerShutdown, Reason: ReasonUnitAttention}
	if _, err := (Frame{Header: Header{MessageID: 1, SessionEpoch: 1}, Body: body}).MarshalBinary(); err != nil {
		t.Fatalf("in-range pair rejected by wire codec: %v", err)
	}
}

func TestParsedVariableDataDoesNotAliasInput(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"exec", "result"} {
		encoded := append([]byte(nil), readGoldenFrames(t)[name]...)
		frame, err := ParseFrame(encoded)
		if err != nil {
			t.Fatal(err)
		}
		switch body := frame.Body.(type) {
		case *Exec:
			before := append([]byte(nil), body.CDB...)
			for i := range encoded {
				encoded[i] ^= 0xff
			}
			if !bytes.Equal(body.CDB, before) {
				t.Fatal("parsed CDB aliases input frame")
			}
		case *Result:
			beforeSense := append([]byte(nil), body.Sense...)
			beforeData := append([]byte(nil), body.Data...)
			for i := range encoded {
				encoded[i] ^= 0xff
			}
			if !bytes.Equal(body.Sense, beforeSense) || !bytes.Equal(body.Data, beforeData) {
				t.Fatal("parsed result data aliases input frame")
			}
		}
	}
}

func TestHelpers(t *testing.T) {
	t.Parallel()
	for typ, want := range map[MessageType]string{
		TypeHello: "HELLO", TypeExec: "EXEC", TypeCancel: "CANCEL",
		TypeReady: "READY", TypeResult: "RESULT", TypeEvent: "EVENT", 0xff: "UNKNOWN",
	} {
		if got := typ.String(); got != want {
			t.Errorf("MessageType(%d).String() = %q, want %q", typ, got, want)
		}
	}
	if testGeneration.IsZero() || !(Generation{}).IsZero() {
		t.Fatal("Generation.IsZero returned the wrong result")
	}
	if IsInvalidFrame(errors.New("other")) || !IsInvalidFrame(invalidf("test")) {
		t.Fatal("IsInvalidFrame returned the wrong result")
	}
	if knownMessageType(0xff) {
		t.Fatal("unknown type reported as known")
	}
	if _, err := parseBody(0xff, nil); !IsInvalidFrame(err) {
		t.Fatalf("parseBody unknown type error = %v", err)
	}
	if err := validateHeader(0xff, Header{}); !IsInvalidFrame(err) {
		t.Fatalf("validateHeader unknown type error = %v", err)
	}
}

func validHeader(messageID uint64) Header {
	return Header{MessageID: messageID, SessionEpoch: testSessionEpoch, MediaGeneration: testGeneration}
}

func validReady() *Ready {
	return &Ready{
		MaxCDBLength:      MaxCDBLength,
		MaxSenseLength:    MaxSenseLength,
		MaxOutstanding:    1,
		MaxDataInBytes:    128 * 1024,
		MaxAggregateBytes: 128 * 1024,
		MinTimeoutMS:      MinTimeoutMS,
		MaxTimeoutMS:      MaxReadTimeoutMS,
		PolicyProfile:     ProfilePlaybackReadOnly,
		PolicyRevision:    testSessionEpoch,
	}
}

func sequenceTicket() [32]byte {
	var ticket [32]byte
	for i := range ticket {
		ticket[i] = byte(i)
	}
	return ticket
}

func readGoldenFrames(t *testing.T) map[string][]byte {
	t.Helper()
	data, err := os.ReadFile("testdata/v1_frames.txt")
	if err != nil {
		t.Fatal(err)
	}
	frames := make(map[string][]byte)
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			t.Fatalf("malformed golden fixture line %q", line)
		}
		decoded, err := hex.DecodeString(fields[1])
		if err != nil {
			t.Fatalf("decode golden %s: %v", fields[0], err)
		}
		frames[fields[0]] = decoded
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return frames
}

func mustMarshal(t *testing.T, frame Frame) []byte {
	t.Helper()
	data, err := frame.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func expectMarshalInvalid(t *testing.T, frame Frame) {
	t.Helper()
	_, err := frame.MarshalBinary()
	expectInvalid(t, err)
}

func expectInvalid(t *testing.T, err error) {
	t.Helper()
	if !IsInvalidFrame(err) {
		t.Fatalf("error = %v, want ErrInvalidFrame", err)
	}
}

func mutate(src []byte, offset int, value byte) []byte {
	out := append([]byte(nil), src...)
	out[offset] = value
	return out
}

func zeroRange(src []byte, start, end int) []byte {
	out := append([]byte(nil), src...)
	clear(out[start:end])
	return out
}

func rawFrame(typ MessageType, body []byte, header Header) []byte {
	out := make([]byte, HeaderSize+len(body))
	copy(out[:4], Magic)
	out[4] = byte(typ)
	bigEndian.PutUint16(out[6:8], HeaderSize)
	bigEndian.PutUint32(out[8:12], uint32(len(body)))
	bigEndian.PutUint64(out[16:24], header.MessageID)
	bigEndian.PutUint64(out[24:32], header.SessionEpoch)
	copy(out[32:48], header.MediaGeneration[:])
	copy(out[HeaderSize:], body)
	return out
}
