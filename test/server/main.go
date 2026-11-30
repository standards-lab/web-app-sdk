// Command server is the browser tier's upload and event server. On the one loopback address -addr
// names, it serves the repository's files under -root as they are on disk, an .html, .js, or .css
// file with its content type and Cache-Control: no-store and any other path a 404; mounts
// go-web-sdk's upload.Handler over a MemoryStore at /uploads, its max-append-size -limit bytes
// unless a control sets another; serves a relay's event stream at GET /events; and answers the
// tests' controls. It keeps no connection alive: every request arrives on a connection of its own.
//
// GET /events is a server-sent event stream written by go-web-sdk's EventStream, with a keepalive
// comment after 200 milliseconds of silence. It sends, in order, every event appended after the
// cursor its Last-Event-ID names, or every event without one, then each event appended while it is
// open, and stays open until its client goes away or a control ends it. Each event's id: is its
// cursor, the decimal count of events appended up to and including it, and its data: a CloudEvents
// 1.0 JSON-format document. Given one or more type query parameters, it sends only the events of
// those types. A Last-Event-ID that names no appended event's cursor is answered a 400 problem of
// type urn:standards-lab:problem:unknown-cursor.
//
//   - GET /control/ready answers 204 once the server listens.
//   - PUT /control takes a JSON {"fault", "count", "token", "limit"}, replacing all four. A fault
//     fires on the first count upload requests it applies to, once when count is 0: "unavailable"
//     answers any request 503; "throttled" answers any request 429; "stall" holds any request
//     until its client goes away, or answers it 503 after 5 seconds; "lose-created" closes a
//     creation's connection in place of its 201; "drop-append" closes the connection of the first
//     append at each offset of an upload once half its content has arrived, before the handler
//     commits any of it; "garble-offset" answers a HEAD with Upload-Offset 1.5;
//     "reject-complete" answers the completing request a 422 problem, with Upload-Complete: ?1, in
//     place of its 200; "fail-complete" answers it a 503 problem the same way. A token makes every upload request without Authorization: Bearer <token>
//     a 401 problem. A positive limit is the handler's max-append-size from then on, and 0
//     restores -limit's.
//   - POST /control/events takes a JSON array of {"type", "data"} and appends an event for each, in
//     order: specversion 1.0, id event-<cursor>, source /test/server, the type, and, given data,
//     the data with datacontenttype application/json. It answers 200 with the JSON array of their
//     cursors. An empty type is a 400.
//   - POST /control/end ends every open event stream's response and answers 204 once each has
//     ended.
//   - GET /control/writes answers every write to an event stream since the last read, in order, as
//     JSON {"text", "at"}: the text written, an event's lines or a keepalive's ": \n", and at the
//     milliseconds since the Unix epoch when it was written.
//   - GET /control/requests answers every upload and event-stream request since the last read, in
//     order, as JSON {"method", "path", "headers", "at"}, each header's lines joined with ", "
//     under its lowercase name, and at the milliseconds since the Unix epoch when the request
//     arrived.
//   - GET /control/uploads/{id} answers the upload's state as JSON {"offset", "length",
//     "complete", "mediaType", "name", "digest", "size", "sha256"}: the digest the creation's
//     Repr-Digest carried and the SHA-256 of the bytes stored, each in hex, and size their count;
//     a completed upload's is what its completion kept. An unknown id is a 404.
//
// A completing request's response is a 200 JSON {"id", "mediaType", "digest", "name", "length"}.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/standards-lab/go-core/sse"
	"github.com/standards-lab/go-web-sdk"
	"github.com/standards-lab/go-web-sdk/upload"
)

var types = map[string]string{
	".html": "text/html",
	".js":   "text/javascript",
	".css":  "text/css",
}

type settings struct {
	Fault string `json:"fault"`
	Count int    `json:"count"`
	Token string `json:"token"`
	Limit int64  `json:"limit"`
}

type request struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	At      float64           `json:"at"`
}

type write struct {
	Text string  `json:"text"`
	At   float64 `json:"at"`
}

type appended struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

type event struct {
	cursor string
	kind   string
	doc    []byte
}

type state struct {
	Offset    int64  `json:"offset"`
	Length    int64  `json:"length"`
	Complete  bool   `json:"complete"`
	MediaType string `json:"mediaType"`
	Name      string `json:"name"`
	Digest    string `json:"digest"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
}

type server struct {
	root  string
	store *upload.MemoryStore
	limit int64

	mu       sync.Mutex
	settings settings
	uploads  http.Handler
	requests []request
	done     map[string]state
	dropped  map[string]bool

	stream  web.EventStream
	events  []event
	changed chan struct{}
	ending  chan struct{}
	open    map[chan struct{}]bool
	writes  []write
}

func main() {
	root := flag.String("root", ".", "the directory whose files the server serves")
	addr := flag.String("addr", "127.0.0.1:0", "the address the server listens on")
	limit := flag.Int64("limit", 1<<20, "the upload handler's max-append-size, in bytes")
	flag.Parse()
	var cfg web.Config
	if err := cfg.Finalize(""); err != nil {
		log.Fatal(err)
	}
	s := &server{
		root: *root, store: upload.NewMemoryStore(), limit: *limit,
		done: map[string]state{}, dropped: map[string]bool{},
		stream:  cfg.EventStream(web.EventStreamOptions{KeepAlive: 200 * time.Millisecond}),
		changed: make(chan struct{}), ending: make(chan struct{}), open: map[chan struct{}]bool{},
	}
	srv := &http.Server{Addr: *addr, Handler: s.routes()}
	srv.SetKeepAlivesEnabled(false)
	log.Fatal(srv.ListenAndServe())
}

func (s *server) routes() http.Handler {
	s.uploads = s.handler(s.limit)
	uploads := s.faulted(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		h := s.uploads
		s.mu.Unlock()
		h.ServeHTTP(w, r)
	}))
	mux := http.NewServeMux()
	mux.Handle("/uploads", uploads)
	mux.Handle("/uploads/", uploads)
	mux.HandleFunc("GET /control/ready", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /events", s.serveEvents)
	mux.HandleFunc("PUT /control", s.configure)
	mux.HandleFunc("POST /control/events", s.appendEvents)
	mux.HandleFunc("POST /control/end", s.end)
	mux.HandleFunc("GET /control/writes", s.written)
	mux.HandleFunc("GET /control/requests", s.log)
	mux.HandleFunc("GET /control/uploads/{id}", s.state)
	mux.HandleFunc("/", s.file)
	return mux
}

func (s *server) handler(limit int64) http.Handler {
	h := upload.Handler{
		Store:    s.store,
		Transfer: web.NewTransfer(limit, 1<<20, 5*time.Second),
		Lifetime: time.Hour,
		Complete: s.complete,
		Logger:   slog.New(slog.NewTextHandler(os.Stderr, nil)),
	}
	return web.NewModule(h.Routes("/uploads"))
}

func (s *server) file(w http.ResponseWriter, r *http.Request) {
	name := path.Clean("/" + r.URL.Path)
	kind, ok := types[path.Ext(name)]
	body, err := os.ReadFile(filepath.Join(s.root, filepath.FromSlash(name)))
	if !ok || err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

func (s *server) configure(w http.ResponseWriter, r *http.Request) {
	var next settings
	if err := json.NewDecoder(r.Body).Decode(&next); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if next.Limit < 0 || next.Count < 0 {
		http.Error(w, "the limit or the count is negative", http.StatusBadRequest)
		return
	}
	next.Count = max(next.Count, 1)
	limit := next.Limit
	if limit == 0 {
		limit = s.limit
	}
	uploads := s.handler(limit)
	s.mu.Lock()
	s.settings = next
	s.uploads = uploads
	s.dropped = map[string]bool{}
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) log(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	requests := s.requests
	s.requests = nil
	s.mu.Unlock()
	if requests == nil {
		requests = []request{}
	}
	writeJSON(w, http.StatusOK, requests)
}

func (s *server) state(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.mu.Lock()
	done, ok := s.done[id]
	s.mu.Unlock()
	if ok {
		writeJSON(w, http.StatusOK, done)
		return
	}
	offset, length, _, _, err := s.store.Progress(r.Context(), id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	mediaType, digest, name, err := s.store.Meta(r.Context(), id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	content, err := s.store.Open(r.Context(), id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer func() { _ = content.Close() }()
	size, sum, err := hash(content)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, state{
		Offset: offset, Length: length, MediaType: mediaType, Name: name,
		Digest: digest, Size: size, SHA256: sum,
	})
}

func (s *server) complete(w http.ResponseWriter, _ *http.Request, f upload.File, content io.Reader) error {
	s.mu.Lock()
	reject := s.fire("reject-complete")
	fail := s.fire("fail-complete")
	s.mu.Unlock()
	if reject {
		return web.Problem{Status: http.StatusUnprocessableEntity, Detail: "the test server rejects the file"}
	}
	if fail {
		return web.Problem{Status: http.StatusServiceUnavailable, Detail: "the test server cannot keep the file"}
	}
	size, sum, err := hash(content)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.done[f.ID] = state{
		Offset: f.Length, Length: f.Length, Complete: true, MediaType: f.MediaType, Name: f.Name,
		Digest: f.Digest, Size: size, SHA256: sum,
	}
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"id": f.ID, "mediaType": f.MediaType, "digest": f.Digest, "name": f.Name, "length": f.Length,
	})
	return nil
}

func (s *server) serveEvents(w http.ResponseWriter, r *http.Request) {
	s.record(r)
	types := r.URL.Query()["type"]
	last := r.Header.Get("Last-Event-ID")
	s.mu.Lock()
	next, known := s.position(last)
	ending := s.ending
	done := make(chan struct{})
	if known {
		s.open[done] = true
	}
	s.mu.Unlock()
	if !known {
		_ = web.Problem{
			Type:   "urn:standards-lab:problem:unknown-cursor",
			Status: http.StatusBadRequest,
			Detail: fmt.Sprintf("no event has the cursor %q", last),
		}.Write(w)
		return
	}
	defer func() {
		s.mu.Lock()
		delete(s.open, done)
		s.mu.Unlock()
		close(done)
	}()
	_ = s.stream.Serve(recording{w, s}, r, func(ctx context.Context, sender *web.EventSender) error {
		for {
			s.mu.Lock()
			pending := s.events[next:]
			changed := s.changed
			s.mu.Unlock()
			for _, e := range pending {
				next++
				if len(types) > 0 && !slices.Contains(types, e.kind) {
					continue
				}
				if err := sender.Send(sse.Event{ID: e.cursor, Data: e.doc}); err != nil {
					return err
				}
			}
			select {
			case <-ctx.Done():
				return nil
			case <-ending:
				return nil
			case <-changed:
			}
		}
	})
}

func (s *server) position(cursor string) (int, bool) {
	if cursor == "" {
		return 0, true
	}
	n, err := strconv.Atoi(cursor)
	if err != nil || n < 1 || n > len(s.events) || strconv.Itoa(n) != cursor {
		return 0, false
	}
	return n, true
}

func (s *server) appendEvents(w http.ResponseWriter, r *http.Request) {
	var batch []appended
	if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	for _, a := range batch {
		if a.Type == "" {
			http.Error(w, "an event's type is empty", http.StatusBadRequest)
			return
		}
	}
	s.mu.Lock()
	cursors := make([]string, 0, len(batch))
	for _, a := range batch {
		cursor := strconv.Itoa(len(s.events) + 1)
		doc := map[string]any{
			"specversion": "1.0", "id": "event-" + cursor, "source": "/test/server", "type": a.Type,
		}
		if len(a.Data) > 0 && string(a.Data) != "null" {
			doc["datacontenttype"] = "application/json"
			doc["data"] = a.Data
		}
		encoded, err := json.Marshal(doc)
		if err != nil {
			s.mu.Unlock()
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		s.events = append(s.events, event{cursor: cursor, kind: a.Type, doc: encoded})
		cursors = append(cursors, cursor)
	}
	close(s.changed)
	s.changed = make(chan struct{})
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, cursors)
}

func (s *server) end(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	close(s.ending)
	s.ending = make(chan struct{})
	open := make([]chan struct{}, 0, len(s.open))
	for done := range s.open {
		open = append(open, done)
	}
	s.mu.Unlock()
	for _, done := range open {
		<-done
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) written(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	writes := s.writes
	s.writes = nil
	s.mu.Unlock()
	if writes == nil {
		writes = []write{}
	}
	writeJSON(w, http.StatusOK, writes)
}

func (s *server) record(r *http.Request) {
	headers := map[string]string{}
	for name, values := range r.Header {
		headers[strings.ToLower(name)] = strings.Join(values, ", ")
	}
	at := float64(time.Now().UnixMicro()) / 1000
	s.mu.Lock()
	s.requests = append(s.requests, request{Method: r.Method, Path: r.URL.Path, Headers: headers, At: at})
	s.mu.Unlock()
}

func (s *server) faulted(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.record(r)
		s.mu.Lock()
		token := s.settings.Token
		authorized := token == "" || r.Header.Get("Authorization") == "Bearer "+token
		fault := ""
		if authorized && s.applies(r) && s.fire(s.settings.Fault) {
			fault = s.settings.Fault
			if fault == "drop-append" {
				s.dropped[r.URL.Path+" "+r.Header.Get("Upload-Offset")] = true
			}
		}
		s.mu.Unlock()
		switch {
		case !authorized:
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"type":"about:blank","status":401,"title":"Unauthorized"}`)
		case fault == "unavailable":
			w.WriteHeader(http.StatusServiceUnavailable)
		case fault == "throttled":
			w.WriteHeader(http.StatusTooManyRequests)
		case fault == "stall":
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
				w.WriteHeader(http.StatusServiceUnavailable)
			}
		case fault == "garble-offset":
			next.ServeHTTP(garbling{w}, r)
		case fault == "lose-created":
			next.ServeHTTP(losing{w}, r)
		case fault == "drop-append":
			_, _ = io.CopyN(io.Discard, r.Body, max(r.ContentLength/2, 1))
			hangUp(w)
		default:
			next.ServeHTTP(w, r)
		}
	})
}

func (s *server) applies(r *http.Request) bool {
	switch s.settings.Fault {
	case "unavailable", "throttled", "stall":
		return true
	case "lose-created":
		return r.Method == http.MethodPost
	case "drop-append":
		return r.Method == http.MethodPatch && !s.dropped[r.URL.Path+" "+r.Header.Get("Upload-Offset")]
	case "garble-offset":
		return r.Method == http.MethodHead
	}
	return false
}

func (s *server) fire(fault string) bool {
	if fault == "" || s.settings.Fault != fault || s.settings.Count < 1 {
		return false
	}
	s.settings.Count--
	return true
}

type recording struct {
	http.ResponseWriter
	s *server
}

func (rec recording) Write(p []byte) (int, error) {
	at := float64(time.Now().UnixMicro()) / 1000
	n, err := rec.ResponseWriter.Write(p)
	rec.s.mu.Lock()
	rec.s.writes = append(rec.s.writes, write{Text: string(p[:n]), At: at})
	rec.s.mu.Unlock()
	return n, err
}

func (rec recording) Unwrap() http.ResponseWriter {
	return rec.ResponseWriter
}

type losing struct {
	http.ResponseWriter
}

func (l losing) WriteHeader(status int) {
	if status == http.StatusCreated {
		hangUp(l.ResponseWriter)
		return
	}
	l.ResponseWriter.WriteHeader(status)
}

func (l losing) Unwrap() http.ResponseWriter {
	return l.ResponseWriter
}

type garbling struct {
	http.ResponseWriter
}

func (g garbling) WriteHeader(status int) {
	g.Header().Set("Upload-Offset", "1.5")
	g.ResponseWriter.WriteHeader(status)
}

func hangUp(w http.ResponseWriter) {
	if conn, _, err := http.NewResponseController(w).Hijack(); err == nil {
		_ = conn.Close()
	}
}

func hash(content io.Reader) (int64, string, error) {
	h := sha256.New()
	n, err := io.Copy(h, content)
	return n, hex.EncodeToString(h.Sum(nil)), err
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
