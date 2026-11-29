//go:build laserweb_debug

package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

// These assets are outside web/ so ordinary builds never embed them.
//
//go:embed debugweb/*
var browserDebugFiles embed.FS

const (
	browserDebugProtocol    = "laserweb.browser-debug.v1"
	browserDebugClients     = 32
	browserDebugPending     = 8
	browserDebugSourceBytes = 64 * 1024
	browserDebugResultBytes = 256 * 1024
)

type browserDebug struct {
	owner      *Server
	listener   net.Listener
	controller *http.Server
	ctx        context.Context
	cancel     context.CancelFunc
	mu         sync.Mutex
	closed     bool
	clients    map[string]*browserDebugClient
	wg         sync.WaitGroup
}

type browserDebugInfo struct {
	ID          string    `json:"id"`
	PageID      string    `json:"page_id"`
	URL         string    `json:"url"`
	Title       string    `json:"title"`
	UserAgent   string    `json:"user_agent"`
	Visible     bool      `json:"visible"`
	ConnectedAt time.Time `json:"connected_at"`
	LastSeen    time.Time `json:"last_seen"`
	Pending     int       `json:"pending"`
}

type browserDebugClient struct {
	info       browserDebugInfo // Protected by the hub mutex, along with pending.
	sessionID  string
	connection *websocket.Conn
	ctx        context.Context
	cancel     context.CancelFunc
	outgoing   chan browserDebugCommand
	pending    map[string]chan browserDebugResult
}

type browserDebugCommand struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Source    string `json:"source,omitempty"`
	TimeoutMS int    `json:"timeout_ms,omitempty"`
	Gesture   bool   `json:"gesture,omitempty"`
}

type browserDebugResult struct {
	Client    string          `json:"client"`
	Command   string          `json:"command"`
	OK        bool            `json:"ok"`
	Value     json.RawMessage `json:"value,omitempty"`
	ValueType string          `json:"value_type,omitempty"`
	Error     string          `json:"error,omitempty"`
	ElapsedMS float64         `json:"elapsed_ms,omitempty"`
}

func (s *Server) initBrowserDebug(listen string) error {
	if listen == "" {
		return nil
	}
	host, port, err := net.SplitHostPort(listen)
	ip := net.ParseIP(host)
	portNumber, portError := strconv.Atoi(port)
	if err != nil || ip == nil || !ip.IsLoopback() || portError != nil || portNumber < 0 || portNumber > 65535 {
		return errors.New("browser-debug-listen must be a literal loopback IP and TCP port")
	}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		return fmt.Errorf("listen for browser debugger: %w", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	h := &browserDebug{owner: s, listener: listener, ctx: ctx, cancel: cancel, clients: make(map[string]*browserDebugClient)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /clients", h.list)
	mux.HandleFunc("POST /clients/{client}/eval", h.evaluate)
	h.controller = &http.Server{
		Handler: h.localOnly(mux), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192,
	}
	s.browserDebug = h
	go func() {
		if err := h.controller.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("browser debug controller stopped", "error", err)
		}
	}()
	slog.Info("browser debugging enabled", "controller", "http://"+listener.Addr().String(), "page", s.origin+"/?debug=1")
	return nil
}

func (s *Server) closeBrowserDebug() {
	h := s.browserDebug
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	h.mu.Unlock()
	h.cancel()
	_ = h.controller.Close()
	h.wg.Wait()
}

func (s *Server) addBrowserDebugRoutes(mux *http.ServeMux) {
	if s.browserDebug == nil {
		return
	}
	mux.HandleFunc("GET /ws/debug/browser", s.browserDebug.connect)
	for _, asset := range []string{"browser-debug.js", "browser-debug.css"} {
		mux.HandleFunc("GET /"+asset, func(w http.ResponseWriter, r *http.Request) {
			data, err := browserDebugFiles.ReadFile("debugweb/" + asset)
			if err != nil {
				http.NotFound(w, r)
				return
			}
			contentType := "text/javascript; charset=utf-8"
			if strings.HasSuffix(asset, ".css") {
				contentType = "text/css; charset=utf-8"
			}
			w.Header().Set("Content-Type", contentType)
			_, _ = w.Write(data)
		})
	}
}

func (s *Server) browserDebugPage(r *http.Request) bool {
	return s.browserDebug != nil && r.URL.Path == "/" && r.URL.Query().Get("debug") == "1"
}

func (s *Server) browserDebugCSP(r *http.Request, policy string) string {
	if s.browserDebugPage(r) {
		return strings.Replace(policy, "script-src 'self' 'wasm-unsafe-eval'", "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'", 1)
	}
	return policy
}

func (s *Server) serveBrowserDebugPage(w http.ResponseWriter, r *http.Request) bool {
	if !s.browserDebugPage(r) {
		return false
	}
	data, err := webFiles.ReadFile("web/index.html")
	if err != nil {
		http.Error(w, "page unavailable", http.StatusInternalServerError)
		return true
	}
	page := strings.Replace(string(data), "</head>", "<link rel=\"stylesheet\" href=\"/browser-debug.css\">\n</head>", 1)
	page = strings.Replace(page, "</body>", "<script type=\"module\" src=\"/browser-debug.js\"></script>\n</body>", 1)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.WriteString(w, page)
	return true
}

// The developer controller is reachable only from the host. Exact Host and a
// custom header also prevent cross-site forms, fetches and DNS rebinding.
func (h *browserDebug) localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		marker := headerValues(r.Header, "X-Laserweb-Debug")
		if err != nil || ip == nil || !ip.IsLoopback() || r.Host != h.listener.Addr().String() ||
			len(marker) != 1 || marker[0] != "1" || len(headerValues(r.Header, "Origin")) != 0 ||
			len(headerValues(r.Header, "Sec-Fetch-Site")) != 0 {
			problem(w, http.StatusForbidden, "local_debug_only")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (h *browserDebug) list(w http.ResponseWriter, _ *http.Request) {
	h.mu.Lock()
	clients := make([]browserDebugInfo, 0, len(h.clients))
	for _, client := range h.clients {
		info := client.info
		info.Pending = len(client.pending)
		clients = append(clients, info)
	}
	h.mu.Unlock()
	sort.Slice(clients, func(i, j int) bool { return clients[i].ConnectedAt.Before(clients[j].ConnectedAt) })
	writeJSON(w, http.StatusOK, map[string]any{"clients": clients})
}

func debugID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func debugRead(ctx context.Context, connection *websocket.Conn, target any) error {
	kind, raw, err := connection.Read(ctx)
	if err != nil {
		return err
	}
	if kind != websocket.MessageText {
		return errors.New("text messages required")
	}
	return json.Unmarshal(raw, target)
}

func debugWrite(ctx context.Context, connection *websocket.Conn, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return connection.Write(ctx, websocket.MessageText, raw)
}

func (h *browserDebug) connect(w http.ResponseWriter, r *http.Request) {
	session, authorized := h.owner.authorize(r)
	if !authorized || !h.owner.sameOrigin(r) || r.URL.RawQuery != "" || r.URL.ForceQuery {
		problem(w, http.StatusForbidden, "debug_not_authorized")
		return
	}
	connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{browserDebugProtocol}})
	if err != nil {
		return
	}
	defer connection.CloseNow()
	connection.SetReadLimit(browserDebugResultBytes)
	if connection.Subprotocol() != browserDebugProtocol {
		return
	}
	var hello struct {
		Type    string `json:"type"`
		CSRF    string `json:"csrf"`
		PageID  string `json:"page_id"`
		URL     string `json:"url"`
		Title   string `json:"title"`
		Visible bool   `json:"visible"`
	}
	helloContext, cancelHello := context.WithTimeout(h.ctx, 5*time.Second)
	err = debugRead(helloContext, connection, &hello)
	cancelHello()
	page, parseErr := url.Parse(hello.URL)
	if err != nil || hello.Type != "hello" || len(hello.CSRF) != len(session.CSRF) ||
		subtle.ConstantTimeCompare([]byte(hello.CSRF), []byte(session.CSRF)) != 1 ||
		len(hello.PageID) == 0 || len(hello.PageID) > 64 || len(hello.URL) > 2048 || utf8.RuneCountInString(hello.Title) > 128 ||
		parseErr != nil || page.Scheme+"://"+page.Host != h.owner.origin || page.User != nil ||
		page.Path != "/" || page.Query().Get("debug") != "1" {
		return
	}
	id, err := debugID()
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	now := time.Now().UTC()
	client := &browserDebugClient{
		info: browserDebugInfo{ID: id, PageID: hello.PageID, URL: h.owner.origin + "/?debug=1", Title: hello.Title,
			UserAgent: r.UserAgent(), Visible: hello.Visible, ConnectedAt: now, LastSeen: now},
		sessionID: session.ID, connection: connection, ctx: ctx, cancel: cancel,
		outgoing: make(chan browserDebugCommand, browserDebugPending), pending: make(map[string]chan browserDebugResult),
	}
	if len(client.info.UserAgent) > 512 {
		client.info.UserAgent = client.info.UserAgent[:512]
	}
	h.mu.Lock()
	if h.closed || len(h.clients) >= browserDebugClients {
		h.mu.Unlock()
		return
	}
	h.clients[id] = client
	h.wg.Add(1)
	h.mu.Unlock()
	defer h.wg.Done()
	defer func() {
		cancel()
		h.mu.Lock()
		delete(h.clients, id)
		h.mu.Unlock()
	}()
	readyContext, cancelReady := context.WithTimeout(ctx, 5*time.Second)
	err = debugWrite(readyContext, connection, map[string]any{"type": "ready", "client_id": id})
	cancelReady()
	if err != nil {
		return
	}
	go h.writeCommands(client)
	for {
		var message struct {
			Type      string          `json:"type"`
			ID        string          `json:"id"`
			OK        bool            `json:"ok"`
			Value     json.RawMessage `json:"value"`
			ValueType string          `json:"value_type"`
			Error     string          `json:"error"`
			ElapsedMS float64         `json:"elapsed_ms"`
			Visible   bool            `json:"visible"`
			Title     string          `json:"title"`
		}
		if debugRead(ctx, connection, &message) != nil {
			return
		}
		if _, err := h.owner.store.Authenticate(client.sessionID); err != nil {
			return
		}
		if utf8.RuneCountInString(message.Error) > 2048 || utf8.RuneCountInString(message.Title) > 128 || len(message.ValueType) > 32 ||
			(message.Type != "status" && message.Type != "result") {
			return
		}
		h.mu.Lock()
		client.info.LastSeen = time.Now().UTC()
		if message.Type == "status" {
			client.info.Visible = message.Visible
			client.info.Title = message.Title
		} else if reply, ok := client.pending[message.ID]; ok {
			delete(client.pending, message.ID)
			reply <- browserDebugResult{Client: id, Command: message.ID, OK: message.OK, Value: message.Value,
				ValueType: message.ValueType, Error: message.Error, ElapsedMS: message.ElapsedMS}
		}
		h.mu.Unlock()
	}
}

func (h *browserDebug) writeCommands(client *browserDebugClient) {
	defer client.cancel()
	defer client.connection.CloseNow()
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-client.ctx.Done():
			return
		case command := <-client.outgoing:
			h.mu.Lock()
			_, pending := client.pending[command.ID]
			h.mu.Unlock()
			if command.Type == "eval" && !pending {
				continue
			}
			ctx, cancel := context.WithTimeout(client.ctx, 5*time.Second)
			err := debugWrite(ctx, client.connection, command)
			cancel()
			if err != nil {
				return
			}
		case <-ticker.C:
			if _, err := h.owner.store.Authenticate(client.sessionID); err != nil {
				return
			}
			ctx, cancel := context.WithTimeout(client.ctx, 10*time.Second)
			err := client.connection.Ping(ctx)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func (h *browserDebug) evaluate(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Source    string `json:"source"`
		TimeoutMS int    `json:"timeout_ms"`
		Gesture   bool   `json:"gesture"`
	}
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || contentType != "application/json" {
		problem(w, 400, "invalid_request")
		return
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512*1024))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil {
		problem(w, 400, "invalid_request")
		return
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF || request.Source == "" || len(request.Source) > browserDebugSourceBytes {
		problem(w, 400, "invalid_request")
		return
	}
	if request.TimeoutMS == 0 {
		request.TimeoutMS = 15000
	}
	if request.TimeoutMS < 100 || request.TimeoutMS > 60000 {
		problem(w, 400, "invalid_timeout")
		return
	}
	id, err := debugID()
	if err != nil {
		problem(w, 500, "internal_error")
		return
	}
	reply := make(chan browserDebugResult, 1)
	h.mu.Lock()
	client, found := h.clients[r.PathValue("client")]
	if !found {
		h.mu.Unlock()
		problem(w, 404, "debug_client_disconnected")
		return
	}
	if _, err := h.owner.store.Authenticate(client.sessionID); err != nil {
		h.mu.Unlock()
		client.cancel()
		problem(w, 403, "debug_session_expired")
		return
	}
	if len(client.pending) >= browserDebugPending {
		h.mu.Unlock()
		problem(w, 429, "debug_client_busy")
		return
	}
	client.pending[id] = reply
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(client.pending, id)
		h.mu.Unlock()
		select {
		case client.outgoing <- browserDebugCommand{Type: "cancel", ID: id}:
		default:
		}
	}()
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(request.TimeoutMS)*time.Millisecond)
	defer cancel()
	command := browserDebugCommand{Type: "eval", ID: id, Source: request.Source, TimeoutMS: request.TimeoutMS, Gesture: request.Gesture}
	select {
	case client.outgoing <- command:
	case <-client.ctx.Done():
		problem(w, 410, "debug_client_disconnected")
		return
	case <-ctx.Done():
		problem(w, 504, "debug_command_timeout")
		return
	}
	select {
	case result := <-reply:
		writeJSON(w, 200, result)
	case <-client.ctx.Done():
		problem(w, 410, "debug_client_disconnected")
	case <-ctx.Done():
		problem(w, 504, "debug_command_timeout")
	}
}
