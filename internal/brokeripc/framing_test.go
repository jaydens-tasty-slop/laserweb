package brokeripc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"reflect"
	"testing"
	"time"
)

func testHeader(messageType MessageType, bodyLength int) Header {
	header := Header{
		Type: messageType, BodyLength: uint32(bodyLength),
		MessageID: 0x0102030405060708, SessionEpoch: 0x1112131415161718,
	}
	for i := range header.DaemonBootNonce {
		header.DaemonBootNonce[i] = byte(i + 1)
		header.BrokerBootNonce[i] = byte(i + 17)
		header.Generation[i] = byte(i + 33)
		header.LeaseID[i] = byte(i + 49)
	}
	return header
}

func bodyFor(messageType MessageType) []byte {
	switch messageType {
	case TypeExec:
		return patterned(ExecBodySize)
	case TypeCancel:
		return patterned(CancelBodySize)
	case TypeResult:
		return patterned(ResultPrefixSize + 31)
	default:
		return patterned(13)
	}
}

func patterned(length int) []byte {
	data := make([]byte, length)
	for i := range data {
		data[i] = byte(i*17 + 3)
	}
	return data
}

func allTypes() []MessageType {
	return []MessageType{
		TypeHello, TypeHelloAck, TypeLeaseOpen, TypeLeaseReady, TypeLeaseClose,
		TypeExec, TypeCancel, TypeDeviceObservation, TypeResult, TypeGeneration, TypeFault,
	}
}

func TestRoundTripEveryMessageType(t *testing.T) {
	for _, messageType := range allTypes() {
		t.Run(string(rune(messageType)), func(t *testing.T) {
			body := bodyFor(messageType)
			frame := Frame{Header: testHeader(messageType, len(body)), Body: body}
			var wire bytes.Buffer
			if err := WriteFrame(&wire, frame); err != nil {
				t.Fatalf("WriteFrame: %v", err)
			}
			got, err := ReadFrame(&wire)
			if err != nil {
				t.Fatalf("ReadFrame: %v", err)
			}
			if !reflect.DeepEqual(got, frame) {
				t.Fatalf("round trip = %#v, want %#v", got, frame)
			}
		})
	}
}

func TestHeaderWireLayout(t *testing.T) {
	body := patterned(ExecBodySize)
	header := testHeader(TypeExec, len(body))
	var wire bytes.Buffer
	if err := WriteFrame(&wire, Frame{Header: header, Body: body}); err != nil {
		t.Fatal(err)
	}
	raw := wire.Bytes()
	if len(raw) != HeaderSize+len(body) {
		t.Fatalf("wire length = %d", len(raw))
	}
	checks := []struct {
		name string
		got  any
		want any
	}{
		{"magic", string(raw[0:4]), Magic},
		{"version", raw[4], byte(Version)},
		{"type", raw[5], byte(TypeExec)},
		{"header length", binary.BigEndian.Uint16(raw[6:8]), uint16(HeaderSize)},
		{"body length", binary.BigEndian.Uint32(raw[8:12]), uint32(len(body))},
		{"reserved", binary.BigEndian.Uint32(raw[12:16]), uint32(0)},
		{"daemon nonce", raw[16:32], header.DaemonBootNonce[:]},
		{"broker nonce", raw[32:48], header.BrokerBootNonce[:]},
		{"message ID", binary.BigEndian.Uint64(raw[48:56]), header.MessageID},
		{"session epoch", binary.BigEndian.Uint64(raw[56:64]), header.SessionEpoch},
		{"generation", raw[64:80], header.Generation[:]},
		{"lease ID", raw[80:96], header.LeaseID[:]},
		{"body", raw[96:], body},
	}
	for _, check := range checks {
		if !reflect.DeepEqual(check.got, check.want) {
			t.Errorf("%s = %v, want %v", check.name, check.got, check.want)
		}
	}
}

func rawHeader(messageType MessageType, bodyLength uint32) []byte {
	header := testHeader(messageType, int(bodyLength))
	wire := marshalHeader(header)
	return wire[:]
}

func TestReadRejectsMalformedHeadersAndLengths(t *testing.T) {
	tests := []struct {
		name string
		raw  func() []byte
	}{
		{"bad magic", func() []byte { raw := rawHeader(TypeHello, 0); raw[0] = 'X'; return raw }},
		{"bad version", func() []byte { raw := rawHeader(TypeHello, 0); raw[4]++; return raw }},
		{"unknown type", func() []byte { raw := rawHeader(TypeHello, 0); raw[5] = 0x7f; return raw }},
		{"bad header length", func() []byte {
			raw := rawHeader(TypeHello, 0)
			binary.BigEndian.PutUint16(raw[6:8], HeaderSize-1)
			return raw
		}},
		{"reserved nonzero", func() []byte { raw := rawHeader(TypeHello, 0); raw[15] = 1; return raw }},
		{"global maximum", func() []byte { return rawHeader(TypeResult, MaxBodySize+1) }},
		{"control maximum", func() []byte { return rawHeader(TypeFault, MaxControlBodySize+1) }},
		{"exec short", func() []byte { return rawHeader(TypeExec, ExecBodySize-1) }},
		{"exec long", func() []byte { return rawHeader(TypeExec, ExecBodySize+1) }},
		{"cancel short", func() []byte { return rawHeader(TypeCancel, CancelBodySize-1) }},
		{"cancel long", func() []byte { return rawHeader(TypeCancel, CancelBodySize+1) }},
		{"result short", func() []byte { return rawHeader(TypeResult, ResultPrefixSize-1) }},
		{"result long", func() []byte { return rawHeader(TypeResult, MaxResultBodySize+1) }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := ReadFrame(bytes.NewReader(test.raw())); !errors.Is(err, ErrInvalidFrame) {
				t.Fatalf("ReadFrame error = %v, want ErrInvalidFrame", err)
			}
		})
	}
}

func TestWriteRejectsInvalidFramesBeforeOutput(t *testing.T) {
	tests := []struct {
		name   string
		header Header
		body   []byte
	}{
		{"unknown type", testHeader(0x7f, 0), nil},
		{"declared mismatch", testHeader(TypeHello, 1), nil},
		{"control too large", testHeader(TypeHello, MaxControlBodySize+1), make([]byte, MaxControlBodySize+1)},
		{"exec wrong size", testHeader(TypeExec, ExecBodySize-1), make([]byte, ExecBodySize-1)},
		{"cancel wrong size", testHeader(TypeCancel, CancelBodySize+1), make([]byte, CancelBodySize+1)},
		{"result too short", testHeader(TypeResult, ResultPrefixSize-1), make([]byte, ResultPrefixSize-1)},
		{"result too long", testHeader(TypeResult, MaxResultBodySize+1), make([]byte, MaxResultBodySize+1)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var output bytes.Buffer
			err := WriteFrame(&output, Frame{Header: test.header, Body: test.body})
			if !errors.Is(err, ErrInvalidFrame) {
				t.Fatalf("WriteFrame error = %v, want ErrInvalidFrame", err)
			}
			if output.Len() != 0 {
				t.Fatalf("WriteFrame emitted %d bytes for invalid frame", output.Len())
			}
		})
	}
}

func TestBodyLengthBoundaries(t *testing.T) {
	for _, test := range []struct {
		messageType MessageType
		length      uint32
	}{
		{TypeHello, 0},
		{TypeFault, MaxControlBodySize},
		{TypeExec, ExecBodySize},
		{TypeCancel, CancelBodySize},
		{TypeResult, ResultPrefixSize},
		{TypeResult, MaxResultBodySize},
	} {
		if err := validateBodyLength(test.messageType, test.length); err != nil {
			t.Errorf("type 0x%02x length %d: %v", test.messageType, test.length, err)
		}
	}
}

func TestReadReportsTruncation(t *testing.T) {
	validHeader := rawHeader(TypeExec, ExecBodySize)
	for _, length := range []int{0, 1, HeaderSize - 1} {
		_, err := ReadFrame(bytes.NewReader(validHeader[:length]))
		if err == nil || errors.Is(err, ErrInvalidFrame) {
			t.Fatalf("header length %d error = %v, want stream truncation", length, err)
		}
	}
	truncated := append(bytes.Clone(validHeader), make([]byte, ExecBodySize-1)...)
	if _, err := ReadFrame(bytes.NewReader(truncated)); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("body truncation error = %v, want io.ErrUnexpectedEOF", err)
	}
}

type retainingTruncatedReader struct {
	header   []byte
	readHead bool
	captured []byte
}

func (reader *retainingTruncatedReader) Read(destination []byte) (int, error) {
	if !reader.readHead {
		reader.readHead = true
		return copy(destination, reader.header), nil
	}
	reader.captured = destination
	for index := 0; index < 7; index++ {
		destination[index] = 0xa5
	}
	return 7, io.ErrUnexpectedEOF
}

func TestReadClearsPartiallyReadBodyOnError(t *testing.T) {
	reader := &retainingTruncatedReader{header: rawHeader(TypeExec, ExecBodySize)}
	if _, err := ReadFrame(reader); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("ReadFrame error = %v, want io.ErrUnexpectedEOF", err)
	}
	if len(reader.captured) != ExecBodySize {
		t.Fatalf("captured body length = %d, want %d", len(reader.captured), ExecBodySize)
	}
	for index, value := range reader.captured {
		if value != 0 {
			t.Fatalf("partially read body byte %d was not cleared: %#x", index, value)
		}
	}
}

type chunkReader struct {
	reader io.Reader
	limit  int
}

func (r chunkReader) Read(buffer []byte) (int, error) {
	if len(buffer) > r.limit {
		buffer = buffer[:r.limit]
	}
	return r.reader.Read(buffer)
}

type chunkWriter struct {
	buffer bytes.Buffer
	limit  int
}

func (w *chunkWriter) Write(data []byte) (int, error) {
	if len(data) > w.limit {
		data = data[:w.limit]
	}
	return w.buffer.Write(data)
}

func TestShortReadsAndWrites(t *testing.T) {
	body := patterned(ExecBodySize)
	frame := Frame{Header: testHeader(TypeExec, len(body)), Body: body}
	writer := &chunkWriter{limit: 3}
	if err := WriteFrame(writer, frame); err != nil {
		t.Fatalf("short WriteFrame: %v", err)
	}
	got, err := ReadFrame(chunkReader{reader: bytes.NewReader(writer.buffer.Bytes()), limit: 2})
	if err != nil {
		t.Fatalf("short ReadFrame: %v", err)
	}
	if !reflect.DeepEqual(got, frame) {
		t.Fatalf("round trip = %#v, want %#v", got, frame)
	}
}

type zeroWriter struct{}

func (zeroWriter) Write([]byte) (int, error) { return 0, nil }

type impossibleWriter struct{}

func (impossibleWriter) Write(data []byte) (int, error) { return len(data) + 1, nil }

type errorWriter struct{ err error }

func (w errorWriter) Write([]byte) (int, error) { return 0, w.err }

func TestWriteFailures(t *testing.T) {
	frame := Frame{Header: testHeader(TypeHello, 0)}
	marker := errors.New("write failed")
	for _, test := range []struct {
		name   string
		writer io.Writer
		want   error
	}{
		{"zero progress", zeroWriter{}, io.ErrShortWrite},
		{"impossible count", impossibleWriter{}, io.ErrShortWrite},
		{"underlying error", errorWriter{err: marker}, marker},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := WriteFrame(test.writer, frame); !errors.Is(err, test.want) {
				t.Fatalf("WriteFrame error = %v, want %v", err, test.want)
			}
		})
	}
}

func TestBodyWriteFailureIsReported(t *testing.T) {
	marker := errors.New("body failed")
	writer := &failAfterWriter{remaining: HeaderSize, err: marker}
	body := patterned(13)
	err := WriteFrame(writer, Frame{Header: testHeader(TypeHello, len(body)), Body: body})
	if !errors.Is(err, marker) {
		t.Fatalf("WriteFrame error = %v, want %v", err, marker)
	}
}

type failAfterWriter struct {
	remaining int
	err       error
}

func (w *failAfterWriter) Write(data []byte) (int, error) {
	if w.remaining == 0 {
		return 0, w.err
	}
	written := len(data)
	if written > w.remaining {
		written = w.remaining
	}
	w.remaining -= written
	return written, nil
}

func TestNilEndpoints(t *testing.T) {
	if _, err := ReadFrame(nil); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("ReadFrame(nil) = %v", err)
	}
	if err := WriteFrame(nil, Frame{}); !errors.Is(err, ErrInvalidFrame) {
		t.Fatalf("WriteFrame(nil) = %v", err)
	}
}

func TestReadFrameOwnsBody(t *testing.T) {
	body := patterned(17)
	header := rawHeader(TypeHello, uint32(len(body)))
	wire := append(bytes.Clone(header), body...)
	frame, err := ReadFrame(bytes.NewReader(wire))
	if err != nil {
		t.Fatal(err)
	}
	wire[HeaderSize] ^= 0xff
	if !bytes.Equal(frame.Body, body) {
		t.Fatalf("body aliases input: got %x, want %x", frame.Body, body)
	}
}

func TestNetPipeFrame(t *testing.T) {
	left, right := net.Pipe()
	defer left.Close()
	defer right.Close()
	body := patterned(MaxResultBodySize)
	frame := Frame{Header: testHeader(TypeResult, len(body)), Body: body}
	written := make(chan error, 1)
	go func() { written <- WriteFrame(left, frame) }()
	if err := right.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err := ReadFrame(right)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}
	if err := <-written; err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}
	if !reflect.DeepEqual(got, frame) {
		t.Fatal("large net.Pipe frame changed in transit")
	}
}

func FuzzReadFrame(f *testing.F) {
	for _, messageType := range allTypes() {
		body := bodyFor(messageType)
		var wire bytes.Buffer
		if err := WriteFrame(&wire, Frame{Header: testHeader(messageType, len(body)), Body: body}); err != nil {
			f.Fatal(err)
		}
		f.Add(bytes.Clone(wire.Bytes()))
	}
	f.Add([]byte("not an LSIP frame"))

	f.Fuzz(func(t *testing.T, input []byte) {
		frame, err := ReadFrame(bytes.NewReader(input))
		if err != nil {
			return
		}
		var encoded bytes.Buffer
		if err := WriteFrame(&encoded, frame); err != nil {
			t.Fatalf("accepted frame cannot be written: %v", err)
		}
		again, err := ReadFrame(&encoded)
		if err != nil || !reflect.DeepEqual(again, frame) {
			t.Fatalf("accepted frame is not stable: %#v, %v", again, err)
		}
	})
}
