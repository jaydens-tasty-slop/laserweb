//go:build laserweb_debug

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func newBrowserDebugTest(t *testing.T) (*testEnvironment, *httptest.Server, pairedClient) {
	t.Helper()
	env := newTestEnvironmentWithOptions(t, testOrigin, false, 5, func(options *Options) { options.BrowserDebugListen = "127.0.0.1:0" })
	t.Cleanup(env.server.Close)
	srv := httptest.NewServer(env.handler)
	t.Cleanup(srv.Close)
	return env, srv, env.pair(t)
}

func debugDial(t *testing.T, env *testEnvironment, srv *httptest.Server, paired pairedClient, pageID string) (*websocket.Conn, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	connection, _, err := websocket.Dial(ctx, srv.URL+"/ws/debug/browser", &websocket.DialOptions{
		Host: env.host, Subprotocols: []string{browserDebugProtocol},
		HTTPHeader: http.Header{"Origin": {env.origin}, "Cookie": {paired.cookie.String()}, "User-Agent": {"browser debug test"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { connection.CloseNow() })
	if err = debugWrite(ctx, connection, map[string]any{"type": "hello", "csrf": paired.csrf, "page_id": pageID,
		"url": env.origin + "/?debug=1", "title": pageID, "visible": true}); err != nil {
		t.Fatal(err)
	}
	var ready struct {
		Type string `json:"type"`
		ID   string `json:"client_id"`
	}
	if err = debugRead(ctx, connection, &ready); err != nil {
		t.Fatal(err)
	}
	if ready.Type != "ready" || len(ready.ID) != 32 {
		t.Fatalf("unexpected ready: %+v", ready)
	}
	return connection, ready.ID
}

type debugHTTPResult struct {
	status int
	body   []byte
	err    error
}

func debugControl(h *browserDebug, method, path, body string) debugHTTPResult {
	request, err := http.NewRequest(method, "http://"+h.listener.Addr().String()+path, strings.NewReader(body))
	if err != nil {
		return debugHTTPResult{err: err}
	}
	request.Header.Set("X-Laserweb-Debug", "1")
	request.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Timeout: 3 * time.Second}).Do(request)
	if err != nil {
		return debugHTTPResult{err: err}
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	return debugHTTPResult{status: response.StatusCode, body: raw, err: err}
}

func debugEvaluateAsync(h *browserDebug, id, source string, timeout int) <-chan debugHTTPResult {
	result := make(chan debugHTTPResult, 1)
	go func() {
		result <- debugControl(h, "POST", "/clients/"+id+"/eval", fmt.Sprintf(`{"source":%q,"timeout_ms":%d}`, source, timeout))
	}()
	return result
}

func debugCommand(t *testing.T, connection *websocket.Conn) browserDebugCommand {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for {
		var message browserDebugCommand
		if err := debugRead(ctx, connection, &message); err != nil {
			t.Fatal(err)
		}
		if message.Type == "eval" {
			return message
		}
	}
}

func debugReply(t *testing.T, connection *websocket.Conn, id, value string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := debugWrite(ctx, connection, map[string]any{"type": "result", "id": id, "ok": true, "value": value, "value_type": "string"}); err != nil {
		t.Fatal(err)
	}
}

func debugAssertResult(t *testing.T, ch <-chan debugHTTPResult, status int, value string) {
	t.Helper()
	select {
	case result := <-ch:
		if result.err != nil || result.status != status {
			t.Fatalf("debug result status=%d error=%v", result.status, result.err)
		}
		if value != "" {
			var response browserDebugResult
			if json.Unmarshal(result.body, &response) != nil || !response.OK || string(response.Value) != fmt.Sprintf("%q", value) {
				t.Fatalf("unexpected result: %s", result.body)
			}
		}
	case <-time.After(3 * time.Second):
		t.Fatal("debug request did not complete")
	}
}

func TestBrowserDebugMultipleClientsAndOutOfOrderResults(t *testing.T) {
	env, srv, paired := newBrowserDebugTest(t)
	h := env.server.browserDebug
	first, firstID := debugDial(t, env, srv, paired, "first-tab")
	second, secondID := debugDial(t, env, srv, paired, "second-tab")
	if firstID == secondID {
		t.Fatal("client IDs collided")
	}
	listed := debugControl(h, "GET", "/clients", "")
	var listing struct {
		Clients []browserDebugInfo `json:"clients"`
	}
	if listed.err != nil || json.Unmarshal(listed.body, &listing) != nil || len(listing.Clients) != 2 {
		t.Fatal("both clients were not listed")
	}
	a := debugEvaluateAsync(h, firstID, "first-a", 2000)
	b := debugEvaluateAsync(h, firstID, "first-b", 2000)
	c := debugEvaluateAsync(h, secondID, "second-c", 2000)
	x, y, z := debugCommand(t, first), debugCommand(t, first), debugCommand(t, second)
	if z.Source != "second-c" || (x.Source != "first-a" && x.Source != "first-b") || x.Source == y.Source {
		t.Fatal("command sent to wrong client")
	}
	// Another tab cannot satisfy a pending command owned by the first tab.
	debugReply(t, second, x.ID, "wrong-tab")
	debugReply(t, second, z.ID, z.Source)
	debugReply(t, first, y.ID, y.Source)
	debugReply(t, first, x.ID, x.Source)
	debugAssertResult(t, a, 200, "first-a")
	debugAssertResult(t, b, 200, "first-b")
	debugAssertResult(t, c, 200, "second-c")
}

func TestBrowserDebugTimeoutDisconnectAndQueueIsolation(t *testing.T) {
	env, srv, paired := newBrowserDebugTest(t)
	h := env.server.browserDebug
	first, id := debugDial(t, env, srv, paired, "first-tab")
	second, otherID := debugDial(t, env, srv, paired, "other-tab")
	timedOut := debugEvaluateAsync(h, id, "no reply", 100)
	late := debugCommand(t, first)
	debugAssertResult(t, timedOut, 504, "")
	debugReply(t, first, late.ID, "late result")
	requests := make([]<-chan debugHTTPResult, browserDebugPending)
	for i := range requests {
		requests[i] = debugEvaluateAsync(h, id, fmt.Sprintf("queued-%d", i), 2000)
		debugCommand(t, first)
	}
	busy := debugControl(h, "POST", "/clients/"+id+"/eval", `{"source":"overflow"}`)
	if busy.err != nil || busy.status != 429 {
		t.Fatal("unbounded pending commands")
	}
	healthy := debugEvaluateAsync(h, otherID, "other tab still works", 2000)
	command := debugCommand(t, second)
	debugReply(t, second, command.ID, command.Source)
	debugAssertResult(t, healthy, 200, "other tab still works")
	first.CloseNow()
	for _, request := range requests {
		debugAssertResult(t, request, 410, "")
	}
}

func TestBrowserDebugExplicitOptInAndLocalController(t *testing.T) {
	env, _, _ := newBrowserDebugTest(t)
	for _, path := range []string{"/", "/?debug=1"} {
		response := env.serve(env.request("GET", path, nil))
		want := strings.Contains(path, "debug=1")
		if strings.Contains(response.Body.String(), "browser-debug.js") != want || strings.Contains(response.Header().Get("Content-Security-Policy"), "'unsafe-eval'") != want {
			t.Fatalf("debug gating failed on %s", path)
		}
	}
	for _, path := range []string{"/browser-debug.js", "/browser-debug.css"} {
		if response := env.serve(env.request("GET", path, nil)); response.Code != 200 {
			t.Fatal("debug asset unavailable")
		}
	}
	h := env.server.browserDebug
	guard := h.localOnly(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	for _, variant := range []string{"valid", "no-marker", "cross-origin", "browser-fetch", "rebind", "remote"} {
		request := httptest.NewRequest("GET", "http://"+h.listener.Addr().String()+"/clients", nil)
		request.RemoteAddr = "127.0.0.1:50000"
		request.Header.Set("X-Laserweb-Debug", "1")
		switch variant {
		case "no-marker":
			request.Header.Del("X-Laserweb-Debug")
		case "cross-origin":
			request.Header.Set("Origin", "https://evil.test")
		case "browser-fetch":
			request.Header.Set("Sec-Fetch-Site", "cross-site")
		case "rebind":
			request.Host = "evil.test"
		case "remote":
			request.RemoteAddr = "192.0.2.1:50000"
		}
		response := httptest.NewRecorder()
		guard.ServeHTTP(response, request)
		want := 403
		if variant == "valid" {
			want = 204
		}
		if response.Code != want {
			t.Errorf("controller %s = %d, want %d", variant, response.Code, want)
		}
	}
}

func TestBrowserDebugRejectsUnpairedCrossOriginAndBadCSRF(t *testing.T) {
	env, srv, paired := newBrowserDebugTest(t)
	for _, variant := range []string{"unpaired", "cross-origin", "csrf", "wrong-page"} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		headers := http.Header{"Origin": {env.origin}, "Cookie": {paired.cookie.String()}}
		if variant == "unpaired" {
			headers.Del("Cookie")
		}
		if variant == "cross-origin" {
			headers.Set("Origin", "https://evil.test")
		}
		connection, response, err := websocket.Dial(ctx, srv.URL+"/ws/debug/browser", &websocket.DialOptions{Host: env.host, Subprotocols: []string{browserDebugProtocol}, HTTPHeader: headers})
		if variant == "unpaired" || variant == "cross-origin" {
			if err == nil || response == nil || response.StatusCode != 403 {
				t.Errorf("accepted %s WebSocket", variant)
			}
			if connection != nil {
				connection.CloseNow()
			}
			cancel()
			continue
		}
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		csrf, page := paired.csrf, env.origin+"/?debug=1"
		if variant == "csrf" {
			csrf = "incorrect"
		}
		if variant == "wrong-page" {
			page = env.origin + "/"
		}
		_ = debugWrite(ctx, connection, map[string]any{"type": "hello", "csrf": csrf, "page_id": "rejected", "url": page})
		var reply any
		if debugRead(ctx, connection, &reply) == nil {
			t.Errorf("accepted %s hello", variant)
		}
		connection.CloseNow()
		cancel()
	}
}

func TestBrowserDebugLimitsAndShutdown(t *testing.T) {
	env, srv, paired := newBrowserDebugTest(t)
	h := env.server.browserDebug
	connection, id := debugDial(t, env, srv, paired, "bounded-tab")
	for _, body := range []string{`{"source":"x","timeout_ms":60001}`, fmt.Sprintf(`{"source":%q}`, strings.Repeat("x", browserDebugSourceBytes+1)), `{"source":"x","extra":true}`} {
		if result := debugControl(h, "POST", "/clients/"+id+"/eval", body); result.err != nil || result.status != 400 {
			t.Fatal("accepted invalid or unbounded command")
		}
	}
	pending := debugEvaluateAsync(h, id, "waiting for shutdown", 2000)
	debugCommand(t, connection)
	env.server.Close()
	select {
	case <-pending:
	case <-time.After(time.Second):
		t.Fatal("shutdown left a pending HTTP request")
	}
	env.server.Close() // Idempotent.
	for _, listen := range []string{"0.0.0.0:9325", "10.0.0.1:9325", "localhost:9325", "127.0.0.1:-1", "127.0.0.1:65536"} {
		if err := env.server.initBrowserDebug(listen); err == nil {
			t.Errorf("accepted controller listen address %q", listen)
		}
	}
}
