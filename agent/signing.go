package main

// Opt-in HMAC request signing (#1152). Must match the server verifier in
// dashboard/lib/ingest/request-guard.ts exactly:
//
//	sig = hex(HMAC-SHA256(secret, METHOD "\n" path "\n" ts "\n" sha256hex(body)))
//
// sent as X-Skynet-Timestamp (unix seconds) and X-Skynet-Signature. The path
// is the URL path only (no query). Signing is off unless XDCNET_SIGNING_SECRET
// (or --signing-secret) is set; unsigned requests are unchanged.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// signingSecret is set once at startup; empty disables signing.
var signingSecret string

func signRequestMAC(secret, method, path, ts string, body []byte) string {
	bodyHash := sha256.Sum256(body)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.ToUpper(method) + "\n" + path + "\n" + ts + "\n" + hex.EncodeToString(bodyHash[:])))
	return hex.EncodeToString(mac.Sum(nil))
}

// signRequest adds the signature headers to req when a secret is configured.
// It is called per attempt, so spooled replays always carry a fresh timestamp.
func signRequest(req *http.Request, body []byte, now time.Time) {
	if signingSecret == "" {
		return
	}
	ts := strconv.FormatInt(now.Unix(), 10)
	req.Header.Set("X-Skynet-Timestamp", ts)
	req.Header.Set("X-Skynet-Signature", signRequestMAC(signingSecret, req.Method, req.URL.EscapedPath(), ts, body))
}
