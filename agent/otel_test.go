package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestOTLPTracerDisabledByDefault(t *testing.T) {
	if newOTLPTracer("", "x") != nil || newOTLPTracer("ftp://x", "x") != nil {
		t.Fatal("tracer must be nil without an http(s) endpoint")
	}
	var tr *otlpTracer
	s := tr.startSpan("n")
	s.setAttr("a", "b")
	s.end()
	if s.traceparent() != "" {
		t.Fatal("nil span must not produce a traceparent")
	}
}

func TestPostHeartbeatSendsTraceparentAndExports(t *testing.T) {
	got := make(chan string, 1)
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/v1/traces" {
			t.Errorf("path = %s", r.URL.Path)
		}
		got <- string(b)
	}))
	defer collector.Close()
	var tp string
	hb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tp = r.Header.Get("traceparent")
	}))
	defer hb.Close()

	otelTracer = newOTLPTracer(collector.URL+"/", "agent-test")
	defer func() { otelTracer = nil }()
	if err := postHeartbeat(hb.URL, "", []byte("{}")); err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^00-[0-9a-f]{32}-[0-9a-f]{16}-01$`).MatchString(tp) {
		t.Fatalf("bad traceparent %q", tp)
	}
	select {
	case body := <-got:
		if !strings.Contains(body, strings.Split(tp, "-")[1]) || !strings.Contains(body, "agent-test") {
			t.Fatalf("span missing trace id/service: %s", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("span not exported")
	}
}
