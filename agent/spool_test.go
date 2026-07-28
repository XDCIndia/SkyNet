package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// payload builds a minimal serialized heartbeat with the given timestamp.
func payload(t *testing.T, nodeID, ts string) []byte {
	t.Helper()
	hb := newHeartbeat(nodeID, HostMetrics{CPUPct: 1})
	hb.Timestamp = ts
	body, err := json.Marshal(hb)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return body
}

func TestSpoolEnqueueFlushPreservesOrderAndTimestamps(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}

	t1 := time.Now().UTC().Add(-3 * time.Minute).Truncate(time.Second)
	t2 := t1.Add(time.Minute)
	t3 := t1.Add(2 * time.Minute)
	s.Enqueue(payload(t, "node-1", t1.Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", t2.Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", t3.Format(time.RFC3339)))

	if got := s.Len(); got != 3 {
		t.Fatalf("Len = %d, want 3", got)
	}

	var got []string
	err = s.Flush(func(p []byte) error {
		var hb Heartbeat
		if err := json.Unmarshal(p, &hb); err != nil {
			return err
		}
		got = append(got, hb.Timestamp)
		return nil
	})
	if err != nil {
		t.Fatalf("Flush: %v", err)
	}

	want := []string{
		t1.Format(time.RFC3339),
		t2.Format(time.RFC3339),
		t3.Format(time.RFC3339),
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("replay order/timestamps = %v, want %v", got, want)
	}
	if got := s.Len(); got != 0 {
		t.Errorf("spool must be empty after successful flush, Len = %d", got)
	}
}

func TestSpoolFlushStopsAtFirstFailure(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}

	now := time.Now().UTC()
	s.Enqueue(payload(t, "node-1", now.Add(-2*time.Minute).Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", now.Add(-time.Minute).Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", now.Format(time.RFC3339)))

	calls := 0
	err = s.Flush(func(p []byte) error {
		calls++
		return fmt.Errorf("endpoint down")
	})
	if err == nil {
		t.Fatal("Flush must return the delivery error")
	}
	if calls != 1 {
		t.Errorf("Flush must stop at first failure, calls = %d", calls)
	}
	if got := s.Len(); got != 3 {
		t.Errorf("all 3 entries must remain after failed flush, Len = %d", got)
	}
}

func TestSpoolDropsOldestWhenFull(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 2, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}

	now := time.Now().UTC()
	s.Enqueue(payload(t, "node-1", now.Add(-3*time.Minute).Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", now.Add(-2*time.Minute).Format(time.RFC3339)))
	s.Enqueue(payload(t, "node-1", now.Add(-time.Minute).Format(time.RFC3339)))

	if got := s.Len(); got != 2 {
		t.Fatalf("Len = %d, want 2 (cap)", got)
	}

	var first Heartbeat
	flushed := 0
	if err := s.Flush(func(p []byte) error {
		if flushed == 0 {
			json.Unmarshal(p, &first)
		}
		flushed++
		return nil
	}); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	// The oldest entry must have been dropped.
	want := now.Add(-2 * time.Minute).UTC().Format(time.RFC3339)
	if first.Timestamp != want {
		t.Errorf("oldest surviving timestamp = %s, want %s", first.Timestamp, want)
	}
}

func TestSpoolExpiresOldEntries(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 100, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}

	now := time.Now().UTC()
	s.Enqueue(payload(t, "node-1", now.Add(-time.Hour).Format(time.RFC3339)))     // expired
	s.Enqueue(payload(t, "node-1", now.Add(-5*time.Minute).Format(time.RFC3339))) // fresh

	if got := s.Len(); got != 1 {
		t.Errorf("expired entries must be pruned, Len = %d, want 1", got)
	}
}

func TestSpoolDropsCorruptLines(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}

	// Pre-seed the file with a corrupt line plus a valid one.
	good := payload(t, "node-1", time.Now().UTC().Format(time.RFC3339))
	content := append([]byte("{not json\n"), good...)
	content = append(content, '\n')
	if err := os.WriteFile(s.path, content, 0o644); err != nil {
		t.Fatalf("seed spool: %v", err)
	}

	if got := s.Len(); got != 1 {
		t.Errorf("corrupt line must be skipped, Len = %d, want 1", got)
	}
}

func TestSpoolMissingFileIsEmpty(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}
	if got := s.Len(); got != 0 {
		t.Errorf("Len = %d, want 0 for missing spool file", got)
	}
	if err := s.Flush(func([]byte) error {
		t.Error("post must not be called on an empty spool")
		return nil
	}); err != nil {
		t.Errorf("Flush on empty spool: %v", err)
	}
}

func TestNewSpoolSanitizesNodeID(t *testing.T) {
	dir := t.TempDir()
	s, err := NewSpool(dir, "../evil/node", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}
	if filepath.Dir(s.path) != dir {
		t.Errorf("spool path escaped dir: %s", s.path)
	}
	s.Enqueue(payload(t, "node", time.Now().UTC().Format(time.RFC3339)))
	if got := s.Len(); got != 1 {
		t.Errorf("Len = %d, want 1", got)
	}
}

// heartbeatServer records every heartbeat body it receives and can be
// toggled between healthy and failing.
type heartbeatServer struct {
	mu     sync.Mutex
	bodies []Heartbeat
	fail   bool
}

func (h *heartbeatServer) handler(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.fail {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	body, _ := io.ReadAll(r.Body)
	var hb Heartbeat
	if err := json.Unmarshal(body, &hb); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	h.bodies = append(h.bodies, hb)
}

func (h *heartbeatServer) setFail(f bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.fail = f
}

func (h *heartbeatServer) received() []Heartbeat {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]Heartbeat(nil), h.bodies...)
}

func TestSendHeartbeatStoreAndForward(t *testing.T) {
	srv := &heartbeatServer{fail: true}
	ts := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer ts.Close()

	dir := t.TempDir()
	spool, err := NewSpool(dir, "node-1", 100, time.Hour)
	if err != nil {
		t.Fatalf("NewSpool: %v", err)
	}
	collector := newFakeCollector(baseFake())
	post := func(p []byte) error { return postHeartbeat(ts.URL, "", p) }

	// Endpoint down: three heartbeats are buffered, none delivered.
	sendHeartbeat(collector, nil, nil, nil, "", "", spool, nil, nil, nil, nil, nil, post, "node-1", nil)
	sendHeartbeat(collector, nil, nil, nil, "", "", spool, nil, nil, nil, nil, nil, post, "node-1", nil)
	sendHeartbeat(collector, nil, nil, nil, "", "", spool, nil, nil, nil, nil, nil, post, "node-1", nil)

	if got := len(srv.received()); got != 0 {
		t.Fatalf("server received %d heartbeats while down, want 0", got)
	}
	if got := spool.Len(); got != 3 {
		t.Fatalf("spool Len = %d, want 3 buffered", got)
	}

	// Endpoint recovers: the next tick replays the buffer in order
	// (original timestamps) and then delivers the fresh heartbeat.
	srv.setFail(false)
	sendHeartbeat(collector, nil, nil, nil, "", "", spool, nil, nil, nil, nil, nil, post, "node-1", nil)

	got := srv.received()
	if len(got) != 4 {
		t.Fatalf("server received %d heartbeats, want 3 replayed + 1 fresh", len(got))
	}
	for i := 1; i < len(got); i++ {
		prev, _ := time.Parse(time.RFC3339, got[i-1].Timestamp)
		cur, _ := time.Parse(time.RFC3339, got[i].Timestamp)
		if cur.Before(prev) {
			t.Errorf("ordering violated: %s after %s", got[i].Timestamp, got[i-1].Timestamp)
		}
	}
	// Buffered timestamps must be the originals, not rewritten at replay:
	// they were all generated before the fresh heartbeat.
	for _, hb := range got[:3] {
		bufTS, _ := time.Parse(time.RFC3339, hb.Timestamp)
		freshTS, _ := time.Parse(time.RFC3339, got[3].Timestamp)
		if bufTS.After(freshTS) {
			t.Errorf("buffered timestamp %s is after fresh %s; timestamps look rewritten", hb.Timestamp, got[3].Timestamp)
		}
	}
	if got := spool.Len(); got != 0 {
		t.Errorf("spool must be drained after reconnect, Len = %d", got)
	}
}

func TestSendHeartbeatWithoutSpoolStillWorks(t *testing.T) {
	srv := &heartbeatServer{}
	ts := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer ts.Close()

	collector := newFakeCollector(baseFake())
	post := func(p []byte) error { return postHeartbeat(ts.URL, "", p) }
	sendHeartbeat(collector, nil, nil, nil, "", "", nil, nil, nil, nil, nil, nil, post, "node-1", nil)

	if got := len(srv.received()); got != 1 {
		t.Errorf("server received %d heartbeats, want 1", got)
	}
}

func TestPostHeartbeat5xxIsRetryable(t *testing.T) {
	srv := &heartbeatServer{fail: true}
	ts := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer ts.Close()

	if err := postHeartbeat(ts.URL, "", []byte("{}")); err == nil {
		t.Error("5xx must be returned as an error so the payload is spooled")
	}
}
