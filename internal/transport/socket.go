// Package transport binds the v1 binary protocol to one authorized WebSocket.
// It supports either the deterministic direct executor or the lease-scoped
// physical-drive service used by the single-process daemon.
package transport

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"laserweb/internal/brokertransport"
	"laserweb/internal/control"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
)

const (
	subprotocol        = "laserweb.scsi.v1"
	maxClientFrame     = protocol.HeaderSize + protocol.ExecBodySize
	helloTimeout       = 3 * time.Second
	writeTimeout       = 5 * time.Second
	brokerLeaseTimeout = 5 * time.Second
	brokerResultGrace  = 5 * time.Second
	maxPolicyDenials   = 20
	policyRevision     = 2
)

type Executor interface {
	Execute(scsi.Command) scsi.Completion
}

// Broker is the historical name for the optional lease-scoped drive service.
// The proof-of-concept implementation is in-process; the interface remains so
// the WebSocket policy machine and physical-drive policy machine stay
// independently testable. OpenLease binds the authenticated WebSocket tuple
// before READY, and Execute preserves its message ID and canonical EXEC body.
type Broker interface {
	OpenLease(context.Context, brokertransport.LeaseRequest) (brokertransport.Lease, error)
	Execute(context.Context, uint64, protocol.Exec) (protocol.Result, error)
	CloseLease(context.Context) error
}

type Options struct {
	Origin  string
	Store   *control.Store
	Machine *scsi.Machine
	Device  Executor
	Broker  Broker
	Random  io.Reader
	DevHTTP bool
	Now     func() time.Time
}

type trackedConnection struct {
	leaseID    string
	done       chan struct{}
	revokeOnce sync.Once
}

type connectionRevocation struct {
	connection *websocket.Conn
	tracked    *trackedConnection
}

type Handler struct {
	origin        string
	host          string
	store         *control.Store
	machine       *scsi.Machine
	device        Executor
	broker        Broker
	random        io.Reader
	devHTTP       bool
	now           func() time.Time
	cookieName    string
	executeMu     sync.Mutex
	brokerLeaseMu sync.Mutex
	connectionsMu sync.Mutex
	connections   map[*websocket.Conn]*trackedConnection
}

func New(options Options) (*Handler, error) {
	if options.Store == nil || options.Machine == nil || options.Random == nil {
		return nil, errors.New("store, machine, and random source are required")
	}
	if (options.Device == nil) == (options.Broker == nil) {
		return nil, errors.New("exactly one direct device or leased drive is required")
	}
	parsed, err := url.Parse(options.Origin)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.Opaque != "" || parsed.Path != "" || parsed.RawPath != "" || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return nil, errors.New("origin must contain only scheme and host")
	}
	if parsed.Scheme != "https" && !(options.DevHTTP && parsed.Scheme == "http") {
		return nil, errors.New("WebSocket origin must use HTTPS outside dev mode")
	}
	if options.DevHTTP {
		originIP := net.ParseIP(parsed.Hostname())
		if originIP == nil || !originIP.IsLoopback() {
			return nil, errors.New("dev HTTP origin must use a literal loopback IP")
		}
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if scsiGeneration(options.Store.Generation()) != options.Machine.Generation() {
		return nil, errors.New("control and SCSI generations differ")
	}
	return &Handler{
		origin:      options.Origin,
		host:        parsed.Host,
		store:       options.Store,
		machine:     options.Machine,
		device:      options.Device,
		broker:      options.Broker,
		random:      options.Random,
		devHTTP:     options.DevHTTP,
		now:         options.Now,
		cookieName:  control.SessionCookieName(options.DevHTTP),
		connections: make(map[*websocket.Conn]*trackedConnection),
	}, nil
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	sessionID, ok := h.preflight(r)
	if !ok {
		http.Error(w, "WebSocket authorization failed", http.StatusForbidden)
		return
	}

	connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:    []string{subprotocol},
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	h.track(connection, true)
	defer h.track(connection, false)
	defer connection.CloseNow()
	connection.SetReadLimit(maxClientFrame)
	if connection.Subprotocol() != subprotocol {
		_ = connection.Close(websocket.StatusCode(protocol.CloseUnsupportedProtocol), "unsupported protocol")
		return
	}

	helloContext, cancel := context.WithTimeout(context.Background(), helloTimeout)
	messageType, raw, err := connection.Read(helloContext)
	cancel()
	if err != nil {
		return
	}
	if messageType != websocket.MessageBinary {
		clear(raw)
		_ = connection.Close(websocket.StatusCode(protocol.CloseProtocolViolation), "binary messages required")
		return
	}
	frame, err := protocol.ParseFrame(raw)
	clear(raw)
	if err != nil {
		_ = connection.Close(websocket.StatusCode(protocol.CloseProtocolViolation), "invalid HELLO")
		return
	}
	hello, ok := frame.Body.(*protocol.Hello)
	if !ok {
		_ = connection.Close(websocket.StatusCode(protocol.CloseAuthentication), "authentication failed")
		return
	}
	lease, err := h.store.ConsumeTicket(hello.Ticket[:], sessionID, h.origin)
	if err != nil {
		_ = connection.Close(websocket.StatusCode(protocol.CloseAuthentication), "authentication failed")
		return
	}
	h.bind(connection, lease.ID)
	defer h.store.Unbind(lease.ID)
	if err := h.store.ValidateSocket(lease.ID, sessionID); err != nil {
		_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease released")
		return
	}

	epoch, err := h.newEpoch()
	if err != nil {
		_ = connection.Close(websocket.StatusCode(protocol.CloseBrokerFault), "internal failure")
		return
	}
	if h.broker != nil {
		// The physical drive service exposes one synchronous lease at a time.
		// Keep that lease until this handler has finished its deferred close:
		// HTTP release makes a replacement control lease available before the
		// old WebSocket goroutine necessarily observes its close.
		h.brokerLeaseMu.Lock()
		brokerLeaseOpen := false
		brokerLeaseGeneration := lease.Generation
		defer func() {
			if brokerLeaseOpen {
				h.closeBrokerLease(brokerLeaseGeneration)
			}
			h.brokerLeaseMu.Unlock()
		}()
		// The lease may have been released while this handler waited for the
		// preceding physical lease to finish closing.
		if err := h.store.ValidateSocket(lease.ID, sessionID); err != nil {
			_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease released")
			return
		}
		leaseID, err := decodeLeaseID(lease.ID)
		if err != nil {
			h.invalidateGeneration(lease.Generation)
			_ = connection.Close(websocket.StatusCode(protocol.CloseBrokerFault), "internal failure")
			return
		}
		leaseContext, cancelLease := context.WithTimeout(context.Background(), brokerLeaseTimeout)
		brokerLease, err := h.broker.OpenLease(leaseContext, brokertransport.LeaseRequest{
			SessionEpoch:       epoch,
			ExpectedGeneration: protocol.Generation(lease.Generation),
			LeaseID:            leaseID,
		})
		cancelLease()
		brokerLeaseOpen = err == nil
		brokerLeaseGeneration = control.Generation(brokerLease.Generation)
		if err != nil || brokerLease.SessionEpoch != epoch || brokerLease.LeaseID != leaseID ||
			brokerLease.Generation.IsZero() ||
			(!lease.Generation.IsZero() && brokerLease.Generation != protocol.Generation(lease.Generation)) {
			h.invalidateGeneration(lease.Generation)
			_ = connection.Close(websocket.StatusCode(protocol.CloseBrokerFault), "drive lease failed")
			return
		}
		if lease.Generation.IsZero() {
			candidate := control.Generation(brokerLease.Generation)
			if err := h.machine.BeginCandidate(scsi.Generation(candidate)); err != nil {
				h.machine.Invalidate()
				_ = connection.Close(websocket.StatusCode(protocol.CloseBrokerFault), "broker generation failed")
				return
			}
			established, err := h.store.EstablishGeneration(lease.ID, sessionID, candidate)
			if err != nil {
				h.machine.Invalidate()
				_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease released")
				return
			}
			lease = established
		}
		if err := h.store.ValidateSocket(lease.ID, sessionID); err != nil {
			_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease released")
			return
		}
	}
	ready := protocol.Frame{
		Header: protocol.Header{
			SessionEpoch: epoch, MediaGeneration: protocolGeneration(lease.Generation),
		},
		Body: &protocol.Ready{
			MaxCDBLength: protocol.MaxCDBLength, MaxSenseLength: protocol.MaxSenseLength,
			MaxOutstanding: 1, MaxDataInBytes: h.machine.MaxDataIn(), MaxAggregateBytes: h.machine.MaxDataIn(),
			MinTimeoutMS: protocol.MinTimeoutMS, MaxTimeoutMS: protocol.MaxReadTimeoutMS,
			PolicyProfile: protocol.ProfilePlaybackReadOnly, PolicyRevision: policyRevision,
		},
	}
	if !h.write(connection, ready) {
		return
	}
	watchDone := make(chan struct{})
	go h.watchLease(connection, sessionID, lease.ID, watchDone)
	defer close(watchDone)
	h.serve(connection, sessionID, lease.ID, epoch, lease.Generation)
}

// watchLease closes an otherwise idle connection when its renewable lease
// expires. Browser keepalives and admitted socket activity move the deadline;
// waking at an older deadline simply reloads the renewed value.
func (h *Handler) watchLease(connection *websocket.Conn, sessionID, leaseID string, done <-chan struct{}) {
	for {
		expiresAt, err := h.store.SocketExpiry(leaseID, sessionID)
		if err != nil {
			_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease expired")
			return
		}
		delay := expiresAt.Sub(h.now())
		if delay < 0 {
			delay = 0
		}
		timer := time.NewTimer(delay)
		select {
		case <-done:
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// RevokeLease closes the socket derived from an HTTP-released lease. Store
// validation has already removed command authority before this notification.
func (h *Handler) RevokeLease(leaseID string) {
	h.startLeaseRevocation(leaseID)
}

// RevokeLeaseAndWait closes only sockets derived from leaseID and waits until
// each matching WebSocket handler has completed all deferred cleanup. In
// physical mode that includes the synchronous broker lease close and generation
// invalidation. Cancellation stops only the wait; revocation remains in force
// and the already-started socket close continues asynchronously.
func (h *Handler) RevokeLeaseAndWait(ctx context.Context, leaseID string) error {
	if ctx == nil {
		return errors.New("revoke lease wait requires a context")
	}
	matches := h.startLeaseRevocation(leaseID)
	for _, match := range matches {
		// Prefer already-completed teardown over a simultaneous cancellation so a
		// caller never receives an indeterminate failure after the postcondition
		// has become true.
		select {
		case <-match.done:
			continue
		default:
		}
		select {
		case <-match.done:
		case <-ctx.Done():
			select {
			case <-match.done:
				continue
			default:
				return ctx.Err()
			}
		}
	}
	return nil
}

func (h *Handler) startLeaseRevocation(leaseID string) []*trackedConnection {
	if leaseID == "" {
		return nil
	}
	h.connectionsMu.Lock()
	matches := make([]connectionRevocation, 0, 1)
	for connection, tracked := range h.connections {
		if tracked.leaseID == leaseID {
			matches = append(matches, connectionRevocation{connection: connection, tracked: tracked})
		}
	}
	h.connectionsMu.Unlock()
	waits := make([]*trackedConnection, 0, len(matches))
	for _, match := range matches {
		waits = append(waits, match.tracked)
		match.tracked.revokeOnce.Do(func() {
			go func(connection *websocket.Conn) {
				_ = connection.Close(websocket.StatusCode(protocol.CloseLeaseLoss), "lease released")
			}(match.connection)
		})
	}
	return waits
}

// Shutdown closes hijacked connections, which net/http Server.Shutdown does
// not track. The context bounds peers that do not answer the close handshake.
func (h *Handler) Shutdown(ctx context.Context) {
	h.connectionsMu.Lock()
	connections := make([]*websocket.Conn, 0, len(h.connections))
	for connection := range h.connections {
		connections = append(connections, connection)
	}
	h.connectionsMu.Unlock()

	var wait sync.WaitGroup
	for _, connection := range connections {
		wait.Add(1)
		go func() {
			defer wait.Done()
			_ = connection.Close(websocket.StatusCode(protocol.CloseServerShutdown), "server shutdown")
		}()
	}
	done := make(chan struct{})
	go func() {
		wait.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		// coder/websocket serializes Close and CloseNow; once the graceful
		// Close owns that state, a synchronous CloseNow can itself wait for the
		// library's handshake bound. The caller's context is the hard bound, so
		// return and let the already-running best-effort closes finish.
	}
}

func (h *Handler) track(connection *websocket.Conn, add bool) {
	h.connectionsMu.Lock()
	defer h.connectionsMu.Unlock()
	if add {
		h.connections[connection] = &trackedConnection{done: make(chan struct{})}
		return
	}
	tracked, ok := h.connections[connection]
	if !ok {
		return
	}
	delete(h.connections, connection)
	close(tracked.done)
}

func (h *Handler) bind(connection *websocket.Conn, leaseID string) {
	h.connectionsMu.Lock()
	defer h.connectionsMu.Unlock()
	if tracked, ok := h.connections[connection]; ok {
		tracked.leaseID = leaseID
	}
}

func (h *Handler) serve(connection *websocket.Conn, sessionID, leaseID string, epoch uint64, generation control.Generation) {
	var lastClientID uint64
	denials := 0
	var denialWindow time.Time
	for {
		messageType, raw, err := connection.Read(context.Background())
		if err != nil {
			return
		}
		if messageType != websocket.MessageBinary {
			clear(raw)
			_ = connection.Close(websocket.StatusCode(protocol.CloseProtocolViolation), "binary messages required")
			return
		}
		frame, err := protocol.ParseFrame(raw)
		clear(raw)
		if err != nil || frame.Header.SessionEpoch != epoch ||
			frame.Header.MediaGeneration != protocolGeneration(generation) ||
			frame.Header.MessageID <= lastClientID {
			_ = connection.Close(websocket.StatusCode(protocol.CloseProtocolViolation), "invalid client frame")
			return
		}
		lastClientID = frame.Header.MessageID

		switch body := frame.Body.(type) {
		case *protocol.Exec:
			closeCode, denied := h.execute(connection, frame.Header, body, sessionID, leaseID)
			if denied {
				now := h.now()
				if denialWindow.IsZero() || now.Sub(denialWindow) >= 10*time.Second {
					denialWindow = now
					denials = 0
				}
				denials++
			}
			if closeCode != 0 {
				_ = connection.Close(websocket.StatusCode(closeCode), "session closed")
				return
			}
			if denials >= maxPolicyDenials {
				_ = connection.Close(websocket.StatusCode(protocol.CloseResourceLimit), "too many denied requests")
				return
			}
		case *protocol.Cancel:
			// The fake executor completes inline, so a received CANCEL necessarily
			// targets an already-completed or unknown request. It is advisory.
			_ = body
		default:
			_ = connection.Close(websocket.StatusCode(protocol.CloseProtocolViolation), "client message type denied")
			return
		}
	}
}

func (h *Handler) execute(connection *websocket.Conn, header protocol.Header, request *protocol.Exec, sessionID, leaseID string) (closeCode int, policyDenied bool) {
	h.executeMu.Lock()
	defer h.executeMu.Unlock()
	defer clear(request.CDB)
	if err := h.store.BeginExecution(leaseID, sessionID); err != nil {
		return protocol.CloseLeaseLoss, false
	}
	defer h.store.EndExecution(leaseID)

	started := h.now()
	command, err := h.machine.Validate(scsi.Request{
		Generation: scsi.Generation(header.MediaGeneration),
		CDB:        request.CDB, Direction: scsi.Direction(request.Direction),
		TransferLength: request.TransferLength, TimeoutMS: request.TimeoutMS,
	})
	if err != nil {
		result := &protocol.Result{
			RequestedTransferLength: request.TransferLength,
			ClientReadEpoch:         request.ClientReadEpoch,
			DurationMS:              elapsedMS(started, h.now()),
		}
		if errors.Is(err, scsi.ErrStaleGeneration) {
			result.Outcome = protocol.OutcomeStaleGeneration
			h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
			if !h.writeResult(connection, header, result) {
				return protocol.CloseBrokerFault, false
			}
			if !h.writeInvalidationEvent(connection, header.SessionEpoch) {
				return protocol.CloseBrokerFault, false
			}
			return protocol.CloseGenerationChange, false
		}
		code, ok := scsi.PolicyCodeOf(err)
		if !ok {
			result.Outcome = protocol.OutcomeInternalFailed
			if !h.writeResult(connection, header, result) {
				return protocol.CloseBrokerFault, false
			}
			return 0, false
		}
		result.Outcome = protocol.OutcomePolicyRejected
		result.PolicyCode = protocol.PolicyCode(code)
		if !h.writeResult(connection, header, result) {
			return protocol.CloseBrokerFault, true
		}
		return 0, true
	}
	defer clear(command.CDB)

	if h.broker != nil {
		return h.executeBroker(connection, header, request, command, sessionID, leaseID)
	}

	completion := h.device.Execute(command)
	defer clear(completion.Sense)
	defer clear(completion.Data)
	transition := h.machine.Observe(command, completion)
	if transition == scsi.TransitionInvalidated {
		// Keep the control-plane mirror fail-closed even if lease validation or
		// socket delivery below fails. This defer runs before EndExecution, so
		// no replacement lease can observe stale generation authority.
		defer h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
	}
	result := completedResult(completion, request, elapsedMS(started, h.now()))
	if !completion.Consistent(request.TransferLength, command.Kind == scsi.CommandRead10) {
		transportCode := protocol.TransportResultInconsistent
		if completion.Residual < 0 || uint32(completion.Residual) > request.TransferLength {
			transportCode = protocol.TransportImpossibleResidual
		}
		result = &protocol.Result{
			Outcome: protocol.OutcomeTransportFailed, RequestedTransferLength: request.TransferLength,
			ClientReadEpoch: request.ClientReadEpoch, DurationMS: elapsedMS(started, h.now()),
			TransportCode: transportCode, SGTimeoutMS: request.TimeoutMS,
		}
	}
	if err := h.store.ValidateSocket(leaseID, sessionID); err != nil {
		return protocol.CloseLeaseLoss, false
	}
	if !h.writeResult(connection, header, result) {
		return protocol.CloseBrokerFault, false
	}
	if transition == scsi.TransitionInvalidated {
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		if !h.writeInvalidationEvent(connection, header.SessionEpoch) {
			return protocol.CloseBrokerFault, false
		}
		return protocol.CloseGenerationChange, false
	}
	return 0, false
}

func (h *Handler) executeBroker(connection *websocket.Conn, header protocol.Header, request *protocol.Exec, command scsi.Command, sessionID, leaseID string) (int, bool) {
	deadline := time.Duration(request.TimeoutMS)*time.Millisecond + brokerResultGrace
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	result, err := h.broker.Execute(ctx, header.MessageID, *request)
	cancel()
	defer brokertransport.ClearResult(&result)
	if err != nil {
		// The leased-drive interface transfers any returned buffers even on error.
		brokertransport.ClearResult(&result)
		h.machine.Invalidate()
		defer h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		result = protocol.Result{
			Outcome:                 protocol.OutcomeTransportFailed,
			RequestedTransferLength: request.TransferLength,
			ClientReadEpoch:         request.ClientReadEpoch,
			TransportCode:           protocol.TransportBrokerProtocolError,
			// A local transport error can happen after any prefix of EXEC was
			// written or while waiting for RESULT. It is never safe to claim the
			// broker did not submit the ioctl.
			SGTimeoutMS: request.TimeoutMS,
		}
		if err := h.store.ValidateSocket(leaseID, sessionID); err != nil {
			return protocol.CloseLeaseLoss, false
		}
		if !h.writeResult(connection, header, &result) {
			return protocol.CloseBrokerFault, false
		}
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		if !h.writeInvalidationEvent(connection, header.SessionEpoch) {
			return protocol.CloseBrokerFault, false
		}
		return protocol.CloseBrokerFault, false
	}
	if protocol.ValidateResultBody(&result) != nil || result.RequestedTransferLength != request.TransferLength ||
		result.ClientReadEpoch != request.ClientReadEpoch {
		h.machine.Invalidate()
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		return protocol.CloseBrokerFault, false
	}

	transition := scsi.TransitionNone
	switch result.Outcome {
	case protocol.OutcomeIOCTLCompleted, protocol.OutcomeTransportFailed:
		completion, ok := completionFromResult(result)
		if !ok {
			h.machine.Invalidate()
			h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
			return protocol.CloseBrokerFault, false
		}
		transition = h.machine.Observe(command, completion)
	case protocol.OutcomeStaleGeneration:
		h.machine.Invalidate()
		transition = scsi.TransitionInvalidated
	case protocol.OutcomeInternalFailed:
		// INTERNAL_FAILED is a broker invariant failure, not evidence of a
		// media change. Preserve the correlated terminal RESULT for diagnostics,
		// revoke generation authority, and use the distinct broker-fault close.
		h.machine.Invalidate()
		defer h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		if err := h.store.ValidateSocket(leaseID, sessionID); err != nil {
			return protocol.CloseLeaseLoss, false
		}
		if !h.writeResult(connection, header, &result) {
			return protocol.CloseBrokerFault, false
		}
		return protocol.CloseBrokerFault, false
	case protocol.OutcomePolicyRejected, protocol.OutcomeCancelledBeforeSubmit:
		// The daemon admitted this command and the synchronous subset cannot
		// cancel after submission. Either response means the two trusted
		// validators disagree, so fail closed instead of forwarding ambiguity.
		h.machine.Invalidate()
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		return protocol.CloseBrokerFault, false
	default:
		h.machine.Invalidate()
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		return protocol.CloseBrokerFault, false
	}

	if transition == scsi.TransitionInvalidated {
		defer h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
	}
	if err := h.store.ValidateSocket(leaseID, sessionID); err != nil {
		return protocol.CloseLeaseLoss, false
	}
	if !h.writeResult(connection, header, &result) {
		return protocol.CloseBrokerFault, false
	}
	if transition == scsi.TransitionInvalidated {
		h.store.InvalidateGeneration(control.Generation(header.MediaGeneration))
		if !h.writeInvalidationEvent(connection, header.SessionEpoch) {
			return protocol.CloseBrokerFault, false
		}
		return protocol.CloseGenerationChange, false
	}
	return 0, false
}

func completionFromResult(result protocol.Result) (scsi.Completion, bool) {
	switch result.Outcome {
	case protocol.OutcomeIOCTLCompleted:
		return scsi.Completion{
			IoctlCompleted: true,
			Status:         result.SCSIStatus, MaskedStatus: result.MaskedStatus, MessageStatus: result.MessageStatus,
			HostStatus: result.HostStatus, DriverStatus: result.DriverStatus,
			Info: result.SGInfo, Residual: result.Residual, DurationMS: result.DurationMS,
			Sense: result.Sense, Data: result.Data,
		}, true
	case protocol.OutcomeTransportFailed:
		failure := scsi.TransportFailureIOCTL
		switch result.TransportCode {
		case protocol.TransportInterruptedAmbiguous:
			failure = scsi.TransportFailureInterruptedAmbiguous
		case protocol.TransportDeviceRemoved:
			failure = scsi.TransportFailureDeviceRemoved
		case protocol.TransportResultInconsistent, protocol.TransportImpossibleResidual:
			failure = scsi.TransportFailureResultInconsistent
		case protocol.TransportIOCTLFailed:
		default:
			return scsi.Completion{}, false
		}
		return scsi.Completion{Failure: failure, OSErrno: result.OSErrno}, true
	default:
		return scsi.Completion{}, false
	}
}

func (h *Handler) writeInvalidationEvent(connection *websocket.Conn, sessionEpoch uint64) bool {
	return h.write(connection, protocol.Frame{
		Header: protocol.Header{MessageID: 1, SessionEpoch: sessionEpoch},
		Body: &protocol.Event{
			Code: protocol.EventMediaChanged, Reason: protocol.ReasonStateUncertain,
			ObservedUnixMS: uint64(h.now().UnixMilli()),
		},
	})
}

func completedResult(completion scsi.Completion, request *protocol.Exec, duration uint32) *protocol.Result {
	if !completion.IoctlCompleted {
		transportCode := protocol.TransportIOCTLFailed
		switch completion.Failure {
		case scsi.TransportFailureInterruptedAmbiguous:
			transportCode = protocol.TransportInterruptedAmbiguous
		case scsi.TransportFailureDeviceRemoved:
			transportCode = protocol.TransportDeviceRemoved
		case scsi.TransportFailureResultInconsistent:
			transportCode = protocol.TransportResultInconsistent
		}
		return &protocol.Result{
			Outcome: protocol.OutcomeTransportFailed, RequestedTransferLength: request.TransferLength,
			ClientReadEpoch: request.ClientReadEpoch, DurationMS: duration,
			TransportCode: transportCode, OSErrno: completion.OSErrno, SGTimeoutMS: request.TimeoutMS,
		}
	}
	return &protocol.Result{
		Outcome:    protocol.OutcomeIOCTLCompleted,
		SCSIStatus: completion.Status, MaskedStatus: completion.MaskedStatus, MessageStatus: completion.MessageStatus,
		HostStatus: completion.HostStatus, DriverStatus: completion.DriverStatus,
		Residual: completion.Residual, DurationMS: completion.DurationMS, SGInfo: completion.Info,
		RequestedTransferLength: request.TransferLength, ClientReadEpoch: request.ClientReadEpoch,
		SGTimeoutMS: request.TimeoutMS, Sense: completion.Sense, Data: completion.Data,
	}
}

func (h *Handler) writeResult(connection *websocket.Conn, request protocol.Header, result *protocol.Result) bool {
	return h.write(connection, protocol.Frame{Header: request, Body: result})
}

func (h *Handler) write(connection *websocket.Conn, frame protocol.Frame) bool {
	raw, err := frame.MarshalBinary()
	if err != nil {
		return false
	}
	defer clear(raw)
	ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	return connection.Write(ctx, websocket.MessageBinary, raw) == nil
}

func (h *Handler) preflight(r *http.Request) (string, bool) {
	if r.Method != http.MethodGet || r.URL.Path != "/ws/v1/drives/"+control.DriveID+"/scsi" ||
		r.Host != h.host || r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.User != nil {
		return "", false
	}
	if r.TLS == nil && !h.devHTTP {
		return "", false
	}
	origins := headerValues(r.Header, "Origin")
	fetchSites := headerValues(r.Header, "Sec-Fetch-Site")
	protocols := headerValues(r.Header, "Sec-WebSocket-Protocol")
	if len(origins) != 1 || origins[0] != h.origin || len(protocols) != 1 || protocols[0] != subprotocol ||
		len(fetchSites) > 1 || (len(fetchSites) == 1 && fetchSites[0] != "same-origin") {
		return "", false
	}
	var sessionID string
	count := 0
	for _, cookie := range r.Cookies() {
		if cookie.Name == h.cookieName {
			sessionID = cookie.Value
			count++
		}
	}
	if count != 1 {
		return "", false
	}
	if _, err := h.store.Authenticate(sessionID); err != nil {
		return "", false
	}
	return sessionID, true
}

func headerValues(header http.Header, name string) []string {
	var values []string
	for key, candidates := range header {
		if strings.EqualFold(key, name) {
			values = append(values, candidates...)
		}
	}
	return values
}

func (h *Handler) newEpoch() (uint64, error) {
	var raw [8]byte
	for {
		if _, err := io.ReadFull(h.random, raw[:]); err != nil {
			return 0, err
		}
		value := binary.BigEndian.Uint64(raw[:])
		if value != 0 {
			return value, nil
		}
	}
}

func (h *Handler) closeBrokerLease(generation control.Generation) {
	ctx, cancel := context.WithTimeout(context.Background(), brokerLeaseTimeout)
	defer cancel()
	_ = h.broker.CloseLease(ctx)
	// DEVICE_OBSERVATION/GENERATION is not implemented yet. Treat every
	// physical lease boundary as an uncertain continuity boundary so a later
	// browser must obtain a fresh candidate generation even for the same disc.
	h.invalidateGeneration(generation)
}

func (h *Handler) invalidateGeneration(generation control.Generation) {
	h.machine.Invalidate()
	h.store.InvalidateGeneration(generation)
}

func decodeLeaseID(encoded string) ([16]byte, error) {
	var leaseID [16]byte
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) != len(leaseID) {
		clear(raw)
		return leaseID, errors.New("invalid internal lease ID")
	}
	copy(leaseID[:], raw)
	clear(raw)
	if leaseID == ([16]byte{}) {
		return leaseID, errors.New("invalid internal lease ID")
	}
	return leaseID, nil
}

func elapsedMS(start, end time.Time) uint32 {
	if !end.After(start) {
		return 0
	}
	ms := end.Sub(start).Milliseconds()
	if ms > int64(^uint32(0)) {
		return ^uint32(0)
	}
	return uint32(ms)
}

func protocolGeneration(g control.Generation) protocol.Generation { return protocol.Generation(g) }
func scsiGeneration(g control.Generation) scsi.Generation         { return scsi.Generation(g) }
