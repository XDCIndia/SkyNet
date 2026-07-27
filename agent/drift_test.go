package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func strPtr(s string) *string { return &s }
func intPtr(i int) *int       { return &i }
func int64Ptr(i int64) *int64 { return &i }

const validBaselineYAML = `
version: 1
role: masternode
config:
  gcmode: full
  port: 30303
  rpc_port: 8545
  ws_port: 8546
  rpc_modules: [eth, net, web3, txpool, XDPoS]
  gas_target: 80000000
  chain_config_hash: "0xabc123"
  flags:
    verbosity: "3"
`

func matchingEffective() *EffectiveConfig {
	return &EffectiveConfig{
		GCMode:          "full",
		Port:            30303,
		RPCPort:         8545,
		WSPort:          8546,
		RPCModules:      []string{"eth", "net", "web3", "txpool", "XDPoS"},
		GasTarget:       80000000,
		ChainConfigHash: "0xabc123",
		Flags:           map[string]string{"verbosity": "3"},
	}
}

func mustBaseline(t *testing.T, yaml string) *Baseline {
	t.Helper()
	b, err := ParseBaseline([]byte(yaml))
	if err != nil {
		t.Fatalf("ParseBaseline: %v", err)
	}
	return b
}

func TestParseBaselineValid(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	if b.Version != 1 || b.Role != "masternode" {
		t.Errorf("header parsed wrong: %+v", b)
	}
	if *b.Config.GCMode != "full" || *b.Config.Port != 30303 || *b.Config.GasTarget != 80000000 {
		t.Errorf("config parsed wrong: %+v", b.Config)
	}
	if len(b.Config.RPCModules) != 5 {
		t.Errorf("rpc_modules parsed wrong: %v", b.Config.RPCModules)
	}
	if b.Config.Flags["verbosity"] != "3" {
		t.Errorf("flags parsed wrong: %v", b.Config.Flags)
	}
}

func TestParseBaselineRejectsUnsupportedVersion(t *testing.T) {
	if _, err := ParseBaseline([]byte("version: 2\nconfig: {}\n")); err == nil {
		t.Error("version 2 must be rejected")
	}
}

func TestParseBaselineRejectsUnknownKeys(t *testing.T) {
	yaml := "version: 1\nconfig:\n  gcmode: full\n  gc_mode: archive\n"
	if _, err := ParseBaseline([]byte(yaml)); err == nil {
		t.Error("unknown key gc_mode must be rejected")
	}
}

func TestParseBaselineValidatesValues(t *testing.T) {
	cases := map[string]string{
		"port out of range": "version: 1\nconfig:\n  port: 70000\n",
		"negative gas":      "version: 1\nconfig:\n  gas_target: -1\n",
		"empty gcmode":      "version: 1\nconfig:\n  gcmode: \"\"\n",
		"empty rpc module":  "version: 1\nconfig:\n  rpc_modules: [eth, \"\"]\n",
		"empty chain hash":  "version: 1\nconfig:\n  chain_config_hash: \" \"\n",
	}
	for name, yaml := range cases {
		if _, err := ParseBaseline([]byte(yaml)); err == nil {
			t.Errorf("%s: must be rejected", name)
		}
	}
}

func TestDiffConfigMatchIsSilent(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	items := DiffConfig(b, matchingEffective())
	if len(items) != 0 {
		t.Errorf("matching config must produce no drift, got %+v", items)
	}
}

func TestDiffConfigModuleOrderInsensitive(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	eff := matchingEffective()
	eff.RPCModules = []string{"xdpos", "TXPOOL", "web3", "net", "eth"} // reordered + case
	if items := DiffConfig(b, eff); len(items) != 0 {
		t.Errorf("module order/case must not drift, got %+v", items)
	}
}

func TestDiffConfigDetectsDrift(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	eff := matchingEffective()
	eff.GCMode = "archive"
	eff.RPCModules = []string{"eth", "net", "web3"} // txpool + XDPoS missing
	eff.Flags = map[string]string{"verbosity": "5"}

	items := DiffConfig(b, eff)
	byField := make(map[string]DriftItem, len(items))
	for _, it := range items {
		byField[it.Field] = it
	}

	gc, ok := byField["gcmode"]
	if !ok || gc.Severity != SeverityWarning || gc.Expected != "full" || gc.Actual != "archive" {
		t.Errorf("gcmode drift wrong: %+v", gc)
	}
	mods, ok := byField["rpc_modules"]
	if !ok || mods.Severity != SeverityWarning {
		t.Errorf("rpc_modules drift wrong: %+v", mods)
	}
	if mods.Expected != "XDPoS,eth,net,txpool,web3" || mods.Actual != "eth,net,web3" {
		t.Errorf("rpc_modules diff must be sorted: %+v", mods)
	}
	verb, ok := byField["flags.verbosity"]
	if !ok || verb.Severity != SeverityInfo || verb.Expected != "3" || verb.Actual != "5" {
		t.Errorf("flag drift wrong: %+v", verb)
	}
}

func TestDiffConfigChainHashIsCritical(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	eff := matchingEffective()
	eff.ChainConfigHash = "0xdeadbeef"

	items := DiffConfig(b, eff)
	if len(items) != 1 {
		t.Fatalf("want exactly 1 drift item, got %+v", items)
	}
	it := items[0]
	if it.Field != "chain_config_hash" || it.Severity != SeverityCritical {
		t.Errorf("chain config hash mismatch must be critical: %+v", it)
	}
	if it.Expected != "0xabc123" || it.Actual != "0xdeadbeef" {
		t.Errorf("chain hash diff wrong: %+v", it)
	}
}

func TestDiffConfigChainHashCaseInsensitive(t *testing.T) {
	b := mustBaseline(t, validBaselineYAML)
	eff := matchingEffective()
	eff.ChainConfigHash = "0xABC123"
	if items := DiffConfig(b, eff); len(items) != 0 {
		t.Errorf("chain hash compare must be case-insensitive, got %+v", items)
	}
}

func TestDiffConfigOnlyChecksDeclaredFields(t *testing.T) {
	b := mustBaseline(t, "version: 1\nconfig:\n  gcmode: full\n")
	eff := matchingEffective()
	eff.ChainConfigHash = "0xWRONG" // not declared in baseline → don't care
	eff.Port = 1                    // not declared → don't care
	items := DiffConfig(b, eff)
	if len(items) != 0 {
		t.Errorf("undeclared fields must not drift, got %+v", items)
	}
}

func TestLoadBaselineFromFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "baseline.yaml")
	if err := os.WriteFile(path, []byte(validBaselineYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	b, err := LoadBaseline(path)
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}
	if b.Role != "masternode" {
		t.Errorf("role = %q, want masternode", b.Role)
	}
	if _, err := LoadBaseline(filepath.Join(dir, "missing.yaml")); err == nil {
		t.Error("missing file must error")
	}
}

func writeEffective(t *testing.T, dir string, body string) string {
	t.Helper()
	path := filepath.Join(dir, "effective.json")
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

const matchingEffectiveJSON = `{
  "gcmode": "full", "port": 30303, "rpc_port": 8545, "ws_port": 8546,
  "rpc_modules": ["eth","net","web3","txpool","XDPoS"],
  "gas_target": 80000000, "chain_config_hash": "0xabc123",
  "flags": {"verbosity": "3"}
}`

func TestDriftMonitorMatchReportsOK(t *testing.T) {
	dir := t.TempDir()
	effPath := writeEffective(t, dir, matchingEffectiveJSON)
	m := NewDriftMonitor(mustBaseline(t, validBaselineYAML), effPath)

	rep := m.Report()
	if rep == nil {
		t.Fatal("report must not be nil when effective config exists")
	}
	if !rep.OK || len(rep.Items) != 0 {
		t.Errorf("matching config must report ok with no items: %+v", rep)
	}
	if rep.BaselineVersion != 1 || rep.Role != "masternode" || rep.CheckedAt == "" {
		t.Errorf("report metadata wrong: %+v", rep)
	}
}

func TestDriftMonitorDetectsDrift(t *testing.T) {
	dir := t.TempDir()
	effPath := writeEffective(t, dir, `{"gcmode":"archive","chain_config_hash":"0xdeadbeef"}`)
	m := NewDriftMonitor(mustBaseline(t, validBaselineYAML), effPath)

	rep := m.Report()
	if rep == nil || rep.OK {
		t.Fatalf("drifted config must report not-ok: %+v", rep)
	}
	severities := map[string]string{}
	for _, it := range rep.Items {
		severities[it.Field] = it.Severity
	}
	if severities["chain_config_hash"] != SeverityCritical {
		t.Errorf("chain hash must be critical: %+v", rep.Items)
	}
	if severities["gcmode"] != SeverityWarning {
		t.Errorf("gcmode must be warning: %+v", rep.Items)
	}
}

func TestDriftMonitorCachesUntilFileChanges(t *testing.T) {
	dir := t.TempDir()
	effPath := writeEffective(t, dir, matchingEffectiveJSON)
	m := NewDriftMonitor(mustBaseline(t, validBaselineYAML), effPath)

	first := m.Report()
	if first == nil || !first.OK {
		t.Fatalf("first report wrong: %+v", first)
	}
	if again := m.Report(); again != first {
		t.Error("unchanged file must return the cached report")
	}

	// Rewrite with drift — modtime resolution can be coarse, so force it.
	drifted := `{"gcmode":"archive","port":30303,"rpc_port":8545,"ws_port":8546,` +
		`"rpc_modules":["eth","net","web3","txpool","XDPoS"],"gas_target":80000000,` +
		`"chain_config_hash":"0xabc123","flags":{"verbosity":"3"}}`
	if err := os.WriteFile(effPath, []byte(drifted), 0o644); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(effPath, future, future); err != nil {
		t.Fatal(err)
	}

	second := m.Report()
	if second == nil || second.OK {
		t.Fatalf("changed file must be re-diffed: %+v", second)
	}
}

func TestDriftMonitorMissingOrBrokenFile(t *testing.T) {
	dir := t.TempDir()
	b := mustBaseline(t, validBaselineYAML)

	m := NewDriftMonitor(b, filepath.Join(dir, "absent.json"))
	if rep := m.Report(); rep != nil {
		t.Errorf("missing effective config must yield no report, got %+v", rep)
	}

	broken := writeEffective(t, dir, `{not json`)
	m = NewDriftMonitor(b, broken)
	if rep := m.Report(); rep != nil {
		t.Errorf("broken effective config must yield no report, got %+v", rep)
	}
}

func TestHeartbeatPayloadIncludesConfigDrift(t *testing.T) {
	hb := newHeartbeat("node-1", HostMetrics{})
	if hb.ConfigDrift != nil {
		t.Error("config drift must be omitted when no monitor is configured")
	}

	hb.ConfigDrift = &ConfigDriftReport{
		CheckedAt:       time.Now().UTC().Format(time.RFC3339),
		BaselineVersion: 1,
		OK:              false,
		Items: []DriftItem{
			{Field: "chain_config_hash", Expected: "0xabc", Actual: "0xdef", Severity: SeverityCritical},
		},
	}
	body, err := json.Marshal(hb)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, want := range []string{`"config_drift"`, `"chain_config_hash"`, `"critical"`} {
		if !strings.Contains(string(body), want) {
			t.Errorf("payload missing %s: %s", want, body)
		}
	}
}
