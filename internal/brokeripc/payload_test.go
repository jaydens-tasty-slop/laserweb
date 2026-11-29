package brokeripc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"laserweb/internal/protocol"
)

func filled32(value byte) [32]byte {
	var result [32]byte
	for i := range result {
		result[i] = value + byte(i)
	}
	return result
}

func testHandshake() Handshake {
	return Handshake{
		BuildID: filled32(1), SchemaHash: filled32(33), PolicyHash: filled32(65),
		ValidatorHash: filled32(97), DriveIdentityHash: filled32(129),
		PolicyRevision: 7, MaximumFrameSize: MaxFrameSize, MaximumDataInBytes: 128 * 1024,
	}
}

func testExec() protocol.Exec {
	return protocol.Exec{
		Direction: protocol.DirectionFromDevice, TimeoutMS: protocol.MinTimeoutMS,
		TransferLength: 36, ClientReadEpoch: 19, CDB: []byte{0x12, 0, 0, 0, 36, 0},
	}
}

func testResult() protocol.Result {
	return protocol.Result{
		Outcome: protocol.OutcomeIOCTLCompleted, RequestedTransferLength: 36,
		ClientReadEpoch: 19, SGTimeoutMS: protocol.MinTimeoutMS,
		Data: bytes.Repeat([]byte{0xa5}, 36),
	}
}

func TestPayloadRoundTrips(t *testing.T) {
	handshake := testHandshake()
	ackHandshake := handshake
	ackHandshake.BuildID = filled32(201)
	tests := []Payload{
		&Hello{Handshake: handshake},
		&HelloAck{Handshake: ackHandshake},
		&LeaseOpen{},
		&LeaseReady{},
		&LeaseClose{},
		&Exec{Request: testExec()},
		&Result{Response: testResult()},
		&Fault{Code: FaultInternal},
	}

	for _, payload := range tests {
		messageType, body, err := MarshalPayload(payload)
		if err != nil {
			t.Fatalf("MarshalPayload(%T): %v", payload, err)
		}
		frame := Frame{Header: testHeader(messageType, len(body)), Body: body}
		got, err := ParsePayload(frame)
		if err != nil {
			t.Fatalf("ParsePayload(%T): %v", payload, err)
		}
		if !reflect.DeepEqual(got, payload) {
			t.Errorf("round trip %T = %#v, want %#v", payload, got, payload)
		}
	}
}

func TestHandshakeWireLayout(t *testing.T) {
	handshake := testHandshake()
	messageType, body, err := MarshalPayload(&Hello{Handshake: handshake})
	if err != nil {
		t.Fatal(err)
	}
	if messageType != TypeHello || len(body) != HandshakeBodySize {
		t.Fatalf("type/body length = 0x%x/%d", messageType, len(body))
	}
	checks := []struct {
		got, want []byte
	}{
		{body[0:32], handshake.BuildID[:]},
		{body[32:64], handshake.SchemaHash[:]},
		{body[64:96], handshake.PolicyHash[:]},
		{body[96:128], handshake.ValidatorHash[:]},
		{body[128:160], handshake.DriveIdentityHash[:]},
	}
	for i, check := range checks {
		if !bytes.Equal(check.got, check.want) {
			t.Errorf("digest %d = %x, want %x", i, check.got, check.want)
		}
	}
	if got := binary.BigEndian.Uint64(body[160:168]); got != handshake.PolicyRevision {
		t.Errorf("policy revision = %d", got)
	}
	if got := binary.BigEndian.Uint32(body[168:172]); got != handshake.MaximumFrameSize {
		t.Errorf("maximum frame = %d", got)
	}
	if got := binary.BigEndian.Uint32(body[172:176]); got != handshake.MaximumDataInBytes {
		t.Errorf("maximum data-in = %d", got)
	}
}

func TestNewFrameOwnsCanonicalBody(t *testing.T) {
	exec := testExec()
	wantCDB := bytes.Clone(exec.CDB)
	frame, err := NewFrame(Header{MessageID: 4}, &Exec{Request: exec})
	if err != nil {
		t.Fatal(err)
	}
	exec.CDB[0] = 0xff
	if frame.Header.Type != TypeExec || frame.Header.BodyLength != ExecBodySize {
		t.Fatalf("header = %+v", frame.Header)
	}
	parsed, err := ParsePayload(frame)
	if err != nil {
		t.Fatal(err)
	}
	if got := parsed.(*Exec).Request.CDB; !bytes.Equal(got, wantCDB) {
		t.Fatalf("CDB = %x, want %x", got, wantCDB)
	}
	frame.Body[24] ^= 0xff
	if bytes.Equal(parsed.(*Exec).Request.CDB, frame.Body[24:30]) {
		t.Fatal("parsed CDB aliases frame body")
	}
}

type unknownPayload struct{}

func (*unknownPayload) messageType() MessageType { return 0x7f }

func TestMarshalRejectsInvalidPayloads(t *testing.T) {
	valid := testHandshake()
	zeroBuild := valid
	zeroBuild.BuildID = [32]byte{}
	zeroRevision := valid
	zeroRevision.PolicyRevision = 0
	wrongFrame := valid
	wrongFrame.MaximumFrameSize--
	tooSmall := valid
	tooSmall.MaximumDataInBytes = 1024
	tooLarge := valid
	tooLarge.MaximumDataInBytes = MaxDataInSize + 2048
	unaligned := valid
	unaligned.MaximumDataInBytes++

	var nilHello *Hello
	var nilAck *HelloAck
	var nilOpen *LeaseOpen
	var nilReady *LeaseReady
	var nilClose *LeaseClose
	var nilExec *Exec
	var nilResult *Result
	var nilFault *Fault
	for name, payload := range map[string]Payload{
		"nil interface":          nil,
		"nil hello":              nilHello,
		"nil ack":                nilAck,
		"nil open":               nilOpen,
		"nil ready":              nilReady,
		"nil close":              nilClose,
		"nil exec":               nilExec,
		"nil result":             nilResult,
		"nil fault":              nilFault,
		"unknown":                &unknownPayload{},
		"zero hash":              &Hello{Handshake: zeroBuild},
		"zero revision":          &Hello{Handshake: zeroRevision},
		"wrong frame maximum":    &Hello{Handshake: wrongFrame},
		"small data maximum":     &Hello{Handshake: tooSmall},
		"large data maximum":     &Hello{Handshake: tooLarge},
		"unaligned data maximum": &Hello{Handshake: unaligned},
		"bad exec":               &Exec{Request: protocol.Exec{}},
		"bad result":             &Result{Response: protocol.Result{}},
		"bad fault":              &Fault{Code: 99},
	} {
		t.Run(name, func(t *testing.T) {
			if _, _, err := MarshalPayload(payload); !errors.Is(err, ErrInvalidPayload) {
				t.Fatalf("MarshalPayload() error = %v", err)
			}
		})
	}
}

func TestParseRejectsInvalidPayloads(t *testing.T) {
	handshakeBody, err := marshalHandshake(testHandshake())
	if err != nil {
		t.Fatal(err)
	}
	execBody, err := marshalExec(testExec())
	if err != nil {
		t.Fatal(err)
	}
	resultBody, err := marshalResult(testResult())
	if err != nil {
		t.Fatal(err)
	}

	faultReserved := make([]byte, FaultBodySize)
	binary.BigEndian.PutUint16(faultReserved[:2], uint16(FaultProtocol))
	faultReserved[7] = 1
	faultUnknown := make([]byte, FaultBodySize)
	binary.BigEndian.PutUint16(faultUnknown[:2], 99)
	badExec := bytes.Clone(execBody)
	badExec[2] = 1
	badExecReserved := bytes.Clone(execBody)
	badExecReserved[12] = 1
	badExecLength := bytes.Clone(execBody)
	badExecLength[0] = 17
	badExecPadding := bytes.Clone(execBody)
	badExecPadding[30] = 1
	badExecDirection := bytes.Clone(execBody)
	badExecDirection[1] = 0xff
	badExecEpoch := bytes.Clone(execBody)
	clear(badExecEpoch[16:24])
	badResult := bytes.Clone(resultBody)
	badResult[0] = 0xff
	badResultReserved := bytes.Clone(resultBody)
	badResultReserved[42] = 1
	badResultSenseLength := bytes.Clone(resultBody)
	binary.BigEndian.PutUint16(badResultSenseLength[4:6], MaxSenseSize+1)
	badResultDataLength := bytes.Clone(resultBody)
	binary.BigEndian.PutUint32(badResultDataLength[28:32], MaxDataInSize+1)
	badResultVariableLength := bytes.Clone(resultBody)
	binary.BigEndian.PutUint32(badResultVariableLength[28:32], uint32(len(testResult().Data)+1))

	tests := []Frame{
		{Header: testHeader(TypeHello, len(handshakeBody)-1), Body: handshakeBody[:len(handshakeBody)-1]},
		{Header: testHeader(TypeLeaseOpen, 1), Body: []byte{0}},
		{Header: testHeader(TypeLeaseReady, 1), Body: []byte{0}},
		{Header: testHeader(TypeLeaseClose, 1), Body: []byte{0}},
		{Header: testHeader(TypeFault, FaultBodySize), Body: faultReserved},
		{Header: testHeader(TypeFault, FaultBodySize), Body: faultUnknown},
		{Header: testHeader(TypeExec, len(badExec)), Body: badExec},
		{Header: testHeader(TypeResult, len(badResult)), Body: badResult},
		{Header: testHeader(TypeCancel, CancelBodySize), Body: make([]byte, CancelBodySize)},
		{Header: testHeader(TypeDeviceObservation, 0)},
		{Header: testHeader(TypeGeneration, 0)},
		{Header: testHeader(TypeHello, len(handshakeBody)+1), Body: handshakeBody},
		{Header: testHeader(TypeExec, len(badExecReserved)), Body: badExecReserved},
		{Header: testHeader(TypeExec, len(badExecLength)), Body: badExecLength},
		{Header: testHeader(TypeExec, len(badExecPadding)), Body: badExecPadding},
		{Header: testHeader(TypeExec, len(badExecDirection)), Body: badExecDirection},
		{Header: testHeader(TypeExec, len(badExecEpoch)), Body: badExecEpoch},
		{Header: testHeader(TypeResult, len(badResultReserved)), Body: badResultReserved},
		{Header: testHeader(TypeResult, len(badResultSenseLength)), Body: badResultSenseLength},
		{Header: testHeader(TypeResult, len(badResultDataLength)), Body: badResultDataLength},
		{Header: testHeader(TypeResult, len(badResultVariableLength)), Body: badResultVariableLength},
	}
	for i, frame := range tests {
		payload, err := ParsePayload(frame)
		if err == nil {
			t.Errorf("case %d unexpectedly accepted", i)
		} else if payload != nil {
			t.Errorf("case %d returned payload %T with error %v", i, payload, err)
		}
	}
}

func TestHandshakeCompatibilityIgnoresOnlyBuildID(t *testing.T) {
	offered := testHandshake()
	accepted := offered
	accepted.BuildID = filled32(211)
	if !compatibleHandshake(offered, accepted) {
		t.Fatal("different process build IDs should be compatible")
	}
	accepted.PolicyHash[0] ^= 1
	if compatibleHandshake(offered, accepted) {
		t.Fatal("different policy hashes should be incompatible")
	}
}

func TestExecBodyMatchesCanonicalProtocol(t *testing.T) {
	tests := []protocol.Exec{
		testExec(),
		{
			Direction: protocol.DirectionFromDevice, TimeoutMS: protocol.MinTimeoutMS,
			TransferLength: 2048, ClientReadEpoch: 20,
			CDB: []byte{0x28, 0, 0, 0, 0, 0, 0, 0, 1, 0},
		},
		{
			Direction: protocol.DirectionNone, TimeoutMS: protocol.MaxControlTimeoutMS,
			ClientReadEpoch: 21, CDB: make([]byte, 12),
		},
		{
			Direction: protocol.DirectionNone, TimeoutMS: protocol.MinTimeoutMS,
			ClientReadEpoch: 22, CDB: make([]byte, 16),
		},
	}
	for _, request := range tests {
		request := request
		t.Run(fmt.Sprintf("cdb-%d", len(request.CDB)), func(t *testing.T) {
			canonical := canonicalProtocolFrame(t, &request)
			want := canonical[protocol.HeaderSize:]
			messageType, got, err := MarshalPayload(&Exec{Request: request})
			if err != nil {
				t.Fatal(err)
			}
			if messageType != TypeExec || !bytes.Equal(got, want) {
				t.Fatalf("LSIP EXEC body differs from canonical protocol body")
			}

			decoded, err := ParsePayload(Frame{
				Header: Header{Type: TypeExec, BodyLength: uint32(len(want))},
				Body:   bytes.Clone(want),
			})
			if err != nil {
				t.Fatal(err)
			}
			canonicalDecoded, err := protocol.ParseFrame(canonical)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(decoded.(*Exec).Request, *canonicalDecoded.Body.(*protocol.Exec)) {
				t.Fatalf("LSIP EXEC decode differs from canonical protocol decode")
			}
		})
	}
}

func TestResultBodyMatchesCanonicalProtocol(t *testing.T) {
	maxResult := protocol.Result{
		Outcome:                 protocol.OutcomeIOCTLCompleted,
		RequestedTransferLength: protocol.MaxDataInBytes,
		ClientReadEpoch:         23,
		SGTimeoutMS:             protocol.MaxControlTimeoutMS,
		Sense:                   bytes.Repeat([]byte{0x5a}, protocol.MaxSenseLength),
		Data:                    bytes.Repeat([]byte{0xa5}, protocol.MaxDataInBytes),
	}
	tests := []struct {
		name     string
		response protocol.Result
	}{
		{name: "clean", response: testResult()},
		{name: "check condition", response: protocol.Result{
			Outcome: protocol.OutcomeIOCTLCompleted, SCSIStatus: 2, MaskedStatus: 1,
			DriverStatus: 8, Residual: 36, RequestedTransferLength: 36,
			ClientReadEpoch: 24, SGTimeoutMS: protocol.MinTimeoutMS,
			Sense: []byte{0x70, 0, 0x03},
		}},
		{name: "policy", response: protocol.Result{
			Outcome: protocol.OutcomePolicyRejected, PolicyCode: protocol.PolicyOpcodeDenied,
			RequestedTransferLength: 36, ClientReadEpoch: 25,
		}},
		{name: "transport", response: protocol.Result{
			Outcome: protocol.OutcomeTransportFailed, TransportCode: protocol.TransportIOCTLFailed,
			OSErrno: 5, RequestedTransferLength: 36, ClientReadEpoch: 26,
			SGTimeoutMS: protocol.MinTimeoutMS,
		}},
		{name: "maximum", response: maxResult},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			canonical := canonicalProtocolFrame(t, &test.response)
			want := canonical[protocol.HeaderSize:]
			messageType, got, err := MarshalPayload(&Result{Response: test.response})
			if err != nil {
				t.Fatal(err)
			}
			if messageType != TypeResult || !bytes.Equal(got, want) {
				t.Fatalf("LSIP RESULT body differs from canonical protocol body")
			}
			if test.name == "maximum" && len(got) != MaxResultBodySize {
				t.Fatalf("maximum RESULT body length = %d, want %d", len(got), MaxResultBodySize)
			}

			decoded, err := ParsePayload(Frame{
				Header: Header{Type: TypeResult, BodyLength: uint32(len(want))},
				Body:   bytes.Clone(want),
			})
			if err != nil {
				t.Fatal(err)
			}
			canonicalDecoded, err := protocol.ParseFrame(canonical)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(decoded.(*Result).Response, *canonicalDecoded.Body.(*protocol.Result)) {
				t.Fatalf("LSIP RESULT decode differs from canonical protocol decode")
			}
		})
	}
}

func TestMaximumResultOwnershipAndClearing(t *testing.T) {
	response := protocol.Result{
		Outcome:                 protocol.OutcomeIOCTLCompleted,
		RequestedTransferLength: protocol.MaxDataInBytes,
		ClientReadEpoch:         27,
		SGTimeoutMS:             protocol.MinTimeoutMS,
		Sense:                   bytes.Repeat([]byte{0x5a}, protocol.MaxSenseLength),
		Data:                    bytes.Repeat([]byte{0xa5}, protocol.MaxDataInBytes),
	}
	frame, err := NewFrame(Header{}, &Result{Response: response})
	if err != nil {
		t.Fatal(err)
	}
	if len(frame.Body) != MaxResultBodySize {
		t.Fatalf("maximum RESULT body length = %d, want %d", len(frame.Body), MaxResultBodySize)
	}
	response.Sense[0] = 0
	response.Data[0] = 0
	if frame.Body[ResultPrefixSize] != 0x5a || frame.Body[ResultPrefixSize+protocol.MaxSenseLength] != 0xa5 {
		t.Fatal("encoded RESULT aliases input sense or data")
	}

	decodedPayload, err := ParsePayload(frame)
	if err != nil {
		t.Fatal(err)
	}
	decoded := decodedPayload.(*Result)
	if cap(decoded.Response.Sense) != len(decoded.Response.Sense) {
		t.Fatalf("decoded sense capacity = %d, want %d", cap(decoded.Response.Sense), len(decoded.Response.Sense))
	}
	if cap(decoded.Response.Data) != len(decoded.Response.Data) {
		t.Fatalf("decoded data capacity = %d, want %d", cap(decoded.Response.Data), len(decoded.Response.Data))
	}
	frame.Body[ResultPrefixSize] = 0x11
	frame.Body[ResultPrefixSize+protocol.MaxSenseLength] = 0x22
	if decoded.Response.Sense[0] != 0x5a || decoded.Response.Data[0] != 0xa5 {
		t.Fatal("decoded RESULT aliases encoded body")
	}
	decoded.Response.Sense[1] = 0x33
	decoded.Response.Data[1] = 0x44
	if frame.Body[ResultPrefixSize+1] == 0x33 || frame.Body[ResultPrefixSize+protocol.MaxSenseLength+1] == 0x44 {
		t.Fatal("encoded body aliases decoded RESULT")
	}

	ownedSense := decoded.Response.Sense
	ownedData := decoded.Response.Data
	decoded.Clear()
	if !allZero(ownedSense) || !allZero(ownedData) || !reflect.DeepEqual(decoded.Response, protocol.Result{}) {
		t.Fatal("RESULT Clear did not overwrite and reset decoded data")
	}
	ownedBody := frame.Body
	frame.Clear()
	if !allZero(ownedBody) || !reflect.DeepEqual(frame, Frame{}) {
		t.Fatal("Frame Clear did not overwrite and reset encoded data")
	}
}

func TestExecClearAndNilClear(t *testing.T) {
	payload := &Exec{Request: testExec()}
	ownedCDB := payload.Request.CDB
	payload.Clear()
	if !allZero(ownedCDB) || !reflect.DeepEqual(payload.Request, protocol.Exec{}) {
		t.Fatal("EXEC Clear did not overwrite and reset CDB")
	}

	var nilExec *Exec
	var nilResult *Result
	var nilFrame *Frame
	nilExec.Clear()
	nilResult.Clear()
	nilFrame.Clear()
}

func TestDirectCodecAllocationBounds(t *testing.T) {
	request := testExec()
	execBody, err := marshalExec(request)
	if err != nil {
		t.Fatal(err)
	}
	var encodedExec []byte
	var codecErr error
	execMarshalAllocations := testing.AllocsPerRun(20, func() {
		encodedExec, codecErr = marshalExec(request)
	})
	if codecErr != nil {
		t.Fatal(codecErr)
	}
	if execMarshalAllocations > 1 {
		t.Fatalf("marshal EXEC allocations = %.1f, want at most one body allocation", execMarshalAllocations)
	}
	clear(encodedExec)

	var decodedExec protocol.Exec
	execParseAllocations := testing.AllocsPerRun(20, func() {
		decodedExec, codecErr = parseExec(execBody)
	})
	if codecErr != nil {
		t.Fatal(codecErr)
	}
	if execParseAllocations > 1 {
		t.Fatalf("parse EXEC allocations = %.1f, want at most one owned-CDB allocation", execParseAllocations)
	}
	clear(decodedExec.CDB)
	clear(execBody)

	response := testResult()
	resultBody, err := marshalResult(response)
	if err != nil {
		t.Fatal(err)
	}

	var encoded []byte
	marshalAllocations := testing.AllocsPerRun(20, func() {
		encoded, codecErr = marshalResult(response)
	})
	if codecErr != nil {
		t.Fatal(codecErr)
	}
	if marshalAllocations > 1 {
		t.Fatalf("marshal RESULT allocations = %.1f, want at most one body allocation", marshalAllocations)
	}
	clear(encoded)

	var decoded protocol.Result
	parseAllocations := testing.AllocsPerRun(20, func() {
		decoded, codecErr = parseResult(resultBody)
	})
	if codecErr != nil {
		t.Fatal(codecErr)
	}
	if parseAllocations > 1 {
		t.Fatalf("parse RESULT allocations = %.1f, want at most one owned-data allocation", parseAllocations)
	}
	clear(decoded.Sense)
	clear(decoded.Data)
	clear(resultBody)
}

func canonicalProtocolFrame(t *testing.T, body protocol.Body) []byte {
	t.Helper()
	wire, err := (protocol.Frame{
		Header: protocol.Header{
			MessageID: 1, SessionEpoch: 1, MediaGeneration: protocol.Generation{1},
		},
		Body: body,
	}).MarshalBinary()
	if err != nil {
		t.Fatalf("marshal canonical protocol frame: %v", err)
	}
	return wire
}
