package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// writeArchive writes a fake snapshot archive and returns its path + SHA-256.
func writeArchive(t *testing.T, dir string, content []byte) (string, string) {
	t.Helper()
	path := filepath.Join(dir, "xdcchain.tar")
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatalf("write archive: %v", err)
	}
	sum := sha256.Sum256(content)
	return path, hex.EncodeToString(sum[:])
}

// writeState writes a snapshot restore state file with a modtime guaranteed
// to differ from any previously written state file (modtime is the cache key).
func writeState(t *testing.T, path string, st snapshotRestoreState, modTime time.Time) {
	t.Helper()
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal state: %v", err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatalf("write state: %v", err)
	}
	if err := os.Chtimes(path, modTime, modTime); err != nil {
		t.Fatalf("chtimes state: %v", err)
	}
}

func goodState(archivePath, checksum string) snapshotRestoreState {
	return snapshotRestoreState{
		RestoredAt:      "2026-07-26T10:00:00Z",
		Success:         true,
		Source:          "https://download.xinfin.network/xdcchain.tar",
		DurationSeconds: 612.5,
		SizeBytes:       123456789,
		ArchivePath:     archivePath,
		ChecksumSHA256:  checksum,
	}
}

func TestSnapshotTelemetryNoStateFile(t *testing.T) {
	m := NewSnapshotMonitor(filepath.Join(t.TempDir(), "missing.json"))
	if got := m.Telemetry(); got != nil {
		t.Errorf("Telemetry = %+v, want nil when no state file exists", got)
	}
}

func TestSnapshotTelemetryIntegrityOK(t *testing.T) {
	dir := t.TempDir()
	archive, sum := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")
	writeState(t, statePath, goodState(archive, sum), time.Now())

	got := NewSnapshotMonitor(statePath).Telemetry()
	if got == nil {
		t.Fatal("Telemetry = nil, want telemetry")
	}
	if got.RestoreStatus != RestoreSucceeded {
		t.Errorf("RestoreStatus = %q, want %q", got.RestoreStatus, RestoreSucceeded)
	}
	if got.IntegrityStatus != IntegrityOK {
		t.Errorf("IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityOK)
	}
	if got.RestoredAt != "2026-07-26T10:00:00Z" {
		t.Errorf("RestoredAt = %q", got.RestoredAt)
	}
	if got.DurationSeconds != 612.5 || got.SizeBytes != 123456789 {
		t.Errorf("restore metadata wrong: %+v", got)
	}
	if got.IntegrityCheckedAt == "" {
		t.Error("IntegrityCheckedAt must be set")
	}
}

func TestSnapshotTelemetryIntegrityMismatch(t *testing.T) {
	dir := t.TempDir()
	archive, _ := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")
	st := goodState(archive, "deadbeef")
	writeState(t, statePath, st, time.Now())

	got := NewSnapshotMonitor(statePath).Telemetry()
	if got == nil {
		t.Fatal("Telemetry = nil, want telemetry")
	}
	if got.IntegrityStatus != IntegrityMismatch {
		t.Errorf("IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityMismatch)
	}
}

func TestSnapshotTelemetryUnknownWithoutChecksum(t *testing.T) {
	dir := t.TempDir()
	archive, _ := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")
	st := goodState(archive, "")
	st.ChecksumSHA256 = ""
	writeState(t, statePath, st, time.Now())

	got := NewSnapshotMonitor(statePath).Telemetry()
	if got == nil {
		t.Fatal("Telemetry = nil, want telemetry")
	}
	if got.IntegrityStatus != IntegrityUnknown {
		t.Errorf("IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityUnknown)
	}
}

func TestSnapshotTelemetryUnknownWhenArchiveMissing(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "snapshot-restore.json")
	st := goodState(filepath.Join(dir, "gone.tar"), "deadbeef")
	writeState(t, statePath, st, time.Now())

	got := NewSnapshotMonitor(statePath).Telemetry()
	if got == nil {
		t.Fatal("Telemetry = nil, want telemetry")
	}
	if got.IntegrityStatus != IntegrityUnknown {
		t.Errorf("IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityUnknown)
	}
}

func TestSnapshotTelemetryFailedRestore(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "snapshot-restore.json")
	st := goodState("", "")
	st.Success = false
	writeState(t, statePath, st, time.Now())

	got := NewSnapshotMonitor(statePath).Telemetry()
	if got == nil {
		t.Fatal("Telemetry = nil, want telemetry")
	}
	if got.RestoreStatus != RestoreFailed {
		t.Errorf("RestoreStatus = %q, want %q", got.RestoreStatus, RestoreFailed)
	}
}

func TestSnapshotMonitorCachesUntilStateFileChanges(t *testing.T) {
	dir := t.TempDir()
	archive, sum := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")

	mtime1 := time.Now().Add(-time.Hour).Truncate(time.Second)
	writeState(t, statePath, goodState(archive, sum), mtime1)

	m := NewSnapshotMonitor(statePath)
	first := m.Telemetry()
	if first == nil || first.IntegrityStatus != IntegrityOK {
		t.Fatalf("first Telemetry = %+v, want ok", first)
	}

	// Corrupt the archive without touching the state file: the cached
	// result must be returned (no re-hash while the state file is unchanged).
	if err := os.WriteFile(archive, []byte("tampered"), 0o644); err != nil {
		t.Fatalf("tamper archive: %v", err)
	}
	if got := m.Telemetry(); got.IntegrityStatus != IntegrityOK {
		t.Errorf("cached IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityOK)
	}

	// A new restore rewrites the state file (new modtime): the monitor
	// re-verifies and now detects the tampered archive.
	mtime2 := mtime1.Add(time.Minute)
	writeState(t, statePath, goodState(archive, sum), mtime2)
	if got := m.Telemetry(); got.IntegrityStatus != IntegrityMismatch {
		t.Errorf("re-checked IntegrityStatus = %q, want %q", got.IntegrityStatus, IntegrityMismatch)
	}
}

func TestSnapshotMonitorInvalidStateFileRecovers(t *testing.T) {
	dir := t.TempDir()
	archive, sum := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")

	mtime1 := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.WriteFile(statePath, []byte("{not json"), 0o644); err != nil {
		t.Fatalf("write state: %v", err)
	}
	if err := os.Chtimes(statePath, mtime1, mtime1); err != nil {
		t.Fatalf("chtimes state: %v", err)
	}

	m := NewSnapshotMonitor(statePath)
	if got := m.Telemetry(); got != nil {
		t.Errorf("Telemetry = %+v, want nil for invalid state file", got)
	}

	// Tooling fixes the file: the monitor must recover.
	writeState(t, statePath, goodState(archive, sum), mtime1.Add(time.Minute))
	got := m.Telemetry()
	if got == nil || got.IntegrityStatus != IntegrityOK {
		t.Errorf("Telemetry after fix = %+v, want ok", got)
	}
}

func TestSendHeartbeatIncludesSnapshotTelemetry(t *testing.T) {
	srv := &heartbeatServer{}
	ts := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer ts.Close()

	dir := t.TempDir()
	archive, sum := writeArchive(t, dir, []byte("snapshot-bytes"))
	statePath := filepath.Join(dir, "snapshot-restore.json")
	writeState(t, statePath, goodState(archive, sum), time.Now())

	collector := newFakeCollector(baseFake())
	post := func(p []byte) error { return postHeartbeat(ts.URL, "", p) }
	sendHeartbeat(collector, nil, nil, nil, "", "", nil, NewSnapshotMonitor(statePath), nil, nil, nil, nil, post, "node-1", nil)

	got := srv.received()
	if len(got) != 1 {
		t.Fatalf("server received %d heartbeats, want 1", len(got))
	}
	snap := got[0].Snapshot
	if snap == nil {
		t.Fatal("heartbeat missing snapshot telemetry")
	}
	if snap.RestoreStatus != RestoreSucceeded || snap.IntegrityStatus != IntegrityOK {
		t.Errorf("snapshot telemetry wrong: %+v", snap)
	}
}

func TestSendHeartbeatOmitsSnapshotWhenDisabled(t *testing.T) {
	srv := &heartbeatServer{}
	ts := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer ts.Close()

	collector := newFakeCollector(baseFake())
	post := func(p []byte) error { return postHeartbeat(ts.URL, "", p) }
	sendHeartbeat(collector, nil, nil, nil, "", "", nil, nil, nil, nil, nil, nil, post, "node-1", nil)

	got := srv.received()
	if len(got) != 1 {
		t.Fatalf("server received %d heartbeats, want 1", len(got))
	}
	if got[0].Snapshot != nil {
		t.Errorf("snapshot telemetry must be omitted when disabled, got %+v", got[0].Snapshot)
	}
}

// heartbeatServer decodes Heartbeat; ensure Snapshot round-trips through JSON.
func TestSnapshotTelemetryJSONKeys(t *testing.T) {
	tel := &SnapshotTelemetry{
		RestoreStatus:      RestoreSucceeded,
		RestoredAt:         "2026-07-26T10:00:00Z",
		Source:             "https://example.com/xdcchain.tar",
		DurationSeconds:    1.5,
		SizeBytes:          42,
		IntegrityStatus:    IntegrityOK,
		IntegrityCheckedAt: "2026-07-26T11:00:00Z",
	}
	raw, err := json.Marshal(tel)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]interface{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for _, key := range []string{
		"restore_status", "restored_at", "source", "duration_seconds",
		"size_bytes", "integrity_status", "integrity_checked_at",
	} {
		if _, ok := decoded[key]; !ok {
			t.Errorf("payload missing key %q (got %s)", key, raw)
		}
	}
}
