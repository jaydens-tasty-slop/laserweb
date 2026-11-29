package transport

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"laserweb/internal/brokeripc"
	"laserweb/internal/brokerservice"
	"laserweb/internal/brokertransport"
	"laserweb/internal/control"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
)

const socketPath = "/ws/v1/drives/" + control.DriveID + "/scsi"

var testMediaGeneration = control.Generation{
	0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
	0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
}

// sequenceReader is deterministic, concurrency-safe, and never exhausts.
// Every read advances the sequence so IDs and tickets remain distinct.
type sequenceReader struct {
	mu   sync.Mutex
	next byte
}

func (r *sequenceReader) Read(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := range p {
		r.next++
		if r.next == 0 {
			r.next++
		}
		p[i] = r.next
	}
	return len(p), nil
}

type failingReader struct{ err error }

func (r failingReader) Read([]byte) (int, error) { return 0, r.err }

type observedContext struct {
	context.Context
	observed chan struct{}
	once     sync.Once
}

func (c *observedContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.observed) })
	return c.Context.Done()
}

type executorFunc func(scsi.Command) scsi.Completion

func (f executorFunc) Execute(command scsi.Command) scsi.Completion { return f(command) }

type brokerStub struct {
	mu          sync.Mutex
	openFunc    func(context.Context, brokertransport.LeaseRequest) (brokertransport.Lease, error)
	executeFunc func(context.Context, uint64, protocol.Exec) (protocol.Result, error)
	closeFunc   func(context.Context) error
	opens       []brokertransport.LeaseRequest
	executes    []protocol.Exec
	messageIDs  []uint64
	closes      int
}

func (b *brokerStub) OpenLease(ctx context.Context, request brokertransport.LeaseRequest) (brokertransport.Lease, error) {
	b.mu.Lock()
	b.opens = append(b.opens, request)
	function := b.openFunc
	b.mu.Unlock()
	if function != nil {
		return function(ctx, request)
	}
	return brokertransport.Lease{
		SessionEpoch: request.SessionEpoch, Generation: request.ExpectedGeneration, LeaseID: request.LeaseID,
	}, nil
}

func (b *brokerStub) Execute(ctx context.Context, messageID uint64, request protocol.Exec) (protocol.Result, error) {
	b.mu.Lock()
	copyRequest := request
	copyRequest.CDB = bytes.Clone(request.CDB)
	b.executes = append(b.executes, copyRequest)
	b.messageIDs = append(b.messageIDs, messageID)
	function := b.executeFunc
	b.mu.Unlock()
	if function != nil {
		return function(ctx, messageID, request)
	}
	return brokerResult(request), nil
}

func (b *brokerStub) CloseLease(ctx context.Context) error {
	b.mu.Lock()
	b.closes++
	function := b.closeFunc
	b.mu.Unlock()
	if function != nil {
		return function(ctx)
	}
	return nil
}

func brokerResult(request protocol.Exec) protocol.Result {
	result := protocol.Result{
		Outcome: protocol.OutcomeIOCTLCompleted, RequestedTransferLength: request.TransferLength,
		ClientReadEpoch: request.ClientReadEpoch, SGTimeoutMS: request.TimeoutMS,
	}
	switch request.CDB[0] {
	case 0x12:
		result.Data = make([]byte, 36)
		result.Data[0] = 0x05
	case 0x25:
		result.Data = []byte{0, 0, 0, 15, 0, 0, 8, 0}
	case 0x28:
		result.Data = bytes.Repeat([]byte{request.CDB[5]}, int(request.TransferLength))
	}
	return result
}

type fixtureOptions struct {
	secure         bool
	epochRandom    io.Reader
	now            func() time.Time
	executor       Executor
	broker         Broker
	configure      func(*testFixture)
	machineMaxData uint32
	leaseTTL       time.Duration
	zeroGeneration bool
}

type testFixture struct {
	t          *testing.T
	server     *httptest.Server
	origin     string
	handler    *Handler
	store      *control.Store
	machine    *scsi.Machine
	fake       *scsi.FakeDevice
	session    control.Session
	lease      control.Lease
	ticket     control.Ticket
	generation control.Generation
}

func newFixture(t *testing.T, options fixtureOptions) *testFixture {
	t.Helper()

	var target http.Handler
	proxy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target.ServeHTTP(w, r)
	})
	server := httptest.NewUnstartedServer(proxy)
	if options.secure {
		server.StartTLS()
	} else {
		server.Start()
	}
	t.Cleanup(server.Close)

	maxData := options.machineMaxData
	if maxData == 0 {
		maxData = 8 * scsi.LogicalBlockSize
	}
	machine, err := scsi.NewMachine(maxData)
	if err != nil {
		t.Fatal(err)
	}
	generation := testMediaGeneration
	if options.zeroGeneration {
		generation = control.Generation{}
	} else if err := machine.BeginCandidate(scsi.Generation(generation)); err != nil {
		t.Fatal(err)
	}

	image := make([]byte, 16*int(scsi.LogicalBlockSize))
	for block := 0; block < 16; block++ {
		for offset := 0; offset < int(scsi.LogicalBlockSize); offset++ {
			image[block*int(scsi.LogicalBlockSize)+offset] = byte(block)
		}
	}
	fake, err := scsi.NewFakeDevice(image)
	if err != nil {
		t.Fatal(err)
	}

	store, err := control.New(control.Options{
		PairCode:            "12345678",
		Origin:              server.URL,
		Generation:          generation,
		AllowZeroGeneration: options.zeroGeneration,
		Random:              &sequenceReader{},
		Now:                 options.now,
		LeaseTTL:            options.leaseTTL,
	})
	if err != nil {
		t.Fatal(err)
	}
	session, err := store.Pair("12345678")
	if err != nil {
		t.Fatal(err)
	}
	lease, err := store.Acquire(session.ID, session.CSRF, generation)
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatal(err)
	}

	f := &testFixture{
		t: t, server: server, origin: server.URL, store: store, machine: machine,
		fake: fake, session: session, lease: lease, ticket: ticket, generation: generation,
	}
	if options.configure != nil {
		options.configure(f)
	}
	device := options.executor
	if device == nil && options.broker == nil {
		device = fake
	}
	epochRandom := options.epochRandom
	if epochRandom == nil {
		epochRandom = &sequenceReader{next: 0x80}
	}
	handler, err := New(Options{
		Origin: server.URL, Store: store, Machine: machine, Device: device, Broker: options.broker,
		Random: epochRandom, DevHTTP: !options.secure, Now: options.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.handler = handler
	target = handler
	return f
}

func (f *testFixture) dialOptions() *websocket.DialOptions {
	header := make(http.Header)
	header.Set("Origin", f.origin)
	header.Set("Sec-Fetch-Site", "same-origin")
	header.Set("Cookie", (&http.Cookie{
		Name: control.SessionCookieName(!f.serverIsTLS()), Value: f.session.ID,
	}).String())
	options := &websocket.DialOptions{
		HTTPHeader:   header,
		Subprotocols: []string{subprotocol},
	}
	if f.serverIsTLS() {
		options.HTTPClient = f.server.Client()
	}
	return options
}

func (f *testFixture) serverIsTLS() bool {
	return f.server.TLS != nil && len(f.server.TLS.Certificates) != 0
}

func (f *testFixture) dial(t *testing.T, options *websocket.DialOptions) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return websocket.Dial(ctx, f.server.URL+socketPath, options)
}

func (f *testFixture) connect(t *testing.T, ticket [32]byte) (*websocket.Conn, protocol.Header, *protocol.Ready) {
	t.Helper()
	connection, response, err := f.dial(t, f.dialOptions())
	if err != nil {
		status := 0
		if response != nil {
			status = response.StatusCode
		}
		t.Fatalf("dial failed (HTTP %d): %v", status, err)
	}
	t.Cleanup(func() { connection.CloseNow() })
	writeFrame(t, connection, protocol.Frame{Body: &protocol.Hello{Ticket: ticket}})
	frame := readFrame(t, connection)
	ready, ok := frame.Body.(*protocol.Ready)
	if !ok {
		t.Fatalf("first server frame is %T, want READY", frame.Body)
	}
	return connection, frame.Header, ready
}

func writeFrame(t *testing.T, connection *websocket.Conn, frame protocol.Frame) {
	t.Helper()
	raw, err := frame.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	writeRaw(t, connection, websocket.MessageBinary, raw)
}

func writeRaw(t *testing.T, connection *websocket.Conn, messageType websocket.MessageType, raw []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := connection.Write(ctx, messageType, raw); err != nil {
		t.Fatalf("write WebSocket message: %v", err)
	}
}

func readFrame(t *testing.T, connection *websocket.Conn) protocol.Frame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	messageType, raw, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read WebSocket message: %v", err)
	}
	if messageType != websocket.MessageBinary {
		t.Fatalf("message type = %v, want binary", messageType)
	}
	frame, err := protocol.ParseFrame(raw)
	if err != nil {
		t.Fatalf("parse server frame: %v", err)
	}
	return frame
}

func expectClose(t *testing.T, connection *websocket.Conn, want int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _, err := connection.Read(ctx)
	if got := int(websocket.CloseStatus(err)); got != want {
		t.Fatalf("close status = %d, want %d (error %v)", got, want, err)
	}
}

func waitForHandlerExit(t *testing.T, handler *Handler) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		handler.connectionsMu.Lock()
		active := len(handler.connections)
		handler.connectionsMu.Unlock()
		if active == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("WebSocket handler did not finish deferred cleanup")
		}
		time.Sleep(time.Millisecond)
	}
}

func execFrame(id uint64, ready protocol.Header, cdb []byte, direction protocol.DataDirection, transfer uint32) protocol.Frame {
	return protocol.Frame{
		Header: protocol.Header{
			MessageID: id, SessionEpoch: ready.SessionEpoch, MediaGeneration: ready.MediaGeneration,
		},
		Body: &protocol.Exec{
			Direction: direction, TimeoutMS: protocol.MinTimeoutMS,
			TransferLength: transfer, ClientReadEpoch: 99, CDB: append([]byte(nil), cdb...),
		},
	}
}

func execute(t *testing.T, connection *websocket.Conn, frame protocol.Frame) (protocol.Header, *protocol.Result) {
	t.Helper()
	writeFrame(t, connection, frame)
	response := readFrame(t, connection)
	result, ok := response.Body.(*protocol.Result)
	if !ok {
		t.Fatalf("response body = %T, want RESULT", response.Body)
	}
	if response.Header != frame.Header {
		t.Fatalf("RESULT header = %+v, want echo %+v", response.Header, frame.Header)
	}
	return response.Header, result
}

func inquiryFrame(id uint64, ready protocol.Header) protocol.Frame {
	return execFrame(id, ready, []byte{0x12, 0, 0, 0, 36, 0}, protocol.DirectionFromDevice, 36)
}

func turFrame(id uint64, ready protocol.Header) protocol.Frame {
	return execFrame(id, ready, []byte{0, 0, 0, 0, 0, 0}, protocol.DirectionNone, 0)
}

func capacityFrame(id uint64, ready protocol.Header) protocol.Frame {
	return execFrame(id, ready, []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, protocol.DirectionFromDevice, 8)
}

func gesnFrame(id uint64, ready protocol.Header) protocol.Frame {
	return execFrame(id, ready, []byte{0x4a, 1, 0, 0, 0x10, 0, 0, 0, 8, 0}, protocol.DirectionFromDevice, 8)
}

func read10Frame(id uint64, ready protocol.Header, lba uint32, blocks uint16) protocol.Frame {
	cdb := []byte{0x28, 0, byte(lba >> 24), byte(lba >> 16), byte(lba >> 8), byte(lba), 0, byte(blocks >> 8), byte(blocks), 0}
	return execFrame(id, ready, cdb, protocol.DirectionFromDevice, uint32(blocks)*scsi.LogicalBlockSize)
}

func probeReady(t *testing.T, connection *websocket.Conn, ready protocol.Header) uint64 {
	t.Helper()
	_, inquiry := execute(t, connection, inquiryFrame(1, ready))
	if inquiry.Outcome != protocol.OutcomeIOCTLCompleted || len(inquiry.Data) != 36 {
		t.Fatalf("INQUIRY result = %+v", inquiry)
	}
	_, tur := execute(t, connection, turFrame(2, ready))
	if tur.Outcome != protocol.OutcomeIOCTLCompleted || len(tur.Data) != 0 {
		t.Fatalf("TUR result = %+v", tur)
	}
	_, capacity := execute(t, connection, capacityFrame(3, ready))
	if capacity.Outcome != protocol.OutcomeIOCTLCompleted || len(capacity.Data) != 8 {
		t.Fatalf("READ CAPACITY result = %+v", capacity)
	}
	return 4
}

func TestNewValidatesOptionsAndOrigin(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	base := Options{
		Origin: f.origin, Store: f.store, Machine: f.machine, Device: f.fake,
		Random: &sequenceReader{}, DevHTTP: true,
	}

	missing := []struct {
		name string
		edit func(*Options)
	}{
		{"store", func(o *Options) { o.Store = nil }},
		{"machine", func(o *Options) { o.Machine = nil }},
		{"device", func(o *Options) { o.Device = nil }},
		{"random", func(o *Options) { o.Random = nil }},
	}
	for _, test := range missing {
		t.Run("missing_"+test.name, func(t *testing.T) {
			options := base
			test.edit(&options)
			if _, err := New(options); err == nil {
				t.Fatal("New accepted a missing required option")
			}
		})
	}
	brokerOnly := base
	brokerOnly.Device = nil
	brokerOnly.Broker = &brokerStub{}
	if _, err := New(brokerOnly); err != nil {
		t.Fatalf("New rejected broker-only backend: %v", err)
	}
	both := base
	both.Broker = &brokerStub{}
	if _, err := New(both); err == nil {
		t.Fatal("New accepted both device and broker backends")
	}

	badOrigins := []string{
		"%", "https://", "https://user@example.test", "https:opaque",
		"https://example.test/", "https://example.test?query", "https://example.test#fragment",
		"https://example.test?", "ftp://example.test", "http://example.test",
	}
	for _, origin := range badOrigins {
		t.Run(url.PathEscape(origin), func(t *testing.T) {
			options := base
			options.Origin = origin
			if _, err := New(options); err == nil {
				t.Fatalf("New accepted origin %q", origin)
			}
		})
	}

	other, err := scsi.NewMachine(f.machine.MaxDataIn())
	if err != nil {
		t.Fatal(err)
	}
	otherGeneration := testMediaGeneration
	otherGeneration[0]++
	if err := other.BeginCandidate(scsi.Generation(otherGeneration)); err != nil {
		t.Fatal(err)
	}
	mismatch := base
	mismatch.Machine = other
	if _, err := New(mismatch); err == nil {
		t.Fatal("New accepted mismatched control and SCSI generations")
	}

	secure := base
	secure.Origin = "https://example.test"
	secure.DevHTTP = false
	secure.Now = nil
	handler, err := New(secure)
	if err != nil {
		t.Fatalf("New rejected a secure origin: %v", err)
	}
	if handler.now == nil || handler.cookieName != control.SessionCookieName(false) {
		t.Fatal("New did not install secure defaults")
	}
}

func TestPreflightStrictMatrix(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	valid := func() *http.Request {
		request := httptest.NewRequest(http.MethodGet, f.origin+socketPath, nil)
		request.Header.Set("Origin", f.origin)
		request.Header.Set("Sec-Fetch-Site", "same-origin")
		request.Header.Set("Sec-WebSocket-Protocol", subprotocol)
		request.AddCookie(&http.Cookie{Name: control.SessionCookieName(true), Value: f.session.ID})
		return request
	}
	if got, ok := f.handler.preflight(valid()); !ok || got != f.session.ID {
		t.Fatalf("valid preflight = %q,%v", got, ok)
	}
	withoutFetch := valid()
	withoutFetch.Header.Del("Sec-Fetch-Site")
	if _, ok := f.handler.preflight(withoutFetch); !ok {
		t.Fatal("preflight rejected optional missing Sec-Fetch-Site")
	}

	tests := []struct {
		name string
		edit func(*http.Request)
	}{
		{"method", func(r *http.Request) { r.Method = http.MethodPost }},
		{"path", func(r *http.Request) { r.URL.Path = "/wrong" }},
		{"host", func(r *http.Request) { r.Host = "wrong.test" }},
		{"query", func(r *http.Request) { r.URL.RawQuery = "x=1" }},
		{"empty_query", func(r *http.Request) { r.URL.ForceQuery = true }},
		{"userinfo", func(r *http.Request) { r.URL.User = url.User("attacker") }},
		{"origin_missing", func(r *http.Request) { r.Header.Del("Origin") }},
		{"origin_wrong", func(r *http.Request) { r.Header.Set("Origin", "http://wrong.test") }},
		{"origin_duplicate", func(r *http.Request) { r.Header["Origin"] = []string{f.origin, f.origin} }},
		{"protocol_missing", func(r *http.Request) { r.Header.Del("Sec-WebSocket-Protocol") }},
		{"protocol_wrong", func(r *http.Request) { r.Header.Set("Sec-WebSocket-Protocol", "other") }},
		{"protocol_duplicate", func(r *http.Request) { r.Header["Sec-WebSocket-Protocol"] = []string{subprotocol, subprotocol} }},
		{"fetch_wrong", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }},
		{"fetch_duplicate", func(r *http.Request) { r.Header["Sec-Fetch-Site"] = []string{"same-origin", "same-origin"} }},
		{"cookie_missing", func(r *http.Request) { r.Header.Del("Cookie") }},
		{"cookie_duplicate", func(r *http.Request) {
			r.AddCookie(&http.Cookie{Name: control.SessionCookieName(true), Value: f.session.ID})
		}},
		{"cookie_invalid", func(r *http.Request) {
			r.Header.Del("Cookie")
			r.AddCookie(&http.Cookie{Name: control.SessionCookieName(true), Value: "invalid"})
		}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := valid()
			test.edit(request)
			if session, ok := f.handler.preflight(request); ok || session != "" {
				t.Fatalf("preflight accepted request: session=%q", session)
			}
		})
	}
}

func TestPreflightRequiresTLSOutsideDevelopment(t *testing.T) {
	f := newFixture(t, fixtureOptions{secure: true})
	request := httptest.NewRequest(http.MethodGet, f.origin+socketPath, nil)
	request.Host = stringsTrimHTTPS(f.origin)
	request.Header.Set("Origin", f.origin)
	request.Header.Set("Sec-WebSocket-Protocol", subprotocol)
	request.AddCookie(&http.Cookie{Name: control.SessionCookieName(false), Value: f.session.ID})
	request.TLS = nil // httptest infers TLS from an https request target.
	if _, ok := f.handler.preflight(request); ok {
		t.Fatal("preflight accepted cleartext for a secure handler")
	}
	request.TLS = &tls.ConnectionState{}
	if _, ok := f.handler.preflight(request); !ok {
		t.Fatal("preflight rejected an otherwise-valid TLS request")
	}

	connection, readyHeader, ready := f.connect(t, f.ticket.Bytes)
	if readyHeader.SessionEpoch == 0 || ready.MaxDataInBytes != f.machine.MaxDataIn() {
		t.Fatalf("TLS READY = %+v / %+v", readyHeader, ready)
	}
	connection.CloseNow()
}

func stringsTrimHTTPS(origin string) string {
	parsed, _ := url.Parse(origin)
	return parsed.Host
}

func TestServeHTTPRejectsPreflightAndNonUpgrade(t *testing.T) {
	f := newFixture(t, fixtureOptions{})

	request := httptest.NewRequest(http.MethodGet, f.origin+"/wrong", nil)
	recorder := httptest.NewRecorder()
	f.handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("bad preflight status = %d, want 403", recorder.Code)
	}

	request = httptest.NewRequest(http.MethodGet, f.origin+socketPath, nil)
	request.Header.Set("Origin", f.origin)
	request.Header.Set("Sec-WebSocket-Protocol", subprotocol)
	request.AddCookie(&http.Cookie{Name: control.SessionCookieName(true), Value: f.session.ID})
	recorder = httptest.NewRecorder()
	f.handler.ServeHTTP(recorder, request)
	if recorder.Code == http.StatusSwitchingProtocols {
		t.Fatal("plain HTTP request unexpectedly upgraded")
	}
}

func TestWebSocketProbeAndReadFlow(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, readyHeader, ready := f.connect(t, f.ticket.Bytes)

	if readyHeader.MessageID != 0 || readyHeader.SessionEpoch == 0 ||
		readyHeader.MediaGeneration != protocol.Generation(f.generation) {
		t.Fatalf("READY header = %+v", readyHeader)
	}
	if ready.MaxCDBLength != protocol.MaxCDBLength || ready.MaxSenseLength != protocol.MaxSenseLength ||
		ready.MaxOutstanding != 1 || ready.MaxDataInBytes != f.machine.MaxDataIn() ||
		ready.MaxAggregateBytes != f.machine.MaxDataIn() || ready.MinTimeoutMS != protocol.MinTimeoutMS ||
		ready.MaxTimeoutMS != protocol.MaxReadTimeoutMS || ready.PolicyProfile != protocol.ProfilePlaybackReadOnly ||
		ready.FeatureFlags != 0 || ready.PolicyRevision != policyRevision {
		t.Fatalf("READY body = %+v", ready)
	}

	nextID := probeReady(t, connection, readyHeader)
	_, read := execute(t, connection, read10Frame(nextID, readyHeader, 2, 2))
	if read.Outcome != protocol.OutcomeIOCTLCompleted || read.RequestedTransferLength != 2*scsi.LogicalBlockSize ||
		read.ClientReadEpoch != 99 || read.Residual != 0 || len(read.Data) != 2*int(scsi.LogicalBlockSize) {
		t.Fatalf("READ(10) result = %+v", read)
	}
	if !bytes.Equal(read.Data[:scsi.LogicalBlockSize], bytes.Repeat([]byte{2}, int(scsi.LogicalBlockSize))) ||
		!bytes.Equal(read.Data[scsi.LogicalBlockSize:], bytes.Repeat([]byte{3}, int(scsi.LogicalBlockSize))) {
		t.Fatal("READ(10) returned the wrong fake image blocks")
	}
	if got := len(f.fake.Calls()); got != 4 {
		t.Fatalf("fake call count = %d, want 4", got)
	}
}

func TestBrokerProbeAndReadFlowPreservesCorrelation(t *testing.T) {
	broker := &brokerStub{}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, readyHeader, _ := f.connect(t, f.ticket.Bytes)
	nextID := probeReady(t, connection, readyHeader)
	_, read := execute(t, connection, read10Frame(nextID, readyHeader, 2, 2))
	if read.Outcome != protocol.OutcomeIOCTLCompleted || len(read.Data) != 2*int(scsi.LogicalBlockSize) || read.Data[0] != 2 {
		t.Fatalf("broker READ(10) = %+v", read)
	}

	broker.mu.Lock()
	if len(broker.opens) != 1 || broker.opens[0].SessionEpoch != readyHeader.SessionEpoch ||
		broker.opens[0].ExpectedGeneration != readyHeader.MediaGeneration || broker.opens[0].LeaseID == ([16]byte{}) {
		broker.mu.Unlock()
		t.Fatalf("broker lease opens = %+v", broker.opens)
	}
	if len(broker.executes) != 4 || !bytes.Equal(broker.executes[3].CDB, read10Frame(nextID, readyHeader, 2, 2).Body.(*protocol.Exec).CDB) ||
		!bytes.Equal([]byte{byte(broker.messageIDs[0]), byte(broker.messageIDs[1]), byte(broker.messageIDs[2]), byte(broker.messageIDs[3])}, []byte{1, 2, 3, 4}) {
		broker.mu.Unlock()
		t.Fatalf("broker executions ids=%v requests=%+v", broker.messageIDs, broker.executes)
	}
	broker.mu.Unlock()

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for {
		broker.mu.Lock()
		closed := broker.closes
		broker.mu.Unlock()
		if closed == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("broker lease was not closed with the WebSocket")
		}
		time.Sleep(time.Millisecond)
	}
	if calls := f.fake.Calls(); len(calls) != 0 {
		t.Fatalf("broker path reached in-process fake: %d calls", len(calls))
	}
}

func TestWSSThroughRealBrokerTransportAndService(t *testing.T) {
	address := &net.UnixAddr{Name: filepath.Join(t.TempDir(), "broker.sock"), Net: "unix"}
	listener, err := net.ListenUnix("unix", address)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	image := make([]byte, 16*int(scsi.LogicalBlockSize))
	for block := 0; block < 16; block++ {
		for offset := 0; offset < int(scsi.LogicalBlockSize); offset++ {
			image[block*int(scsi.LogicalBlockSize)+offset] = byte(block)
		}
	}
	adapter, err := scsi.NewFakeDevice(image)
	if err != nil {
		t.Fatal(err)
	}
	brokerMachine, err := scsi.NewMachine(8 * scsi.LogicalBlockSize)
	if err != nil {
		t.Fatal(err)
	}
	service, err := brokerservice.New(brokerservice.Options{
		Machine: brokerMachine, Adapter: adapter,
		Random: bytes.NewReader(bytes.Repeat([]byte{0x5a}, 64)),
	})
	if err != nil {
		t.Fatal(err)
	}
	handshake := brokeripc.Handshake{
		BuildID: [32]byte{1}, SchemaHash: [32]byte{2}, PolicyHash: [32]byte{3},
		ValidatorHash: [32]byte{4}, DriveIdentityHash: [32]byte{5}, PolicyRevision: 1,
		MaximumFrameSize: brokeripc.MaxFrameSize, MaximumDataInBytes: 8 * scsi.LogicalBlockSize,
	}
	credentials := brokertransport.Credentials{UID: uint32(os.Getuid()), GID: uint32(os.Getgid())}
	serverErrors := make(chan error, 1)
	go func() {
		connection, acceptErr := listener.AcceptUnix()
		if acceptErr != nil {
			serverErrors <- acceptErr
			return
		}
		_ = listener.Close()
		serverErrors <- brokertransport.Serve(context.Background(), connection, brokertransport.Config{
			Handshake: handshake, NonceSource: bytes.NewReader(bytes.Repeat([]byte{0x6b}, 16)), Peer: credentials,
		}, service)
	}()
	clientConnection, err := net.DialUnix("unix", nil, address)
	if err != nil {
		t.Fatal(err)
	}
	client, err := brokertransport.NewClient(context.Background(), clientConnection, brokertransport.Config{
		Handshake: handshake, NonceSource: bytes.NewReader(bytes.Repeat([]byte{0x7c}, 16)), Peer: credentials,
		ExpectedPeerBuildID: handshake.BuildID,
	})
	if err != nil {
		t.Fatal(err)
	}

	f := newFixture(t, fixtureOptions{
		secure: true, broker: client, zeroGeneration: true, machineMaxData: 8 * scsi.LogicalBlockSize,
	})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	nextID := probeReady(t, connection, ready)
	_, read := execute(t, connection, read10Frame(nextID, ready, 2, 2))
	if read.Outcome != protocol.OutcomeIOCTLCompleted || len(read.Data) != 2*int(scsi.LogicalBlockSize) ||
		read.Data[0] != 2 || read.Data[scsi.LogicalBlockSize] != 3 {
		t.Fatalf("end-to-end READ = %+v", read)
	}
	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}
	waitForHandlerExit(t, f.handler)
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatalf("lease cleanup retained daemon generation store=%x machine=%x", f.store.Generation(), f.machine.Generation())
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-serverErrors:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("broker transport did not stop after client close")
	}
	if !brokerMachine.Generation().IsZero() {
		t.Fatalf("lease cleanup retained broker generation %x", brokerMachine.Generation())
	}
	if calls := adapter.Calls(); len(calls) != 4 {
		t.Fatalf("end-to-end adapter calls = %d, want 4", len(calls))
	}
}

func TestBrokerLeaseCloseReservationBlocksReplacement(t *testing.T) {
	var stateMu sync.Mutex
	active := false
	closeCalls := 0
	closeStarted := make(chan struct{})
	allowClose := make(chan struct{})
	broker := &brokerStub{}
	broker.openFunc = func(_ context.Context, request brokertransport.LeaseRequest) (brokertransport.Lease, error) {
		stateMu.Lock()
		defer stateMu.Unlock()
		if active {
			return brokertransport.Lease{}, errors.New("replacement opened before prior close")
		}
		active = true
		return brokertransport.Lease{
			SessionEpoch: request.SessionEpoch, Generation: request.ExpectedGeneration, LeaseID: request.LeaseID,
		}, nil
	}
	broker.closeFunc = func(context.Context) error {
		stateMu.Lock()
		closeCalls++
		call := closeCalls
		stateMu.Unlock()
		if call == 1 {
			close(closeStarted)
			<-allowClose
		}
		stateMu.Lock()
		active = false
		stateMu.Unlock()
		return nil
	}

	f := newFixture(t, fixtureOptions{broker: broker})
	first, _, _ := f.connect(t, f.ticket.Bytes)
	if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
		t.Fatal(err)
	}
	f.handler.RevokeLease(f.lease.ID)
	expectClose(t, first, protocol.CloseLeaseLoss)
	select {
	case <-closeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("old WebSocket did not begin broker lease close")
	}

	if _, err := f.store.Acquire(f.session.ID, f.session.CSRF, f.generation); !errors.Is(err, control.ErrDriveBusy) {
		t.Fatalf("Acquire(during broker close) error = %v, want %v", err, control.ErrDriveBusy)
	}
	broker.mu.Lock()
	opensWhileClosing := len(broker.opens)
	broker.mu.Unlock()
	if opensWhileClosing != 1 {
		t.Fatalf("broker opens while prior close was blocked = %d, want 1", opensWhileClosing)
	}
	close(allowClose)
	waitForHandlerExit(t, f.handler)
	if _, err := f.store.Acquire(f.session.ID, f.session.CSRF, f.generation); !errors.Is(err, control.ErrGeneration) {
		t.Fatalf("Acquire(with invalidated generation) error = %v, want %v", err, control.ErrGeneration)
	}
	broker.mu.Lock()
	finalOpens := len(broker.opens)
	finalCloses := broker.closes
	broker.mu.Unlock()
	if finalOpens != 1 || finalCloses != 1 {
		t.Fatalf("broker lifecycle after close: opens=%d closes=%d, want 1 each", finalOpens, finalCloses)
	}
	first.CloseNow()
}

func TestRevokeLeaseAndWaitIncludesBrokerCloseAndGenerationInvalidation(t *testing.T) {
	closeStarted := make(chan struct{})
	allowClose := make(chan struct{})
	broker := &brokerStub{closeFunc: func(context.Context) error {
		close(closeStarted)
		<-allowClose
		return nil
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, _, _ := f.connect(t, f.ticket.Bytes)
	if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
		t.Fatal(err)
	}

	waitResult := make(chan error, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() { waitResult <- f.handler.RevokeLeaseAndWait(ctx, f.lease.ID) }()
	expectClose(t, connection, protocol.CloseLeaseLoss)
	select {
	case <-closeStarted:
	case <-time.After(time.Second):
		t.Fatal("revoked handler did not begin broker close")
	}
	select {
	case err := <-waitResult:
		t.Fatalf("RevokeLeaseAndWait returned before broker close: %v", err)
	default:
	}
	if f.store.Generation() != f.generation || f.machine.Generation() != scsi.Generation(f.generation) {
		t.Fatalf("generation changed before broker close completed: store=%x machine=%x", f.store.Generation(), f.machine.Generation())
	}

	close(allowClose)
	select {
	case err := <-waitResult:
		if err != nil {
			t.Fatalf("RevokeLeaseAndWait() error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("RevokeLeaseAndWait did not return after broker close")
	}
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatalf("wait returned before generation invalidation: store=%x machine=%x", f.store.Generation(), f.machine.Generation())
	}
}

func TestRevokeLeaseAndWaitCancellationDoesNotForgetInFlightExecution(t *testing.T) {
	executeStarted := make(chan struct{})
	allowExecute := make(chan struct{})
	closeCalled := make(chan struct{})
	broker := &brokerStub{
		executeFunc: func(_ context.Context, _ uint64, request protocol.Exec) (protocol.Result, error) {
			close(executeStarted)
			<-allowExecute
			return brokerResult(request), nil
		},
		closeFunc: func(context.Context) error {
			close(closeCalled)
			return nil
		},
	}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	writeFrame(t, connection, inquiryFrame(1, ready))
	select {
	case <-executeStarted:
	case <-time.After(time.Second):
		t.Fatal("broker execution did not start")
	}
	if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Acquire(f.session.ID, f.session.CSRF, f.generation); !errors.Is(err, control.ErrDriveBusy) {
		t.Fatalf("Acquire(during revoked execution) error = %v, want %v", err, control.ErrDriveBusy)
	}

	waitContext, cancelWait := context.WithCancel(context.Background())
	waitResult := make(chan error, 1)
	go func() { waitResult <- f.handler.RevokeLeaseAndWait(waitContext, f.lease.ID) }()
	expectClose(t, connection, protocol.CloseLeaseLoss)
	completionContext, cancelCompletion := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelCompletion()
	observedCompletion := &observedContext{Context: completionContext, observed: make(chan struct{})}
	completionResult := make(chan error, 1)
	go func() { completionResult <- f.handler.RevokeLeaseAndWait(observedCompletion, f.lease.ID) }()
	select {
	case <-observedCompletion.observed:
	case <-time.After(time.Second):
		t.Fatal("second waiter did not begin waiting on the same handler")
	}
	cancelWait()
	select {
	case err := <-waitResult:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("RevokeLeaseAndWait cancellation error = %v, want %v", err, context.Canceled)
		}
	case <-time.After(time.Second):
		t.Fatal("RevokeLeaseAndWait ignored cancellation")
	}
	select {
	case <-closeCalled:
		t.Fatal("broker lease closed while synchronous execution was blocked")
	default:
	}
	select {
	case err := <-completionResult:
		t.Fatalf("live waiter returned while synchronous execution was blocked: %v", err)
	default:
	}
	f.handler.connectionsMu.Lock()
	tracked := len(f.handler.connections)
	f.handler.connectionsMu.Unlock()
	if tracked != 1 {
		t.Fatalf("cancelled wait forgot active handler: tracked=%d", tracked)
	}

	close(allowExecute)
	select {
	case err := <-completionResult:
		if err != nil {
			t.Fatalf("live RevokeLeaseAndWait() error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("live waiter did not finish after execution cleanup")
	}
	select {
	case <-closeCalled:
	case <-time.After(time.Second):
		t.Fatal("broker lease did not close after execution returned")
	}
	waitForHandlerExit(t, f.handler)
	broker.mu.Lock()
	closeCount := broker.closes
	broker.mu.Unlock()
	if closeCount != 1 {
		t.Fatalf("concurrent waiters caused %d broker closes, want 1", closeCount)
	}
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatalf("post-execution cleanup retained generation: store=%x machine=%x", f.store.Generation(), f.machine.Generation())
	}
}

func TestBrokerCandidateGenerationIsUserInitiatedAndLeaseScoped(t *testing.T) {
	candidate := protocol.Generation{9, 8, 7, 6, 5, 4, 3, 2, 1, 1, 2, 3, 4, 5, 6, 7}
	broker := &brokerStub{openFunc: func(_ context.Context, request brokertransport.LeaseRequest) (brokertransport.Lease, error) {
		if !request.ExpectedGeneration.IsZero() {
			return brokertransport.Lease{}, errors.New("initial user lease did not propose zero generation")
		}
		return brokertransport.Lease{SessionEpoch: request.SessionEpoch, Generation: candidate, LeaseID: request.LeaseID}, nil
	}}
	f := newFixture(t, fixtureOptions{broker: broker, zeroGeneration: true})
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatal("physical fixture created candidate before WebSocket authorization")
	}
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	if ready.MediaGeneration != candidate || protocol.Generation(f.store.Generation()) != candidate ||
		protocol.Generation(f.machine.Generation()) != candidate {
		t.Fatalf("candidate generations ready=%x store=%x machine=%x", ready.MediaGeneration, f.store.Generation(), f.machine.Generation())
	}
	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		if time.Now().After(deadline) {
			t.Fatalf("physical lease close retained generation store=%x machine=%x", f.store.Generation(), f.machine.Generation())
		}
		time.Sleep(time.Millisecond)
	}
}

func TestBrokerLeaseFailureClosesBeforeReady(t *testing.T) {
	broker := &brokerStub{openFunc: func(context.Context, brokertransport.LeaseRequest) (brokertransport.Lease, error) {
		return brokertransport.Lease{}, errors.New("broker unavailable")
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, _, err := f.dial(t, f.dialOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.CloseNow()
	writeFrame(t, connection, protocol.Frame{Body: &protocol.Hello{Ticket: f.ticket.Bytes}})
	expectClose(t, connection, protocol.CloseBrokerFault)
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.opens) != 1 || broker.closes != 0 || len(broker.executes) != 0 {
		t.Fatalf("broker calls after failed open: opens=%d closes=%d executes=%d", len(broker.opens), broker.closes, len(broker.executes))
	}
}

func TestBrokerExecutionFailureReturnsTerminalMetadata(t *testing.T) {
	brokerSense := []byte{1, 2, 3}
	brokerData := []byte{4, 5, 6}
	broker := &brokerStub{executeFunc: func(context.Context, uint64, protocol.Exec) (protocol.Result, error) {
		return protocol.Result{Sense: brokerSense, Data: brokerData}, errors.New("LSIP failed")
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	_, result := execute(t, connection, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeTransportFailed || result.TransportCode != protocol.TransportBrokerProtocolError ||
		result.RequestedTransferLength != 36 || result.ClientReadEpoch != 99 || result.SGTimeoutMS != protocol.MinTimeoutMS {
		t.Fatalf("broker failure result = %+v", result)
	}
	eventFrame := readFrame(t, connection)
	event, ok := eventFrame.Body.(*protocol.Event)
	if !ok || event.Code != protocol.EventMediaChanged || !eventFrame.Header.MediaGeneration.IsZero() {
		t.Fatalf("broker failure event = %+v", eventFrame)
	}
	expectClose(t, connection, protocol.CloseBrokerFault)
	waitForHandlerExit(t, f.handler)
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatal("broker failure retained generation authority")
	}
	if !allZeroBytes(brokerSense) || !allZeroBytes(brokerData) {
		t.Fatalf("broker-owned error result was not cleared: sense=%x data=%x", brokerSense, brokerData)
	}
}

func TestBrokerInternalFailureUsesBrokerFaultClose(t *testing.T) {
	broker := &brokerStub{executeFunc: func(_ context.Context, _ uint64, request protocol.Exec) (protocol.Result, error) {
		return protocol.Result{
			Outcome:                 protocol.OutcomeInternalFailed,
			RequestedTransferLength: request.TransferLength,
			ClientReadEpoch:         request.ClientReadEpoch,
		}, nil
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	_, result := execute(t, connection, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeInternalFailed {
		t.Fatalf("broker internal result = %+v", result)
	}
	expectClose(t, connection, protocol.CloseBrokerFault)
	waitForHandlerExit(t, f.handler)
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatal("broker internal failure retained generation authority")
	}
}

func allZeroBytes(data []byte) bool {
	for _, value := range data {
		if value != 0 {
			return false
		}
	}
	return true
}

func TestBrokerValidatorDisagreementFailsClosed(t *testing.T) {
	broker := &brokerStub{executeFunc: func(_ context.Context, _ uint64, request protocol.Exec) (protocol.Result, error) {
		return protocol.Result{
			Outcome: protocol.OutcomePolicyRejected, PolicyCode: protocol.PolicyOpcodeDenied,
			RequestedTransferLength: request.TransferLength, ClientReadEpoch: request.ClientReadEpoch,
		}, nil
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	writeFrame(t, connection, inquiryFrame(1, ready))
	expectClose(t, connection, protocol.CloseBrokerFault)
	waitForHandlerExit(t, f.handler)
	if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
		t.Fatal("validator disagreement retained generation authority")
	}
}

func TestBrokerTransportResultInvalidatesGeneration(t *testing.T) {
	broker := &brokerStub{executeFunc: func(_ context.Context, _ uint64, request protocol.Exec) (protocol.Result, error) {
		return protocol.Result{
			Outcome: protocol.OutcomeTransportFailed, TransportCode: protocol.TransportDeviceRemoved,
			OSErrno: 19, SGTimeoutMS: request.TimeoutMS,
			RequestedTransferLength: request.TransferLength, ClientReadEpoch: request.ClientReadEpoch,
		}, nil
	}}
	f := newFixture(t, fixtureOptions{broker: broker})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	_, result := execute(t, connection, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeTransportFailed || result.TransportCode != protocol.TransportDeviceRemoved {
		t.Fatalf("transport result = %+v", result)
	}
	if _, ok := readFrame(t, connection).Body.(*protocol.Event); !ok {
		t.Fatal("missing invalidation event")
	}
	expectClose(t, connection, protocol.CloseGenerationChange)
}

func TestPolicyRejectionAndDenialLimit(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	denied := turFrame(1, ready) // Candidate state admits only INQUIRY.
	for id := uint64(1); id <= maxPolicyDenials; id++ {
		denied.Header.MessageID = id
		_, result := execute(t, connection, denied)
		if result.Outcome != protocol.OutcomePolicyRejected ||
			result.PolicyCode != protocol.PolicyStatePreconditionFailed || result.SGTimeoutMS != 0 {
			t.Fatalf("denial %d = %+v", id, result)
		}
	}
	if calls := f.fake.Calls(); len(calls) != 0 {
		t.Fatalf("policy denials reached executor: %d calls", len(calls))
	}
	expectClose(t, connection, protocol.CloseResourceLimit)
}

func TestOpcodePolicyRejectionDoesNotCloseSession(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	frame := execFrame(1, ready, []byte{0xff, 0, 0, 0, 0, 0}, protocol.DirectionNone, 0)
	_, result := execute(t, connection, frame)
	if result.Outcome != protocol.OutcomePolicyRejected || result.PolicyCode != protocol.PolicyOpcodeDenied {
		t.Fatalf("opcode denial = %+v", result)
	}
	_, inquiry := execute(t, connection, inquiryFrame(2, ready))
	if inquiry.Outcome != protocol.OutcomeIOCTLCompleted {
		t.Fatalf("valid command after denial = %+v", inquiry)
	}
}

func TestHelloFailures(t *testing.T) {
	tests := []struct {
		name string
		act  func(*testing.T, *testFixture, *websocket.Conn)
		want int
	}{
		{
			name: "text",
			act: func(t *testing.T, _ *testFixture, c *websocket.Conn) {
				writeRaw(t, c, websocket.MessageText, []byte("hello"))
			},
			want: protocol.CloseProtocolViolation,
		},
		{
			name: "malformed",
			act: func(t *testing.T, _ *testFixture, c *websocket.Conn) {
				writeRaw(t, c, websocket.MessageBinary, []byte("bad"))
			},
			want: protocol.CloseProtocolViolation,
		},
		{
			name: "wrong_type",
			act: func(t *testing.T, f *testFixture, c *websocket.Conn) {
				generation := protocol.Generation(f.generation)
				writeFrame(t, c, protocol.Frame{
					Header: protocol.Header{MessageID: 1, SessionEpoch: 1, MediaGeneration: generation},
					Body:   &protocol.Cancel{TargetMessageID: 1, ClientReadEpoch: 1},
				})
			},
			want: protocol.CloseAuthentication,
		},
		{
			name: "bad_ticket",
			act: func(t *testing.T, _ *testFixture, c *websocket.Conn) {
				var ticket [32]byte
				ticket[0] = 1
				writeFrame(t, c, protocol.Frame{Body: &protocol.Hello{Ticket: ticket}})
			},
			want: protocol.CloseAuthentication,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t, fixtureOptions{})
			connection, _, err := f.dial(t, f.dialOptions())
			if err != nil {
				t.Fatal(err)
			}
			defer connection.CloseNow()
			test.act(t, f, connection)
			expectClose(t, connection, test.want)
		})
	}
}

func TestInboundMessageLimitUsesStandardCloseCode(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, _, err := f.dial(t, f.dialOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.CloseNow()
	writeRaw(t, connection, websocket.MessageBinary, make([]byte, maxClientFrame+1))
	expectClose(t, connection, int(websocket.StatusMessageTooBig))

	// Rejection occurs before HELLO/ticket consumption or executor access.
	valid, _, _ := f.connect(t, f.ticket.Bytes)
	valid.CloseNow()
	if len(f.fake.Calls()) != 0 {
		t.Fatalf("oversized pre-auth message reached executor: %d calls", len(f.fake.Calls()))
	}
}

func TestEpochEntropyFailureClosesAuthenticatedHello(t *testing.T) {
	sentinel := errors.New("entropy unavailable")
	f := newFixture(t, fixtureOptions{epochRandom: failingReader{err: sentinel}})
	connection, _, err := f.dial(t, f.dialOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.CloseNow()
	writeFrame(t, connection, protocol.Frame{Body: &protocol.Hello{Ticket: f.ticket.Bytes}})
	expectClose(t, connection, protocol.CloseBrokerFault)
}

func TestClientFrameValidation(t *testing.T) {
	tests := []struct {
		name string
		act  func(*testing.T, *websocket.Conn, protocol.Header)
	}{
		{
			name: "text",
			act: func(t *testing.T, c *websocket.Conn, _ protocol.Header) {
				writeRaw(t, c, websocket.MessageText, []byte("not binary"))
			},
		},
		{
			name: "malformed",
			act: func(t *testing.T, c *websocket.Conn, _ protocol.Header) {
				writeRaw(t, c, websocket.MessageBinary, []byte("bad"))
			},
		},
		{
			name: "wrong_epoch",
			act: func(t *testing.T, c *websocket.Conn, ready protocol.Header) {
				frame := inquiryFrame(1, ready)
				frame.Header.SessionEpoch++
				writeFrame(t, c, frame)
			},
		},
		{
			name: "wrong_generation",
			act: func(t *testing.T, c *websocket.Conn, ready protocol.Header) {
				frame := inquiryFrame(1, ready)
				frame.Header.MediaGeneration[0]++
				writeFrame(t, c, frame)
			},
		},
		{
			name: "zero_id",
			act: func(t *testing.T, c *websocket.Conn, ready protocol.Header) {
				raw, err := inquiryFrame(1, ready).MarshalBinary()
				if err != nil {
					t.Fatal(err)
				}
				for i := 16; i < 24; i++ {
					raw[i] = 0
				}
				writeRaw(t, c, websocket.MessageBinary, raw)
			},
		},
		{
			name: "server_only_type",
			act: func(t *testing.T, c *websocket.Conn, ready protocol.Header) {
				writeFrame(t, c, protocol.Frame{
					Header: protocol.Header{SessionEpoch: ready.SessionEpoch, MediaGeneration: ready.MediaGeneration},
					Body: &protocol.Ready{
						MaxCDBLength: protocol.MaxCDBLength, MaxSenseLength: protocol.MaxSenseLength,
						MaxOutstanding: 1, MaxDataInBytes: scsi.LogicalBlockSize,
						MaxAggregateBytes: scsi.LogicalBlockSize, MinTimeoutMS: protocol.MinTimeoutMS,
						MaxTimeoutMS: protocol.MaxReadTimeoutMS, PolicyProfile: protocol.ProfilePlaybackReadOnly,
					},
				})
			},
		},
		{
			name: "replayed_id",
			act: func(t *testing.T, c *websocket.Conn, ready protocol.Header) {
				cancel := protocol.Frame{
					Header: protocol.Header{MessageID: 1, SessionEpoch: ready.SessionEpoch, MediaGeneration: ready.MediaGeneration},
					Body:   &protocol.Cancel{TargetMessageID: 123, ClientReadEpoch: 99},
				}
				writeFrame(t, c, cancel)
				writeFrame(t, c, cancel)
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t, fixtureOptions{})
			connection, ready, _ := f.connect(t, f.ticket.Bytes)
			test.act(t, connection, ready)
			expectClose(t, connection, protocol.CloseProtocolViolation)
		})
	}
}

func TestTicketReplayAndSocketBinding(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	first, ready, _ := f.connect(t, f.ticket.Bytes)

	replay, _, err := f.dial(t, f.dialOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer replay.CloseNow()
	writeFrame(t, replay, protocol.Frame{Body: &protocol.Hello{Ticket: f.ticket.Bytes}})
	expectClose(t, replay, protocol.CloseAuthentication)

	secondTicket, err := f.store.MintTicket(f.session.ID, f.session.CSRF, f.lease.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := f.dial(t, f.dialOptions())
	if err != nil {
		t.Fatal(err)
	}
	defer second.CloseNow()
	writeFrame(t, second, protocol.Frame{Body: &protocol.Hello{Ticket: secondTicket.Bytes}})
	expectClose(t, second, protocol.CloseAuthentication)

	_, result := execute(t, first, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeIOCTLCompleted {
		t.Fatalf("first socket lost ownership: %+v", result)
	}
	if err := first.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatalf("close first socket: %v", err)
	}

	thirdTicket, err := f.store.MintTicket(f.session.ID, f.session.CSRF, f.lease.ID)
	if err != nil {
		t.Fatal(err)
	}
	third, thirdReady, _ := f.connect(t, thirdTicket.Bytes)
	if thirdReady.SessionEpoch == 0 {
		t.Fatal("reconnected socket did not receive READY")
	}
	third.CloseNow()
}

func TestStaleGenerationResultThenClose(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	f.machine.Invalidate()

	_, result := execute(t, connection, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeStaleGeneration || result.PolicyCode != protocol.PolicyNone {
		t.Fatalf("stale result = %+v", result)
	}
	eventFrame := readFrame(t, connection)
	if event, ok := eventFrame.Body.(*protocol.Event); !ok || event.Code != protocol.EventMediaChanged ||
		eventFrame.Header.SessionEpoch != ready.SessionEpoch || !eventFrame.Header.MediaGeneration.IsZero() {
		t.Fatalf("stale-generation event = %+v / %T %+v", eventFrame.Header, eventFrame.Body, event)
	}
	expectClose(t, connection, protocol.CloseGenerationChange)
	if !f.store.Generation().IsZero() {
		t.Fatalf("control generation survived stale machine state: %x", f.store.Generation())
	}
}

func TestGenerationInvalidationWritesResultEventCloseInOrder(t *testing.T) {
	tests := []struct {
		name          string
		completion    scsi.Completion
		want          protocol.Outcome
		wantTransport protocol.TransportCode
	}{
		{
			name:          "transport_failure",
			completion:    scsi.Completion{},
			want:          protocol.OutcomeTransportFailed,
			wantTransport: protocol.TransportIOCTLFailed,
		},
		{
			name: "inconsistent_completion",
			completion: scsi.Completion{
				IoctlCompleted: true, Data: []byte{1},
			},
			want:          protocol.OutcomeTransportFailed,
			wantTransport: protocol.TransportResultInconsistent,
		},
		{
			name:          "impossible_residual",
			completion:    scsi.Completion{IoctlCompleted: true, Residual: -1},
			want:          protocol.OutcomeTransportFailed,
			wantTransport: protocol.TransportImpossibleResidual,
		},
		{
			name: "unit_attention",
			completion: scsi.Completion{
				IoctlCompleted: true, Status: 2, MaskedStatus: 1, DriverStatus: 8,
				Sense: []byte{0x70, 0, 0x06, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x28, 0, 0, 0, 0, 0},
			},
			want: protocol.OutcomeIOCTLCompleted,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t, fixtureOptions{})
			connection, ready, _ := f.connect(t, f.ticket.Bytes)
			f.fake.QueueCompletion(test.completion)
			request := inquiryFrame(1, ready)
			writeFrame(t, connection, request)

			resultFrame := readFrame(t, connection)
			result, ok := resultFrame.Body.(*protocol.Result)
			if !ok || result.Outcome != test.want || resultFrame.Header != request.Header {
				t.Fatalf("first frame = %+v / %T %+v", resultFrame.Header, resultFrame.Body, result)
			}
			if test.want == protocol.OutcomeTransportFailed &&
				(result.TransportCode != test.wantTransport || result.SGTimeoutMS != protocol.MinTimeoutMS) {
				t.Fatalf("transport result = %+v", result)
			}

			eventFrame := readFrame(t, connection)
			event, ok := eventFrame.Body.(*protocol.Event)
			if !ok || event.Code != protocol.EventMediaChanged || event.Reason != protocol.ReasonStateUncertain {
				t.Fatalf("second frame = %T %+v", eventFrame.Body, event)
			}
			if eventFrame.Header.MessageID != 1 || eventFrame.Header.SessionEpoch != ready.SessionEpoch ||
				!eventFrame.Header.MediaGeneration.IsZero() {
				t.Fatalf("EVENT header = %+v", eventFrame.Header)
			}
			expectClose(t, connection, protocol.CloseGenerationChange)
			if f.machine.Generation() != (scsi.Generation{}) {
				t.Fatalf("machine generation survived invalidation: %x", f.machine.Generation())
			}
			if !f.store.Generation().IsZero() {
				t.Fatalf("control generation survived invalidation: %x", f.store.Generation())
			}
		})
	}
}

func TestLeaseLossBeforeAndAfterExecution(t *testing.T) {
	t.Run("before", func(t *testing.T) {
		f := newFixture(t, fixtureOptions{})
		connection, ready, _ := f.connect(t, f.ticket.Bytes)
		if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
			t.Fatal(err)
		}
		writeFrame(t, connection, inquiryFrame(1, ready))
		expectClose(t, connection, protocol.CloseLeaseLoss)
		if len(f.fake.Calls()) != 0 {
			t.Fatal("executor ran after lease was released")
		}
	})

	t.Run("after", func(t *testing.T) {
		var release func()
		f := newFixture(t, fixtureOptions{
			executor: executorFunc(func(_ scsi.Command) scsi.Completion {
				release()
				return scsi.Completion{}
			}),
		})
		release = func() {
			if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
				t.Errorf("release in executor: %v", err)
			}
		}
		connection, ready, _ := f.connect(t, f.ticket.Bytes)
		writeFrame(t, connection, inquiryFrame(1, ready))
		expectClose(t, connection, protocol.CloseLeaseLoss)
		if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
			t.Fatalf("lease loss left stale generations: control=%x machine=%x", f.store.Generation(), f.machine.Generation())
		}
	})

	t.Run("after broker submission", func(t *testing.T) {
		var release func()
		broker := &brokerStub{executeFunc: func(_ context.Context, _ uint64, request protocol.Exec) (protocol.Result, error) {
			release()
			return brokerResult(request), nil
		}}
		f := newFixture(t, fixtureOptions{broker: broker})
		release = func() {
			if err := f.store.Release(f.session.ID, f.session.CSRF, f.lease.ID); err != nil {
				t.Errorf("release during broker execution: %v", err)
			}
		}
		connection, ready, _ := f.connect(t, f.ticket.Bytes)
		writeFrame(t, connection, inquiryFrame(1, ready))
		expectClose(t, connection, protocol.CloseLeaseLoss)
		waitForHandlerExit(t, f.handler)
		if !f.store.Generation().IsZero() || !f.machine.Generation().IsZero() {
			t.Fatalf("physical lease close retained generation: control=%x machine=%x", f.store.Generation(), f.machine.Generation())
		}
	})
}

func TestShutdownClosesTrackedConnections(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, _, _ := f.connect(t, f.ticket.Bytes)
	f.handler.connectionsMu.Lock()
	tracked := len(f.handler.connections)
	f.handler.connectionsMu.Unlock()
	if tracked != 1 {
		t.Fatalf("tracked connections = %d, want 1", tracked)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		f.handler.Shutdown(context.Background())
	}()
	expectClose(t, connection, protocol.CloseServerShutdown)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown did not finish after peer read close")
	}
}

func TestRevokeLeaseClosesBoundConnection(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, _, _ := f.connect(t, f.ticket.Bytes)
	f.handler.RevokeLease("not-this-lease")
	f.handler.RevokeLease(f.lease.ID)
	expectClose(t, connection, protocol.CloseLeaseLoss)
}

func TestRevokeLeaseAndWaitIgnoresAbsentAndUnrelatedConnections(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	if err := f.handler.RevokeLeaseAndWait(context.Background(), "no-connected-socket"); err != nil {
		t.Fatalf("RevokeLeaseAndWait(no socket) error = %v", err)
	}
	connection, ready, _ := f.connect(t, f.ticket.Bytes)
	if err := f.handler.RevokeLeaseAndWait(context.Background(), "different-lease"); err != nil {
		t.Fatalf("RevokeLeaseAndWait(unrelated socket) error = %v", err)
	}
	_, result := execute(t, connection, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeIOCTLCompleted {
		t.Fatalf("unrelated socket was disturbed: result=%+v", result)
	}
	if err := f.handler.RevokeLeaseAndWait(nil, f.lease.ID); err == nil {
		t.Fatal("RevokeLeaseAndWait accepted nil context")
	}
}

func TestDelayedTakeoverReplayDoesNotCloseReplacementSocket(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	first, _, _ := f.connect(t, f.ticket.Bytes)
	requestID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x6c}, 16))
	revoked, err := f.store.Takeover(f.session.ID, f.session.CSRF, f.generation, requestID)
	if err != nil || revoked != f.lease.ID {
		t.Fatalf("Takeover() = %q,%v; want %q,nil", revoked, err, f.lease.ID)
	}
	waitResult := make(chan error, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() { waitResult <- f.handler.RevokeLeaseAndWait(ctx, revoked) }()
	expectClose(t, first, protocol.CloseLeaseLoss)
	if err := <-waitResult; err != nil {
		t.Fatalf("initial RevokeLeaseAndWait() error = %v", err)
	}

	replacement, err := f.store.Acquire(f.session.ID, f.session.CSRF, f.generation)
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := f.store.MintTicket(f.session.ID, f.session.CSRF, replacement.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, ready, _ := f.connect(t, ticket.Bytes)
	replayed, err := f.store.Takeover(f.session.ID, f.session.CSRF, f.generation, requestID)
	if err != nil || replayed != f.lease.ID {
		t.Fatalf("Takeover(replay) = %q,%v; want original %q,nil", replayed, err, f.lease.ID)
	}
	if err := f.handler.RevokeLeaseAndWait(context.Background(), replayed); err != nil {
		t.Fatalf("RevokeLeaseAndWait(replay) error = %v", err)
	}
	if renewed, err := f.store.Renew(f.session.ID, f.session.CSRF, replacement.ID); err != nil || renewed.ID != replacement.ID {
		t.Fatalf("replacement lease after replay = %+v,%v", renewed, err)
	}
	_, result := execute(t, second, inquiryFrame(1, ready))
	if result.Outcome != protocol.OutcomeIOCTLCompleted {
		t.Fatalf("replacement socket after replay result = %+v", result)
	}
}

func TestSilentSocketClosesAtLeaseExpiry(t *testing.T) {
	f := newFixture(t, fixtureOptions{leaseTTL: 50 * time.Millisecond})
	connection, _, _ := f.connect(t, f.ticket.Bytes)
	expectClose(t, connection, protocol.CloseLeaseLoss)
	if _, err := f.store.SocketExpiry(f.lease.ID, f.session.ID); !errors.Is(err, control.ErrLease) {
		t.Fatalf("SocketExpiry(after watchdog close) = %v, want %v", err, control.ErrLease)
	}
}

func TestShutdownHonorsCancelledContext(t *testing.T) {
	f := newFixture(t, fixtureOptions{})
	connection, _, _ := f.connect(t, f.ticket.Bytes)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan struct{})
	go func() {
		f.handler.Shutdown(ctx)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown ignored cancelled context")
	}
	connection.CloseNow()
}

func TestEpochAndSmallHelpers(t *testing.T) {
	handler := &Handler{random: bytes.NewReader([]byte{
		0, 0, 0, 0, 0, 0, 0, 0,
		0, 0, 0, 0, 0, 0, 0, 7,
	})}
	epoch, err := handler.newEpoch()
	if err != nil || epoch != 7 {
		t.Fatalf("newEpoch = %d,%v; want 7,nil", epoch, err)
	}
	handler.random = failingReader{err: io.ErrUnexpectedEOF}
	if _, err := handler.newEpoch(); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("newEpoch error = %v", err)
	}

	start := time.Unix(10, 0)
	if got := elapsedMS(start, start.Add(-time.Second)); got != 0 {
		t.Fatalf("negative elapsedMS = %d", got)
	}
	if got := elapsedMS(start, start.Add(1500*time.Millisecond)); got != 1500 {
		t.Fatalf("elapsedMS = %d", got)
	}
	if got := elapsedMS(start, start.Add((time.Duration(^uint32(0))+1)*time.Millisecond)); got != ^uint32(0) {
		t.Fatalf("saturated elapsedMS = %d", got)
	}
	if protocolGeneration(testMediaGeneration) != protocol.Generation(testMediaGeneration) ||
		scsiGeneration(testMediaGeneration) != scsi.Generation(testMediaGeneration) {
		t.Fatal("generation conversion changed bytes")
	}

	request := &protocol.Exec{TransferLength: 8, ClientReadEpoch: 3, TimeoutMS: protocol.MinTimeoutMS}
	failed := completedResult(scsi.Completion{}, request, 4)
	if failed.Outcome != protocol.OutcomeTransportFailed || failed.TransportCode != protocol.TransportIOCTLFailed ||
		failed.RequestedTransferLength != 8 || failed.ClientReadEpoch != 3 || failed.DurationMS != 4 {
		t.Fatalf("transport completion = %+v", failed)
	}
	for _, tc := range []struct {
		failure scsi.TransportFailure
		want    protocol.TransportCode
	}{
		{scsi.TransportFailureIOCTL, protocol.TransportIOCTLFailed},
		{scsi.TransportFailureInterruptedAmbiguous, protocol.TransportInterruptedAmbiguous},
		{scsi.TransportFailureDeviceRemoved, protocol.TransportDeviceRemoved},
		{scsi.TransportFailureResultInconsistent, protocol.TransportResultInconsistent},
	} {
		mapped := completedResult(scsi.Completion{Failure: tc.failure, OSErrno: 5}, request, 6)
		if mapped.TransportCode != tc.want || mapped.OSErrno != 5 || mapped.DurationMS != 6 {
			t.Errorf("failure %d mapped to %+v, want transport %d errno 5", tc.failure, mapped, tc.want)
		}
	}
	completed := completedResult(scsi.Completion{
		IoctlCompleted: true, Status: 2, MaskedStatus: 1, MessageStatus: 3,
		HostStatus: 4, DriverStatus: 5, Residual: 8, DurationMS: 11, Info: 6, Sense: []byte{7},
	}, request, 9)
	if completed.Outcome != protocol.OutcomeIOCTLCompleted || completed.SCSIStatus != 2 ||
		completed.MaskedStatus != 1 || completed.MessageStatus != 3 || completed.HostStatus != 4 ||
		completed.DriverStatus != 5 || completed.Residual != 8 || completed.DurationMS != 11 || completed.SGInfo != 6 ||
		!bytes.Equal(completed.Sense, []byte{7}) || completed.SGTimeoutMS != protocol.MinTimeoutMS {
		t.Fatalf("ioctl completion = %+v", completed)
	}

	if (&Handler{}).write(nil, protocol.Frame{}) {
		t.Fatal("write accepted an unmarshalable frame")
	}
}
