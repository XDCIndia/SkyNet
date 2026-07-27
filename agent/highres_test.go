package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestHighResReportEmptyWindowIsNil(t *testing.T) {
	h := NewHighResSampler(NewCollector(), time.Second)
	if r := h.Report(time.Now()); r != nil {
		t.Errorf("empty window must report nil, got %+v", r)
	}
}

func TestHighResReportAggregatesAndDrains(t *testing.T) {
	h := NewHighResSampler(NewCollector(), 100*time.Millisecond)

	start := time.Now()
	h.add(HostMetrics{CPUPct: 10, MemPct: 40, DiskIOPS: 5, NetRxBps: 100}, start)
	h.add(HostMetrics{CPUPct: 90, MemPct: 50, DiskIOPS: 15, NetRxBps: 300}, start.Add(100*time.Millisecond))
	h.add(HostMetrics{CPUPct: 20, MemPct: 60, DiskIOPS: 10, NetRxBps: 200}, start.Add(200*time.Millisecond))

	r := h.Report(start.Add(30 * time.Second))
	if r == nil {
		t.Fatal("report must not be nil with samples buffered")
	}
	if r.Tier != SamplingTierHigh {
		t.Errorf("tier = %q, want %q", r.Tier, SamplingTierHigh)
	}
	if r.IntervalMs != 100 {
		t.Errorf("interval_ms = %d, want 100", r.IntervalMs)
	}
	if r.Samples != 3 {
		t.Errorf("samples = %d, want 3", r.Samples)
	}
	if r.WindowSeconds != 30 {
		t.Errorf("window_seconds = %v, want 30", r.WindowSeconds)
	}
	if r.CPUPct.Avg != 40 || r.CPUPct.Max != 90 {
		t.Errorf("cpu stats = %+v, want avg=40 max=90", r.CPUPct)
	}
	if r.MemPct.Avg != 50 || r.MemPct.Max != 60 {
		t.Errorf("mem stats = %+v, want avg=50 max=60", r.MemPct)
	}
	if r.DiskIOPS.Avg != 10 || r.DiskIOPS.Max != 15 {
		t.Errorf("iops stats = %+v, want avg=10 max=15", r.DiskIOPS)
	}
	if r.NetRxBps.Avg != 200 || r.NetRxBps.Max != 300 {
		t.Errorf("rx stats = %+v, want avg=200 max=300", r.NetRxBps)
	}

	// The window drains on report: the next one is empty again.
	if r2 := h.Report(start.Add(31 * time.Second)); r2 != nil {
		t.Errorf("window must drain after Report, got %+v", r2)
	}
}

func TestHighResSampleCap(t *testing.T) {
	h := NewHighResSampler(NewCollector(), time.Second)
	now := time.Now()
	for i := 0; i < maxHighResSamples+100; i++ {
		h.add(HostMetrics{CPUPct: float64(i)}, now)
	}
	r := h.Report(now.Add(time.Hour))
	if r.Samples != maxHighResSamples {
		t.Errorf("samples = %d, want capped at %d", r.Samples, maxHighResSamples)
	}
	// Oldest samples were dropped: avg of the last maxHighResSamples values.
	wantAvg := float64(100) + float64(maxHighResSamples-1)/2
	if r.CPUPct.Avg != wantAvg {
		t.Errorf("avg = %v, want %v (oldest dropped)", r.CPUPct.Avg, wantAvg)
	}
}

func TestHighResRunCollectsInBackground(t *testing.T) {
	c := newFakeCollector(baseFake())
	h := NewHighResSampler(c, 10*time.Millisecond)

	stop := make(chan struct{})
	defer close(stop)
	go h.Run(stop)

	time.Sleep(100 * time.Millisecond)
	r := h.Report(time.Now())
	if r == nil || r.Samples < 2 {
		t.Fatalf("background sampler must collect repeatedly, got %+v", r)
	}
	if r.MemPct.Avg != 50.0 {
		t.Errorf("mem avg = %v, want 50 from the fake sampler", r.MemPct.Avg)
	}
}

func TestHighResDefaultInterval(t *testing.T) {
	h := NewHighResSampler(NewCollector(), 0)
	if h.interval != defaultHighResInterval {
		t.Errorf("interval = %v, want default %v", h.interval, defaultHighResInterval)
	}
}

func TestHeartbeatPayloadIncludesHighRes(t *testing.T) {
	hb := newHeartbeat("node-1", HostMetrics{})
	if hb.HighRes != nil {
		t.Fatalf("high_res must default to nil, got %+v", hb.HighRes)
	}

	hb.HighRes = &HighResReport{
		Tier:          SamplingTierHigh,
		IntervalMs:    1000,
		WindowSeconds: 30,
		Samples:       30,
		CPUPct:        MetricStats{Avg: 12.5, Max: 88.1},
	}
	body, err := json.Marshal(hb)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]interface{}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	hr, ok := decoded["high_res"].(map[string]interface{})
	if !ok {
		t.Fatalf("payload missing high_res: %s", body)
	}
	if hr["tier"] != "high" || hr["samples"] != float64(30) {
		t.Errorf("high_res = %v", hr)
	}
	cpu := hr["cpu_pct"].(map[string]interface{})
	if cpu["avg"] != 12.5 || cpu["max"] != 88.1 {
		t.Errorf("high_res.cpu_pct = %v", cpu)
	}

	// Standard tier: the key must be omitted entirely.
	hb.HighRes = nil
	body, _ = json.Marshal(hb)
	if strings.Contains(string(body), "high_res") {
		t.Errorf("high_res must be omitted when nil: %s", body)
	}
}
