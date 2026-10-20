package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func get(t *testing.T, h http.Handler, path string) (int, string) {
	t.Helper()
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", path, nil))
	return rr.Code, rr.Body.String()
}

func TestMetricsAndHealthz(t *testing.T) {
	s := newAgentStats()
	s.setInterval(time.Second)
	s.observe(Heartbeat{CPUPct: 12.5, PeerCount: 7, CustomChecks: []CustomCheck{{Name: "c", Metrics: map[string]float64{"m": 1}}}}, nil)
	s.pushResult(errors.New("x"), nil)
	s.pushResult(nil, nil)
	code, body := get(t, s.handler(), "/metrics")
	if code != 200 {
		t.Fatalf("code %d", code)
	}
	for _, want := range []string{"skynet_agent_info{version=", "skynet_agent_spool_depth 0", "skynet_agent_push_failures_total 1",
		"skynet_agent_last_push_timestamp_seconds", "skynet_agent_cpu_percent 12.5", "skynet_agent_peer_count 7",
		`skynet_agent_check_metric{check="c",name="m"} 1`} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q in:\n%s", want, body)
		}
	}
	if code, _ := get(t, s.handler(), "/healthz"); code != 200 {
		t.Errorf("healthz fresh = %d", code)
	}
	s.mu.Lock()
	s.lastPush = time.Now().Add(-4 * time.Second)
	s.mu.Unlock()
	if code, _ := get(t, s.handler(), "/healthz"); code != 503 {
		t.Errorf("healthz stale = %d, want 503", code)
	}
}

func TestNormalizeMetricsAddr(t *testing.T) {
	for in, want := range map[string]string{"": "", "9100": "127.0.0.1:9100", ":9100": "127.0.0.1:9100", "0.0.0.0:9100": "0.0.0.0:9100"} {
		if got := normalizeMetricsAddr(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}
