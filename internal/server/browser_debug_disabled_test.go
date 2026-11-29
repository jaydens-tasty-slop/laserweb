//go:build !laserweb_debug

package server

import (
	"net/http"
	"strings"
	"testing"
)

func TestBrowserDebugAbsentInRelease(t *testing.T) {
	env := newTestEnvironment(t, testOrigin, false, 5)
	page := env.serve(env.request(http.MethodGet, "/?debug=1", nil))
	if page.Code != 200 || strings.Contains(page.Body.String(), "browser-debug.js") ||
		strings.Contains(page.Header().Get("Content-Security-Policy"), "'unsafe-eval'") {
		t.Fatal("release page exposed browser debugging")
	}
	for _, path := range []string{"/browser-debug.js", "/browser-debug.css", "/ws/debug/browser"} {
		if got := env.serve(env.request(http.MethodGet, path, nil)).Code; got != 404 {
			t.Errorf("release GET %s = %d, want 404", path, got)
		}
	}
	if err := env.server.initBrowserDebug("127.0.0.1:9325"); err == nil {
		t.Fatal("release accepted browser debug listener")
	}
}
