package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

type stubIPResolver struct {
	ip  string
	err error
}

func (s stubIPResolver) PublicIP() (string, error) { return s.ip, s.err }

func TestFingerprintFormat(t *testing.T) {
	old := machineIDFunc
	machineIDFunc = func() (string, error) { return "machine-42", nil }
	defer func() { machineIDFunc = old }()

	got := fingerprint("", "203.0.113.5", "XDC", "mainnet")
	want := "machine-42@203.0.113.5:XDC:mainnet"
	if got != want {
		t.Errorf("fingerprint() = %q, want %q", got, want)
	}
}

func TestFingerprintUsesCoinbaseWhenProvided(t *testing.T) {
	got := fingerprint("0xabc123", "203.0.113.5", "XDC", "apothem")
	want := "0xabc123@203.0.113.5:XDC:apothem"
	if got != want {
		t.Errorf("fingerprint() = %q, want %q", got, want)
	}
}

func TestDeriveIdentifyURL(t *testing.T) {
	cases := []struct {
		endpoint string
		want     string
	}{
		{
			"http://localhost:3000/api/v1/nodes/heartbeat",
			"http://localhost:3000/api/v1/nodes/identify",
		},
		{
			"https://dashboard.example.com/api/v1/nodes/heartbeat",
			"https://dashboard.example.com/api/v1/nodes/identify",
		},
	}
	for _, c := range cases {
		got := deriveIdentifyURL(c.endpoint)
		if got != c.want {
			t.Errorf("deriveIdentifyURL(%q) = %q, want %q", c.endpoint, got, c.want)
		}
	}
}

func TestRegisterNodeSuccess(t *testing.T) {
	var gotBody IdentifyRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("method = %q, want POST", r.Method)
		}
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Errorf("decode body: %v", err)
		}
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(IdentifyResponse{
			Success: true,
			Data: struct {
				NodeID string `json:"nodeId"`
				Name   string `json:"name"`
				APIKey string `json:"apiKey"`
				IsNew  bool   `json:"isNew"`
			}{
				NodeID: "550e8400-e29b-41d4-a716-446655440000",
				Name:   "xdc-node-1",
				APIKey: "xdc_newkey",
				IsNew:  true,
			},
		})
	}))
	defer server.Close()

	req := IdentifyRequest{Fingerprint: "0xabc@203.0.113.1:XDC:mainnet"}
	state, err := registerNode(server.URL, req)
	if err != nil {
		t.Fatalf("registerNode: %v", err)
	}
	if state.NodeID != "550e8400-e29b-41d4-a716-446655440000" {
		t.Errorf("NodeID = %q", state.NodeID)
	}
	if state.APIKey != "xdc_newkey" {
		t.Errorf("APIKey = %q", state.APIKey)
	}
	if gotBody.Fingerprint != req.Fingerprint {
		t.Errorf("server got fingerprint %q", gotBody.Fingerprint)
	}
}

func TestRegisterNodeFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]any{"success": false})
	}))
	defer server.Close()

	_, err := registerNode(server.URL, IdentifyRequest{Fingerprint: "x"})
	if err == nil {
		t.Fatal("expected error for 403 response")
	}
}
