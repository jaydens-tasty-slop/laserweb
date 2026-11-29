package brokeripc

import (
	"errors"
	"fmt"
	"sync"

	"laserweb/internal/protocol"
)

// ErrInvalidState identifies a well-framed message that is invalid for the
// current LSIP role, ordering, nonce, or request/lease correlation.
var ErrInvalidState = errors.New("brokeripc: invalid state")

// MaxCompletedLeasesPerConnection bounds replay history without eviction. A
// connection that completes this many leases must be replaced (and therefore
// use fresh boot nonces) before another lease can open.
const MaxCompletedLeasesPerConnection = 64

type Side uint8

const (
	SideDaemon Side = iota + 1
	SideBroker
)

type phase uint8

const (
	phaseInitial phase = iota
	phaseAwaitHelloAck
	phaseNeedHelloAck
	phaseIdle
	phaseAwaitLeaseReady
	phaseNeedLeaseReady
	phaseLeased
	phaseAwaitResult
	phaseNeedResult
	phaseClosed
)

// State validates the synchronous LSIP subset for one side of one connection.
// Every rejected Send or Receive is terminal: callers must close the Unix
// connection and construct a new State with fresh boot nonces rather than
// retrying on this State. It permits exactly one outstanding EXEC and
// intentionally rejects CANCEL and all asynchronous message types. RESULT
// echoes the complete EXEC correlation tuple, including its generation. Stale
// generation, transport-failed, and internal-failed results are also terminal.
//
// A non-evicting, fixed-size history rejects reopening a completed
// (session-epoch, lease-ID) pair. Exhausting the history is terminal instead of
// silently forgetting an older pair. Boot nonces scope this history to one
// connection; fresh nonces reject frames replayed across connections.
type State struct {
	mu sync.Mutex

	side        Side
	phase       phase
	local       Handshake
	daemonNonce [16]byte
	brokerNonce [16]byte
	pending     Header
	lease       Header
	lastID      uint64
	outstanding Header
	exec        execMetadata

	completedLeases [MaxCompletedLeasesPerConnection]completedLease
	completedCount  uint8
}

type completedLease struct {
	sessionEpoch uint64
	leaseID      [16]byte
}

type execMetadata struct {
	transferLength  uint32
	timeoutMS       uint32
	clientReadEpoch uint64
	read10          bool
}

// NewState constructs a daemon or broker state machine with that side's fresh,
// nonzero boot nonce and immutable local compatibility parameters.
func NewState(side Side, localNonce [16]byte, local Handshake) (*State, error) {
	if side != SideDaemon && side != SideBroker {
		return nil, invalidStatef("unknown side %d", side)
	}
	if zero16(localNonce) {
		return nil, invalidStatef("local boot nonce must be nonzero")
	}
	if err := validateHandshake(local); err != nil {
		return nil, invalidStatef("invalid local handshake: %v", err)
	}
	state := &State{side: side, phase: phaseInitial, local: local}
	if side == SideDaemon {
		state.daemonNonce = localNonce
	} else {
		state.brokerNonce = localNonce
	}
	return state, nil
}

// Send validates and records a frame sent by the local side.
func (s *State) Send(frame Frame) (Payload, error) {
	return s.apply(true, frame)
}

// Receive validates and records a frame received from the remote side.
func (s *State) Receive(frame Frame) (Payload, error) {
	return s.apply(false, frame)
}

func (s *State) apply(sending bool, frame Frame) (_ Payload, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.phase == phaseClosed {
		return nil, invalidStatef("connection is closed")
	}

	payload, err := ParsePayload(frame)
	if err != nil {
		s.closeActiveState()
		return nil, err
	}
	defer func() {
		if err != nil {
			clearOwnedPayload(payload)
			s.closeActiveState()
		} else if s.phase == phaseClosed {
			s.clearActiveState()
		}
	}()

	if frame.Header.Type == TypeFault {
		if (s.side == SideDaemon && sending) || (s.side == SideBroker && !sending) {
			return nil, invalidStatef("FAULT travels only from broker to daemon")
		}
		if err := s.acceptFault(frame.Header); err != nil {
			return nil, err
		}
		s.phase = phaseClosed
		return payload, nil
	}

	if s.side == SideDaemon {
		if sending {
			err = s.daemonSend(frame, payload)
		} else {
			err = s.daemonReceive(frame, payload)
		}
	} else if sending {
		err = s.brokerSend(frame, payload)
	} else {
		err = s.brokerReceive(frame, payload)
	}
	if err != nil {
		return nil, err
	}
	return payload, nil
}

func clearOwnedPayload(payload Payload) {
	switch value := payload.(type) {
	case *Exec:
		value.Clear()
	case *Result:
		value.Clear()
	}
}

func (s *State) daemonSend(frame Frame, payload Payload) error {
	switch s.phase {
	case phaseInitial:
		hello, ok := payload.(*Hello)
		if !ok {
			return s.unexpected(frame.Header.Type, "initial daemon send")
		}
		if err := s.acceptHello(frame.Header, hello.Handshake, true); err != nil {
			return err
		}
		s.phase = phaseAwaitHelloAck
		return nil
	case phaseIdle:
		if _, ok := payload.(*LeaseOpen); !ok {
			return s.unexpected(frame.Header.Type, "idle daemon send")
		}
		if err := s.acceptLeaseOpen(frame.Header); err != nil {
			return err
		}
		s.phase = phaseAwaitLeaseReady
		return nil
	case phaseLeased:
		switch value := payload.(type) {
		case *Exec:
			if err := s.acceptExec(frame.Header, value.Request); err != nil {
				return err
			}
			s.phase = phaseAwaitResult
			return nil
		case *LeaseClose:
			if err := s.acceptLeaseClose(frame.Header); err != nil {
				return err
			}
			s.clearLease()
			s.phase = phaseIdle
			return nil
		default:
			return s.unexpected(frame.Header.Type, "leased daemon send")
		}
	default:
		return s.unexpected(frame.Header.Type, "daemon send")
	}
}

func (s *State) daemonReceive(frame Frame, payload Payload) error {
	switch s.phase {
	case phaseAwaitHelloAck:
		ack, ok := payload.(*HelloAck)
		if !ok {
			return s.unexpected(frame.Header.Type, "daemon awaiting HELLO_ACK")
		}
		if err := s.acceptHelloAck(frame.Header, ack.Handshake, false); err != nil {
			return err
		}
		s.phase = phaseIdle
		return nil
	case phaseAwaitLeaseReady:
		if _, ok := payload.(*LeaseReady); !ok {
			return s.unexpected(frame.Header.Type, "daemon awaiting LEASE_READY")
		}
		if err := s.acceptLeaseReady(frame.Header); err != nil {
			return err
		}
		s.phase = phaseLeased
		return nil
	case phaseAwaitResult:
		result, ok := payload.(*Result)
		if !ok {
			return s.unexpected(frame.Header.Type, "daemon awaiting RESULT")
		}
		if err := s.acceptResult(frame.Header, result.Response); err != nil {
			return err
		}
		return nil
	default:
		return s.unexpected(frame.Header.Type, "daemon receive")
	}
}

func (s *State) brokerReceive(frame Frame, payload Payload) error {
	switch s.phase {
	case phaseInitial:
		hello, ok := payload.(*Hello)
		if !ok {
			return s.unexpected(frame.Header.Type, "initial broker receive")
		}
		if err := s.acceptHello(frame.Header, hello.Handshake, false); err != nil {
			return err
		}
		s.phase = phaseNeedHelloAck
		return nil
	case phaseIdle:
		if _, ok := payload.(*LeaseOpen); !ok {
			return s.unexpected(frame.Header.Type, "idle broker receive")
		}
		if err := s.acceptLeaseOpen(frame.Header); err != nil {
			return err
		}
		s.phase = phaseNeedLeaseReady
		return nil
	case phaseLeased:
		switch value := payload.(type) {
		case *Exec:
			if err := s.acceptExec(frame.Header, value.Request); err != nil {
				return err
			}
			s.phase = phaseNeedResult
			return nil
		case *LeaseClose:
			if err := s.acceptLeaseClose(frame.Header); err != nil {
				return err
			}
			s.clearLease()
			s.phase = phaseIdle
			return nil
		default:
			return s.unexpected(frame.Header.Type, "leased broker receive")
		}
	default:
		return s.unexpected(frame.Header.Type, "broker receive")
	}
}

func (s *State) brokerSend(frame Frame, payload Payload) error {
	switch s.phase {
	case phaseNeedHelloAck:
		ack, ok := payload.(*HelloAck)
		if !ok {
			return s.unexpected(frame.Header.Type, "broker owes HELLO_ACK")
		}
		if err := s.acceptHelloAck(frame.Header, ack.Handshake, true); err != nil {
			return err
		}
		s.phase = phaseIdle
		return nil
	case phaseNeedLeaseReady:
		if _, ok := payload.(*LeaseReady); !ok {
			return s.unexpected(frame.Header.Type, "broker owes LEASE_READY")
		}
		if err := s.acceptLeaseReady(frame.Header); err != nil {
			return err
		}
		s.phase = phaseLeased
		return nil
	case phaseNeedResult:
		result, ok := payload.(*Result)
		if !ok {
			return s.unexpected(frame.Header.Type, "broker owes RESULT")
		}
		if err := s.acceptResult(frame.Header, result.Response); err != nil {
			return err
		}
		return nil
	default:
		return s.unexpected(frame.Header.Type, "broker send")
	}
}

func (s *State) acceptHello(header Header, handshake Handshake, daemonSending bool) error {
	if header.MessageID != 0 || header.SessionEpoch != 0 || !zero16(header.Generation) || !zero16(header.LeaseID) {
		return invalidStatef("HELLO correlation fields must be zero")
	}
	if zero16(header.DaemonBootNonce) || !zero16(header.BrokerBootNonce) {
		return invalidStatef("HELLO requires a daemon nonce and zero broker nonce")
	}
	if daemonSending {
		if header.DaemonBootNonce != s.daemonNonce {
			return invalidStatef("HELLO daemon nonce differs from local nonce")
		}
		if handshake != s.local {
			s.phase = phaseClosed
			return invalidStatef("outgoing HELLO differs from local handshake")
		}
	} else {
		if !compatibleHandshake(s.local, handshake) {
			s.phase = phaseClosed
			return invalidStatef("received HELLO is incompatible with local handshake")
		}
		s.daemonNonce = header.DaemonBootNonce
	}
	return nil
}

func (s *State) acceptHelloAck(header Header, handshake Handshake, brokerSending bool) error {
	if header.MessageID != 0 || header.SessionEpoch != 0 || !zero16(header.Generation) || !zero16(header.LeaseID) {
		return invalidStatef("HELLO_ACK correlation fields must be zero")
	}
	if header.DaemonBootNonce != s.daemonNonce || zero16(header.BrokerBootNonce) {
		return invalidStatef("HELLO_ACK boot nonces are invalid")
	}
	if brokerSending {
		if header.BrokerBootNonce != s.brokerNonce {
			return invalidStatef("HELLO_ACK broker nonce differs from local nonce")
		}
		if handshake != s.local {
			s.phase = phaseClosed
			return invalidStatef("outgoing HELLO_ACK differs from local handshake")
		}
	} else {
		if !compatibleHandshake(s.local, handshake) {
			s.phase = phaseClosed
			return invalidStatef("received HELLO_ACK is incompatible with local handshake")
		}
		s.brokerNonce = header.BrokerBootNonce
	}
	return nil
}

func (s *State) acceptLeaseOpen(header Header) error {
	if err := s.requireNonces(header); err != nil {
		return err
	}
	if header.MessageID != 0 || header.SessionEpoch == 0 || zero16(header.LeaseID) {
		return invalidStatef("LEASE_OPEN requires zero message ID and nonzero session/lease IDs")
	}
	key := completedLease{sessionEpoch: header.SessionEpoch, leaseID: header.LeaseID}
	for index := uint8(0); index < s.completedCount; index++ {
		if s.completedLeases[index] == key {
			return invalidStatef("LEASE_OPEN replays a completed session/lease pair")
		}
	}
	if s.completedCount == MaxCompletedLeasesPerConnection {
		return invalidStatef("completed lease history is full; reconnect with fresh boot nonces")
	}
	s.pending = header
	return nil
}

func (s *State) acceptLeaseReady(header Header) error {
	if err := s.requireNonces(header); err != nil {
		return err
	}
	if header.MessageID != 0 || header.SessionEpoch != s.pending.SessionEpoch ||
		header.LeaseID != s.pending.LeaseID || zero16(header.Generation) {
		return invalidStatef("LEASE_READY does not match LEASE_OPEN or has zero generation")
	}
	if !zero16(s.pending.Generation) && header.Generation != s.pending.Generation {
		return invalidStatef("LEASE_READY changed a nonzero expected generation")
	}
	s.lease = header
	s.pending = Header{}
	s.lastID = 0
	return nil
}

func (s *State) acceptExec(header Header, request protocol.Exec) error {
	if err := s.requireLease(header, true); err != nil {
		return err
	}
	if header.MessageID <= s.lastID {
		return invalidStatef("EXEC message ID %d is not greater than %d", header.MessageID, s.lastID)
	}
	if request.TransferLength > s.local.MaximumDataInBytes {
		return invalidStatef("EXEC transfer length %d exceeds negotiated maximum %d", request.TransferLength, s.local.MaximumDataInBytes)
	}
	s.lastID = header.MessageID
	s.outstanding = header
	s.exec = execMetadata{
		transferLength:  request.TransferLength,
		timeoutMS:       request.TimeoutMS,
		clientReadEpoch: request.ClientReadEpoch,
		read10:          request.CDB[0] == 0x28,
	}
	return nil
}

func (s *State) acceptResult(header Header, response protocol.Result) error {
	if !sameCorrelation(header, s.outstanding) {
		return invalidStatef("RESULT correlation header differs from EXEC")
	}
	if response.RequestedTransferLength > s.local.MaximumDataInBytes || uint32(len(response.Data)) > s.local.MaximumDataInBytes {
		return invalidStatef("RESULT exceeds negotiated maximum data-in %d", s.local.MaximumDataInBytes)
	}
	if response.ClientReadEpoch != s.exec.clientReadEpoch || response.RequestedTransferLength != s.exec.transferLength {
		return invalidStatef("RESULT request metadata differs from EXEC")
	}
	switch response.Outcome {
	case protocol.OutcomeIOCTLCompleted:
		if response.SGTimeoutMS != s.exec.timeoutMS {
			return invalidStatef("completed RESULT timeout %d differs from EXEC timeout %d", response.SGTimeoutMS, s.exec.timeoutMS)
		}
		if s.exec.read10 && response.Residual != 0 && len(response.Data) != 0 {
			return invalidStatef("short READ(10) RESULT carries data")
		}
	case protocol.OutcomeTransportFailed:
		if response.TransportCode == protocol.TransportNone {
			return invalidStatef("transport-failed RESULT requires a transport code")
		}
		if response.SGTimeoutMS != 0 && response.SGTimeoutMS != s.exec.timeoutMS {
			return invalidStatef("transport-failed RESULT timeout %d differs from EXEC timeout %d", response.SGTimeoutMS, s.exec.timeoutMS)
		}
	}
	s.outstanding = Header{}
	s.exec = execMetadata{}
	s.phase = phaseAfterResult(response.Outcome)
	return nil
}

func phaseAfterResult(outcome protocol.Outcome) phase {
	switch outcome {
	case protocol.OutcomeStaleGeneration, protocol.OutcomeTransportFailed, protocol.OutcomeInternalFailed:
		return phaseClosed
	default:
		return phaseLeased
	}
}

func (s *State) acceptLeaseClose(header Header) error {
	if err := s.requireLease(header, false); err != nil {
		return err
	}
	s.completedLeases[s.completedCount] = completedLease{
		sessionEpoch: s.lease.SessionEpoch,
		leaseID:      s.lease.LeaseID,
	}
	s.completedCount++
	return nil
}

func (s *State) acceptFault(header Header) error {
	if s.phase == phaseAwaitHelloAck || s.phase == phaseNeedHelloAck {
		if header.MessageID != 0 || header.SessionEpoch != 0 || !zero16(header.Generation) || !zero16(header.LeaseID) ||
			header.DaemonBootNonce != s.daemonNonce || zero16(header.BrokerBootNonce) {
			return invalidStatef("handshake FAULT header is invalid")
		}
		if s.side == SideBroker {
			if header.BrokerBootNonce != s.brokerNonce {
				return invalidStatef("FAULT broker nonce differs from local nonce")
			}
		} else {
			s.brokerNonce = header.BrokerBootNonce
		}
		return nil
	}
	if err := s.requireNonces(header); err != nil {
		return err
	}
	switch s.phase {
	case phaseIdle:
		if header.MessageID != 0 || header.SessionEpoch != 0 || !zero16(header.Generation) || !zero16(header.LeaseID) {
			return invalidStatef("idle FAULT correlation fields must be zero")
		}
	case phaseAwaitLeaseReady, phaseNeedLeaseReady:
		if header.MessageID != 0 || header.SessionEpoch != s.pending.SessionEpoch ||
			header.Generation != s.pending.Generation || header.LeaseID != s.pending.LeaseID {
			return invalidStatef("FAULT does not match pending lease")
		}
	case phaseLeased:
		if err := s.requireLease(header, false); err != nil {
			return err
		}
	case phaseAwaitResult, phaseNeedResult:
		if !sameCorrelation(header, s.outstanding) {
			return invalidStatef("FAULT does not match outstanding EXEC")
		}
	default:
		return invalidStatef("FAULT is invalid before HELLO")
	}
	return nil
}

func (s *State) requireNonces(header Header) error {
	if header.DaemonBootNonce != s.daemonNonce || header.BrokerBootNonce != s.brokerNonce {
		return invalidStatef("boot nonce mismatch")
	}
	return nil
}

func (s *State) requireLease(header Header, requireMessageID bool) error {
	if err := s.requireNonces(header); err != nil {
		return err
	}
	if header.SessionEpoch != s.lease.SessionEpoch || header.Generation != s.lease.Generation || header.LeaseID != s.lease.LeaseID {
		return invalidStatef("lease correlation mismatch")
	}
	if requireMessageID == (header.MessageID == 0) {
		return invalidStatef("message ID zero rule violated")
	}
	return nil
}

func (s *State) clearLease() {
	s.clearActiveState()
}

func (s *State) clearActiveState() {
	s.pending = Header{}
	s.lease = Header{}
	s.outstanding = Header{}
	s.exec = execMetadata{}
	s.lastID = 0
}

func (s *State) closeActiveState() {
	s.clearActiveState()
	s.phase = phaseClosed
}

func (s *State) unexpected(messageType MessageType, action string) error {
	return invalidStatef("message type 0x%02x is invalid during %s (phase %d)", messageType, action, s.phase)
}

func zero16(value [16]byte) bool { return value == [16]byte{} }

func sameCorrelation(left, right Header) bool {
	return left.DaemonBootNonce == right.DaemonBootNonce &&
		left.BrokerBootNonce == right.BrokerBootNonce &&
		left.MessageID == right.MessageID &&
		left.SessionEpoch == right.SessionEpoch &&
		left.Generation == right.Generation &&
		left.LeaseID == right.LeaseID
}

func invalidStatef(format string, arguments ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidState, fmt.Sprintf(format, arguments...))
}
