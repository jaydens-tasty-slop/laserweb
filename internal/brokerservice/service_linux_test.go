//go:build linux && (amd64 || arm64 || arm)

package brokerservice

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"syscall"
	"testing"
	"time"

	"laserweb/internal/brokertransport"
	"laserweb/internal/drive"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
)

type adapterFunc func(scsi.Command) scsi.Completion

func (function adapterFunc) Execute(command scsi.Command) scsi.Completion {
	return function(command)
}

type boundedFakeAdapter struct{ *scsi.FakeDevice }

func (f boundedFakeAdapter) ExecuteWithTimeout(c scsi.Command, timeout uint32) scsi.Completion {
	if timeout == 0 || timeout > c.TimeoutMS {
		panic("invalid fragment timeout")
	}
	return f.Execute(c)
}

func TestBatchServiceReturnsOneCanonicalLogicalResult(t *testing.T) {
	image := bytes.Repeat([]byte{0x5a}, int(scsi.MaxDataIn))
	fake, err := scsi.NewFakeDevice(image)
	if err != nil {
		t.Fatal(err)
	}
	machine, _ := scsi.NewMachine(scsi.MaxDataIn)
	service, err := New(Options{Machine: machine, Adapter: boundedFakeAdapter{fake},
		Random: bytes.NewReader(serviceGeneration[:]), PhysicalReadBytes: 128 * 1024})
	if err != nil {
		t.Fatal(err)
	}
	lease := openTestLease(t, service)
	for i, request := range []brokertransport.ExecuteRequest{
		execRequest(lease, 1, []byte{0x12, 0, 0, 0, 36, 0}, protocol.DirectionFromDevice, 36),
		execRequest(lease, 2, []byte{0, 0, 0, 0, 0, 0}, protocol.DirectionNone, 0),
		execRequest(lease, 3, []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, protocol.DirectionFromDevice, 8),
		execRequest(lease, 4, []byte{0x28, 0, 0, 0, 0, 0, 0, 1, 0, 0}, protocol.DirectionFromDevice, scsi.MaxDataIn),
	} {
		result, err := service.Execute(context.Background(), request)
		if err != nil || protocol.ValidateResultBody(&result) != nil || result.Outcome != protocol.OutcomeIOCTLCompleted ||
			result.ClientReadEpoch != request.Request.ClientReadEpoch || result.RequestedTransferLength != request.Request.TransferLength ||
			result.SGTimeoutMS != request.Request.TimeoutMS {
			t.Fatalf("request %d: %+v, %v", i, result, err)
		}
		if i == 3 && !bytes.Equal(result.Data, image) {
			t.Fatal("logical data differs")
		}
		clear(result.Data)
		clear(result.Sense)
	}
	calls := fake.Calls()
	if len(calls) != 7 {
		t.Fatalf("physical calls=%d", len(calls))
	}
	for i, c := range calls[3:] {
		if c.TransferLength != 128*1024 || binary.BigEndian.Uint32(c.CDB[2:6]) != uint32(i)*64 {
			t.Fatalf("fragment %d: %+v", i, c)
		}
	}
	for _, size := range []uint32{1, 2049, scsi.MaxDataIn + 2048} {
		if _, err := New(Options{Machine: machine, Adapter: boundedFakeAdapter{fake}, Random: bytes.NewReader(nil), PhysicalReadBytes: size}); err == nil {
			t.Fatalf("size %d accepted", size)
		}
	}
	if _, err := New(Options{Machine: machine, Adapter: fake, Random: bytes.NewReader(nil), PhysicalReadBytes: 128 * 1024}); err == nil {
		t.Fatal("adapter without deadline support accepted")
	}
}

var serviceGeneration = protocol.Generation{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}

func leaseRequest(expected protocol.Generation) brokertransport.LeaseRequest {
	return brokertransport.LeaseRequest{
		SessionEpoch:       23,
		ExpectedGeneration: expected,
		LeaseID:            [16]byte{31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19, 18, 17, 16},
	}
}

func newTestService(t *testing.T, adapter drive.Adapter, random io.Reader) (*Service, *scsi.Machine) {
	t.Helper()
	machine, err := scsi.NewMachine(128 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	service, err := New(Options{Machine: machine, Adapter: adapter, Random: random})
	if err != nil {
		t.Fatal(err)
	}
	return service, machine
}

func openTestLease(t *testing.T, service *Service) brokertransport.Lease {
	t.Helper()
	generation, err := service.OpenLease(context.Background(), leaseRequest(protocol.Generation{}))
	if err != nil {
		t.Fatal(err)
	}
	request := leaseRequest(protocol.Generation{})
	return brokertransport.Lease{SessionEpoch: request.SessionEpoch, Generation: generation, LeaseID: request.LeaseID}
}

func execRequest(lease brokertransport.Lease, messageID uint64, cdb []byte, direction protocol.DataDirection, transfer uint32) brokertransport.ExecuteRequest {
	return brokertransport.ExecuteRequest{
		Lease: lease, MessageID: messageID,
		Request: protocol.Exec{
			CDB: cdb, Direction: direction, TransferLength: transfer,
			TimeoutMS: protocol.MinTimeoutMS, ClientReadEpoch: messageID + 100,
		},
	}
}

func TestNewRequiresDependencies(t *testing.T) {
	machine, err := scsi.NewMachine(2048)
	if err != nil {
		t.Fatal(err)
	}
	adapter := adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} })
	for _, options := range []Options{
		{},
		{Machine: machine, Random: bytes.NewReader(serviceGeneration[:])},
		{Machine: machine, Adapter: adapter},
	} {
		if service, err := New(options); err == nil || service != nil {
			t.Fatalf("New(%+v) = %#v, %v", options, service, err)
		}
	}
	if service, err := New(Options{Machine: machine, Adapter: adapter, Random: bytes.NewReader(serviceGeneration[:])}); err != nil || service == nil {
		t.Fatalf("New(valid) = %#v, %v", service, err)
	}
}

func TestLeaseCreatesCandidateWithoutExecuting(t *testing.T) {
	calls := 0
	zerosThenGeneration := append(make([]byte, 16), serviceGeneration[:]...)
	zerosThenGeneration = append(zerosThenGeneration, bytes.Repeat([]byte{0x44}, 16)...)
	service, machine := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion {
		calls++
		return scsi.Completion{}
	}), bytes.NewReader(zerosThenGeneration))

	lease := openTestLease(t, service)
	if lease.Generation != serviceGeneration || machine.State() != scsi.StateCandidate ||
		protocol.Generation(machine.Generation()) != serviceGeneration || calls != 0 {
		t.Fatalf("lease=%+v state=%v generation=%x calls=%d", lease, machine.State(), machine.Generation(), calls)
	}
	if _, err := service.OpenLease(context.Background(), leaseRequest(lease.Generation)); !errors.Is(err, ErrLeaseBusy) {
		t.Fatalf("second lease = %v", err)
	}
	if err := service.CloseLease(context.Background(), lease); err != nil {
		t.Fatal(err)
	}
	if !machine.Generation().IsZero() || machine.State() != scsi.StateEmptyOrUnknown {
		t.Fatalf("close retained generation/state = %x/%v", machine.Generation(), machine.State())
	}
	if got, err := service.OpenLease(context.Background(), leaseRequest(protocol.Generation{})); err != nil || got.IsZero() || got == lease.Generation {
		t.Fatalf("fresh candidate after close = %x, %v", got, err)
	}
}

func TestLeaseRejectsGenerationAndCorrelationErrors(t *testing.T) {
	service, machine := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} }), bytes.NewReader(serviceGeneration[:]))
	bad := leaseRequest(protocol.Generation{})
	bad.SessionEpoch = 0
	if _, err := service.OpenLease(context.Background(), bad); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("zero session = %v", err)
	}
	bad = leaseRequest(protocol.Generation{})
	bad.LeaseID = [16]byte{}
	if _, err := service.OpenLease(context.Background(), bad); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("zero lease = %v", err)
	}
	if _, err := service.OpenLease(context.Background(), leaseRequest(protocol.Generation{9})); !errors.Is(err, ErrGeneration) {
		t.Fatalf("unknown nonzero generation = %v", err)
	}
	if !machine.Generation().IsZero() {
		t.Fatal("rejected lease created generation")
	}

	lease := openTestLease(t, service)
	if err := service.CloseLease(context.Background(), brokertransport.Lease{}); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("mismatched close = %v", err)
	}
	if err := service.CloseLease(context.Background(), lease); err != nil {
		t.Fatal(err)
	}
	if !machine.Generation().IsZero() {
		t.Fatal("lease close retained a known generation")
	}
	if err := service.CloseLease(context.Background(), lease); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("duplicate close = %v", err)
	}
}

func TestLeaseContextAndRandomFailuresDoNotMutateState(t *testing.T) {
	service, machine := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} }), bytes.NewReader(serviceGeneration[:]))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := service.OpenLease(ctx, leaseRequest(protocol.Generation{})); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled open = %v", err)
	}
	if !machine.Generation().IsZero() {
		t.Fatal("cancelled open created generation")
	}
	if _, err := service.OpenLease(nil, leaseRequest(protocol.Generation{})); err == nil {
		t.Fatal("nil context accepted")
	}

	zeroService, zeroMachine := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} }), bytes.NewReader(make([]byte, 16*8)))
	if _, err := zeroService.OpenLease(context.Background(), leaseRequest(protocol.Generation{})); err == nil {
		t.Fatal("repeated zero random source accepted")
	}
	if !zeroMachine.Generation().IsZero() {
		t.Fatal("random failure created generation")
	}

	shortService, _ := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} }), bytes.NewReader(nil))
	if _, err := shortService.OpenLease(context.Background(), leaseRequest(protocol.Generation{})); !errors.Is(err, io.EOF) {
		t.Fatalf("short random source = %v", err)
	}
}

func TestExecuteProbeAndReadSequence(t *testing.T) {
	image := make([]byte, 4*int(scsi.LogicalBlockSize))
	for index := range image {
		image[index] = byte(index % 251)
	}
	adapter, err := scsi.NewFakeDevice(image)
	if err != nil {
		t.Fatal(err)
	}
	service, machine := newTestService(t, adapter, bytes.NewReader(serviceGeneration[:]))
	lease := openTestLease(t, service)

	requests := []brokertransport.ExecuteRequest{
		execRequest(lease, 1, []byte{0x12, 0, 0, 0, 36, 0}, protocol.DirectionFromDevice, 36),
		execRequest(lease, 2, []byte{0, 0, 0, 0, 0, 0}, protocol.DirectionNone, 0),
		execRequest(lease, 3, []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, protocol.DirectionFromDevice, 8),
		execRequest(lease, 4, []byte{0x28, 0, 0, 0, 0, 1, 0, 0, 1, 0}, protocol.DirectionFromDevice, scsi.LogicalBlockSize),
	}
	for index, request := range requests {
		result, err := service.Execute(context.Background(), request)
		if err != nil {
			t.Fatalf("request %d: %v", index, err)
		}
		if err := protocol.ValidateResultBody(&result); err != nil {
			t.Fatalf("request %d invalid result: %v (%+v)", index, err, result)
		}
		if result.Outcome != protocol.OutcomeIOCTLCompleted || result.ClientReadEpoch != request.Request.ClientReadEpoch ||
			result.RequestedTransferLength != request.Request.TransferLength || result.SGTimeoutMS != request.Request.TimeoutMS {
			t.Fatalf("request %d result = %+v", index, result)
		}
		if index == len(requests)-1 && !bytes.Equal(result.Data, image[scsi.LogicalBlockSize:2*scsi.LogicalBlockSize]) {
			t.Fatal("READ(10) data differs from fake sector")
		}
		clear(result.Sense)
		clear(result.Data)
	}
	if machine.State() != scsi.StateReady || len(adapter.Calls()) != len(requests) {
		t.Fatalf("state=%v calls=%d", machine.State(), len(adapter.Calls()))
	}
}

func TestExecutePolicyStaleLeaseAndContextResults(t *testing.T) {
	adapter, err := scsi.NewFakeDevice(make([]byte, 2*int(scsi.LogicalBlockSize)))
	if err != nil {
		t.Fatal(err)
	}
	service, machine := newTestService(t, adapter, bytes.NewReader(serviceGeneration[:]))
	lease := openTestLease(t, service)

	denied := execRequest(lease, 1, []byte{0xff, 0, 0, 0, 0, 0}, protocol.DirectionNone, 0)
	result, err := service.Execute(context.Background(), denied)
	if err != nil || result.Outcome != protocol.OutcomePolicyRejected || result.PolicyCode != protocol.PolicyOpcodeDenied || len(adapter.Calls()) != 0 {
		t.Fatalf("policy result=%+v err=%v calls=%d", result, err, len(adapter.Calls()))
	}

	badLease := denied
	badLease.MessageID = 2
	badLease.Lease.LeaseID[0] ^= 1
	if _, err := service.Execute(context.Background(), badLease); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("bad lease = %v", err)
	}
	zeroID := denied
	zeroID.MessageID = 0
	if _, err := service.Execute(context.Background(), zeroID); !errors.Is(err, ErrLeaseMismatch) {
		t.Fatalf("zero message = %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := service.Execute(ctx, denied); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled execute = %v", err)
	}
	if err := service.CloseLease(ctx, lease); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled close = %v", err)
	}

	machine.Invalidate()
	stale := denied
	stale.MessageID = 3
	result, err = service.Execute(context.Background(), stale)
	if err != nil || result.Outcome != protocol.OutcomeStaleGeneration || result.PolicyCode != protocol.PolicyNone {
		t.Fatalf("stale result=%+v err=%v", result, err)
	}
}

func TestTransportFailureMappingAndClearing(t *testing.T) {
	tests := []struct {
		name       string
		completion scsi.Completion
		code       protocol.TransportCode
	}{
		{name: "ioctl", completion: scsi.Completion{Failure: scsi.TransportFailureIOCTL, OSErrno: uint32(syscall.EIO)}, code: protocol.TransportIOCTLFailed},
		{name: "interrupt", completion: scsi.Completion{Failure: scsi.TransportFailureInterruptedAmbiguous, OSErrno: uint32(syscall.EINTR)}, code: protocol.TransportInterruptedAmbiguous},
		{name: "removed", completion: scsi.Completion{Failure: scsi.TransportFailureDeviceRemoved, OSErrno: uint32(syscall.ENODEV)}, code: protocol.TransportDeviceRemoved},
		{name: "adapter inconsistent", completion: scsi.Completion{Failure: scsi.TransportFailureResultInconsistent}, code: protocol.TransportResultInconsistent},
		{name: "impossible residual", completion: scsi.Completion{IoctlCompleted: true, Residual: -1}, code: protocol.TransportImpossibleResidual},
		{name: "short data", completion: scsi.Completion{IoctlCompleted: true}, code: protocol.TransportResultInconsistent},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var sense, data []byte
			completion := test.completion
			if !completion.IoctlCompleted && completion.Failure == scsi.TransportFailureIOCTL {
				sense = []byte{1, 2, 3}
				data = []byte{4, 5, 6}
				completion.Sense = sense
				completion.Data = data
			}
			service, _ := newTestService(t, adapterFunc(func(scsi.Command) scsi.Completion { return completion }), bytes.NewReader(serviceGeneration[:]))
			lease := openTestLease(t, service)
			request := execRequest(lease, 1, []byte{0x12, 0, 0, 0, 36, 0}, protocol.DirectionFromDevice, 36)
			result, err := service.Execute(context.Background(), request)
			if err != nil {
				t.Fatal(err)
			}
			if result.Outcome != protocol.OutcomeTransportFailed || result.TransportCode != test.code ||
				result.SGTimeoutMS != request.Request.TimeoutMS || len(result.Sense) != 0 || len(result.Data) != 0 {
				t.Fatalf("result = %+v", result)
			}
			if err := protocol.ValidateResultBody(&result); err != nil {
				t.Fatalf("invalid result: %v", err)
			}
			if len(sense) != 0 && (!bytes.Equal(sense, []byte{0, 0, 0}) || !bytes.Equal(data, []byte{0, 0, 0})) {
				t.Fatalf("discarded completion buffers not cleared: %v %v", sense, data)
			}
		})
	}
}

func TestCompletionResultAndElapsedEdges(t *testing.T) {
	request := protocol.Exec{CDB: []byte{0x12}, TimeoutMS: protocol.MinTimeoutMS, TransferLength: 4, ClientReadEpoch: 9}
	completion := scsi.Completion{IoctlCompleted: true, Residual: 1, DurationMS: 17, Data: []byte{1, 2, 3}}
	result := completionResult(completion, request, 99)
	if result.Outcome != protocol.OutcomeIOCTLCompleted || result.DurationMS != 17 || result.Residual != 1 || !bytes.Equal(result.Data, completion.Data) {
		t.Fatalf("completion result = %+v", result)
	}
	if elapsedMS(time.Unix(1, 0), time.Unix(1, 0)) != 0 || elapsedMS(time.Unix(2, 0), time.Unix(1, 0)) != 0 {
		t.Fatal("nonpositive elapsed duration was not zero")
	}
	if got := elapsedMS(time.Unix(0, 0), time.Unix(0, 0).Add(time.Duration(1<<63-1))); got != ^uint32(0) {
		t.Fatalf("saturated elapsed = %d", got)
	}
}
