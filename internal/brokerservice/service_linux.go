//go:build linux && (amd64 || arm64 || arm)

// Package brokerservice owns one physical drive's generation, policy machine,
// and exactly-once adapter execution behind the local broker transport.
package brokerservice

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"laserweb/internal/brokeripc"
	"laserweb/internal/brokertransport"
	"laserweb/internal/drive"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
)

var (
	ErrLeaseBusy     = errors.New("broker service: drive is already leased")
	ErrLeaseMismatch = errors.New("broker service: lease does not match")
	ErrGeneration    = errors.New("broker service: media generation changed")
)

// Options fixes the complete authority and execution dependencies for one
// broker. Machine and Adapter must not be shared with another owner.
type Options struct {
	Machine *scsi.Machine
	Adapter drive.Adapter
	Random  io.Reader
	Now     func() time.Time
	// PhysicalReadBytes optionally bounds each physical READ in a logical
	// request. Zero retains exact, single-command execution.
	PhysicalReadBytes uint32
}

// Service implements brokertransport.Service. Its mutex also protects direct
// callers in tests; the wire protocol itself admits only one synchronous call.
type Service struct {
	mu                sync.Mutex
	machine           *scsi.Machine
	engine            *drive.Engine
	random            io.Reader
	now               func() time.Time
	lease             *brokertransport.Lease
	physicalReadBytes uint32
}

// New constructs a broker-owned service without creating media authority.
// A zero-generation machine receives a fresh candidate only when LEASE_OPEN
// explicitly proposes the zero generation.
func New(options Options) (*Service, error) {
	if options.Machine == nil || options.Adapter == nil || options.Random == nil {
		return nil, errors.New("broker service: machine, adapter, and random source are required")
	}
	if options.PhysicalReadBytes != 0 {
		if options.PhysicalReadBytes < scsi.LogicalBlockSize ||
			options.PhysicalReadBytes > options.Machine.MaxDataIn() ||
			options.PhysicalReadBytes%scsi.LogicalBlockSize != 0 {
			return nil, errors.New("broker service: physical READ size must be aligned and within the logical limit")
		}
		if _, ok := options.Adapter.(drive.DeadlineAdapter); !ok {
			return nil, errors.New("broker service: read batching requires a deadline adapter")
		}
	}
	engine, err := drive.New(options.Machine, options.Adapter)
	if err != nil {
		return nil, err
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Service{
		machine:           options.Machine,
		engine:            engine,
		random:            options.Random,
		now:               options.Now,
		physicalReadBytes: options.PhysicalReadBytes,
	}, nil
}

// OpenLease establishes one exact lease. Expected zero is the only operation
// that can create candidate authority; it issues no SCSI command.
func (s *Service) OpenLease(ctx context.Context, request brokertransport.LeaseRequest) (protocol.Generation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := contextError(ctx); err != nil {
		return protocol.Generation{}, err
	}
	if request.SessionEpoch == 0 || request.LeaseID == ([16]byte{}) {
		return protocol.Generation{}, brokertransport.NewServiceFault(brokeripc.FaultProtocol, ErrLeaseMismatch)
	}
	if s.lease != nil {
		return protocol.Generation{}, brokertransport.NewServiceFault(brokeripc.FaultLeaseBusy, ErrLeaseBusy)
	}

	current := s.machine.Generation()
	expected := scsi.Generation(request.ExpectedGeneration)
	if expected.IsZero() {
		if !current.IsZero() || s.machine.State() != scsi.StateEmptyOrUnknown {
			return protocol.Generation{}, brokertransport.NewServiceFault(brokeripc.FaultGeneration, ErrGeneration)
		}
		candidate, err := s.newGeneration()
		if err != nil {
			return protocol.Generation{}, err
		}
		if err := s.machine.BeginCandidate(candidate); err != nil {
			return protocol.Generation{}, fmt.Errorf("broker service: begin candidate: %w", err)
		}
		current = candidate
	} else if current.IsZero() || expected != current {
		return protocol.Generation{}, brokertransport.NewServiceFault(brokeripc.FaultGeneration, ErrGeneration)
	}

	lease := brokertransport.Lease{
		SessionEpoch: request.SessionEpoch,
		Generation:   protocol.Generation(current),
		LeaseID:      request.LeaseID,
	}
	s.lease = &lease
	return lease.Generation, nil
}

// Execute independently validates the raw EXEC against the broker-owned
// machine and returns one canonical application result. With read batching
// enabled, adjacent fragments are independently admitted and observed before
// returning any data. It never retries an adapter call.
func (s *Service) Execute(ctx context.Context, request brokertransport.ExecuteRequest) (protocol.Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := contextError(ctx); err != nil {
		return protocol.Result{}, err
	}
	if s.lease == nil || request.Lease != *s.lease || request.MessageID == 0 {
		return protocol.Result{}, brokertransport.NewServiceFault(brokeripc.FaultProtocol, ErrLeaseMismatch)
	}

	started := s.now()
	scsiRequest := scsi.Request{
		Generation:     scsi.Generation(request.Lease.Generation),
		CDB:            request.Request.CDB,
		Direction:      scsi.Direction(request.Request.Direction),
		TransferLength: request.Request.TransferLength,
		TimeoutMS:      request.Request.TimeoutMS,
	}
	var execution drive.Execution
	var err error
	if s.physicalReadBytes != 0 {
		execution, err = s.engine.ExecuteBatched(ctx, scsiRequest, s.physicalReadBytes)
	} else {
		execution, err = s.engine.Execute(scsiRequest)
	}
	duration := elapsedMS(started, s.now())
	if err != nil {
		result := protocol.Result{
			RequestedTransferLength: request.Request.TransferLength,
			ClientReadEpoch:         request.Request.ClientReadEpoch,
			DurationMS:              duration,
		}
		if errors.Is(err, scsi.ErrStaleGeneration) {
			result.Outcome = protocol.OutcomeStaleGeneration
			return result, nil
		}
		if code, ok := scsi.PolicyCodeOf(err); ok {
			result.Outcome = protocol.OutcomePolicyRejected
			result.PolicyCode = protocol.PolicyCode(code)
			return result, nil
		}
		result.Outcome = protocol.OutcomeInternalFailed
		return result, nil
	}

	return completionResult(execution.Completion, request.Request, duration), nil
}

// CloseLease releases matching authority and conservatively invalidates media
// state. Until DEVICE_OBSERVATION/GENERATION exists, an unleased media swap
// cannot be observed reliably; a fresh candidate per browser lease prevents
// old and new discs from sharing one generation/cache identity.
func (s *Service) CloseLease(ctx context.Context, lease brokertransport.Lease) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := contextError(ctx); err != nil {
		return err
	}
	if s.lease == nil || lease != *s.lease {
		return brokertransport.NewServiceFault(brokeripc.FaultProtocol, ErrLeaseMismatch)
	}
	s.lease = nil
	s.machine.Invalidate()
	return nil
}

func (s *Service) newGeneration() (scsi.Generation, error) {
	for range 8 {
		var generation scsi.Generation
		if _, err := io.ReadFull(s.random, generation[:]); err != nil {
			return generation, fmt.Errorf("broker service: create media generation: %w", err)
		}
		if !generation.IsZero() {
			return generation, nil
		}
	}
	return scsi.Generation{}, errors.New("broker service: random source repeatedly returned zero generation")
}

func completionResult(completion scsi.Completion, request protocol.Exec, wallDuration uint32) protocol.Result {
	base := protocol.Result{
		RequestedTransferLength: request.TransferLength,
		ClientReadEpoch:         request.ClientReadEpoch,
	}
	if !completion.IoctlCompleted || !completion.Consistent(request.TransferLength, len(request.CDB) == 10 && request.CDB[0] == 0x28) {
		base.Outcome = protocol.OutcomeTransportFailed
		base.DurationMS = wallDuration
		base.SGTimeoutMS = request.TimeoutMS
		base.OSErrno = completion.OSErrno
		base.TransportCode = transportCode(completion, request.TransferLength)
		clear(completion.Sense)
		clear(completion.Data)
		return base
	}

	base.Outcome = protocol.OutcomeIOCTLCompleted
	base.SCSIStatus = completion.Status
	base.MaskedStatus = completion.MaskedStatus
	base.MessageStatus = completion.MessageStatus
	base.HostStatus = completion.HostStatus
	base.DriverStatus = completion.DriverStatus
	base.Residual = completion.Residual
	base.DurationMS = completion.DurationMS
	base.SGInfo = completion.Info
	base.SGTimeoutMS = request.TimeoutMS
	base.Sense = completion.Sense
	base.Data = completion.Data
	return base
}

func transportCode(completion scsi.Completion, requested uint32) protocol.TransportCode {
	if completion.IoctlCompleted {
		if completion.Residual < 0 || uint32(completion.Residual) > requested {
			return protocol.TransportImpossibleResidual
		}
		return protocol.TransportResultInconsistent
	}
	switch completion.Failure {
	case scsi.TransportFailureInterruptedAmbiguous:
		return protocol.TransportInterruptedAmbiguous
	case scsi.TransportFailureDeviceRemoved:
		return protocol.TransportDeviceRemoved
	case scsi.TransportFailureResultInconsistent:
		return protocol.TransportResultInconsistent
	default:
		return protocol.TransportIOCTLFailed
	}
}

func contextError(ctx context.Context) error {
	if ctx == nil {
		return errors.New("broker service: nil context")
	}
	return ctx.Err()
}

func elapsedMS(start, end time.Time) uint32 {
	if !end.After(start) {
		return 0
	}
	milliseconds := end.Sub(start).Milliseconds()
	if milliseconds > int64(^uint32(0)) {
		return ^uint32(0)
	}
	return uint32(milliseconds)
}
