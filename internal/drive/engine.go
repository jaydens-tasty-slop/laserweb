// Package drive owns serialized validation and execution for one SCSI drive.
package drive

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"sync"
	"time"

	"laserweb/internal/scsi"
)

// Adapter submits one command to a drive. Execute must not retry the command.
type Adapter interface {
	Execute(scsi.Command) scsi.Completion
}

// DeadlineAdapter can tighten an admitted command's ioctl timeout to the
// remaining request budget. It must not increase the timeout or retry.
type DeadlineAdapter interface {
	Adapter
	ExecuteWithTimeout(scsi.Command, uint32) scsi.Completion
}

// Execution is the complete outcome of one admitted request. PostGeneration is
// authoritative after Completion has been observed, including invalidation.
type Execution struct {
	Completion     scsi.Completion
	Transition     scsi.Transition
	PostGeneration scsi.Generation
}

// Engine owns one Machine and Adapter. It serializes the complete
// validate-execute-observe sequence so no second request can be admitted while
// an adapter command is in flight.
type Engine struct {
	mu      sync.Mutex
	machine *scsi.Machine
	adapter Adapter
}

// New constructs a single-drive engine.
func New(machine *scsi.Machine, adapter Adapter) (*Engine, error) {
	if machine == nil || adapter == nil {
		return nil, errors.New("drive: machine and adapter are required")
	}
	return &Engine{machine: machine, adapter: adapter}, nil
}

// Execute validates a raw request, submits each admitted command exactly once,
// and observes its completion before admitting another request. Validation
// failures are returned without calling the adapter.
func (e *Engine) Execute(request scsi.Request) (Execution, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.executeLocked(request)
}

func (e *Engine) executeLocked(request scsi.Request) (Execution, error) {
	command, err := e.machine.Validate(request)
	if err != nil {
		return Execution{PostGeneration: e.machine.Generation()}, err
	}
	// Validate deliberately creates an executor-owned CDB copy. Keep it only
	// through adapter submission and state observation, then erase it on every
	// return path.
	defer clear(command.CDB)
	completion := e.adapter.Execute(command)
	transition := e.machine.Observe(command, completion)
	return Execution{
		Completion:     completion,
		Transition:     transition,
		PostGeneration: e.machine.Generation(),
	}, nil
}

// ExecuteBatched validates a logical READ in full before issuing bounded,
// adjacent physical READs. Each fragment is separately validated and observed;
// no bytes leave the engine until the entire logical READ completes cleanly.
// Other commands retain their exact single-command execution.
func (e *Engine) ExecuteBatched(ctx context.Context, request scsi.Request, physicalReadBytes uint32) (Execution, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ctx == nil || physicalReadBytes < scsi.LogicalBlockSize ||
		physicalReadBytes > scsi.MaxDataIn || physicalReadBytes%scsi.LogicalBlockSize != 0 {
		return Execution{PostGeneration: e.machine.Generation()}, errors.New("drive: invalid read batch configuration")
	}
	if err := ctx.Err(); err != nil {
		return Execution{PostGeneration: e.machine.Generation()}, err
	}
	if len(request.CDB) != 10 || request.CDB[0] != 0x28 || request.TransferLength <= physicalReadBytes {
		return e.executeLocked(request)
	}
	adapter, ok := e.adapter.(DeadlineAdapter)
	if !ok {
		return Execution{PostGeneration: e.machine.Generation()}, errors.New("drive: read batching requires a deadline adapter")
	}
	parent, err := e.machine.Validate(request)
	if err != nil {
		return Execution{PostGeneration: e.machine.Generation()}, err
	}
	defer clear(parent.CDB)
	deadline := time.Now().Add(time.Duration(parent.TimeoutMS) * time.Millisecond)
	if limit, ok := ctx.Deadline(); ok && limit.Before(deadline) {
		deadline = limit
	}
	data := make([]byte, parent.TransferLength)
	success := false
	defer func() {
		if !success {
			clear(data)
		}
	}()
	var duration uint64
	var info uint32
	for offset := uint32(0); offset < parent.TransferLength; {
		if err := ctx.Err(); err != nil {
			e.machine.Invalidate()
			return Execution{Transition: scsi.TransitionInvalidated}, err
		}
		remainingMS := time.Until(deadline).Milliseconds()
		if remainingMS < 1 {
			e.machine.Invalidate()
			return Execution{Transition: scsi.TransitionInvalidated}, context.DeadlineExceeded
		}
		length := min(physicalReadBytes, parent.TransferLength-offset)
		cdb := bytes.Clone(parent.CDB)
		binary.BigEndian.PutUint32(cdb[2:6], parent.LBA+offset/scsi.LogicalBlockSize)
		binary.BigEndian.PutUint16(cdb[7:9], uint16(length/scsi.LogicalBlockSize))
		command, err := e.machine.Validate(scsi.Request{
			Generation: parent.Generation(), CDB: cdb, Direction: parent.Direction,
			TransferLength: length, TimeoutMS: parent.TimeoutMS,
		})
		clear(cdb)
		if err != nil {
			e.machine.Invalidate()
			return Execution{Transition: scsi.TransitionInvalidated}, err
		}
		completion := adapter.ExecuteWithTimeout(command, uint32(min(int64(parent.TimeoutMS), remainingMS)))
		transition := e.machine.Observe(command, completion)
		clear(command.CDB)
		duration += uint64(completion.DurationMS)
		if !completion.Consistent(length, true) {
			clear(completion.Sense)
			clear(completion.Data)
			return Execution{Completion: scsi.Completion{Failure: scsi.TransportFailureResultInconsistent},
				Transition: transition, PostGeneration: e.machine.Generation()}, nil
		}
		if transition == scsi.TransitionInvalidated || !completion.Clean() || completion.Residual != 0 {
			clear(completion.Data)
			completion.Data = nil
			if completion.IoctlCompleted {
				completion.DurationMS = uint32(min(duration, uint64(^uint32(0))))
				completion.Residual += int32(parent.TransferLength - offset - length)
			}
			return Execution{Completion: completion, Transition: transition, PostGeneration: e.machine.Generation()}, nil
		}
		if offset == 0 {
			info = completion.Info
		} else if completion.Info != info {
			info = 0
		}
		copy(data[offset:offset+length], completion.Data)
		clear(completion.Sense)
		clear(completion.Data)
		offset += length
	}
	if err := ctx.Err(); err != nil || !time.Now().Before(deadline) {
		e.machine.Invalidate()
		if err == nil {
			err = context.DeadlineExceeded
		}
		return Execution{Transition: scsi.TransitionInvalidated}, err
	}
	success = true
	return Execution{Completion: scsi.Completion{IoctlCompleted: true, Data: data, Info: info,
		DurationMS: uint32(min(duration, uint64(^uint32(0))))}, PostGeneration: e.machine.Generation()}, nil
}
