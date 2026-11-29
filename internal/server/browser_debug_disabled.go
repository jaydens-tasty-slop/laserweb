//go:build !laserweb_debug

package server

import (
	"errors"
	"net/http"
)

type browserDebug struct{}

func (s *Server) initBrowserDebug(listen string) error {
	if listen != "" {
		return errors.New("browser debugging requires a laserweb_debug build")
	}
	return nil
}

func (*Server) closeBrowserDebug()                                            {}
func (*Server) addBrowserDebugRoutes(*http.ServeMux)                          {}
func (*Server) browserDebugCSP(_ *http.Request, policy string) string         { return policy }
func (*Server) serveBrowserDebugPage(http.ResponseWriter, *http.Request) bool { return false }
