package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"sync"
	"time"
)

// Snapshot integrity + restore telemetry (#733).
//
// Bootstrap tooling restores a node from a chain snapshot and then records
// what it did in a small JSON state file (see snapshotRestoreState below).
// The agent watches that file, re-verifies the recorded SHA-256 against the
// restored archive, and attaches the result to every heartbeat so the
// dashboard can track restore success/failure and detect tampered or
// corrupt snapshots across the fleet.

// Integrity status values reported in SnapshotTelemetry.IntegrityStatus.
const (
	IntegrityUnknown  = "unknown"  // no checksum recorded, or archive unreadable
	IntegrityOK       = "ok"       // recorded checksum matches the archive on disk
	IntegrityMismatch = "mismatch" // recorded checksum does NOT match the archive
)

// Restore outcome values reported in SnapshotTelemetry.RestoreStatus.
const (
	RestoreSucceeded = "succeeded"
	RestoreFailed    = "failed"
)

// snapshotRestoreState mirrors the state file written by bootstrap tooling
// after restoring from a snapshot. Only restored_at and success are
// required; everything else is best-effort metadata.
type snapshotRestoreState struct {
	RestoredAt      string  `json:"restored_at"`      // RFC3339 timestamp of the restore
	Success         bool    `json:"success"`          // whether the restore completed
	Source          string  `json:"source"`           // snapshot name or URL used
	DurationSeconds float64 `json:"duration_seconds"` // wall-clock time the restore took
	SizeBytes       uint64  `json:"size_bytes"`       // bytes restored
	ArchivePath     string  `json:"archive_path"`     // snapshot archive on disk (for integrity check)
	ChecksumSHA256  string  `json:"checksum_sha256"`  // expected SHA-256 of the archive (hex)
}

// SnapshotTelemetry is the snapshot section of the heartbeat payload.
type SnapshotTelemetry struct {
	RestoreStatus      string  `json:"restore_status"` // succeeded | failed
	RestoredAt         string  `json:"restored_at"`
	Source             string  `json:"source,omitempty"`
	DurationSeconds    float64 `json:"duration_seconds,omitempty"`
	SizeBytes          uint64  `json:"size_bytes,omitempty"`
	IntegrityStatus    string  `json:"integrity_status"` // ok | mismatch | unknown
	IntegrityCheckedAt string  `json:"integrity_checked_at"`
}

// SnapshotMonitor reads the restore state file and caches the derived
// telemetry, re-verifying the archive checksum only when the state file
// changes (hashing a multi-GB archive every heartbeat would be wasteful).
// Safe for concurrent use.
type SnapshotMonitor struct {
	path string

	mu       sync.Mutex
	modTime  time.Time
	cached   *SnapshotTelemetry
	cacheErr bool // state file unreadable/invalid at modTime
}

// NewSnapshotMonitor returns a monitor watching the given state file path.
func NewSnapshotMonitor(path string) *SnapshotMonitor {
	return &SnapshotMonitor{path: path}
}

// Telemetry returns the current snapshot telemetry, or nil when no restore
// state file exists (node never restored from a snapshot). Read/parse
// failures are logged and reported as no telemetry — a broken state file
// must never kill the heartbeat.
func (m *SnapshotMonitor) Telemetry() *SnapshotTelemetry {
	info, err := os.Stat(m.path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("WARN snapshot state stat failed: %v", err)
		}
		return nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if info.ModTime().Equal(m.modTime) {
		if m.cacheErr {
			return nil
		}
		return m.cached
	}

	t, err := m.build()
	m.modTime = info.ModTime()
	if err != nil {
		log.Printf("WARN snapshot state unreadable: %v", err)
		m.cached = nil
		m.cacheErr = true
		return nil
	}
	m.cached = t
	m.cacheErr = false
	return t
}

// build reads and validates the state file and derives telemetry from it.
func (m *SnapshotMonitor) build() (*SnapshotTelemetry, error) {
	raw, err := os.ReadFile(m.path)
	if err != nil {
		return nil, err
	}
	var st snapshotRestoreState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("parse %s: %w", m.path, err)
	}
	if st.RestoredAt == "" {
		return nil, fmt.Errorf("parse %s: missing restored_at", m.path)
	}

	t := &SnapshotTelemetry{
		RestoreStatus:      RestoreSucceeded,
		RestoredAt:         st.RestoredAt,
		Source:             st.Source,
		DurationSeconds:    st.DurationSeconds,
		SizeBytes:          st.SizeBytes,
		IntegrityCheckedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if !st.Success {
		t.RestoreStatus = RestoreFailed
	}
	t.IntegrityStatus = verifyIntegrity(st)
	return t, nil
}

// verifyIntegrity recomputes the archive's SHA-256 and compares it to the
// recorded checksum. Without a recorded checksum (or with an unreadable
// archive) integrity is unknown rather than failed.
func verifyIntegrity(st snapshotRestoreState) string {
	if st.ChecksumSHA256 == "" || st.ArchivePath == "" {
		return IntegrityUnknown
	}
	sum, err := sha256File(st.ArchivePath)
	if err != nil {
		log.Printf("WARN snapshot integrity check failed: %v", err)
		return IntegrityUnknown
	}
	if sum == st.ChecksumSHA256 {
		return IntegrityOK
	}
	return IntegrityMismatch
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
