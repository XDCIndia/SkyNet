package main

import (
	"encoding/binary"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func muxFrame(stream byte, payload string) []byte {
	h := make([]byte, 8)
	h[0] = stream
	binary.BigEndian.PutUint32(h[4:], uint32(len(payload)))
	return append(h, payload...)
}

// fakeDocker serves /containers/xdc/logs on a unix socket and records the query.
func fakeDocker(t *testing.T, body []byte, gotQuery *string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "dk")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "d.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/containers/xdc/logs", func(w http.ResponseWriter, r *http.Request) {
		*gotQuery = r.URL.RawQuery
		w.Write(body)
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(l)
	t.Cleanup(func() { srv.Close() })
	return sock
}

func collect(t *testing.T, f streamFunc, since time.Time) (lines []string, err error) {
	t.Helper()
	stop := make(chan struct{})
	err = f(stop, since, func(l string, _ time.Time) { lines = append(lines, l) })
	return
}

func TestDockerStreamDemuxAndSince(t *testing.T) {
	// A line split across two frames (stdout then stderr) plus a line at/before `since`.
	body := append(muxFrame(1, "2026-10-20T10:00:00.000000000Z old line\n2026-10-20T10:00:01.5Z INFO hel"), muxFrame(2, "lo\n")...)
	var q string
	sock := fakeDocker(t, body, &q)
	since := time.Date(2026, 10, 20, 10, 0, 0, 0, time.UTC)
	lines, err := collect(t, dockerStream(sock, "xdc"), since)
	if err == nil || !strings.Contains(err.Error(), "ended") {
		t.Fatalf("want stream-ended error, got %v", err)
	}
	if len(lines) != 1 || lines[0] != "INFO hello" {
		t.Fatalf("lines = %q", lines)
	}
	if !strings.Contains(q, "follow=1") || !strings.Contains(q, "since=1792490400.000000000") {
		t.Fatalf("query = %s", q)
	}
}

func TestDockerStreamTTYRaw(t *testing.T) {
	var q string
	sock := fakeDocker(t, []byte("2026-10-20T10:00:05Z tty line\n"), &q)
	lines, _ := collect(t, dockerStream(sock, "xdc"), time.Date(2026, 10, 20, 9, 0, 0, 0, time.UTC))
	if len(lines) != 1 || lines[0] != "tty line" {
		t.Fatalf("lines = %q", lines)
	}
}

func TestDockerStreamUnreadableSocketFailsSoft(t *testing.T) {
	if _, err := collect(t, dockerStream(filepath.Join(t.TempDir(), "nope.sock"), "xdc"), time.Time{}); err == nil {
		t.Fatal("expected error")
	}
	// The shipper survives: followStream retries until stop and never panics.
	s, _ := NewStreamLogShipper("n", "docker:xdc", dockerStream("/nonexistent.sock", "xdc"), nil, 10)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() { s.followStream(stop, time.Time{}); close(done) }()
	time.Sleep(50 * time.Millisecond)
	close(stop)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("followStream did not stop")
	}
}

func TestJournaldStreamFakeBinary(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "args")
	script := "#!/bin/sh\necho \"$@\" > " + argsFile + "\necho 'INFO one'\necho 'ERROR two'\n"
	if err := os.WriteFile(filepath.Join(dir, "journalctl"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	lines, err := collect(t, journaldStream("xdc.service"), time.Time{})
	if err == nil || len(lines) != 2 {
		t.Fatalf("lines=%q err=%v", lines, err)
	}
	args, _ := os.ReadFile(argsFile)
	if !strings.Contains(string(args), "-u xdc.service") || !strings.Contains(string(args), "-n 0") {
		t.Fatalf("args = %s", args)
	}
	collect(t, journaldStream("xdc.service"), time.Date(2026, 10, 20, 10, 0, 0, 0, time.UTC))
	args, _ = os.ReadFile(argsFile)
	if !strings.Contains(string(args), "--since 2026-10-20 10:00:00 UTC") {
		t.Fatalf("resume args = %s", args)
	}
}

func TestJournaldMissingBinaryFailsSoft(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if _, err := collect(t, journaldStream("x"), time.Time{}); err == nil {
		t.Fatal("expected error")
	}
}

func TestStreamShipperRedactsRateLimitsAndResumes(t *testing.T) {
	cur := filepath.Join(t.TempDir(), "cursor.json")
	at := time.Date(2026, 10, 20, 10, 0, 7, 0, time.UTC)
	noop := func(<-chan struct{}, time.Time, func(string, time.Time)) error { return nil }
	s, _ := NewStreamLogShipper("n", "docker:xdc", noop, nil, 100)
	s.cursorPath, s.cursorKey, s.maxRate = cur, [2]string{"docker", "xdc"}, 3
	now := time.Now()
	s.mu.Lock()
	for i := 0; i < 5; i++ {
		s.addLine("WARN peer 192.168.1.9 password=hunter2", at, now)
	}
	s.mu.Unlock()
	if s.pendingLen() != 3 || s.dropped != 2 {
		t.Fatalf("pending=%d dropped=%d", s.pendingLen(), s.dropped)
	}
	if got := s.pending[0].Line; got != "WARN peer <ip> password=<redacted>" || s.pending[0].Level != "WARN" {
		t.Fatalf("line = %q", got)
	}
	var posted int
	s.shipOnce(func([]byte) error { posted++; return nil })
	if posted != 1 {
		t.Fatalf("posted = %d", posted)
	}
	if got := loadLogCursor(cur, "docker", "xdc"); !got.Equal(at) {
		t.Fatalf("cursor = %v", got)
	}
	if !loadLogCursor(cur, "docker", "other").IsZero() {
		t.Fatal("cursor must not leak across targets")
	}
}

func TestRedactLogLine(t *testing.T) {
	h := strings.Repeat("ab", 32)
	cases := map[string]string{
		"hash=0x" + h:                         "hash=0x" + h, // block/tx hashes are kept
		"privatekey=0x" + h:                   "privatekey=<redacted>",
		`connect 10.0.0.1:30303 api_key="zz"`: `connect <ip>:30303 api_key="<redacted>"`,
	}
	for in, want := range cases {
		if got := redactLogLine(in); got != want {
			t.Errorf("redact(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestBlockPerfParsersAndSampling(t *testing.T) {
	fixtures := []struct {
		line   string
		client string
		ms, mg float64
		num    int64
	}{
		{`INFO [10-20|12:00:00.000] Imported new chain segment blocks=1 txs=5 mgas=0.105 elapsed=3.2ms mgasps=32.8 number=123 hash=0xabc`, "geth", 3.2, 32.8, 123},
		{`INFO [10-20|12:00:00.000] Imported new chain segment                   blocks=2 txs=9 mgas=1 elapsed=1.5s mgasps=0.66 number=125`, "geth", 1500, 0.66, 125},
		{`2026-10-20T12:00:00Z  INFO Block added to canonical chain number=77 hash=0xab txs=3 gas=2.1 Mgas gas_throughput=41.5 Mgas/second elapsed=50.6ms`, "reth", 50.6, 41.5, 77},
		{`[INFO] [10-20|12:00:00.000] Executed blocks number=900 blk/s=12 tx/s=100 Mgas/s=18.4`, "erigon", 0, 18.4, 900},
	}
	for _, f := range fixtures {
		s, _, ok := parseBlockPerfLine(f.line)
		if !ok || s.Client != f.client || s.ExecMs != f.ms || s.MgasPerSec != f.mg || s.BlockNumber != f.num {
			t.Errorf("%q => %+v ok=%v", f.line, s, ok)
		}
	}
	for _, bad := range []string{"", "INFO nothing here", "Imported new chain segment blocks=1", "Imported new chain segment elapsed=bogus mgasps=x"} {
		if _, _, ok := parseBlockPerfLine(bad); ok {
			t.Errorf("unknown format parsed: %q", bad)
		}
	}
	b := NewBlockPerfSampler(3)
	now := time.Now()
	for i := 0; i < 7; i++ {
		b.Observe(fixtures[0].line, now)
	}
	b.Observe("noise", now)
	if got := b.Drain(); len(got) != 2 {
		t.Fatalf("samples = %d, want 2 (7 blocks / every 3)", len(got))
	}
	if b.Drain() != nil || NewBlockPerfSampler(0) != nil {
		t.Fatal("drain must clear; every=0 disables")
	}
	var nilS *BlockPerfSampler
	nilS.Observe("x", now) // must not panic
}
