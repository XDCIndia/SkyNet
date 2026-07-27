// plugins.go implements custom agent check plugins (#667).
//
// Operators drop executable check scripts into a plugin directory; the agent
// runs each one per heartbeat and attaches the results to the heartbeat
// payload. The plugin contract is intentionally small and Datadog-like:
//
//   - exit code 0 → status "ok", 1 → "warning", anything else → "error";
//     a killed-on-deadline process reports status "timeout".
//   - stdout may be a JSON object with an optional "message" string and a
//     "metrics" object of name→number values; any non-JSON stdout becomes
//     the check message (first line).
//
// A broken, slow or missing plugin must never kill the heartbeat — every
// failure mode degrades to a per-check status instead of an agent error.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

const (
	// maxPlugins bounds how many checks run per heartbeat so a crowded
	// plugin directory cannot stall the loop.
	maxPlugins = 32
	// maxPluginOutput caps captured stdout per plugin run.
	maxPluginOutput      = 4096
	defaultPluginTimeout = 5 * time.Second
)

// CustomCheck is the result of one plugin run, attached to the heartbeat.
type CustomCheck struct {
	Name       string             `json:"name"`
	Status     string             `json:"status"` // ok | warning | error | timeout
	DurationMs int64              `json:"duration_ms"`
	Message    string             `json:"message,omitempty"`
	Metrics    map[string]float64 `json:"metrics,omitempty"`
}

// pluginEntry is one executable discovered in the plugin directory.
type pluginEntry struct {
	name string
	path string
}

// PluginRunner discovers and executes custom check plugins. The directory is
// re-scanned on every run so plugins can be added or removed without an agent
// restart. Safe for use from the single heartbeat goroutine.
type PluginRunner struct {
	dir     string
	timeout time.Duration
}

// NewPluginRunner returns a runner for dir. A zero/negative timeout falls
// back to defaultPluginTimeout.
func NewPluginRunner(dir string, timeout time.Duration) *PluginRunner {
	if timeout <= 0 {
		timeout = defaultPluginTimeout
	}
	return &PluginRunner{dir: dir, timeout: timeout}
}

// scan lists executable regular files in the plugin directory, sorted by
// name for deterministic ordering and capped at maxPlugins. A missing or
// unreadable directory yields no plugins (logged once per scan, never fatal).
func (p *PluginRunner) scan() []pluginEntry {
	entries, err := os.ReadDir(p.dir)
	if err != nil {
		log.Printf("WARN plugin scan %s: %v", p.dir, err)
		return nil
	}
	var plugins []pluginEntry
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		// On non-Windows platforms require at least one executable bit;
		// Windows has no exec bits and relies on the file association.
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			continue
		}
		plugins = append(plugins, pluginEntry{name: e.Name(), path: filepath.Join(p.dir, e.Name())})
	}
	sort.Slice(plugins, func(i, j int) bool { return plugins[i].name < plugins[j].name })
	if len(plugins) > maxPlugins {
		log.Printf("WARN plugin dir %s holds %d executables, running first %d", p.dir, len(plugins), maxPlugins)
		plugins = plugins[:maxPlugins]
	}
	return plugins
}

// RunAll executes every discovered plugin and returns one CustomCheck per
// plugin. now is unused for scheduling but keeps the signature consistent
// with the other monitors. Returns nil when the directory is empty/missing.
func (p *PluginRunner) RunAll(now time.Time) []CustomCheck {
	plugins := p.scan()
	if len(plugins) == 0 {
		return nil
	}
	checks := make([]CustomCheck, 0, len(plugins))
	for _, pl := range plugins {
		checks = append(checks, p.runOne(pl))
	}
	return checks
}

// pluginOutput is the optional JSON contract plugins may print on stdout.
type pluginOutput struct {
	Message string             `json:"message"`
	Metrics map[string]float64 `json:"metrics"`
}

// runOne executes a single plugin with the configured timeout and maps the
// outcome onto a CustomCheck. It never fails: spawn errors, non-zero exits,
// oversized output and timeouts all become check statuses/messages.
func (p *PluginRunner) runOne(pl pluginEntry) CustomCheck {
	check := CustomCheck{Name: pl.name}
	start := time.Now()

	ctx, cancel := context.WithTimeout(context.Background(), p.timeout)
	defer cancel()

	var stdout bytes.Buffer
	cmd := exec.CommandContext(ctx, pl.path)
	cmd.Stdout = &cappedWriter{w: &stdout, limit: maxPluginOutput}
	cmd.Stderr = nil // stderr is not captured; plugins report via stdout/exit code
	// Bound how long Wait lingers for grandchildren still holding the
	// stdout pipe after the plugin itself has been killed on timeout.
	cmd.WaitDelay = time.Second

	err := cmd.Run()
	check.DurationMs = time.Since(start).Milliseconds()

	if ctx.Err() == context.DeadlineExceeded {
		check.Status = "timeout"
		check.Message = "exceeded plugin timeout " + p.timeout.String()
		return check
	}

	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			// Spawn failure (permissions, missing interpreter, ...).
			check.Status = "error"
			check.Message = "exec failed: " + err.Error()
			return check
		}
	}

	switch exitCode {
	case 0:
		check.Status = "ok"
	case 1:
		check.Status = "warning"
	default:
		check.Status = "error"
	}

	out := bytes.TrimSpace(stdout.Bytes())
	if len(out) == 0 {
		return check
	}
	var parsed pluginOutput
	if jsonErr := json.Unmarshal(out, &parsed); jsonErr == nil &&
		(parsed.Message != "" || parsed.Metrics != nil) {
		check.Message = parsed.Message
		check.Metrics = parsed.Metrics
		return check
	}
	// Non-JSON output: first line becomes the message.
	msg := string(out)
	if i := strings.IndexByte(msg, '\n'); i >= 0 {
		msg = msg[:i]
	}
	check.Message = msg
	return check
}

// cappedWriter discards bytes beyond limit so a runaway plugin cannot
// exhaust agent memory.
type cappedWriter struct {
	w     *bytes.Buffer
	limit int
}

func (c *cappedWriter) Write(p []byte) (int, error) {
	remaining := c.limit - c.w.Len()
	if remaining > 0 {
		if len(p) > remaining {
			c.w.Write(p[:remaining])
		} else {
			c.w.Write(p)
		}
	}
	return len(p), nil
}
