package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// writePlugin creates an executable shell script plugin in dir.
func writePlugin(t *testing.T, dir, name, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell-script plugins are POSIX-only")
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	return path
}

func TestPluginScanSkipsNonExecutablesAndDirs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("exec-bit semantics are POSIX-only")
	}
	dir := t.TempDir()
	writePlugin(t, dir, "run-me", "exit 0")
	if err := os.WriteFile(filepath.Join(dir, "README.txt"), []byte("not a plugin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "subdir"), 0o755); err != nil {
		t.Fatal(err)
	}

	r := NewPluginRunner(dir, time.Second)
	plugins := r.scan()
	if len(plugins) != 1 || plugins[0].name != "run-me" {
		t.Fatalf("scan = %+v, want only run-me", plugins)
	}
}

func TestPluginScanMissingDirYieldsNothing(t *testing.T) {
	r := NewPluginRunner(filepath.Join(t.TempDir(), "does-not-exist"), time.Second)
	if checks := r.RunAll(time.Now()); checks != nil {
		t.Errorf("missing dir must yield nil, got %+v", checks)
	}
}

func TestPluginJSONOutput(t *testing.T) {
	dir := t.TempDir()
	writePlugin(t, dir, "peer-check", `echo '{"message":"all good","metrics":{"peers":25,"lag":0.5}}'`)

	r := NewPluginRunner(dir, 5*time.Second)
	checks := r.RunAll(time.Now())
	if len(checks) != 1 {
		t.Fatalf("RunAll returned %d checks, want 1", len(checks))
	}
	c := checks[0]
	if c.Name != "peer-check" || c.Status != "ok" {
		t.Errorf("check = %+v, want name=peer-check status=ok", c)
	}
	if c.Message != "all good" {
		t.Errorf("message = %q, want %q", c.Message, "all good")
	}
	if c.Metrics["peers"] != 25 || c.Metrics["lag"] != 0.5 {
		t.Errorf("metrics = %v, want peers=25 lag=0.5", c.Metrics)
	}
}

func TestPluginExitCodesMapToStatus(t *testing.T) {
	dir := t.TempDir()
	writePlugin(t, dir, "a-ok", "exit 0")
	writePlugin(t, dir, "b-warn", "echo 'degraded'; exit 1")
	writePlugin(t, dir, "c-fail", "echo 'boom'; exit 2")

	r := NewPluginRunner(dir, 5*time.Second)
	checks := r.RunAll(time.Now())
	if len(checks) != 3 {
		t.Fatalf("RunAll returned %d checks, want 3", len(checks))
	}
	// Sorted by name: a-ok, b-warn, c-fail.
	if checks[0].Status != "ok" {
		t.Errorf("exit 0 status = %q, want ok", checks[0].Status)
	}
	if checks[1].Status != "warning" || checks[1].Message != "degraded" {
		t.Errorf("exit 1 check = %+v, want warning/degraded", checks[1])
	}
	if checks[2].Status != "error" || checks[2].Message != "boom" {
		t.Errorf("exit 2 check = %+v, want error/boom", checks[2])
	}
}

func TestPluginNonJSONOutputBecomesMessage(t *testing.T) {
	dir := t.TempDir()
	writePlugin(t, dir, "chatty", "printf 'line one\\nline two\\n'")

	r := NewPluginRunner(dir, 5*time.Second)
	checks := r.RunAll(time.Now())
	if len(checks) != 1 {
		t.Fatalf("RunAll returned %d checks, want 1", len(checks))
	}
	if checks[0].Message != "line one" {
		t.Errorf("message = %q, want first line only", checks[0].Message)
	}
}

func TestPluginTimeout(t *testing.T) {
	dir := t.TempDir()
	writePlugin(t, dir, "slow", "sleep 10")

	r := NewPluginRunner(dir, 200*time.Millisecond)
	checks := r.RunAll(time.Now())
	if len(checks) != 1 {
		t.Fatalf("RunAll returned %d checks, want 1", len(checks))
	}
	c := checks[0]
	if c.Status != "timeout" {
		t.Errorf("status = %q, want timeout", c.Status)
	}
	if !strings.Contains(c.Message, "timeout") {
		t.Errorf("message = %q, want timeout mention", c.Message)
	}
}

func TestPluginNotExecutableSpawnError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("exec-bit semantics are POSIX-only")
	}
	dir := t.TempDir()
	// A bad interpreter forces an exec failure despite the exec bit.
	writePlugin(t, dir, "badinterp", "")
	path := filepath.Join(dir, "badinterp")
	if err := os.WriteFile(path, []byte("#!/nonexistent/interpreter\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	r := NewPluginRunner(dir, 5*time.Second)
	checks := r.RunAll(time.Now())
	if len(checks) != 1 {
		t.Fatalf("RunAll returned %d checks, want 1", len(checks))
	}
	if checks[0].Status != "error" {
		t.Errorf("status = %q, want error on spawn failure", checks[0].Status)
	}
}

func TestPluginDefaultTimeout(t *testing.T) {
	r := NewPluginRunner(t.TempDir(), 0)
	if r.timeout != defaultPluginTimeout {
		t.Errorf("timeout = %v, want default %v", r.timeout, defaultPluginTimeout)
	}
}

func TestHeartbeatPayloadIncludesCustomChecks(t *testing.T) {
	hb := newHeartbeat("node-1", HostMetrics{})
	if hb.CustomChecks != nil {
		t.Fatalf("custom_checks must default to nil, got %+v", hb.CustomChecks)
	}
	hb.CustomChecks = []CustomCheck{
		{Name: "peer-check", Status: "ok", DurationMs: 12, Message: "fine", Metrics: map[string]float64{"peers": 25}},
	}
	body, err := json.Marshal(hb)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]interface{}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	checks, ok := decoded["custom_checks"].([]interface{})
	if !ok || len(checks) != 1 {
		t.Fatalf("payload custom_checks = %v, want one entry", decoded["custom_checks"])
	}
	first := checks[0].(map[string]interface{})
	if first["name"] != "peer-check" || first["status"] != "ok" {
		t.Errorf("custom_checks[0] = %v", first)
	}

	// And without plugins the key must be omitted entirely.
	hb.CustomChecks = nil
	body, _ = json.Marshal(hb)
	if strings.Contains(string(body), "custom_checks") {
		t.Errorf("custom_checks must be omitted when nil: %s", body)
	}
}
