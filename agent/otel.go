package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Opt-in OpenTelemetry trace export (#1134). Dependency-free: a heartbeat
// span is POSTed as OTLP/HTTP JSON to <endpoint>/v1/traces in a goroutine, and
// every heartbeat carries a W3C traceparent so the dashboard continues the
// trace. With no endpoint configured (the default) otelTracer is nil and
// nothing is generated, sent or spawned.

var otelTracer *otlpTracer

type otlpTracer struct {
	url     string
	service string
	client  *http.Client
}

// newOTLPTracer returns nil when endpoint is empty or not http(s).
func newOTLPTracer(endpoint, service string) *otlpTracer {
	endpoint = strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if !strings.HasPrefix(endpoint, "http://") && !strings.HasPrefix(endpoint, "https://") {
		return nil
	}
	return &otlpTracer{url: endpoint + "/v1/traces", service: service, client: &http.Client{Timeout: 5 * time.Second}}
}

type otlpSpan struct {
	t        *otlpTracer
	name     string
	traceID  string
	spanID   string
	start    time.Time
	attrs    map[string]string
	errMsg   string
	finished bool
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// startSpan returns nil when tracing is off; every method is nil-safe.
func (t *otlpTracer) startSpan(name string) *otlpSpan {
	if t == nil {
		return nil
	}
	return &otlpSpan{t: t, name: name, traceID: randHex(16), spanID: randHex(8), start: time.Now(), attrs: map[string]string{}}
}

func (s *otlpSpan) traceparent() string {
	if s == nil {
		return ""
	}
	return "00-" + s.traceID + "-" + s.spanID + "-01"
}

func (s *otlpSpan) setAttr(k, v string) {
	if s != nil {
		s.attrs[k] = v
	}
}

func (s *otlpSpan) setError(msg string) {
	if s != nil {
		s.errMsg = msg
	}
}

func (s *otlpSpan) payload() []byte {
	attrs := []map[string]any{}
	for k, v := range s.attrs {
		attrs = append(attrs, map[string]any{"key": k, "value": map[string]string{"stringValue": v}})
	}
	status := map[string]any{"code": 1}
	if s.errMsg != "" {
		status = map[string]any{"code": 2, "message": s.errMsg}
	}
	doc := map[string]any{"resourceSpans": []any{map[string]any{
		"resource": map[string]any{"attributes": []any{map[string]any{"key": "service.name", "value": map[string]string{"stringValue": s.t.service}}}},
		"scopeSpans": []any{map[string]any{
			"scope": map[string]string{"name": "skynet-agent"},
			"spans": []any{map[string]any{
				"traceId": s.traceID, "spanId": s.spanID, "name": s.name, "kind": 3,
				"startTimeUnixNano": strconv.FormatInt(s.start.UnixNano(), 10),
				"endTimeUnixNano":   strconv.FormatInt(time.Now().UnixNano(), 10),
				"attributes":        attrs,
				"status":            status,
			}},
		}},
	}}}
	b, _ := json.Marshal(doc)
	return b
}

// end exports the span in the background; failures are dropped silently.
func (s *otlpSpan) end() {
	if s == nil || s.finished {
		return
	}
	s.finished = true
	body := s.payload()
	go func() {
		resp, err := s.t.client.Post(s.t.url, "application/json", bytes.NewReader(body))
		if err == nil {
			resp.Body.Close()
		}
	}()
}
