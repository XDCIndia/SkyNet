package main

// Host health telemetry (#1170 #1179 #1180 #1181 #1182 #1184).
//
// One HostHealth block rides on every heartbeat as "host_health". Contract:
// every field is a pointer/omitempty and an unmeasurable signal is OMITTED
// (absent file, absent tool, non-Linux host, first sample of a rate). It is
// never zero-filled and never an error — a broken probe must not touch the
// heartbeat. Linux /proc and /sys parsing is plain string work over a
// configurable root so it is fixture-testable and compiles on every OS (the
// files simply do not exist elsewhere).

import (
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// HostHealth is the host_health section of the heartbeat payload.
type HostHealth struct {
	BootTime           *int64          `json:"boot_time,omitempty"`  // unix seconds (/proc/stat btime)
	UptimeSec          *float64        `json:"uptime_sec,omitempty"` // /proc/uptime
	PlannedMaintenance bool            `json:"planned_maintenance,omitempty"`
	Saturation         *Saturation     `json:"saturation,omitempty"`
	Filesystem         *FSHealth       `json:"filesystem,omitempty"`
	Network            *NetHealth      `json:"network,omitempty"`
	ClientProcess      *ProcStats      `json:"client_process,omitempty"`
	ClientUnit         *UnitState      `json:"client_unit,omitempty"`
	Hardware           *HardwareHealth `json:"hardware,omitempty"`
}

// Saturation is #1179.
type Saturation struct {
	PSICPUSomePct    *float64 `json:"psi_cpu_some_pct,omitempty"`
	PSIIOSomePct     *float64 `json:"psi_io_some_pct,omitempty"`
	PSIMemorySomePct *float64 `json:"psi_memory_some_pct,omitempty"`
	Load1            *float64 `json:"load1,omitempty"`
	Load5            *float64 `json:"load5,omitempty"`
	SwapUsedPct      *float64 `json:"swap_used_pct,omitempty"`
	OOMKillsDelta    *int64   `json:"oom_kills_delta,omitempty"`
	IOUtilPct        *float64 `json:"io_util_pct,omitempty"`
	IOAwaitMs        *float64 `json:"io_await_ms,omitempty"`
}

// FSHealth is #1180 (filesystem holding the client datadir).
type FSHealth struct {
	InodesUsedPct *float64 `json:"inodes_used_pct,omitempty"`
	InodesFree    *uint64  `json:"inodes_free,omitempty"`
	ReadOnly      *bool    `json:"fs_readonly,omitempty"`
	Mountpoint    string   `json:"fs_mountpoint,omitempty"`
	Device        string   `json:"fs_device,omitempty"`
}

// NetHealth is #1182 (all non-loopback, non-virtual interfaces combined).
type NetHealth struct {
	RxErrPct         *float64 `json:"net_rx_err_pct,omitempty"`
	TxErrPct         *float64 `json:"net_tx_err_pct,omitempty"`
	DropPct          *float64 `json:"net_drop_pct,omitempty"`
	TCPRetransPct    *float64 `json:"tcp_retrans_pct,omitempty"`
	ConntrackUsedPct *float64 `json:"conntrack_used_pct,omitempty"`
	FDUsedPct        *float64 `json:"fd_used_pct,omitempty"`
}

// HostHealthMonitor keeps the previous counters needed for rates/deltas.
// Safe for use from the single heartbeat goroutine (guarded anyway).
type HostHealthMonitor struct {
	proc, sys   string
	datadirOver string
	dockerSock  string
	hw          *hwSampler
	maintFile   string

	mu       sync.Mutex
	prevT    time.Time
	prevOOM  *uint64
	prevDisk *diskCounters
	prevNet  *netCounters
	prevTCP  *tcpCounters
	prevProc map[int32]procCPU
}

// hostHealthMon is set in main when --host-health is on; nil in tests.
var hostHealthMon *HostHealthMonitor

// NewHostHealthMonitor reads the live /proc and /sys. datadirOverride may be "".
func NewHostHealthMonitor(datadirOverride string) *HostHealthMonitor {
	m := newHostHealthMonitorAt("/proc", "/sys", datadirOverride)
	m.dockerSock = "/var/run/docker.sock"
	m.maintFile = os.Getenv("XDCNET_MAINTENANCE_FILE")
	if m.maintFile == "" {
		m.maintFile = "/var/lib/xdcnet-agent/maintenance"
	}
	return m
}

func newHostHealthMonitorAt(proc, sys, datadir string) *HostHealthMonitor {
	return &HostHealthMonitor{proc: proc, sys: sys, datadirOver: datadir,
		hw: newHWSampler(sys, proc), prevProc: map[int32]procCPU{}}
}

// Collect samples everything. client may be nil (discovery disabled).
func (m *HostHealthMonitor) Collect(now time.Time, client *ClientInfo) (out *HostHealth) {
	defer func() {
		if r := recover(); r != nil { // belt and braces: never kill the heartbeat
			log.Printf("WARN host health collection panicked: %v", r)
			out = nil
		}
	}()
	m.mu.Lock()
	defer m.mu.Unlock()
	h := &HostHealth{}
	dt := now.Sub(m.prevT).Seconds()
	if m.prevT.IsZero() {
		dt = 0
	}

	h.BootTime = readBootTime(m.proc)
	h.UptimeSec = readUptime(m.proc)
	if m.maintFile != "" {
		if _, err := os.Stat(m.maintFile); err == nil {
			h.PlannedMaintenance = true
		}
	}

	datadir := m.datadirOver
	if datadir == "" && client != nil {
		datadir = client.Datadir
	}
	if datadir == "" {
		datadir = "/"
	}
	mnt := resolveMount(m.proc, datadir)

	sat := &Saturation{}
	sat.PSICPUSomePct = readPSI(m.proc, "cpu")
	sat.PSIIOSomePct = readPSI(m.proc, "io")
	sat.PSIMemorySomePct = readPSI(m.proc, "memory")
	sat.Load1, sat.Load5 = readLoad(m.proc)
	sat.SwapUsedPct = readSwapPct(m.proc)
	if oom := readOOMKills(m.proc); oom != nil {
		if m.prevOOM != nil && *oom >= *m.prevOOM {
			d := int64(*oom - *m.prevOOM)
			sat.OOMKillsDelta = &d
		}
		m.prevOOM = oom
	}
	if mnt != nil {
		if dc := readDiskCounters(m.proc, mnt.Device); dc != nil {
			if m.prevDisk != nil && dt > 0 {
				sat.IOUtilPct, sat.IOAwaitMs = diskRates(*m.prevDisk, *dc, dt)
			}
			m.prevDisk = dc
		}
	}
	if *sat != (Saturation{}) {
		h.Saturation = sat
	}

	h.Filesystem = readFSHealth(datadir, mnt)

	nh := &NetHealth{}
	if nc := readNetCounters(m.proc); nc != nil {
		if m.prevNet != nil {
			nh.RxErrPct, nh.TxErrPct, nh.DropPct = netRates(*m.prevNet, *nc)
		}
		m.prevNet = nc
	}
	if tc := readTCP(m.proc); tc != nil {
		if m.prevTCP != nil {
			nh.TCPRetransPct = tcpRetransPct(*m.prevTCP, *tc)
		}
		m.prevTCP = tc
	}
	nh.ConntrackUsedPct = readConntrackPct(m.proc)
	nh.FDUsedPct = readFDPct(m.proc)
	if *nh != (NetHealth{}) {
		h.Network = nh
	}

	if client != nil && client.Found && client.PID > 0 {
		h.ClientProcess = m.collectProcess(client.PID, now, dt)
		h.ClientUnit = collectUnit(m.proc, client.PID, m.dockerSock, defaultSystemctl)
		if h.ClientProcess != nil && h.ClientUnit != nil && h.ClientUnit.Manager == "docker" {
			h.ClientProcess.Container = collectContainerStats(m.dockerSock, h.ClientUnit.ContainerID)
		}
	}

	h.Hardware = m.hw.Sample(now)
	m.prevT = now
	return h
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func join(root string, parts ...string) string {
	return filepath.Join(append([]string{root}, parts...)...)
}
