//go:build linux && (amd64 || arm64 || arm)

package brokertransport

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"laserweb/internal/brokeripc"
	"laserweb/internal/protocol"
)

type serviceFuncs struct {
	open  func(context.Context, LeaseRequest) (protocol.Generation, error)
	exec  func(context.Context, ExecuteRequest) (protocol.Result, error)
	close func(context.Context, Lease) error
}

func (s *serviceFuncs) OpenLease(ctx context.Context, request LeaseRequest) (protocol.Generation, error) {
	if s.open == nil {
		return protocol.Generation{}, errors.New("unexpected OpenLease")
	}
	return s.open(ctx, request)
}

func (s *serviceFuncs) Execute(ctx context.Context, request ExecuteRequest) (protocol.Result, error) {
	if s.exec == nil {
		return protocol.Result{}, errors.New("unexpected Execute")
	}
	return s.exec(ctx, request)
}

func (s *serviceFuncs) CloseLease(ctx context.Context, lease Lease) error {
	if s.close == nil {
		return errors.New("unexpected CloseLease")
	}
	return s.close(ctx, lease)
}

func TestClientServerHappyPathAndOwnership(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	generation := testGeneration(0x31)
	leaseRequest := LeaseRequest{SessionEpoch: 41, LeaseID: testID(0x42)}
	request := testExec(9, []byte{0x12, 0, 0, 0, 4, 0}, 4)
	originalCDB := bytes.Clone(request.CDB)
	serverData := []byte{1, 2, 3, 4}
	var capturedOpen LeaseRequest
	var capturedExecute ExecuteRequest
	var capturedCDB []byte
	var capturedClose Lease
	var closeCalls atomic.Int32
	service := &serviceFuncs{
		open: func(_ context.Context, got LeaseRequest) (protocol.Generation, error) {
			capturedOpen = got
			return generation, nil
		},
		exec: func(_ context.Context, got ExecuteRequest) (protocol.Result, error) {
			capturedExecute = got
			capturedCDB = got.Request.CDB
			return completedResult(got.Request, serverData), nil
		},
		close: func(_ context.Context, got Lease) error {
			capturedClose = got
			closeCalls.Add(1)
			return nil
		},
	}

	serverErrors := make(chan error, 1)
	go func() {
		serverErrors <- Serve(context.Background(), serverConn, testConfig(0x22, 0x92), service)
	}()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(0x11, 0x91, 0x92))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	lease, err := client.OpenLease(context.Background(), leaseRequest)
	if err != nil {
		t.Fatalf("OpenLease: %v", err)
	}
	wantLease := Lease{SessionEpoch: leaseRequest.SessionEpoch, Generation: generation, LeaseID: leaseRequest.LeaseID}
	if lease != wantLease {
		t.Fatalf("lease = %#v, want %#v", lease, wantLease)
	}

	result, err := client.Execute(context.Background(), 7, request)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if !bytes.Equal(result.Data, []byte{1, 2, 3, 4}) {
		t.Fatalf("result data = %v", result.Data)
	}
	clientData := result.Data
	if err := client.CloseLease(context.Background()); err != nil {
		t.Fatalf("CloseLease: %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := awaitError(t, serverErrors); err != nil {
		t.Fatalf("Serve: %v", err)
	}

	if capturedOpen != leaseRequest {
		t.Fatalf("OpenLease request = %#v, want %#v", capturedOpen, leaseRequest)
	}
	if capturedExecute.MessageID != 7 || capturedExecute.Lease != wantLease || capturedExecute.Request.ClientReadEpoch != request.ClientReadEpoch {
		t.Fatalf("Execute request correlation was not preserved: %#v", capturedExecute)
	}
	if capturedClose != wantLease || closeCalls.Load() != 1 {
		t.Fatalf("CloseLease = %#v, calls=%d", capturedClose, closeCalls.Load())
	}
	if !bytes.Equal(request.CDB, originalCDB) {
		t.Fatalf("caller-owned CDB was modified: %x", request.CDB)
	}
	if !allBytes(capturedCDB, 0) {
		t.Fatalf("borrowed server CDB was not cleared: %x", capturedCDB)
	}
	if !allBytes(serverData, 0) {
		t.Fatalf("service-owned result was not cleared: %x", serverData)
	}
	if allBytes(clientData, 0) {
		t.Fatal("client result unexpectedly aliases cleared server storage")
	}
	ClearResult(&result)
	if !allBytes(clientData, 0) || result.Outcome != 0 || result.ClientReadEpoch != 0 || result.Data != nil || result.Sense != nil {
		t.Fatalf("ClearResult did not clear/reset result: bytes=%x result=%#v", clientData, result)
	}
	ClearResult(nil)
}

func TestClientSerializesConcurrentExecute(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	generation := testGeneration(0x51)
	entered := make(chan uint64, 2)
	releaseFirst := make(chan struct{})
	var active atomic.Int32
	var overlap atomic.Bool
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return generation, nil },
		exec: func(_ context.Context, got ExecuteRequest) (protocol.Result, error) {
			if active.Add(1) != 1 {
				overlap.Store(true)
			}
			defer active.Add(-1)
			entered <- got.MessageID
			if got.MessageID == 1 {
				<-releaseFirst
			}
			return completedResult(got.Request, []byte{byte(got.MessageID)}), nil
		},
		close: func(context.Context, Lease) error { return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(0x52, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(0x53, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 3, LeaseID: testID(4)}); err != nil {
		t.Fatal(err)
	}

	type response struct {
		result protocol.Result
		err    error
	}
	responses := make(chan response, 2)
	go func() {
		result, callErr := client.Execute(context.Background(), 1, testExec(1, []byte{0x12, 0, 0, 0, 1, 0}, 1))
		responses <- response{result: result, err: callErr}
	}()
	if got := awaitValue(t, entered); got != 1 {
		t.Fatalf("first service message = %d", got)
	}
	go func() {
		result, callErr := client.Execute(context.Background(), 2, testExec(2, []byte{0x12, 0, 0, 0, 1, 0}, 1))
		responses <- response{result: result, err: callErr}
	}()
	select {
	case got := <-entered:
		t.Fatalf("second Execute entered service before first completed: %d", got)
	case <-time.After(40 * time.Millisecond):
	}
	close(releaseFirst)
	first := awaitValue(t, responses)
	if first.err != nil {
		t.Fatalf("first Execute: %v", first.err)
	}
	ClearResult(&first.result)
	if got := awaitValue(t, entered); got != 2 {
		t.Fatalf("second service message = %d", got)
	}
	second := awaitValue(t, responses)
	if second.err != nil {
		t.Fatalf("second Execute: %v", second.err)
	}
	ClearResult(&second.result)
	if overlap.Load() {
		t.Fatal("Service.Execute calls overlapped")
	}
	if err := client.CloseLease(context.Background()); err != nil {
		t.Fatal(err)
	}
	_ = client.Close()
	if err := awaitError(t, serverErrors); err != nil {
		t.Fatalf("Serve: %v", err)
	}
}

func TestServiceFaultIsCorrelatedAndTerminal(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	serviceCause := errors.New("drive already leased")
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) {
			return protocol.Generation{}, NewServiceFault(brokeripc.FaultLeaseBusy, serviceCause)
		},
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(2, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(3, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 1, LeaseID: testID(1)})
	var peerFault *PeerFaultError
	if !errors.As(err, &peerFault) || peerFault.Code != brokeripc.FaultLeaseBusy {
		t.Fatalf("OpenLease error = %v, want lease-busy PeerFaultError", err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{}); !errors.Is(err, ErrClosed) {
		t.Fatalf("operation after FAULT = %v, want ErrClosed", err)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, serviceCause) {
		t.Fatalf("Serve error = %v, want service cause", serverErr)
	}
}

func TestServiceExecutionErrorClearsReturnedBuffers(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	serviceCause := errors.New("adapter failed")
	serviceSense := []byte{1, 2, 3}
	serviceData := []byte{4, 5, 6}
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) {
			return testGeneration(7), nil
		},
		exec: func(context.Context, ExecuteRequest) (protocol.Result, error) {
			return protocol.Result{Sense: serviceSense, Data: serviceData}, serviceCause
		},
		close: func(context.Context, Lease) error { return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(5, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(6, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 1, LeaseID: testID(2)}); err != nil {
		t.Fatal(err)
	}
	_, err = client.Execute(context.Background(), 1, testExec(3, []byte{0x12, 0, 0, 0, 4, 0}, 4))
	var peerFault *PeerFaultError
	if !errors.As(err, &peerFault) || peerFault.Code != brokeripc.FaultInternal {
		t.Fatalf("Execute error = %v, want internal PeerFaultError", err)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, serviceCause) {
		t.Fatalf("Serve error = %v, want service cause", serverErr)
	}
	if !allBytes(serviceSense, 0) || !allBytes(serviceData, 0) {
		t.Fatalf("service-owned error result was not cleared: sense=%x data=%x", serviceSense, serviceData)
	}
}

func TestInvalidServiceResultClosesBothEndsAndClearsBuffers(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	generation := testGeneration(8)
	serviceData := []byte{7, 8, 9}
	var closeCalls atomic.Int32
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return generation, nil },
		exec: func(_ context.Context, got ExecuteRequest) (protocol.Result, error) {
			// Locally valid, but semantically mismatched with the four-byte EXEC.
			result := completedResult(got.Request, serviceData)
			result.RequestedTransferLength = 3
			return result, nil
		},
		close: func(context.Context, Lease) error { closeCalls.Add(1); return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(7, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(6, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 2, LeaseID: testID(3)}); err != nil {
		t.Fatal(err)
	}
	_, clientErr := client.Execute(context.Background(), 1, testExec(5, []byte{0x12, 0, 0, 0, 4, 0}, 4))
	if clientErr == nil {
		t.Fatal("Execute unexpectedly accepted invalid RESULT")
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, brokeripc.ErrInvalidState) {
		t.Fatalf("Serve error = %v, want invalid state", serverErr)
	}
	if !allBytes(serviceData, 0) {
		t.Fatalf("invalid service result was not cleared: %x", serviceData)
	}
	if closeCalls.Load() != 1 {
		t.Fatalf("disconnect cleanup calls = %d, want 1", closeCalls.Load())
	}
	if _, err := client.Execute(context.Background(), 2, testExec(6, []byte{0, 0, 0, 0, 0, 0}, 0)); !errors.Is(err, ErrClosed) {
		t.Fatalf("operation after invalid RESULT = %v", err)
	}
}

func TestTerminalResultClosesConnectionAndReleasesLease(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	var closeCalls atomic.Int32
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return testGeneration(9), nil },
		exec: func(_ context.Context, got ExecuteRequest) (protocol.Result, error) {
			return protocol.Result{
				Outcome:                 protocol.OutcomeTransportFailed,
				RequestedTransferLength: got.Request.TransferLength,
				ClientReadEpoch:         got.Request.ClientReadEpoch,
				TransportCode:           protocol.TransportDeviceRemoved,
			}, nil
		},
		close: func(context.Context, Lease) error { closeCalls.Add(1); return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(9, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(10, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 2, LeaseID: testID(4)}); err != nil {
		t.Fatal(err)
	}
	result, err := client.Execute(context.Background(), 1, testExec(7, []byte{0x12, 0, 0, 0, 1, 0}, 1))
	if err != nil || result.Outcome != protocol.OutcomeTransportFailed {
		t.Fatalf("terminal Execute = %#v, %v", result, err)
	}
	ClearResult(&result)
	if _, err := client.Execute(context.Background(), 2, testExec(8, []byte{0x12, 0, 0, 0, 1, 0}, 1)); !errors.Is(err, ErrClosed) {
		t.Fatalf("operation after terminal result = %v", err)
	}
	if err := awaitError(t, serverErrors); err != nil {
		t.Fatalf("Serve terminal result: %v", err)
	}
	if closeCalls.Load() != 1 {
		t.Fatalf("terminal lease release calls = %d", closeCalls.Load())
	}
}

func TestUnexpectedSemanticMessageIsFatal(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	service := &serviceFuncs{}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(12, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(13, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	header := client.baseHeaderLocked()
	header.MessageID = 1
	header.SessionEpoch = 1
	header.Generation = testID(2)
	header.LeaseID = testID(3)
	frame, err := brokeripc.NewFrame(header, &brokeripc.Exec{Request: testExec(1, []byte{0, 0, 0, 0, 0, 0}, 0)})
	if err != nil {
		t.Fatal(err)
	}
	if err := brokeripc.WriteFrame(client.conn, frame); err != nil {
		t.Fatal(err)
	}
	frame.Clear()
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, brokeripc.ErrInvalidState) {
		t.Fatalf("Serve error = %v, want invalid state", serverErr)
	}
	_ = client.Close()
}

func TestMalformedFrameIsFatal(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	service := &serviceFuncs{}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(14, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(15, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	badHeader := make([]byte, brokeripc.HeaderSize)
	copy(badHeader, "NOPE")
	if _, err := client.conn.Write(badHeader); err != nil {
		t.Fatal(err)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, brokeripc.ErrInvalidFrame) {
		t.Fatalf("Serve error = %v, want invalid frame", serverErr)
	}
	_ = client.Close()
}

func TestIncompatibleHandshakeIsFatal(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	service := &serviceFuncs{}
	serverConfig := testConfig(16, 1)
	clientConfig := testClientConfig(17, 2, 1)
	clientConfig.Handshake.SchemaHash[0] ^= 0xff
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, serverConfig, service) }()
	client, clientErr := NewClient(context.Background(), clientConn, clientConfig)
	if client != nil || clientErr == nil {
		t.Fatalf("NewClient = %v, %v; want terminal incompatibility", client, clientErr)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, brokeripc.ErrInvalidState) {
		t.Fatalf("Serve error = %v, want invalid state", serverErr)
	}
}

func TestPeerCredentialsCheckedAtBothEnds(t *testing.T) {
	credentials := currentCredentials()
	t.Run("client uid", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		serverErrors := make(chan error, 1)
		go func() {
			serverErrors <- Serve(context.Background(), serverConn, testConfig(19, 1), &serviceFuncs{})
		}()
		config := testClientConfig(20, 2, 1)
		config.Peer.UID = credentials.UID ^ 1
		client, err := NewClient(context.Background(), clientConn, config)
		if client != nil || !errors.Is(err, ErrPeerCredentials) {
			t.Fatalf("NewClient = %v, %v", client, err)
		}
		// The rejected client may reset with unread HELLO_ACK bytes; only bounded
		// server termination matters at this boundary.
		_ = awaitError(t, serverErrors)
	})
	t.Run("client gid", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		serverErrors := make(chan error, 1)
		go func() {
			serverErrors <- Serve(context.Background(), serverConn, testConfig(19, 1), &serviceFuncs{})
		}()
		config := testClientConfig(20, 2, 1)
		config.Peer.GID = credentials.GID ^ 1
		client, err := NewClient(context.Background(), clientConn, config)
		if client != nil || !errors.Is(err, ErrPeerCredentials) {
			t.Fatalf("NewClient = %v, %v", client, err)
		}
		_ = awaitError(t, serverErrors)
	})
	t.Run("server", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		config := testConfig(21, 1)
		config.Peer.UID = credentials.UID ^ 1
		err := Serve(context.Background(), serverConn, config, &serviceFuncs{})
		if !errors.Is(err, ErrPeerCredentials) {
			t.Fatalf("Serve error = %v", err)
		}
		assertPeerClosed(t, clientConn)
	})
}

func TestClientRejectsUnexpectedBrokerBuildIdentity(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	serverErrors := make(chan error, 1)
	go func() {
		serverErrors <- Serve(context.Background(), serverConn, testConfig(22, 7), &serviceFuncs{})
	}()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(23, 2, 8))
	if client != nil || !errors.Is(err, ErrPeerBuildIdentity) {
		t.Fatalf("NewClient = %v, %v; want peer build identity error", client, err)
	}
	if err := awaitError(t, serverErrors); err != nil {
		t.Fatalf("Serve after rejected client = %v", err)
	}
}

func TestCredentialReaderRejectsDataWithoutKernelCredentials(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	if _, err := serverConn.Write([]byte{1}); err != nil {
		t.Fatal(err)
	}
	reader := &credentialReader{conn: clientConn, expected: currentCredentials()}
	var destination [1]byte
	if _, err := reader.Read(destination[:]); !errors.Is(err, ErrPeerCredentials) {
		t.Fatalf("credentialReader.Read = %v, want peer credentials error", err)
	}
	if destination != [1]byte{} {
		t.Fatalf("unauthenticated reply bytes were retained: %x", destination)
	}
}

func TestRejectsNonStreamUnixSocket(t *testing.T) {
	address := &net.UnixAddr{Name: filepath.Join(t.TempDir(), "lsip-dgram.sock"), Net: "unixgram"}
	connection, err := net.ListenUnixgram("unixgram", address)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if err := VerifyPeer(connection, currentCredentials()); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("verifyPeer unixgram = %v, want invalid config", err)
	}
	if err := enablePassCredentials(connection); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("enablePassCredentials unixgram = %v, want invalid config", err)
	}
	if err := VerifyPeer(nil, currentCredentials()); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("VerifyPeer(nil) = %v, want invalid config", err)
	}
}

func TestContextCancellationInterruptsHandshakeAndServerRead(t *testing.T) {
	t.Run("client deadline", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		client, err := NewClient(ctx, clientConn, testClientConfig(23, 1, 1))
		if client != nil || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("NewClient = %v, %v; want deadline", client, err)
		}
		assertPeerClosed(t, serverConn)
	})
	t.Run("server cancel", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		ctx, cancel := context.WithCancel(context.Background())
		errorsChannel := make(chan error, 1)
		go func() { errorsChannel <- Serve(ctx, serverConn, testConfig(24, 1), &serviceFuncs{}) }()
		cancel()
		if err := awaitError(t, errorsChannel); !errors.Is(err, context.Canceled) {
			t.Fatalf("Serve error = %v, want canceled", err)
		}
		assertPeerClosed(t, clientConn)
	})
}

func TestExecuteDeadlineClosesWhileServiceFinishesSynchronously(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	serviceEntered := make(chan struct{})
	releaseService := make(chan struct{})
	serviceData := []byte{1}
	var closeCalls atomic.Int32
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return testGeneration(7), nil },
		exec: func(_ context.Context, got ExecuteRequest) (protocol.Result, error) {
			close(serviceEntered)
			<-releaseService
			return completedResult(got.Request, serviceData), nil
		},
		close: func(context.Context, Lease) error { closeCalls.Add(1); return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(25, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(26, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 5, LeaseID: testID(5)}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	_, err = client.Execute(ctx, 1, testExec(1, []byte{0x12, 0, 0, 0, 1, 0}, 1))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Execute = %v, want deadline", err)
	}
	select {
	case <-serviceEntered:
	default:
		t.Fatal("Service.Execute was not entered before client deadline")
	}
	close(releaseService)
	if err := awaitError(t, serverErrors); err == nil {
		t.Fatal("Serve unexpectedly succeeded after client disconnected mid-EXEC")
	}
	if !allBytes(serviceData, 0) || closeCalls.Load() != 1 {
		t.Fatalf("post-disconnect cleanup data=%x close calls=%d", serviceData, closeCalls.Load())
	}
	if _, err := client.Execute(context.Background(), 2, testExec(2, []byte{0x12, 0, 0, 0, 1, 0}, 1)); !errors.Is(err, ErrClosed) {
		t.Fatalf("operation after deadline = %v", err)
	}
}

func TestConfigurationAndNonceFailuresCloseOwnedSocket(t *testing.T) {
	t.Run("client nil nonce source", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		config := testClientConfig(1, 1, 1)
		config.NonceSource = nil
		client, err := NewClient(context.Background(), clientConn, config)
		if client != nil || !errors.Is(err, ErrInvalidConfig) {
			t.Fatalf("NewClient = %v, %v", client, err)
		}
		assertPeerClosed(t, serverConn)
	})
	t.Run("client missing expected build identity", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		config := testConfig(1, 1)
		client, err := NewClient(context.Background(), clientConn, config)
		if client != nil || !errors.Is(err, ErrInvalidConfig) {
			t.Fatalf("NewClient = %v, %v", client, err)
		}
		assertPeerClosed(t, serverConn)
	})
	t.Run("server nil service", func(t *testing.T) {
		serverConn, clientConn := unixSocketPair(t)
		err := Serve(context.Background(), serverConn, testConfig(2, 1), nil)
		if !errors.Is(err, ErrInvalidConfig) {
			t.Fatalf("Serve = %v", err)
		}
		assertPeerClosed(t, clientConn)
	})
	t.Run("nil connection", func(t *testing.T) {
		if _, err := NewClient(context.Background(), nil, testClientConfig(1, 1, 1)); !errors.Is(err, ErrInvalidConfig) {
			t.Fatalf("NewClient nil connection = %v", err)
		}
		if err := Serve(context.Background(), nil, testConfig(1, 1), &serviceFuncs{}); !errors.Is(err, ErrInvalidConfig) {
			t.Fatalf("Serve nil connection = %v", err)
		}
	})

	if _, err := readNonce(nil); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("nil nonce source = %v", err)
	}
	if _, err := readNonce(bytes.NewReader(make([]byte, 15))); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("short nonce source = %v", err)
	}
	if _, err := readNonce(bytes.NewReader(make([]byte, 16))); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("zero nonce source = %v", err)
	}
	if nonce, err := readNonce(bytes.NewReader(bytes.Repeat([]byte{7}, 16))); err != nil || nonce != testID(7) {
		t.Fatalf("valid nonce = %x, %v", nonce, err)
	}
}

func TestServiceFaultHelpers(t *testing.T) {
	cause := errors.New("cause")
	err := NewServiceFault(brokeripc.FaultGeneration, cause)
	var serviceFault *ServiceFaultError
	if !errors.As(err, &serviceFault) || serviceFault.Code != brokeripc.FaultGeneration || !errors.Is(err, cause) {
		t.Fatalf("classified fault = %#v, %v", serviceFault, err)
	}
	err = NewServiceFault(255, nil)
	if !errors.As(err, &serviceFault) || serviceFault.Code != brokeripc.FaultInternal {
		t.Fatalf("invalid category was not normalized: %#v", serviceFault)
	}
	if (&ServiceFaultError{}).Error() == "" || (*ServiceFaultError)(nil).Error() == "" || (*ServiceFaultError)(nil).Unwrap() != nil {
		t.Fatal("ServiceFaultError methods returned invalid zero values")
	}
	if (&PeerFaultError{}).Error() == "" || (*PeerFaultError)(nil).Error() == "" {
		t.Fatal("PeerFaultError methods returned invalid zero values")
	}
}

func unixSocketPair(t *testing.T) (*net.UnixConn, *net.UnixConn) {
	t.Helper()
	address := &net.UnixAddr{Name: filepath.Join(t.TempDir(), "lsip.sock"), Net: "unix"}
	listener, err := net.ListenUnix("unix", address)
	if err != nil {
		t.Fatalf("ListenUnix: %v", err)
	}
	client, err := net.DialUnix("unix", nil, address)
	if err != nil {
		_ = listener.Close()
		t.Fatalf("DialUnix: %v", err)
	}
	server, err := listener.AcceptUnix()
	_ = listener.Close()
	if err != nil {
		_ = client.Close()
		t.Fatalf("AcceptUnix: %v", err)
	}
	t.Cleanup(func() {
		_ = server.Close()
		_ = client.Close()
	})
	return server, client
}

func testConfig(nonceByte, buildByte byte) Config {
	return Config{
		Handshake:   testHandshake(buildByte),
		NonceSource: bytes.NewReader(bytes.Repeat([]byte{nonceByte}, 16)),
		Peer:        currentCredentials(),
	}
}

func testClientConfig(nonceByte, buildByte, peerBuildByte byte) Config {
	config := testConfig(nonceByte, buildByte)
	config.ExpectedPeerBuildID = testHandshake(peerBuildByte).BuildID
	return config
}

func testHandshake(buildByte byte) brokeripc.Handshake {
	var handshake brokeripc.Handshake
	for index := range handshake.BuildID {
		handshake.BuildID[index] = buildByte
		handshake.SchemaHash[index] = 2
		handshake.PolicyHash[index] = 3
		handshake.ValidatorHash[index] = 4
		handshake.DriveIdentityHash[index] = 5
	}
	handshake.PolicyRevision = 1
	handshake.MaximumFrameSize = brokeripc.MaxFrameSize
	handshake.MaximumDataInBytes = brokeripc.MaxDataInSize
	return handshake
}

func currentCredentials() Credentials {
	return Credentials{UID: uint32(os.Getuid()), GID: uint32(os.Getgid())}
}

func testID(value byte) [16]byte {
	var id [16]byte
	for index := range id {
		id[index] = value
	}
	return id
}

func testGeneration(value byte) protocol.Generation {
	return protocol.Generation(testID(value))
}

func testExec(epoch uint64, cdb []byte, transferLength uint32) protocol.Exec {
	direction := protocol.DirectionFromDevice
	if transferLength == 0 {
		direction = protocol.DirectionNone
	}
	return protocol.Exec{
		Direction:       direction,
		TimeoutMS:       protocol.MinTimeoutMS,
		TransferLength:  transferLength,
		ClientReadEpoch: epoch,
		CDB:             cdb,
	}
}

func completedResult(request protocol.Exec, data []byte) protocol.Result {
	return protocol.Result{
		Outcome:                 protocol.OutcomeIOCTLCompleted,
		RequestedTransferLength: uint32(len(data)),
		ClientReadEpoch:         request.ClientReadEpoch,
		SGTimeoutMS:             request.TimeoutMS,
		Data:                    data,
	}
}

func allBytes(data []byte, value byte) bool {
	for _, got := range data {
		if got != value {
			return false
		}
	}
	return true
}

func assertPeerClosed(t *testing.T, conn *net.UnixConn) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	var scratch [1024]byte
	for {
		_, err := conn.Read(scratch[:])
		if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			t.Fatalf("peer read = %v, want closed connection", err)
		}
	}
}

func awaitError(t *testing.T, channel <-chan error) error {
	t.Helper()
	return awaitValue(t, channel)
}

func awaitValue[T any](t *testing.T, channel <-chan T) T {
	t.Helper()
	select {
	case value := <-channel:
		return value
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for goroutine")
		var zero T
		return zero
	}
}

func TestCloseIdempotentAndNilContextIsTerminal(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	service := &serviceFuncs{}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(30, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(31, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(nil, LeaseRequest{}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("OpenLease nil context = %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("first Close = %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("second Close = %v", err)
	}
	if err := awaitError(t, serverErrors); err != nil {
		t.Fatalf("idle peer close = %v", err)
	}
}

func TestCloseInterruptsBlockedExecute(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return testGeneration(1), nil },
		exec: func(_ context.Context, request ExecuteRequest) (protocol.Result, error) {
			close(entered)
			<-release
			return completedResult(request.Request, []byte{1}), nil
		},
		close: func(context.Context, Lease) error { return nil },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(40, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(41, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 1, LeaseID: testID(1)}); err != nil {
		t.Fatal(err)
	}
	executeErrors := make(chan error, 1)
	go func() {
		_, err := client.Execute(context.Background(), 1, testExec(1, []byte{0x12, 0, 0, 0, 1, 0}, 1))
		executeErrors <- err
	}()
	awaitValue(t, entered)
	closed := make(chan error, 1)
	go func() { closed <- client.Close() }()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatalf("Close = %v", err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatal("Close waited for the blocked Execute deadline")
	}
	if err := awaitError(t, executeErrors); err == nil {
		t.Fatal("Execute unexpectedly succeeded after Close")
	}
	close(release)
	if err := awaitError(t, serverErrors); err == nil {
		t.Fatal("Serve unexpectedly succeeded after peer Close during Execute")
	}
}

func TestServerCloseLeaseErrorSendsTerminalFault(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	cause := errors.New("release failed")
	service := &serviceFuncs{
		open:  func(context.Context, LeaseRequest) (protocol.Generation, error) { return testGeneration(1), nil },
		close: func(context.Context, Lease) error { return cause },
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(context.Background(), serverConn, testConfig(32, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(33, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 1, LeaseID: testID(1)}); err != nil {
		t.Fatal(err)
	}
	// LEASE_CLOSE has no acknowledgement, so this reports the completed write;
	// the service failure is expressed by closing immediately afterwards.
	if err := client.CloseLease(context.Background()); err != nil {
		t.Fatal(err)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, cause) {
		t.Fatalf("Serve close error = %v", serverErr)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 2, LeaseID: testID(2)}); err == nil {
		t.Fatal("connection remained usable after service CloseLease failure")
	}
}

func TestCanceledCloseLeaseIsRetriedForDisconnectCleanup(t *testing.T) {
	serverConn, clientConn := unixSocketPair(t)
	serveContext, cancelServe := context.WithCancel(context.Background())
	defer cancelServe()
	var closeCalls atomic.Int32
	var cleanupHadLiveContext atomic.Bool
	service := &serviceFuncs{
		open: func(context.Context, LeaseRequest) (protocol.Generation, error) { return testGeneration(2), nil },
		close: func(ctx context.Context, _ Lease) error {
			if closeCalls.Add(1) == 1 {
				cancelServe()
				return ctx.Err()
			}
			cleanupHadLiveContext.Store(ctx.Err() == nil)
			return nil
		},
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- Serve(serveContext, serverConn, testConfig(34, 1), service) }()
	client, err := NewClient(context.Background(), clientConn, testClientConfig(35, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.OpenLease(context.Background(), LeaseRequest{SessionEpoch: 1, LeaseID: testID(1)}); err != nil {
		t.Fatal(err)
	}
	if err := client.CloseLease(context.Background()); err != nil {
		t.Fatal(err)
	}
	serverErr := awaitError(t, serverErrors)
	if !errors.Is(serverErr, context.Canceled) {
		t.Fatalf("Serve close cancellation = %v", serverErr)
	}
	if closeCalls.Load() != 2 || !cleanupHadLiveContext.Load() {
		t.Fatalf("cleanup close calls=%d live-context=%v, want retry with WithoutCancel", closeCalls.Load(), cleanupHadLiveContext.Load())
	}
	_ = client.Close()
}
