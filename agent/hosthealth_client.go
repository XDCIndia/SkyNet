package main

// Client-process resource stats (#1170) and service-manager unit state
// (#1181). The process is read straight from /proc/<pid> (no extra
// dependency, fixture-testable); Docker is queried over its unix socket with
// plain net/http. Any failure leaves the block nil.

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const clockTicks = 100 // USER_HZ is 100 on every Linux ABI we ship for

// ProcStats is the client_process block.
type ProcStats struct {
	PID       int32           `json:"pid"`
	CPUPct    *float64        `json:"cpu_pct,omitempty"` // per-core convention, may exceed 100
	RSSBytes  *uint64         `json:"rss_bytes,omitempty"`
	OpenFDs   *int            `json:"open_fds,omitempty"`
	Threads   *int            `json:"threads,omitempty"`
	StartTime *int64          `json:"start_time,omitempty"` // unix seconds
	UptimeSec *float64        `json:"uptime_sec,omitempty"`
	Container *ContainerStats `json:"container,omitempty"`
}

// ContainerStats comes from the Docker Engine API.
type ContainerStats struct {
	CPUPct       *float64 `json:"cpu_pct,omitempty"`
	MemBytes     *uint64  `json:"mem_bytes,omitempty"`
	RestartCount *int     `json:"restart_count,omitempty"`
}

type procCPU struct {
	ticks uint64
}

// parseProcStat extracts utime+stime and starttime (clock ticks) from a
// /proc/<pid>/stat line. comm may contain spaces/parens, so split after the
// last ')'.
func parseProcStat(s string) (cpuTicks, startTicks uint64, ok bool) {
	i := strings.LastIndex(s, ")")
	if i < 0 {
		return 0, 0, false
	}
	f := strings.Fields(s[i+1:])
	if len(f) < 20 {
		return 0, 0, false
	}
	ut, e1 := strconv.ParseUint(f[11], 10, 64)
	st, e2 := strconv.ParseUint(f[12], 10, 64)
	start, e3 := strconv.ParseUint(f[19], 10, 64)
	if e1 != nil || e2 != nil || e3 != nil {
		return 0, 0, false
	}
	return ut + st, start, true
}

func (m *HostHealthMonitor) collectProcess(pid int32, now time.Time, dt float64) *ProcStats {
	dir := join(m.proc, strconv.Itoa(int(pid)))
	stat, ok := readFile(join(dir, "stat"))
	if !ok {
		return nil
	}
	cpuTicks, startTicks, ok := parseProcStat(stat)
	if !ok {
		return nil
	}
	p := &ProcStats{PID: pid}
	if prev, had := m.prevProc[pid]; had && dt > 0 && cpuTicks >= prev.ticks {
		p.CPUPct = fptr(float64(cpuTicks-prev.ticks) / clockTicks / dt * 100)
	}
	m.prevProc = map[int32]procCPU{pid: {ticks: cpuTicks}} // keep only the live pid
	if st, ok := readFile(join(dir, "status")); ok {
		for _, line := range strings.Split(st, "\n") {
			k, v, _ := strings.Cut(line, ":")
			fl := strings.Fields(v)
			if len(fl) == 0 {
				continue
			}
			n, err := strconv.ParseUint(fl[0], 10, 64)
			if err != nil {
				continue
			}
			switch k {
			case "VmRSS":
				b := n * 1024
				p.RSSBytes = &b
			case "Threads":
				t := int(n)
				p.Threads = &t
			}
		}
	}
	if ents, err := os.ReadDir(join(dir, "fd")); err == nil {
		n := len(ents)
		p.OpenFDs = &n
	}
	if boot := readBootTime(m.proc); boot != nil {
		start := *boot + int64(startTicks/clockTicks)
		p.StartTime = &start
		if up := float64(now.Unix() - start); up >= 0 {
			p.UptimeSec = fptr(up)
		}
	}
	return p
}

// ── unit state ───────────────────────────────────────────────────────────────

// UnitState is the client_unit block. Manager is "systemd" or "docker".
type UnitState struct {
	Manager       string `json:"manager"`
	Unit          string `json:"unit,omitempty"`
	ContainerID   string `json:"container_id,omitempty"`
	ActiveState   string `json:"active_state,omitempty"`
	SubState      string `json:"sub_state,omitempty"`
	NRestarts     *int   `json:"n_restarts,omitempty"`
	Result        string `json:"result,omitempty"`
	ActiveEnterTS string `json:"active_enter_ts,omitempty"`
	OOMKilled     *bool  `json:"oom_killed,omitempty"`
}

var (
	reSystemdUnit  = regexp.MustCompile(`/([^/]+\.service)$`)
	reContainerID  = regexp.MustCompile(`(?:docker[-/]|cri-containerd-|crio-)([0-9a-f]{64})`)
	reUnitSafeName = regexp.MustCompile(`^[A-Za-z0-9:_.@\\-]{1,200}$`)
)

// unitFromCgroup reads /proc/<pid>/cgroup and returns the systemd service
// unit or the Docker container id the process lives in.
func unitFromCgroup(proc string, pid int32) (unit, containerID string) {
	s, ok := readFile(join(proc, strconv.Itoa(int(pid)), "cgroup"))
	if !ok {
		return "", ""
	}
	for _, line := range strings.Split(s, "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) < 3 {
			continue
		}
		path := parts[2]
		if m := reContainerID.FindStringSubmatch(path); m != nil {
			return "", m[1]
		}
		if m := reSystemdUnit.FindStringSubmatch(path); m != nil && reUnitSafeName.MatchString(m[1]) {
			unit = m[1]
		}
	}
	return unit, ""
}

// systemctlFn runs `systemctl show` for a unit and returns its stdout.
type systemctlFn func(ctx context.Context, unit string) (string, error)

func defaultSystemctl(ctx context.Context, unit string) (string, error) {
	out, err := exec.CommandContext(ctx, "systemctl", "show", unit,
		"-p", "ActiveState,SubState,NRestarts,ActiveEnterTimestamp,Result").Output()
	return string(out), err
}

// parseSystemctlShow parses `Key=Value` lines.
func parseSystemctlShow(out string) *UnitState {
	kv := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	if kv["ActiveState"] == "" {
		return nil
	}
	u := &UnitState{Manager: "systemd", ActiveState: clip(kv["ActiveState"], 32), SubState: clip(kv["SubState"], 32),
		Result: clip(kv["Result"], 32), ActiveEnterTS: clip(kv["ActiveEnterTimestamp"], 64)}
	if n, err := strconv.Atoi(kv["NRestarts"]); err == nil && n >= 0 {
		u.NRestarts = &n
	}
	return u
}

func clip(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

func collectUnit(proc string, pid int32, dockerSock string, sysctl systemctlFn) *UnitState {
	unit, cid := unitFromCgroup(proc, pid)
	switch {
	case cid != "":
		d := &dockerAPI{sock: dockerSock}
		ins, err := d.inspect(cid)
		if err != nil {
			return nil
		}
		u := &UnitState{Manager: "docker", ContainerID: cid[:12], ActiveState: clip(ins.State.Status, 32),
			NRestarts: &ins.RestartCount, OOMKilled: &ins.State.OOMKilled}
		return u
	case unit != "":
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		out, err := sysctl(ctx, unit)
		if err != nil {
			return nil
		}
		u := parseSystemctlShow(out)
		if u != nil {
			u.Unit = unit
		}
		return u
	}
	return nil
}

// ── docker ───────────────────────────────────────────────────────────────────

type dockerAPI struct{ sock string }

type dockerInspect struct {
	RestartCount int `json:"RestartCount"`
	State        struct {
		Status    string `json:"Status"`
		OOMKilled bool   `json:"OOMKilled"`
	} `json:"State"`
}

func (d *dockerAPI) get(path string, timeout time.Duration, out any) error {
	if d.sock == "" {
		return fmt.Errorf("no docker socket")
	}
	if _, err := os.Stat(d.sock); err != nil {
		return err
	}
	c := &http.Client{Timeout: timeout, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", d.sock)
		}}}
	resp, err := c.Get("http://docker" + path)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("docker api %s: %d", path, resp.StatusCode)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (d *dockerAPI) inspect(id string) (*dockerInspect, error) {
	var ins dockerInspect
	if err := d.get("/containers/"+id+"/json", 3*time.Second, &ins); err != nil {
		return nil, err
	}
	return &ins, nil
}

type dockerStats struct {
	CPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		System uint64 `json:"system_cpu_usage"`
		Online uint32 `json:"online_cpus"`
	} `json:"cpu_stats"`
	PreCPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		System uint64 `json:"system_cpu_usage"`
	} `json:"precpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
}

func collectContainerStats(sock, shortID string) *ContainerStats {
	// shortID is the 12-char prefix; the API accepts unambiguous prefixes.
	d := &dockerAPI{sock: sock}
	cs := &ContainerStats{}
	if ins, err := d.inspect(shortID); err == nil {
		rc := ins.RestartCount
		cs.RestartCount = &rc
	}
	var st dockerStats
	if err := d.get("/containers/"+shortID+"/stats?stream=false", 4*time.Second, &st); err == nil {
		dCPU := float64(st.CPU.Usage.Total) - float64(st.PreCPU.Usage.Total)
		dSys := float64(st.CPU.System) - float64(st.PreCPU.System)
		if dSys > 0 && dCPU >= 0 {
			n := float64(st.CPU.Online)
			if n == 0 {
				n = 1
			}
			cs.CPUPct = fptr(dCPU / dSys * n * 100)
		}
		mem := st.Memory.Usage
		if c := st.Memory.Stats["inactive_file"]; c > 0 && c < mem {
			mem -= c // match `docker stats`: usage minus page cache
		}
		if mem > 0 {
			cs.MemBytes = &mem
		}
	}
	if *cs == (ContainerStats{}) {
		return nil
	}
	return cs
}
