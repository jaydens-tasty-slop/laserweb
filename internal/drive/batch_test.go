package drive

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"testing"
	"time"

	"laserweb/internal/scsi"
)

type deadlineAdapterFunc func(scsi.Command, uint32) scsi.Completion

func (f deadlineAdapterFunc) Execute(c scsi.Command) scsi.Completion {
	return f(c, c.TimeoutMS)
}
func (f deadlineAdapterFunc) ExecuteWithTimeout(c scsi.Command, timeout uint32) scsi.Completion {
	return f(c, timeout)
}

func batchMachine(t *testing.T) *scsi.Machine {
	t.Helper()
	m, err := scsi.NewMachine(scsi.MaxDataIn)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.BeginCandidate(testGeneration); err != nil {
		t.Fatal(err)
	}
	for _, r := range []scsi.Request{
		inquiryRequest(testGeneration),
		{Generation: testGeneration, CDB: testUnitReadyCDB, Direction: scsi.DirectionNone, TimeoutMS: scsi.MinTimeoutMS},
		{Generation: testGeneration, CDB: readCapacity10CDB, Direction: scsi.DirectionFromDevice, TransferLength: 8, TimeoutMS: scsi.MinTimeoutMS},
	} {
		c, err := m.Validate(r)
		if err != nil {
			t.Fatal(err)
		}
		completion := scsi.Completion{IoctlCompleted: true}
		if c.Kind == scsi.CommandInquiry {
			completion = cleanInquiry()
		}
		if c.Kind == scsi.CommandReadCapacity10 {
			completion.Data = []byte{0, 0, 3, 255, 0, 0, 8, 0}
		}
		m.Observe(c, completion)
		clear(c.CDB)
		clear(completion.Data)
	}
	return m
}

func batchRead(lba uint32, blocks uint16) scsi.Request {
	cdb := make([]byte, 10)
	cdb[0] = 0x28
	binary.BigEndian.PutUint32(cdb[2:6], lba)
	binary.BigEndian.PutUint16(cdb[7:9], blocks)
	return scsi.Request{Generation: testGeneration, CDB: cdb, Direction: scsi.DirectionFromDevice,
		TransferLength: uint32(blocks) * scsi.LogicalBlockSize, TimeoutMS: scsi.MinTimeoutMS}
}

func TestBatchAdjacentFragmentsAndOwnedBufferWiping(t *testing.T) {
	m := batchMachine(t)
	var calls []scsi.Command
	var retainedCDBs, retainedData [][]byte
	var timeouts []uint32
	e, _ := New(m, deadlineAdapterFunc(func(c scsi.Command, timeout uint32) scsi.Completion {
		if !c.ValidForExecution() || timeout == 0 || timeout > c.TimeoutMS {
			t.Fatalf("invalid fragment/budget: %+v/%d", c, timeout)
		}
		retainedCDBs = append(retainedCDBs, c.CDB)
		saved := c
		saved.CDB = bytes.Clone(c.CDB)
		calls = append(calls, saved)
		timeouts = append(timeouts, timeout)
		data := bytes.Repeat([]byte{byte(len(calls))}, int(c.TransferLength))
		retainedData = append(retainedData, data)
		time.Sleep(2 * time.Millisecond)
		return scsi.Completion{IoctlCompleted: true, Data: data, DurationMS: 3, Info: 2}
	}))
	r := batchRead(17, 129)
	wantCDB := bytes.Clone(r.CDB)
	got, err := e.ExecuteBatched(context.Background(), r, 128*1024)
	if err != nil || !got.Completion.Clean() || !got.Completion.Consistent(r.TransferLength, true) {
		t.Fatalf("batch: %+v, %v", got, err)
	}
	defer clear(got.Completion.Data)
	if len(calls) != 3 || got.PostGeneration != testGeneration || got.Completion.DurationMS != 9 || got.Completion.Info != 2 {
		t.Fatalf("batch metadata: %d calls, %+v", len(calls), got)
	}
	for i, c := range calls {
		length := uint32(128 * 1024)
		if i == 2 {
			length = scsi.LogicalBlockSize
		}
		if c.LBA != 17+uint32(i)*64 || c.TransferLength != length || c.Generation() != testGeneration {
			t.Fatalf("fragment %d: %+v", i, c)
		}
		start := i * 128 * 1024
		if !bytes.Equal(got.Completion.Data[start:start+int(length)], bytes.Repeat([]byte{byte(i + 1)}, int(length))) {
			t.Fatalf("fragment %d data", i)
		}
		if !bytes.Equal(retainedCDBs[i], make([]byte, len(retainedCDBs[i]))) || !bytes.Equal(retainedData[i], make([]byte, len(retainedData[i]))) {
			t.Fatalf("fragment %d retained plaintext", i)
		}
		if i > 0 && timeouts[i] >= timeouts[i-1] {
			t.Fatalf("timeout budget restarted: %v", timeouts)
		}
	}
	if !bytes.Equal(r.CDB, wantCDB) {
		t.Fatal("caller CDB changed")
	}
}

func TestBatchRejectsCompleteRangeBeforeAnyPhysicalRead(t *testing.T) {
	for _, name := range []string{"end out of range", "stale generation", "reserved CDB byte", "mismatched length"} {
		t.Run(name, func(t *testing.T) {
			calls := 0
			e, _ := New(batchMachine(t), deadlineAdapterFunc(func(scsi.Command, uint32) scsi.Completion { calls++; return scsi.Completion{} }))
			r := batchRead(1000, 128)
			switch name {
			case "stale generation":
				r = batchRead(0, 128)
				r.Generation = otherGeneration
			case "reserved CDB byte":
				r = batchRead(0, 128)
				r.CDB[1] = 1
			case "mismatched length":
				r = batchRead(0, 128)
				r.TransferLength += scsi.LogicalBlockSize
			}
			if _, err := e.ExecuteBatched(context.Background(), r, 128*1024); err == nil || calls != 0 {
				t.Fatalf("error=%v calls=%d", err, calls)
			}
		})
	}
}

func TestBatchStopsOnFailedFragmentWithoutReturningPartialData(t *testing.T) {
	for _, name := range []string{"short read", "inconsistent result", "removed device", "unit attention", "medium error"} {
		t.Run(name, func(t *testing.T) {
			m := batchMachine(t)
			calls := 0
			var prefix []byte
			e, _ := New(m, deadlineAdapterFunc(func(c scsi.Command, _ uint32) scsi.Completion {
				calls++
				if calls == 1 {
					prefix = bytes.Repeat([]byte{0x55}, int(c.TransferLength))
					return scsi.Completion{IoctlCompleted: true, Data: prefix}
				}
				switch name {
				case "short read":
					return scsi.Completion{IoctlCompleted: true, Residual: 1}
				case "inconsistent result":
					return scsi.Completion{IoctlCompleted: true, Data: []byte{1}}
				case "removed device":
					return scsi.Completion{Failure: scsi.TransportFailureDeviceRemoved, OSErrno: 19}
				default:
					key := byte(3)
					if name == "unit attention" {
						key = 6
					}
					return scsi.Completion{IoctlCompleted: true, Status: 2, MaskedStatus: 1, DriverStatus: 8, Info: 1,
						Sense: []byte{0x70, 0, key, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x11, 0, 0, 0, 0, 0}}
				}
			}))
			got, err := e.ExecuteBatched(context.Background(), batchRead(0, 256), 128*1024)
			if err != nil || calls != 2 || len(got.Completion.Data) != 0 || !got.Completion.Consistent(scsi.MaxDataIn, true) {
				t.Fatalf("failure: %+v, %v, calls=%d", got, err, calls)
			}
			clear(got.Completion.Sense)
			if !bytes.Equal(prefix, make([]byte, len(prefix))) {
				t.Fatal("prefix retained plaintext")
			}
			wantInvalid := name != "short read" && name != "medium error"
			if (got.Transition == scsi.TransitionInvalidated) != wantInvalid {
				t.Fatalf("transition=%v", got.Transition)
			}
		})
	}
}

func TestBatchCancellationAndDeadlineStopFurtherReads(t *testing.T) {
	for _, deadline := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		if deadline {
			cancel()
			ctx, cancel = context.WithTimeout(context.Background(), 25*time.Millisecond)
		}
		calls := 0
		m := batchMachine(t)
		e, _ := New(m, deadlineAdapterFunc(func(c scsi.Command, timeout uint32) scsi.Completion {
			calls++
			if deadline {
				if timeout > 25 {
					t.Fatalf("context deadline ignored: %d", timeout)
				}
				time.Sleep(30 * time.Millisecond)
			} else {
				cancel()
			}
			return scsi.Completion{IoctlCompleted: true, Data: make([]byte, c.TransferLength)}
		}))
		got, err := e.ExecuteBatched(ctx, batchRead(0, 256), 128*1024)
		cancel()
		if err == nil || (!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)) || calls != 1 || len(got.Completion.Data) != 0 || got.Transition != scsi.TransitionInvalidated || !m.Generation().IsZero() {
			t.Fatalf("cancel/deadline: %+v, %v calls=%d", got, err, calls)
		}
	}
}

func TestBatchSmallReadAndNonReadRetainExactExecution(t *testing.T) {
	var calls []scsi.Command
	e, _ := New(batchMachine(t), adapterFunc(func(c scsi.Command) scsi.Completion {
		copyC := c
		copyC.CDB = bytes.Clone(c.CDB)
		calls = append(calls, copyC)
		return scsi.Completion{IoctlCompleted: true, Data: make([]byte, c.TransferLength)}
	}))
	requests := []scsi.Request{batchRead(2, 64), inquiryRequest(testGeneration)}
	for _, r := range requests {
		got, err := e.ExecuteBatched(context.Background(), r, 128*1024)
		if err != nil {
			t.Fatal(err)
		}
		clear(got.Completion.Data)
	}
	if len(calls) != 2 {
		t.Fatalf("calls=%d", len(calls))
	}
	for i, c := range calls {
		if !bytes.Equal(c.CDB, requests[i].CDB) {
			t.Fatal("unsplit CDB changed")
		}
	}
}
