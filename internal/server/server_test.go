package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"laserweb/internal/control"
)

const (
	testOrigin   = "https://laserweb.test"
	testPairCode = "correct horse battery staple"
)

type testClock struct {
	now time.Time
}

func (c *testClock) Now() time.Time              { return c.now }
func (c *testClock) Advance(delta time.Duration) { c.now = c.now.Add(delta) }

type sequenceReader struct {
	next byte
}

func (r *sequenceReader) Read(p []byte) (int, error) {
	for index := range p {
		p[index] = r.next
		r.next++
	}
	return len(p), nil
}

type testEnvironment struct {
	server  *Server
	handler http.Handler
	store   *control.Store
	clock   *testClock
	origin  string
	host    string
	devHTTP bool
}

type pairedClient struct {
	cookie *http.Cookie
	csrf   string
}

type recordingLeaseRevoker struct {
	leases []string
	closed func(string)
	serve  func(http.ResponseWriter, *http.Request)
}

func (r *recordingLeaseRevoker) ServeHTTP(w http.ResponseWriter, request *http.Request) {
	if r.serve != nil {
		r.serve(w, request)
	}
}

func (r *recordingLeaseRevoker) RevokeLease(leaseID string) {
	r.leases = append(r.leases, leaseID)
}

func (r *recordingLeaseRevoker) RevokeLeaseAndWait(_ context.Context, leaseID string) error {
	r.RevokeLease(leaseID)
	if r.closed != nil {
		r.closed(leaseID)
	}
	return nil
}

type blockingLeaseRevoker struct {
	entered chan string
	release chan struct{}
}

func (*blockingLeaseRevoker) ServeHTTP(http.ResponseWriter, *http.Request) {}

func (*blockingLeaseRevoker) RevokeLease(string) {}

func (r *blockingLeaseRevoker) RevokeLeaseAndWait(ctx context.Context, leaseID string) error {
	r.entered <- leaseID
	select {
	case <-r.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func testGeneration(seed byte) control.Generation {
	var generation control.Generation
	for index := range generation {
		generation[index] = seed + byte(index)
	}
	return generation
}

func newTestEnvironment(t *testing.T, origin string, devHTTP bool, pairBurst int) *testEnvironment {
	return newTestEnvironmentWithOptions(t, origin, devHTTP, pairBurst, nil)
}

func newTestEnvironmentWithOptions(t *testing.T, origin string, devHTTP bool, pairBurst int, configure func(*Options)) *testEnvironment {
	t.Helper()
	clock := &testClock{now: time.Date(2026, time.September, 4, 12, 0, 0, 0, time.UTC)}
	store, err := control.New(control.Options{
		PairCode:   testPairCode,
		Origin:     origin,
		Generation: testGeneration(1),
		Random:     &sequenceReader{next: 1},
		Now:        clock.Now,
		PairTTL:    5 * time.Minute,
		SessionTTL: time.Hour,
		LeaseTTL:   time.Minute,
		TicketTTL:  10 * time.Second,
	})
	if err != nil {
		t.Fatalf("control.New() error = %v", err)
	}
	parsedHost := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	options := Options{
		Origin: origin,
		Store:  store,
		Socket: &recordingLeaseRevoker{serve: func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		}},
		DevHTTP:   devHTTP,
		Now:       clock.Now,
		PairBurst: pairBurst,
	}
	if configure != nil {
		configure(&options)
	}
	server, err := New(options)
	if err != nil {
		t.Fatalf("server.New() error = %v", err)
	}
	return &testEnvironment{
		server: server, handler: server.Handler(), store: store, clock: clock,
		origin: origin, host: parsedHost, devHTTP: devHTTP,
	}
}

func (environment *testEnvironment) request(method, path string, body io.Reader) *http.Request {
	request := httptest.NewRequest(method, environment.origin+path, body)
	request.Host = environment.host
	return request
}

func (environment *testEnvironment) sameOrigin(request *http.Request) {
	request.Header.Set("Origin", environment.origin)
	request.Header.Set("Sec-Fetch-Site", "same-origin")
}

func (environment *testEnvironment) serve(request *http.Request) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	environment.handler.ServeHTTP(recorder, request)
	return recorder
}

func (environment *testEnvironment) pair(t *testing.T) pairedClient {
	t.Helper()
	return environment.pairWithBody(t, fmt.Sprintf(`{"code":%q}`, testPairCode))
}

func (environment *testEnvironment) pairWithBody(t *testing.T, body string) pairedClient {
	t.Helper()
	request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(body))
	environment.sameOrigin(request)
	request.Header.Set("Content-Type", "application/json; charset=utf-8")
	response := environment.serve(request)
	if response.Code != http.StatusOK {
		t.Fatalf("pair status = %d, body = %s", response.Code, response.Body.String())
	}
	var payload struct {
		CSRF      string    `json:"csrf_token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	decodeResponse(t, response, &payload)
	if payload.CSRF == "" {
		t.Fatal("pair response has empty CSRF token")
	}
	cookies := response.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("pair cookie count = %d, want 1", len(cookies))
	}
	return pairedClient{cookie: cookies[0], csrf: payload.CSRF}
}

func (environment *testEnvironment) authenticatedRequest(method, path string, body io.Reader, client pairedClient, mutation bool) *http.Request {
	request := environment.request(method, path, body)
	request.AddCookie(client.cookie)
	if mutation {
		environment.sameOrigin(request)
		request.Header.Set(csrfHeader, client.csrf)
	}
	return request
}

func decodeResponse(t *testing.T, response *httptest.ResponseRecorder, target any) {
	t.Helper()
	if err := json.NewDecoder(response.Body).Decode(target); err != nil {
		t.Fatalf("decode response %q: %v", response.Body.String(), err)
	}
}

func assertProblem(t *testing.T, response *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if response.Code != status {
		t.Fatalf("status = %d, want %d; body = %s", response.Code, status, response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); got != "application/problem+json" {
		t.Fatalf("Content-Type = %q, want application/problem+json", got)
	}
	var payload struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Status int    `json:"status"`
		Code   string `json:"code"`
	}
	decodeResponse(t, response, &payload)
	if payload.Type != "about:blank" || payload.Title != http.StatusText(status) || payload.Status != status || payload.Code != code {
		t.Fatalf("problem = %+v, want status %d and code %q", payload, status, code)
	}
}

func TestNewValidationAndDefaults(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	valid := Options{Origin: testOrigin, Store: environment.store, Socket: &recordingLeaseRevoker{}}

	tests := []struct {
		name    string
		options Options
	}{
		{name: "missing store", options: func() Options { o := valid; o.Store = nil; return o }()},
		{name: "missing socket", options: func() Options { o := valid; o.Socket = nil; return o }()},
		{name: "socket cannot wait for teardown", options: func() Options { o := valid; o.Socket = http.NotFoundHandler(); return o }()},
		{name: "malformed origin", options: func() Options { o := valid; o.Origin = ":"; return o }()},
		{name: "missing host", options: func() Options { o := valid; o.Origin = "https:"; return o }()},
		{name: "path", options: func() Options { o := valid; o.Origin = testOrigin + "/app"; return o }()},
		{name: "root path", options: func() Options { o := valid; o.Origin = testOrigin + "/"; return o }()},
		{name: "query", options: func() Options { o := valid; o.Origin = testOrigin + "?mode=x"; return o }()},
		{name: "fragment", options: func() Options { o := valid; o.Origin = testOrigin + "#x"; return o }()},
		{name: "empty query", options: func() Options { o := valid; o.Origin = testOrigin + "?"; return o }()},
		{name: "HTTP outside development", options: func() Options { o := valid; o.Origin = "http://laserweb.test"; return o }()},
		{name: "unsupported scheme", options: func() Options { o := valid; o.Origin = "ftp://laserweb.test"; o.DevHTTP = true; return o }()},
		{name: "named dev origin", options: func() Options { o := valid; o.Origin = "http://localhost:8080"; o.DevHTTP = true; return o }()},
		{name: "unknown backend", options: func() Options {
			o := valid
			o.Device = DeviceInfo{Backend: "other", Vendor: "V", Model: "M", MaxDataInBytes: 2048}
			return o
		}()},
		{name: "fake mismatch", options: func() Options {
			o := valid
			o.Device = DeviceInfo{Backend: "sgio", Vendor: "V", Model: "M", MaxDataInBytes: 2048, Fake: true}
			return o
		}()},
		{name: "empty display metadata", options: func() Options {
			o := valid
			o.Device = DeviceInfo{Backend: "sgio", MaxDataInBytes: 2048}
			return o
		}()},
		{name: "unaligned data maximum", options: func() Options {
			o := valid
			o.Device = DeviceInfo{Backend: "sgio", Vendor: "V", Model: "M", MaxDataInBytes: 2049}
			return o
		}()},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := New(test.options)
			if err == nil || got != nil {
				t.Fatalf("New() = (%v, %v), want nil and error", got, err)
			}
		})
	}

	got, err := New(valid)
	if err != nil {
		t.Fatalf("New(valid) error = %v", err)
	}
	if got.now == nil || got.pairBurst != 5 || got.cookieName != "__Host-laserweb" || got.host != "laserweb.test" ||
		got.trustedHomeAutoPair || got.device.Backend != "fake" || !got.device.Fake || got.device.MaxDataInBytes != 128*1024 {
		t.Fatalf("New(valid) defaults are wrong: %+v", got)
	}
	devOptions := valid
	devOptions.Origin = "http://127.0.0.1:8080"
	devOptions.DevHTTP = true
	devOptions.PairBurst = 9
	devOptions.Now = environment.clock.Now
	devOptions.TrustedHomeAutoPair = true
	dev, err := New(devOptions)
	if err != nil {
		t.Fatalf("New(dev) error = %v", err)
	}
	if dev.cookieName != "laserweb_dev" || dev.host != "127.0.0.1:8080" || dev.pairBurst != 9 ||
		!dev.trustedHomeAutoPair || dev.now() != environment.clock.Now() {
		t.Fatalf("New(dev) did not preserve options: %+v", dev)
	}
	if !strings.Contains(dev.csp(), "connect-src 'self' ws://127.0.0.1:8080") {
		t.Fatalf("development CSP = %q", dev.csp())
	}
}

func TestPhysicalDeviceMetadataIsReported(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	physical, err := New(Options{
		Origin: testOrigin,
		Store:  environment.store,
		Socket: &recordingLeaseRevoker{},
		Device: DeviceInfo{
			Backend: "sgio", Vendor: "ACME", Model: "BD-RE", MaxDataInBytes: 64 * 1024,
		},
	})
	if err != nil {
		t.Fatalf("New(physical) error = %v", err)
	}
	environment.server = physical
	environment.handler = environment.server.Handler()
	client := environment.pair(t)

	capabilities := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/capabilities", nil, client, false))
	var caps struct {
		Maximum uint32 `json:"max_data_in_bytes"`
		Fake    bool   `json:"fake_device"`
	}
	decodeResponse(t, capabilities, &caps)
	if caps.Maximum != 64*1024 || caps.Fake {
		t.Fatalf("physical capabilities = %+v", caps)
	}

	drives := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/drives", nil, client, false))
	var inventory struct {
		Drives []struct {
			Vendor string `json:"vendor"`
			Model  string `json:"model"`
		} `json:"drives"`
	}
	decodeResponse(t, drives, &inventory)
	if len(inventory.Drives) != 1 || inventory.Drives[0].Vendor != "ACME" || inventory.Drives[0].Model != "BD-RE" {
		t.Fatalf("physical inventory = %+v", inventory)
	}

	diagnostics := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/diagnostics", nil, client, false))
	var diag struct {
		Backend string `json:"backend"`
	}
	decodeResponse(t, diagnostics, &diag)
	if diag.Backend != "sgio" {
		t.Fatalf("physical diagnostics = %+v", diag)
	}
}

func TestRevokeLeaseNotification(t *testing.T) {
	revoker := &recordingLeaseRevoker{}
	server := &Server{socket: revoker}
	server.revokeLease("")
	server.revokeLease("lease-1")
	if len(revoker.leases) != 1 || revoker.leases[0] != "lease-1" {
		t.Fatalf("revoked leases = %v", revoker.leases)
	}
}

func TestSecurityHeadersStaticHealthHostAndRouting(t *testing.T) {
	socketCalls := 0
	var socketDrive string
	environment := newTestEnvironment(t, testOrigin, false, 0)
	environment.server.socket = &recordingLeaseRevoker{serve: func(w http.ResponseWriter, request *http.Request) {
		socketCalls++
		socketDrive = request.PathValue("drive")
		w.WriteHeader(http.StatusTeapot)
	}}
	environment.handler = environment.server.Handler()

	response := environment.serve(environment.request(http.MethodGet, "/", nil))
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "LASERWEB") {
		t.Fatalf("GET / = %d %q", response.Code, response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/html") {
		t.Fatalf("index Content-Type = %q", got)
	}
	if got := response.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("index Cache-Control = %q", got)
	}
	headers := map[string]string{
		"X-Content-Type-Options":       "nosniff",
		"Referrer-Policy":              "no-referrer",
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Embedder-Policy": "require-corp",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Permissions-Policy":           "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		"Content-Security-Policy":      environment.server.csp(),
	}
	for name, want := range headers {
		if got := response.Header().Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if !strings.Contains(response.Header().Get("Content-Security-Policy"), "connect-src 'self' wss://laserweb.test") {
		t.Errorf("production CSP lacks WSS origin: %q", response.Header().Get("Content-Security-Policy"))
	}
	if !strings.Contains(response.Header().Get("Content-Security-Policy"), "script-src 'self' 'wasm-unsafe-eval'") {
		t.Errorf("production CSP does not permit same-origin WebAssembly: %q", response.Header().Get("Content-Security-Policy"))
	}

	for _, asset := range []struct {
		path        string
		contentType string
		contains    string
	}{
		{path: "/app.js", contentType: "text/javascript", contains: "new Worker"},
		{path: "/app.css", contentType: "text/css", contains: "body"},
		{path: "/licenses.html", contentType: "text/html", contains: "Third-party software licenses"},
		{path: "/licenses.css", contentType: "text/css", contains: ".component"},
		{path: "/idle-screensaver.js", contentType: "text/javascript", contains: "createIdleScreensaver"},
		{path: "/debug-overlay.js", contentType: "text/javascript", contains: "createDebugOverlay"},
		{path: "/bluray-video-mode.js", contentType: "text/javascript", contains: "conventionalBlurayVideoModes"},
		{path: "/scsi-protocol.js", contentType: "text/javascript", contains: "class V1ClientState"},
		{path: "/scsi-worker.js", contentType: "text/javascript", contains: "laserweb.scsi.v1"},
		{path: "/scsi-mailbox.js", contentType: "text/javascript", contains: "class ScsiMailbox"},
		{path: "/scsi-device.js", contentType: "text/javascript", contains: "class ScsiDevice"},
		{path: "/read-buffer.js", contentType: "text/javascript", contains: "class BufferedSectorDevice"},
		{path: "/read-worker.js", contentType: "text/javascript", contains: "read-buffer-init"},
		{path: "/sector-device.js", contentType: "text/javascript", contains: "class SectorDevice"},
		{path: "/media-probe.js", contentType: "text/javascript", contains: "probeMedia"},
		{path: "/media-worker.js", contentType: "text/javascript", contains: "arm-sector-proof"},
		{path: "/wasm-sector-bridge.js", contentType: "text/javascript", contains: "createSectorReadBlocksHook"},
		{path: "/bluray-player.js", contentType: "text/javascript", contains: "createBlurayPlayer"},
		{path: "/ffmpeg-h264-decoder.js", contentType: "text/javascript", contains: "createFFmpegH264Decoder"},
		{path: "/ffmpeg-video-decoder.js", contentType: "text/javascript", contains: "createFFmpegVideoDecoder"},
		{path: "/dvd-player.js", contentType: "text/javascript", contains: "createDVDPlayer"},
	} {
		t.Run(asset.path, func(t *testing.T) {
			got := environment.serve(environment.request(http.MethodGet, asset.path, nil))
			if got.Code != http.StatusOK || !strings.HasPrefix(got.Header().Get("Content-Type"), asset.contentType) || !strings.Contains(got.Body.String(), asset.contains) {
				t.Fatalf("GET %s = status %d, type %q, body %q", asset.path, got.Code, got.Header().Get("Content-Type"), got.Body.String())
			}
			if got.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("GET %s cache = %q, want no-store", asset.path, got.Header().Get("Cache-Control"))
			}
		})
	}
	logo := environment.serve(environment.request(http.MethodGet, "/laserweb.png", nil))
	if logo.Code != http.StatusOK || logo.Header().Get("Content-Type") != "image/png" ||
		!bytes.HasPrefix(logo.Body.Bytes(), []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatalf("GET /laserweb.png = status %d, type %q, valid PNG=%t",
			logo.Code, logo.Header().Get("Content-Type"), bytes.HasPrefix(logo.Body.Bytes(), []byte("\x89PNG\r\n\x1a\n")))
	}
	appAsset := environment.serve(environment.request(http.MethodGet, "/app.js", nil)).Body.String()
	workerAsset := environment.serve(environment.request(http.MethodGet, "/scsi-worker.js", nil)).Body.String()
	mailboxAsset := environment.serve(environment.request(http.MethodGet, "/scsi-mailbox.js", nil)).Body.String()
	scsiDeviceAsset := environment.serve(environment.request(http.MethodGet, "/scsi-device.js", nil)).Body.String()
	sectorAsset := environment.serve(environment.request(http.MethodGet, "/sector-device.js", nil)).Body.String()
	mediaAsset := environment.serve(environment.request(http.MethodGet, "/media-worker.js", nil)).Body.String()
	dvdAdapterAsset := environment.serve(environment.request(http.MethodGet, "/dvd-player.js", nil))
	if strings.Contains(appAsset, "new WebSocket") || !strings.Contains(appAsset, "new Worker") ||
		!strings.Contains(workerAsset, "new WebSocket") || !strings.Contains(workerAsset, "./scsi-protocol.js") {
		t.Fatal("static browser bundle does not preserve Worker-owned WebSocket architecture")
	}
	if strings.Contains(appAsset, "dataPrefix") || strings.Contains(appAsset, "sense: hex") ||
		strings.Contains(appAsset, "epoch: message.sessionEpoch") || strings.Contains(appAsset, "cdb: message.cdb") ||
		strings.Contains(appAsset, "id: message.messageID") ||
		!strings.Contains(appAsset, "new Uint8Array(message.payload).fill(0)") {
		t.Fatal("manual browser diagnostics must not retain or log payload bytes or protocol identifiers")
	}
	if strings.Contains(mailboxAsset, "Atomics.wait") || strings.Contains(workerAsset, "Atomics.wait") {
		t.Fatal("mailbox and transport Worker must not block the transport event loop")
	}
	if !strings.Contains(sectorAsset, "Atomics.wait") || !strings.Contains(scsiDeviceAsset, "Atomics.wait") ||
		strings.Contains(mediaAsset, "new WebSocket") {
		t.Fatal("media-side devices must retain the synchronous boundary without owning WebSocket")
	}
	if !strings.Contains(mediaAsset, `"./dvd-player.js"`) ||
		!strings.Contains(mediaAsset, `"./dvd-player.mjs"`) ||
		!strings.Contains(mediaAsset, `"./ffmpeg-h264-decoder.js"`) ||
		!strings.Contains(mediaAsset, `"./ffmpeg-h264-decoder.mjs"`) ||
		!strings.Contains(mediaAsset, `"./ffmpeg-video-decoder.js"`) ||
		!strings.Contains(mediaAsset, `"./ffmpeg-video-decoder.mjs"`) ||
		dvdAdapterAsset.Header().Get("Content-Type") != "text/javascript; charset=utf-8" {
		t.Fatal("media Worker DVD imports and adapter MIME type do not resolve at the same-origin web root")
	}
	if !strings.Contains(response.Body.String(), `<script type="module" src="/app.js"></script>`) {
		t.Fatal("index does not load the main script as an ES module")
	}
	if !strings.Contains(response.Body.String(), `<a class="license-link player-chrome" href="/licenses.html">Licenses</a>`) {
		t.Fatal("player chrome does not link to the third-party license page")
	}
	licensePage := environment.serve(environment.request(http.MethodGet, "/licenses.html", nil)).Body.String()
	for _, required := range []string{
		`href="https://go.dev/"`,
		`href="https://github.com/coder/websocket"`,
		`href="https://code.videolan.org/videolan/libdvdread"`,
		`href="https://code.videolan.org/videolan/libdvdnav"`,
		`href="https://ffmpeg.org/"`,
		`href="https://ijg.org/"`,
		`href="https://code.videolan.org/videolan/libbluray"`,
		`href="https://code.videolan.org/videolan/libudfread"`,
		`href="https://asm.ow2.io/"`,
		`href="https://emscripten.org/"`,
		`href="https://musl.libc.org/"`,
		`href="https://gee.cs.oswego.edu/dl/html/malloc.html"`,
		"Copyright 2009 The Go Authors",
		"Permission to use, copy, modify, and distribute this software",
		"GNU GENERAL PUBLIC LICENSE",
		"GNU LESSER GENERAL PUBLIC LICENSE",
		"Independent JPEG Group's software",
		"musl as a whole is licensed under the following standard MIT license",
		"released to the public domain",
	} {
		if !strings.Contains(licensePage, required) {
			t.Errorf("third-party license page lacks %q", required)
		}
	}

	notFound := environment.serve(environment.request(http.MethodGet, "/missing", nil))
	if notFound.Code != http.StatusNotFound {
		t.Fatalf("missing static status = %d, want 404", notFound.Code)
	}

	health := environment.request(http.MethodGet, "/healthz", nil)
	health.Host = "health-check.invalid"
	healthResponse := environment.serve(health)
	if healthResponse.Code != http.StatusOK || healthResponse.Body.String() != "ok\n" || healthResponse.Header().Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Fatalf("health response = %d, %q, %q", healthResponse.Code, healthResponse.Body.String(), healthResponse.Header().Get("Content-Type"))
	}

	denied := environment.request(http.MethodGet, "/api/v1/capabilities", nil)
	denied.Host = "evil.test"
	assertProblem(t, environment.serve(denied), http.StatusBadRequest, "host_denied")
	withQuery := environment.request(http.MethodGet, "/api/v1/capabilities?unexpected=1", nil)
	assertProblem(t, environment.serve(withQuery), http.StatusBadRequest, "invalid_request")

	socket := environment.serve(environment.request(http.MethodGet, "/ws/v1/drives/drive0/scsi", nil))
	if socket.Code != http.StatusTeapot || socketCalls != 1 || socketDrive != control.DriveID {
		t.Fatalf("socket dispatch = status %d, calls %d, drive %q", socket.Code, socketCalls, socketDrive)
	}
	wrongMethod := environment.serve(environment.request(http.MethodPost, "/ws/v1/drives/drive0/scsi", nil))
	if wrongMethod.Code != http.StatusMethodNotAllowed || socketCalls != 1 {
		t.Fatalf("wrong-method socket = status %d, calls %d", wrongMethod.Code, socketCalls)
	}
}

func TestEmbeddedWASMArtifacts(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)

	for _, artifact := range []struct {
		path        string
		contentType string
	}{
		{path: "/ios-fullscreen.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/native-video-output.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/native-video-worker.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/native-video-fullscreen.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/bundled-video-output.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/fragmented-mp4.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/hevc-picture-order.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/bundled-audio-encoder.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/playback-output.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/playback-filter.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/playback-filter-ui.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/playback-buffer.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/playback-health.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/dvd-video-output.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/bluray-probe.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/bluray-smoke.mjs", contentType: "text/javascript; charset=utf-8"},
		{path: "/bluray-smoke.wasm", contentType: "application/wasm"},
		{path: "/bluray-player.mjs", contentType: "text/javascript; charset=utf-8"},
		{path: "/bluray-player.wasm", contentType: "application/wasm"},
		{path: "/ffmpeg-h264-decoder.mjs", contentType: "text/javascript; charset=utf-8"},
		{path: "/ffmpeg-h264-decoder.wasm", contentType: "application/wasm"},
		{path: "/ffmpeg-video-decoder.mjs", contentType: "text/javascript; charset=utf-8"},
		{path: "/ffmpeg-video-decoder.wasm", contentType: "application/wasm"},
		{path: "/dvd-player.mjs", contentType: "text/javascript; charset=utf-8"},
		{path: "/dvd-player.wasm", contentType: "application/wasm"},
	} {
		t.Run(artifact.path, func(t *testing.T) {
			embedded, err := webFiles.ReadFile("web" + artifact.path)
			if err != nil {
				t.Fatalf("read embedded %s: %v", artifact.path, err)
			}
			if len(embedded) == 0 {
				t.Fatalf("embedded %s is empty", artifact.path)
			}

			response := environment.serve(environment.request(http.MethodGet, artifact.path, nil))
			if response.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, body = %q", artifact.path, response.Code, response.Body.String())
			}
			if got := response.Header().Get("Content-Type"); got != artifact.contentType {
				t.Fatalf("GET %s Content-Type = %q, want %q", artifact.path, got, artifact.contentType)
			}
			if got := response.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("GET %s Cache-Control = %q, want no-store", artifact.path, got)
			}
			if got := response.Header().Get("Content-Security-Policy"); got != environment.server.csp() {
				t.Fatalf("GET %s CSP = %q, want %q", artifact.path, got, environment.server.csp())
			}
			if response.Header().Get("X-Content-Type-Options") != "nosniff" ||
				response.Header().Get("Cross-Origin-Opener-Policy") != "same-origin" ||
				response.Header().Get("Cross-Origin-Embedder-Policy") != "require-corp" ||
				response.Header().Get("Cross-Origin-Resource-Policy") != "same-origin" {
				t.Fatalf("GET %s lacks the isolated same-origin response headers", artifact.path)
			}
			if !bytes.Equal(response.Body.Bytes(), embedded) {
				t.Fatalf("GET %s did not return the exact embedded artifact", artifact.path)
			}
		})
	}

	module := environment.serve(environment.request(http.MethodGet, "/dvd-player.mjs", nil)).Body.String()
	if !strings.Contains(module, `new URL("dvd-player.wasm",import.meta.url).href`) ||
		!strings.Contains(module, "_laserweb_dvd_player_open") {
		t.Fatal("generated module does not load its sibling WASM or expose the DVD ABI")
	}
	wasm := environment.serve(environment.request(http.MethodGet, "/dvd-player.wasm", nil)).Body.Bytes()
	if len(wasm) < 8 || !bytes.Equal(wasm[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		t.Fatalf("generated module lacks WASM magic: % x", wasm[:min(len(wasm), 8)])
	}

	blurayModule := environment.serve(environment.request(http.MethodGet, "/bluray-smoke.mjs", nil)).Body.String()
	if !strings.Contains(blurayModule, `new URL("bluray-smoke.wasm",import.meta.url).href`) ||
		!strings.Contains(blurayModule, "_laserweb_bluray_disc_probe") {
		t.Fatal("generated Blu-ray module does not load its sibling WASM or expose the probe ABI")
	}
	blurayWASM := environment.serve(environment.request(http.MethodGet, "/bluray-smoke.wasm", nil)).Body.Bytes()
	if len(blurayWASM) < 8 || !bytes.Equal(blurayWASM[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		t.Fatalf("generated Blu-ray module lacks WASM magic: % x", blurayWASM[:min(len(blurayWASM), 8)])
	}

	blurayPlayerModule := environment.serve(environment.request(http.MethodGet, "/bluray-player.mjs", nil)).Body.String()
	if !strings.Contains(blurayPlayerModule, `new URL("bluray-player.wasm",import.meta.url).href`) ||
		!strings.Contains(blurayPlayerModule, "_laserweb_bluray_player_open") ||
		!strings.Contains(blurayPlayerModule, "_laserweb_bluray_player_pump") ||
		!strings.Contains(blurayPlayerModule, "_laserweb_bluray_player_audio_codec") {
		t.Fatal("generated Blu-ray player does not load its sibling WASM or expose the player ABI")
	}
	blurayPlayerWASM := environment.serve(environment.request(http.MethodGet, "/bluray-player.wasm", nil)).Body.Bytes()
	if len(blurayPlayerWASM) < 8 || !bytes.Equal(blurayPlayerWASM[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		t.Fatalf("generated Blu-ray player lacks WASM magic: % x", blurayPlayerWASM[:min(len(blurayPlayerWASM), 8)])
	}

	fallbackModule := environment.serve(environment.request(http.MethodGet, "/ffmpeg-h264-decoder.mjs", nil)).Body.String()
	if !strings.Contains(fallbackModule, `new URL("ffmpeg-h264-decoder.wasm",import.meta.url).href`) ||
		!strings.Contains(fallbackModule, "_laserweb_ffmpeg_h264_decoder_open") ||
		!strings.Contains(fallbackModule, "_laserweb_ffmpeg_h264_decoder_receive") {
		t.Fatal("generated FFmpeg H.264 fallback does not load its sibling WASM or expose the decoder ABI")
	}
	fallbackWASM := environment.serve(environment.request(http.MethodGet, "/ffmpeg-h264-decoder.wasm", nil)).Body.Bytes()
	if len(fallbackWASM) < 8 || !bytes.Equal(fallbackWASM[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		t.Fatalf("generated FFmpeg H.264 fallback lacks WASM magic: % x", fallbackWASM[:min(len(fallbackWASM), 8)])
	}

	videoFallbackModule := environment.serve(environment.request(http.MethodGet, "/ffmpeg-video-decoder.mjs", nil)).Body.String()
	if !strings.Contains(videoFallbackModule, `new URL("ffmpeg-video-decoder.wasm",import.meta.url).href`) ||
		!strings.Contains(videoFallbackModule, "_laserweb_ffmpeg_video_decoder_open") ||
		!strings.Contains(videoFallbackModule, "_laserweb_ffmpeg_video_decoder_receive") {
		t.Fatal("generated FFmpeg video fallback does not load its sibling WASM or expose the decoder ABI")
	}
	videoFallbackWASM := environment.serve(environment.request(http.MethodGet, "/ffmpeg-video-decoder.wasm", nil)).Body.Bytes()
	if len(videoFallbackWASM) < 8 || !bytes.Equal(videoFallbackWASM[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		t.Fatalf("generated FFmpeg video fallback lacks WASM magic: % x", videoFallbackWASM[:min(len(videoFallbackWASM), 8)])
	}
}

func TestPairRequiresExactOriginAndFetchMetadata(t *testing.T) {
	tests := []struct {
		name     string
		mutate   func(*http.Request)
		status   int
		code     string
		succeeds bool
	}{
		{name: "same origin with metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Set("Sec-Fetch-Site", "same-origin")
		}, succeeds: true},
		{name: "same origin without metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
		}, succeeds: true},
		{name: "missing origin", mutate: func(*http.Request) {}, status: http.StatusForbidden, code: "pairing_failed"},
		{name: "different origin", mutate: func(request *http.Request) {
			request.Header.Set("Origin", "https://evil.test")
		}, status: http.StatusForbidden, code: "pairing_failed"},
		{name: "cross site fetch", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Set("Sec-Fetch-Site", "cross-site")
		}, status: http.StatusForbidden, code: "pairing_failed"},
		{name: "duplicate origin", mutate: func(request *http.Request) {
			request.Header.Add("Origin", testOrigin)
			request.Header.Add("Origin", testOrigin)
		}, status: http.StatusForbidden, code: "pairing_failed"},
		{name: "duplicate fetch metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Add("Sec-Fetch-Site", "same-origin")
			request.Header.Add("Sec-Fetch-Site", "same-origin")
		}, status: http.StatusForbidden, code: "pairing_failed"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			environment := newTestEnvironment(t, testOrigin, false, 0)
			request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(fmt.Sprintf(`{"code":%q}`, testPairCode)))
			request.Header.Set("Content-Type", "application/json")
			test.mutate(request)
			response := environment.serve(request)
			if test.succeeds {
				if response.Code != http.StatusOK {
					t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
				}
				return
			}
			assertProblem(t, response, test.status, test.code)
		})
	}
}

func TestTrustedHomeAutoPairRequiresExactOriginAndFetchMetadata(t *testing.T) {
	tests := []struct {
		name     string
		mutate   func(*http.Request)
		succeeds bool
	}{
		{name: "same origin with metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Set("Sec-Fetch-Site", "same-origin")
		}, succeeds: true},
		{name: "same origin without metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
		}, succeeds: true},
		{name: "missing origin", mutate: func(*http.Request) {}},
		{name: "different origin", mutate: func(request *http.Request) {
			request.Header.Set("Origin", "https://evil.test")
		}},
		{name: "cross site fetch", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Set("Sec-Fetch-Site", "cross-site")
		}},
		{name: "duplicate origin", mutate: func(request *http.Request) {
			request.Header.Add("Origin", testOrigin)
			request.Header.Add("Origin", testOrigin)
		}},
		{name: "duplicate fetch metadata", mutate: func(request *http.Request) {
			request.Header.Set("Origin", testOrigin)
			request.Header.Add("Sec-Fetch-Site", "same-origin")
			request.Header.Add("Sec-Fetch-Site", "same-origin")
		}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			environment := newTestEnvironmentWithOptions(t, testOrigin, false, 0, func(options *Options) {
				options.TrustedHomeAutoPair = true
			})
			request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(
				`{"mode":"trusted-home-auto"}`,
			))
			request.Header.Set("Content-Type", "application/json")
			test.mutate(request)
			response := environment.serve(request)
			if test.succeeds {
				if response.Code != http.StatusOK {
					t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
				}
				return
			}
			assertProblem(t, response, http.StatusForbidden, "pairing_failed")
		})
	}
}

func TestTrustedHomeAutoPairAdmissionAndRateLimit(t *testing.T) {
	environment := newTestEnvironmentWithOptions(t, testOrigin, false, 2, func(options *Options) {
		options.TrustedHomeAutoPair = true
	})
	first := environment.pairWithBody(t, `{"mode":"trusted-home-auto"}`)
	second := environment.pairWithBody(t, `{"mode":"trusted-home-auto"}`)
	if first.cookie.Value == second.cookie.Value || first.csrf == second.csrf {
		t.Fatalf("auto-paired sessions share credentials: first=%+v second=%+v", first, second)
	}
	if first.cookie.Name != "__Host-laserweb" || first.cookie.Path != "/" ||
		!first.cookie.Secure || !first.cookie.HttpOnly || first.cookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("auto-pair cookie attributes = %+v", first.cookie)
	}
	if _, err := environment.store.Authenticate(first.cookie.Value); err != nil {
		t.Fatalf("Authenticate(auto-paired session) error = %v", err)
	}

	missingCSRF := environment.request(http.MethodPost, "/api/v1/drives/"+control.DriveID+"/leases", strings.NewReader(
		fmt.Sprintf(`{"expected_generation":%q}`, environment.store.Generation().String()),
	))
	environment.sameOrigin(missingCSRF)
	missingCSRF.Header.Set("Content-Type", "application/json")
	missingCSRF.AddCookie(first.cookie)
	assertProblem(t, environment.serve(missingCSRF), http.StatusForbidden, "not_authorized")

	blocked := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(
		`{"mode":"trusted-home-auto"}`,
	))
	environment.sameOrigin(blocked)
	blocked.Header.Set("Content-Type", "application/json")
	assertProblem(t, environment.serve(blocked), http.StatusForbidden, "pairing_failed")
}

func TestDisabledTrustedHomeAutoPairDoesNotConsumeCodeAllowance(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 1)
	request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(
		`{"mode":"trusted-home-auto"}`,
	))
	environment.sameOrigin(request)
	request.Header.Set("Content-Type", "application/json")
	assertProblem(t, environment.serve(request), http.StatusForbidden, "pairing_failed")
	if environment.server.pairCount != 0 {
		t.Fatalf("disabled auto-pair consumed %d pairing attempts", environment.server.pairCount)
	}
	environment.pair(t)
}

func TestTrustedHomeAutoPairRequestIsStrict(t *testing.T) {
	for name, body := range map[string]string{
		"missing selector":   `{}`,
		"code and mode":      fmt.Sprintf(`{"code":%q,"mode":"trusted-home-auto"}`, testPairCode),
		"code and null mode": fmt.Sprintf(`{"code":%q,"mode":null}`, testPairCode),
		"null mode":          `{"mode":null}`,
		"non-string mode":    `{"mode":true}`,
		"unknown mode":       `{"mode":"other"}`,
		"unknown field":      `{"mode":"trusted-home-auto","extra":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			environment := newTestEnvironmentWithOptions(t, testOrigin, false, 0, func(options *Options) {
				options.TrustedHomeAutoPair = true
			})
			request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(body))
			environment.sameOrigin(request)
			request.Header.Set("Content-Type", "application/json")
			assertProblem(t, environment.serve(request), http.StatusBadRequest, "invalid_request")
		})
	}
}

func TestPairJSONValidationAndFailureConcealment(t *testing.T) {
	tests := []struct {
		name        string
		contentType string
		body        string
		status      int
		code        string
	}{
		{name: "missing content type", body: `{"code":"x"}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "wrong content type", contentType: "text/plain", body: `{"code":"x"}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "empty body", contentType: "application/json", status: http.StatusBadRequest, code: "invalid_request"},
		{name: "malformed JSON", contentType: "application/json", body: `{`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "unknown field", contentType: "application/json", body: `{"code":"x","extra":true}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "second value", contentType: "application/json", body: `{"code":"x"} {}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "oversized body", contentType: "application/json", body: `{"code":"` + strings.Repeat("x", maxJSONBody) + `"}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "wrong pairing code", contentType: "application/json", body: `{"code":"wrong"}`, status: http.StatusForbidden, code: "pairing_failed"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			environment := newTestEnvironment(t, testOrigin, false, 20)
			request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(test.body))
			environment.sameOrigin(request)
			if test.contentType != "" {
				request.Header.Set("Content-Type", test.contentType)
			}
			assertProblem(t, environment.serve(request), test.status, test.code)
		})
	}
}

func TestPairRateLimitResetsAndCookieAttributes(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 2)
	for attempt := 1; attempt <= 2; attempt++ {
		request := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(`{"code":"wrong"}`))
		environment.sameOrigin(request)
		request.Header.Set("Content-Type", "application/json")
		assertProblem(t, environment.serve(request), http.StatusForbidden, "pairing_failed")
	}
	blocked := environment.request(http.MethodPost, "/api/v1/pair", strings.NewReader(fmt.Sprintf(`{"code":%q}`, testPairCode)))
	environment.sameOrigin(blocked)
	blocked.Header.Set("Content-Type", "application/json")
	assertProblem(t, environment.serve(blocked), http.StatusForbidden, "pairing_failed")

	environment.clock.Advance(time.Minute)
	client := environment.pair(t)
	if client.cookie.Name != "__Host-laserweb" || client.cookie.Value == "" || client.cookie.Path != "/" || !client.cookie.Secure || !client.cookie.HttpOnly || client.cookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("production cookie attributes = %+v", client.cookie)
	}
	if client.cookie.MaxAge != 3600 || !client.cookie.Expires.Equal(environment.clock.Now().Add(time.Hour)) {
		t.Fatalf("production cookie lifetime = MaxAge %d, Expires %v", client.cookie.MaxAge, client.cookie.Expires)
	}

	dev := newTestEnvironment(t, "http://127.0.0.1:8080", true, 0)
	devClient := dev.pair(t)
	if devClient.cookie.Name != "laserweb_dev" || devClient.cookie.Secure || !devClient.cookie.HttpOnly || devClient.cookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("development cookie attributes = %+v", devClient.cookie)
	}
}

func TestReadAPIsRequireSessionAndReportCapabilities(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	for _, path := range []string{"/api/v1/session", "/api/v1/capabilities", "/api/v1/drives", "/api/v1/diagnostics"} {
		assertProblem(t, environment.serve(environment.request(http.MethodGet, path, nil)), http.StatusUnauthorized, "not_paired")
	}
	client := environment.pair(t)

	sessionResponse := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/session", nil, client, false))
	if sessionResponse.Code != http.StatusOK {
		t.Fatalf("session status = %d, body = %s", sessionResponse.Code, sessionResponse.Body.String())
	}
	var resumed struct {
		CSRF      string    `json:"csrf_token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	decodeResponse(t, sessionResponse, &resumed)
	if resumed.CSRF != client.csrf || !resumed.ExpiresAt.Equal(environment.clock.Now().Add(time.Hour)) {
		t.Fatalf("resumed session = %+v", resumed)
	}

	capabilities := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/capabilities", nil, client, false))
	if capabilities.Code != http.StatusOK || capabilities.Header().Get("Content-Type") != "application/json" || capabilities.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("capabilities response = %d, type %q, cache %q", capabilities.Code, capabilities.Header().Get("Content-Type"), capabilities.Header().Get("Cache-Control"))
	}
	var caps struct {
		Protocol       string `json:"protocol"`
		PolicyProfile  string `json:"policy_profile"`
		PolicyRevision int    `json:"policy_revision"`
		MaxDataIn      int    `json:"max_data_in_bytes"`
		FakeDevice     bool   `json:"fake_device"`
	}
	decodeResponse(t, capabilities, &caps)
	if caps.Protocol != "laserweb.scsi.v1" || caps.PolicyProfile != "playback-readonly" || caps.PolicyRevision != 2 || caps.MaxDataIn != 131072 || !caps.FakeDevice {
		t.Fatalf("capabilities = %+v", caps)
	}

	drives := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/drives", nil, client, false))
	if drives.Code != http.StatusOK {
		t.Fatalf("drives status = %d, body = %s", drives.Code, drives.Body.String())
	}
	var drivePayload struct {
		Drives []struct {
			ID         string `json:"id"`
			State      string `json:"state"`
			Generation string `json:"generation"`
			Vendor     string `json:"vendor"`
			Model      string `json:"model"`
		} `json:"drives"`
	}
	decodeResponse(t, drives, &drivePayload)
	if len(drivePayload.Drives) != 1 || drivePayload.Drives[0].ID != control.DriveID || drivePayload.Drives[0].State != "available" || drivePayload.Drives[0].Generation != environment.store.Generation().String() || drivePayload.Drives[0].Vendor != "LASERWEB" || drivePayload.Drives[0].Model != "DETERMINISTIC FAKE" {
		t.Fatalf("drives = %+v", drivePayload.Drives)
	}
	environment.store.InvalidateGeneration(environment.store.Generation())
	absentResponse := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/drives", nil, client, false))
	var absentPayload struct {
		Drives []struct {
			State      string `json:"state"`
			Generation string `json:"generation"`
		} `json:"drives"`
	}
	decodeResponse(t, absentResponse, &absentPayload)
	if len(absentPayload.Drives) != 1 || absentPayload.Drives[0].State != "faulted" || absentPayload.Drives[0].Generation != (control.Generation{}).String() {
		t.Fatalf("invalidated drive inventory = %+v", absentPayload.Drives)
	}
	environment.server.device.Backend = "sgio"
	probeResponse := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/drives", nil, client, false))
	var probePayload struct {
		Drives []struct {
			State string `json:"state"`
		} `json:"drives"`
	}
	decodeResponse(t, probeResponse, &probePayload)
	if len(probePayload.Drives) != 1 || probePayload.Drives[0].State != "probe-required" {
		t.Fatalf("physical zero-generation drive inventory = %+v", probePayload.Drives)
	}
	environment.server.device.Backend = "fake"

	diagnostics := environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/diagnostics", nil, client, false))
	if diagnostics.Code != http.StatusOK {
		t.Fatalf("diagnostics status = %d, body = %s", diagnostics.Code, diagnostics.Body.String())
	}
	var diag struct {
		Device             string `json:"device"`
		Backend            string `json:"backend"`
		PayloadPersistence bool   `json:"payload_persistence"`
	}
	decodeResponse(t, diagnostics, &diag)
	if diag.Device != control.DriveID || diag.Backend != "fake" || diag.PayloadPersistence {
		t.Fatalf("diagnostics = %+v", diag)
	}

	badCookie := *client.cookie
	badCookie.Value = "not-a-session"
	badClient := pairedClient{cookie: &badCookie, csrf: client.csrf}
	assertProblem(t, environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/capabilities", nil, badClient, false)), http.StatusUnauthorized, "not_paired")
	environment.clock.Advance(time.Hour)
	assertProblem(t, environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/capabilities", nil, client, false)), http.StatusUnauthorized, "not_paired")
}

func TestMutationAuthorizationAndAcquireValidation(t *testing.T) {
	t.Run("authorization", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		path := "/api/v1/drives/" + control.DriveID + "/leases"
		body := fmt.Sprintf(`{"expected_generation":%q}`, environment.store.Generation().String())

		missingOrigin := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), client, false)
		missingOrigin.Header.Set("Content-Type", "application/json")
		missingOrigin.Header.Set(csrfHeader, client.csrf)
		assertProblem(t, environment.serve(missingOrigin), http.StatusForbidden, "not_authorized")

		wrongCSRF := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), client, true)
		wrongCSRF.Header.Set("Content-Type", "application/json")
		wrongCSRF.Header.Set(csrfHeader, "wrong")
		assertProblem(t, environment.serve(wrongCSRF), http.StatusForbidden, "not_authorized")

		duplicateCSRF := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), client, true)
		duplicateCSRF.Header.Set("Content-Type", "application/json")
		duplicateCSRF.Header[csrfHeader] = []string{client.csrf, client.csrf}
		assertProblem(t, environment.serve(duplicateCSRF), http.StatusForbidden, "not_authorized")

		badCookie := *client.cookie
		badCookie.Value = "wrong"
		wrongSession := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), pairedClient{cookie: &badCookie, csrf: client.csrf}, true)
		wrongSession.Header.Set("Content-Type", "application/json")
		assertProblem(t, environment.serve(wrongSession), http.StatusForbidden, "not_authorized")
	})

	tests := []struct {
		name   string
		drive  string
		body   string
		status int
		code   string
	}{
		{name: "wrong drive", drive: "missing", body: `{}`, status: http.StatusNotFound, code: "drive_not_found"},
		{name: "wrong content type", drive: control.DriveID, body: `{}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "unknown JSON field", drive: control.DriveID, body: `{"expected_generation":"x","extra":true}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "invalid generation", drive: control.DriveID, body: `{"expected_generation":"not-base64"}`, status: http.StatusBadRequest, code: "invalid_generation"},
		{name: "changed generation", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":%q}`, testGeneration(99).String()), status: http.StatusConflict, code: "generation_changed"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			environment := newTestEnvironment(t, testOrigin, false, 0)
			client := environment.pair(t)
			request := environment.authenticatedRequest(http.MethodPost, "/api/v1/drives/"+test.drive+"/leases", strings.NewReader(test.body), client, true)
			if test.name != "wrong content type" {
				request.Header.Set("Content-Type", "application/json")
			}
			assertProblem(t, environment.serve(request), test.status, test.code)
		})
	}
}

func TestTakeoverAuthorizationAndGenerationValidation(t *testing.T) {
	t.Run("authorization", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		generation := environment.store.Generation()
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
		if err != nil {
			t.Fatalf("Acquire() error = %v", err)
		}
		path := "/api/v1/drives/" + control.DriveID + "/takeover"
		body := fmt.Sprintf(
			`{"expected_generation":%q,"request_id":%q}`,
			generation.String(), testGeneration(40).String(),
		)

		missingOrigin := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), client, false)
		missingOrigin.Header.Set("Content-Type", "application/json")
		missingOrigin.Header.Set(csrfHeader, client.csrf)
		assertProblem(t, environment.serve(missingOrigin), http.StatusForbidden, "not_authorized")

		wrongCSRF := environment.authenticatedRequest(http.MethodPost, path, strings.NewReader(body), client, true)
		wrongCSRF.Header.Set("Content-Type", "application/json")
		wrongCSRF.Header.Set(csrfHeader, "wrong")
		assertProblem(t, environment.serve(wrongCSRF), http.StatusForbidden, "not_authorized")

		renewed, err := environment.store.Renew(client.cookie.Value, client.csrf, lease.ID)
		if err != nil || renewed.ID != lease.ID {
			t.Fatalf("rejected takeover changed lease: %+v,%v", renewed, err)
		}
	})

	tests := []struct {
		name   string
		drive  string
		body   string
		status int
		code   string
	}{
		{name: "wrong drive", drive: "missing", body: `{}`, status: http.StatusNotFound, code: "drive_not_found"},
		{name: "wrong content type", drive: control.DriveID, body: `{}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "unknown JSON field", drive: control.DriveID, body: `{"expected_generation":"x","extra":true}`, status: http.StatusBadRequest, code: "invalid_request"},
		{name: "invalid generation", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":"not-base64","request_id":%q}`, testGeneration(40).String()), status: http.StatusBadRequest, code: "invalid_generation"},
		{name: "changed generation", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":%q,"request_id":%q}`, testGeneration(99).String(), testGeneration(40).String()), status: http.StatusConflict, code: "generation_changed"},
		{name: "missing request ID", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":%q}`, testGeneration(1).String()), status: http.StatusBadRequest, code: "invalid_request"},
		{name: "malformed request ID", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":%q,"request_id":"not-base64"}`, testGeneration(1).String()), status: http.StatusBadRequest, code: "invalid_request"},
		{name: "short request ID", drive: control.DriveID, body: fmt.Sprintf(`{"expected_generation":%q,"request_id":%q}`, testGeneration(1).String(), base64.RawURLEncoding.EncodeToString([]byte("short"))), status: http.StatusBadRequest, code: "invalid_request"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			environment := newTestEnvironment(t, testOrigin, false, 0)
			client := environment.pair(t)
			request := environment.authenticatedRequest(http.MethodPost, "/api/v1/drives/"+test.drive+"/takeover", strings.NewReader(test.body), client, true)
			if test.name != "wrong content type" {
				request.Header.Set("Content-Type", "application/json")
			}
			assertProblem(t, environment.serve(request), test.status, test.code)
		})
	}
}

func TestTakeoverRevokesAuthorityNotifiesSocketAndPreservesExecution(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	client := environment.pair(t)
	generation := environment.store.Generation()
	lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
	if err != nil {
		t.Fatalf("Acquire() error = %v", err)
	}
	boundTicket, err := environment.store.MintTicket(client.cookie.Value, client.csrf, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket(bound) error = %v", err)
	}
	if _, err := environment.store.ConsumeTicket(boundTicket.Bytes[:], client.cookie.Value, testOrigin); err != nil {
		t.Fatalf("ConsumeTicket() error = %v", err)
	}
	if err := environment.store.BeginExecution(lease.ID, client.cookie.Value); err != nil {
		t.Fatalf("BeginExecution() error = %v", err)
	}
	unusedTicket, err := environment.store.MintTicket(client.cookie.Value, client.csrf, lease.ID)
	if err != nil {
		t.Fatalf("MintTicket(unused) error = %v", err)
	}
	revoker := &recordingLeaseRevoker{closed: environment.store.Unbind}
	environment.server.socket = revoker

	takeover := func(requestID string) *httptest.ResponseRecorder {
		body := fmt.Sprintf(
			`{"expected_generation":%q,"request_id":%q}`,
			generation.String(), requestID,
		)
		request := environment.authenticatedRequest(
			http.MethodPost,
			"/api/v1/drives/"+control.DriveID+"/takeover",
			strings.NewReader(body),
			client,
			true,
		)
		request.Header.Set("Content-Type", "application/json")
		return environment.serve(request)
	}

	firstRequestID := testGeneration(40).String()
	emptyRequestID := testGeneration(60).String()
	response := takeover(firstRequestID)
	if response.Code != http.StatusNoContent || response.Body.Len() != 0 {
		t.Fatalf("takeover response = %d, body %q", response.Code, response.Body.String())
	}
	if len(revoker.leases) != 1 || revoker.leases[0] != lease.ID {
		t.Fatalf("revoked socket leases = %v, want [%q]", revoker.leases, lease.ID)
	}
	if _, err := environment.store.ConsumeTicket(unusedTicket.Bytes[:], client.cookie.Value, testOrigin); !errors.Is(err, control.ErrTicket) {
		t.Fatalf("ConsumeTicket(after takeover) error = %v, want %v", err, control.ErrTicket)
	}
	if err := environment.store.ValidateSocket(lease.ID, client.cookie.Value); !errors.Is(err, control.ErrLease) {
		t.Fatalf("ValidateSocket(after takeover) error = %v, want %v", err, control.ErrLease)
	}

	// No current lease is an idempotent success and does not emit a phantom
	// socket revocation, even while the old physical execution is winding down.
	response = takeover(emptyRequestID)
	if response.Code != http.StatusNoContent || response.Body.Len() != 0 || len(revoker.leases) != 1 {
		t.Fatalf("second takeover = %d, body %q, revocations %v", response.Code, response.Body.String(), revoker.leases)
	}
	if _, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation); !errors.Is(err, control.ErrDriveBusy) {
		t.Fatalf("Acquire(during revoked execution) error = %v, want %v", err, control.ErrDriveBusy)
	}
	environment.store.EndExecution(lease.ID)
	newLease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
	if err != nil || newLease.ID == lease.ID {
		t.Fatalf("Acquire(after EndExecution) = %+v,%v", newLease, err)
	}

	// Delayed retries are scoped to their original result and cannot revoke a
	// replacement lease created under the same disc generation.
	response = takeover(firstRequestID)
	if response.Code != http.StatusNoContent || len(revoker.leases) != 2 || revoker.leases[1] != lease.ID {
		t.Fatalf("first takeover retry = %d, revocations %v", response.Code, revoker.leases)
	}
	response = takeover(emptyRequestID)
	if response.Code != http.StatusNoContent || len(revoker.leases) != 2 {
		t.Fatalf("empty takeover retry = %d, revocations %v", response.Code, revoker.leases)
	}
	if renewed, err := environment.store.Renew(client.cookie.Value, client.csrf, newLease.ID); err != nil || renewed.ID != newLease.ID {
		t.Fatalf("takeover retry revoked replacement lease: %+v,%v", renewed, err)
	}
	response = takeover(testGeneration(80).String())
	if response.Code != http.StatusNoContent || len(revoker.leases) != 3 || revoker.leases[2] != newLease.ID {
		t.Fatalf("new takeover = %d, revocations %v", response.Code, revoker.leases)
	}
}

func TestTakeoverReplaySurvivesInvalidationWithoutRetargeting(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	client := environment.pair(t)
	generation := environment.store.Generation()
	lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
	if err != nil {
		t.Fatal(err)
	}
	revoker := &recordingLeaseRevoker{}
	environment.server.socket = revoker
	requestID := testGeneration(40).String()

	takeover := func(expected control.Generation) *httptest.ResponseRecorder {
		body := fmt.Sprintf(
			`{"expected_generation":%q,"request_id":%q}`,
			expected.String(), requestID,
		)
		request := environment.authenticatedRequest(
			http.MethodPost,
			"/api/v1/drives/"+control.DriveID+"/takeover",
			strings.NewReader(body),
			client,
			true,
		)
		request.Header.Set("Content-Type", "application/json")
		return environment.serve(request)
	}

	if response := takeover(generation); response.Code != http.StatusNoContent {
		t.Fatalf("initial takeover = %d, body %q", response.Code, response.Body.String())
	}
	environment.store.InvalidateGeneration(generation)
	if response := takeover(generation); response.Code != http.StatusNoContent {
		t.Fatalf("replay after invalidation = %d, body %q", response.Code, response.Body.String())
	}
	if len(revoker.leases) != 2 || revoker.leases[0] != lease.ID || revoker.leases[1] != lease.ID {
		t.Fatalf("replay revocations = %v, want exact original lease %q twice", revoker.leases, lease.ID)
	}
	response := takeover(control.Generation{})
	assertProblem(t, response, http.StatusConflict, "generation_changed")
	if len(revoker.leases) != 2 {
		t.Fatalf("same request ID with different generation emitted revocation: %v", revoker.leases)
	}
}

func TestTakeoverWaitsForTeardownAndRequestCancellationIsRetryable(t *testing.T) {
	newRequest := func(environment *testEnvironment, client pairedClient, generation control.Generation, requestID string) *http.Request {
		body := fmt.Sprintf(
			`{"expected_generation":%q,"request_id":%q}`,
			generation.String(), requestID,
		)
		request := environment.authenticatedRequest(
			http.MethodPost,
			"/api/v1/drives/"+control.DriveID+"/takeover",
			strings.NewReader(body),
			client,
			true,
		)
		request.Header.Set("Content-Type", "application/json")
		return request
	}

	t.Run("success waits for exact teardown", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		generation := environment.store.Generation()
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
		if err != nil {
			t.Fatal(err)
		}
		waiter := &blockingLeaseRevoker{entered: make(chan string, 1), release: make(chan struct{})}
		environment.server.socket = waiter
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			responses <- environment.serve(newRequest(environment, client, generation, testGeneration(41).String()))
		}()

		select {
		case got := <-waiter.entered:
			if got != lease.ID {
				t.Fatalf("wait target = %q, want %q", got, lease.ID)
			}
		case <-time.After(time.Second):
			t.Fatal("takeover did not enter teardown wait")
		}
		select {
		case response := <-responses:
			t.Fatalf("takeover returned %d before teardown completed", response.Code)
		default:
		}
		close(waiter.release)
		select {
		case response := <-responses:
			if response.Code != http.StatusNoContent || response.Body.Len() != 0 {
				t.Fatalf("takeover response = %d, body %q", response.Code, response.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("takeover did not return after teardown completed")
		}
	})

	t.Run("store reservation covers consume-ticket bind gap", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		generation := environment.store.Generation()
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
		if err != nil {
			t.Fatal(err)
		}
		ticket, err := environment.store.MintTicket(client.cookie.Value, client.csrf, lease.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := environment.store.ConsumeTicket(ticket.Bytes[:], client.cookie.Value, testOrigin); err != nil {
			t.Fatal(err)
		}
		transportReturned := make(chan struct{})
		close(transportReturned)
		waiter := &blockingLeaseRevoker{entered: make(chan string, 1), release: transportReturned}
		environment.server.socket = waiter
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			responses <- environment.serve(newRequest(environment, client, generation, testGeneration(43).String()))
		}()

		select {
		case got := <-waiter.entered:
			if got != lease.ID {
				t.Fatalf("wait target = %q, want %q", got, lease.ID)
			}
		case <-time.After(time.Second):
			t.Fatal("takeover did not notify transport")
		}
		select {
		case response := <-responses:
			t.Fatalf("takeover returned %d while Store still marked pre-bind socket closing", response.Code)
		default:
		}
		if _, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation); !errors.Is(err, control.ErrDriveBusy) {
			t.Fatalf("Acquire(during pre-bind close) error = %v, want %v", err, control.ErrDriveBusy)
		}
		environment.store.Unbind(lease.ID)
		select {
		case response := <-responses:
			if response.Code != http.StatusNoContent {
				t.Fatalf("takeover after pre-bind cleanup = %d, body %q", response.Code, response.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("takeover did not return after pre-bind reservation cleared")
		}
	})

	t.Run("cancelled wait returns non-success and the same request can retry", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		generation := environment.store.Generation()
		if _, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation); err != nil {
			t.Fatal(err)
		}
		waiter := &blockingLeaseRevoker{entered: make(chan string, 2), release: make(chan struct{})}
		environment.server.socket = waiter
		requestID := testGeneration(42).String()
		requestContext, cancel := context.WithCancel(context.Background())
		request := newRequest(environment, client, generation, requestID).WithContext(requestContext)
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() { responses <- environment.serve(request) }()

		select {
		case <-waiter.entered:
		case <-time.After(time.Second):
			t.Fatal("takeover did not enter teardown wait")
		}
		cancel()
		select {
		case response := <-responses:
			assertProblem(t, response, http.StatusServiceUnavailable, "takeover_incomplete")
		case <-time.After(time.Second):
			t.Fatal("takeover ignored request cancellation")
		}

		close(waiter.release)
		retry := environment.serve(newRequest(environment, client, generation, requestID))
		if retry.Code != http.StatusNoContent || retry.Body.Len() != 0 {
			t.Fatalf("takeover retry = %d, body %q", retry.Code, retry.Body.String())
		}
	})
}

func TestReleaseWaitsForTeardownAndRequestCancellationIsRetryable(t *testing.T) {
	newRequest := func(environment *testEnvironment, client pairedClient, leaseID string) *http.Request {
		return environment.authenticatedRequest(
			http.MethodDelete,
			"/api/v1/leases/"+leaseID,
			nil,
			client,
			true,
		)
	}

	t.Run("success waits for exact teardown", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, environment.store.Generation())
		if err != nil {
			t.Fatal(err)
		}
		waiter := &blockingLeaseRevoker{entered: make(chan string, 1), release: make(chan struct{})}
		environment.server.socket = waiter
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() { responses <- environment.serve(newRequest(environment, client, lease.ID)) }()

		select {
		case got := <-waiter.entered:
			if got != lease.ID {
				t.Fatalf("wait target = %q, want %q", got, lease.ID)
			}
		case <-time.After(time.Second):
			t.Fatal("release did not enter teardown wait")
		}
		select {
		case response := <-responses:
			t.Fatalf("release returned %d before teardown completed", response.Code)
		default:
		}
		close(waiter.release)
		select {
		case response := <-responses:
			if response.Code != http.StatusNoContent || response.Body.Len() != 0 {
				t.Fatalf("release response = %d, body %q", response.Code, response.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("release did not return after teardown completed")
		}
	})

	t.Run("store reservation covers consume-ticket bind gap", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		generation := environment.store.Generation()
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation)
		if err != nil {
			t.Fatal(err)
		}
		ticket, err := environment.store.MintTicket(client.cookie.Value, client.csrf, lease.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := environment.store.ConsumeTicket(ticket.Bytes[:], client.cookie.Value, testOrigin); err != nil {
			t.Fatal(err)
		}
		transportReturned := make(chan struct{})
		close(transportReturned)
		waiter := &blockingLeaseRevoker{entered: make(chan string, 1), release: transportReturned}
		environment.server.socket = waiter
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() { responses <- environment.serve(newRequest(environment, client, lease.ID)) }()

		select {
		case got := <-waiter.entered:
			if got != lease.ID {
				t.Fatalf("wait target = %q, want %q", got, lease.ID)
			}
		case <-time.After(time.Second):
			t.Fatal("release did not notify transport")
		}
		select {
		case response := <-responses:
			t.Fatalf("release returned %d while Store still marked pre-bind socket closing", response.Code)
		default:
		}
		if _, err := environment.store.Acquire(client.cookie.Value, client.csrf, generation); !errors.Is(err, control.ErrDriveBusy) {
			t.Fatalf("Acquire(during pre-bind close) error = %v, want %v", err, control.ErrDriveBusy)
		}
		environment.store.Unbind(lease.ID)
		select {
		case response := <-responses:
			if response.Code != http.StatusNoContent || response.Body.Len() != 0 {
				t.Fatalf("release after pre-bind cleanup = %d, body %q", response.Code, response.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("release did not return after pre-bind reservation cleared")
		}
	})

	t.Run("cancelled wait returns non-success and release can retry", func(t *testing.T) {
		environment := newTestEnvironment(t, testOrigin, false, 0)
		client := environment.pair(t)
		lease, err := environment.store.Acquire(client.cookie.Value, client.csrf, environment.store.Generation())
		if err != nil {
			t.Fatal(err)
		}
		waiter := &blockingLeaseRevoker{entered: make(chan string, 2), release: make(chan struct{})}
		environment.server.socket = waiter
		requestContext, cancel := context.WithCancel(context.Background())
		request := newRequest(environment, client, lease.ID).WithContext(requestContext)
		responses := make(chan *httptest.ResponseRecorder, 1)
		go func() { responses <- environment.serve(request) }()

		select {
		case got := <-waiter.entered:
			if got != lease.ID {
				t.Fatalf("wait target = %q, want %q", got, lease.ID)
			}
		case <-time.After(time.Second):
			t.Fatal("release did not enter teardown wait")
		}
		cancel()
		select {
		case response := <-responses:
			assertProblem(t, response, http.StatusServiceUnavailable, "release_incomplete")
		case <-time.After(time.Second):
			t.Fatal("release ignored request cancellation")
		}

		close(waiter.release)
		retry := environment.serve(newRequest(environment, client, lease.ID))
		if retry.Code != http.StatusNoContent || retry.Body.Len() != 0 {
			t.Fatalf("release retry = %d, body %q", retry.Code, retry.Body.String())
		}
	})
}

func TestEveryLeaseMutationRejectsBadCSRF(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	client := environment.pair(t)
	for _, endpoint := range []struct {
		method string
		path   string
	}{
		{method: http.MethodPost, path: "/api/v1/leases/not-a-lease/tickets"},
		{method: http.MethodPost, path: "/api/v1/leases/not-a-lease/keepalive"},
		{method: http.MethodDelete, path: "/api/v1/leases/not-a-lease"},
		{method: http.MethodPost, path: "/api/v1/drives/" + control.DriveID + "/takeover"},
	} {
		request := environment.authenticatedRequest(endpoint.method, endpoint.path, nil, client, true)
		request.Header.Set(csrfHeader, "wrong")
		assertProblem(t, environment.serve(request), http.StatusForbidden, "not_authorized")
	}
}

func TestLeaseTicketKeepaliveReleaseLogoutLifecycle(t *testing.T) {
	environment := newTestEnvironment(t, testOrigin, false, 0)
	client := environment.pair(t)

	acquireBody := fmt.Sprintf(`{"expected_generation":%q}`, environment.store.Generation().String())
	acquireRequest := environment.authenticatedRequest(http.MethodPost, "/api/v1/drives/"+control.DriveID+"/leases", strings.NewReader(acquireBody), client, true)
	acquireRequest.Header.Set("Content-Type", "application/json")
	acquireResponse := environment.serve(acquireRequest)
	if acquireResponse.Code != http.StatusCreated {
		t.Fatalf("acquire status = %d, body = %s", acquireResponse.Code, acquireResponse.Body.String())
	}
	var acquired struct {
		LeaseID    string    `json:"lease_id"`
		Generation string    `json:"generation"`
		ExpiresAt  time.Time `json:"expires_at"`
	}
	decodeResponse(t, acquireResponse, &acquired)
	if acquired.LeaseID == "" || acquired.Generation != environment.store.Generation().String() || !acquired.ExpiresAt.Equal(environment.clock.Now().Add(time.Minute)) {
		t.Fatalf("acquire response = %+v", acquired)
	}

	// Reacquiring is idempotent for the current owner and renews the same lease.
	environment.clock.Advance(5 * time.Second)
	reacquire := environment.authenticatedRequest(http.MethodPost, "/api/v1/drives/"+control.DriveID+"/leases", strings.NewReader(acquireBody), client, true)
	reacquire.Header.Set("Content-Type", "application/json")
	reacquireResponse := environment.serve(reacquire)
	if reacquireResponse.Code != http.StatusCreated {
		t.Fatalf("reacquire status = %d, body = %s", reacquireResponse.Code, reacquireResponse.Body.String())
	}
	var reacquired struct {
		LeaseID   string    `json:"lease_id"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	decodeResponse(t, reacquireResponse, &reacquired)
	if reacquired.LeaseID != acquired.LeaseID || !reacquired.ExpiresAt.Equal(environment.clock.Now().Add(time.Minute)) {
		t.Fatalf("reacquire response = %+v, original lease %q", reacquired, acquired.LeaseID)
	}

	wrongTicket := environment.authenticatedRequest(http.MethodPost, "/api/v1/leases/wrong/tickets", nil, client, true)
	assertProblem(t, environment.serve(wrongTicket), http.StatusConflict, "lease_invalid")
	ticketRequest := environment.authenticatedRequest(http.MethodPost, "/api/v1/leases/"+acquired.LeaseID+"/tickets", nil, client, true)
	ticketResponse := environment.serve(ticketRequest)
	if ticketResponse.Code != http.StatusCreated {
		t.Fatalf("ticket status = %d, body = %s", ticketResponse.Code, ticketResponse.Body.String())
	}
	var ticket struct {
		Ticket    string    `json:"ticket"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	decodeResponse(t, ticketResponse, &ticket)
	rawTicket, err := base64.RawURLEncoding.DecodeString(ticket.Ticket)
	if err != nil || len(rawTicket) != 32 || !ticket.ExpiresAt.Equal(environment.clock.Now().Add(10*time.Second)) {
		t.Fatalf("ticket response = %+v, decoded length %d, error %v", ticket, len(rawTicket), err)
	}

	wrongKeepalive := environment.authenticatedRequest(http.MethodPost, "/api/v1/leases/wrong/keepalive", nil, client, true)
	assertProblem(t, environment.serve(wrongKeepalive), http.StatusConflict, "lease_invalid")
	environment.clock.Advance(5 * time.Second)
	keepalive := environment.authenticatedRequest(http.MethodPost, "/api/v1/leases/"+acquired.LeaseID+"/keepalive", nil, client, true)
	keepaliveResponse := environment.serve(keepalive)
	if keepaliveResponse.Code != http.StatusOK {
		t.Fatalf("keepalive status = %d, body = %s", keepaliveResponse.Code, keepaliveResponse.Body.String())
	}
	var renewed struct {
		ExpiresAt time.Time `json:"expires_at"`
	}
	decodeResponse(t, keepaliveResponse, &renewed)
	if !renewed.ExpiresAt.Equal(environment.clock.Now().Add(time.Minute)) {
		t.Fatalf("renewed expiry = %v", renewed.ExpiresAt)
	}

	wrongRelease := environment.authenticatedRequest(http.MethodDelete, "/api/v1/leases/wrong", nil, client, true)
	assertProblem(t, environment.serve(wrongRelease), http.StatusConflict, "lease_invalid")
	release := environment.authenticatedRequest(http.MethodDelete, "/api/v1/leases/"+acquired.LeaseID, nil, client, true)
	releaseResponse := environment.serve(release)
	if releaseResponse.Code != http.StatusNoContent || releaseResponse.Body.Len() != 0 {
		t.Fatalf("release = %d, body %q", releaseResponse.Code, releaseResponse.Body.String())
	}
	assertProblem(t, environment.serve(environment.authenticatedRequest(http.MethodPost, "/api/v1/leases/"+acquired.LeaseID+"/keepalive", nil, client, true)), http.StatusConflict, "lease_invalid")

	missingCSRF := environment.authenticatedRequest(http.MethodPost, "/api/v1/logout", nil, client, false)
	environment.sameOrigin(missingCSRF)
	assertProblem(t, environment.serve(missingCSRF), http.StatusForbidden, "not_authorized")
	logout := environment.authenticatedRequest(http.MethodPost, "/api/v1/logout", nil, client, true)
	logoutResponse := environment.serve(logout)
	if logoutResponse.Code != http.StatusNoContent {
		t.Fatalf("logout status = %d, body = %s", logoutResponse.Code, logoutResponse.Body.String())
	}
	cookies := logoutResponse.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != "__Host-laserweb" || cookies[0].Value != "" || cookies[0].MaxAge != -1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("logout cookie = %+v", cookies)
	}
	assertProblem(t, environment.serve(environment.authenticatedRequest(http.MethodGet, "/api/v1/diagnostics", nil, client, false)), http.StatusUnauthorized, "not_paired")
}

func TestControlProblemMappingsAndJSONHelpers(t *testing.T) {
	tests := []struct {
		err    error
		status int
		code   string
	}{
		{err: control.ErrAuthentication, status: http.StatusForbidden, code: "not_authorized"},
		{err: fmt.Errorf("wrapped: %w", control.ErrCSRF), status: http.StatusForbidden, code: "not_authorized"},
		{err: control.ErrGeneration, status: http.StatusConflict, code: "generation_changed"},
		{err: control.ErrDriveBusy, status: http.StatusConflict, code: "drive_busy"},
		{err: control.ErrLease, status: http.StatusConflict, code: "lease_invalid"},
		{err: control.ErrSocketBound, status: http.StatusConflict, code: "lease_invalid"},
		{err: control.ErrTakeover, status: http.StatusBadRequest, code: "invalid_request"},
		{err: errors.New("unexpected"), status: http.StatusInternalServerError, code: "internal_error"},
	}
	for _, test := range tests {
		status, code := controlProblem(test.err)
		if status != test.status || code != test.code {
			t.Errorf("controlProblem(%v) = (%d, %q), want (%d, %q)", test.err, status, code, test.status, test.code)
		}
	}

	request := httptest.NewRequest(http.MethodPost, "/", bytes.NewBufferString(" {\"value\":1} \n\t"))
	request.Header.Set("Content-Type", " application/json ; charset=utf-8")
	var target struct {
		Value int `json:"value"`
	}
	if err := decodeJSON(request, &target); err != nil || target.Value != 1 {
		t.Fatalf("decodeJSON(valid) = %+v, %v", target, err)
	}

	recorder := httptest.NewRecorder()
	writeJSON(recorder, http.StatusAccepted, map[string]string{"result": "ok"})
	if recorder.Code != http.StatusAccepted || recorder.Header().Get("Content-Type") != "application/json" || recorder.Body.String() != "{\"result\":\"ok\"}\n" {
		t.Fatalf("writeJSON result = %d, %q, %q", recorder.Code, recorder.Header().Get("Content-Type"), recorder.Body.String())
	}
}
