package scsi

import (
	"encoding/binary"
	"errors"
	"fmt"
)

// Generation is an opaque media-observation epoch. Zero never authorizes READ.
type Generation [16]byte

func (g Generation) IsZero() bool { return g == Generation{} }

type State uint8

const (
	StateAbsent State = iota
	StateEmptyOrUnknown
	StateCandidate
	StateDeviceConfirmed
	StateReady
)

func (s State) String() string {
	switch s {
	case StateAbsent:
		return "absent"
	case StateEmptyOrUnknown:
		return "empty_or_unknown"
	case StateCandidate:
		return "candidate"
	case StateDeviceConfirmed:
		return "device_confirmed"
	case StateReady:
		return "ready"
	default:
		return fmt.Sprintf("state_%d", s)
	}
}

var (
	ErrInvalidGeneration = errors.New("scsi: generation must be nonzero")
	ErrInvalidState      = errors.New("scsi: invalid state transition")
	ErrInvalidMaxDataIn  = errors.New("scsi: max data-in must be between 2048 and 524288 bytes")
)

// Machine owns the state needed by the stateful command validator. It is not
// internally synchronized; the broker's one executor must serialize it.
type Machine struct {
	state         State
	generation    Generation
	maxDataIn     uint32
	turReady      bool
	capacityKnown bool
	lastLBA       uint32
}

// NewMachine constructs a configured, present drive whose media is unknown.
func NewMachine(maxDataIn uint32) (*Machine, error) {
	if maxDataIn < LogicalBlockSize || maxDataIn > MaxDataIn {
		return nil, ErrInvalidMaxDataIn
	}
	return &Machine{state: StateEmptyOrUnknown, maxDataIn: maxDataIn}, nil
}

func (m *Machine) State() State             { return m.state }
func (m *Machine) Generation() Generation   { return m.generation }
func (m *Machine) MaxDataIn() uint32        { return m.maxDataIn }
func (m *Machine) Capacity() (uint32, bool) { return m.lastLBA, m.capacityKnown }
func (m *Machine) TURReady() bool           { return m.turReady }
func (m *Machine) stateAllows(k CommandKind) bool {
	switch m.state {
	case StateCandidate:
		return k == CommandInquiry
	case StateDeviceConfirmed:
		return k != CommandRead10 && k != CommandReadDVDStructureCopyright
	case StateReady:
		return true
	default:
		return false
	}
}

// BeginCandidate creates probe-only authority for an observed present drive.
func (m *Machine) BeginCandidate(g Generation) error {
	if g.IsZero() {
		return ErrInvalidGeneration
	}
	if m.state != StateEmptyOrUnknown {
		return ErrInvalidState
	}
	m.clearMediaState(StateCandidate)
	m.generation = g
	return nil
}

// MarkAbsent invalidates all media state and records that the configured node
// is not present.
func (m *Machine) MarkAbsent() { m.clearMediaState(StateAbsent) }

// MarkPresent records node presence without creating media authority.
func (m *Machine) MarkPresent() {
	if m.state == StateAbsent {
		m.clearMediaState(StateEmptyOrUnknown)
	}
}

// Invalidate drops all authority while retaining configured-node presence.
func (m *Machine) Invalidate() {
	if m.state != StateAbsent {
		m.clearMediaState(StateEmptyOrUnknown)
	}
}

func (m *Machine) clearMediaState(next State) {
	m.state = next
	m.generation = Generation{}
	m.turReady = false
	m.capacityKnown = false
	m.lastLBA = 0
}

// Completion contains normalized adapter output. Data is the safe data prefix:
// abnormal completions carry no data, and a READ(10) carries data only when its
// residual is zero.
type TransportFailure uint8

const (
	TransportFailureNone TransportFailure = iota
	TransportFailureIOCTL
	TransportFailureInterruptedAmbiguous
	TransportFailureDeviceRemoved
	TransportFailureResultInconsistent
	maxTransportFailure = TransportFailureResultInconsistent
)

type Completion struct {
	IoctlCompleted bool
	Failure        TransportFailure
	OSErrno        uint32
	Status         uint8
	MaskedStatus   uint8
	MessageStatus  uint8
	HostStatus     uint16
	DriverStatus   uint16
	Info           uint32
	Residual       int32
	DurationMS     uint32
	Sense          []byte
	Data           []byte
}

const sgInfoOKMask uint32 = 0x1

const driverSense uint16 = 0x08

// Consistent checks the v1 completion invariants relevant to policy/state.
func (c Completion) Consistent(requested uint32, read10 bool) bool {
	if !c.IoctlCompleted {
		return c.Failure <= maxTransportFailure && c.Status == 0 && c.MaskedStatus == 0 && c.MessageStatus == 0 &&
			c.HostStatus == 0 && c.DriverStatus == 0 && c.Info == 0 &&
			c.Residual == 0 && c.DurationMS == 0 && len(c.Sense) == 0 && len(c.Data) == 0
	}
	if c.Failure != TransportFailureNone || c.OSErrno != 0 || len(c.Sense) > MaxSenseData ||
		c.Residual < 0 || uint32(c.Residual) > requested || uint32(len(c.Data)) > requested {
		return false
	}
	if !c.Clean() {
		return len(c.Data) == 0
	}
	want := requested - uint32(c.Residual)
	if read10 && c.Residual != 0 {
		return len(c.Data) == 0
	}
	return uint32(len(c.Data)) == want
}

// Clean reports a successful SCSI/host/driver completion. Residual and data
// length are checked separately because inquiry-style commands may be short.
func (c Completion) Clean() bool {
	return c.IoctlCompleted && c.Failure == TransportFailureNone && c.OSErrno == 0 &&
		c.Status == 0 && c.MaskedStatus == 0 &&
		c.MessageStatus == 0 && c.HostStatus == 0 && c.DriverStatus == 0 &&
		c.Info&sgInfoOKMask == 0
}

// continuityUncertain classifies completion metadata only far enough to decide
// whether the current media generation can remain authoritative. A normal
// CHECK CONDITION with reviewed sense (for example a medium read error) may be
// retried by the browser. Transport/driver anomalies, malformed autosense, and
// unreviewed sense keys fail closed because they can conceal a reset or swap.
func continuityUncertain(c Completion) bool {
	if c.Clean() {
		return len(c.Sense) != 0
	}
	if c.Status != 0x02 || c.MaskedStatus != 0x01 || c.MessageStatus != 0 ||
		c.HostStatus != 0 || (c.DriverStatus != 0 && c.DriverStatus != driverSense) ||
		c.Info&sgInfoOKMask == 0 {
		return true
	}
	sense, ok := ParseSense(c.Sense)
	if !ok {
		return true
	}
	switch sense.Key {
	case 0x01, // recovered error
		0x02, // not ready (no-medium is handled below)
		0x03, // medium error
		0x05, // illegal request
		0x07, // data protect
		0x0b: // aborted command
		return sense.Key == 0x02 && sense.ASC == 0x3a
	default:
		return true
	}
}

type Transition uint8

const (
	TransitionNone Transition = iota
	TransitionDeviceConfirmed
	TransitionReady
	TransitionInvalidated
)

// Observe applies one admitted command's completion to generation state. A
// late completion from an invalidated generation cannot affect a new one.
func (m *Machine) Observe(cmd Command, c Completion) Transition {
	if cmd.generation.IsZero() || cmd.generation != m.generation {
		return TransitionNone
	}
	if !c.IoctlCompleted || !c.Consistent(cmd.TransferLength, cmd.Kind == CommandRead10) {
		m.Invalidate()
		return TransitionInvalidated
	}
	if continuityUncertain(c) {
		m.Invalidate()
		return TransitionInvalidated
	}

	switch cmd.Kind {
	case CommandInquiry:
		if !c.Clean() || c.Residual != 0 || len(c.Data) != 36 {
			return TransitionNone
		}
		peripheralQualifier := c.Data[0] >> 5
		peripheralDeviceType := c.Data[0] & 0x1f
		if peripheralQualifier != 0 || peripheralDeviceType != 5 {
			m.Invalidate()
			return TransitionInvalidated
		}
		if m.state == StateCandidate {
			m.state = StateDeviceConfirmed
			return TransitionDeviceConfirmed
		}
		return TransitionNone

	case CommandTestUnitReady:
		if m.state < StateDeviceConfirmed || !c.Clean() || c.Residual != 0 || len(c.Data) != 0 {
			return TransitionNone
		}
		m.turReady = true
		return m.promoteReady()

	case CommandReadCapacity10:
		if m.state < StateDeviceConfirmed || !c.Clean() || c.Residual != 0 || len(c.Data) != 8 {
			return TransitionNone
		}
		lastLBA := binary.BigEndian.Uint32(c.Data[:4])
		blockSize := binary.BigEndian.Uint32(c.Data[4:8])
		if lastLBA == ^uint32(0) || blockSize != LogicalBlockSize {
			m.Invalidate()
			return TransitionInvalidated
		}
		if m.state == StateReady && (!m.capacityKnown || m.lastLBA != lastLBA) {
			m.Invalidate()
			return TransitionInvalidated
		}
		m.lastLBA = lastLBA
		m.capacityKnown = true
		return m.promoteReady()

	case CommandGetEventStatus:
		if !c.Clean() {
			return TransitionNone
		}
		if !validNoChangeGESN(c.Data) {
			m.Invalidate()
			return TransitionInvalidated
		}
	}
	return TransitionNone
}

func (m *Machine) promoteReady() Transition {
	if m.state == StateDeviceConfirmed && m.turReady && m.capacityKnown {
		m.state = StateReady
		return TransitionReady
	}
	return TransitionNone
}

// validNoChangeGESN accepts the fixed eight-byte Media-class reply only when it
// reports no event and a present, closed medium. All ambiguity fails closed.
func validNoChangeGESN(data []byte) bool {
	if len(data) != 8 || binary.BigEndian.Uint16(data[:2]) != 6 {
		return false
	}
	if data[2] != 0x04 || data[3]&0x81 != 0 || data[3]&0x10 == 0 {
		return false
	}
	if data[4]&0xf0 != 0 || data[4]&0x0f != 0 { // any Media event is continuity-significant
		return false
	}
	const (
		doorOpen     = 0x01
		mediaPresent = 0x02
	)
	return data[5]&0xfc == 0 && data[5]&doorOpen == 0 && data[5]&mediaPresent != 0 &&
		data[6] == 0 && data[7] == 0
}

// Sense is the fixed/descriptor header subset used for generation invalidation.
type Sense struct {
	Key  uint8
	ASC  uint8
	ASCQ uint8
}

// ParseSense parses only bounded fixed (70h/71h) and descriptor (72h/73h)
// headers. It never interprets command payload data.
func ParseSense(data []byte) (Sense, bool) {
	if len(data) == 0 {
		return Sense{}, false
	}
	switch data[0] & 0x7f {
	case 0x70, 0x71:
		if len(data) < 14 || len(data) < 8+int(data[7]) || data[7] < 6 {
			return Sense{}, false
		}
		return Sense{Key: data[2] & 0x0f, ASC: data[12], ASCQ: data[13]}, true
	case 0x72, 0x73:
		if len(data) < 8 || len(data) < 8+int(data[7]) {
			return Sense{}, false
		}
		return Sense{Key: data[1] & 0x0f, ASC: data[2], ASCQ: data[3]}, true
	default:
		return Sense{}, false
	}
}
