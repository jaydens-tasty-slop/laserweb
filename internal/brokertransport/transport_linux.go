//go:build linux && (amd64 || arm64 || arm)

// Package brokertransport joins the LSIP state machine to one connected Linux
// Unix stream socket. It deliberately does not listen, dial, accept paths, or
// choose identities: a less-privileged caller hands it an already-connected
// socket and the exact credentials expected at the other end.
package brokertransport

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"syscall"
	"time"

	"laserweb/internal/brokeripc"
	"laserweb/internal/protocol"
)

var (
	// ErrInvalidConfig identifies a missing or unusable endpoint dependency.
	ErrInvalidConfig = errors.New("brokertransport: invalid configuration")
	// ErrPeerCredentials identifies a Unix peer whose kernel credentials do
	// not exactly match the configured uid and gid.
	ErrPeerCredentials = errors.New("brokertransport: peer credentials mismatch")
	// ErrPeerBuildIdentity identifies a broker HELLO_ACK whose build identity
	// does not match the independently measured broker executable.
	ErrPeerBuildIdentity = errors.New("brokertransport: peer build identity mismatch")
	// ErrClosed identifies an operation attempted after the connection became
	// terminal or was explicitly closed.
	ErrClosed = errors.New("brokertransport: connection closed")
)

// Credentials are the exact uid and gid required from the Linux kernel's Unix
// peer/sender credentials. Both are checked; zero is an ordinary, meaningful
// value rather than a wildcard.
type Credentials struct {
	UID uint32
	GID uint32
}

// Config contains the immutable local endpoint configuration. NonceSource is
// mandatory and must be a cryptographically secure random source in
// production (normally crypto/rand.Reader). NewClient additionally requires
// ExpectedPeerBuildID; Serve authenticates Peer before opening resources and
// ignores ExpectedPeerBuildID because the daemon and broker builds may differ.
type Config struct {
	Handshake           brokeripc.Handshake
	NonceSource         io.Reader
	Peer                Credentials
	ExpectedPeerBuildID [32]byte
}

// LeaseRequest binds browser/session authority to a local broker lease. A zero
// ExpectedGeneration requests an initial probe; LeaseID and SessionEpoch must
// be nonzero.
type LeaseRequest struct {
	SessionEpoch       uint64
	ExpectedGeneration protocol.Generation
	LeaseID            [16]byte
}

// Lease is the broker-confirmed correlation tuple used for every EXEC.
type Lease struct {
	SessionEpoch uint64
	Generation   protocol.Generation
	LeaseID      [16]byte
}

// ExecuteRequest is passed to Service.Execute. Request.CDB is borrowed only
// for the duration of that call and is cleared by the transport afterwards;
// a Service that needs to retain it must make and own a copy.
type ExecuteRequest struct {
	Lease     Lease
	MessageID uint64
	Request   protocol.Exec
}

// Service is the synchronous, single-drive broker boundary. Serve invokes it
// serially and never starts another request while Execute is running. Result
// Sense and Data ownership transfers to Serve, which clears them after the
// result has been written or the connection has failed.
type Service interface {
	OpenLease(context.Context, LeaseRequest) (protocol.Generation, error)
	Execute(context.Context, ExecuteRequest) (protocol.Result, error)
	CloseLease(context.Context, Lease) error
}

// ServiceFaultError lets a Service select a stable LSIP fault category. Any
// ordinary Service error is sent as FaultInternal. Details never enter the
// wire body.
type ServiceFaultError struct {
	Code brokeripc.FaultCode
	Err  error
}

func (e *ServiceFaultError) Error() string {
	if e == nil {
		return "brokertransport: service fault"
	}
	if e.Err == nil {
		return fmt.Sprintf("brokertransport: service fault %d", e.Code)
	}
	return fmt.Sprintf("brokertransport: service fault %d: %v", e.Code, e.Err)
}

func (e *ServiceFaultError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// NewServiceFault wraps err with a stable peer-visible category. An invalid
// category is conservatively normalized to FaultInternal.
func NewServiceFault(code brokeripc.FaultCode, err error) error {
	if !validFaultCode(code) {
		code = brokeripc.FaultInternal
	}
	return &ServiceFaultError{Code: code, Err: err}
}

// PeerFaultError reports a terminal FAULT received from the broker.
type PeerFaultError struct {
	Code brokeripc.FaultCode
}

func (e *PeerFaultError) Error() string {
	if e == nil {
		return "brokertransport: peer fault"
	}
	return fmt.Sprintf("brokertransport: peer fault %d", e.Code)
}

// Client owns one authenticated daemon-side LSIP connection. All methods,
// including Close, are serialized, and every error is terminal. Cancel the
// active method's context to interrupt its socket I/O from another goroutine.
type Client struct {
	mu sync.Mutex

	conn        *net.UnixConn
	state       *brokeripc.State
	daemonNonce [16]byte
	brokerNonce [16]byte
	lease       Lease
	leased      bool
	closed      bool
}

// NewClient takes ownership of conn, enables kernel sender credentials before
// sending bytes, generates a fresh daemon nonce, and completes the LSIP
// handshake. The first reply bytes are accepted only when their SCM_CREDENTIALS
// exactly match Peer, and HELLO_ACK must carry ExpectedPeerBuildID. It closes
// conn on every error.
func NewClient(ctx context.Context, conn *net.UnixConn, config Config) (*Client, error) {
	client := &Client{conn: conn}
	if conn == nil || config.NonceSource == nil || config.ExpectedPeerBuildID == [32]byte{} {
		client.closeLocked()
		return nil, fmt.Errorf("%w: connection, nonce source, and expected peer build ID are required", ErrInvalidConfig)
	}
	if ctx == nil {
		client.closeLocked()
		return nil, fmt.Errorf("%w: nil context", ErrInvalidConfig)
	}
	if err := enablePassCredentials(conn); err != nil {
		client.closeLocked()
		return nil, err
	}
	nonce, err := readNonce(config.NonceSource)
	if err != nil {
		client.closeLocked()
		return nil, err
	}
	state, err := brokeripc.NewState(brokeripc.SideDaemon, nonce, config.Handshake)
	if err != nil {
		client.closeLocked()
		return nil, fmt.Errorf("initialize daemon LSIP state: %w", err)
	}
	client.state = state
	client.daemonNonce = nonce

	helloHeader := brokeripc.Header{DaemonBootNonce: nonce}
	if err := client.sendLocked(ctx, helloHeader, &brokeripc.Hello{Handshake: config.Handshake}); err != nil {
		client.closeLocked()
		return nil, fmt.Errorf("send HELLO: %w", err)
	}
	header, payload, err := client.receiveFromLocked(ctx, &credentialReader{
		conn:     conn,
		expected: config.Peer,
	})
	if err != nil {
		client.closeLocked()
		return nil, fmt.Errorf("receive HELLO_ACK: %w", err)
	}
	ack, ok := payload.(*brokeripc.HelloAck)
	if !ok {
		fault := peerFault(payload)
		clearPayload(payload)
		client.closeLocked()
		if fault != nil {
			return nil, fault
		}
		return nil, fmt.Errorf("receive HELLO_ACK: %w", brokeripc.ErrInvalidState)
	}
	if subtle.ConstantTimeCompare(ack.Handshake.BuildID[:], config.ExpectedPeerBuildID[:]) != 1 {
		clearPayload(payload)
		client.closeLocked()
		return nil, fmt.Errorf("receive HELLO_ACK: %w", ErrPeerBuildIdentity)
	}
	clearPayload(payload)
	client.brokerNonce = header.BrokerBootNonce
	return client, nil
}

// OpenLease synchronously opens exactly one lease and returns the generation
// established by the broker. Any local or peer error closes the connection.
func (c *Client) OpenLease(ctx context.Context, request LeaseRequest) (Lease, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.readyLocked(ctx); err != nil {
		return Lease{}, err
	}
	header := c.baseHeaderLocked()
	header.SessionEpoch = request.SessionEpoch
	header.Generation = [16]byte(request.ExpectedGeneration)
	header.LeaseID = request.LeaseID
	if err := c.sendLocked(ctx, header, &brokeripc.LeaseOpen{}); err != nil {
		return Lease{}, c.failLocked(fmt.Errorf("send LEASE_OPEN: %w", err))
	}
	replyHeader, payload, err := c.receiveLocked(ctx)
	if err != nil {
		return Lease{}, c.failLocked(fmt.Errorf("receive LEASE_READY: %w", err))
	}
	defer clearPayload(payload)
	if fault := peerFault(payload); fault != nil {
		return Lease{}, c.failLocked(fault)
	}
	if _, ok := payload.(*brokeripc.LeaseReady); !ok {
		return Lease{}, c.failLocked(fmt.Errorf("receive LEASE_READY: %w", brokeripc.ErrInvalidState))
	}
	c.lease = Lease{
		SessionEpoch: replyHeader.SessionEpoch,
		Generation:   protocol.Generation(replyHeader.Generation),
		LeaseID:      replyHeader.LeaseID,
	}
	c.leased = true
	return c.lease, nil
}

// Execute sends one request under the active lease and returns an owned Result.
// request.CDB is borrowed until Execute returns and must not be modified
// concurrently. The caller must call ClearResult when it has finished
// consuming Sense/Data.
func (c *Client) Execute(ctx context.Context, messageID uint64, request protocol.Exec) (protocol.Result, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.readyLocked(ctx); err != nil {
		return protocol.Result{}, err
	}
	if !c.leased {
		return protocol.Result{}, c.failLocked(fmt.Errorf("execute without lease: %w", brokeripc.ErrInvalidState))
	}
	header := c.leaseHeaderLocked()
	header.MessageID = messageID
	if err := c.sendLocked(ctx, header, &brokeripc.Exec{Request: request}); err != nil {
		return protocol.Result{}, c.failLocked(fmt.Errorf("send EXEC: %w", err))
	}
	_, payload, err := c.receiveLocked(ctx)
	if err != nil {
		return protocol.Result{}, c.failLocked(fmt.Errorf("receive RESULT: %w", err))
	}
	if fault := peerFault(payload); fault != nil {
		clearPayload(payload)
		return protocol.Result{}, c.failLocked(fault)
	}
	resultPayload, ok := payload.(*brokeripc.Result)
	if !ok {
		clearPayload(payload)
		return protocol.Result{}, c.failLocked(fmt.Errorf("receive RESULT: %w", brokeripc.ErrInvalidState))
	}
	// Transfer the decoded buffers to the caller. Clearing the wrapper here
	// would destroy the returned data; ClearResult is the caller's boundary.
	result := resultPayload.Response
	resultPayload.Response = protocol.Result{}
	if terminalOutcome(result.Outcome) {
		c.closeLocked()
	}
	return result, nil
}

// CloseLease sends the synchronous subset's one-way LEASE_CLOSE and returns to
// the idle state. There is deliberately no invented acknowledgement message.
func (c *Client) CloseLease(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.readyLocked(ctx); err != nil {
		return err
	}
	if !c.leased {
		return c.failLocked(fmt.Errorf("close without lease: %w", brokeripc.ErrInvalidState))
	}
	if err := c.sendLocked(ctx, c.leaseHeaderLocked(), &brokeripc.LeaseClose{}); err != nil {
		return c.failLocked(fmt.Errorf("send LEASE_CLOSE: %w", err))
	}
	c.lease = Lease{}
	c.leased = false
	return nil
}

// Close terminates the connection. It is idempotent.
func (c *Client) Close() error {
	if c == nil {
		return nil
	}
	// conn is immutable after construction and net.Conn permits concurrent
	// Close. Close it before waiting for mu so an Execute blocked in socket I/O
	// cannot hold shutdown hostage until its command deadline.
	var socketErr error
	if c.conn != nil {
		socketErr = c.conn.Close()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	c.lease = Lease{}
	c.leased = false
	c.daemonNonce = [16]byte{}
	c.brokerNonce = [16]byte{}
	c.state = nil
	if c.conn == nil || errors.Is(socketErr, net.ErrClosed) {
		return nil
	}
	return socketErr
}

// ClearResult overwrites all variable response bytes before releasing them and
// resets the result metadata. It is safe to call with nil.
func ClearResult(result *protocol.Result) {
	if result == nil {
		return
	}
	clear(result.Sense)
	clear(result.Data)
	*result = protocol.Result{}
}

func (c *Client) readyLocked(ctx context.Context) error {
	if c == nil || c.closed || c.conn == nil || c.state == nil {
		return ErrClosed
	}
	if ctx == nil {
		return c.failLocked(fmt.Errorf("%w: nil context", ErrInvalidConfig))
	}
	if err := ctx.Err(); err != nil {
		return c.failLocked(err)
	}
	return nil
}

func (c *Client) baseHeaderLocked() brokeripc.Header {
	return brokeripc.Header{
		DaemonBootNonce: c.daemonNonce,
		BrokerBootNonce: c.brokerNonce,
	}
}

func (c *Client) leaseHeaderLocked() brokeripc.Header {
	header := c.baseHeaderLocked()
	header.SessionEpoch = c.lease.SessionEpoch
	header.Generation = [16]byte(c.lease.Generation)
	header.LeaseID = c.lease.LeaseID
	return header
}

func (c *Client) failLocked(err error) error {
	c.closeLocked()
	return err
}

func (c *Client) closeLocked() {
	if c == nil || c.closed {
		return
	}
	c.closed = true
	c.lease = Lease{}
	c.leased = false
	c.daemonNonce = [16]byte{}
	c.brokerNonce = [16]byte{}
	c.state = nil
	if c.conn != nil {
		_ = c.conn.Close()
	}
}

func (c *Client) sendLocked(ctx context.Context, header brokeripc.Header, payload brokeripc.Payload) error {
	frame, err := brokeripc.NewFrame(header, payload)
	if err != nil {
		return err
	}
	defer frame.Clear()
	validated, err := c.state.Send(frame)
	if err != nil {
		return err
	}
	clearPayload(validated)
	return runIO(ctx, c.conn, func() error { return brokeripc.WriteFrame(c.conn, frame) })
}

func (c *Client) receiveLocked(ctx context.Context) (brokeripc.Header, brokeripc.Payload, error) {
	return c.receiveFromLocked(ctx, c.conn)
}

func (c *Client) receiveFromLocked(ctx context.Context, reader io.Reader) (brokeripc.Header, brokeripc.Payload, error) {
	var frame brokeripc.Frame
	err := runIO(ctx, c.conn, func() error {
		var readErr error
		frame, readErr = brokeripc.ReadFrame(reader)
		return readErr
	})
	if err != nil {
		frame.Clear()
		return brokeripc.Header{}, nil, err
	}
	header := frame.Header
	payload, err := c.state.Receive(frame)
	frame.Clear()
	if err != nil {
		return brokeripc.Header{}, nil, err
	}
	return header, payload, nil
}

// credentialReader verifies the kernel-attached identity before returning the
// first frame byte to the LSIP decoder. A connected stream has one peer, so
// verifying the sender of the first reply also authenticates the endpoint that
// will carry the rest of this connection.
type credentialReader struct {
	conn          *net.UnixConn
	expected      Credentials
	authenticated bool
}

func (r *credentialReader) Read(destination []byte) (int, error) {
	if len(destination) == 0 {
		return 0, nil
	}
	if r.authenticated {
		return r.conn.Read(destination)
	}

	control := make([]byte, syscall.CmsgSpace(syscall.SizeofUcred))
	read, controlRead, flags, _, err := r.conn.ReadMsgUnix(destination, control)
	fail := func(failure error) (int, error) {
		if read > 0 {
			clear(destination[:read])
		}
		return 0, failure
	}
	if err != nil {
		return fail(err)
	}
	if read == 0 {
		return fail(fmt.Errorf("%w: first broker reply contained no data", ErrPeerCredentials))
	}
	if flags&syscall.MSG_CTRUNC != 0 {
		return fail(fmt.Errorf("%w: truncated kernel credentials", ErrPeerCredentials))
	}
	messages, err := syscall.ParseSocketControlMessage(control[:controlRead])
	if err != nil {
		return fail(fmt.Errorf("%w: parse kernel credentials: %v", ErrPeerCredentials, err))
	}
	if len(messages) != 1 {
		return fail(fmt.Errorf("%w: expected one SCM_CREDENTIALS message, got %d", ErrPeerCredentials, len(messages)))
	}
	credentials, err := syscall.ParseUnixCredentials(&messages[0])
	if err != nil {
		return fail(fmt.Errorf("%w: parse SCM_CREDENTIALS: %v", ErrPeerCredentials, err))
	}
	if credentials.Pid <= 0 || credentials.Uid != r.expected.UID || credentials.Gid != r.expected.GID {
		return fail(fmt.Errorf("%w: expected uid=%d gid=%d", ErrPeerCredentials, r.expected.UID, r.expected.GID))
	}
	r.authenticated = true
	return read, nil
}

// Serve takes ownership of one already-connected socket, verifies peer
// credentials before reading bytes, performs the broker handshake, and serves
// synchronous lease/EXEC traffic until a clean terminal result, cancellation,
// peer close, or error. The socket is always closed before Serve returns.
func Serve(ctx context.Context, conn *net.UnixConn, config Config, service Service) error {
	if conn == nil {
		return fmt.Errorf("%w: connection is required", ErrInvalidConfig)
	}
	defer conn.Close()
	if ctx == nil || config.NonceSource == nil || service == nil {
		return fmt.Errorf("%w: context, nonce source, and service are required", ErrInvalidConfig)
	}
	if err := VerifyPeer(conn, config.Peer); err != nil {
		return err
	}
	nonce, err := readNonce(config.NonceSource)
	if err != nil {
		return err
	}
	state, err := brokeripc.NewState(brokeripc.SideBroker, nonce, config.Handshake)
	if err != nil {
		return fmt.Errorf("initialize broker LSIP state: %w", err)
	}
	endpoint := serverEndpoint{
		conn:        conn,
		state:       state,
		brokerNonce: nonce,
		service:     service,
	}
	// Closing a Unix socket is the only bounded way to interrupt this goroutine
	// while it is blocked in framing I/O. Service methods receive ctx directly;
	// they must honor cancellation if their own work is interruptible.
	stopCancel := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopCancel()
	return endpoint.serve(ctx, config.Handshake)
}

type serverEndpoint struct {
	conn        *net.UnixConn
	state       *brokeripc.State
	daemonNonce [16]byte
	brokerNonce [16]byte
	service     Service
	lease       Lease
	leased      bool
}

func (s *serverEndpoint) serve(ctx context.Context, handshake brokeripc.Handshake) (returnErr error) {
	defer func() {
		if !s.leased {
			return
		}
		// A transport teardown revokes the service lease too. WithoutCancel
		// preserves values while ensuring cleanup is attempted even when the
		// connection lifetime context caused the teardown.
		lease := s.lease
		s.lease = Lease{}
		s.leased = false
		if err := s.service.CloseLease(context.WithoutCancel(ctx), lease); err != nil {
			returnErr = errors.Join(returnErr, fmt.Errorf("release lease after disconnect: %w", err))
		}
	}()

	header, payload, err := s.receive(ctx)
	if err != nil {
		return fmt.Errorf("receive HELLO: %w", err)
	}
	if _, ok := payload.(*brokeripc.Hello); !ok {
		clearPayload(payload)
		return fmt.Errorf("receive HELLO: %w", brokeripc.ErrInvalidState)
	}
	clearPayload(payload)
	s.daemonNonce = header.DaemonBootNonce
	ackHeader := brokeripc.Header{
		DaemonBootNonce: s.daemonNonce,
		BrokerBootNonce: s.brokerNonce,
	}
	if err := s.send(ctx, ackHeader, &brokeripc.HelloAck{Handshake: handshake}); err != nil {
		return fmt.Errorf("send HELLO_ACK: %w", err)
	}

	for {
		header, payload, err = s.receive(ctx)
		if err != nil {
			if errors.Is(err, io.EOF) && !s.leased {
				return nil
			}
			return fmt.Errorf("receive request: %w", err)
		}
		switch value := payload.(type) {
		case *brokeripc.LeaseOpen:
			clearPayload(payload)
			if err := s.openLease(ctx, header); err != nil {
				return err
			}
		case *brokeripc.Exec:
			terminal, err := s.execute(ctx, header, value)
			if err != nil {
				return err
			}
			if terminal {
				return nil
			}
		case *brokeripc.LeaseClose:
			clearPayload(payload)
			if err := s.closeLease(ctx); err != nil {
				return err
			}
		default:
			fault := peerFault(payload)
			clearPayload(payload)
			if fault != nil {
				return fault
			}
			return fmt.Errorf("unsupported peer message: %w", brokeripc.ErrInvalidState)
		}
	}
}

func (s *serverEndpoint) openLease(ctx context.Context, header brokeripc.Header) error {
	request := LeaseRequest{
		SessionEpoch:       header.SessionEpoch,
		ExpectedGeneration: protocol.Generation(header.Generation),
		LeaseID:            header.LeaseID,
	}
	generation, err := s.service.OpenLease(ctx, request)
	if err != nil {
		return s.serviceError(ctx, header, "open lease", err)
	}
	s.lease = Lease{
		SessionEpoch: header.SessionEpoch,
		Generation:   generation,
		LeaseID:      header.LeaseID,
	}
	s.leased = true
	reply := header
	reply.Generation = [16]byte(generation)
	if err := s.send(ctx, reply, &brokeripc.LeaseReady{}); err != nil {
		return fmt.Errorf("send LEASE_READY: %w", err)
	}
	return nil
}

func (s *serverEndpoint) execute(ctx context.Context, header brokeripc.Header, payload *brokeripc.Exec) (bool, error) {
	defer payload.Clear()
	if !s.leased {
		return false, fmt.Errorf("execute without server lease: %w", brokeripc.ErrInvalidState)
	}
	response, err := s.service.Execute(ctx, ExecuteRequest{
		Lease:     s.lease,
		MessageID: header.MessageID,
		Request:   payload.Request,
	})
	defer ClearResult(&response)
	if err != nil {
		return false, s.serviceError(ctx, header, "execute", err)
	}
	if err := s.send(ctx, header, &brokeripc.Result{Response: response}); err != nil {
		return false, fmt.Errorf("send RESULT: %w", err)
	}
	return terminalOutcome(response.Outcome), nil
}

func (s *serverEndpoint) closeLease(ctx context.Context) error {
	if !s.leased {
		return fmt.Errorf("close without server lease: %w", brokeripc.ErrInvalidState)
	}
	lease := s.lease
	if err := s.service.CloseLease(ctx, lease); err != nil {
		return s.serviceError(ctx, s.baseHeader(), "close lease", err)
	}
	s.lease = Lease{}
	s.leased = false
	return nil
}

func (s *serverEndpoint) serviceError(ctx context.Context, header brokeripc.Header, operation string, serviceErr error) error {
	code := brokeripc.FaultInternal
	var classified *ServiceFaultError
	if errors.As(serviceErr, &classified) && classified != nil && validFaultCode(classified.Code) {
		code = classified.Code
	}
	sendErr := s.send(ctx, header, &brokeripc.Fault{Code: code})
	if sendErr != nil {
		return fmt.Errorf("service %s: %v (send FAULT: %w)", operation, serviceErr, sendErr)
	}
	return fmt.Errorf("service %s: %w", operation, serviceErr)
}

func (s *serverEndpoint) baseHeader() brokeripc.Header {
	return brokeripc.Header{
		DaemonBootNonce: s.daemonNonce,
		BrokerBootNonce: s.brokerNonce,
	}
}

func (s *serverEndpoint) send(ctx context.Context, header brokeripc.Header, payload brokeripc.Payload) error {
	frame, err := brokeripc.NewFrame(header, payload)
	if err != nil {
		return err
	}
	defer frame.Clear()
	validated, err := s.state.Send(frame)
	if err != nil {
		return err
	}
	clearPayload(validated)
	return runIO(ctx, s.conn, func() error { return brokeripc.WriteFrame(s.conn, frame) })
}

func (s *serverEndpoint) receive(ctx context.Context) (brokeripc.Header, brokeripc.Payload, error) {
	var frame brokeripc.Frame
	err := runIO(ctx, s.conn, func() error {
		var readErr error
		frame, readErr = brokeripc.ReadFrame(s.conn)
		return readErr
	})
	if err != nil {
		frame.Clear()
		return brokeripc.Header{}, nil, err
	}
	header := frame.Header
	payload, err := s.state.Receive(frame)
	frame.Clear()
	if err != nil {
		return brokeripc.Header{}, nil, err
	}
	return header, payload, nil
}

func enablePassCredentials(conn *net.UnixConn) error {
	if conn == nil {
		return fmt.Errorf("%w: connection is required", ErrInvalidConfig)
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return fmt.Errorf("enable Unix sender credentials: %w", err)
	}
	var socketErr error
	var socketType int
	if err := raw.Control(func(fd uintptr) {
		socketType, socketErr = syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_TYPE)
		if socketErr != nil || socketType != syscall.SOCK_STREAM {
			return
		}
		socketErr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_PASSCRED, 1)
	}); err != nil {
		return fmt.Errorf("enable Unix sender credentials: %w", err)
	}
	if socketErr != nil {
		return fmt.Errorf("enable Unix sender credentials: %w", socketErr)
	}
	if socketType != syscall.SOCK_STREAM {
		return fmt.Errorf("%w: Unix socket type %d is not SOCK_STREAM", ErrInvalidConfig, socketType)
	}
	return nil
}

// VerifyPeer confirms that conn is a Unix stream whose kernel credentials
// exactly match expected. Callers may use it before constructing privileged
// resources. Serve repeats the check at its broker-side boundary; NewClient
// instead authenticates the broker's first reply with SCM_CREDENTIALS because
// a socket-activated listener's SO_PEERCRED identifies the listener creator.
func VerifyPeer(conn *net.UnixConn, expected Credentials) error {
	if conn == nil {
		return fmt.Errorf("%w: connection is required", ErrInvalidConfig)
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return fmt.Errorf("inspect Unix peer: %w", err)
	}
	var credentials *syscall.Ucred
	var socketErr error
	var socketType int
	if err := raw.Control(func(fd uintptr) {
		socketType, socketErr = syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_TYPE)
		if socketErr != nil || socketType != syscall.SOCK_STREAM {
			return
		}
		credentials, socketErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return fmt.Errorf("inspect Unix peer: %w", err)
	}
	if socketErr != nil {
		return fmt.Errorf("inspect Unix peer: %w", socketErr)
	}
	if socketType != syscall.SOCK_STREAM {
		return fmt.Errorf("%w: Unix socket type %d is not SOCK_STREAM", ErrInvalidConfig, socketType)
	}
	if credentials == nil || credentials.Uid != expected.UID || credentials.Gid != expected.GID {
		return fmt.Errorf("%w: expected uid=%d gid=%d", ErrPeerCredentials, expected.UID, expected.GID)
	}
	return nil
}

func readNonce(source io.Reader) ([16]byte, error) {
	var nonce [16]byte
	if source == nil {
		return nonce, fmt.Errorf("%w: nonce source is required", ErrInvalidConfig)
	}
	if _, err := io.ReadFull(source, nonce[:]); err != nil {
		clear(nonce[:])
		return nonce, fmt.Errorf("read boot nonce: %w", err)
	}
	if nonce == [16]byte{} {
		return nonce, fmt.Errorf("%w: nonce source returned all zero bytes", ErrInvalidConfig)
	}
	return nonce, nil
}

func runIO(ctx context.Context, conn *net.UnixConn, operation func() error) error {
	if ctx == nil {
		return fmt.Errorf("%w: nil context", ErrInvalidConfig)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline, hasDeadline := ctx.Deadline()
	if !hasDeadline {
		deadline = time.Time{}
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	fired := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = conn.SetDeadline(time.Now())
		close(fired)
	})
	err := operation()
	if !stop() {
		<-fired
	}
	if contextErr := ctx.Err(); contextErr != nil {
		return contextErr
	}
	if err != nil {
		// The socket and context share the same absolute deadline. The kernel can
		// report its timeout just before the context timer goroutine publishes
		// DeadlineExceeded, so normalize that scheduling race at this boundary.
		var timeout net.Error
		if hasDeadline && errors.As(err, &timeout) && timeout.Timeout() {
			return context.DeadlineExceeded
		}
		return err
	}
	return conn.SetDeadline(time.Time{})
}

func clearPayload(payload brokeripc.Payload) {
	switch value := payload.(type) {
	case *brokeripc.Exec:
		value.Clear()
	case *brokeripc.Result:
		value.Clear()
	}
}

func peerFault(payload brokeripc.Payload) error {
	if fault, ok := payload.(*brokeripc.Fault); ok {
		return &PeerFaultError{Code: fault.Code}
	}
	return nil
}

func terminalOutcome(outcome protocol.Outcome) bool {
	switch outcome {
	case protocol.OutcomeStaleGeneration, protocol.OutcomeTransportFailed, protocol.OutcomeInternalFailed:
		return true
	default:
		return false
	}
}

func validFaultCode(code brokeripc.FaultCode) bool {
	return code >= brokeripc.FaultIncompatible && code <= brokeripc.FaultBrokerShutdown
}
