// Package protocol implements the LASERWEB v1 binary wire format.
//
// It deliberately validates only framing and message-local invariants. Stateful
// rules such as monotonically increasing message IDs, matching session epochs,
// advertised per-session limits, and valid event/reason pairings belong to the
// connection state machine.
package protocol

import "errors"

const (
	Magic            = "LSW1"
	HeaderSize       = 48
	HelloBodySize    = 32
	ReadyBodySize    = 32
	ExecBodySize     = 40
	CancelBodySize   = 16
	ResultPrefixSize = 56
	EventBodySize    = 24

	MaxCDBLength      = 16
	MaxSenseLength    = 252
	MaxDataInBytes    = 512 * 1024
	MaxResultBodySize = ResultPrefixSize + MaxSenseLength + MaxDataInBytes
	MaxFrameSize      = HeaderSize + MaxResultBodySize

	MinTimeoutMS        = 7_000
	MaxReadTimeoutMS    = 60_000
	MaxControlTimeoutMS = 120_000
)

// ErrInvalidFrame is returned for any malformed or non-canonical v1 frame.
var ErrInvalidFrame = errors.New("protocol: invalid frame")

type MessageType uint8

const (
	TypeHello  MessageType = 0x01
	TypeExec   MessageType = 0x02
	TypeCancel MessageType = 0x03
	TypeReady  MessageType = 0x81
	TypeResult MessageType = 0x82
	TypeEvent  MessageType = 0x83
)

func (t MessageType) String() string {
	switch t {
	case TypeHello:
		return "HELLO"
	case TypeExec:
		return "EXEC"
	case TypeCancel:
		return "CANCEL"
	case TypeReady:
		return "READY"
	case TypeResult:
		return "RESULT"
	case TypeEvent:
		return "EVENT"
	default:
		return "UNKNOWN"
	}
}

type Generation [16]byte

func (g Generation) IsZero() bool { return g == Generation{} }

type Header struct {
	MessageID       uint64
	SessionEpoch    uint64
	MediaGeneration Generation
}

// Body is sealed so every accepted concrete body has protocol-owned validation.
type Body interface{ protocolBody() }

type Frame struct {
	Header Header
	Body   Body
}

func (f Frame) Type() MessageType {
	switch f.Body.(type) {
	case *Hello:
		return TypeHello
	case *Ready:
		return TypeReady
	case *Exec:
		return TypeExec
	case *Cancel:
		return TypeCancel
	case *Result:
		return TypeResult
	case *Event:
		return TypeEvent
	default:
		return 0
	}
}

type Hello struct {
	Ticket [32]byte
}

func (*Hello) protocolBody() {}

type PolicyProfile uint16

const (
	ProfilePlaybackReadOnly PolicyProfile = 1
	ProfileHomeControl      PolicyProfile = 2
)

type FeatureFlags uint16

const (
	FeatureTrayControl FeatureFlags = 1 << 0
	knownFeatureFlags               = FeatureTrayControl
)

type Ready struct {
	MaxCDBLength      uint8
	MaxSenseLength    uint8
	MaxOutstanding    uint16
	MaxDataInBytes    uint32
	MaxAggregateBytes uint32
	MinTimeoutMS      uint32
	MaxTimeoutMS      uint32
	PolicyProfile     PolicyProfile
	FeatureFlags      FeatureFlags
	PolicyRevision    uint64
}

func (*Ready) protocolBody() {}

type DataDirection uint8

const (
	DirectionNone       DataDirection = 0
	DirectionFromDevice DataDirection = 1
)

type Exec struct {
	Direction       DataDirection
	TimeoutMS       uint32
	TransferLength  uint32
	ClientReadEpoch uint64
	CDB             []byte
}

func (*Exec) protocolBody() {}

type Cancel struct {
	TargetMessageID uint64
	ClientReadEpoch uint64
}

func (*Cancel) protocolBody() {}

type Outcome uint8

const (
	OutcomeIOCTLCompleted        Outcome = 0
	OutcomePolicyRejected        Outcome = 1
	OutcomeCancelledBeforeSubmit Outcome = 2
	OutcomeStaleGeneration       Outcome = 3
	OutcomeTransportFailed       Outcome = 4
	OutcomeInternalFailed        Outcome = 5
)

type PolicyCode uint16

const (
	PolicyNone PolicyCode = iota
	PolicyInvalidCDBLength
	PolicyOpcodeDenied
	PolicyServiceActionDenied
	PolicyFieldDenied
	PolicyDirectionMismatch
	PolicyTransferLengthMismatch
	PolicyLBAOutOfRange
	PolicyTimeoutOutOfRange
	PolicyReservedNonzero
	PolicyTrayConfirmationRequired
	PolicyControlProfileDisabled
	PolicyStatePreconditionFailed
	PolicyTransferTooLarge
	PolicyRateLimited
	maxPolicyCode = PolicyRateLimited
)

type TransportCode uint16

const (
	TransportNone TransportCode = iota
	TransportOpenFailed
	TransportIOCTLFailed
	TransportInterruptedAmbiguous
	TransportDeviceRemoved
	TransportResultInconsistent
	TransportDeviceReset
	TransportTimeoutOrDeadline
	TransportImpossibleResidual
	TransportBrokerProtocolError
	TransportBrokerRestarted
	TransportWriteFailed
	maxTransportCode = TransportWriteFailed
)

type Result struct {
	Outcome                 Outcome
	SCSIStatus              uint8
	MaskedStatus            uint8
	MessageStatus           uint8
	HostStatus              uint16
	DriverStatus            uint16
	PolicyCode              PolicyCode
	Residual                int32
	DurationMS              uint32
	SGInfo                  uint32
	RequestedTransferLength uint32
	ClientReadEpoch         uint64
	TransportCode           TransportCode
	OSErrno                 uint32
	SGTimeoutMS             uint32
	Sense                   []byte
	Data                    []byte
}

func (*Result) protocolBody() {}

type EventCode uint16

const (
	EventMediaChanged EventCode = iota + 1
	EventDriveRemoved
	EventLeaseExpiring
	EventLeaseRevoked
	EventServerShutdown
	EventDriveUnresponsive
	maxEventCode = EventDriveUnresponsive
)

type EventReason uint16

const (
	ReasonUnspecified EventReason = iota
	ReasonUdevOrPresenceChange
	ReasonUnitAttention
	ReasonBrowserTrayCommand
	ReasonDeviceReset
	ReasonStateUncertain
	ReasonLeaseTimeout
	ReasonOwnerTakeover
	ReasonAdminRevoke
	ReasonHardDeadline
	ReasonIOCTLInterrupted
	ReasonBrokerRestart
	ReasonServiceStop
	maxEventReason = ReasonServiceStop
)

type Event struct {
	Code           EventCode
	Reason         EventReason
	ObservedUnixMS uint64
}

func (*Event) protocolBody() {}

const (
	CloseUnsupportedProtocol = 4001
	CloseAuthentication      = 4002
	CloseLeaseLoss           = 4003
	CloseGenerationChange    = 4004
	ClosePolicyChange        = 4005
	CloseProtocolViolation   = 4006
	CloseResourceLimit       = 4007
	CloseBrokerFault         = 4008
	CloseServerShutdown      = 4009
)
