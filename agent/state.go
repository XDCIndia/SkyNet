package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

// AgentState holds credentials persisted after auto-registration.
type AgentState struct {
	NodeID      string `json:"node_id"`
	APIKey      string `json:"api_key"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
}

// defaultStateFilePath returns the platform default for the persisted
// credential file. Linux uses /var/lib/xdcnet-agent/state.json; Windows
// uses %PROGRAMDATA%\xdcnet-agent\state.json.
func defaultStateFilePath() string {
	if runtime.GOOS == "windows" {
		dataDir := os.Getenv("PROGRAMDATA")
		if dataDir == "" {
			dataDir = `C:\ProgramData`
		}
		return filepath.Join(dataDir, "xdcnet-agent", "state.json")
	}
	return "/var/lib/xdcnet-agent/state.json"
}

// loadState reads and validates persisted credentials.
func loadState(path string) (*AgentState, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var s AgentState
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("invalid state file: %w", err)
	}
	if s.NodeID == "" || s.APIKey == "" {
		return nil, fmt.Errorf("incomplete state file")
	}
	return &s, nil
}

// saveState persists credentials, creating the parent directory if needed.
func saveState(path string, s *AgentState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0750); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
