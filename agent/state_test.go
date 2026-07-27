package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStateRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")

	saved := &AgentState{
		NodeID:      "550e8400-e29b-41d4-a716-446655440000",
		APIKey:      "xdc_deadbeef",
		Name:        "node-a",
		Fingerprint: "0xabc@203.0.113.1:XDC:mainnet",
	}
	if err := saveState(path, saved); err != nil {
		t.Fatalf("saveState: %v", err)
	}

	loaded, err := loadState(path)
	if err != nil {
		t.Fatalf("loadState: %v", err)
	}
	if loaded.NodeID != saved.NodeID || loaded.APIKey != saved.APIKey || loaded.Name != saved.Name || loaded.Fingerprint != saved.Fingerprint {
		t.Errorf("loaded state mismatch: %+v", loaded)
	}
}

func TestLoadStateMissing(t *testing.T) {
	_, err := loadState(filepath.Join(t.TempDir(), "missing.json"))
	if err == nil {
		t.Error("expected error for missing state file")
	}
}

func TestLoadStateIncomplete(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	if err := os.WriteFile(path, []byte(`{"node_id":""}`), 0600); err != nil {
		t.Fatalf("write: %v", err)
	}
	_, err := loadState(path)
	if err == nil {
		t.Error("expected error for incomplete state")
	}
}
