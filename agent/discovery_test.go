package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestIsXDCClient(t *testing.T) {
	cases := []struct {
		name, exe string
		want      bool
	}{
		{"XDC", "/usr/bin/XDC", true},
		{"xdc", "/opt/xdcchain/xdc", true},
		{"XDCChain", "", true},
		{"xdc-node", "/usr/local/bin/xdc-node", true},
		// exe basename is used when the process name is mangled
		{"kworker", "/opt/XDCChain/XDC", true},
		{"xdcnet-agent", "/usr/bin/xdcnet-agent", false}, // this agent itself
		{"firefox", "/usr/bin/firefox", false},
		{"geth", "/usr/bin/geth", false},
		{"", "", false},
	}
	for _, tc := range cases {
		if got := isXDCClient(tc.name, tc.exe); got != tc.want {
			t.Errorf("isXDCClient(%q, %q) = %v, want %v", tc.name, tc.exe, got, tc.want)
		}
	}
}

func TestFlagValue(t *testing.T) {
	cmd := []string{"XDC", "--datadir", "/var/lib/xdc", "--port=30304", "--syncmode", "full"}
	if v, ok := flagValue(cmd, "datadir"); !ok || v != "/var/lib/xdc" {
		t.Errorf("datadir: got (%q, %v)", v, ok)
	}
	if v, ok := flagValue(cmd, "port"); !ok || v != "30304" {
		t.Errorf("port: got (%q, %v)", v, ok)
	}
	// single-dash geth style
	if v, ok := flagValue([]string{"XDC", "-datadir", "/data"}, "datadir"); !ok || v != "/data" {
		t.Errorf("single dash: got (%q, %v)", v, ok)
	}
	if _, ok := flagValue(cmd, "rpcport"); ok {
		t.Error("absent flag reported as present")
	}
	// flag with no following value
	if _, ok := flagValue([]string{"XDC", "--datadir"}, "datadir"); ok {
		t.Error("trailing value-less flag reported as present")
	}
	// next token starting with '-' is a new flag, not a value
	if _, ok := flagValue([]string{"XDC", "--datadir", "--port", "30303"}, "datadir"); ok {
		t.Error("flag consumed next flag as its value")
	}
}

func TestFlagPort(t *testing.T) {
	cmd := []string{"XDC", "--port", "30303", "--rpcport=8545", "--wsport", "not-a-port"}
	if got := flagPort(cmd, "port"); got != 30303 {
		t.Errorf("port: got %d", got)
	}
	if got := flagPort(cmd, "rpcport"); got != 8545 {
		t.Errorf("rpcport: got %d", got)
	}
	if got := flagPort(cmd, "wsport"); got != 0 {
		t.Errorf("invalid port should be 0, got %d", got)
	}
	if got := flagPort([]string{"XDC", "--port", "70000"}, "port"); got != 0 {
		t.Errorf("out-of-range port should be 0, got %d", got)
	}
	if got := flagPort([]string{"XDC"}, "port"); got != 0 {
		t.Errorf("absent port should be 0, got %d", got)
	}
}

func TestParseVersionOutput(t *testing.T) {
	gethStyle := "XDC\nVersion: 1.4.6-stable\nGit Commit: abc123\nArchitecture: amd64\n"
	if got := parseVersionOutput(gethStyle); got != "1.4.6-stable" {
		t.Errorf("geth style: got %q", got)
	}
	if got := parseVersionOutput("2.1.0-unstable\n"); got != "2.1.0-unstable" {
		t.Errorf("bare semver: got %q", got)
	}
	if got := parseVersionOutput("usage: XDC [options]"); got != "" {
		t.Errorf("usage text should yield empty, got %q", got)
	}
}

type fakeLister struct {
	procs []procInfo
	err   error
}

func (f fakeLister) Processes() ([]procInfo, error) { return f.procs, f.err }

func newTestMonitor(procs []procInfo, version string) *DiscoveryMonitor {
	return &DiscoveryMonitor{
		lister: fakeLister{procs: procs},
		runVersion: func(ctx context.Context, exe string) (string, error) {
			return version, nil
		},
	}
}

func TestDiscoverFindsClient(t *testing.T) {
	m := newTestMonitor([]procInfo{
		{PID: 1, Name: "systemd", Exe: "/sbin/init"},
		{PID: 42, Name: "XDC", Exe: "/usr/bin/XDC", Cmdline: []string{
			"XDC", "--datadir", "/var/lib/xdc", "--port", "30303",
			"--rpcport=8545", "--wsport", "8546",
		}},
	}, "1.4.6-stable")

	info := m.Discover()
	if !info.Found {
		t.Fatal("client not found")
	}
	if info.PID != 42 || info.ProcessName != "XDC" || info.ExePath != "/usr/bin/XDC" {
		t.Errorf("unexpected process fields: %+v", info)
	}
	if info.Datadir != "/var/lib/xdc" {
		t.Errorf("datadir: got %q", info.Datadir)
	}
	if info.P2PPort != 30303 || info.RPCPort != 8545 || info.WSPort != 8546 {
		t.Errorf("ports: got p2p=%d rpc=%d ws=%d", info.P2PPort, info.RPCPort, info.WSPort)
	}
	if info.Version != "1.4.6-stable" {
		t.Errorf("version: got %q", info.Version)
	}
}

func TestDiscoverNoClient(t *testing.T) {
	m := newTestMonitor([]procInfo{
		{PID: 1, Name: "systemd", Exe: "/sbin/init"},
		{PID: 7, Name: "xdcnet-agent", Exe: "/usr/bin/xdcnet-agent"},
	}, "")
	if info := m.Discover(); info.Found {
		t.Errorf("expected Found=false, got %+v", info)
	}
}

func TestDiscoverListerError(t *testing.T) {
	m := &DiscoveryMonitor{lister: fakeLister{err: errors.New("boom")}}
	if info := m.Discover(); info.Found {
		t.Errorf("scan error should yield Found=false, got %+v", info)
	}
}

func TestVersionCachedPerBinary(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "XDC")
	if err := os.WriteFile(exe, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}

	calls := 0
	m := &DiscoveryMonitor{
		lister: fakeLister{},
		runVersion: func(ctx context.Context, e string) (string, error) {
			calls++
			if e != exe {
				t.Errorf("probed unexpected exe %q", e)
			}
			return "1.4.6-stable", nil
		},
	}

	if v := m.version(exe); v != "1.4.6-stable" {
		t.Fatalf("version: got %q", v)
	}
	if v := m.version(exe); v != "1.4.6-stable" {
		t.Fatalf("cached version: got %q", v)
	}
	if calls != 1 {
		t.Fatalf("expected 1 probe, got %d", calls)
	}

	// A replaced binary (new mtime) invalidates the cache.
	later := time.Now().Add(time.Hour)
	if err := os.Chtimes(exe, later, later); err != nil {
		t.Fatal(err)
	}
	if v := m.version(exe); v != "1.4.6-stable" {
		t.Fatalf("re-probe version: got %q", v)
	}
	if calls != 2 {
		t.Fatalf("expected re-probe after binary change, got %d calls", calls)
	}
}

func TestVersionProbeFailureTolerated(t *testing.T) {
	m := &DiscoveryMonitor{
		lister: fakeLister{procs: []procInfo{
			{PID: 42, Name: "XDC", Exe: "/nonexistent/XDC"},
		}},
		runVersion: func(ctx context.Context, exe string) (string, error) {
			return "", errors.New("exec failed")
		},
	}
	info := m.Discover()
	if !info.Found {
		t.Fatal("client should still be found when version probe fails")
	}
	if info.Version != "" {
		t.Errorf("version should be empty on probe failure, got %q", info.Version)
	}
}
