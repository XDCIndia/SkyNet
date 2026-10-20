// Package main implements the XDCNet Node Agent v2.
// A cross-platform heartbeat agent that collects real host metrics
// via gopsutil (CPU, memory, disk usage, disk I/O, network counters)
// and reports them to the XDCNet dashboard.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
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
	// SentAt is the agent wall clock (ms precision) when the heartbeat was
	// built; the dashboard derives clock skew from it (#1149). Replay is set
	// only on spooled heartbeats re-sent after an outage: their clock fields
	// are stale and must not be read as skew.
	SentAt string `json:"sent_at,omitempty"`
	Replay bool   `json:"replay,omitempty"`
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
	// Virtual is true on a hypervisor guest, false on bare metal, omitted when
	// undetectable (#1155).
	Virtual *bool `json:"virtual,omitempty"`
	// Blockchain health from the local XDC JSON-RPC (#416).
	BlockHeight  int64   `json:"block_height,omitempty"`
	PeerCount    int     `json:"peer_count,omitempty"`
	Syncing      bool    `json:"is_syncing,omitempty"`
	SyncProgress float64 `json:"sync_progress,omitempty"`
	RPCLatencyMs int64   `json:"rpc_latency_ms,omitempty"`
	// Snapshot carries snapshot integrity + restore telemetry (#733); nil
	// when the agent has no snapshot state file configured.
	Snapshot *SnapshotTelemetry `json:"snapshot,omitempty"`
	// ConfigDrift carries the effective-vs-baseline config diff (#730); nil
	// when the agent has no config baseline configured.
	ConfigDrift *ConfigDriftReport `json:"config_drift,omitempty"`
	// Client carries XDC client auto-discovery results (#701); nil when
	// discovery is disabled.
	Client *ClientInfo `json:"xdc_client,omitempty"`
	// CustomChecks carries operator-supplied check plugin results (#667);
	// nil when no plugin directory is configured or it holds no executables.
	CustomChecks []CustomCheck `json:"custom_checks,omitempty"`
	// HighRes carries aggregated sub-heartbeat metrics in the high sampling
	// tier (#667); nil in the standard tier or when no samples were
	// collected since the previous heartbeat.
	HighRes *HighResReport `json:"high_res,omitempty"`
	// PeerDetails carries this node's admin_peers snapshot — ip/client/
	// version/caps/direction per connected peer, plus a diversity tally
	// (#837); nil when XDC RPC health checks are disabled, admin_peers
	// failed, the node has zero peers, or this isn't a peer-detail tick
	// (sent every 5th heartbeat — see sendHeartbeat's heartbeatCount).
	PeerDetails *PeerDetails `json:"peer_details,omitempty"`
	// HostHealth carries saturation, filesystem, network, client process/unit,
	// boot-time and hardware telemetry; nil when disabled. Every sub-field is
	// optional: an unmeasurable signal is omitted, never zero-filled.
	HostHealth *HostHealth `json:"host_health,omitempty"`
	// BlockPerf carries sampled block-import timings parsed from client logs
	// (#1174); omitted when log shipping or --blockperf-every is off.
	BlockPerf []BlockPerfSample `json:"block_perf,omitempty"`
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
		SentAt:       time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		Version:      Version,
		Virtual:      detectVirtual(),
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

// defaultSpoolDir returns the default on-disk location for the
// store-and-forward buffer (#666).
func defaultSpoolDir() string {
	if cacheDir, err := os.UserCacheDir(); err == nil && cacheDir != "" {
		return filepath.Join(cacheDir, "xdcnet-agent", "spool")
	}
	return filepath.Join(os.TempDir(), "xdcnet-agent-spool")
}

func main() {
	nodeID := flag.String("node-id", "", "Unique node identifier (required unless auto-registration is used)")
	apiKey := flag.String("api-key", "", "Dashboard API key (or set XDCNET_API_KEY)")
	otelEndpoint := flag.String("otel-endpoint", "", "OTLP/HTTP collector base URL for trace export, e.g. http://collector:4318 (default: disabled, #1134)")
	endpoint := flag.String("endpoint", "http://localhost:3000/api/v1/nodes/heartbeat", "Dashboard heartbeat API endpoint")
	identifyEndpoint := flag.String("identify-endpoint", "", "Auto-registration endpoint (default: derived from --endpoint)")
	stateFile := flag.String("state-file", "", "Persisted credential file (default: platform state path)")
	xdcRPCURL := flag.String("xdc-rpc-url", "", "XDC node JSON-RPC URL (default: http://127.0.0.1:38545/)")
	notificationEndpoint := flag.String("notification-endpoint", "", "Notification endpoint (default: derived from --endpoint)")
	network := flag.String("network", "mainnet", "XDC network name")
	clientType := flag.String("client-type", "XDC", "XDC client type reported during registration")
	interval := flag.Duration("interval", 30*time.Second, "Heartbeat interval")
	spoolDir := flag.String("spool-dir", "", "Directory for the store-and-forward spool (default: user cache dir; \"off\" disables)")
	spoolMaxEntries := flag.Int("spool-max-entries", 10000, "Max buffered heartbeats (oldest dropped beyond this)")
	spoolMaxAge := flag.Duration("spool-max-age", 24*time.Hour, "Discard buffered heartbeats older than this")
	snapshotStateFile := flag.String("snapshot-state-file", "", "Path to the snapshot restore state file written by bootstrap tooling (default: disabled)")
	configBaseline := flag.String("config-baseline", "", "Path to the desired-state config baseline YAML (default: drift detection disabled)")
	nodeConfigFile := flag.String("node-config-file", "", "Path to the node's effective config JSON dump (required with --config-baseline)")
	clientDiscovery := flag.Bool("client-discovery", true, "Auto-discover the XDC client process/ports/datadir/version (#701)")
	logFile := flag.String("log-file", "", "Path to the node log file to ship to the dashboard (default: log shipping disabled, #700)")
	logSource := flag.String("log-source", LogSourceFile, "Log source to ship: file, docker or journald (#1171)")
	logContainer := flag.String("log-container", "", "Docker container name/id for --log-source docker (#1171)")
	logUnit := flag.String("log-unit", "", "systemd unit for --log-source journald (#1171)")
	dockerSocket := flag.String("docker-socket", "/var/run/docker.sock", "Docker Engine API unix socket (#1171)")
	blockPerfEvery := flag.Int("blockperf-every", defaultBlockPerfEvery, "Send one block-import timing sample per N blocks parsed from shipped logs; 0 disables (#1174)")
	logEndpoint := flag.String("log-endpoint", "http://localhost:3000/api/v1/logs/ingest", "Dashboard log ingest endpoint (#700)")
	logBatchSize := flag.Int("log-batch-size", defaultLogBatchSize, "Max log lines per shipped batch (#700)")
	logFlushInterval := flag.Duration("log-flush-interval", 10*time.Second, "How often new log lines are collected and shipped (#700)")
	pluginDir := flag.String("plugin-dir", "", "Directory of custom check plugin executables run per heartbeat (default: disabled, #667)")
	pluginTimeout := flag.Duration("plugin-timeout", defaultPluginTimeout, "Per-plugin execution timeout (#667)")
	samplingTier := flag.String("sampling-tier", SamplingTierStandard, "Sampling tier: standard (per-heartbeat) or high (sub-heartbeat aggregates, #667)")
	highResInterval := flag.Duration("high-res-interval", defaultHighResInterval, "Sample interval in the high sampling tier (#667)")
	metricsAddr := flag.String("metrics-addr", "", "Serve Prometheus /metrics and /healthz on this address; a bare port binds 127.0.0.1 (default: disabled, #1178)")
	signingSecretFlag := flag.String("signing-secret", "", "HMAC secret for opt-in request signing; must match the API key's signing_secret (or set XDCNET_SIGNING_SECRET, #1152)")
	hostHealthOn := flag.Bool("host-health", true, "Collect host health telemetry: saturation, fs, network, client process/unit, boot time, hardware (#1170 #1179 #1180 #1181 #1182 #1184)")
	datadirFlag := flag.String("datadir", "", "Client datadir override for fs/IO health (default: discovered, then /; or XDCNET_DATADIR)")
	check := flag.Bool("check", false, "Validate configuration and probe the node RPC and dashboard, then exit non-zero on failure (#1153)")
	// `skynet-agent validate [flags]` is an alias for `--check`.
	if len(os.Args) > 1 && os.Args[1] == "validate" {
		os.Args = append([]string{os.Args[0], "--check"}, os.Args[2:]...)
	}
	flag.Parse()
	if *otelEndpoint == "" {
		*otelEndpoint = os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
	}
	otelTracer = newOTLPTracer(*otelEndpoint, "skynet-agent")
	if *metricsAddr == "" {
		*metricsAddr = os.Getenv("SKYNET_AGENT_METRICS_ADDR")
	}
	*metricsAddr = normalizeMetricsAddr(*metricsAddr)

	signingSecret = *signingSecretFlag
	if signingSecret == "" {
		signingSecret = os.Getenv("XDCNET_SIGNING_SECRET")
	}
	if v := os.Getenv("XDCNET_HOST_HEALTH"); v == "false" || v == "0" || v == "off" {
		*hostHealthOn = false
	}
	if *datadirFlag == "" {
		*datadirFlag = os.Getenv("XDCNET_DATADIR")
	}

	if *nodeID == "" {
		if v := os.Getenv("XDCNET_NODE_ID"); v != "" {
			*nodeID = v
		}
	}
	if *apiKey == "" {
		*apiKey = os.Getenv("XDCNET_API_KEY")
	}
	if *stateFile == "" {
		*stateFile = os.Getenv("XDCNET_STATE_FILE")
	}
	if *stateFile == "" {
		*stateFile = defaultStateFilePath()
	}
	if *identifyEndpoint == "" {
		*identifyEndpoint = os.Getenv("XDCNET_IDENTIFY_ENDPOINT")
	}
	if *xdcRPCURL == "" {
		if v := os.Getenv("XDC_RPC_URL"); v != "" {
			*xdcRPCURL = v
		} else {
			*xdcRPCURL = "http://127.0.0.1:38545/"
		}
	}
	if *notificationEndpoint == "" {
		*notificationEndpoint = os.Getenv("XDCNET_NOTIFICATION_ENDPOINT")
	}
	if v := os.Getenv("XDCNET_NETWORK"); v != "" {
		*network = v
	}
	if v := os.Getenv("XDCNET_CLIENT_TYPE"); v != "" {
		*clientType = v
	}
	if *identifyEndpoint == "" {
		*identifyEndpoint = deriveIdentifyURL(*endpoint)
	}
	if *notificationEndpoint == "" {
		*notificationEndpoint = deriveNotificationURL(*endpoint)
	}

	// Auto-registration / credential recovery (#417).
	var state *AgentState
	autoRegistered := false
	registerOrRecover := func() *AgentState {
		ip, err := defaultPublicIPResolver.PublicIP()
		if err != nil {
			log.Fatalf("Cannot determine public IP for auto-registration: %v", err)
		}
		fp := ""
		if state != nil && state.Fingerprint != "" {
			fp = state.Fingerprint
		} else {
			fp = fingerprint("", ip, *clientType, *network)
		}
		req := IdentifyRequest{
			Fingerprint: fp,
			IP:          ip,
			ClientType:  *clientType,
			Network:     *network,
		}
		s, err := registerNode(*identifyEndpoint, req)
		if err != nil {
			log.Fatalf("Auto-registration failed: %v", err)
		}
		if err := saveState(*stateFile, s); err != nil {
			log.Printf("WARN failed to persist credentials: %v", err)
		}
		return s
	}

	// In check mode never auto-register (that writes to the dashboard); use
	// persisted credentials when present.
	if *nodeID == "" && *check {
		if s, err := loadState(*stateFile); err == nil {
			*nodeID, *apiKey = s.NodeID, s.APIKey
		}
	} else if *nodeID == "" {
		if s, err := loadState(*stateFile); err == nil {
			state = s
			*nodeID = s.NodeID
			*apiKey = s.APIKey
			autoRegistered = true
			log.Printf("Loaded persisted credentials for node %s (%s)", s.NodeID, s.Name)
		} else {
			log.Printf("No persisted credentials found (%v); attempting auto-registration", err)
			state = registerOrRecover()
			*nodeID = state.NodeID
			*apiKey = state.APIKey
			autoRegistered = true
			log.Printf("Auto-registered node %s (%s)", state.NodeID, state.Name)
		}
	}

	if !*check && strings.Contains(*endpoint, "/api/v1/nodes") && *apiKey == "" {
		log.Fatal("--api-key or XDCNET_API_KEY is required for the dashboard node endpoint")
	}

	if *spoolDir == "" {
		if v := os.Getenv("XDCNET_SPOOL_DIR"); v != "" {
			*spoolDir = v
		} else {
			*spoolDir = defaultSpoolDir()
		}
	}
	if *snapshotStateFile == "" {
		*snapshotStateFile = os.Getenv("XDCNET_SNAPSHOT_STATE_FILE")
	}
	if *configBaseline == "" {
		*configBaseline = os.Getenv("XDCNET_CONFIG_BASELINE")
	}
	if *nodeConfigFile == "" {
		*nodeConfigFile = os.Getenv("XDCNET_NODE_CONFIG_FILE")
	}
	if v := os.Getenv("XDCNET_CLIENT_DISCOVERY"); v == "false" || v == "0" || v == "off" {
		*clientDiscovery = false
	}
	if *logFile == "" {
		*logFile = os.Getenv("XDCNET_LOG_FILE")
	}
	envDefault := func(p *string, name string) {
		if *p == "" || (p == logSource && *p == LogSourceFile) {
			if v := os.Getenv(name); v != "" {
				*p = v
			}
		}
	}
	envDefault(logSource, "XDCNET_LOG_SOURCE")
	envDefault(logContainer, "XDCNET_LOG_CONTAINER")
	envDefault(logUnit, "XDCNET_LOG_UNIT")
	envDefault(dockerSocket, "XDCNET_DOCKER_SOCKET")
	if v, err := strconv.Atoi(os.Getenv("XDCNET_BLOCKPERF_EVERY")); err == nil {
		*blockPerfEvery = v
	}
	if v := os.Getenv("XDCNET_LOG_ENDPOINT"); v != "" {
		*logEndpoint = v
	}
	if *pluginDir == "" {
		*pluginDir = os.Getenv("XDCNET_PLUGIN_DIR")
	}
	if v := os.Getenv("XDCNET_SAMPLING_TIER"); v != "" {
		*samplingTier = v
	}
	if v := os.Getenv("XDCNET_HIGH_RES_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			log.Fatalf("invalid XDCNET_HIGH_RES_INTERVAL %q: %v", v, err)
		}
		*highResInterval = d
	}
	if *configBaseline != "" && *nodeConfigFile == "" {
		log.Fatal("--node-config-file is required when --config-baseline is set (or set XDCNET_NODE_CONFIG_FILE)")
	}
	if *samplingTier != SamplingTierStandard && *samplingTier != SamplingTierHigh {
		log.Fatalf("invalid --sampling-tier %q (want %q or %q)", *samplingTier, SamplingTierStandard, SamplingTierHigh)
	}
	if *pluginTimeout <= 0 {
		log.Fatal("--plugin-timeout must be positive")
	}
	if *highResInterval <= 0 {
		log.Fatal("--high-res-interval must be positive")
	}
	if *samplingTier == SamplingTierHigh && *highResInterval >= *interval {
		log.Printf("WARN high-res interval %s >= heartbeat interval %s; high tier adds nothing", *highResInterval, *interval)
	}

	if *check {
		failures := runPreflight(preflightConfig{
			Endpoint: *endpoint, APIKey: *apiKey, XDCRPCURL: *xdcRPCURL, SpoolDir: *spoolDir,
			ConfigBaseline: *configBaseline, NodeConfigFile: *nodeConfigFile,
			MetricsAddr: *metricsAddr, Interval: *interval,
		})
		for _, f := range failures {
			fmt.Println("FAIL", f)
		}
		if len(failures) > 0 {
			os.Exit(1)
		}
		fmt.Println("OK all checks passed")
		return
	}

	log.Printf("XDCNet Agent %s starting (node=%s, interval=%s)", Version, *nodeID, *interval)

	if *metricsAddr != "" {
		stop, err := serveMetrics(*metricsAddr, *interval)
		if err != nil {
			log.Fatalf("cannot start metrics listener on %s: %v", *metricsAddr, err)
		}
		defer stop()
		log.Printf("Metrics listener enabled (%s)", *metricsAddr)
	}

	collector := NewCollector()
	if *hostHealthOn {
		hostHealthMon = NewHostHealthMonitor(*datadirFlag)
		log.Printf("Host health telemetry enabled")
	}

	// Store-and-forward buffer (#666): heartbeats that fail to deliver are
	// spooled to disk and replayed in order once the endpoint recovers.
	var spool *Spool
	if *spoolDir != "off" {
		if s, err := NewSpool(*spoolDir, *nodeID, *spoolMaxEntries, *spoolMaxAge); err != nil {
			log.Printf("WARN spool disabled: %v", err)
		} else {
			spool = s
		}
	}

	authFailed := false
	post := func(payload []byte) error {
		err := postHeartbeat(*endpoint, *apiKey, payload)
		if _, ok := err.(*authError); ok {
			authFailed = true
		}
		return err
	}

	// XDC blockchain health (#416): query the local JSON-RPC on every heartbeat.
	var xdc *xdcClient
	if *xdcRPCURL != "off" {
		xdc = newXDCClient(*xdcRPCURL)
		log.Printf("XDC RPC health checks enabled (%s)", *xdcRPCURL)
	}
	rpcFailures := 0
	rpcNotified := false
	heartbeatCount := 0

	// Snapshot integrity + restore telemetry (#733): when a state file is
	// configured, each heartbeat reports the last restore outcome and whether
	// the restored archive still matches its recorded checksum.
	var snapMon *SnapshotMonitor
	if *snapshotStateFile != "" {
		snapMon = NewSnapshotMonitor(*snapshotStateFile)
		log.Printf("Snapshot telemetry enabled (state file: %s)", *snapshotStateFile)
	}

	// Node config drift detection (#730): the baseline is validated on load —
	// an invalid baseline is an operator error and aborts startup rather than
	// silently disabling the checks. The effective config file is re-diffed
	// whenever it changes.
	var driftMon *DriftMonitor
	if *configBaseline != "" {
		baseline, err := LoadBaseline(*configBaseline)
		if err != nil {
			log.Fatalf("invalid config baseline %s: %v", *configBaseline, err)
		}
		driftMon = NewDriftMonitor(baseline, *nodeConfigFile)
		log.Printf("Config drift detection enabled (baseline: %s, effective config: %s)", *configBaseline, *nodeConfigFile)
	}

	// XDC client auto-discovery (#701): on by default; the scan is cheap and
	// the version probe is cached per binary, so it runs on every heartbeat.
	var disco *DiscoveryMonitor
	if *clientDiscovery {
		disco = NewDiscoveryMonitor()
		log.Printf("XDC client auto-discovery enabled")
	}

	// Custom check plugins (#667): executables in --plugin-dir run once per
	// heartbeat and their results ride along in the payload. The directory
	// is re-scanned every heartbeat so plugins can be added/removed without
	// an agent restart; a missing directory just disables the feature.
	var plugins *PluginRunner
	if *pluginDir != "" {
		plugins = NewPluginRunner(*pluginDir, *pluginTimeout)
		log.Printf("Custom check plugins enabled (dir: %s, timeout: %s)", *pluginDir, *pluginTimeout)
	}

	// High-resolution sampling tier (#667): a background sampler collects
	// host metrics at --high-res-interval and each heartbeat ships avg/max
	// aggregates over the window since the previous heartbeat.
	highResStop := make(chan struct{})
	var highRes *HighResSampler
	if *samplingTier == SamplingTierHigh {
		highRes = NewHighResSampler(collector, *highResInterval)
		go highRes.Run(highResStop)
		log.Printf("High-resolution sampling tier enabled (interval: %s)", *highResInterval)
	}

	ticker := time.NewTicker(*interval)
	defer ticker.Stop()

	// Node log shipping (#700): tails the configured log file and ships new
	// lines in batches. Failed batches go to a dedicated spool under
	// <spool-dir>/logs so they never mix with buffered heartbeats.
	logStop := make(chan struct{})
	var stream streamFunc
	var streamTarget string
	switch *logSource {
	case LogSourceDocker:
		if *logContainer == "" {
			log.Printf("WARN --log-source docker needs --log-container; log shipping disabled")
		} else {
			stream, streamTarget = dockerStream(*dockerSocket, *logContainer), *logContainer
		}
	case LogSourceJournal:
		if *logUnit == "" {
			log.Printf("WARN --log-source journald needs --log-unit; log shipping disabled")
		} else {
			stream, streamTarget = journaldStream(*logUnit), *logUnit
		}
	case LogSourceFile, "":
	default:
		log.Printf("WARN unknown --log-source %q; log shipping disabled", *logSource)
	}
	if *logFile != "" && stream == nil && (*logSource == LogSourceFile || *logSource == "") || stream != nil {
		var logSpool *Spool
		if *spoolDir != "off" {
			if ls, err := NewSpool(filepath.Join(*spoolDir, "logs"), *nodeID, *spoolMaxEntries, *spoolMaxAge); err != nil {
				log.Printf("WARN log spool disabled: %v", err)
			} else {
				logSpool = ls
			}
		}
		var shipper *LogShipper
		var err error
		if stream != nil {
			shipper, err = NewStreamLogShipper(*nodeID, *logSource+":"+streamTarget, stream, logSpool, *logBatchSize)
			if err == nil {
				shipper.cursorPath = filepath.Join(filepath.Dir(*stateFile), "log-cursor.json")
				shipper.cursorKey = [2]string{*logSource, streamTarget}
			}
		} else {
			shipper, err = NewLogShipper(*nodeID, *logFile, logSpool, *logBatchSize)
		}
		if err == nil {
			shipper.sampler = NewBlockPerfSampler(*blockPerfEvery)
			blockPerfSampler = shipper.sampler
		}
		if err != nil {
			log.Printf("WARN log shipping disabled: %v", err)
		} else {
			postLogs := func(payload []byte) error { return postJSON(*logEndpoint, payload) }
			go shipper.Run(logStop, *logFlushInterval, postLogs)
			log.Printf("Log shipping enabled (source: %s, endpoint: %s)", *logSource, *logEndpoint)
		}
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	// Send initial heartbeat immediately
	sendHeartbeat(collector, xdc, &rpcFailures, &rpcNotified, *notificationEndpoint, *apiKey, spool, snapMon, driftMon, disco, plugins, highRes, post, *nodeID, &heartbeatCount)

	for {
		select {
		case <-ticker.C:
			sendHeartbeat(collector, xdc, &rpcFailures, &rpcNotified, *notificationEndpoint, *apiKey, spool, snapMon, driftMon, disco, plugins, highRes, post, *nodeID, &heartbeatCount)
			if authFailed && autoRegistered {
				authFailed = false
				log.Printf("API key rejected; re-registering node")
				state = registerOrRecover()
				*nodeID = state.NodeID
				*apiKey = state.APIKey
				log.Printf("Re-registered as node %s (%s)", state.NodeID, state.Name)
			}
		case sig := <-sigCh:
			log.Printf("Received %s, shutting down", sig)
			close(logStop)
			close(highResStop)
			return
		}
	}
}

// authError signals that the dashboard rejected the API key. The agent can
// recover by re-registering when auto-registration is enabled.
type authError struct {
	status int
}

func (e *authError) Error() string {
	return fmt.Sprintf("authentication failed: HTTP %d", e.status)
}

// postJSON delivers one serialized JSON payload. Transport errors and 5xx
// responses are returned as errors (retryable — the payload gets spooled);
// other non-2xx statuses are logged but treated as final (re-sending a
// malformed/rejected payload would never succeed).
func postJSON(endpoint string, body []byte) error {
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	signRequest(req, body, time.Now())
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 500 {
		return fmt.Errorf("server returned %d", resp.StatusCode)
	}
	if resp.StatusCode >= 300 {
		log.Printf("WARN POST %s returned %d", endpoint, resp.StatusCode)
	}
	return nil
}

// postHeartbeat delivers one serialized heartbeat, attaching the API key when
// available. HTTP 401/403 are returned as authErrors so the caller can
// re-register if credentials were persisted.
func postHeartbeat(endpoint, apiKey string, body []byte) error {
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	// #1134: opt-in trace; span is nil (no-op) unless --otel-endpoint is set.
	span := otelTracer.startSpan("heartbeat.post")
	defer span.end()
	if tp := span.traceparent(); tp != "" {
		req.Header.Set("traceparent", tp)
	}
	signRequest(req, body, time.Now())
	resp, err := httpClient.Do(req)
	if err != nil {
		span.setError(err.Error())
		return err
	}
	defer resp.Body.Close()
	span.setAttr("http.status_code", strconv.Itoa(resp.StatusCode))

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return &authError{status: resp.StatusCode}
	}
	if resp.StatusCode >= 500 {
		return fmt.Errorf("server returned %d", resp.StatusCode)
	}
	if resp.StatusCode >= 300 {
		log.Printf("WARN heartbeat returned %d", resp.StatusCode)
	}
	return nil
}

// notificationPayload is the body sent to /api/v1/notifications.
type notificationPayload struct {
	NodeID   string         `json:"nodeId"`
	Level    string         `json:"level"`
	Title    string         `json:"title"`
	Message  string         `json:"message,omitempty"`
	Type     string         `json:"type,omitempty"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

// postNotification sends an agent notification to the dashboard.
func postNotification(endpoint, apiKey string, p notificationPayload) error {
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("notification returned %d", resp.StatusCode)
	}
	return nil
}

// sendHeartbeat collects and delivers one heartbeat. Before sending the
// fresh sample it replays anything buffered in the spool (oldest first,
// original timestamps intact); if the fresh heartbeat itself cannot be
// delivered it is appended to the spool for a later attempt.
func sendHeartbeat(collector *Collector, xdc *xdcClient, rpcFailures *int, rpcNotified *bool, notificationEndpoint, apiKey string, spool *Spool, snapMon *SnapshotMonitor, driftMon *DriftMonitor, disco *DiscoveryMonitor, plugins *PluginRunner, highRes *HighResSampler, post func(payload []byte) error, nodeID string, heartbeatCount *int) {
	hb := newHeartbeat(nodeID, collector.Collect(time.Now()))

	// Peer detail (#837) is sent every 5th heartbeat, not every one — the
	// full peer list is far heavier than the rest of the payload and changes
	// slowly relative to host metrics. heartbeatCount is nil in tests that
	// don't care about this cadence, in which case every call sends it.
	sendPeerDetails := true
	if heartbeatCount != nil {
		*heartbeatCount++
		sendPeerDetails = *heartbeatCount%5 == 0
	}
	if snapMon != nil {
		hb.Snapshot = snapMon.Telemetry()
	}
	if driftMon != nil {
		hb.ConfigDrift = driftMon.Report()
	}
	if disco != nil {
		hb.Client = disco.Discover()
	}
	if plugins != nil {
		hb.CustomChecks = plugins.RunAll(time.Now())
	}
	if highRes != nil {
		hb.HighRes = highRes.Report(time.Now())
	}
	if hostHealthMon != nil {
		hb.HostHealth = hostHealthMon.Collect(time.Now(), hb.Client)
	}
	hb.BlockPerf = blockPerfSampler.Drain()

	// Blockchain health from the local XDC JSON-RPC (#416).
	if xdc != nil {
		health, err := xdc.Health(context.Background())
		if err != nil {
			*rpcFailures++
			log.Printf("WARN XDC RPC health failed: %v", err)
		} else {
			*rpcFailures = 0
			*rpcNotified = false
			hb.BlockHeight = health.BlockHeight
			hb.PeerCount = health.PeerCount
			hb.Syncing = health.Syncing
			hb.SyncProgress = health.SyncProgress
			hb.RPCLatencyMs = health.RPCLatencyMs
			if sendPeerDetails && len(health.Peers) > 0 {
				hb.PeerDetails = &PeerDetails{
					Peers:     health.Peers,
					Diversity: PeerDiversityOf(health.Peers),
				}
			}
		}
		if *rpcFailures >= 3 && !*rpcNotified && notificationEndpoint != "" {
			if notifyErr := postNotification(notificationEndpoint, apiKey, notificationPayload{
				NodeID:  nodeID,
				Level:   "critical",
				Title:   "XDC RPC unreachable",
				Message: err.Error(),
				Type:    "rpc_error",
				Metadata: map[string]any{
					"consecutive_failures": *rpcFailures,
					"rpc_url":              xdc.rpcURL,
				},
			}); notifyErr == nil {
				*rpcNotified = true
				log.Printf("Sent rpc_error notification")
			}
		}
	}

	agentStats.observe(hb, spool)
	body, err := json.Marshal(hb)
	if err != nil {
		log.Printf("ERROR marshal: %v", err)
		return
	}

	if spool != nil {
		if err := spool.Flush(markReplay(post)); err != nil {
			log.Printf("WARN spool replay incomplete: %v", err)
		}
	}

	err = post(body)
	if err != nil && spool != nil {
		spool.Enqueue(body)
	}
	agentStats.pushResult(err, spool)
	if err != nil {
		log.Printf("ERROR post: %v — buffering to spool", err)
		return
	}

	fmt.Printf("♥ heartbeat sent (%s) cpu=%.1f%% mem=%.1f%% disk=%.1f%% iops=%.0f rx=%.0fB/s tx=%.0fB/s\n",
		hb.Timestamp, hb.CPUPct, hb.MemPct, hb.DiskPct, hb.DiskIOPS, hb.NetRxBps, hb.NetTxBps)
}

// markReplay wraps post so spooled heartbeats carry "replay":true (#1149).
// A body that is not a JSON object is sent unchanged.
func markReplay(post func(payload []byte) error) func(payload []byte) error {
	return func(payload []byte) error {
		var m map[string]json.RawMessage
		if json.Unmarshal(payload, &m) != nil {
			return post(payload)
		}
		m["replay"] = json.RawMessage("true")
		if out, err := json.Marshal(m); err == nil {
			return post(out)
		}
		return post(payload)
	}
}
