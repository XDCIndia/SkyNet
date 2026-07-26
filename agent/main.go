// Package main implements the XDCNet Node Agent v2.
// A cross-platform heartbeat agent that collects real host metrics
// via gopsutil (CPU, memory, disk usage, disk I/O, network counters)
// and reports them to the XDCNet dashboard.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/mem"
	"github.com/shirou/gopsutil/v3/net"
)

// Version is set at build time via -ldflags.
var Version = "dev"

// Heartbeat represents the payload sent to the dashboard API.
type Heartbeat struct {
	NodeID       string  `json:"node_id"`
	Timestamp    string  `json:"timestamp"`
	OS           string  `json:"os"`
	Arch         string  `json:"arch"`
	CPUPct       float64 `json:"cpu_pct"`
	MemPct       float64 `json:"mem_pct"`
	MemUsedGB    float64 `json:"mem_used_gb"`
	MemTotalGB   float64 `json:"mem_total_gb"`
	DiskPct      float64 `json:"disk_pct"`
	DiskUsedGB   float64 `json:"disk_used_gb"`
	DiskTotalGB  float64 `json:"disk_total_gb"`
	DiskReadBps  float64 `json:"disk_read_bps"`
	DiskWriteBps float64 `json:"disk_write_bps"`
	DiskIOPS     float64 `json:"disk_iops"`
	NetRxBps     float64 `json:"net_rx_bps"`
	NetTxBps     float64 `json:"net_tx_bps"`
	Version      string  `json:"version"`
}

// HostMetrics is a single host-metric sample. Throughput/rate fields
// (disk *_bps, disk_iops, net_*_bps) are computed against the previous
// sample and are 0 on the first sample after agent start.
type HostMetrics struct {
	CPUPct       float64
	MemPct       float64
	MemUsedGB    float64
	MemTotalGB   float64
	DiskPct      float64
	DiskUsedGB   float64
	DiskTotalGB  float64
	DiskReadBps  float64 // disk read throughput, bytes/sec since previous sample
	DiskWriteBps float64 // disk write throughput, bytes/sec since previous sample
	DiskIOPS     float64 // read+write operations/sec since previous sample
	NetRxBps     float64 // inbound bandwidth, bytes/sec since previous sample
	NetTxBps     float64 // outbound bandwidth, bytes/sec since previous sample
}

// sampler abstracts gopsutil so tests can inject scripted values.
type sampler interface {
	CPUPercent() (float64, error)
	VirtualMemory() (*mem.VirtualMemoryStat, error)
	DiskUsage(path string) (*disk.UsageStat, error)
	DiskIOCounters() (map[string]disk.IOCountersStat, error)
	NetIOCounters() ([]net.IOCountersStat, error)
}

type gopsutilSampler struct{}

// CPUPercent returns aggregate CPU utilization since the previous call
// (or since boot on the first call) without blocking.
func (gopsutilSampler) CPUPercent() (float64, error) {
	pcts, err := cpu.Percent(0, false)
	if err != nil {
		return 0, err
	}
	if len(pcts) == 0 {
		return 0, fmt.Errorf("no cpu percent samples")
	}
	return pcts[0], nil
}

func (gopsutilSampler) VirtualMemory() (*mem.VirtualMemoryStat, error) { return mem.VirtualMemory() }
func (gopsutilSampler) DiskUsage(path string) (*disk.UsageStat, error) { return disk.Usage(path) }
func (gopsutilSampler) DiskIOCounters() (map[string]disk.IOCountersStat, error) {
	return disk.IOCounters()
}
func (gopsutilSampler) NetIOCounters() ([]net.IOCountersStat, error) {
	return net.IOCounters(false) // aggregate over all interfaces
}

// ioCounters holds cumulative I/O counters used as the baseline for rate math.
type ioCounters struct {
	diskReadBytes  uint64
	diskWriteBytes uint64
	diskReadOps    uint64
	diskWriteOps   uint64
	netRxBytes     uint64
	netTxBytes     uint64
}

// Collector samples host metrics and derives per-interval rates from
// cumulative disk/network counters. Safe for concurrent use.
type Collector struct {
	s    sampler
	path string

	mu    sync.Mutex
	prev  *ioCounters
	prevT time.Time
}

// NewCollector returns a Collector backed by gopsutil.
func NewCollector() *Collector {
	return &Collector{s: gopsutilSampler{}, path: diskPath()}
}

func diskPath() string {
	if runtime.GOOS == "windows" {
		return `C:\`
	}
	return "/"
}

// isVirtualDevice filters pseudo-devices whose counters would double-count
// or pollute host-level disk I/O totals.
func isVirtualDevice(name string) bool {
	return strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram")
}

// Collect takes a fresh sample. now is the timestamp used for rate math
// (injectable for tests). Collection errors are logged and the affected
// metric is left at zero — a broken probe must never kill the heartbeat.
func (c *Collector) Collect(now time.Time) HostMetrics {
	var m HostMetrics

	if pct, err := c.s.CPUPercent(); err != nil {
		log.Printf("WARN cpu sample failed: %v", err)
	} else {
		m.CPUPct = pct
	}

	if vm, err := c.s.VirtualMemory(); err != nil {
		log.Printf("WARN mem sample failed: %v", err)
	} else {
		m.MemPct = vm.UsedPercent
		m.MemUsedGB = bytesToGB(vm.Used)
		m.MemTotalGB = bytesToGB(vm.Total)
	}

	if du, err := c.s.DiskUsage(c.path); err != nil {
		log.Printf("WARN disk usage sample failed: %v", err)
	} else {
		m.DiskPct = du.UsedPercent
		m.DiskUsedGB = bytesToGB(du.Used)
		m.DiskTotalGB = bytesToGB(du.Total)
	}

	var cur ioCounters
	if counters, err := c.s.DiskIOCounters(); err != nil {
		log.Printf("WARN disk io sample failed: %v", err)
	} else {
		for dev, dc := range counters {
			if isVirtualDevice(dev) {
				continue
			}
			cur.diskReadBytes += dc.ReadBytes
			cur.diskWriteBytes += dc.WriteBytes
			cur.diskReadOps += dc.ReadCount
			cur.diskWriteOps += dc.WriteCount
		}
	}
	if ifaces, err := c.s.NetIOCounters(); err != nil {
		log.Printf("WARN net io sample failed: %v", err)
	} else {
		for _, nc := range ifaces {
			cur.netRxBytes += nc.BytesRecv
			cur.netTxBytes += nc.BytesSent
		}
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.prev != nil {
		if dt := now.Sub(c.prevT).Seconds(); dt > 0 {
			m.DiskReadBps = rate(cur.diskReadBytes, c.prev.diskReadBytes, dt)
			m.DiskWriteBps = rate(cur.diskWriteBytes, c.prev.diskWriteBytes, dt)
			m.DiskIOPS = rate(cur.diskReadOps, c.prev.diskReadOps, dt) +
				rate(cur.diskWriteOps, c.prev.diskWriteOps, dt)
			m.NetRxBps = rate(cur.netRxBytes, c.prev.netRxBytes, dt)
			m.NetTxBps = rate(cur.netTxBytes, c.prev.netTxBytes, dt)
		}
	}
	c.prev = &cur
	c.prevT = now
	return m
}

// rate converts a cumulative-counter delta into a per-second rate. A counter
// reset or wrap (cur < prev) yields 0 rather than a negative rate.
func rate(cur, prev uint64, seconds float64) float64 {
	if cur < prev || seconds <= 0 {
		return 0
	}
	return float64(cur-prev) / seconds
}

func bytesToGB(b uint64) float64 {
	return float64(b) / (1024 * 1024 * 1024)
}

// newHeartbeat builds the heartbeat payload from a metrics sample.
func newHeartbeat(nodeID string, m HostMetrics) Heartbeat {
	return Heartbeat{
		NodeID:       nodeID,
		Timestamp:    time.Now().UTC().Format(time.RFC3339),
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		Version:      Version,
		CPUPct:       m.CPUPct,
		MemPct:       m.MemPct,
		MemUsedGB:    m.MemUsedGB,
		MemTotalGB:   m.MemTotalGB,
		DiskPct:      m.DiskPct,
		DiskUsedGB:   m.DiskUsedGB,
		DiskTotalGB:  m.DiskTotalGB,
		DiskReadBps:  m.DiskReadBps,
		DiskWriteBps: m.DiskWriteBps,
		DiskIOPS:     m.DiskIOPS,
		NetRxBps:     m.NetRxBps,
		NetTxBps:     m.NetTxBps,
	}
}

var httpClient = &http.Client{Timeout: 10 * time.Second}

func main() {
	nodeID := flag.String("node-id", "", "Unique node identifier (required)")
	endpoint := flag.String("endpoint", "http://localhost:3000/api/heartbeat", "Dashboard API endpoint")
	interval := flag.Duration("interval", 30*time.Second, "Heartbeat interval")
	flag.Parse()

	if *nodeID == "" {
		if v := os.Getenv("XDCNET_NODE_ID"); v != "" {
			*nodeID = v
		} else {
			log.Fatal("--node-id is required (or set XDCNET_NODE_ID)")
		}
	}

	log.Printf("XDCNet Agent %s starting (node=%s, interval=%s)", Version, *nodeID, *interval)

	collector := NewCollector()

	ticker := time.NewTicker(*interval)
	defer ticker.Stop()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	// Send initial heartbeat immediately
	sendHeartbeat(collector, *nodeID, *endpoint)

	for {
		select {
		case <-ticker.C:
			sendHeartbeat(collector, *nodeID, *endpoint)
		case sig := <-sigCh:
			log.Printf("Received %s, shutting down", sig)
			return
		}
	}
}

func sendHeartbeat(collector *Collector, nodeID, endpoint string) {
	hb := newHeartbeat(nodeID, collector.Collect(time.Now()))

	body, err := json.Marshal(hb)
	if err != nil {
		log.Printf("ERROR marshal: %v", err)
		return
	}

	resp, err := httpClient.Post(endpoint, "application/json", bytes.NewReader(body))
	if err != nil {
		log.Printf("ERROR post: %v", err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 {
		log.Printf("WARN heartbeat returned %d", resp.StatusCode)
	} else {
		fmt.Printf("♥ heartbeat sent (%s) cpu=%.1f%% mem=%.1f%% disk=%.1f%% iops=%.0f rx=%.0fB/s tx=%.0fB/s\n",
			hb.Timestamp, hb.CPUPct, hb.MemPct, hb.DiskPct, hb.DiskIOPS, hb.NetRxBps, hb.NetTxBps)
	}
}
