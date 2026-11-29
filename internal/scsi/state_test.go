package scsi

import (
	"errors"
	"fmt"
	"testing"
)

func TestMachineLifecycleAndConstructorBounds(t *testing.T) {
	for _, max := range []uint32{0, LogicalBlockSize - 1, MaxDataIn + 1} {
		if _, err := NewMachine(max); !errors.Is(err, ErrInvalidMaxDataIn) {
			t.Fatalf("NewMachine(%d) error = %v", max, err)
		}
	}
	m := mustMachine(t, LogicalBlockSize)
	if m.State() != StateEmptyOrUnknown || m.MaxDataIn() != LogicalBlockSize || !m.Generation().IsZero() {
		t.Fatalf("unexpected initial machine: state=%v max=%d gen=%x", m.State(), m.MaxDataIn(), m.Generation())
	}
	if err := m.BeginCandidate(Generation{}); !errors.Is(err, ErrInvalidGeneration) {
		t.Fatalf("zero generation error = %v", err)
	}
	g := testGeneration(4)
	if err := m.BeginCandidate(g); err != nil {
		t.Fatal(err)
	}
	if err := m.BeginCandidate(testGeneration(5)); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("second candidate error = %v", err)
	}
	m.MarkAbsent()
	if m.State() != StateAbsent || !m.Generation().IsZero() {
		t.Fatal("MarkAbsent did not clear authority")
	}
	m.MarkPresent()
	if m.State() != StateEmptyOrUnknown {
		t.Fatal("MarkPresent did not restore empty state")
	}
	m.MarkPresent()
	if m.State() != StateEmptyOrUnknown {
		t.Fatal("idempotent MarkPresent changed state")
	}
	if StateReady.String() != "ready" || State(99).String() != "state_99" {
		t.Fatal("unexpected state string")
	}
	m.MarkAbsent()
	m.Invalidate()
	if m.State() != StateAbsent {
		t.Fatal("Invalidate changed an absent device to present")
	}
}

func TestReadyCapacityChangeAndInquiryMismatchInvalidate(t *testing.T) {
	m, g := readyMachine(t, MaxDataIn, 10)
	capCmd := mustValidate(t, m, request(g, readCapacityCDB, DirectionFromDevice, 8))
	changed := []byte{0, 0, 0, 11, 0, 0, 8, 0}
	if got := m.Observe(capCmd, Completion{IoctlCompleted: true, Data: changed}); got != TransitionInvalidated {
		t.Fatalf("changed capacity transition = %v", got)
	}

	m, g = readyMachine(t, MaxDataIn, 10)
	inq := mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))
	data := make([]byte, 36)
	data[0] = 0
	if got := m.Observe(inq, Completion{IoctlCompleted: true, Data: data}); got != TransitionInvalidated {
		t.Fatalf("changed inquiry transition = %v", got)
	}
}

func TestInquiryAndCapacityTransitions(t *testing.T) {
	g := testGeneration(1)
	m := mustCandidate(t, MaxDataIn, g)
	inq := mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))

	short := make([]byte, 35)
	if got := m.Observe(inq, Completion{IoctlCompleted: true, Residual: 1, Data: short}); got != TransitionNone || m.State() != StateCandidate {
		t.Fatalf("short inquiry changed state: transition=%v state=%v", got, m.State())
	}
	wrong := make([]byte, 36)
	wrong[0] = 0x25 // PQ=1, PDT=5
	if got := m.Observe(inq, Completion{IoctlCompleted: true, Data: wrong}); got != TransitionInvalidated {
		t.Fatalf("wrong PQ transition = %v", got)
	}

	g = testGeneration(2)
	if err := m.BeginCandidate(g); err != nil {
		t.Fatal(err)
	}
	inq = mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))
	good := make([]byte, 36)
	good[0] = 5
	if got := m.Observe(inq, Completion{IoctlCompleted: true, Data: good}); got != TransitionDeviceConfirmed {
		t.Fatalf("good inquiry transition = %v", got)
	}

	capCmd := mustValidate(t, m, request(g, readCapacityCDB, DirectionFromDevice, 8))
	capData := []byte{0, 0, 0, 7, 0, 0, 8, 0}
	if got := m.Observe(capCmd, Completion{IoctlCompleted: true, Data: capData}); got != TransitionNone {
		t.Fatalf("capacity-before-TUR transition = %v", got)
	}
	if last, ok := m.Capacity(); !ok || last != 7 {
		t.Fatalf("capacity = %d,%v", last, ok)
	}
	tur := mustValidate(t, m, request(g, testUnitReadyCDB, DirectionNone, 0))
	if got := m.Observe(tur, Completion{IoctlCompleted: true}); got != TransitionReady || !m.TURReady() {
		t.Fatalf("TUR promotion = %v state=%v", got, m.State())
	}
}

func TestBadCapacityInvalidates(t *testing.T) {
	for _, data := range [][]byte{
		{0xff, 0xff, 0xff, 0xff, 0, 0, 8, 0},
		{0, 0, 0, 1, 0, 0, 2, 0},
	} {
		m, g := readyUntilCapacity(t)
		cmd := mustValidate(t, m, request(g, readCapacityCDB, DirectionFromDevice, 8))
		if got := m.Observe(cmd, Completion{IoctlCompleted: true, Data: data}); got != TransitionInvalidated || m.State() != StateEmptyOrUnknown {
			t.Fatalf("bad capacity %x: transition=%v state=%v", data, got, m.State())
		}
		if _, ok := m.Capacity(); ok {
			t.Fatal("bad capacity remained cached")
		}
	}
}

func readyUntilCapacity(t *testing.T) (*Machine, Generation) {
	t.Helper()
	g := testGeneration(8)
	m := mustCandidate(t, MaxDataIn, g)
	inq := mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))
	data := make([]byte, 36)
	data[0] = 5
	m.Observe(inq, Completion{IoctlCompleted: true, Data: data})
	tur := mustValidate(t, m, request(g, testUnitReadyCDB, DirectionNone, 0))
	m.Observe(tur, Completion{IoctlCompleted: true})
	return m, g
}

func TestGenerationInvalidationAndLateCompletion(t *testing.T) {
	m, g := readyMachine(t, MaxDataIn, 10)
	cmd := mustValidate(t, m, request(g, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize))
	m.Invalidate()
	if got := m.Observe(cmd, Completion{IoctlCompleted: true, Data: make([]byte, LogicalBlockSize)}); got != TransitionNone {
		t.Fatalf("late transition = %v", got)
	}
	if m.State() != StateEmptyOrUnknown {
		t.Fatal("late completion changed invalidated state")
	}

	newGen := testGeneration(9)
	if err := m.BeginCandidate(newGen); err != nil {
		t.Fatal(err)
	}
	inq := mustValidate(t, m, request(newGen, inquiryCDB, DirectionFromDevice, 36))
	if got := m.Observe(inq, Completion{}); got != TransitionInvalidated {
		t.Fatalf("unknown ioctl completion = %v", got)
	}
}

func TestGESNAndSenseInvalidate(t *testing.T) {
	valid := []byte{0, 6, 0x04, 0x10, 0, 0x02, 0, 0}
	for _, tc := range []struct {
		name       string
		data       []byte
		invalidate bool
	}{
		{"no change", valid, false},
		{"short", valid[:7], true},
		{"event", []byte{0, 6, 0x04, 0x10, 2, 0x02, 0, 0}, true},
		{"door open", []byte{0, 6, 0x04, 0x10, 0, 0x03, 0, 0}, true},
		{"no media", []byte{0, 6, 0x04, 0x10, 0, 0, 0, 0}, true},
		{"wrong class", []byte{0, 6, 0x02, 0x10, 0, 0x02, 0, 0}, true},
		{"unsupported class", []byte{0, 6, 0x04, 0, 0, 0x02, 0, 0}, true},
		{"wrong event length", []byte{0, 7, 0x04, 0x10, 0, 0x02, 0, 0}, true},
		{"reserved header", []byte{0, 6, 0x0c, 0x10, 0, 0x02, 0, 0}, true},
		{"no event class support", []byte{0, 6, 0x80, 0x10, 0, 0x02, 0, 0}, true},
		{"reserved event", []byte{0, 6, 0x04, 0x10, 0x10, 0x02, 0, 0}, true},
		{"changer slot", []byte{0, 6, 0x04, 0x10, 0, 0x02, 1, 1}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, g := readyMachine(t, MaxDataIn, 10)
			cmd := mustValidate(t, m, request(g, getEventCDB, DirectionFromDevice, 8))
			completion := Completion{IoctlCompleted: true, Data: append([]byte(nil), tc.data...)}
			if len(tc.data) != 8 {
				completion.Residual = int32(8 - len(tc.data))
			}
			got := m.Observe(cmd, completion)
			if (got == TransitionInvalidated) != tc.invalidate {
				t.Fatalf("transition = %v, invalidate=%v", got, tc.invalidate)
			}
		})
	}

	m, g := readyMachine(t, MaxDataIn, 10)
	cmd := mustValidate(t, m, request(g, testUnitReadyCDB, DirectionNone, 0))
	ua := checkCondition(0x06, 0x28, 0, 0)
	if got := m.Observe(cmd, ua); got != TransitionInvalidated {
		t.Fatalf("unit attention transition = %v", got)
	}

	m, g = readyMachine(t, MaxDataIn, 10)
	cmd = mustValidate(t, m, request(g, getEventCDB, DirectionFromDevice, 8))
	illegal := checkCondition(0x05, 0x20, 0, 8)
	if got := m.Observe(cmd, illegal); got != TransitionNone || m.State() != StateReady {
		t.Fatalf("reviewed illegal GESN should not invalidate: %v %v", got, m.State())
	}
}

func TestAbnormalCompletionContinuityFailsClosed(t *testing.T) {
	malformedSense := checkCondition(0x03, 0x11, 0, LogicalBlockSize)
	malformedSense.Sense = []byte{0x70, 0, 0x03}
	cleanWithSense := Completion{
		IoctlCompleted: true,
		Data:           make([]byte, LogicalBlockSize),
		Sense:          checkCondition(0x03, 0x11, 0, 0).Sense,
	}
	tests := []struct {
		name       string
		completion Completion
	}{
		{"host transport status", Completion{IoctlCompleted: true, HostStatus: 1, Residual: int32(LogicalBlockSize)}},
		{"driver anomaly", Completion{IoctlCompleted: true, DriverStatus: 1, Residual: int32(LogicalBlockSize)}},
		{"unexpected SCSI status", Completion{IoctlCompleted: true, Status: 8, Residual: int32(LogicalBlockSize)}},
		{"check condition without SG info", Completion{IoctlCompleted: true, Status: 2, MaskedStatus: 1, DriverStatus: driverSense, Residual: int32(LogicalBlockSize), Sense: checkCondition(0x03, 0x11, 0, 0).Sense}},
		{"malformed autosense", malformedSense},
		{"hardware error", checkCondition(0x04, 0x44, 0, LogicalBlockSize)},
		{"good status with stray sense", cleanWithSense},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			m, generation := readyMachine(t, MaxDataIn, 10)
			cmd := mustValidate(t, m, request(generation, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize))
			if got := m.Observe(cmd, tc.completion); got != TransitionInvalidated || m.State() != StateEmptyOrUnknown || !m.Generation().IsZero() {
				t.Fatalf("Observe() = %v, state=%v generation=%x; want invalidated", got, m.State(), m.Generation())
			}
		})
	}

	for _, key := range []uint8{0x01, 0x02, 0x03, 0x05, 0x07, 0x0b} {
		t.Run(fmt.Sprintf("reviewed sense key %02x", key), func(t *testing.T) {
			m, generation := readyMachine(t, MaxDataIn, 10)
			cmd := mustValidate(t, m, request(generation, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize))
			completion := checkCondition(key, 0x11, 0, LogicalBlockSize)
			if got := m.Observe(cmd, completion); got != TransitionNone || m.State() != StateReady {
				t.Fatalf("reviewed sense key %#x changed continuity: transition=%v state=%v", key, got, m.State())
			}
		})
	}
}

func TestParseSense(t *testing.T) {
	fixed := checkCondition(0x02, 0x3a, 1, 0).Sense
	descriptor := []byte{0x72, 0x06, 0x29, 0, 0, 0, 0, 0}
	for _, tc := range []struct {
		data []byte
		want Sense
		ok   bool
	}{
		{fixed, Sense{Key: 2, ASC: 0x3a, ASCQ: 1}, true},
		{descriptor, Sense{Key: 6, ASC: 0x29}, true},
		{nil, Sense{}, false},
		{[]byte{0x70, 0, 2}, Sense{}, false},
		{[]byte{0x72, 6, 0x29, 0}, Sense{}, false},
		{[]byte{0x74, 0, 0, 0, 0, 0, 0, 0}, Sense{}, false},
	} {
		got, ok := ParseSense(tc.data)
		if got != tc.want || ok != tc.ok {
			t.Errorf("ParseSense(%x) = %+v,%v; want %+v,%v", tc.data, got, ok, tc.want, tc.ok)
		}
	}
}

func TestCompletionConsistency(t *testing.T) {
	clean := Completion{IoctlCompleted: true, Data: []byte{1, 2}}
	tests := []struct {
		name       string
		completion Completion
		requested  uint32
		read       bool
		want       bool
	}{
		{"clean", clean, 2, false, true},
		{"clean wrong length", clean, 3, false, false},
		{"clean inquiry short", Completion{IoctlCompleted: true, Residual: 1, Data: []byte{1}}, 2, false, true},
		{"short read suppressed", Completion{IoctlCompleted: true, Residual: 1}, 2, true, true},
		{"short read data", Completion{IoctlCompleted: true, Residual: 1, Data: []byte{1}}, 2, true, false},
		{"abnormal no data", Completion{IoctlCompleted: true, Status: 2, Residual: 2}, 2, false, true},
		{"abnormal data", Completion{IoctlCompleted: true, Status: 2, Data: []byte{1}}, 1, false, false},
		{"negative residual", Completion{IoctlCompleted: true, Residual: -1}, 1, false, false},
		{"large residual", Completion{IoctlCompleted: true, Residual: 2}, 1, false, false},
		{"large data", Completion{IoctlCompleted: true, Data: []byte{1, 2}}, 1, false, false},
		{"large sense", Completion{IoctlCompleted: true, Sense: make([]byte, MaxSenseData+1)}, 0, false, false},
		{"failed clean fields", Completion{}, 0, false, true},
		{"failed normalized errno", Completion{Failure: TransportFailureIOCTL, OSErrno: 5}, 0, false, true},
		{"failed unknown kind", Completion{Failure: maxTransportFailure + 1}, 0, false, false},
		{"failed duration", Completion{Failure: TransportFailureIOCTL, DurationMS: 1}, 0, false, false},
		{"failed dirty fields", Completion{Status: 2}, 0, false, false},
		{"completed failure kind", Completion{IoctlCompleted: true, Failure: TransportFailureIOCTL}, 0, false, false},
		{"completed errno", Completion{IoctlCompleted: true, OSErrno: 5}, 0, false, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.completion.Consistent(tc.requested, tc.read); got != tc.want {
				t.Fatalf("Consistent = %v, want %v", got, tc.want)
			}
		})
	}
	if !clean.Clean() {
		t.Fatal("clean completion not clean")
	}
	if (Completion{IoctlCompleted: true, Info: sgInfoOKMask}).Clean() {
		t.Fatal("SG_INFO_CHECK completion considered clean")
	}
}
