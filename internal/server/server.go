// Package server implements LASERWEB's same-origin HTTP control surface.
package server

import (
	"context"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"laserweb/internal/control"
	"laserweb/internal/protocol"
)

const (
	maxJSONBody             = 4096
	takeoverRequestBytes    = 16
	csrfHeader              = "X-Laserweb-CSRF"
	trustedHomeAutoPairMode = "trusted-home-auto"
)

//go:embed web/*
var webFiles embed.FS

type Options struct {
	Origin              string
	Store               *control.Store
	Socket              http.Handler
	Device              DeviceInfo
	DevHTTP             bool
	TrustedHomeAutoPair bool
	BrowserDebugListen  string
	Now                 func() time.Time
	PairBurst           int
}

type leaseSocket interface {
	http.Handler
	RevokeLease(string)
	RevokeLeaseAndWait(context.Context, string) error
}

// DeviceInfo is non-authoritative display/diagnostic metadata. Generation and
// command authority remain in Store and the two SCSI policy state machines.
type DeviceInfo struct {
	Backend        string
	Vendor         string
	Model          string
	MaxDataInBytes uint32
	Fake           bool
}

type Server struct {
	origin              string
	host                string
	store               *control.Store
	socket              leaseSocket
	devHTTP             bool
	now                 func() time.Time
	cookieName          string
	static              http.Handler
	device              DeviceInfo
	trustedHomeAutoPair bool
	browserDebug        *browserDebug

	pairMu     sync.Mutex
	pairWindow time.Time
	pairCount  int
	pairBurst  int
}

func New(options Options) (*Server, error) {
	if options.Store == nil || options.Socket == nil {
		return nil, errors.New("control store and socket handler are required")
	}
	socket, ok := options.Socket.(leaseSocket)
	if !ok {
		return nil, errors.New("socket handler must support exact lease revocation and teardown waiting")
	}
	parsed, err := url.Parse(options.Origin)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.Opaque != "" || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || parsed.Path != "" || parsed.RawPath != "" {
		return nil, errors.New("origin must be an absolute scheme and host with no path")
	}
	if parsed.Scheme != "https" && !(options.DevHTTP && parsed.Scheme == "http") {
		return nil, errors.New("origin must use https outside dev HTTP mode")
	}
	if options.DevHTTP {
		originIP := net.ParseIP(parsed.Hostname())
		if originIP == nil || !originIP.IsLoopback() {
			return nil, errors.New("dev HTTP origin must use a literal loopback IP")
		}
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.PairBurst <= 0 {
		options.PairBurst = 5
	}
	if options.Device.Backend == "" {
		options.Device = DeviceInfo{
			Backend: "fake", Vendor: "LASERWEB", Model: "DETERMINISTIC FAKE",
			MaxDataInBytes: 128 * 1024, Fake: true,
		}
	}
	if options.Device.MaxDataInBytes == 0 {
		options.Device.MaxDataInBytes = 128 * 1024
	}
	if (options.Device.Backend != "fake" && options.Device.Backend != "sgio" && options.Device.Backend != "usbfs") ||
		options.Device.Vendor == "" || options.Device.Model == "" ||
		options.Device.MaxDataInBytes < 2048 || options.Device.MaxDataInBytes > protocol.MaxDataInBytes ||
		options.Device.MaxDataInBytes%2048 != 0 ||
		(options.Device.Backend == "fake") != options.Device.Fake {
		return nil, errors.New("device metadata is inconsistent")
	}
	assets, err := fs.Sub(webFiles, "web")
	if err != nil {
		return nil, fmt.Errorf("open embedded web files: %w", err)
	}
	s := &Server{
		origin:              options.Origin,
		host:                parsed.Host,
		store:               options.Store,
		socket:              socket,
		devHTTP:             options.DevHTTP,
		now:                 options.Now,
		cookieName:          control.SessionCookieName(options.DevHTTP),
		static:              http.FileServer(http.FS(assets)),
		device:              options.Device,
		trustedHomeAutoPair: options.TrustedHomeAutoPair,
		pairBurst:           options.PairBurst,
	}
	if err := s.initBrowserDebug(options.BrowserDebugListen); err != nil {
		return nil, err
	}
	return s, nil
}

// Close stops the optional browser debugger and its WebSocket connections.
func (s *Server) Close() { s.closeBrowserDebug() }

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.health)
	mux.HandleFunc("POST /api/v1/pair", s.pair)
	mux.HandleFunc("POST /api/v1/logout", s.logout)
	mux.HandleFunc("GET /api/v1/session", s.session)
	mux.HandleFunc("GET /api/v1/capabilities", s.capabilities)
	mux.HandleFunc("GET /api/v1/drives", s.drives)
	mux.HandleFunc("POST /api/v1/drives/{drive}/leases", s.acquire)
	mux.HandleFunc("POST /api/v1/drives/{drive}/takeover", s.takeover)
	mux.HandleFunc("POST /api/v1/leases/{lease}/tickets", s.ticket)
	mux.HandleFunc("POST /api/v1/leases/{lease}/keepalive", s.keepalive)
	mux.HandleFunc("DELETE /api/v1/leases/{lease}", s.release)
	mux.HandleFunc("GET /api/v1/diagnostics", s.diagnostics)
	mux.Handle("GET /ws/v1/drives/{drive}/scsi", s.socket)
	s.addBrowserDebugRoutes(mux)
	mux.HandleFunc("GET /", s.web)
	return s.security(mux)
}

func (s *Server) security(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
		w.Header().Set("Content-Security-Policy", s.browserDebugCSP(r, s.csp()))
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Path != "/healthz" && r.Host != s.host {
			problem(w, http.StatusBadRequest, "host_denied")
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") && (r.URL.RawQuery != "" || r.URL.ForceQuery) {
			problem(w, http.StatusBadRequest, "invalid_request")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) csp() string {
	return "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' " +
		strings.Replace(s.origin, "http", "ws", 1) +
		"; style-src 'self'; img-src 'self' blob:; media-src blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
}

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "ok\n")
}

func (s *Server) pair(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		problem(w, http.StatusForbidden, "pairing_failed")
		return
	}
	var request struct {
		Code json.RawMessage `json:"code"`
		Mode json.RawMessage `json:"mode"`
	}
	if err := decodeJSON(r, &request); err != nil {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if (len(request.Code) == 0) == (len(request.Mode) == 0) {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	rawField := request.Code
	if len(request.Mode) != 0 {
		rawField = request.Mode
	}
	var field string
	if rawField[0] != '"' || json.Unmarshal(rawField, &field) != nil {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	autoPair := len(request.Mode) != 0
	if autoPair && field != trustedHomeAutoPairMode {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	// A disabled auto-pair probe is not a guessed pairing credential and must
	// not consume the normal code-attempt allowance.
	if autoPair && !s.trustedHomeAutoPair {
		problem(w, http.StatusForbidden, "pairing_failed")
		return
	}
	if !s.allowPairAttempt() {
		problem(w, http.StatusForbidden, "pairing_failed")
		return
	}
	var session control.Session
	var err error
	if autoPair {
		session, err = s.store.CreateSession()
	} else {
		session, err = s.store.Pair(field)
	}
	if err != nil {
		problem(w, http.StatusForbidden, "pairing_failed")
		return
	}
	s.writeSession(w, session)
}

func (s *Server) writeSession(w http.ResponseWriter, session control.Session) {
	http.SetCookie(w, &http.Cookie{
		Name:     s.cookieName,
		Value:    session.ID,
		Path:     "/",
		Expires:  session.ExpiresAt,
		MaxAge:   int(session.ExpiresAt.Sub(s.now()).Seconds()),
		Secure:   !s.devHTTP,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"csrf_token": session.CSRF,
		"expires_at": session.ExpiresAt,
	})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	leaseID := s.store.Logout(session.ID)
	s.revokeLease(leaseID)
	http.SetCookie(w, &http.Cookie{
		Name: s.cookieName, Value: "", Path: "/", MaxAge: -1,
		Secure: !s.devHTTP, HttpOnly: true, SameSite: http.SameSiteStrictMode,
	})
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	session, ok := s.authorize(r)
	if !ok {
		problem(w, http.StatusUnauthorized, "not_paired")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"csrf_token": session.CSRF, "expires_at": session.ExpiresAt,
	})
}

func (s *Server) capabilities(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorize(r); !ok {
		problem(w, http.StatusUnauthorized, "not_paired")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"protocol":          "laserweb.scsi.v1",
		"policy_profile":    "playback-readonly",
		"policy_revision":   2,
		"max_data_in_bytes": s.device.MaxDataInBytes,
		"fake_device":       s.device.Fake,
	})
}

func (s *Server) drives(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorize(r); !ok {
		problem(w, http.StatusUnauthorized, "not_paired")
		return
	}
	generation := s.store.Generation()
	state := "available"
	if generation.IsZero() {
		state = "faulted"
		if s.device.Backend == "sgio" || s.device.Backend == "usbfs" {
			state = "probe-required"
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"drives": []map[string]any{{
		"id": control.DriveID, "state": state, "generation": generation.String(),
		"vendor": s.device.Vendor, "model": s.device.Model,
	}}})
}

func (s *Server) acquire(w http.ResponseWriter, r *http.Request) {
	if r.PathValue("drive") != control.DriveID {
		problem(w, http.StatusNotFound, "drive_not_found")
		return
	}
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	var request struct {
		ExpectedGeneration string `json:"expected_generation"`
	}
	if err := decodeJSON(r, &request); err != nil {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	generation, err := control.ParseGeneration(request.ExpectedGeneration)
	if err != nil {
		problem(w, http.StatusBadRequest, "invalid_generation")
		return
	}
	lease, err := s.store.Acquire(session.ID, r.Header.Get(csrfHeader), generation)
	if err != nil {
		status, code := controlProblem(err)
		problem(w, status, code)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"lease_id": lease.ID, "generation": lease.Generation.String(), "expires_at": lease.ExpiresAt,
	})
}

func (s *Server) takeover(w http.ResponseWriter, r *http.Request) {
	if r.PathValue("drive") != control.DriveID {
		problem(w, http.StatusNotFound, "drive_not_found")
		return
	}
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	var request struct {
		ExpectedGeneration string `json:"expected_generation"`
		RequestID          string `json:"request_id"`
	}
	if err := decodeJSON(r, &request); err != nil {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	generation, err := control.ParseGeneration(request.ExpectedGeneration)
	if err != nil {
		problem(w, http.StatusBadRequest, "invalid_generation")
		return
	}
	rawRequestID, err := base64.RawURLEncoding.DecodeString(request.RequestID)
	if err != nil || len(rawRequestID) != takeoverRequestBytes ||
		base64.RawURLEncoding.EncodeToString(rawRequestID) != request.RequestID {
		problem(w, http.StatusBadRequest, "invalid_request")
		return
	}
	leaseID, err := s.store.Takeover(
		session.ID, r.Header.Get(csrfHeader), generation, request.RequestID,
	)
	if err != nil {
		status, code := controlProblem(err)
		problem(w, status, code)
		return
	}
	if err := s.revokeLeaseAndWait(r.Context(), leaseID); err != nil {
		problem(w, http.StatusServiceUnavailable, "takeover_incomplete")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) ticket(w http.ResponseWriter, r *http.Request) {
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	ticket, err := s.store.MintTicket(session.ID, r.Header.Get(csrfHeader), r.PathValue("lease"))
	if err != nil {
		status, code := controlProblem(err)
		problem(w, status, code)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ticket": base64.RawURLEncoding.EncodeToString(ticket.Bytes[:]), "expires_at": ticket.ExpiresAt,
	})
}

func (s *Server) keepalive(w http.ResponseWriter, r *http.Request) {
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	lease, err := s.store.Renew(session.ID, r.Header.Get(csrfHeader), r.PathValue("lease"))
	if err != nil {
		status, code := controlProblem(err)
		problem(w, status, code)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"expires_at": lease.ExpiresAt})
}

func (s *Server) release(w http.ResponseWriter, r *http.Request) {
	session, ok := s.authorizeMutation(r)
	if !ok {
		problem(w, http.StatusForbidden, "not_authorized")
		return
	}
	leaseID := r.PathValue("lease")
	if err := s.store.Release(session.ID, r.Header.Get(csrfHeader), leaseID); err != nil {
		status, code := controlProblem(err)
		problem(w, status, code)
		return
	}
	// A successful release is the cleanup boundary used before the browser
	// rediscovers and reacquires. Do not acknowledge it while the exact old
	// handler can still own an SG_IO or broker lease.
	if err := s.revokeLeaseAndWait(r.Context(), leaseID); err != nil {
		problem(w, http.StatusServiceUnavailable, "release_incomplete")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) revokeLease(leaseID string) {
	if leaseID == "" {
		return
	}
	s.socket.RevokeLease(leaseID)
}

func (s *Server) revokeLeaseAndWait(ctx context.Context, leaseID string) error {
	if leaseID == "" {
		return nil
	}
	if err := s.socket.RevokeLeaseAndWait(ctx, leaseID); err != nil {
		return err
	}
	return s.store.WaitForSocketTeardown(ctx, leaseID)
}

func (s *Server) diagnostics(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.authorize(r); !ok {
		problem(w, http.StatusUnauthorized, "not_paired")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"device": control.DriveID, "backend": s.device.Backend, "payload_persistence": false,
	})
}

func (s *Server) web(w http.ResponseWriter, r *http.Request) {
	if s.serveBrowserDebugPage(w, r) {
		return
	}
	if r.URL.Path != "/" && r.URL.Path != "/app.js" && r.URL.Path != "/app.css" &&
		r.URL.Path != "/licenses.html" && r.URL.Path != "/licenses.css" &&
		r.URL.Path != "/laserweb.png" && r.URL.Path != "/idle-screensaver.js" &&
		r.URL.Path != "/debug-overlay.js" && r.URL.Path != "/bluray-video-mode.js" &&
		r.URL.Path != "/scsi-protocol.js" && r.URL.Path != "/scsi-worker.js" &&
		r.URL.Path != "/scsi-mailbox.js" && r.URL.Path != "/scsi-device.js" &&
		r.URL.Path != "/read-buffer.js" && r.URL.Path != "/read-worker.js" &&
		r.URL.Path != "/sector-device.js" && r.URL.Path != "/media-probe.js" &&
		r.URL.Path != "/media-worker.js" && r.URL.Path != "/wasm-sector-bridge.js" &&
		r.URL.Path != "/bluray-probe.js" && r.URL.Path != "/bluray-smoke.mjs" &&
		r.URL.Path != "/bluray-smoke.wasm" && r.URL.Path != "/bluray-player.js" &&
		r.URL.Path != "/bluray-player.mjs" && r.URL.Path != "/bluray-player.wasm" &&
		r.URL.Path != "/ffmpeg-h264-decoder.js" &&
		r.URL.Path != "/ffmpeg-h264-decoder.mjs" &&
		r.URL.Path != "/ffmpeg-h264-decoder.wasm" &&
		r.URL.Path != "/ffmpeg-video-decoder.js" &&
		r.URL.Path != "/ffmpeg-video-decoder.mjs" &&
		r.URL.Path != "/ffmpeg-video-decoder.wasm" &&
		r.URL.Path != "/native-video-worker.js" && r.URL.Path != "/native-video-fullscreen.js" &&
		r.URL.Path != "/bundled-video-output.js" && r.URL.Path != "/fragmented-mp4.js" && r.URL.Path != "/bundled-audio-encoder.js" &&
		r.URL.Path != "/hevc-picture-order.js" &&
		r.URL.Path != "/playback-output.js" &&
		r.URL.Path != "/playback-filter.js" && r.URL.Path != "/playback-filter-ui.js" &&
		r.URL.Path != "/ios-fullscreen.js" && r.URL.Path != "/native-video-output.js" && r.URL.Path != "/playback-buffer.js" && r.URL.Path != "/playback-health.js" && r.URL.Path != "/dvd-video-output.js" && r.URL.Path != "/dvd-player.js" && r.URL.Path != "/dvd-player.mjs" &&
		r.URL.Path != "/dvd-player.wasm" {
		http.NotFound(w, r)
		return
	}
	// WebAssembly streaming compilation and module imports both require an
	// authoritative MIME type when nosniff is enabled. Do not depend on the
	// host's mime.types database for the generated player pair.
	switch r.URL.Path {
	case "/read-buffer.js", "/read-worker.js", "/debug-overlay.js", "/bluray-video-mode.js", "/bluray-probe.js", "/bluray-smoke.mjs",
		"/bluray-player.js", "/bluray-player.mjs",
		"/ffmpeg-h264-decoder.js", "/ffmpeg-h264-decoder.mjs",
		"/ffmpeg-video-decoder.js", "/ffmpeg-video-decoder.mjs",
		"/native-video-worker.js", "/native-video-fullscreen.js",
		"/bundled-video-output.js", "/fragmented-mp4.js", "/bundled-audio-encoder.js",
		"/hevc-picture-order.js",
		"/playback-output.js",
		"/playback-filter.js", "/playback-filter-ui.js",
		"/ios-fullscreen.js", "/native-video-output.js", "/playback-buffer.js", "/playback-health.js", "/dvd-video-output.js", "/dvd-player.js", "/dvd-player.mjs":
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	case "/bluray-smoke.wasm", "/bluray-player.wasm", "/ffmpeg-h264-decoder.wasm",
		"/ffmpeg-video-decoder.wasm",
		"/dvd-player.wasm":
		w.Header().Set("Content-Type", "application/wasm")
	case "/laserweb.png":
		w.Header().Set("Content-Type", "image/png")
	case "/licenses.html":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
	case "/licenses.css":
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
	}
	s.static.ServeHTTP(w, r)
}

func (s *Server) authorize(r *http.Request) (control.Session, bool) {
	var sessionID string
	count := 0
	for _, cookie := range r.Cookies() {
		if cookie.Name == s.cookieName {
			sessionID = cookie.Value
			count++
		}
	}
	if count != 1 {
		return control.Session{}, false
	}
	session, err := s.store.Authenticate(sessionID)
	return session, err == nil
}

func (s *Server) authorizeMutation(r *http.Request) (control.Session, bool) {
	if !s.sameOrigin(r) {
		return control.Session{}, false
	}
	session, ok := s.authorize(r)
	tokens := headerValues(r.Header, csrfHeader)
	if !ok || len(tokens) != 1 || len(tokens[0]) != len(session.CSRF) ||
		subtle.ConstantTimeCompare([]byte(tokens[0]), []byte(session.CSRF)) != 1 {
		return control.Session{}, false
	}
	return session, true
}

func (s *Server) sameOrigin(r *http.Request) bool {
	origins := headerValues(r.Header, "Origin")
	fetchSites := headerValues(r.Header, "Sec-Fetch-Site")
	return r.Host == s.host && len(origins) == 1 && origins[0] == s.origin &&
		len(fetchSites) <= 1 && (len(fetchSites) == 0 || fetchSites[0] == "same-origin")
}

func headerValues(header http.Header, name string) []string {
	var values []string
	for key, candidates := range header {
		if strings.EqualFold(key, name) {
			values = append(values, candidates...)
		}
	}
	return values
}

func (s *Server) allowPairAttempt() bool {
	s.pairMu.Lock()
	defer s.pairMu.Unlock()
	now := s.now()
	if s.pairWindow.IsZero() || now.Sub(s.pairWindow) >= time.Minute {
		s.pairWindow = now
		s.pairCount = 0
	}
	if s.pairCount >= s.pairBurst {
		return false
	}
	s.pairCount++
	return true
}

func decodeJSON(r *http.Request, target any) error {
	contentTypes := headerValues(r.Header, "Content-Type")
	if len(contentTypes) != 1 {
		return errors.New("exactly one content type is required")
	}
	mediaType, _, err := mime.ParseMediaType(contentTypes[0])
	if err != nil || mediaType != "application/json" {
		return errors.New("content type must be application/json")
	}
	reader := http.MaxBytesReader(nil, r.Body, maxJSONBody)
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("request must contain one JSON value")
	}
	return nil
}

func controlProblem(err error) (int, string) {
	switch {
	case errors.Is(err, control.ErrAuthentication), errors.Is(err, control.ErrCSRF):
		return http.StatusForbidden, "not_authorized"
	case errors.Is(err, control.ErrGeneration):
		return http.StatusConflict, "generation_changed"
	case errors.Is(err, control.ErrDriveBusy):
		return http.StatusConflict, "drive_busy"
	case errors.Is(err, control.ErrLease), errors.Is(err, control.ErrSocketBound):
		return http.StatusConflict, "lease_invalid"
	case errors.Is(err, control.ErrTakeover):
		return http.StatusBadRequest, "invalid_request"
	default:
		return http.StatusInternalServerError, "internal_error"
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func problem(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "about:blank", "title": http.StatusText(status), "status": status, "code": code,
	})
}
