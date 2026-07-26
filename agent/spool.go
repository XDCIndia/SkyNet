// spool.go implements the agent-side store-and-forward buffer (#666).
// Heartbeats that cannot be delivered are appended to a local JSON-lines
// file and replayed, oldest first, once the dashboard is reachable again.
// The original payload bytes are resent verbatim, so ordering and the
// original timestamps are preserved.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Spool is a disk-backed FIFO buffer for undelivered heartbeat payloads.
// Safe for concurrent use. All errors are logged internally; the spool
// degrades to a no-op rather than ever killing the heartbeat loop.
type Spool struct {
	path       string
	maxEntries int           // cap on buffered payloads; oldest are dropped first
	maxAge     time.Duration // payloads older than this are discarded on enqueue/flush

	mu sync.Mutex
}

// NewSpool creates (if needed) the spool directory and returns a Spool for
// the given node. Each node gets its own file so multiple agents can share
// one spool directory.
func NewSpool(dir, nodeID string, maxEntries int, maxAge time.Duration) (*Spool, error) {
	if maxEntries <= 0 {
		maxEntries = 10000
	}
	if maxAge <= 0 {
		maxAge = 24 * time.Hour
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create spool dir: %w", err)
	}
	name := "spool-" + sanitizeFileName(nodeID) + ".jsonl"
	return &Spool{
		path:       filepath.Join(dir, name),
		maxEntries: maxEntries,
		maxAge:     maxAge,
	}, nil
}

// sanitizeFileName keeps a node ID safe for use as a file name.
func sanitizeFileName(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9',
			r == '-', r == '_', r == '.':
			return r
		default:
			return '_'
		}
	}, s)
}

// Len reports how many payloads are currently buffered.
func (s *Spool) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.readLocked(time.Now())
	if err != nil {
		return 0
	}
	return len(entries)
}

// Enqueue appends a serialized heartbeat payload to the spool. Expired
// entries are pruned first; if the buffer is still full, the oldest entry
// is dropped to make room.
func (s *Spool) Enqueue(payload []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := s.readLocked(time.Now())
	if err != nil {
		log.Printf("WARN spool read failed, starting fresh: %v", err)
		entries = nil
	}
	entries = append(entries, payload)
	if len(entries) > s.maxEntries {
		dropped := len(entries) - s.maxEntries
		log.Printf("WARN spool full (%d entries), dropping %d oldest", s.maxEntries, dropped)
		entries = entries[dropped:]
	}
	if err := s.writeLocked(entries); err != nil {
		log.Printf("ERROR spool write: %v", err)
	}
}

// Flush replays buffered payloads oldest-first via post. It stops at the
// first delivery failure (preserving ordering) and leaves the failed payload
// plus everything after it on disk for the next attempt. Returns nil when
// the spool is empty or fully drained.
func (s *Spool) Flush(post func(payload []byte) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := s.readLocked(time.Now())
	if err != nil {
		return fmt.Errorf("spool read: %w", err)
	}
	for i, payload := range entries {
		if err := post(payload); err != nil {
			// Keep the failed entry and everything after it, in order.
			if werr := s.writeLocked(entries[i:]); werr != nil {
				log.Printf("ERROR spool rewrite after failed flush: %v", werr)
			}
			return err
		}
	}
	if len(entries) > 0 {
		if err := s.writeLocked(nil); err != nil {
			log.Printf("ERROR spool truncate after flush: %v", err)
		}
		log.Printf("spool drained: replayed %d buffered heartbeat(s)", len(entries))
	}
	return nil
}

// readLocked loads the spool file, dropping corrupt lines and entries whose
// original heartbeat timestamp is older than maxAge.
func (s *Spool) readLocked(now time.Time) ([][]byte, error) {
	f, err := os.Open(s.path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var entries [][]byte
	cutoff := now.Add(-s.maxAge)
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var hb struct {
			Timestamp string `json:"timestamp"`
		}
		if err := json.Unmarshal(line, &hb); err != nil {
			log.Printf("WARN spool: dropping corrupt line: %v", err)
			continue
		}
		if ts, err := time.Parse(time.RFC3339, hb.Timestamp); err == nil && ts.Before(cutoff) {
			continue // silently expire
		}
		entries = append(entries, append([]byte(nil), line...))
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return entries, nil
}

// writeLocked rewrites the spool file atomically (tmp file + rename). A nil
// or empty slice truncates the spool.
func (s *Spool) writeLocked(entries [][]byte) error {
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	for _, e := range entries {
		if _, err := w.Write(e); err != nil {
			f.Close()
			os.Remove(tmp)
			return err
		}
		if err := w.WriteByte('\n'); err != nil {
			f.Close()
			os.Remove(tmp)
			return err
		}
	}
	if err := w.Flush(); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, s.path)
}
