package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v3/disk"
	"github.com/shirou/gopsutil/v3/mem"
	"github.com/shirou/gopsutil/v3/net"
)

// fakeSampler implements sampler with scripted values for tests.
type fakeSampler struct {
	cpuPct float64
	vm     *mem.VirtualMemoryStat
	du     *disk.UsageStat
	diskIO map[string]disk.IOCountersStat
	netIO  []net.IOCountersStat
	err    error // when set, every probe fails
}

func (f *fakeSampler) CPUPercent() (float64, error) {
	if f.err != nil {
		return 0, f.err
	}
	return f.cpuPct, nil
}

func (f *fakeSampler) VirtualMemory() (*mem.VirtualMemoryStat, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.vm, nil
}

func (f *fakeSampler) DiskUsage(string) (*disk.UsageStat, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.du, nil
}

func (f *fakeSampler) DiskIOCounters() (map[string]disk.IOCountersStat, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.diskIO, nil
}

func (f *fakeSampler) NetIOCounters() ([]net.IOCountersStat, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.netIO, nil
}

func newFakeCollector(fs *fakeSampler) *Collector {
	return &Collector{s: fs, path: "/"}
}

func baseFake() *fakeSampler {
	return &fakeSampler{
		cpuPct: 25.5,
		vm: &mem.VirtualMemoryStat{
			Total:       16 * 1024 * 1024 * 1024,
			Used:        8 * 1024 * 1024 * 1024,
			UsedPercent: 50.0,
		},
		du: &disk.UsageStat{
			Total:       500 * 1024 * 1024 * 1024,
			Used:        250 * 1024 * 1024 * 1024,
			UsedPercent: 50.0,
		},
		diskIO: map[string]disk.IOCountersStat{
			"sda":   {ReadBytes: 1000, WriteBytes: 2000, ReadCount: 10, WriteCount: 20},
			"loop0": {ReadBytes: 999, WriteBytes: 999, ReadCount: 99, WriteCount: 99}, // filtered out
		},
		netIO: []net.IOCountersStat{
			{Name: "all", BytesRecv: 5000, BytesSent: 3000},
		},
	}
}

func TestCollectBasicMetrics(t *testing.T) {
	c := newFakeCollector(baseFake())
	m := c.Collect(time.Now())

	if m.CPUPct != 25.5 {
		t.Errorf("CPUPct = %v, want 25.5", m.CPUPct)
	}
	if m.MemPct != 50.0 || m.MemUsedGB != 8 || m.MemTotalGB != 16 {
		t.Errorf("mem metrics wrong: %+v", m)
	}
	if m.DiskPct != 50.0 || m.DiskUsedGB != 250 || m.DiskTotalGB != 500 {
		t.Errorf("disk metrics wrong: %+v", m)
	}
}

func TestCollectFirstSampleHasZeroRates(t *testing.T) {
	c := newFakeCollector(baseFake())
	m := c.Collect(time.Now())

	if m.DiskReadBps != 0 || m.DiskWriteBps != 0 || m.DiskIOPS != 0 || m.NetRxBps != 0 || m.NetTxBps != 0 {
		t.Errorf("first sample must have zero rates, got %+v", m)
	}
}

func TestCollectComputesRates(t *testing.T) {
	fs := baseFake()
	c := newFakeCollector(fs)

	start := time.Now()
	c.Collect(start)

	// Advance counters: +1000 read bytes, +500 write bytes, +10 read ops,
	// +30 write ops on sda; +2000 rx, +1000 tx bytes. loop0 stays filtered.
	sda := fs.diskIO["sda"]
	sda.ReadBytes += 1000
	sda.WriteBytes += 500
	sda.ReadCount += 10
	sda.WriteCount += 30
	fs.diskIO["sda"] = sda
	fs.netIO[0].BytesRecv += 2000
	fs.netIO[0].BytesSent += 1000

	m := c.Collect(start.Add(10 * time.Second))

	if m.DiskReadBps != 100 {
		t.Errorf("DiskReadBps = %v, want 100", m.DiskReadBps)
	}
	if m.DiskWriteBps != 50 {
		t.Errorf("DiskWriteBps = %v, want 50", m.DiskWriteBps)
	}
	if m.DiskIOPS != 4 { // (10 + 30) ops / 10s
		t.Errorf("DiskIOPS = %v, want 4", m.DiskIOPS)
	}
	if m.NetRxBps != 200 {
		t.Errorf("NetRxBps = %v, want 200", m.NetRxBps)
	}
	if m.NetTxBps != 100 {
		t.Errorf("NetTxBps = %v, want 100", m.NetTxBps)
	}
}

func TestCollectExcludesVirtualDevices(t *testing.T) {
	fs := baseFake()
	c := newFakeCollector(fs)

	start := time.Now()
	c.Collect(start)

	// Only the loop device sees I/O — host rates must stay 0.
	loop := fs.diskIO["loop0"]
	loop.ReadBytes += 100000
	loop.WriteBytes += 100000
	fs.diskIO["loop0"] = loop

	m := c.Collect(start.Add(10 * time.Second))
	if m.DiskReadBps != 0 || m.DiskWriteBps != 0 || m.DiskIOPS != 0 {
		t.Errorf("virtual device I/O leaked into rates: %+v", m)
	}
}

func TestCollectHandlesCounterReset(t *testing.T) {
	fs := baseFake()
	c := newFakeCollector(fs)

	start := time.Now()
	c.Collect(start)

	// Counters go backwards (e.g. after reboot/wrap) — rates must clamp to 0.
	sda := fs.diskIO["sda"]
	sda.ReadBytes = 10
	fs.diskIO["sda"] = sda
	fs.netIO[0].BytesRecv = 1

	m := c.Collect(start.Add(10 * time.Second))
	if m.DiskReadBps != 0 || m.NetRxBps != 0 {
		t.Errorf("counter reset must clamp rates to 0, got %+v", m)
	}
}

func TestCollectProbeErrorsLeaveZeros(t *testing.T) {
	fs := baseFake()
	fs.err = errors.New("probe exploded")
	c := newFakeCollector(fs)

	// Must not panic; everything degrades to zero.
	m := c.Collect(time.Now())
	if m != (HostMetrics{}) {
		t.Errorf("failed probes must leave zero metrics, got %+v", m)
	}

	// A later healthy sample still works.
	fs.err = nil
	m = c.Collect(time.Now().Add(time.Second))
	if m.CPUPct != 25.5 {
		t.Errorf("collector must recover after probe errors, got %+v", m)
	}
}

func TestHeartbeatPayloadIncludesHostMetrics(t *testing.T) {
	m := HostMetrics{
		CPUPct: 12.3, MemPct: 45.6, MemUsedGB: 4, MemTotalGB: 16,
		DiskPct: 78.9, DiskUsedGB: 200, DiskTotalGB: 500,
		DiskReadBps: 1024, DiskWriteBps: 2048, DiskIOPS: 42,
		NetRxBps: 8192, NetTxBps: 4096,
	}
	hb := newHeartbeat("node-1", m)

	body, err := json.Marshal(hb)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	var decoded map[string]interface{}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	want := map[string]float64{
		"cpu_pct": 12.3, "mem_pct": 45.6, "mem_used_gb": 4, "mem_total_gb": 16,
		"disk_pct": 78.9, "disk_used_gb": 200, "disk_total_gb": 500,
		"disk_read_bps": 1024, "disk_write_bps": 2048, "disk_iops": 42,
		"net_rx_bps": 8192, "net_tx_bps": 4096,
	}
	for key, val := range want {
		got, ok := decoded[key]
		if !ok {
			t.Errorf("payload missing key %q", key)
			continue
		}
		if got != val {
			t.Errorf("payload[%q] = %v, want %v", key, got, val)
		}
	}
	if decoded["node_id"] != "node-1" {
		t.Errorf("node_id = %v, want node-1", decoded["node_id"])
	}
}

func TestRateGuard(t *testing.T) {
	if got := rate(100, 50, 0); got != 0 {
		t.Errorf("rate with zero dt = %v, want 0", got)
	}
	if got := rate(50, 100, 10); got != 0 {
		t.Errorf("rate with wrapped counter = %v, want 0", got)
	}
	if got := rate(150, 50, 4); got != 25 {
		t.Errorf("rate = %v, want 25", got)
	}
}

func TestDiskPath(t *testing.T) {
	p := diskPath()
	if p == "" {
		t.Error("diskPath must not be empty")
	}
}

// TestRealSamplerSmoke exercises the actual gopsutil integration on the host.
// Skips (rather than fails) when the platform doesn't expose the counters.
func TestRealSamplerSmoke(t *testing.T) {
	s := gopsutilSampler{}
	if _, err := s.VirtualMemory(); err != nil {
		t.Skipf("gopsutil mem probe unsupported here: %v", err)
	}

	c := NewCollector()
	first := c.Collect(time.Now())
	if first.MemTotalGB <= 0 {
		t.Errorf("real sample returned no memory total: %+v", first)
	}

	time.Sleep(1100 * time.Millisecond)
	second := c.Collect(time.Now())
	for name, v := range map[string]float64{
		"DiskReadBps":  second.DiskReadBps,
		"DiskWriteBps": second.DiskWriteBps,
		"DiskIOPS":     second.DiskIOPS,
		"NetRxBps":     second.NetRxBps,
		"NetTxBps":     second.NetTxBps,
	} {
		if v < 0 {
			t.Errorf("%s = %v, must never be negative", name, v)
		}
	}
}

func TestSendHeartbeatIncludesXDCHealth(t *testing.T) {
	var received []Heartbeat
	hbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var hb Heartbeat
		if err := json.NewDecoder(r.Body).Decode(&hb); err != nil {
			t.Errorf("decode heartbeat: %v", err)
		}
		received = append(received, hb)
		w.WriteHeader(http.StatusOK)
	}))
	defer hbServer.Close()

	rpcServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode rpc request: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0xabc"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`false`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`[{},{}]`), ID: 1})
		default:
			t.Errorf("unexpected RPC method %q", req.Method)
		}
	}))
	defer rpcServer.Close()

	collector := newFakeCollector(baseFake())
	xdc := newXDCClient(rpcServer.URL)
	failures := 0
	notified := false
	post := func(p []byte) error { return postHeartbeat(hbServer.URL, "", p) }

	sendHeartbeat(collector, xdc, &failures, &notified, "", "", nil, nil, nil, nil, nil, nil, post, "node-1", nil)

	if len(received) != 1 {
		t.Fatalf("received %d heartbeats, want 1", len(received))
	}
	hb := received[0]
	if hb.BlockHeight != 0xabc {
		t.Errorf("BlockHeight = %d, want %d", hb.BlockHeight, 0xabc)
	}
	if hb.PeerCount != 2 {
		t.Errorf("PeerCount = %d, want 2", hb.PeerCount)
	}
	if hb.Syncing {
		t.Error("Syncing should be false")
	}
	if failures != 0 {
		t.Errorf("rpcFailures = %d, want 0", failures)
	}
}

// TestSendHeartbeatPeerDetailsCadence pins #837's cadence: peer detail rides
// along only on every 5th heartbeat (heartbeatCount%5==0), not every one —
// the full peer list is far heavier than the rest of the payload. A nil
// heartbeatCount (as every other test in this file passes) means "always
// send", which TestSendHeartbeatIncludesXDCHealth implicitly relies on.
func TestSendHeartbeatPeerDetailsCadence(t *testing.T) {
	var received []Heartbeat
	hbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var hb Heartbeat
		if err := json.NewDecoder(r.Body).Decode(&hb); err != nil {
			t.Errorf("decode heartbeat: %v", err)
		}
		received = append(received, hb)
		w.WriteHeader(http.StatusOK)
	}))
	defer hbServer.Close()

	rpcServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0x1"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`false`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`[{"name":"geth/v1.0","network":{"remoteAddress":"1.2.3.4:30303"}}]`), ID: 1})
		}
	}))
	defer rpcServer.Close()

	collector := newFakeCollector(baseFake())
	xdc := newXDCClient(rpcServer.URL)
	failures := 0
	notified := false
	heartbeatCount := 0
	post := func(p []byte) error { return postHeartbeat(hbServer.URL, "", p) }

	for i := 0; i < 5; i++ {
		sendHeartbeat(collector, xdc, &failures, &notified, "", "", nil, nil, nil, nil, nil, nil, post, "node-1", &heartbeatCount)
	}

	if len(received) != 5 {
		t.Fatalf("received %d heartbeats, want 5", len(received))
	}
	for i, hb := range received[:4] {
		if hb.PeerDetails != nil {
			t.Errorf("heartbeat %d: PeerDetails = %+v, want nil (not a peer-detail tick)", i+1, hb.PeerDetails)
		}
	}
	fifth := received[4]
	if fifth.PeerDetails == nil {
		t.Fatal("heartbeat 5: PeerDetails = nil, want populated (5th tick)")
	}
	if len(fifth.PeerDetails.Peers) != 1 || fifth.PeerDetails.Peers[0].IP != "1.2.3.4" {
		t.Errorf("heartbeat 5: PeerDetails.Peers = %+v, want one peer at 1.2.3.4", fifth.PeerDetails.Peers)
	}
	if fifth.PeerDetails.Diversity.Geth != 1 {
		t.Errorf("heartbeat 5: Diversity.Geth = %d, want 1", fifth.PeerDetails.Diversity.Geth)
	}
}

func TestMarkReplayAddsFlagAndKeepsBody(t *testing.T) {
	var got []byte
	err := markReplay(func(b []byte) error { got = b; return nil })([]byte(`{"node_id":"n","timestamp":"2026-01-01T00:00:00Z"}`))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if json.Unmarshal(got, &m) != nil || m["replay"] != true || m["node_id"] != "n" {
		t.Fatalf("unexpected body %s", got)
	}
	var raw []byte
	_ = markReplay(func(b []byte) error { raw = b; return nil })([]byte("not json"))
	if string(raw) != "not json" {
		t.Fatalf("non-JSON must pass through, got %s", raw)
	}
}
