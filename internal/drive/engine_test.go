package drive

import (
	"bytes"
	"errors"
	"sync"
	"testing"
	"time"

	"laserweb/internal/scsi"
)

var (
	testGeneration      = scsi.Generation{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}
	otherGeneration     = scsi.Generation{16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1}
	inquiryCDB          = []byte{0x12, 0, 0, 0, 36, 0}
	testUnitReadyCDB    = []byte{0, 0, 0, 0, 0, 0}
	readCapacity10CDB   = []byte{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}
	getConfigurationCDB = []byte{0x46, 0, 0, 0, 0, 0, 0, 0x12, 0x34, 0}
)

type adapterFunc func(scsi.Command) scsi.Completion

func (f adapterFunc) Execute(command scsi.Command) scsi.Completion { return f(command) }

func candidateMachine(t *testing.T) *scsi.Machine {
	t.Helper()
	machine, err := scsi.NewMachine(128 * 1024)
	if err != nil {
		t.Fatalf("NewMachine: %v", err)
	}
	if err := machine.BeginCandidate(testGeneration); err != nil {
		t.Fatalf("BeginCandidate: %v", err)
	}
	return machine
}

func inquiryRequest(generation scsi.Generation) scsi.Request {
	return scsi.Request{
		Generation: generation, CDB: bytes.Clone(inquiryCDB),
		Direction: scsi.DirectionFromDevice, TransferLength: 36, TimeoutMS: scsi.MinTimeoutMS,
	}
}

func cleanInquiry() scsi.Completion {
	data := make([]byte, 36)
	data[0] = 0x05
	return scsi.Completion{IoctlCompleted: true, Data: data}
}

func TestNewRequiresMachineAndAdapter(t *testing.T) {
	machine := candidateMachine(t)
	adapter := adapterFunc(func(scsi.Command) scsi.Completion { return scsi.Completion{} })

	for _, test := range []struct {
		name    string
		machine *scsi.Machine
		adapter Adapter
	}{
		{name: "machine", adapter: adapter},
		{name: "adapter", machine: machine},
	} {
		t.Run(test.name, func(t *testing.T) {
			if engine, err := New(test.machine, test.adapter); err == nil || engine != nil {
				t.Fatalf("New() = %#v, %v; want nil, error", engine, err)
			}
		})
	}

	if engine, err := New(machine, adapter); err != nil || engine == nil {
		t.Fatalf("New(valid) = %#v, %v", engine, err)
	}
}

func TestExecutePassesExactCDBBytesWithoutReconstruction(t *testing.T) {
	machine := candidateMachine(t)
	var calls []scsi.Command
	adapter := adapterFunc(func(command scsi.Command) scsi.Completion {
		command.CDB = bytes.Clone(command.CDB)
		calls = append(calls, command)
		if command.Kind == scsi.CommandInquiry {
			return cleanInquiry()
		}
		return scsi.Completion{IoctlCompleted: true, Data: make([]byte, command.TransferLength)}
	})
	engine, err := New(machine, adapter)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := engine.Execute(inquiryRequest(testGeneration)); err != nil {
		t.Fatalf("inquiry: %v", err)
	}
	want := bytes.Clone(getConfigurationCDB)
	request := scsi.Request{
		Generation: testGeneration, CDB: bytes.Clone(want),
		Direction: scsi.DirectionFromDevice, TransferLength: 0x1234, TimeoutMS: 12_345,
	}
	result, err := engine.Execute(request)
	if err != nil {
		t.Fatalf("GET CONFIGURATION: %v", err)
	}
	request.CDB[7], request.CDB[8] = 0xff, 0xff

	if len(calls) != 2 {
		t.Fatalf("adapter calls = %d, want 2", len(calls))
	}
	got := calls[1]
	if !bytes.Equal(got.CDB, want) {
		t.Fatalf("adapter CDB = % x, want byte-identical % x", got.CDB, want)
	}
	if got.Direction != request.Direction || got.TransferLength != request.TransferLength || got.TimeoutMS != request.TimeoutMS {
		t.Fatalf("adapter metadata = %+v, request = %+v", got, request)
	}
	if result.Transition != scsi.TransitionNone || result.PostGeneration != testGeneration {
		t.Fatalf("result state = transition %v, generation %x", result.Transition, result.PostGeneration)
	}
}

func TestExecuteClearsExecutorOwnedCDB(t *testing.T) {
	machine := candidateMachine(t)
	var retained []byte
	engine, err := New(machine, adapterFunc(func(command scsi.Command) scsi.Completion {
		retained = command.CDB
		return cleanInquiry()
	}))
	if err != nil {
		t.Fatal(err)
	}
	request := inquiryRequest(testGeneration)
	if _, err := engine.Execute(request); err != nil {
		t.Fatal(err)
	}
	if len(retained) != len(inquiryCDB) || !bytes.Equal(retained, make([]byte, len(retained))) {
		t.Fatalf("executor-owned CDB was not cleared: % x", retained)
	}
	if !bytes.Equal(request.CDB, inquiryCDB) {
		t.Fatalf("caller-owned CDB changed: % x", request.CDB)
	}
}

func TestExecuteRejectsBeforeAdapter(t *testing.T) {
	tests := []struct {
		name    string
		request scsi.Request
		check   func(error) bool
	}{
		{
			name: "stale generation", request: inquiryRequest(otherGeneration),
			check: func(err error) bool { return errors.Is(err, scsi.ErrStaleGeneration) },
		},
		{
			name: "policy", request: scsi.Request{
				Generation: testGeneration, CDB: []byte{0xff, 0, 0, 0, 0, 0},
				Direction: scsi.DirectionNone, TimeoutMS: scsi.MinTimeoutMS,
			},
			check: func(err error) bool {
				code, ok := scsi.PolicyCodeOf(err)
				return ok && code == scsi.PolicyOpcodeDenied
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			engine, err := New(candidateMachine(t), adapterFunc(func(scsi.Command) scsi.Completion {
				calls++
				return cleanInquiry()
			}))
			if err != nil {
				t.Fatal(err)
			}
			result, err := engine.Execute(test.request)
			if err == nil || !test.check(err) {
				t.Fatalf("Execute() error = %v", err)
			}
			if calls != 0 {
				t.Fatalf("rejected request made %d adapter calls", calls)
			}
			if result.Transition != scsi.TransitionNone || result.PostGeneration != testGeneration ||
				!sameCompletion(result.Completion, scsi.Completion{}) {
				t.Fatalf("rejected result = %+v", result)
			}
		})
	}
}

func TestExecuteSerializesWholeSequence(t *testing.T) {
	machine := candidateMachine(t)
	entered := make(chan scsi.Command, 2)
	release := make(chan struct{})
	var mu sync.Mutex
	active, maximum, calls := 0, 0, 0
	adapter := adapterFunc(func(command scsi.Command) scsi.Completion {
		mu.Lock()
		active++
		calls++
		if active > maximum {
			maximum = active
		}
		mu.Unlock()
		entered <- command
		<-release
		mu.Lock()
		active--
		mu.Unlock()
		if command.Kind == scsi.CommandInquiry {
			return cleanInquiry()
		}
		return scsi.Completion{IoctlCompleted: true}
	})
	engine, err := New(machine, adapter)
	if err != nil {
		t.Fatal(err)
	}

	results := make(chan error, 2)
	go func() {
		_, err := engine.Execute(inquiryRequest(testGeneration))
		results <- err
	}()
	<-entered
	secondStarted := make(chan struct{})
	go func() {
		close(secondStarted)
		_, err := engine.Execute(scsi.Request{
			Generation: testGeneration, CDB: bytes.Clone(testUnitReadyCDB),
			Direction: scsi.DirectionNone, TimeoutMS: scsi.MinTimeoutMS,
		})
		results <- err
	}()
	<-secondStarted
	select {
	case command := <-entered:
		t.Fatalf("second command entered adapter while first was blocked: %+v", command)
	case <-time.After(50 * time.Millisecond):
	}

	release <- struct{}{}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("second command did not enter after first completed")
	}
	release <- struct{}{}
	for range 2 {
		if err := <-results; err != nil {
			t.Fatalf("Execute: %v", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 2 || maximum != 1 || active != 0 {
		t.Fatalf("adapter calls=%d max-active=%d active=%d; want 2, 1, 0", calls, maximum, active)
	}
}

func TestExecuteReturnsTransitionAndPostGeneration(t *testing.T) {
	engine, err := New(candidateMachine(t), adapterFunc(func(scsi.Command) scsi.Completion {
		return cleanInquiry()
	}))
	if err != nil {
		t.Fatal(err)
	}

	result, err := engine.Execute(inquiryRequest(testGeneration))
	if err != nil {
		t.Fatal(err)
	}
	if result.Transition != scsi.TransitionDeviceConfirmed || result.PostGeneration != testGeneration {
		t.Fatalf("Execute() = transition %v, generation %x", result.Transition, result.PostGeneration)
	}
	if !result.Completion.Clean() || len(result.Completion.Data) != 36 {
		t.Fatalf("completion = %+v", result.Completion)
	}
}

func TestAbnormalAdapterResultsInvalidateWithoutRetry(t *testing.T) {
	tests := []struct {
		name       string
		completion scsi.Completion
	}{
		{name: "ioctl did not complete", completion: scsi.Completion{}},
		{name: "impossible residual", completion: scsi.Completion{IoctlCompleted: true, Residual: -1}},
		{name: "data on failed ioctl", completion: scsi.Completion{Data: []byte{1, 2, 3}}},
		{name: "malformed check condition", completion: scsi.Completion{
			IoctlCompleted: true, Status: 0x02, MaskedStatus: 0x01, DriverStatus: 0x08, Info: 1,
			Sense: []byte{0x70},
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			engine, err := New(candidateMachine(t), adapterFunc(func(scsi.Command) scsi.Completion {
				calls++
				return test.completion
			}))
			if err != nil {
				t.Fatal(err)
			}
			result, err := engine.Execute(inquiryRequest(testGeneration))
			if err != nil {
				t.Fatalf("Execute: %v", err)
			}
			if calls != 1 {
				t.Fatalf("adapter calls = %d, want exactly 1", calls)
			}
			if result.Transition != scsi.TransitionInvalidated || !result.PostGeneration.IsZero() {
				t.Fatalf("result = transition %v, generation %x", result.Transition, result.PostGeneration)
			}
			if !sameCompletion(result.Completion, test.completion) {
				t.Fatalf("completion = %+v, want raw %+v", result.Completion, test.completion)
			}

			_, err = engine.Execute(inquiryRequest(testGeneration))
			if !errors.Is(err, scsi.ErrStaleGeneration) {
				t.Fatalf("old generation after invalidation = %v", err)
			}
			if calls != 1 {
				t.Fatalf("stale retry reached adapter; calls = %d", calls)
			}
		})
	}
}

func TestStatefulProbeSequenceIsAtomic(t *testing.T) {
	var calls []scsi.CommandKind
	adapter := adapterFunc(func(command scsi.Command) scsi.Completion {
		calls = append(calls, command.Kind)
		switch command.Kind {
		case scsi.CommandInquiry:
			return cleanInquiry()
		case scsi.CommandTestUnitReady:
			return scsi.Completion{IoctlCompleted: true}
		case scsi.CommandReadCapacity10:
			return scsi.Completion{IoctlCompleted: true, Data: []byte{0, 0, 0, 63, 0, 0, 8, 0}}
		default:
			return scsi.Completion{}
		}
	})
	engine, err := New(candidateMachine(t), adapter)
	if err != nil {
		t.Fatal(err)
	}

	requests := []scsi.Request{
		inquiryRequest(testGeneration),
		{Generation: testGeneration, CDB: bytes.Clone(testUnitReadyCDB), Direction: scsi.DirectionNone, TimeoutMS: scsi.MinTimeoutMS},
		{Generation: testGeneration, CDB: bytes.Clone(readCapacity10CDB), Direction: scsi.DirectionFromDevice, TransferLength: 8, TimeoutMS: scsi.MinTimeoutMS},
	}
	wantTransitions := []scsi.Transition{
		scsi.TransitionDeviceConfirmed, scsi.TransitionNone, scsi.TransitionReady,
	}
	for i, request := range requests {
		result, err := engine.Execute(request)
		if err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
		if result.Transition != wantTransitions[i] || result.PostGeneration != testGeneration {
			t.Fatalf("request %d result = transition %v, generation %x", i, result.Transition, result.PostGeneration)
		}
	}
	if want := []scsi.CommandKind{scsi.CommandInquiry, scsi.CommandTestUnitReady, scsi.CommandReadCapacity10}; !equalKinds(calls, want) {
		t.Fatalf("adapter calls = %v, want %v", calls, want)
	}
}

func sameCompletion(a, b scsi.Completion) bool {
	return a.IoctlCompleted == b.IoctlCompleted && a.Failure == b.Failure &&
		a.OSErrno == b.OSErrno && a.Status == b.Status &&
		a.MaskedStatus == b.MaskedStatus && a.MessageStatus == b.MessageStatus &&
		a.HostStatus == b.HostStatus && a.DriverStatus == b.DriverStatus &&
		a.Info == b.Info && a.Residual == b.Residual && a.DurationMS == b.DurationMS &&
		bytes.Equal(a.Sense, b.Sense) && bytes.Equal(a.Data, b.Data)
}

func equalKinds(a, b []scsi.CommandKind) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
