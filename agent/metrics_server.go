package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// maxCheckMetricLabels caps skynet_agent_check_metric series so a chatty
// plugin cannot blow up cardinality.
const maxCheckMetricLabels = 100

// agentStats is the process-wide state behind /metrics and /healthz (#1178).
// It is updated from the heartbeat loop and read by the HTTP listener.
var agentStats = newAgentStats()

type agentStatsT struct {
	mu           sync.Mutex
	started      time.Time
	interval     time.Duration
	hb           Heartbeat
	haveHB       bool
	spoolDepth   int
	pushFailures uint64
	lastPush     time.Time
}

func newAgentStats() *agentStatsT { return &agentStatsT{started: time.Now()} }

func (s *agentStatsT) setInterval(d time.Duration) {
	s.mu.Lock()
	s.interval = d
	s.mu.Unlock()
}

func spoolLen(sp *Spool) int {
	if sp == nil {
		return 0
	}
	return sp.Len()
}

// observe records the latest heartbeat (spool may be nil).
func (s *agentStatsT) observe(hb Heartbeat, spool *Spool) {
	n := spoolLen(spool)
	s.mu.Lock()
	s.hb, s.haveHB, s.spoolDepth = hb, true, n
	s.mu.Unlock()
}

func (s *agentStatsT) pushResult(err error, spool *Spool) {
	n := spoolLen(spool)
	s.mu.Lock()
	s.spoolDepth = n
	if err != nil {
		s.pushFailures++
	} else {
		s.lastPush = time.Now()
	}
	s.mu.Unlock()
}

// healthy: last push younger than 3x interval. Before the first push the
// start time is the baseline, so a fresh agent gets a grace period.
func (s *agentStatsT) healthy(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	ref := s.lastPush
	if ref.IsZero() {
		ref = s.started
	}
	return now.Sub(ref) <= 3*s.interval
}

func (s *agentStatsT) render() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	g := func(name, help, typ string, v float64) {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n%s %g\n", name, help, name, typ, name, v)
	}
	fmt.Fprintf(&b, "# HELP skynet_agent_info Agent build information.\n# TYPE skynet_agent_info gauge\nskynet_agent_info{version=%q} 1\n", Version)
	g("skynet_agent_spool_depth", "Heartbeats buffered in the store-and-forward spool.", "gauge", float64(s.spoolDepth))
	g("skynet_agent_push_failures_total", "Failed heartbeat pushes since start.", "counter", float64(s.pushFailures))
	var last float64
	if !s.lastPush.IsZero() {
		last = float64(s.lastPush.Unix())
	}
	g("skynet_agent_last_push_timestamp_seconds", "Unix time of the last successful push (0 = none yet).", "gauge", last)
	if !s.haveHB {
		return b.String()
	}
	g("skynet_agent_cpu_percent", "Host CPU utilisation.", "gauge", s.hb.CPUPct)
	g("skynet_agent_memory_percent", "Host memory utilisation.", "gauge", s.hb.MemPct)
	g("skynet_agent_disk_percent", "Host disk utilisation.", "gauge", s.hb.DiskPct)
	g("skynet_agent_peer_count", "XDC node peer count.", "gauge", float64(s.hb.PeerCount))
	g("skynet_agent_block_height", "XDC node block height.", "gauge", float64(s.hb.BlockHeight))
	type kv struct {
		check, name string
		v           float64
	}
	var ms []kv
	for _, c := range s.hb.CustomChecks {
		for n, v := range c.Metrics {
			ms = append(ms, kv{c.Name, n, v})
		}
	}
	sort.Slice(ms, func(i, j int) bool {
		return ms[i].check+"\x00"+ms[i].name < ms[j].check+"\x00"+ms[j].name
	})
	if len(ms) > maxCheckMetricLabels {
		ms = ms[:maxCheckMetricLabels]
	}
	if len(ms) > 0 {
		b.WriteString("# HELP skynet_agent_check_metric Custom check plugin metric.\n# TYPE skynet_agent_check_metric gauge\n")
		for _, m := range ms {
			fmt.Fprintf(&b, "skynet_agent_check_metric{check=%q,name=%q} %g\n", m.check, m.name, m.v)
		}
	}
	return b.String()
}

func (s *agentStatsT) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		fmt.Fprint(w, s.render())
	})
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		if s.healthy(time.Now()) {
			fmt.Fprintln(w, "ok")
			return
		}
		http.Error(w, "last push older than 3x heartbeat interval", http.StatusServiceUnavailable)
	})
	return mux
}

// normalizeMetricsAddr binds loopback when the operator gives only a port
// ("9100" or ":9100"); an explicit host is kept as given.
func normalizeMetricsAddr(addr string) string {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return ""
	}
	if !strings.Contains(addr, ":") {
		return "127.0.0.1:" + addr
	}
	if strings.HasPrefix(addr, ":") {
		return "127.0.0.1" + addr
	}
	return addr
}

// serveMetrics starts the opt-in listener in the background; it never blocks
// the heartbeat loop. The returned func shuts it down.
func serveMetrics(addr string, interval time.Duration) (func(), error) {
	agentStats.setInterval(interval)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	srv := &http.Server{Handler: agentStats.handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("WARN metrics listener stopped: %v", err)
		}
	}()
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}, nil
}
