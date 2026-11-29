// Package control owns the short-lived authorization state used by the local
// HTTP control plane. It deliberately has no persistence layer: a restart
// revokes every session, lease, and WebSocket ticket.
package control

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

const (
	DriveID                = "drive0"
	idBytes                = 16
	secretBytes            = 32
	maxTakeoversPerSession = 64
	secureCookie           = "__Host-laserweb"
	devCookie              = "laserweb_dev"
)

var (
	ErrAuthentication = errors.New("authentication failed")
	ErrCSRF           = errors.New("csrf check failed")
	ErrPairing        = errors.New("pairing code invalid or already used")
	ErrGeneration     = errors.New("media generation changed")
	ErrDriveBusy      = errors.New("drive is already leased")
	ErrLease          = errors.New("lease not found or expired")
	ErrSocketBound    = errors.New("lease already has a socket")
	ErrTicket         = errors.New("ticket invalid, expired, or already used")
	ErrTakeover       = errors.New("takeover request invalid")
)

// Generation is an opaque media incarnation. Zero is never a readable medium.
type Generation [16]byte

func (g Generation) IsZero() bool { return g == Generation{} }

func (g Generation) String() string {
	return base64.RawURLEncoding.EncodeToString(g[:])
}

func ParseGeneration(value string) (Generation, error) {
	var generation Generation
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(raw) != len(generation) {
		return generation, fmt.Errorf("invalid generation")
	}
	copy(generation[:], raw)
	return generation, nil
}

type Options struct {
	PairCode            string
	Origin              string
	Generation          Generation
	AllowZeroGeneration bool
	Random              io.Reader
	Now                 func() time.Time
	PairTTL             time.Duration
	SessionTTL          time.Duration
	LeaseTTL            time.Duration
	TicketTTL           time.Duration
}

type Session struct {
	ID        string
	CSRF      string
	ExpiresAt time.Time
}

type Lease struct {
	ID         string
	SessionID  string
	Generation Generation
	ExpiresAt  time.Time
	SocketOpen bool
}

type Ticket struct {
	// Bytes is populated only in the value returned by MintTicket. Stored
	// authority retains a SHA-256 verifier and zeroes this field.
	Bytes      [secretBytes]byte
	LeaseID    string
	SessionID  string
	Origin     string
	Generation Generation
	ExpiresAt  time.Time
}

type takeoverKey struct {
	SessionID string
	RequestID string
}

type takeoverRecord struct {
	Generation Generation
	LeaseID    string
}

type Store struct {
	mu sync.Mutex

	pairHash [sha256.Size]byte
	// pairFolded hashes the upper-cased code, so a generated base32 code typed
	// in lower case on a laptop keyboard still matches.
	pairFolded [sha256.Size]byte
	pairUnused bool
	pairExpiry time.Time
	origin     string
	generation Generation
	allowZero  bool
	random     io.Reader
	now        func() time.Time
	sessionTTL time.Duration
	leaseTTL   time.Duration
	ticketTTL  time.Duration

	sessions    map[string]Session
	lease       *Lease
	tickets     map[string]Ticket
	inFlight    string
	closing     string
	closingDone chan struct{}
	takeovers   map[takeoverKey]takeoverRecord
}

func New(options Options) (*Store, error) {
	if options.PairCode == "" || options.Origin == "" || options.Random == nil {
		return nil, errors.New("pair code, origin, and random source are required")
	}
	if options.Generation.IsZero() && !options.AllowZeroGeneration {
		return nil, errors.New("zero initial generation requires explicit opt-in")
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.SessionTTL <= 0 {
		options.SessionTTL = 24 * time.Hour
	}
	if options.LeaseTTL <= 0 {
		options.LeaseTTL = 30 * time.Second
	}
	if options.TicketTTL <= 0 {
		options.TicketTTL = 10 * time.Second
	}
	if options.PairTTL <= 0 {
		options.PairTTL = 5 * time.Minute
	}
	now := options.Now()

	return &Store{
		pairHash:   sha256.Sum256([]byte(options.PairCode)),
		pairFolded: sha256.Sum256([]byte(strings.ToUpper(options.PairCode))),
		pairUnused: true,
		pairExpiry: now.Add(options.PairTTL),
		origin:     options.Origin,
		generation: options.Generation,
		allowZero:  options.AllowZeroGeneration,
		random:     options.Random,
		now:        options.Now,
		sessionTTL: options.SessionTTL,
		leaseTTL:   options.LeaseTTL,
		ticketTTL:  options.TicketTTL,
		sessions:   make(map[string]Session),
		tickets:    make(map[string]Ticket),
		takeovers:  make(map[takeoverKey]takeoverRecord),
	}, nil
}

func (s *Store) Pair(code string) (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	candidate := sha256.Sum256([]byte(code))
	folded := sha256.Sum256([]byte(strings.ToUpper(strings.TrimSpace(code))))
	match := subtle.ConstantTimeCompare(candidate[:], s.pairHash[:]) |
		subtle.ConstantTimeCompare(folded[:], s.pairFolded[:])
	if !s.pairUnused || !s.now().Before(s.pairExpiry) || match != 1 {
		return Session{}, ErrPairing
	}
	session, err := s.createSessionLocked()
	if err != nil {
		return Session{}, err
	}
	s.pairUnused = false
	return session, nil
}

// CreateSession creates the same random, memory-only browser credentials as
// code pairing. Its caller is responsible for enforcing the admission policy.
func (s *Store) CreateSession() (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.createSessionLocked()
}

func (s *Store) createSessionLocked() (Session, error) {
	now := s.now()
	s.pruneExpiredSessionsLocked(now)
	id, err := s.randomID(idBytes)
	if err != nil {
		return Session{}, err
	}
	csrf, err := s.randomID(secretBytes)
	if err != nil {
		return Session{}, err
	}
	session := Session{ID: id, CSRF: csrf, ExpiresAt: now.Add(s.sessionTTL)}
	s.sessions[id] = session
	return session, nil
}

func (s *Store) pruneExpiredSessionsLocked(now time.Time) {
	for sessionID, session := range s.sessions {
		if now.Before(session.ExpiresAt) {
			continue
		}
		delete(s.sessions, sessionID)
		s.dropTakeoversLocked(sessionID)
		if s.lease != nil && s.lease.SessionID == sessionID {
			s.dropLeaseLocked()
		}
	}
}

func (s *Store) Authenticate(sessionID string) (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.authenticateLocked(sessionID)
}

func (s *Store) Logout(sessionID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, sessionID)
	s.dropTakeoversLocked(sessionID)
	if s.lease != nil && s.lease.SessionID == sessionID {
		leaseID := s.lease.ID
		s.dropLeaseLocked()
		return leaseID
	}
	return ""
}

func (s *Store) Acquire(sessionID, csrf string, expected Generation) (Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.authenticateLocked(sessionID)
	if err != nil {
		return Lease{}, err
	}
	if !sameSecret(csrf, session.CSRF) {
		return Lease{}, ErrCSRF
	}
	if expected != s.generation {
		return Lease{}, ErrGeneration
	}
	if s.generation.IsZero() && !s.allowZero {
		return Lease{}, ErrGeneration
	}
	s.expireLeaseLocked()
	if s.lease != nil {
		if s.lease.SessionID != sessionID {
			return Lease{}, ErrDriveBusy
		}
		s.lease.ExpiresAt = s.now().Add(s.leaseTTL)
		return *s.lease, nil
	}
	if s.inFlight != "" || s.closing != "" {
		return Lease{}, ErrDriveBusy
	}
	id, err := s.randomID(idBytes)
	if err != nil {
		return Lease{}, err
	}
	s.lease = &Lease{
		ID:         id,
		SessionID:  sessionID,
		Generation: s.generation,
		ExpiresAt:  s.now().Add(s.leaseTTL),
	}
	return *s.lease, nil
}

// Takeover revokes the current client lease, if any, after authenticating an
// explicit request against the current media generation. Reusing requestID
// returns the original revocation target, so an HTTP retry cannot revoke a
// replacement lease. The returned ID is for the socket revoker only; callers
// must not expose it to the new client. A physical execution reservation
// deliberately survives until EndExecution.
func (s *Store) Takeover(sessionID, csrf string, expected Generation, requestID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.authenticateLocked(sessionID)
	if err != nil {
		return "", err
	}
	if !sameSecret(csrf, session.CSRF) {
		return "", ErrCSRF
	}
	if requestID == "" {
		return "", ErrTakeover
	}
	key := takeoverKey{SessionID: sessionID, RequestID: requestID}
	if previous, ok := s.takeovers[key]; ok {
		if previous.Generation != expected {
			return "", ErrGeneration
		}
		// A valid replay returns the exact original result even if physical-drive
		// teardown has since invalidated the current generation. This lookup must
		// precede current-generation validation: retrying a request whose response
		// was lost must not turn it into a new takeover or target a replacement.
		return previous.LeaseID, nil
	}
	if expected != s.generation || (s.generation.IsZero() && !s.allowZero) {
		return "", ErrGeneration
	}
	takeoverCount := 0
	for existing := range s.takeovers {
		if existing.SessionID == sessionID {
			takeoverCount++
		}
	}
	if takeoverCount >= maxTakeoversPerSession {
		return "", ErrTakeover
	}
	s.expireLeaseLocked()
	leaseID := s.closing
	if s.lease == nil {
		s.takeovers[key] = takeoverRecord{Generation: expected, LeaseID: leaseID}
		return leaseID, nil
	}
	leaseID = s.lease.ID
	s.dropLeaseLocked()
	s.takeovers[key] = takeoverRecord{Generation: expected, LeaseID: leaseID}
	return leaseID, nil
}

func (s *Store) MintTicket(sessionID, csrf, leaseID string) (Ticket, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.authenticateLocked(sessionID)
	if err != nil {
		return Ticket{}, err
	}
	if !sameSecret(csrf, session.CSRF) {
		return Ticket{}, ErrCSRF
	}
	lease, err := s.ownedLeaseLocked(sessionID, leaseID)
	if err != nil {
		return Ticket{}, err
	}
	for key, existing := range s.tickets {
		if !s.now().Before(existing.ExpiresAt) {
			delete(s.tickets, key)
		}
	}
	var raw [secretBytes]byte
	if _, err := io.ReadFull(s.random, raw[:]); err != nil {
		return Ticket{}, fmt.Errorf("create ticket: %w", err)
	}
	ticket := Ticket{
		Bytes:      raw,
		LeaseID:    lease.ID,
		SessionID:  sessionID,
		Origin:     s.origin,
		Generation: lease.Generation,
		ExpiresAt:  s.now().Add(s.ticketTTL),
	}
	// Keep only a verifier in server-side authority state. The raw bearer is
	// returned once to the caller and need not be retained in the ticket map.
	stored := ticket
	stored.Bytes = [secretBytes]byte{}
	s.tickets[storedTicketKey(raw[:])] = stored
	return ticket, nil
}

// ConsumeTicket atomically makes a ticket unusable and binds its lease to one
// socket. A failed attempt never reveals which ticket property was wrong.
func (s *Store) ConsumeTicket(raw []byte, sessionID, origin string) (Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(raw) != secretBytes {
		return Lease{}, ErrTicket
	}
	key := storedTicketKey(raw)
	ticket, ok := s.tickets[key]
	delete(s.tickets, key)
	if !ok || ticket.SessionID != sessionID || ticket.Origin != origin || !s.now().Before(ticket.ExpiresAt) {
		return Lease{}, ErrTicket
	}
	if _, err := s.authenticateLocked(sessionID); err != nil {
		return Lease{}, ErrTicket
	}
	lease, err := s.ownedLeaseLocked(sessionID, ticket.LeaseID)
	if err != nil || lease.Generation != ticket.Generation {
		return Lease{}, ErrTicket
	}
	if lease.SocketOpen {
		return Lease{}, ErrSocketBound
	}
	lease.SocketOpen = true
	lease.ExpiresAt = s.now().Add(s.leaseTTL)
	return *lease, nil
}

func (s *Store) Renew(sessionID, csrf, leaseID string) (Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.authenticateLocked(sessionID)
	if err != nil {
		return Lease{}, err
	}
	if !sameSecret(csrf, session.CSRF) {
		return Lease{}, ErrCSRF
	}
	lease, err := s.ownedLeaseLocked(sessionID, leaseID)
	if err != nil {
		return Lease{}, err
	}
	lease.ExpiresAt = s.now().Add(s.leaseTTL)
	return *lease, nil
}

func (s *Store) Release(sessionID, csrf, leaseID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := s.authenticateLocked(sessionID)
	if err != nil {
		return err
	}
	if !sameSecret(csrf, session.CSRF) {
		return ErrCSRF
	}
	s.expireLeaseLocked()
	if s.lease == nil {
		return nil
	}
	if s.lease.ID != leaseID || s.lease.SessionID != sessionID {
		return ErrLease
	}
	s.dropLeaseLocked()
	return nil
}

func (s *Store) Unbind(leaseID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing == leaseID {
		s.closing = ""
		done := s.closingDone
		s.closingDone = nil
		if done != nil {
			close(done)
		}
	}
	if s.lease != nil && s.lease.ID == leaseID {
		s.lease.SocketOpen = false
		s.lease.ExpiresAt = s.now().Add(s.ticketTTL)
	}
}

// WaitForSocketTeardown waits for the exact revoked bound socket reservation
// to reach its final Unbind. It complements transport's per-handler wait across
// the small ConsumeTicket-to-transport-bind window, where Store already knows a
// socket is bound but the transport cannot yet find it by lease ID.
func (s *Store) WaitForSocketTeardown(ctx context.Context, leaseID string) error {
	if ctx == nil {
		return errors.New("socket teardown wait requires a context")
	}
	s.mu.Lock()
	if leaseID == "" || s.closing != leaseID {
		s.mu.Unlock()
		return nil
	}
	done := s.closingDone
	s.mu.Unlock()
	if done == nil {
		return errors.New("socket teardown reservation lacks a completion signal")
	}
	select {
	case <-done:
		return nil
	default:
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		select {
		case <-done:
			return nil
		default:
			return ctx.Err()
		}
	}
}

// ValidateSocket confirms that the currently bound socket still owns an
// unexpired lease and renews it after activity. It lets an HTTP release/logout
// revoke command admission immediately.
func (s *Store) ValidateSocket(leaseID, sessionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	lease, err := s.socketLeaseLocked(leaseID, sessionID)
	if err != nil {
		return ErrLease
	}
	lease.ExpiresAt = s.now().Add(s.leaseTTL)
	return nil
}

// EstablishGeneration replaces an explicitly allowed zero generation after a
// bound user socket has caused the broker to create a nonzero candidate. No
// other transition is accepted, and unused tickets derived from zero are
// revoked so only the already-consumed socket receives the new authority.
func (s *Store) EstablishGeneration(leaseID, sessionID string, generation Generation) (Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.allowZero || generation.IsZero() || !s.generation.IsZero() || s.inFlight != "" {
		return Lease{}, ErrGeneration
	}
	lease, err := s.socketLeaseLocked(leaseID, sessionID)
	if err != nil || !lease.Generation.IsZero() {
		return Lease{}, ErrLease
	}
	s.generation = generation
	lease.Generation = generation
	for key, ticket := range s.tickets {
		if ticket.LeaseID == leaseID {
			delete(s.tickets, key)
		}
	}
	return *lease, nil
}

// BeginExecution reserves the physical executor independently of renewable
// client authority. If the lease is revoked or expires while a blocking ioctl
// is in flight, a replacement lease remains unavailable until EndExecution.
func (s *Store) BeginExecution(leaseID, sessionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	lease, err := s.socketLeaseLocked(leaseID, sessionID)
	if err != nil || s.inFlight != "" {
		return ErrLease
	}
	lease.ExpiresAt = s.now().Add(s.leaseTTL)
	s.inFlight = leaseID
	return nil
}

// EndExecution releases only the matching physical-executor reservation. It
// never recreates client authority that expired or was explicitly revoked.
func (s *Store) EndExecution(leaseID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inFlight == leaseID {
		s.inFlight = ""
	}
}

// SocketExpiry returns the current bound lease deadline without renewing it.
// Transport uses it to close an otherwise silent or half-open socket.
func (s *Store) SocketExpiry(leaseID, sessionID string) (time.Time, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	lease, err := s.socketLeaseLocked(leaseID, sessionID)
	if err != nil {
		return time.Time{}, ErrLease
	}
	return lease.ExpiresAt, nil
}

func (s *Store) socketLeaseLocked(leaseID, sessionID string) (*Lease, error) {
	if _, err := s.authenticateLocked(sessionID); err != nil {
		return nil, ErrLease
	}
	s.expireLeaseLocked()
	if s.lease == nil || s.lease.ID != leaseID || s.lease.SessionID != sessionID || !s.lease.SocketOpen {
		return nil, ErrLease
	}
	return s.lease, nil
}

func (s *Store) Generation() Generation {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.generation
}

// InvalidateGeneration atomically removes the named generation and all
// authority derived from it. A late result for an older generation is a no-op.
func (s *Store) InvalidateGeneration(expected Generation) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if expected.IsZero() || s.generation != expected {
		return
	}
	s.generation = Generation{}
	s.dropLeaseLocked()
}

func SessionCookieName(devHTTP bool) string {
	if devHTTP {
		return devCookie
	}
	return secureCookie
}

func (s *Store) authenticateLocked(sessionID string) (Session, error) {
	session, ok := s.sessions[sessionID]
	if !ok || !s.now().Before(session.ExpiresAt) {
		delete(s.sessions, sessionID)
		s.dropTakeoversLocked(sessionID)
		if s.lease != nil && s.lease.SessionID == sessionID {
			s.dropLeaseLocked()
		}
		return Session{}, ErrAuthentication
	}
	return session, nil
}

func (s *Store) dropTakeoversLocked(sessionID string) {
	for key := range s.takeovers {
		if key.SessionID == sessionID {
			delete(s.takeovers, key)
		}
	}
}

func (s *Store) ownedLeaseLocked(sessionID, leaseID string) (*Lease, error) {
	s.expireLeaseLocked()
	if s.lease == nil || s.lease.ID != leaseID || s.lease.SessionID != sessionID {
		return nil, ErrLease
	}
	return s.lease, nil
}

func (s *Store) expireLeaseLocked() {
	if s.lease != nil && !s.now().Before(s.lease.ExpiresAt) {
		s.dropLeaseLocked()
	}
}

func (s *Store) dropLeaseLocked() {
	if s.lease == nil {
		return
	}
	if s.lease.SocketOpen {
		// A revoked bound socket retains no command authority, but its handler may
		// still own a synchronous physical command or broker lease. Final Unbind
		// clears this exact reservation only after all handler defers complete.
		if s.closing == "" {
			s.closing = s.lease.ID
			s.closingDone = make(chan struct{})
		}
	}
	for key, ticket := range s.tickets {
		if ticket.LeaseID == s.lease.ID {
			delete(s.tickets, key)
		}
	}
	s.lease = nil
	// inFlight and closing are deliberately independent: revoking client
	// authority cannot make a still-running physical command or handler teardown
	// disappear, nor admit a replacement before either has completed.
}

func (s *Store) randomID(size int) (string, error) {
	raw := make([]byte, size)
	if _, err := io.ReadFull(s.random, raw); err != nil {
		return "", fmt.Errorf("create random identifier: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func sameSecret(left, right string) bool {
	return len(left) == len(right) && subtle.ConstantTimeCompare([]byte(left), []byte(right)) == 1
}

func storedTicketKey(raw []byte) string {
	digest := sha256.Sum256(raw)
	return string(digest[:])
}
