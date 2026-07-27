// highres.go implements the high-resolution sampling tier (#667).
//
// In the default "standard" tier the agent samples host metrics once per
// heartbeat, so short CPU/IO spikes between heartbeats are invisible. In the
// "high" tier a background sampler collects HostMetrics at a sub-heartbeat
// interval (default 1s) and each heartbeat carries a high_res report with
// per-metric avg/max over the window since the previous heartbeat. The raw
// samples stay on the host; only the aggregates are shipped.
package main

import (
	"sync"
	"time"
)

// Sampling tiers for --sampling-tier / XDCNET_SAMPLING_TIER.
const (
	SamplingTierStandard = "standard"
	SamplingTierHigh     = "high"
)

const (
	defaultHighResInterval = time.Second
	// maxHighResSamples caps the buffered window so a stalled heartbeat loop
	// cannot grow memory without bound (1h at the default 1s interval).
	maxHighResSamples = 3600
)

// MetricStats summarizes one metric over a high-resolution window. Only
// avg/max are shipped — max catches the spikes the standard tier misses,
// avg keeps the value comparable to the per-heartbeat sample.
type MetricStats struct {
	Avg float64 `json:"avg"`
	Max float64 `json:"max"`
}

// HighResReport is attached to the heartbeat as "high_res" when the agent
// runs in the high sampling tier.
type HighResReport struct {
	Tier          string      `json:"tier"`
	IntervalMs    int64       `json:"interval_ms"`
	WindowSeconds float64     `json:"window_seconds"`
	Samples       int         `json:"samples"`
	CPUPct        MetricStats `json:"cpu_pct"`
	MemPct        MetricStats `json:"mem_pct"`
	DiskPct       MetricStats `json:"disk_pct"`
	DiskReadBps   MetricStats `json:"disk_read_bps"`
	DiskWriteBps  MetricStats `json:"disk_write_bps"`
	DiskIOPS      MetricStats `json:"disk_iops"`
	NetRxBps      MetricStats `json:"net_rx_bps"`
	NetTxBps      MetricStats `json:"net_tx_bps"`
}

// HighResSampler collects host metrics on its own ticker and aggregates them
// into per-heartbeat windows. Safe for concurrent use: Run samples in the
// background while Report drains from the heartbeat goroutine.
type HighResSampler struct {
	collector *Collector
	interval  time.Duration

	mu          sync.Mutex
	samples     []HostMetrics
	windowStart time.Time
}

// NewHighResSampler returns a sampler collecting from c every interval
// (default defaultHighResInterval when interval <= 0).
func NewHighResSampler(c *Collector, interval time.Duration) *HighResSampler {
	if interval <= 0 {
		interval = defaultHighResInterval
	}
	return &HighResSampler{collector: c, interval: interval}
}

// Run samples until stop is closed. Intended to run in its own goroutine.
func (h *HighResSampler) Run(stop <-chan struct{}) {
	ticker := time.NewTicker(h.interval)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case now := <-ticker.C:
			h.add(h.collector.Collect(now), now)
		}
	}
}

// add appends one sample to the current window, starting a new window when
// needed and dropping the oldest samples once the cap is reached.
func (h *HighResSampler) add(m HostMetrics, now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.samples) == 0 {
		h.windowStart = now
	}
	h.samples = append(h.samples, m)
	if len(h.samples) > maxHighResSamples {
		h.samples = h.samples[len(h.samples)-maxHighResSamples:]
		h.windowStart = now
	}
}

// Report aggregates the current window and resets it. now is the report
// timestamp (injectable for tests). Returns nil when no samples were
// collected since the previous report — the heartbeat then omits the field.
func (h *HighResSampler) Report(now time.Time) *HighResReport {
	h.mu.Lock()
	samples := h.samples
	windowStart := h.windowStart
	h.samples = nil
	h.mu.Unlock()

	if len(samples) == 0 {
		return nil
	}
	window := now.Sub(windowStart).Seconds()
	if window < 0 {
		window = 0
	}
	return &HighResReport{
		Tier:          SamplingTierHigh,
		IntervalMs:    h.interval.Milliseconds(),
		WindowSeconds: window,
		Samples:       len(samples),
		CPUPct:        metricStats(samples, func(m HostMetrics) float64 { return m.CPUPct }),
		MemPct:        metricStats(samples, func(m HostMetrics) float64 { return m.MemPct }),
		DiskPct:       metricStats(samples, func(m HostMetrics) float64 { return m.DiskPct }),
		DiskReadBps:   metricStats(samples, func(m HostMetrics) float64 { return m.DiskReadBps }),
		DiskWriteBps:  metricStats(samples, func(m HostMetrics) float64 { return m.DiskWriteBps }),
		DiskIOPS:      metricStats(samples, func(m HostMetrics) float64 { return m.DiskIOPS }),
		NetRxBps:      metricStats(samples, func(m HostMetrics) float64 { return m.NetRxBps }),
		NetTxBps:      metricStats(samples, func(m HostMetrics) float64 { return m.NetTxBps }),
	}
}

// metricStats computes avg/max over the window for one extracted metric.
func metricStats(samples []HostMetrics, get func(HostMetrics) float64) MetricStats {
	var s MetricStats
	for i, m := range samples {
		v := get(m)
		s.Avg += v
		if i == 0 || v > s.Max {
			s.Max = v
		}
	}
	s.Avg /= float64(len(samples))
	return s
}
