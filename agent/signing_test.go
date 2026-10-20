package main

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// Vector produced by the server's signIngestRequest (dashboard/lib/ingest/request-guard.ts):
// signIngestRequest('s3cret','POST','/api/v1/nodes/heartbeat','1700000000', Buffer.from('{"a":1}'))
const serverVector = "f98239099df9649832312721f229a8b7af7d3573f1e2dfe68a631b0b2fc15ba7"

func TestSignRequestMatchesServerScheme(t *testing.T) {
	got := signRequestMAC("s3cret", "post", "/api/v1/nodes/heartbeat", "1700000000", []byte(`{"a":1}`))
	if got != serverVector {
		t.Fatalf("signature %s != server vector %s", got, serverVector)
	}
}

func TestSignRequestHeadersOptIn(t *testing.T) {
	req, _ := http.NewRequest(http.MethodPost, "http://x/api/v1/nodes/heartbeat?q=1", strings.NewReader("{}"))
	signingSecret = ""
	signRequest(req, []byte("{}"), time.Unix(1700000000, 0))
	if req.Header.Get("X-Skynet-Signature") != "" {
		t.Fatal("must not sign without a secret")
	}
	signingSecret = "s3cret"
	defer func() { signingSecret = "" }()
	signRequest(req, []byte("{}"), time.Unix(1700000000, 0))
	if req.Header.Get("X-Skynet-Timestamp") != "1700000000" {
		t.Fatalf("timestamp %q", req.Header.Get("X-Skynet-Timestamp"))
	}
	// query string is excluded from the signed path
	want := signRequestMAC("s3cret", "POST", "/api/v1/nodes/heartbeat", "1700000000", []byte("{}"))
	if req.Header.Get("X-Skynet-Signature") != want {
		t.Fatal("signature mismatch")
	}
}
