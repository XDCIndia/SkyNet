package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

// Node config drift detection vs fleet baseline (#730).
//
// Operators declare the desired node configuration in a versioned YAML
// baseline (see LoadBaseline for the format, docs/CONFIG-DRIFT.md for the
// full reference). Node wrapper tooling dumps the node's *effective* runtime
// config (startup flags, gcmode, ports, enabled RPC modules, gas target,
// chain config hash) to a small JSON file. The agent diffs effective vs
// baseline on every heartbeat and attaches the result, so the dashboard can
// alert on divergence — critical for a chain config hash mismatch, warning
// for behavioral settings like gcmode/RPC modules, info for cosmetic flags.

// Drift severity classes reported in DriftItem.Severity.
const (
	SeverityInfo     = "info"     // cosmetic flag drift
	SeverityWarning  = "warning"  // behavioral settings (gcmode, ports, RPC modules, gas target)
	SeverityCritical = "critical" // chain config hash mismatch — wrong chain params
)

// baselineVersion is the only baseline format version this agent understands.
const baselineVersion = 1

// Baseline is the declared desired-state config (YAML, version 1):
//
//	version: 1
//	role: masternode            # optional, informational
//	config:
//	  gcmode: full              # full | archive
//	  port: 30303               # P2P listen port
//	  rpc_port: 8545            # HTTP JSON-RPC port
//	  ws_port: 8546             # WebSocket port
//	  rpc_modules: [eth, net, web3, txpool, XDPoS]
//	  gas_target: 80000000      # block gas target
//	  chain_config_hash: "0x…"  # hash of the chain config (genesis params)
//	  flags:                    # extra startup flags (cosmetic class)
//	    verbosity: "3"
//
// Only fields present in the baseline are checked — an absent field means
// "don't care". Unknown keys are rejected on load.
type Baseline struct {
	Version int            `yaml:"version"`
	Role    string         `yaml:"role"`
	Config  BaselineConfig `yaml:"config"`
}

// BaselineConfig holds the desired values. Pointer/slice fields distinguish
// "not declared" (nil — skip the check) from a declared value.
type BaselineConfig struct {
	GCMode          *string           `yaml:"gcmode"`
	Port            *int              `yaml:"port"`
	RPCPort         *int              `yaml:"rpc_port"`
	WSPort          *int              `yaml:"ws_port"`
	RPCModules      []string          `yaml:"rpc_modules"`
	GasTarget       *int64            `yaml:"gas_target"`
	ChainConfigHash *string           `yaml:"chain_config_hash"`
	Flags           map[string]string `yaml:"flags"`
}

// EffectiveConfig mirrors BaselineConfig but is parsed from the JSON dump of
// the node's effective runtime config written by node wrapper tooling.
type EffectiveConfig struct {
	GCMode          string            `json:"gcmode"`
	Port            int               `json:"port"`
	RPCPort         int               `json:"rpc_port"`
	WSPort          int               `json:"ws_port"`
	RPCModules      []string          `json:"rpc_modules"`
	GasTarget       int64             `json:"gas_target"`
	ChainConfigHash string            `json:"chain_config_hash"`
	Flags           map[string]string `json:"flags"`
}

// DriftItem is one diverging field: what the baseline declares vs what the
// node actually runs, classified by severity.
type DriftItem struct {
	Field    string `json:"field"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
	Severity string `json:"severity"`
}

// ConfigDriftReport is the config_drift section of the heartbeat payload.
type ConfigDriftReport struct {
	CheckedAt       string      `json:"checked_at"`
	BaselineVersion int         `json:"baseline_version"`
	Role            string      `json:"role,omitempty"`
	OK              bool        `json:"ok"` // true when effective config matches the baseline
	Items           []DriftItem `json:"items"`
}

// LoadBaseline reads and validates a baseline YAML file. Validation is strict
// (unknown keys, wrong version, out-of-range values all fail) so an operator
// typo is caught at agent startup instead of silently disabling checks.
func LoadBaseline(path string) (*Baseline, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return ParseBaseline(raw)
}

// ParseBaseline parses and validates baseline YAML bytes.
func ParseBaseline(raw []byte) (*Baseline, error) {
	var b Baseline
	dec := yaml.NewDecoder(strings.NewReader(string(raw)))
	dec.KnownFields(true) // reject unknown keys — config typos must not pass silently
	if err := dec.Decode(&b); err != nil {
		return nil, fmt.Errorf("parse baseline: %w", err)
	}
	if b.Version != baselineVersion {
		return nil, fmt.Errorf("unsupported baseline version %d (this agent understands version %d)", b.Version, baselineVersion)
	}
	if err := validatePort("port", b.Config.Port); err != nil {
		return nil, err
	}
	if err := validatePort("rpc_port", b.Config.RPCPort); err != nil {
		return nil, err
	}
	if err := validatePort("ws_port", b.Config.WSPort); err != nil {
		return nil, err
	}
	if b.Config.GasTarget != nil && *b.Config.GasTarget < 0 {
		return nil, fmt.Errorf("gas_target must be >= 0, got %d", *b.Config.GasTarget)
	}
	if b.Config.GCMode != nil && *b.Config.GCMode == "" {
		return nil, fmt.Errorf("gcmode must not be empty when declared")
	}
	for i, m := range b.Config.RPCModules {
		if strings.TrimSpace(m) == "" {
			return nil, fmt.Errorf("rpc_modules[%d] must not be empty", i)
		}
	}
	if b.Config.ChainConfigHash != nil && strings.TrimSpace(*b.Config.ChainConfigHash) == "" {
		return nil, fmt.Errorf("chain_config_hash must not be empty when declared")
	}
	return &b, nil
}

func validatePort(name string, p *int) error {
	if p != nil && (*p < 1 || *p > 65535) {
		return fmt.Errorf("%s must be between 1 and 65535, got %d", name, *p)
	}
	return nil
}

// DiffConfig compares the effective runtime config against every field the
// baseline declares and returns one DriftItem per divergence. An empty result
// means the node matches its baseline.
func DiffConfig(b *Baseline, eff *EffectiveConfig) []DriftItem {
	var items []DriftItem
	c := b.Config

	if c.ChainConfigHash != nil &&
		!strings.EqualFold(strings.TrimSpace(*c.ChainConfigHash), strings.TrimSpace(eff.ChainConfigHash)) {
		items = append(items, DriftItem{
			Field:    "chain_config_hash",
			Expected: *c.ChainConfigHash,
			Actual:   eff.ChainConfigHash,
			Severity: SeverityCritical,
		})
	}
	if c.GCMode != nil && !strings.EqualFold(*c.GCMode, eff.GCMode) {
		items = append(items, DriftItem{
			Field:    "gcmode",
			Expected: *c.GCMode,
			Actual:   eff.GCMode,
			Severity: SeverityWarning,
		})
	}
	if c.Port != nil && *c.Port != eff.Port {
		items = append(items, DriftItem{
			Field:    "port",
			Expected: fmt.Sprintf("%d", *c.Port),
			Actual:   fmt.Sprintf("%d", eff.Port),
			Severity: SeverityWarning,
		})
	}
	if c.RPCPort != nil && *c.RPCPort != eff.RPCPort {
		items = append(items, DriftItem{
			Field:    "rpc_port",
			Expected: fmt.Sprintf("%d", *c.RPCPort),
			Actual:   fmt.Sprintf("%d", eff.RPCPort),
			Severity: SeverityWarning,
		})
	}
	if c.WSPort != nil && *c.WSPort != eff.WSPort {
		items = append(items, DriftItem{
			Field:    "ws_port",
			Expected: fmt.Sprintf("%d", *c.WSPort),
			Actual:   fmt.Sprintf("%d", eff.WSPort),
			Severity: SeverityWarning,
		})
	}
	if c.RPCModules != nil && !sameStringSet(c.RPCModules, eff.RPCModules) {
		items = append(items, DriftItem{
			Field:    "rpc_modules",
			Expected: joinSorted(c.RPCModules),
			Actual:   joinSorted(eff.RPCModules),
			Severity: SeverityWarning,
		})
	}
	if c.GasTarget != nil && *c.GasTarget != eff.GasTarget {
		items = append(items, DriftItem{
			Field:    "gas_target",
			Expected: fmt.Sprintf("%d", *c.GasTarget),
			Actual:   fmt.Sprintf("%d", eff.GasTarget),
			Severity: SeverityWarning,
		})
	}

	// Cosmetic startup flags — each declared flag is compared individually.
	for _, name := range sortedKeys(c.Flags) {
		want := c.Flags[name]
		got, present := eff.Flags[name]
		if !present || got != want {
			items = append(items, DriftItem{
				Field:    "flags." + name,
				Expected: want,
				Actual:   got,
				Severity: SeverityInfo,
			})
		}
	}
	return items
}

// sameStringSet reports whether two string lists contain the same elements,
// ignoring order and case (RPC module order is not meaningful).
func sameStringSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	count := make(map[string]int, len(a))
	for _, s := range a {
		count[strings.ToLower(s)]++
	}
	for _, s := range b {
		k := strings.ToLower(s)
		count[k]--
		if count[k] < 0 {
			return false
		}
	}
	return true
}

func joinSorted(list []string) string {
	cp := make([]string, len(list))
	copy(cp, list)
	sort.Strings(cp)
	return strings.Join(cp, ",")
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// DriftMonitor holds the loaded baseline and watches the effective-config
// JSON file, re-diffing only when the file changes. Safe for concurrent use.
type DriftMonitor struct {
	baseline *Baseline
	effPath  string

	mu      sync.Mutex
	modTime time.Time
	cached  *ConfigDriftReport
}

// NewDriftMonitor returns a monitor diffing the effective config at effPath
// against the (already validated) baseline.
func NewDriftMonitor(baseline *Baseline, effPath string) *DriftMonitor {
	return &DriftMonitor{baseline: baseline, effPath: effPath}
}

// Report returns the current drift report, or nil when no effective config
// file exists yet (node tooling has not written one). Read/parse failures
// are logged and reported as no report — a broken config dump must never
// kill the heartbeat.
func (m *DriftMonitor) Report() *ConfigDriftReport {
	info, err := os.Stat(m.effPath)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("WARN effective config stat failed: %v", err)
		}
		return nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if info.ModTime().Equal(m.modTime) {
		return m.cached
	}

	raw, err := os.ReadFile(m.effPath)
	if err != nil {
		log.Printf("WARN effective config unreadable: %v", err)
		return nil
	}
	var eff EffectiveConfig
	if err := json.Unmarshal(raw, &eff); err != nil {
		log.Printf("WARN effective config parse failed: %v", err)
		return nil
	}

	items := DiffConfig(m.baseline, &eff)
	if items == nil {
		items = []DriftItem{}
	}
	m.modTime = info.ModTime()
	m.cached = &ConfigDriftReport{
		CheckedAt:       time.Now().UTC().Format(time.RFC3339),
		BaselineVersion: m.baseline.Version,
		Role:            m.baseline.Role,
		OK:              len(items) == 0,
		Items:           items,
	}
	return m.cached
}
