package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

const testOrigin = "https://laserweb.test"

var errEntropy = errors.New("entropy unavailable")

type fakeClock struct {
	now time.Time
}

func (c *fakeClock) Now() time.Time { return c.now }

func (c *fakeClock) Advance(d time.Duration) { c.now = c.now.Add(d) }

type deterministicReader struct {
	next byte
}

func (r *deterministicReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = r.next
		r.next++
	}
	return len(p), nil
}

type errorReader struct{}

func (errorReader) Read([]byte) (int, error) { return 0, errEntropy }

func testGeneration(seed byte) Generation {
	var generation Generation
	for i := range generation {
		generation[i] = seed + byte(i)
	}
	return generation
}

func newTestStore(t *testing.T, configure func(*Options)) (*Store, *fakeClock) {
	t.Helper()
	clock := &fakeClock{now: time.Date(2026, time.September, 4, 12, 0, 0, 0, time.UTC)}
	options := Options{
		PairCode:   "correct horse battery staple",
		Origin:     testOrigin,
		Generation: testGeneration(1),
		Random:     &deterministicReader{next: 1},
		Now:        clock.Now,
		SessionTTL: time.Hour,
		LeaseTTL:   time.Minute,
		TicketTTL:  10 * time.Second,
	}
	if configure != nil {
		configure(&options)
	}
	store, err := New(options)
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	return store, clock
}

func pairTestSession(t *testing.T, store *Store) Session {
	t.Helper()
	session, err := store.Pair("correct horse battery staple")
	if err != nil {
		t.Fatalf("Pair() error = %v", err)
	}
	return session
}

func acquireTestLease(t *testing.T, store *Store, session Session) Lease {
	t.Helper()
	lease, err := store.Acquire(session.ID, session.CSRF, store.Generation())
	if err != nil {
		t.Fatalf("Acquire() error = %v", err)
	}
	return lease
}

func addTestSession(store *Store, id, csrf string, expiresAt time.Time) Session {
	session := Session{ID: id, CSRF: csrf, ExpiresAt: expiresAt}
	store.sessions[id] = session
	return session
}

func ticketBytes(ticket Ticket) []byte {
	return append([]byte(nil), ticket.Bytes[:]...)
}

func wrongSameLength(value string) string {
	if value == "" {
		return "x"
	}
	first := byte('x')
	if value[0] == first {
		first = 'y'
	}
	return string(first) + value[1:]
}

func TestGenerationEncoding(t *testing.T) {
	if !(Generation{}).IsZero() {
		t.Fatal("zero generation reported as nonzero")
	}
	generation := testGeneration(0)
	if generation.IsZero() {
		t.Fatal("nonzero generation reported as zero")
	}

	encoded := generation.String()
	want := base64.RawURLEncoding.EncodeToString(generation[:])
	if encoded != want {
		t.Fatalf("String() = %q, want %q", encoded, want)
	}
	parsed, err := ParseGeneration(encoded)
	if err != nil {
		t.Fatalf("ParseGeneration(%q) error = %v", encoded, err)
	}
	if parsed != generation {
		t.Fatalf("ParseGeneration(%q) = %v, want %v", encoded, parsed, generation)
	}

	for _, value := range []string{
		"not+base64",
		base64.RawURLEncoding.EncodeToString(make([]byte, len(generation)-1)),
		base64.RawURLEncoding.EncodeToString(make([]byte, len(generation)+1)),
		"",
	} {
		t.Run(value, func(t *testing.T) {
			if got, err := ParseGeneration(value); err == nil || !got.IsZero() {
				t.Fatalf("ParseGeneration(%q) = (%v, %v), want zero and error", value, got, err)
			}
		})
	}
}

func TestNewValidationAndDefaults(t *testing.T) {
	valid := Options{
		PairCode:   "pair",
		Origin:     testOrigin,
		Generation: testGeneration(1),
		Random:     &deterministicReader{},
	}
	tests := []struct {
		name    string
		options Options
	}{
		{name: "missing pair code", options: func() Options { o := valid; o.PairCode = ""; return o }()},
		{name: "missing origin", options: func() Options { o := valid; o.Origin = ""; return o }()},
		{name: "missing random source", options: func() Options { o := valid; o.Random = nil; return o }()},
		{name: "zero generation", options: func() Options { o := valid; o.Generation = Generation{}; return o }()},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if store, err := New(test.options); err == nil || store != nil {
				t.Fatalf("New() = (%v, %v), want nil and error", store, err)
			}
		})
	}

	store, err := New(valid)
	if err != nil {
		t.Fatalf("New(valid) error = %v", err)
	}
	if store.now == nil {
		t.Fatal("New() did not install a default clock")
	}
	if store.sessionTTL != 24*time.Hour || store.leaseTTL != 30*time.Second || store.ticketTTL != 10*time.Second {
		t.Fatalf("default TTLs = (%v, %v, %v)", store.sessionTTL, store.leaseTTL, store.ticketTTL)
	}
	if got := store.Generation(); got != valid.Generation {
		t.Fatalf("Generation() = %v, want %v", got, valid.Generation)
	}
	if !store.pairUnused || len(store.sessions) != 0 || len(store.tickets) != 0 ||
		len(store.takeovers) != 0 || store.lease != nil || store.inFlight != "" || store.closing != "" {
		t.Fatal("New() did not initialize an empty store")
	}

	clock := &fakeClock{now: time.Date(2026, time.September, 4, 13, 0, 0, 0, time.UTC)}
	valid.Now = clock.Now
	store, err = New(valid)
	if err != nil {
		t.Fatalf("New(valid with clock) error = %v", err)
	}
	if store.pairExpiry != clock.now.Add(5*time.Minute) {
		t.Fatalf("default pairing expiry = %v, want %v", store.pairExpiry, clock.now.Add(5*time.Minute))
	}
	zero := valid
	zero.Generation = Generation{}
	zero.AllowZeroGeneration = true
	if store, err := New(zero); err != nil || !store.Generation().IsZero() {
		t.Fatalf("New(explicit zero generation) = %v, %v", store, err)
	}
}

func TestEstablishGenerationForBoundZeroLease(t *testing.T) {
	store, _ := newTestStore(t, func(options *Options) {
		options.Generation = Generation{}
		options.AllowZeroGeneration = true
	})
	session := pairTestSession(t, store)
	lease, err := store.Acquire(session.ID, session.CSRF, Generation{})
	if err != nil || !lease.Generation.IsZero() {
		t.Fatalf("Acquire(zero) = %+v, %v", lease, err)
	}
	consumed, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	unused, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(consumed), session.ID, testOrigin); err != nil {
		t.Fatal(err)
	}
	generation := testGeneration(33)
	established, err := store.EstablishGeneration(lease.ID, session.ID, generation)
	if err != nil || established.Generation != generation || store.Generation() != generation {
		t.Fatalf("EstablishGeneration = %+v, %v; store=%x", established, err, store.Generation())
	}
	if _, ok := store.tickets[storedTicketKey(unused.Bytes[:])]; ok {
		t.Fatal("zero-generation ticket survived establishment")
	}
	if _, err := store.EstablishGeneration(lease.ID, session.ID, testGeneration(34)); !errors.Is(err, ErrGeneration) {
		t.Fatalf("second EstablishGeneration = %v, want ErrGeneration", err)
	}
}

func TestEstablishGenerationRejectsUnboundOrInvalidTransitions(t *testing.T) {
	store, _ := newTestStore(t, func(options *Options) {
		options.Generation = Generation{}
		options.AllowZeroGeneration = true
	})
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	if _, err := store.EstablishGeneration(lease.ID, session.ID, testGeneration(9)); !errors.Is(err, ErrLease) {
		t.Fatalf("unbound establishment = %v, want ErrLease", err)
	}
	if _, err := store.EstablishGeneration(lease.ID, session.ID, Generation{}); !errors.Is(err, ErrGeneration) {
		t.Fatalf("zero establishment = %v, want ErrGeneration", err)
	}

	normal, _ := newTestStore(t, nil)
	normalSession := pairTestSession(t, normal)
	normalLease := acquireTestLease(t, normal, normalSession)
	if _, err := normal.EstablishGeneration(normalLease.ID, normalSession.ID, testGeneration(8)); !errors.Is(err, ErrGeneration) {
		t.Fatalf("non-opt-in establishment = %v, want ErrGeneration", err)
	}
}

func TestPairAuthenticateAndSessionExpiry(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.SessionTTL = 5 * time.Minute
	})
	if _, err := store.Pair("wrong code"); !errors.Is(err, ErrPairing) {
		t.Fatalf("Pair(wrong) error = %v, want %v", err, ErrPairing)
	}

	session := pairTestSession(t, store)
	if session.ID == "" || session.CSRF == "" {
		t.Fatalf("Pair() returned empty credentials: %+v", session)
	}
	if session.ExpiresAt != clock.now.Add(5*time.Minute) {
		t.Fatalf("session expiry = %v, want %v", session.ExpiresAt, clock.now.Add(5*time.Minute))
	}
	for label, value := range map[string]string{"session ID": session.ID, "CSRF": session.CSRF} {
		raw, err := base64.RawURLEncoding.DecodeString(value)
		if err != nil {
			t.Fatalf("%s is not raw URL base64: %v", label, err)
		}
		wantLength := idBytes
		if label == "CSRF" {
			wantLength = secretBytes
		}
		if len(raw) != wantLength {
			t.Fatalf("decoded %s length = %d, want %d", label, len(raw), wantLength)
		}
	}

	got, err := store.Authenticate(session.ID)
	if err != nil || got != session {
		t.Fatalf("Authenticate() = (%+v, %v), want (%+v, nil)", got, err, session)
	}
	if _, err := store.Authenticate("unknown"); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Authenticate(unknown) error = %v, want %v", err, ErrAuthentication)
	}
	if _, err := store.Pair("correct horse battery staple"); !errors.Is(err, ErrPairing) {
		t.Fatalf("second Pair() error = %v, want %v", err, ErrPairing)
	}

	lease := acquireTestLease(t, store, session)
	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket() error = %v", err)
	}
	clock.Advance(5 * time.Minute)
	if _, err := store.Authenticate(session.ID); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Authenticate(expired) error = %v, want %v", err, ErrAuthentication)
	}
	if _, exists := store.sessions[session.ID]; exists {
		t.Fatal("expired session was not removed")
	}
	if store.lease != nil {
		t.Fatal("expiring the owner session did not drop its lease")
	}
	if _, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]; exists {
		t.Fatal("expiring the owner session did not revoke its ticket")
	}
}

func TestCreateSessionIsIndependentAndPrunesExpiredAuthority(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.SessionTTL = 5 * time.Minute
		options.PairTTL = time.Hour
	})
	first, err := store.CreateSession()
	if err != nil {
		t.Fatalf("CreateSession() error = %v", err)
	}
	lease := acquireTestLease(t, store, first)
	ticket, err := store.MintTicket(first.ID, first.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket() error = %v", err)
	}
	takeover := takeoverKey{SessionID: first.ID, RequestID: "expired-session-request"}
	store.takeovers[takeover] = takeoverRecord{Generation: store.Generation(), LeaseID: lease.ID}
	if !store.pairUnused {
		t.Fatal("CreateSession() consumed the pairing code")
	}

	clock.Advance(5 * time.Minute)
	second, err := store.CreateSession()
	if err != nil {
		t.Fatalf("second CreateSession() error = %v", err)
	}
	if second.ID == first.ID || second.CSRF == first.CSRF || second.ExpiresAt != clock.now.Add(5*time.Minute) {
		t.Fatalf("second session = %+v, first = %+v", second, first)
	}
	if _, ok := store.sessions[first.ID]; ok {
		t.Fatal("expired session survived new session admission")
	}
	if store.lease != nil {
		t.Fatal("expired session's lease survived new session admission")
	}
	if _, ok := store.tickets[storedTicketKey(ticket.Bytes[:])]; ok {
		t.Fatal("expired session's ticket survived new session admission")
	}
	if _, ok := store.takeovers[takeover]; ok {
		t.Fatal("expired session's takeover state survived new session admission")
	}
	if got, err := store.Authenticate(second.ID); err != nil || got != second {
		t.Fatalf("Authenticate(second) = (%+v, %v), want (%+v, nil)", got, err, second)
	}
	if _, err := store.Pair("correct horse battery staple"); err != nil {
		t.Fatalf("Pair() after CreateSession() error = %v", err)
	}
}

func TestCreateSessionEntropyFailureDoesNotCreateAuthority(t *testing.T) {
	for _, test := range []struct {
		name   string
		reader io.Reader
	}{
		{name: "session identifier", reader: errorReader{}},
		{name: "CSRF token", reader: io.MultiReader(bytes.NewReader(make([]byte, idBytes)), errorReader{})},
	} {
		t.Run(test.name, func(t *testing.T) {
			store, _ := newTestStore(t, func(options *Options) { options.Random = test.reader })
			if _, err := store.CreateSession(); !errors.Is(err, errEntropy) {
				t.Fatalf("CreateSession() error = %v, want wrapped %v", err, errEntropy)
			}
			if len(store.sessions) != 0 || !store.pairUnused {
				t.Fatal("failed CreateSession() created authority or consumed the pairing code")
			}
		})
	}
}

func TestPairRandomFailuresAreRetryable(t *testing.T) {
	for _, test := range []struct {
		name   string
		reader io.Reader
	}{
		{name: "session identifier", reader: errorReader{}},
		{name: "CSRF token", reader: io.MultiReader(bytes.NewReader(make([]byte, idBytes)), errorReader{})},
	} {
		t.Run(test.name, func(t *testing.T) {
			store, _ := newTestStore(t, func(options *Options) { options.Random = test.reader })
			if _, err := store.Pair("correct horse battery staple"); !errors.Is(err, errEntropy) {
				t.Fatalf("Pair() error = %v, want wrapped %v", err, errEntropy)
			}
			if !store.pairUnused || len(store.sessions) != 0 {
				t.Fatal("failed Pair() consumed the code or created a session")
			}
			store.random = &deterministicReader{next: 90}
			if _, err := store.Pair("correct horse battery staple"); err != nil {
				t.Fatalf("Pair() retry error = %v", err)
			}
		})
	}
}

func TestPairCodeExpiresAtBoundary(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.PairTTL = 30 * time.Second
	})
	clock.Advance(30 * time.Second)
	if _, err := store.Pair("correct horse battery staple"); !errors.Is(err, ErrPairing) {
		t.Fatalf("Pair(expired code) error = %v, want %v", err, ErrPairing)
	}
	if !store.pairUnused {
		t.Fatal("an expired pairing attempt marked the code used")
	}
}

func TestPairAcceptsCaseFoldedCodeOnce(t *testing.T) {
	store, _ := newTestStore(t, func(options *Options) {
		options.PairCode = "CZIFA"
	})
	if _, err := store.Pair("WRONG"); !errors.Is(err, ErrPairing) {
		t.Fatalf("Pair(wrong code) error = %v, want %v", err, ErrPairing)
	}
	if !store.pairUnused {
		t.Fatal("a wrong code marked the code used")
	}
	if _, err := store.Pair("  czifa "); err != nil {
		t.Fatalf("Pair(lower-case code with spaces) error = %v, want nil", err)
	}
	if _, err := store.Pair("CZIFA"); !errors.Is(err, ErrPairing) {
		t.Fatalf("Pair(reused code) error = %v, want %v", err, ErrPairing)
	}
}

func TestAcquireOwnershipRenewalAndExpiry(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))

	if _, err := store.Acquire("unknown", session.CSRF, store.Generation()); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Acquire(unknown session) error = %v, want %v", err, ErrAuthentication)
	}
	if _, err := store.Acquire(session.ID, wrongSameLength(session.CSRF), store.Generation()); !errors.Is(err, ErrCSRF) {
		t.Fatalf("Acquire(wrong CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if _, err := store.Acquire(session.ID, session.CSRF+"x", store.Generation()); !errors.Is(err, ErrCSRF) {
		t.Fatalf("Acquire(wrong-length CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if _, err := store.Acquire(session.ID, session.CSRF, testGeneration(99)); !errors.Is(err, ErrGeneration) {
		t.Fatalf("Acquire(wrong generation) error = %v, want %v", err, ErrGeneration)
	}

	lease := acquireTestLease(t, store, session)
	if lease.SessionID != session.ID || lease.Generation != store.Generation() || lease.SocketOpen {
		t.Fatalf("Acquire() returned malformed lease: %+v", lease)
	}
	if lease.ExpiresAt != clock.now.Add(time.Minute) {
		t.Fatalf("lease expiry = %v, want %v", lease.ExpiresAt, clock.now.Add(time.Minute))
	}
	if _, err := store.Acquire(other.ID, other.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(other owner) error = %v, want %v", err, ErrDriveBusy)
	}

	clock.Advance(10 * time.Second)
	renewed, err := store.Acquire(session.ID, session.CSRF, store.Generation())
	if err != nil {
		t.Fatalf("Acquire(existing owner) error = %v", err)
	}
	if renewed.ID != lease.ID || renewed.ExpiresAt != clock.now.Add(time.Minute) {
		t.Fatalf("Acquire(existing owner) = %+v, want same ID and renewed expiry", renewed)
	}

	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket() error = %v", err)
	}
	clock.Advance(time.Minute)
	otherLease, err := store.Acquire(other.ID, other.CSRF, store.Generation())
	if err != nil {
		t.Fatalf("Acquire(after expiry) error = %v", err)
	}
	if otherLease.SessionID != other.ID || otherLease.ID == lease.ID {
		t.Fatalf("Acquire(after expiry) returned %+v", otherLease)
	}
	if _, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]; exists {
		t.Fatal("expiring a lease did not revoke its tickets")
	}
}

func TestAcquireRandomFailure(t *testing.T) {
	store, _ := newTestStore(t, nil)
	session := pairTestSession(t, store)
	store.random = errorReader{}
	if _, err := store.Acquire(session.ID, session.CSRF, store.Generation()); !errors.Is(err, errEntropy) {
		t.Fatalf("Acquire() error = %v, want wrapped %v", err, errEntropy)
	}
	if store.lease != nil {
		t.Fatal("failed Acquire() installed a lease")
	}
}

func TestTakeoverAuthorizationGenerationAndIdempotence(t *testing.T) {
	store, clock := newTestStore(t, nil)
	owner := pairTestSession(t, store)
	lease := acquireTestLease(t, store, owner)
	requester := addTestSession(store, "takeover-session", "takeover-csrf", clock.now.Add(time.Hour))

	if _, err := store.Takeover("unknown", requester.CSRF, store.Generation(), "request-one"); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Takeover(unknown session) error = %v, want %v", err, ErrAuthentication)
	}
	if _, err := store.Takeover(requester.ID, wrongSameLength(requester.CSRF), store.Generation(), "request-one"); !errors.Is(err, ErrCSRF) {
		t.Fatalf("Takeover(wrong CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if _, err := store.Takeover(requester.ID, requester.CSRF, testGeneration(99), "request-one"); !errors.Is(err, ErrGeneration) {
		t.Fatalf("Takeover(changed generation) error = %v, want %v", err, ErrGeneration)
	}
	if _, err := store.Takeover(requester.ID, requester.CSRF, store.Generation(), ""); !errors.Is(err, ErrTakeover) {
		t.Fatalf("Takeover(empty request ID) error = %v, want %v", err, ErrTakeover)
	}
	if store.lease == nil || store.lease.ID != lease.ID {
		t.Fatal("rejected takeover changed the active lease")
	}

	revoked, err := store.Takeover(requester.ID, requester.CSRF, store.Generation(), "request-one")
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover() = %q,%v; want %q,nil", revoked, err, lease.ID)
	}
	if store.lease != nil {
		t.Fatal("Takeover() left the active lease installed")
	}
	replacement, err := store.Acquire(requester.ID, requester.CSRF, store.Generation())
	if err != nil || replacement.ID == lease.ID {
		t.Fatalf("Acquire(replacement) = %+v,%v", replacement, err)
	}
	revoked, err = store.Takeover(requester.ID, requester.CSRF, store.Generation(), "request-one")
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover(retry) = %q,%v; want original %q,nil", revoked, err, lease.ID)
	}
	if renewed, err := store.Renew(requester.ID, requester.CSRF, replacement.ID); err != nil || renewed.ID != replacement.ID {
		t.Fatalf("takeover retry revoked replacement lease: %+v,%v", renewed, err)
	}
	revoked, err = store.Takeover(requester.ID, requester.CSRF, store.Generation(), "request-two")
	if err != nil || revoked != replacement.ID {
		t.Fatalf("Takeover(new request) = %q,%v; want %q,nil", revoked, err, replacement.ID)
	}
	revoked, err = store.Takeover(requester.ID, requester.CSRF, store.Generation(), "request-with-no-lease")
	if err != nil || revoked != "" {
		t.Fatalf("Takeover(no lease) = %q,%v; want empty,nil", revoked, err)
	}
	revoked, err = store.Takeover(requester.ID, requester.CSRF, store.Generation(), "request-with-no-lease")
	if err != nil || revoked != "" {
		t.Fatalf("Takeover(no lease retry) = %q,%v; want empty,nil", revoked, err)
	}
	store.Logout(requester.ID)
	for key := range store.takeovers {
		if key.SessionID == requester.ID {
			t.Fatal("Logout() retained takeover idempotency state")
		}
	}
}

func TestTakeoverIdempotencyRecordsAreBoundedWithoutEvictingRetries(t *testing.T) {
	store, _ := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	requestIDs := make([]string, maxTakeoversPerSession)
	for index := range requestIDs {
		requestIDs[index] = base64.RawURLEncoding.EncodeToString(
			bytes.Repeat([]byte{byte(index)}, idBytes),
		)
		revoked, err := store.Takeover(
			session.ID, session.CSRF, store.Generation(), requestIDs[index],
		)
		if err != nil {
			t.Fatalf("Takeover(record %d) error = %v", index, err)
		}
		if index == 0 && revoked != lease.ID {
			t.Fatalf("first Takeover() revoked %q, want %q", revoked, lease.ID)
		}
	}
	if len(store.takeovers) != maxTakeoversPerSession {
		t.Fatalf("takeover record count = %d, want %d", len(store.takeovers), maxTakeoversPerSession)
	}
	overflowID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xff}, idBytes))
	if _, err := store.Takeover(session.ID, session.CSRF, store.Generation(), overflowID); !errors.Is(err, ErrTakeover) {
		t.Fatalf("Takeover(over cap) error = %v, want %v", err, ErrTakeover)
	}
	revoked, err := store.Takeover(session.ID, session.CSRF, store.Generation(), requestIDs[0])
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover(recorded retry) = %q,%v; want %q,nil", revoked, err, lease.ID)
	}
}

func TestTakeoverReplaySurvivesGenerationInvalidation(t *testing.T) {
	store, clock := newTestStore(t, nil)
	owner := pairTestSession(t, store)
	lease := acquireTestLease(t, store, owner)
	requester := addTestSession(store, "takeover-session", "takeover-csrf", clock.now.Add(time.Hour))
	requestID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x5a}, idBytes))
	generation := store.Generation()

	revoked, err := store.Takeover(requester.ID, requester.CSRF, generation, requestID)
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover() = %q,%v; want %q,nil", revoked, err, lease.ID)
	}
	store.InvalidateGeneration(generation)

	for name, call := range map[string]func() error{
		"unknown session": func() error {
			_, callErr := store.Takeover("unknown", requester.CSRF, generation, requestID)
			return callErr
		},
		"wrong csrf": func() error {
			_, callErr := store.Takeover(requester.ID, wrongSameLength(requester.CSRF), generation, requestID)
			return callErr
		},
	} {
		t.Run(name, func(t *testing.T) {
			err := call()
			if name == "unknown session" && !errors.Is(err, ErrAuthentication) {
				t.Fatalf("replay error = %v, want %v", err, ErrAuthentication)
			}
			if name == "wrong csrf" && !errors.Is(err, ErrCSRF) {
				t.Fatalf("replay error = %v, want %v", err, ErrCSRF)
			}
		})
	}

	revoked, err = store.Takeover(requester.ID, requester.CSRF, generation, requestID)
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover(replay after invalidation) = %q,%v; want %q,nil", revoked, err, lease.ID)
	}
	if _, err := store.Takeover(requester.ID, requester.CSRF, Generation{}, requestID); !errors.Is(err, ErrGeneration) {
		t.Fatalf("Takeover(same ID, different generation) error = %v, want %v", err, ErrGeneration)
	}
	if _, err := store.Takeover(requester.ID, requester.CSRF, generation, requestID+"-fresh"); !errors.Is(err, ErrGeneration) {
		t.Fatalf("Takeover(fresh stale request) error = %v, want %v", err, ErrGeneration)
	}
}

func TestTakeoverRevokesTicketsAndPreservesInFlightReservation(t *testing.T) {
	store, clock := newTestStore(t, nil)
	owner := pairTestSession(t, store)
	lease := acquireTestLease(t, store, owner)
	requester := addTestSession(store, "takeover-session", "takeover-csrf", clock.now.Add(time.Hour))
	boundTicket, err := store.MintTicket(owner.ID, owner.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket(bound) error = %v", err)
	}
	unusedTicket, err := store.MintTicket(owner.ID, owner.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket(unused) error = %v", err)
	}
	if _, err := store.ConsumeTicket(ticketBytes(boundTicket), owner.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	if err := store.BeginExecution(lease.ID, owner.ID); err != nil {
		t.Fatalf("BeginExecution() error = %v", err)
	}

	revoked, err := store.Takeover(requester.ID, requester.CSRF, store.Generation(), "in-flight-request")
	if err != nil || revoked != lease.ID {
		t.Fatalf("Takeover() = %q,%v; want %q,nil", revoked, err, lease.ID)
	}
	if _, ok := store.tickets[storedTicketKey(unusedTicket.Bytes[:])]; ok {
		t.Fatal("Takeover() left an unused ticket installed")
	}
	if _, err := store.ConsumeTicket(ticketBytes(unusedTicket), owner.ID, testOrigin); !errors.Is(err, ErrTicket) {
		t.Fatalf("ConsumeTicket(after takeover) error = %v, want %v", err, ErrTicket)
	}
	if err := store.ValidateSocket(lease.ID, owner.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(after takeover) error = %v, want %v", err, ErrLease)
	}
	closingTarget, err := store.Takeover(
		requester.ID, requester.CSRF, store.Generation(), "second-request-during-close",
	)
	if err != nil || closingTarget != lease.ID {
		t.Fatalf("Takeover(during socket close) = %q,%v; want %q,nil", closingTarget, err, lease.ID)
	}
	waitContext, cancelWait := context.WithTimeout(context.Background(), 10*time.Millisecond)
	if err := store.WaitForSocketTeardown(waitContext, lease.ID); !errors.Is(err, context.DeadlineExceeded) {
		cancelWait()
		t.Fatalf("WaitForSocketTeardown(active close) error = %v, want %v", err, context.DeadlineExceeded)
	}
	cancelWait()
	if err := store.WaitForSocketTeardown(context.Background(), "unrelated-lease"); err != nil {
		t.Fatalf("WaitForSocketTeardown(unrelated) error = %v", err)
	}
	if err := store.WaitForSocketTeardown(nil, lease.ID); err == nil {
		t.Fatal("WaitForSocketTeardown accepted nil context")
	}
	if _, err := store.Acquire(requester.ID, requester.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(during revoked execution) error = %v, want %v", err, ErrDriveBusy)
	}

	store.EndExecution("wrong-lease")
	if _, err := store.Acquire(requester.ID, requester.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(after wrong EndExecution) error = %v, want %v", err, ErrDriveBusy)
	}
	store.EndExecution(lease.ID)
	if _, err := store.Acquire(requester.ID, requester.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(during revoked socket teardown) error = %v, want %v", err, ErrDriveBusy)
	}
	store.Unbind("wrong-lease")
	if _, err := store.Acquire(requester.ID, requester.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(after wrong Unbind) error = %v, want %v", err, ErrDriveBusy)
	}
	store.Unbind(lease.ID)
	if err := store.WaitForSocketTeardown(context.Background(), lease.ID); err != nil {
		t.Fatalf("WaitForSocketTeardown(after Unbind) error = %v", err)
	}
	newLease, err := store.Acquire(requester.ID, requester.CSRF, store.Generation())
	if err != nil || newLease.SessionID != requester.ID || newLease.ID == lease.ID {
		t.Fatalf("Acquire(after EndExecution) = %+v,%v", newLease, err)
	}
}

func TestMintTicketValidationAndRandomFailure(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))

	if _, err := store.MintTicket("unknown", session.CSRF, lease.ID); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("MintTicket(unknown session) error = %v, want %v", err, ErrAuthentication)
	}
	if _, err := store.MintTicket(session.ID, wrongSameLength(session.CSRF), lease.ID); !errors.Is(err, ErrCSRF) {
		t.Fatalf("MintTicket(wrong CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if _, err := store.MintTicket(session.ID, session.CSRF, "wrong-lease"); !errors.Is(err, ErrLease) {
		t.Fatalf("MintTicket(wrong lease) error = %v, want %v", err, ErrLease)
	}
	if _, err := store.MintTicket(other.ID, other.CSRF, lease.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("MintTicket(other owner) error = %v, want %v", err, ErrLease)
	}

	store.random = errorReader{}
	if _, err := store.MintTicket(session.ID, session.CSRF, lease.ID); !errors.Is(err, errEntropy) {
		t.Fatalf("MintTicket(random failure) error = %v, want wrapped %v", err, errEntropy)
	}
	if len(store.tickets) != 0 {
		t.Fatal("failed MintTicket() stored a ticket")
	}

	store.random = &deterministicReader{next: 150}
	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket() error = %v", err)
	}
	if ticket.LeaseID != lease.ID || ticket.SessionID != session.ID || ticket.Origin != testOrigin || ticket.Generation != lease.Generation {
		t.Fatalf("MintTicket() returned malformed ticket: %+v", ticket)
	}
	if ticket.ExpiresAt != clock.now.Add(10*time.Second) {
		t.Fatalf("ticket expiry = %v, want %v", ticket.ExpiresAt, clock.now.Add(10*time.Second))
	}
	stored, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]
	if !exists {
		t.Fatal("MintTicket() did not store the ticket")
	}
	if stored.Bytes != ([secretBytes]byte{}) {
		t.Fatal("MintTicket() retained the raw bearer in authority state")
	}
	if _, exists := store.tickets[string(ticket.Bytes[:])]; exists {
		t.Fatal("MintTicket() used the raw bearer as its map key")
	}
}

func TestConsumeTicketSuccessOneUseAndSocketBinding(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket() error = %v", err)
	}

	clock.Advance(time.Second)
	bound, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin)
	if err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	if !bound.SocketOpen || bound.ID != lease.ID || bound.ExpiresAt != clock.now.Add(time.Minute) {
		t.Fatalf("ConsumeTicket() returned %+v", bound)
	}
	if _, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]; exists {
		t.Fatal("ConsumeTicket() did not delete the ticket")
	}
	if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); !errors.Is(err, ErrTicket) {
		t.Fatalf("second ConsumeTicket() error = %v, want %v", err, ErrTicket)
	}
}

func TestConsumeTicketRejectsInvalidBindings(t *testing.T) {
	t.Run("length does not consume a valid ticket", func(t *testing.T) {
		store, _ := newTestStore(t, nil)
		session := pairTestSession(t, store)
		lease := acquireTestLease(t, store, session)
		ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
		if _, err := store.ConsumeTicket(ticketBytes(ticket)[:secretBytes-1], session.ID, testOrigin); !errors.Is(err, ErrTicket) {
			t.Fatalf("ConsumeTicket(short) error = %v, want %v", err, ErrTicket)
		}
		if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); err != nil {
			t.Fatalf("ConsumeTicket(valid after short) error = %v", err)
		}
	})

	t.Run("unknown ticket", func(t *testing.T) {
		store, _ := newTestStore(t, nil)
		if _, err := store.ConsumeTicket(bytes.Repeat([]byte{0xff}, secretBytes), "session", testOrigin); !errors.Is(err, ErrTicket) {
			t.Fatalf("ConsumeTicket(unknown) error = %v, want %v", err, ErrTicket)
		}
	})

	for _, test := range []struct {
		name    string
		consume func(*Store, *fakeClock, Session, Ticket) error
	}{
		{
			name: "origin",
			consume: func(store *Store, _ *fakeClock, session Session, ticket Ticket) error {
				_, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, "https://wrong-origin.test")
				return err
			},
		},
		{
			name: "session",
			consume: func(store *Store, clock *fakeClock, _ Session, ticket Ticket) error {
				other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))
				_, err := store.ConsumeTicket(ticketBytes(ticket), other.ID, testOrigin)
				return err
			},
		},
		{
			name: "expiry boundary",
			consume: func(store *Store, clock *fakeClock, session Session, ticket Ticket) error {
				clock.Advance(10 * time.Second)
				_, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin)
				return err
			},
		},
	} {
		t.Run(test.name+" consumes ticket", func(t *testing.T) {
			store, clock := newTestStore(t, nil)
			session := pairTestSession(t, store)
			lease := acquireTestLease(t, store, session)
			ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
			if err != nil {
				t.Fatalf("MintTicket() error = %v", err)
			}
			if err := test.consume(store, clock, session, ticket); !errors.Is(err, ErrTicket) {
				t.Fatalf("ConsumeTicket() error = %v, want %v", err, ErrTicket)
			}
			if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); !errors.Is(err, ErrTicket) {
				t.Fatalf("second ConsumeTicket() error = %v, want consumed ticket", err)
			}
		})
	}
}

func TestConsumeTicketRejectsExpiredSessionLeaseAndGeneration(t *testing.T) {
	t.Run("expired session", func(t *testing.T) {
		store, clock := newTestStore(t, func(options *Options) {
			options.SessionTTL = 5 * time.Second
			options.LeaseTTL = time.Minute
			options.TicketTTL = time.Minute
		})
		session := pairTestSession(t, store)
		lease := acquireTestLease(t, store, session)
		ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
		clock.Advance(5 * time.Second)
		if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); !errors.Is(err, ErrTicket) {
			t.Fatalf("ConsumeTicket(expired session) error = %v, want %v", err, ErrTicket)
		}
		if store.lease != nil {
			t.Fatal("expired session did not drop lease")
		}
	})

	t.Run("expired lease", func(t *testing.T) {
		store, clock := newTestStore(t, func(options *Options) {
			options.LeaseTTL = 5 * time.Second
			options.TicketTTL = time.Minute
		})
		session := pairTestSession(t, store)
		lease := acquireTestLease(t, store, session)
		ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
		clock.Advance(5 * time.Second)
		if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); !errors.Is(err, ErrTicket) {
			t.Fatalf("ConsumeTicket(expired lease) error = %v, want %v", err, ErrTicket)
		}
		if store.lease != nil {
			t.Fatal("expired lease was not removed")
		}
	})

	t.Run("generation changed", func(t *testing.T) {
		store, _ := newTestStore(t, nil)
		session := pairTestSession(t, store)
		lease := acquireTestLease(t, store, session)
		ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
		key := storedTicketKey(ticket.Bytes[:])
		changed := store.tickets[key]
		changed.Generation = testGeneration(200)
		store.tickets[key] = changed
		if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); !errors.Is(err, ErrTicket) {
			t.Fatalf("ConsumeTicket(changed generation) error = %v, want %v", err, ErrTicket)
		}
	})
}

func TestSocketUnbindAndDuplicateBinding(t *testing.T) {
	store, _ := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	first, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	second, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(first), session.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket(first) error = %v", err)
	}
	if _, err := store.ConsumeTicket(ticketBytes(second), session.ID, testOrigin); !errors.Is(err, ErrSocketBound) {
		t.Fatalf("ConsumeTicket(second) error = %v, want %v", err, ErrSocketBound)
	}

	store.Unbind("wrong-lease")
	if !store.lease.SocketOpen {
		t.Fatal("Unbind(wrong lease) changed socket state")
	}
	store.Unbind(lease.ID)
	if store.lease.SocketOpen {
		t.Fatal("Unbind() left socket bound")
	}
	if store.lease.ExpiresAt != store.now().Add(store.ticketTTL) {
		t.Fatalf("Unbind() expiry = %v, want reconnect grace through %v", store.lease.ExpiresAt, store.now().Add(store.ticketTTL))
	}
	third, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(third), session.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket(after Unbind) error = %v", err)
	}

	store.Release(session.ID, session.CSRF, lease.ID)
	store.Unbind(lease.ID) // A missing lease is intentionally a no-op.
}

func TestValidateSocketRenewalAndExpiry(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.LeaseTTL = 5 * time.Second
		options.TicketTTL = 3 * time.Second
	})
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))

	if err := store.ValidateSocket(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(unbound) error = %v, want %v", err, ErrLease)
	}
	ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	if err := store.ValidateSocket(lease.ID, session.ID); err != nil {
		t.Fatalf("ValidateSocket(bound) error = %v", err)
	}
	if err := store.ValidateSocket("wrong-lease", session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(wrong lease) error = %v, want %v", err, ErrLease)
	}
	if err := store.ValidateSocket(lease.ID, other.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(wrong owner) error = %v, want %v", err, ErrLease)
	}
	if err := store.ValidateSocket(lease.ID, "unknown"); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(unknown session) error = %v, want %v", err, ErrLease)
	}
	if _, err := store.SocketExpiry("wrong-lease", session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("SocketExpiry(wrong lease) error = %v, want %v", err, ErrLease)
	}

	clock.Advance(4 * time.Second)
	if err := store.ValidateSocket(lease.ID, session.ID); err != nil {
		t.Fatalf("ValidateSocket(active before deadline) error = %v", err)
	}
	expiry, err := store.SocketExpiry(lease.ID, session.ID)
	if err != nil || expiry != clock.now.Add(5*time.Second) {
		t.Fatalf("SocketExpiry() = %v,%v; want %v,nil", expiry, err, clock.now.Add(5*time.Second))
	}

	clock.Advance(5 * time.Second)
	if err := store.ValidateSocket(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(at expiry) error = %v, want %v", err, ErrLease)
	}
	if _, err := store.Acquire(other.ID, other.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(before expired socket unbind) error = %v, want %v", err, ErrDriveBusy)
	}
	store.Unbind(lease.ID)
	newLease, err := store.Acquire(other.ID, other.CSRF, store.Generation())
	if err != nil {
		t.Fatalf("Acquire(after bound lease expiry) error = %v", err)
	}
	if newLease.SessionID != other.ID {
		t.Fatalf("Acquire(after bound lease expiry) owner = %q, want %q", newLease.SessionID, other.ID)
	}
}

func TestInFlightReservationOutlivesClientAuthority(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.LeaseTTL = 5 * time.Second
	})
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))
	ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	if err := store.BeginExecution(lease.ID, session.ID); err != nil {
		t.Fatalf("BeginExecution() error = %v", err)
	}
	if err := store.BeginExecution(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("duplicate BeginExecution() error = %v, want %v", err, ErrLease)
	}

	clock.Advance(5 * time.Second)
	if _, err := store.SocketExpiry(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("SocketExpiry(at deadline) error = %v, want %v", err, ErrLease)
	}
	if _, err := store.Acquire(other.ID, other.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(during old execution) error = %v, want %v", err, ErrDriveBusy)
	}

	store.EndExecution("wrong-lease")
	if _, err := store.Acquire(other.ID, other.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(after wrong EndExecution) error = %v, want %v", err, ErrDriveBusy)
	}
	store.EndExecution(lease.ID)
	store.EndExecution(lease.ID)
	if _, err := store.Acquire(other.ID, other.CSRF, store.Generation()); !errors.Is(err, ErrDriveBusy) {
		t.Fatalf("Acquire(after execution before Unbind) error = %v, want %v", err, ErrDriveBusy)
	}
	store.Unbind(lease.ID)
	newLease, err := store.Acquire(other.ID, other.CSRF, store.Generation())
	if err != nil || newLease.SessionID != other.ID {
		t.Fatalf("Acquire(after EndExecution) = %+v,%v", newLease, err)
	}
}

func TestValidateSocketExpiredSessionRevokesLease(t *testing.T) {
	store, clock := newTestStore(t, func(options *Options) {
		options.SessionTTL = 5 * time.Second
		options.LeaseTTL = time.Minute
	})
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if _, err := store.ConsumeTicket(ticketBytes(ticket), session.ID, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	clock.Advance(5 * time.Second)
	if err := store.ValidateSocket(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket(expired session) error = %v, want %v", err, ErrLease)
	}
	if store.lease != nil {
		t.Fatal("ValidateSocket(expired session) did not revoke the lease")
	}
}

func TestRenewValidationSuccessAndExpiry(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))

	if _, err := store.Renew("unknown", session.CSRF, lease.ID); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Renew(unknown session) error = %v, want %v", err, ErrAuthentication)
	}
	if _, err := store.Renew(session.ID, wrongSameLength(session.CSRF), lease.ID); !errors.Is(err, ErrCSRF) {
		t.Fatalf("Renew(wrong CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if _, err := store.Renew(session.ID, session.CSRF, "wrong-lease"); !errors.Is(err, ErrLease) {
		t.Fatalf("Renew(wrong lease) error = %v, want %v", err, ErrLease)
	}
	if _, err := store.Renew(other.ID, other.CSRF, lease.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("Renew(other owner) error = %v, want %v", err, ErrLease)
	}

	clock.Advance(20 * time.Second)
	renewed, err := store.Renew(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatalf("Renew() error = %v", err)
	}
	if renewed.ID != lease.ID || renewed.ExpiresAt != clock.now.Add(time.Minute) {
		t.Fatalf("Renew() = %+v, want same ID and renewed expiry", renewed)
	}

	clock.Advance(time.Minute)
	if _, err := store.Renew(session.ID, session.CSRF, lease.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("Renew(expired) error = %v, want %v", err, ErrLease)
	}
}

func TestReleaseValidationAndTicketRevocation(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))
	ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
	unrelatedKey := "unrelated-ticket"
	store.tickets[unrelatedKey] = Ticket{LeaseID: "some-other-lease"}

	if err := store.Release("unknown", session.CSRF, lease.ID); !errors.Is(err, ErrAuthentication) {
		t.Fatalf("Release(unknown session) error = %v, want %v", err, ErrAuthentication)
	}
	if err := store.Release(session.ID, wrongSameLength(session.CSRF), lease.ID); !errors.Is(err, ErrCSRF) {
		t.Fatalf("Release(wrong CSRF) error = %v, want %v", err, ErrCSRF)
	}
	if err := store.Release(session.ID, session.CSRF, "wrong-lease"); !errors.Is(err, ErrLease) {
		t.Fatalf("Release(wrong lease) error = %v, want %v", err, ErrLease)
	}
	if err := store.Release(other.ID, other.CSRF, lease.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("Release(other owner) error = %v, want %v", err, ErrLease)
	}
	if err := store.Release(session.ID, session.CSRF, lease.ID); err != nil {
		t.Fatalf("Release() error = %v", err)
	}
	if store.lease != nil {
		t.Fatal("Release() left lease installed")
	}
	if _, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]; exists {
		t.Fatal("Release() did not revoke lease tickets")
	}
	if _, exists := store.tickets[unrelatedKey]; !exists {
		t.Fatal("Release() revoked a ticket belonging to another lease")
	}
}

func TestReleaseExpiredLease(t *testing.T) {
	store, clock := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	clock.Advance(time.Minute)
	if err := store.Release(session.ID, session.CSRF, lease.ID); err != nil {
		t.Fatalf("Release(expired) error = %v, want idempotent success", err)
	}
}

func TestLogout(t *testing.T) {
	t.Run("owner drops lease and tickets", func(t *testing.T) {
		store, _ := newTestStore(t, nil)
		session := pairTestSession(t, store)
		lease := acquireTestLease(t, store, session)
		ticket, _ := store.MintTicket(session.ID, session.CSRF, lease.ID)
		if got := store.Logout(session.ID); got != lease.ID {
			t.Fatalf("Logout(owner) lease = %q, want %q", got, lease.ID)
		}
		if _, err := store.Authenticate(session.ID); !errors.Is(err, ErrAuthentication) {
			t.Fatalf("Authenticate(after logout) error = %v, want %v", err, ErrAuthentication)
		}
		if store.lease != nil {
			t.Fatal("Logout(owner) left lease installed")
		}
		if _, exists := store.tickets[storedTicketKey(ticket.Bytes[:])]; exists {
			t.Fatal("Logout(owner) left ticket installed")
		}
	})

	t.Run("non-owner and unknown leave lease", func(t *testing.T) {
		store, clock := newTestStore(t, nil)
		owner := pairTestSession(t, store)
		lease := acquireTestLease(t, store, owner)
		other := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))
		if got := store.Logout(other.ID); got != "" {
			t.Fatalf("Logout(non-owner) returned lease %q", got)
		}
		if got := store.Logout("unknown"); got != "" {
			t.Fatalf("Logout(unknown) returned lease %q", got)
		}
		if store.lease == nil || store.lease.ID != lease.ID {
			t.Fatal("Logout(non-owner) changed the lease")
		}
	})
}

func TestConcurrentAcquireHasSingleOwner(t *testing.T) {
	store, clock := newTestStore(t, nil)
	first := pairTestSession(t, store)
	second := addTestSession(store, "other-session", "other-csrf", clock.now.Add(time.Hour))
	sessions := []Session{first, second}

	start := make(chan struct{})
	results := make(chan struct {
		session string
		lease   Lease
		err     error
	}, 16)
	var wait sync.WaitGroup
	for i := 0; i < cap(results); i++ {
		session := sessions[i%len(sessions)]
		wait.Add(1)
		go func() {
			defer wait.Done()
			<-start
			lease, err := store.Acquire(session.ID, session.CSRF, store.Generation())
			results <- struct {
				session string
				lease   Lease
				err     error
			}{session: session.ID, lease: lease, err: err}
		}()
	}
	close(start)
	wait.Wait()
	close(results)

	owner := ""
	for result := range results {
		if result.err == nil {
			if owner == "" {
				owner = result.session
			}
			if result.session != owner || result.lease.SessionID != owner {
				t.Fatalf("successful acquisitions had multiple owners: first %q, then %+v", owner, result)
			}
			continue
		}
		if !errors.Is(result.err, ErrDriveBusy) {
			t.Fatalf("Acquire() error = %v, want %v", result.err, ErrDriveBusy)
		}
	}
	if owner == "" || store.lease == nil || store.lease.SessionID != owner {
		t.Fatalf("no stable winner: owner=%q lease=%+v", owner, store.lease)
	}
}

func TestSameSecret(t *testing.T) {
	if !sameSecret("secret", "secret") {
		t.Fatal("sameSecret(equal) = false")
	}
	if sameSecret("secret", "secreu") {
		t.Fatal("sameSecret(same-length mismatch) = true")
	}
	if sameSecret("secret", "short") {
		t.Fatal("sameSecret(length mismatch) = true")
	}
	if !strings.Contains(ErrTicket.Error(), "ticket") {
		t.Fatal("ticket sentinel unexpectedly lost its stable description")
	}
}

func TestSessionCookieName(t *testing.T) {
	if got := SessionCookieName(false); got != "__Host-laserweb" {
		t.Fatalf("SessionCookieName(false) = %q", got)
	}
	if got := SessionCookieName(true); got != "laserweb_dev" {
		t.Fatalf("SessionCookieName(true) = %q", got)
	}
}

func TestInvalidateGenerationRevokesDerivedAuthority(t *testing.T) {
	store, _ := newTestStore(t, nil)
	session := pairTestSession(t, store)
	lease := acquireTestLease(t, store, session)
	ticket, err := store.MintTicket(session.ID, session.CSRF, lease.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.ConsumeTicket(ticket.Bytes[:], session.ID, testOrigin); err != nil {
		t.Fatal(err)
	}

	current := store.Generation()
	wrong := current
	wrong[0]++
	store.InvalidateGeneration(wrong)
	if store.Generation() != current {
		t.Fatal("a stale invalidation changed the current generation")
	}

	store.InvalidateGeneration(current)
	if !store.Generation().IsZero() || store.lease != nil || len(store.tickets) != 0 {
		t.Fatalf("invalidation left authority: generation=%v lease=%+v tickets=%d", store.Generation(), store.lease, len(store.tickets))
	}
	if err := store.ValidateSocket(lease.ID, session.ID); !errors.Is(err, ErrLease) {
		t.Fatalf("ValidateSocket after invalidation = %v, want %v", err, ErrLease)
	}
	if _, err := store.Acquire(session.ID, session.CSRF, Generation{}); !errors.Is(err, ErrGeneration) {
		t.Fatalf("Acquire under zero generation = %v, want %v", err, ErrGeneration)
	}
	store.InvalidateGeneration(Generation{})
}
