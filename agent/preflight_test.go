package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPreflightOK(t *testing.T) {
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"0x10"}`))
	}))
	defer rpc.Close()
	dash := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer k" {
			t.Errorf("unexpected probe %s %q", r.Method, r.Header.Get("Authorization"))
		}
	}))
	defer dash.Close()
	f := runPreflight(preflightConfig{Endpoint: dash.URL, APIKey: "k", XDCRPCURL: rpc.URL, SpoolDir: t.TempDir(), Interval: time.Second})
	if len(f) != 0 {
		t.Fatalf("failures: %v", f)
	}
}

func TestPreflightFailures(t *testing.T) {
	dash := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) }))
	defer dash.Close()
	file := filepath.Join(t.TempDir(), "f")
	os.WriteFile(file, nil, 0o600)
	bad := filepath.Join(t.TempDir(), "b.yaml")
	os.WriteFile(bad, []byte("::: not yaml ["), 0o600)
	f := runPreflight(preflightConfig{
		Endpoint: dash.URL, APIKey: "k", XDCRPCURL: "http://127.0.0.1:1/", SpoolDir: filepath.Join(file, "sub"),
		ConfigBaseline: bad, MetricsAddr: "bogus:port:x", Interval: 0,
	})
	joined := strings.Join(f, "\n")
	for _, want := range []string{"--interval", "--metrics-addr", "spool dir", "config baseline", "--node-config-file", "node RPC", "rejected the API key"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing failure %q in:\n%s", want, joined)
		}
	}
	if f := runPreflight(preflightConfig{Endpoint: "ftp://x", XDCRPCURL: "off", Interval: time.Second}); len(f) != 1 {
		t.Errorf("bad endpoint: %v", f)
	}
}
