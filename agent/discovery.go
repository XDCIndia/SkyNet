package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v3/process"
)

// XDC client auto-discovery (#701).
//
// The agent scans the host process table for a running XDC chain client
// (XDC/XDCChain binary), parses its startup flags for the datadir and the
// P2P/RPC/WS ports, and asks the binary for its version (`<exe> version`,
// falling back to `--version`). The result is attached to every heartbeat
// so the dashboard can track which client builds and configurations are
// live across the fleet without any operator configuration.
//
// Discovery failures are logged and reported as "not found" — a missing or
// unreadable process table must never kill the heartbeat. The version probe
// shells out to the client binary, so it is cached per executable path +
// modification time rather than re-run on every heartbeat.

// versionProbeTimeout bounds the `<exe> version` / `--version` subprocess.
const versionProbeTimeout = 5 * time.Second

// ClientInfo is the xdc_client section of the heartbeat payload.
type ClientInfo struct {
	Found       bool   `json:"found"`
	PID         int32  `json:"pid,omitempty"`
	ProcessName string `json:"process_name,omitempty"`
	ExePath     string `json:"exe_path,omitempty"`
	Version     string `json:"version,omitempty"`
	Datadir     string `json:"datadir,omitempty"`
	P2PPort     int    `json:"p2p_port,omitempty"`
	RPCPort     int    `json:"rpc_port,omitempty"`
	WSPort      int    `json:"ws_port,omitempty"`
}

// procInfo is the subset of process metadata discovery needs. It exists so
// tests can inject a scripted process table.
type procInfo struct {
	PID     int32
	Name    string
	Exe     string
	Cmdline []string
}

// processLister abstracts gopsutil's process scan.
type processLister interface {
	Processes() ([]procInfo, error)
}

type gopsutilProcessLister struct{}

func (gopsutilProcessLister) Processes() ([]procInfo, error) {
	procs, err := process.Processes()
	if err != nil {
		return nil, err
	}
	out := make([]procInfo, 0, len(procs))
	for _, p := range procs {
		// Any of these probes can fail for processes owned by other users
		// or that exited mid-scan — skip them rather than aborting.
		name, err := p.Name()
		if err != nil {
			continue
		}
		exe, _ := p.Exe()
		cmdline, _ := p.CmdlineSlice()
		out = append(out, procInfo{PID: p.Pid, Name: name, Exe: exe, Cmdline: cmdline})
	}
	return out, nil
}

// versionRunner probes the client binary for its version string.
type versionRunner func(ctx context.Context, exe string) (string, error)

// DiscoveryMonitor finds the XDC client process and caches the version
// probe per executable path + modification time. Safe for concurrent use.
type DiscoveryMonitor struct {
	lister     processLister
	runVersion versionRunner

	mu            sync.Mutex
	versionKey    string // exe path + mtime the cached version belongs to
	cachedVersion string
}

// NewDiscoveryMonitor returns a monitor backed by the live process table.
func NewDiscoveryMonitor() *DiscoveryMonitor {
	return &DiscoveryMonitor{lister: gopsutilProcessLister{}, runVersion: probeVersion}
}

// isXDCClient reports whether a process looks like the XDC chain client.
// The upstream binary is named `XDC`; we also accept common wrapper names
// (xdcchain, xdc-node, …) but explicitly exclude this agent itself, whose
// binary name (xdcnet-agent) also contains "xdc".
func isXDCClient(name, exe string) bool {
	for _, candidate := range []string{name, filepath.Base(exe)} {
		c := strings.ToLower(candidate)
		if c == "" || strings.Contains(c, "agent") {
			continue
		}
		if c == "xdc" || c == "xdcchain" || strings.HasPrefix(c, "xdc-") {
			return true
		}
	}
	return false
}

// flagValue extracts the value of --name from a command line, supporting
// both "--name value" and "--name=value" (and the single-dash geth style).
// ok is false when the flag is absent.
func flagValue(cmdline []string, name string) (value string, ok bool) {
	for i, arg := range cmdline {
		a := strings.TrimLeft(arg, "-")
		if a == name {
			if i+1 < len(cmdline) && !strings.HasPrefix(cmdline[i+1], "-") {
				return cmdline[i+1], true
			}
			return "", false
		}
		if strings.HasPrefix(a, name+"=") {
			return strings.TrimPrefix(a, name+"="), true
		}
	}
	return "", false
}

// flagPort extracts a numeric port flag; 0 when absent or invalid.
func flagPort(cmdline []string, name string) int {
	v, ok := flagValue(cmdline, name)
	if !ok {
		return 0
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 || n > 65535 {
		return 0
	}
	return n
}

// clientVersionRe matches the version token in `XDC version` output, e.g.
// "Version: 1.4.6-stable" or "Version: 2.1.0-unstable-abc123".
var clientVersionRe = regexp.MustCompile(`(?m)^Version:\s*(\S+)`)

// parseVersionOutput extracts the version token from `<exe> version` or
// `<exe> --version` output.
func parseVersionOutput(out string) string {
	if m := clientVersionRe.FindStringSubmatch(out); m != nil {
		return m[1]
	}
	// Some builds print a bare semver on the first line.
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && line[0] >= '0' && line[0] <= '9' {
			return strings.Fields(line)[0]
		}
	}
	return ""
}

// probeVersion shells out to the client binary: `<exe> version` first,
// then `<exe> --version`.
func probeVersion(ctx context.Context, exe string) (string, error) {
	for _, arg := range []string{"version", "--version"} {
		out, err := exec.CommandContext(ctx, exe, arg).CombinedOutput()
		if err != nil {
			continue
		}
		if v := parseVersionOutput(string(out)); v != "" {
			return v, nil
		}
	}
	return "", fmt.Errorf("no version in %s output", exe)
}

// version probes (and caches) the client version for the given executable.
// The cache key is exe path + modification time so an upgraded binary is
// re-probed exactly once.
func (m *DiscoveryMonitor) version(exe string) string {
	if exe == "" {
		return ""
	}
	key := exe
	if info, err := os.Stat(exe); err == nil {
		key += "@" + info.ModTime().UTC().Format(time.RFC3339Nano)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if key == m.versionKey {
		return m.cachedVersion
	}
	ctx, cancel := context.WithTimeout(context.Background(), versionProbeTimeout)
	v, err := m.runVersion(ctx, exe)
	cancel()
	if err != nil {
		log.Printf("WARN client version probe failed for %s: %v", exe, err)
		v = ""
	}
	m.versionKey = key
	m.cachedVersion = v
	return v
}

// Discover scans for the XDC client and reports what it found. Returns a
// ClientInfo with Found=false (never nil) when no client is running or the
// process table is unreadable.
func (m *DiscoveryMonitor) Discover() *ClientInfo {
	procs, err := m.lister.Processes()
	if err != nil {
		log.Printf("WARN client discovery scan failed: %v", err)
		return &ClientInfo{Found: false}
	}
	for _, p := range procs {
		if !isXDCClient(p.Name, p.Exe) {
			continue
		}
		info := &ClientInfo{
			Found:       true,
			PID:         p.PID,
			ProcessName: p.Name,
			ExePath:     p.Exe,
			P2PPort:     flagPort(p.Cmdline, "port"),
			RPCPort:     flagPort(p.Cmdline, "rpcport"),
			WSPort:      flagPort(p.Cmdline, "wsport"),
		}
		if d, ok := flagValue(p.Cmdline, "datadir"); ok {
			info.Datadir = d
		}
		info.Version = m.version(p.Exe)
		return info
	}
	return &ClientInfo{Found: false}
}
