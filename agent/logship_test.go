package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseLogLevel(t *testing.T) {
	cases := []struct {
		line  string
		level string
	}{
		{`INFO [07-26|12:00:00.000] Imported new chain segment`, "INFO"},
		{`ERROR[07-26|12:00:00.000] Header broke chain ancestry`, "ERROR"},
		{`WARN [07-26|12:00:00.000] Synchronisation failed, retrying`, "WARN"},
		{`WARNING: something deprecated`, "WARN"},
		{`DEBUG [07-26|12:00:00.000] peer connected`, "DEBUG"},
		{`TRACE [07-26|12:00:00.000] wire msg`, "TRACE"},
		{`CRIT [07-26|12:00:00.000] consensus failure`, "ERROR"},
		{`FATAL: database corruption detected`, "ERROR"},
		{`t=2026-07-26T12:00:00+0000 lvl=INFO msg="hello"`, "INFO"},
		{"just a plain message without any token", "INFO"},
		// Case-sensitive on purpose: lowercase prose must not flip the level.
		{"error handling improved in this path", "INFO"},
	}
	for _, c := range cases {
		if got := parseLogLevel(c.line); got != c.level {
			t.Errorf("parseLogLevel(%q) = %q, want %q", c.line, got, c.level)
		}
	}
}

func TestNewLogShipperStartsAtEndOfFile(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	existing := "INFO [07-26|11:59:59.000] old line\n"
	if err := os.WriteFile(logFile, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	s, err := NewLogShipper("node-1", logFile, nil, 10)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	if got := s.pendingLen(); got != 0 {
		t.Fatalf("pending = %d, want 0 (pre-existing content must not be shipped)", got)
	}
}

func TestNewLogShipperMissingFileTolerated(t *testing.T) {
	s, err := NewLogShipper("node-1", filepath.Join(t.TempDir(), "not-there-yet.log"), nil, 10)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce on missing file: %v", err)
	}
}

func TestNewLogShipperRequiresArgs(t *testing.T) {
	if _, err := NewLogShipper("", "x.log", nil, 10); err == nil {
		t.Error("empty node id must fail")
	}
	if _, err := NewLogShipper("node-1", "", nil, 10); err == nil {
		t.Error("empty file path must fail")
	}
}

// appendLog appends lines to the log file, creating it if needed.
func appendLog(t *testing.T, path, content string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(content); err != nil {
		t.Fatal(err)
	}
}

// collectBatches runs collect + ship against srv and returns every decoded
// batch the server received (in arrival order).
//
// The handler runs on the httptest server's own goroutine, which can race
// with the test goroutine reading batches back out (most visibly in
// TestLogShipperRunCollectsAndStops, where a background Run loop keeps
// posting while the test polls for results). mu guards every access so
// go test -race sees no unsynchronised access to the slice.
type batchRecorder struct {
	mu      sync.Mutex
	batches []LogBatch
}

func (r *batchRecorder) handler(w http.ResponseWriter, req *http.Request) {
	var b LogBatch
	if err := json.NewDecoder(req.Body).Decode(&b); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	r.mu.Lock()
	r.batches = append(r.batches, b)
	r.mu.Unlock()
	w.WriteHeader(http.StatusOK)
}

// snapshot returns a copy of the batches received so far, safe to read
// concurrently with the handler above.
func (r *batchRecorder) snapshot() []LogBatch {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]LogBatch, len(r.batches))
	copy(out, r.batches)
	return out
}

// count returns the number of batches received so far.
func (r *batchRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.batches)
}

func TestLogShipperShipsNewLinesInBatches(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	if err := os.WriteFile(logFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	rec := &batchRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(rec.handler))
	defer srv.Close()

	s, err := NewLogShipper("node-1", logFile, nil, 2) // batch size 2 to force splits
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}
	post := func(p []byte) error { return postJSON(srv.URL, p) }

	appendLog(t, logFile,
		"INFO [07-26|12:00:01.000] one\n"+
			"WARN [07-26|12:00:02.000] two\n"+
			"ERROR[07-26|12:00:03.000] three\n")
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	s.shipOnce(post)

	batches := rec.snapshot()
	if len(batches) != 2 {
		t.Fatalf("received %d batches, want 2", len(batches))
	}
	if got := len(batches[0].Entries) + len(batches[1].Entries); got != 3 {
		t.Fatalf("received %d entries, want 3", got)
	}
	if batches[0].NodeID != "node-1" {
		t.Errorf("batch node_id = %q, want node-1", batches[0].NodeID)
	}
	if batches[0].Source != "xdc.log" {
		t.Errorf("batch source = %q, want xdc.log", batches[0].Source)
	}
	if got := batches[1].Entries[0].Level; got != "ERROR" {
		t.Errorf("third entry level = %q, want ERROR", got)
	}
	if s.pendingLen() != 0 {
		t.Errorf("pending = %d, want 0 after successful ship", s.pendingLen())
	}

	// Second collect must only ship lines appended since the first.
	appendLog(t, logFile, "INFO [07-26|12:00:04.000] four\n")
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	s.shipOnce(post)
	batches = rec.snapshot()
	if len(batches) != 3 {
		t.Fatalf("received %d batches after append, want 3", len(batches))
	}
	last := batches[2].Entries
	if len(last) != 1 || last[0].Line != "INFO [07-26|12:00:04.000] four" {
		t.Errorf("incremental batch = %+v, want only the new line", last)
	}
}

func TestLogShipperSkipsBlankAndKeepsPartialLine(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	if err := os.WriteFile(logFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := NewLogShipper("node-1", logFile, nil, 10)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}

	// A line without a trailing newline must not be collected yet.
	appendLog(t, logFile, "\nINFO complete line\nPARTIAL without newline")
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	if got := s.pendingLen(); got != 1 {
		t.Fatalf("pending = %d, want 1 (blank skipped, partial withheld)", got)
	}

	appendLog(t, logFile, " completed\n")
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	if got := s.pendingLen(); got != 2 {
		t.Fatalf("pending = %d, want 2", got)
	}
	s.mu.Lock()
	last := s.pending[1].Line
	s.mu.Unlock()
	if last != "PARTIAL without newline completed" {
		t.Errorf("reassembled line = %q", last)
	}
}

func TestLogShipperHandlesRotation(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	appendLog(t, logFile, strings.Repeat("INFO padding line\n", 10))

	s, err := NewLogShipper("node-1", logFile, nil, 100)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}

	// Rotate: replace with a shorter file — the tail must restart from 0.
	if err := os.WriteFile(logFile, []byte("INFO fresh start\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	if got := s.pendingLen(); got != 1 {
		t.Fatalf("pending = %d after rotation, want 1", got)
	}
	s.mu.Lock()
	line := s.pending[0].Line
	s.mu.Unlock()
	if line != "INFO fresh start" {
		t.Errorf("line after rotation = %q", line)
	}
}

func TestLogShipperTruncatesLongLines(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	long := "INFO " + strings.Repeat("x", maxLogLineLength*3) + "\n"
	if err := os.WriteFile(logFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := NewLogShipper("node-1", logFile, nil, 10)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}
	appendLog(t, logFile, long)
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}
	s.mu.Lock()
	got := len(s.pending[0].Line)
	s.mu.Unlock()
	if got != maxLogLineLength {
		t.Errorf("line length = %d, want capped at %d", got, maxLogLineLength)
	}
}

func TestLogShipperSpoolsAndReplaysOnFailure(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	if err := os.WriteFile(logFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	spool, err := NewSpool(filepath.Join(dir, "spool"), "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}
	s, err := NewLogShipper("node-1", logFile, spool, 10)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}

	appendLog(t, logFile, "ERROR something broke\n")
	if err := s.collectOnce(time.Now()); err != nil {
		t.Fatalf("collectOnce: %v", err)
	}

	// Failing endpoint: the batch must be spooled and removed from pending.
	failing := func([]byte) error { return fmt.Errorf("connection refused") }
	s.shipOnce(failing)
	if got := s.pendingLen(); got != 0 {
		t.Errorf("pending = %d, want 0 (failed batch is owned by the spool)", got)
	}
	if got := spool.Len(); got != 1 {
		t.Fatalf("spool len = %d, want 1", got)
	}

	// Recovered endpoint: replay delivers the original batch.
	rec := &batchRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(rec.handler))
	defer srv.Close()
	s.shipOnce(func(p []byte) error { return postJSON(srv.URL, p) })
	if got := spool.Len(); got != 0 {
		t.Errorf("spool len = %d after replay, want 0", got)
	}
	batches := rec.snapshot()
	if len(batches) != 1 || len(batches[0].Entries) != 1 {
		t.Fatalf("replayed batches = %+v, want 1 batch with 1 entry", batches)
	}
	if batches[0].Entries[0].Line != "ERROR something broke" {
		t.Errorf("replayed line = %q", batches[0].Entries[0].Line)
	}
}

func TestLogShipperRunCollectsAndStops(t *testing.T) {
	dir := t.TempDir()
	logFile := filepath.Join(dir, "xdc.log")
	if err := os.WriteFile(logFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	rec := &batchRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(rec.handler))
	defer srv.Close()

	s, err := NewLogShipper("node-1", logFile, nil, 100)
	if err != nil {
		t.Fatalf("NewLogShipper: %v", err)
	}
	stop := make(chan struct{})
	go s.Run(stop, 10*time.Millisecond, func(p []byte) error { return postJSON(srv.URL, p) })

	appendLog(t, logFile, "INFO via run loop\n")
	deadline := time.Now().Add(2 * time.Second)
	for rec.count() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	close(stop)
	if rec.count() == 0 {
		t.Fatal("Run never shipped the appended line")
	}
}
