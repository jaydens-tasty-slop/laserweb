package brokeripc

import (
	"errors"
	"sync"
	"testing"

	"laserweb/internal/protocol"
)

var (
	daemonNonce = [16]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}
	brokerNonce = [16]byte{16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1}
	generation  = [16]byte{0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf, 0xb0}
	leaseID     = [16]byte{0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf, 0xc0}
)

func mustState(t *testing.T, side Side, nonce [16]byte) *State {
	t.Helper()
	local := testHandshake()
	if side == SideBroker {
		local = ackHandshake()
	}
	return mustStateWithHandshake(t, side, nonce, local)
}

func mustStateWithHandshake(t *testing.T, side Side, nonce [16]byte, local Handshake) *State {
	t.Helper()
	state, err := NewState(side, nonce, local)
	if err != nil {
		t.Fatalf("NewState: %v", err)
	}
	return state
}

func mustFrame(t *testing.T, header Header, payload Payload) Frame {
	t.Helper()
	frame, err := NewFrame(header, payload)
	if err != nil {
		t.Fatalf("NewFrame(%T): %v", payload, err)
	}
	return frame
}

func exchange(t *testing.T, sender, receiver *State, header Header, payload Payload) Frame {
	t.Helper()
	frame := mustFrame(t, header, payload)
	if _, err := sender.Send(frame); err != nil {
		t.Fatalf("Send(%T): %v", payload, err)
	}
	if _, err := receiver.Receive(frame); err != nil {
		t.Fatalf("Receive(%T): %v", payload, err)
	}
	return frame
}

func ackHandshake() Handshake {
	handshake := testHandshake()
	handshake.BuildID = filled32(201)
	return handshake
}

func handshakeStates(t *testing.T) (*State, *State) {
	t.Helper()
	return handshakeStatesWith(t, testHandshake(), ackHandshake())
}

func handshakeStatesWith(t *testing.T, daemonHandshake, brokerHandshake Handshake) (*State, *State) {
	t.Helper()
	daemon := mustStateWithHandshake(t, SideDaemon, daemonNonce, daemonHandshake)
	broker := mustStateWithHandshake(t, SideBroker, brokerNonce, brokerHandshake)
	exchange(t, daemon, broker, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: daemonHandshake})
	exchange(t, broker, daemon, Header{
		DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce,
	}, &HelloAck{Handshake: brokerHandshake})
	return daemon, broker
}

func leasedStates(t *testing.T, expected [16]byte) (*State, *State, Header) {
	t.Helper()
	daemon, broker := handshakeStates(t)
	open := Header{
		DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce,
		SessionEpoch: 23, Generation: expected, LeaseID: leaseID,
	}
	exchange(t, daemon, broker, open, &LeaseOpen{})
	active := open
	active.Generation = generation
	exchange(t, broker, daemon, active, &LeaseReady{})
	return daemon, broker, active
}

func execHeader(active Header, messageID uint64) Header {
	active.MessageID = messageID
	return active
}

func TestSynchronousStateHappyPath(t *testing.T) {
	daemon, broker, active := leasedStates(t, [16]byte{})
	exec := testExec()
	requestHeader := execHeader(active, 1)
	exchange(t, daemon, broker, requestHeader, &Exec{Request: exec})
	exchange(t, broker, daemon, requestHeader, &Result{Response: testResult()})

	second := exec
	second.ClientReadEpoch++
	secondHeader := execHeader(active, 2)
	exchange(t, daemon, broker, secondHeader, &Exec{Request: second})
	secondResult := testResult()
	secondResult.ClientReadEpoch = second.ClientReadEpoch
	exchange(t, broker, daemon, secondHeader, &Result{Response: secondResult})

	active.MessageID = 0
	exchange(t, daemon, broker, active, &LeaseClose{})
	if daemon.phase != phaseIdle || broker.phase != phaseIdle {
		t.Fatalf("close phases = daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func completeLeases(t *testing.T, count int) (*State, *State, Header) {
	t.Helper()
	daemon, broker := handshakeStates(t)
	var first Header
	for index := 0; index < count; index++ {
		id := leaseID
		id[0] = byte(index + 1)
		open := Header{
			DaemonBootNonce: daemonNonce,
			BrokerBootNonce: brokerNonce,
			SessionEpoch:    uint64(index + 1),
			LeaseID:         id,
		}
		if index == 0 {
			first = open
		}
		exchange(t, daemon, broker, open, &LeaseOpen{})
		active := open
		active.Generation = generation
		exchange(t, broker, daemon, active, &LeaseReady{})
		exchange(t, daemon, broker, active, &LeaseClose{})
	}
	return daemon, broker, first
}

func TestCompletedLeaseCannotReopen(t *testing.T) {
	daemon, broker, first := completeLeases(t, 1)

	// The completed identity is generation-independent: changing an expected
	// generation does not turn the same session/lease pair into a new lease.
	first.Generation = generation
	replay := mustFrame(t, first, &LeaseOpen{})
	if _, err := daemon.Send(replay); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon replay error = %v", err)
	}
	if _, err := broker.Receive(replay); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker replay error = %v", err)
	}
	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("replay phases = daemon %d, broker %d", daemon.phase, broker.phase)
	}
	if daemon.completedCount != 1 || broker.completedCount != 1 {
		t.Fatalf("history counts = daemon %d, broker %d", daemon.completedCount, broker.completedCount)
	}
}

func TestCompletedLeaseHistoryIsBoundedAndNeverEvicts(t *testing.T) {
	daemon, broker, first := completeLeases(t, MaxCompletedLeasesPerConnection)
	if len(daemon.completedLeases) != MaxCompletedLeasesPerConnection ||
		len(broker.completedLeases) != MaxCompletedLeasesPerConnection {
		t.Fatal("completed lease history is not a fixed-size array")
	}
	if int(daemon.completedCount) != MaxCompletedLeasesPerConnection ||
		int(broker.completedCount) != MaxCompletedLeasesPerConnection {
		t.Fatalf("history counts = daemon %d, broker %d", daemon.completedCount, broker.completedCount)
	}
	if daemon.completedLeases[0] != (completedLease{sessionEpoch: first.SessionEpoch, leaseID: first.LeaseID}) {
		t.Fatal("oldest completed lease was evicted")
	}

	newID := leaseID
	newID[0] = MaxCompletedLeasesPerConnection + 1
	newOpen := Header{
		DaemonBootNonce: daemonNonce,
		BrokerBootNonce: brokerNonce,
		SessionEpoch:    MaxCompletedLeasesPerConnection + 1,
		LeaseID:         newID,
	}
	frame := mustFrame(t, newOpen, &LeaseOpen{})
	if _, err := daemon.Send(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon full-history error = %v", err)
	}
	if _, err := broker.Receive(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker full-history error = %v", err)
	}
	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("full-history phases = daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func TestSemanticAndPayloadErrorsAreFailClosed(t *testing.T) {
	t.Run("semantic", func(t *testing.T) {
		state := mustState(t, SideDaemon, daemonNonce)
		ack := mustFrame(t, Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}, &HelloAck{Handshake: ackHandshake()})
		if _, err := state.Receive(ack); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("out-of-order ACK error = %v", err)
		}
		if state.phase != phaseClosed {
			t.Fatalf("out-of-order ACK phase = %d", state.phase)
		}
		if _, err := state.Send(mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("post-error retry = %v", err)
		}
	})

	t.Run("payload", func(t *testing.T) {
		state := mustState(t, SideDaemon, daemonNonce)
		unsupported := Frame{Header: testHeader(TypeCancel, CancelBodySize), Body: make([]byte, CancelBodySize)}
		if _, err := state.Send(unsupported); !errors.Is(err, ErrInvalidPayload) {
			t.Fatalf("unsupported payload error = %v", err)
		}
		if state.phase != phaseClosed {
			t.Fatalf("unsupported payload phase = %d", state.phase)
		}
	})
}

func TestNonzeroLeaseGenerationCannotChange(t *testing.T) {
	daemon, broker := handshakeStates(t)
	open := Header{
		DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce,
		SessionEpoch: 23, Generation: generation, LeaseID: leaseID,
	}
	exchange(t, daemon, broker, open, &LeaseOpen{})
	wrong := open
	wrong.Generation[0] ^= 1
	frame := mustFrame(t, wrong, &LeaseReady{})
	if _, err := broker.Send(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("changed generation error = %v", err)
	}
	if _, err := daemon.Receive(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("changed generation receive error = %v", err)
	}
	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("mismatched LEASE_READY was not terminal: daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func TestSecondOutstandingExecIsTerminal(t *testing.T) {
	daemon, broker, active := leasedStates(t, generation)
	firstHeader := execHeader(active, 1)
	first := mustFrame(t, firstHeader, &Exec{Request: testExec()})
	if _, err := daemon.Send(first); err != nil {
		t.Fatal(err)
	}
	if _, err := broker.Receive(first); err != nil {
		t.Fatal(err)
	}

	secondExec := testExec()
	secondExec.ClientReadEpoch++
	second := mustFrame(t, execHeader(active, 2), &Exec{Request: secondExec})
	if _, err := daemon.Send(second); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("second daemon EXEC error = %v", err)
	}
	if _, err := broker.Receive(second); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("second broker EXEC error = %v", err)
	}

	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("second outstanding EXEC was not terminal: daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func TestStateRejectsBadHelloHeaders(t *testing.T) {
	valid := Header{DaemonBootNonce: daemonNonce}
	tests := map[string]func(*Header){
		"zero daemon nonce": func(header *Header) { header.DaemonBootNonce = [16]byte{} },
		"broker nonce":      func(header *Header) { header.BrokerBootNonce = brokerNonce },
		"message ID":        func(header *Header) { header.MessageID = 1 },
		"session epoch":     func(header *Header) { header.SessionEpoch = 1 },
		"generation":        func(header *Header) { header.Generation = generation },
		"lease ID":          func(header *Header) { header.LeaseID = leaseID },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			header := valid
			mutate(&header)
			frame := mustFrame(t, header, &Hello{Handshake: testHandshake()})
			state := mustState(t, SideDaemon, daemonNonce)
			if _, err := state.Send(frame); !errors.Is(err, ErrInvalidState) {
				t.Fatalf("Send error = %v", err)
			}
			if state.phase != phaseClosed {
				t.Fatalf("rejected HELLO changed phase to %d", state.phase)
			}
		})
	}
}

func TestStateRejectsBadAck(t *testing.T) {
	newWaitingDaemon := func(t *testing.T) *State {
		state := mustState(t, SideDaemon, daemonNonce)
		frame := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
		if _, err := state.Send(frame); err != nil {
			t.Fatal(err)
		}
		return state
	}
	validHeader := Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}
	t.Run("nonce", func(t *testing.T) {
		header := validHeader
		header.DaemonBootNonce[0] ^= 1
		frame := mustFrame(t, header, &HelloAck{Handshake: ackHandshake()})
		if _, err := newWaitingDaemon(t).Receive(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Receive error = %v", err)
		}
	})
	t.Run("correlation", func(t *testing.T) {
		header := validHeader
		header.MessageID = 1
		frame := mustFrame(t, header, &HelloAck{Handshake: ackHandshake()})
		if _, err := newWaitingDaemon(t).Receive(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Receive error = %v", err)
		}
	})
	t.Run("parameters", func(t *testing.T) {
		handshake := ackHandshake()
		handshake.PolicyHash[0] ^= 1
		wrongHeader := validHeader
		wrongHeader.BrokerBootNonce[0] ^= 0x80
		frame := mustFrame(t, wrongHeader, &HelloAck{Handshake: handshake})
		state := newWaitingDaemon(t)
		if _, err := state.Receive(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Receive error = %v", err)
		}
		// Compatibility failure is terminal; a correct retry cannot revive it.
		if _, err := state.Receive(mustFrame(t, validHeader, &HelloAck{Handshake: ackHandshake()})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("post-mismatch ACK error = %v", err)
		}
	})
}

func TestLocalHandshakeCannotBeSelectedByPeerOrCaller(t *testing.T) {
	t.Run("received HELLO", func(t *testing.T) {
		broker := mustState(t, SideBroker, brokerNonce)
		attacker := testHandshake()
		attacker.PolicyHash[0] ^= 1
		bad := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: attacker})
		if _, err := broker.Receive(bad); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("attacker HELLO error = %v", err)
		}
		good := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
		if _, err := broker.Receive(good); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("post-mismatch HELLO error = %v", err)
		}
	})

	t.Run("outgoing HELLO", func(t *testing.T) {
		daemon := mustState(t, SideDaemon, daemonNonce)
		attacker := testHandshake()
		attacker.BuildID[0] ^= 1 // Build IDs may differ across peers, not from local configuration.
		frame := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: attacker})
		if _, err := daemon.Send(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("caller-selected HELLO error = %v", err)
		}
		good := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
		if _, err := daemon.Send(good); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("post-mismatch HELLO error = %v", err)
		}
	})

	t.Run("outgoing HELLO_ACK", func(t *testing.T) {
		broker := mustState(t, SideBroker, brokerNonce)
		hello := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
		if _, err := broker.Receive(hello); err != nil {
			t.Fatal(err)
		}
		attacker := ackHandshake()
		attacker.BuildID[0] ^= 1
		frame := mustFrame(t, Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}, &HelloAck{Handshake: attacker})
		if _, err := broker.Send(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("caller-selected HELLO_ACK error = %v", err)
		}
	})
}

func TestNegotiatedDataInLimitRejectsLargerExec(t *testing.T) {
	daemonHandshake := testHandshake()
	daemonHandshake.MaximumDataInBytes = 2048
	brokerHandshake := daemonHandshake
	brokerHandshake.BuildID = ackHandshake().BuildID
	daemon, broker := handshakeStatesWith(t, daemonHandshake, brokerHandshake)
	open := Header{
		DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce,
		SessionEpoch: 23, Generation: generation, LeaseID: leaseID,
	}
	exchange(t, daemon, broker, open, &LeaseOpen{})
	exchange(t, broker, daemon, open, &LeaseReady{})

	request := testExec()
	request.CDB = []byte{0x28, 0, 0, 0, 0, 0, 0, 0, 2, 0}
	request.TransferLength = 4096
	frame := mustFrame(t, execHeader(open, 1), &Exec{Request: request})
	if _, err := daemon.Send(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon 4-KiB EXEC error = %v", err)
	}
	if _, err := broker.Receive(frame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker 4-KiB EXEC error = %v", err)
	}

	// A semantic violation closes a connection. Use a fresh pair to exercise
	// RESULT bounds rather than treating the rejected EXEC as recoverable.
	daemon, broker = handshakeStatesWith(t, daemonHandshake, brokerHandshake)
	exchange(t, daemon, broker, open, &LeaseOpen{})
	exchange(t, broker, daemon, open, &LeaseReady{})
	request.CDB[8] = 1
	request.TransferLength = 2048
	validHeader := execHeader(open, 2)
	exchange(t, daemon, broker, validHeader, &Exec{Request: request})
	oversizedResult := protocol.Result{
		Outcome: protocol.OutcomePolicyRejected, PolicyCode: protocol.PolicyTransferTooLarge,
		RequestedTransferLength: 4096, ClientReadEpoch: request.ClientReadEpoch,
	}
	resultFrame := mustFrame(t, validHeader, &Result{Response: oversizedResult})
	if _, err := broker.Send(resultFrame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker 4-KiB RESULT error = %v", err)
	}
	if _, err := daemon.Receive(resultFrame); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon 4-KiB RESULT error = %v", err)
	}
}

func TestResultTimeoutMustCorrelateWithExec(t *testing.T) {
	makeOutstanding := func(t *testing.T) (*State, *State, Header) {
		daemon, broker, active := leasedStates(t, generation)
		header := execHeader(active, 1)
		exchange(t, daemon, broker, header, &Exec{Request: testExec()})
		return daemon, broker, header
	}

	t.Run("completed mismatch", func(t *testing.T) {
		daemon, broker, header := makeOutstanding(t)
		response := testResult()
		response.SGTimeoutMS++
		frame := mustFrame(t, header, &Result{Response: response})
		if _, err := broker.Send(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("broker timeout mismatch error = %v", err)
		}
		if _, err := daemon.Receive(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("daemon timeout mismatch error = %v", err)
		}
		if daemon.phase != phaseClosed || broker.phase != phaseClosed {
			t.Fatalf("timeout mismatch was not terminal: daemon %d, broker %d", daemon.phase, broker.phase)
		}
	})

	for _, test := range []struct {
		name    string
		timeout uint32
		valid   bool
	}{
		{name: "transport pre-ioctl", timeout: 0, valid: true},
		{name: "transport submitted", timeout: protocol.MinTimeoutMS, valid: true},
		{name: "transport mismatch", timeout: protocol.MinTimeoutMS + 1, valid: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			daemon, broker, header := makeOutstanding(t)
			response := protocol.Result{
				Outcome: protocol.OutcomeTransportFailed, RequestedTransferLength: 36,
				ClientReadEpoch: 19, TransportCode: protocol.TransportIOCTLFailed,
				SGTimeoutMS: test.timeout,
			}
			frame := mustFrame(t, header, &Result{Response: response})
			_, brokerErr := broker.Send(frame)
			_, daemonErr := daemon.Receive(frame)
			if test.valid {
				if brokerErr != nil || daemonErr != nil {
					t.Fatalf("valid transport RESULT errors = broker %v, daemon %v", brokerErr, daemonErr)
				}
			} else if !errors.Is(brokerErr, ErrInvalidState) || !errors.Is(daemonErr, ErrInvalidState) {
				t.Fatalf("mismatch errors = broker %v, daemon %v", brokerErr, daemonErr)
			}
		})
	}
}

func TestTerminalResultsCloseBothStates(t *testing.T) {
	tests := []struct {
		name          string
		outcome       protocol.Outcome
		transportCode protocol.TransportCode
	}{
		{name: "stale generation", outcome: protocol.OutcomeStaleGeneration},
		{
			name:          "interrupted ambiguous",
			outcome:       protocol.OutcomeTransportFailed,
			transportCode: protocol.TransportInterruptedAmbiguous,
		},
		{
			name:          "general transport failure",
			outcome:       protocol.OutcomeTransportFailed,
			transportCode: protocol.TransportIOCTLFailed,
		},
		{name: "internal failure", outcome: protocol.OutcomeInternalFailed},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			daemon, broker, active := leasedStates(t, generation)
			request := testExec()
			header := execHeader(active, 1)
			exchange(t, daemon, broker, header, &Exec{Request: request})

			response := protocol.Result{
				Outcome:                 test.outcome,
				RequestedTransferLength: request.TransferLength,
				ClientReadEpoch:         request.ClientReadEpoch,
				TransportCode:           test.transportCode,
			}
			if test.outcome == protocol.OutcomeTransportFailed {
				response.SGTimeoutMS = request.TimeoutMS
			}
			exchange(t, broker, daemon, header, &Result{Response: response})
			if daemon.phase != phaseClosed || broker.phase != phaseClosed {
				t.Fatalf("terminal phases = daemon %d, broker %d", daemon.phase, broker.phase)
			}

			nextRequest := request
			nextRequest.ClientReadEpoch++
			next := mustFrame(t, execHeader(active, 2), &Exec{Request: nextRequest})
			if _, err := daemon.Send(next); !errors.Is(err, ErrInvalidState) {
				t.Fatalf("daemon post-terminal EXEC error = %v", err)
			}
			if _, err := broker.Receive(next); !errors.Is(err, ErrInvalidState) {
				t.Fatalf("broker post-terminal EXEC error = %v", err)
			}
		})
	}
}

func TestCancelledResultReturnsBothStatesToLease(t *testing.T) {
	daemon, broker, active := leasedStates(t, generation)
	request := testExec()
	header := execHeader(active, 1)
	exchange(t, daemon, broker, header, &Exec{Request: request})
	exchange(t, broker, daemon, header, &Result{Response: protocol.Result{
		Outcome:                 protocol.OutcomeCancelledBeforeSubmit,
		RequestedTransferLength: request.TransferLength,
		ClientReadEpoch:         request.ClientReadEpoch,
	}})

	nextRequest := request
	nextRequest.ClientReadEpoch++
	exchange(t, daemon, broker, execHeader(active, 2), &Exec{Request: nextRequest})
}

func TestShortRead10ResultDoesNotExposeData(t *testing.T) {
	daemon, broker, active := leasedStates(t, generation)
	request := protocol.Exec{
		Direction:       protocol.DirectionFromDevice,
		TimeoutMS:       protocol.MinTimeoutMS,
		TransferLength:  2048,
		ClientReadEpoch: 19,
		CDB:             []byte{0x28, 0, 0, 0, 0, 0, 0, 0, 1, 0},
	}
	header := execHeader(active, 1)
	frame := mustFrame(t, header, &Exec{Request: request})
	daemonPayload, err := daemon.Send(frame)
	if err != nil {
		t.Fatal(err)
	}
	brokerPayload, err := broker.Receive(frame)
	if err != nil {
		t.Fatal(err)
	}
	// State must retain only immutable scalar command metadata, not these
	// caller-owned decoded CDB slices.
	daemonPayload.(*Exec).Request.CDB[0] = 0x12
	brokerPayload.(*Exec).Request.CDB[0] = 0x12

	partial := protocol.Result{
		Outcome:                 protocol.OutcomeIOCTLCompleted,
		Residual:                1024,
		RequestedTransferLength: request.TransferLength,
		ClientReadEpoch:         request.ClientReadEpoch,
		SGTimeoutMS:             request.TimeoutMS,
		Data:                    make([]byte, 1024),
	}
	bad := mustFrame(t, header, &Result{Response: partial})
	if _, err := broker.Send(bad); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker short READ(10) error = %v", err)
	}
	if _, err := daemon.Receive(bad); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon short READ(10) error = %v", err)
	}
	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("rejected result phases = daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func TestTransportFailedResultRequiresCode(t *testing.T) {
	daemon, broker, active := leasedStates(t, generation)
	request := testExec()
	header := execHeader(active, 1)
	exchange(t, daemon, broker, header, &Exec{Request: request})

	response := protocol.Result{
		Outcome:                 protocol.OutcomeTransportFailed,
		RequestedTransferLength: request.TransferLength,
		ClientReadEpoch:         request.ClientReadEpoch,
	}
	bad := mustFrame(t, header, &Result{Response: response})
	if _, err := broker.Send(bad); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker missing transport code error = %v", err)
	}
	if _, err := daemon.Receive(bad); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon missing transport code error = %v", err)
	}

	if daemon.phase != phaseClosed || broker.phase != phaseClosed {
		t.Fatalf("invalid transport result was not terminal: daemon %d, broker %d", daemon.phase, broker.phase)
	}
}

func TestLeaseAndExecHeaderRules(t *testing.T) {
	base := Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce, SessionEpoch: 5, LeaseID: leaseID}
	for name, mutate := range map[string]func(*Header){
		"message ID":   func(header *Header) { header.MessageID = 1 },
		"zero session": func(header *Header) { header.SessionEpoch = 0 },
		"zero lease":   func(header *Header) { header.LeaseID = [16]byte{} },
		"nonce":        func(header *Header) { header.BrokerBootNonce[0] ^= 1 },
	} {
		t.Run("lease "+name, func(t *testing.T) {
			daemon, _ := handshakeStates(t)
			header := base
			mutate(&header)
			if _, err := daemon.Send(mustFrame(t, header, &LeaseOpen{})); !errors.Is(err, ErrInvalidState) {
				t.Fatalf("LEASE_OPEN error = %v", err)
			}
			if daemon.phase != phaseClosed {
				t.Fatalf("LEASE_OPEN violation phase = %d", daemon.phase)
			}
		})
	}

	ready := base
	ready.Generation = generation
	validExec := execHeader(ready, 1)
	for name, mutate := range map[string]func(*Header){
		"zero message": func(header *Header) { header.MessageID = 0 },
		"session":      func(header *Header) { header.SessionEpoch++ },
		"generation":   func(header *Header) { header.Generation[0] ^= 1 },
		"lease":        func(header *Header) { header.LeaseID[0] ^= 1 },
		"nonce":        func(header *Header) { header.DaemonBootNonce[0] ^= 1 },
	} {
		t.Run("exec "+name, func(t *testing.T) {
			daemon, _, _ := leasedStates(t, generation)
			header := validExec
			mutate(&header)
			if _, err := daemon.Send(mustFrame(t, header, &Exec{Request: testExec()})); !errors.Is(err, ErrInvalidState) {
				t.Fatalf("EXEC error = %v", err)
			}
			if daemon.phase != phaseClosed {
				t.Fatalf("EXEC violation phase = %d", daemon.phase)
			}
		})
	}
}

func TestResultMustMatchExec(t *testing.T) {
	makeOutstanding := func(t *testing.T) (*State, Header) {
		daemon, _, active := leasedStates(t, generation)
		header := execHeader(active, 8)
		if _, err := daemon.Send(mustFrame(t, header, &Exec{Request: testExec()})); err != nil {
			t.Fatal(err)
		}
		return daemon, header
	}

	t.Run("header", func(t *testing.T) {
		daemon, header := makeOutstanding(t)
		header.MessageID++
		if _, err := daemon.Receive(mustFrame(t, header, &Result{Response: testResult()})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("wrong header error = %v", err)
		}
		if daemon.phase != phaseClosed {
			t.Fatalf("wrong header phase = %d", daemon.phase)
		}
	})

	t.Run("metadata", func(t *testing.T) {
		daemon, header := makeOutstanding(t)
		wrong := testResult()
		wrong.ClientReadEpoch++
		if _, err := daemon.Receive(mustFrame(t, header, &Result{Response: wrong})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("wrong metadata error = %v", err)
		}
		if daemon.phase != phaseClosed {
			t.Fatalf("wrong metadata phase = %d", daemon.phase)
		}
	})

	t.Run("non-increasing message ID", func(t *testing.T) {
		daemon, header := makeOutstanding(t)
		if _, err := daemon.Receive(mustFrame(t, header, &Result{Response: testResult()})); err != nil {
			t.Fatal(err)
		}
		if _, err := daemon.Send(mustFrame(t, header, &Exec{Request: testExec()})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("non-increasing message ID error = %v", err)
		}
	})
}

func TestFaultDirectionCorrelationAndTerminalState(t *testing.T) {
	t.Run("handshake", func(t *testing.T) {
		daemon := mustState(t, SideDaemon, daemonNonce)
		broker := mustState(t, SideBroker, brokerNonce)
		hello := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
		if _, err := daemon.Send(hello); err != nil {
			t.Fatal(err)
		}
		if _, err := broker.Receive(hello); err != nil {
			t.Fatal(err)
		}
		fault := mustFrame(t, Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}, &Fault{Code: FaultIncompatible})
		if _, err := broker.Send(fault); err != nil {
			t.Fatalf("Send fault: %v", err)
		}
		if _, err := daemon.Receive(fault); err != nil {
			t.Fatalf("Receive fault: %v", err)
		}
		if _, err := daemon.Receive(fault); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("post-fault Receive error = %v", err)
		}
	})

	t.Run("idle", func(t *testing.T) {
		daemon, broker := handshakeStates(t)
		header := Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}
		exchange(t, broker, daemon, header, &Fault{Code: FaultBrokerShutdown})
	})

	t.Run("pending lease", func(t *testing.T) {
		daemon, broker := handshakeStates(t)
		header := Header{
			DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce,
			SessionEpoch: 23, Generation: generation, LeaseID: leaseID,
		}
		exchange(t, daemon, broker, header, &LeaseOpen{})
		wrong := header
		wrong.SessionEpoch++
		frame := mustFrame(t, wrong, &Fault{Code: FaultLeaseBusy})
		if _, err := broker.Send(frame); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("wrong pending fault error = %v", err)
		}
		if broker.phase != phaseClosed {
			t.Fatalf("wrong pending FAULT phase = %d", broker.phase)
		}
	})

	t.Run("leased", func(t *testing.T) {
		daemon, broker, active := leasedStates(t, generation)
		active.MessageID = 0
		exchange(t, broker, daemon, active, &Fault{Code: FaultInternal})
	})

	t.Run("wrong direction", func(t *testing.T) {
		daemon := mustState(t, SideDaemon, daemonNonce)
		fault := mustFrame(t, Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}, &Fault{Code: FaultProtocol})
		if _, err := daemon.Send(fault); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("daemon fault error = %v", err)
		}
	})

	t.Run("outstanding", func(t *testing.T) {
		daemon, broker, active := leasedStates(t, generation)
		header := execHeader(active, 1)
		exchange(t, daemon, broker, header, &Exec{Request: testExec()})
		wrong := header
		wrong.MessageID++
		if _, err := broker.Send(mustFrame(t, wrong, &Fault{Code: FaultGeneration})); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("wrong fault correlation error = %v", err)
		}
		if broker.phase != phaseClosed {
			t.Fatalf("wrong outstanding FAULT phase = %d", broker.phase)
		}
	})
}

func TestDirectionAndUnsupportedTypes(t *testing.T) {
	daemon := mustState(t, SideDaemon, daemonNonce)
	broker := mustState(t, SideBroker, brokerNonce)
	hello := mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
	if _, err := daemon.Receive(hello); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("daemon receiving HELLO error = %v", err)
	}
	if _, err := broker.Send(hello); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("broker sending HELLO error = %v", err)
	}
	daemon = mustState(t, SideDaemon, daemonNonce)
	cancel := Frame{Header: testHeader(TypeCancel, CancelBodySize), Body: make([]byte, CancelBodySize)}
	if _, err := daemon.Send(cancel); !errors.Is(err, ErrInvalidPayload) {
		t.Fatalf("CANCEL error = %v", err)
	}
}

func TestStateConcurrentSendStillAllowsOneExec(t *testing.T) {
	daemon, _, active := leasedStates(t, generation)
	frames := []Frame{
		mustFrame(t, execHeader(active, 1), &Exec{Request: testExec()}),
		mustFrame(t, execHeader(active, 2), &Exec{Request: testExec()}),
	}
	var wait sync.WaitGroup
	wait.Add(len(frames))
	results := make(chan error, len(frames))
	for _, frame := range frames {
		go func() {
			defer wait.Done()
			_, err := daemon.Send(frame)
			results <- err
		}()
	}
	wait.Wait()
	close(results)
	successes := 0
	for err := range results {
		if err == nil {
			successes++
		} else if !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Send error = %v", err)
		}
	}
	if successes != 1 {
		t.Fatalf("successful concurrent EXECs = %d, want 1", successes)
	}
}

func TestNewStateRejectsInvalidOptions(t *testing.T) {
	if state, err := NewState(0, daemonNonce, testHandshake()); state != nil || !errors.Is(err, ErrInvalidState) {
		t.Fatalf("unknown side = %#v, %v", state, err)
	}
	if state, err := NewState(SideDaemon, [16]byte{}, testHandshake()); state != nil || !errors.Is(err, ErrInvalidState) {
		t.Fatalf("zero nonce = %#v, %v", state, err)
	}
	invalidHandshake := testHandshake()
	invalidHandshake.PolicyRevision = 0
	if state, err := NewState(SideDaemon, daemonNonce, invalidHandshake); state != nil || !errors.Is(err, ErrInvalidState) {
		t.Fatalf("invalid handshake = %#v, %v", state, err)
	}
}

func FuzzStateOrderingIsFailClosed(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5, 6})
	f.Add([]byte{0, 1, 2, 3, 4, 5, 6, 2})
	f.Add([]byte{1, 0, 1, 2})
	f.Add([]byte{0, 1, 2, 3, 4, 4, 5})
	f.Add([]byte{7, 0})

	f.Fuzz(func(t *testing.T, actions []byte) {
		if len(actions) > 128 {
			actions = actions[:128]
		}
		state := mustState(t, SideDaemon, daemonNonce)
		modelPhase := phaseInitial
		completed := false
		nextMessageID := uint64(1)
		outstandingID := uint64(0)
		active := Header{
			DaemonBootNonce: daemonNonce,
			BrokerBootNonce: brokerNonce,
			SessionEpoch:    23,
			Generation:      generation,
			LeaseID:         leaseID,
		}

		for _, rawAction := range actions {
			action := rawAction % 8
			var (
				frame   Frame
				sending bool
			)
			switch action {
			case 0:
				frame = mustFrame(t, Header{DaemonBootNonce: daemonNonce}, &Hello{Handshake: testHandshake()})
				sending = true
			case 1:
				frame = mustFrame(t, Header{DaemonBootNonce: daemonNonce, BrokerBootNonce: brokerNonce}, &HelloAck{Handshake: ackHandshake()})
			case 2:
				open := active
				open.Generation = [16]byte{}
				frame = mustFrame(t, open, &LeaseOpen{})
				sending = true
			case 3:
				frame = mustFrame(t, active, &LeaseReady{})
			case 4:
				frame = mustFrame(t, execHeader(active, nextMessageID), &Exec{Request: testExec()})
				sending = true
			case 5:
				frame = mustFrame(t, execHeader(active, outstandingID), &Result{Response: testResult()})
			case 6:
				frame = mustFrame(t, active, &LeaseClose{})
				sending = true
			case 7:
				frame = Frame{Header: testHeader(TypeCancel, CancelBodySize), Body: make([]byte, CancelBodySize)}
				sending = true
			}

			wantSuccess := false
			nextPhase := modelPhase
			switch {
			case modelPhase == phaseInitial && action == 0:
				wantSuccess, nextPhase = true, phaseAwaitHelloAck
			case modelPhase == phaseAwaitHelloAck && action == 1:
				wantSuccess, nextPhase = true, phaseIdle
			case modelPhase == phaseIdle && action == 2 && !completed:
				wantSuccess, nextPhase = true, phaseAwaitLeaseReady
			case modelPhase == phaseAwaitLeaseReady && action == 3:
				wantSuccess, nextPhase = true, phaseLeased
			case modelPhase == phaseLeased && action == 4:
				wantSuccess, nextPhase = true, phaseAwaitResult
			case modelPhase == phaseAwaitResult && action == 5:
				wantSuccess, nextPhase = true, phaseLeased
			case modelPhase == phaseLeased && action == 6:
				wantSuccess, nextPhase = true, phaseIdle
			}

			var payload Payload
			var err error
			if sending {
				payload, err = state.Send(frame)
			} else {
				payload, err = state.Receive(frame)
			}
			frame.Clear()
			clearOwnedPayload(payload)

			if wantSuccess {
				if err != nil {
					t.Fatalf("action %d in model phase %d: %v", action, modelPhase, err)
				}
				if action == 6 {
					completed = true
				} else if action == 4 {
					outstandingID = nextMessageID
					nextMessageID++
				}
				modelPhase = nextPhase
				if state.phase != modelPhase {
					t.Fatalf("action %d phase = %d, want %d", action, state.phase, modelPhase)
				}
				continue
			}

			if err == nil {
				t.Fatalf("action %d unexpectedly succeeded in model phase %d", action, modelPhase)
			}
			if state.phase != phaseClosed {
				t.Fatalf("action %d failure left phase %d", action, state.phase)
			}
			modelPhase = phaseClosed
		}
	})
}

func FuzzResultCorrelationMismatchIsFatal(f *testing.F) {
	f.Add(uint8(0), uint8(1), uint64(1), false)
	f.Add(uint8(5), uint8(0xff), uint64(27), true)
	f.Add(uint8(8), uint8(3), uint64(9), false)

	f.Fuzz(func(t *testing.T, selector, mask uint8, messageID uint64, brokerSide bool) {
		mask |= 1
		if messageID == 0 {
			messageID = 1
		}
		daemon, broker, active := leasedStates(t, generation)
		header := execHeader(active, messageID)
		exchange(t, daemon, broker, header, &Exec{Request: testExec()})

		resultHeader := header
		result := testResult()
		switch selector % 9 {
		case 0:
			resultHeader.DaemonBootNonce[0] ^= mask
		case 1:
			resultHeader.BrokerBootNonce[0] ^= mask
		case 2:
			resultHeader.MessageID ^= uint64(mask)
		case 3:
			resultHeader.SessionEpoch ^= uint64(mask)
		case 4:
			resultHeader.Generation[0] ^= mask
		case 5:
			resultHeader.LeaseID[0] ^= mask
		case 6:
			result.ClientReadEpoch += uint64(mask)
		case 7:
			// Keep the body wire-valid while changing immutable EXEC
			// metadata; a clean completion's data length is otherwise tied
			// to its requested length by the payload codec.
			result = protocol.Result{
				Outcome:                 protocol.OutcomePolicyRejected,
				PolicyCode:              protocol.PolicyTransferTooLarge,
				RequestedTransferLength: testResult().RequestedTransferLength + uint32(mask),
				ClientReadEpoch:         testResult().ClientReadEpoch,
			}
		case 8:
			result.SGTimeoutMS = protocol.MinTimeoutMS + 1
		}
		frame := mustFrame(t, resultHeader, &Result{Response: result})
		var err error
		var state *State
		if brokerSide {
			state = broker
			_, err = state.Send(frame)
		} else {
			state = daemon
			_, err = state.Receive(frame)
		}
		if !errors.Is(err, ErrInvalidState) {
			t.Fatalf("selector %d mismatch error = %v", selector%9, err)
		}
		if state.phase != phaseClosed || state.outstanding != (Header{}) || state.exec != (execMetadata{}) {
			t.Fatalf("selector %d did not clear and close state", selector%9)
		}
	})
}
