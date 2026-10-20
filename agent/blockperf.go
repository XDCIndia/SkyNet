// blockperf.go parses per-block import lines from client logs (#1174) into
// execution-time and Mgas/s samples, sent as the optional heartbeat field
// "block_perf". Parsers are per client; an unrecognised line yields nothing.
// Sampling keeps at most one sample per N blocks (--blockperf-every).
package main

import (
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultBlockPerfEvery = 100
	maxBlockPerfSamples   = 20 // per heartbeat; oldest dropped
)

// BlockPerfSample is one sampled block-import measurement.
type BlockPerfSample struct {
	Client      string  `json:"client"` // geth (incl. XDPoSChain) | erigon | reth
	BlockNumber int64   `json:"block_number,omitempty"`
	ExecMs      float64 `json:"exec_ms,omitempty"`
	MgasPerSec  float64 `json:"mgas_per_sec,omitempty"`
	TS          string  `json:"ts"`
}

var kvRe = regexp.MustCompile(`([A-Za-z][\w/.]*)=("[^"]*"|\S+)`)

func parseKV(line string) map[string]string {
	out := map[string]string{}
	for _, m := range kvRe.FindAllStringSubmatch(line, -1) {
		out[m[1]] = strings.Trim(m[2], `"`)
	}
	return out
}

func kvFloat(kv map[string]string, key string) (float64, bool) {
	v, ok := kv[key]
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(v, 64)
	return f, err == nil && f >= 0
}

func kvDurationMs(kv map[string]string, key string) (float64, bool) {
	v, ok := kv[key]
	if !ok {
		return 0, false
	}
	d, err := time.ParseDuration(v)
	return float64(d) / float64(time.Millisecond), err == nil && d >= 0
}

// parseBlockPerfLine returns the sample and the number of blocks the line
// covers, or ok=false for an unknown format.
//
//	geth/XDPoSChain: "Imported new chain segment blocks=1 txs=5 mgas=0.1 elapsed=3.2ms mgasps=32.8 number=123"
//	reth:            "Block added to canonical chain number=123 ... gas_throughput=32.8 Mgas/second elapsed=3.2ms"
//	erigon:          "Executed blocks number=123 blk/s=... Mgas/s=32.8"
func parseBlockPerfLine(line string) (s BlockPerfSample, blocks int, ok bool) {
	blocks = 1
	var kv map[string]string
	switch {
	case strings.Contains(line, "Imported new chain segment"):
		s.Client = "geth"
		kv = parseKV(line)
		s.MgasPerSec, _ = kvFloat(kv, "mgasps")
		s.ExecMs, _ = kvDurationMs(kv, "elapsed")
		if b, ok := kvFloat(kv, "blocks"); ok && b >= 1 {
			blocks = int(b)
		}
	case strings.Contains(line, "Block added to canonical chain"):
		s.Client = "reth"
		kv = parseKV(line)
		s.MgasPerSec, _ = kvFloat(kv, "gas_throughput")
		s.ExecMs, _ = kvDurationMs(kv, "elapsed")
	case strings.Contains(line, "Executed blocks"):
		s.Client = "erigon"
		kv = parseKV(line)
		s.MgasPerSec, _ = kvFloat(kv, "Mgas/s")
	default:
		return s, 0, false
	}
	if s.MgasPerSec == 0 && s.ExecMs == 0 {
		return s, 0, false
	}
	if n, ok := kvFloat(kv, "number"); ok {
		s.BlockNumber = int64(n)
	}
	return s, blocks, true
}

// BlockPerfSampler thins parsed samples to one per N blocks and buffers them
// until the next heartbeat drains them.
type BlockPerfSampler struct {
	every int

	mu      sync.Mutex
	counted int
	samples []BlockPerfSample
}

// NewBlockPerfSampler returns nil (disabled) when every <= 0.
func NewBlockPerfSampler(every int) *BlockPerfSampler {
	if every <= 0 {
		return nil
	}
	return &BlockPerfSampler{every: every}
}

// Observe feeds one log line. Safe on a nil receiver.
func (b *BlockPerfSampler) Observe(line string, now time.Time) {
	if b == nil {
		return
	}
	s, blocks, ok := parseBlockPerfLine(line)
	if !ok {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.counted += blocks
	if b.counted < b.every {
		return
	}
	b.counted = 0
	s.TS = now.UTC().Format(time.RFC3339)
	b.samples = append(b.samples, s)
	if len(b.samples) > maxBlockPerfSamples {
		b.samples = b.samples[len(b.samples)-maxBlockPerfSamples:]
	}
}

// Drain returns and clears buffered samples (nil when none). Safe on nil.
func (b *BlockPerfSampler) Drain() []BlockPerfSample {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.samples
	b.samples = nil
	return out
}
