package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestXDCHealthSuccess(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode request: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0x1234"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`false`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`[{"id":"a"},{"id":"b"}]`), ID: 1})
		default:
			t.Errorf("unexpected method %q", req.Method)
		}
	}))
	defer server.Close()

	c := newXDCClient(server.URL)
	h, err := c.Health(context.Background())
	if err != nil {
		t.Fatalf("Health: %v", err)
	}
	if !h.Reachable {
		t.Error("expected Reachable=true")
	}
	if h.BlockHeight != 0x1234 {
		t.Errorf("BlockHeight = %d, want %d", h.BlockHeight, 0x1234)
	}
	if h.Syncing {
		t.Error("expected Syncing=false")
	}
	if h.PeerCount != 2 {
		t.Errorf("PeerCount = %d, want 2", h.PeerCount)
	}
	if h.RPCLatencyMs < 0 {
		t.Error("RPCLatencyMs must not be negative")
	}
}

func TestXDCHealthSyncProgress(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0x64"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`{"startingBlock":"0x0","currentBlock":"0x32","highestBlock":"0x64"}`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`[]`), ID: 1})
		}
	}))
	defer server.Close()

	c := newXDCClient(server.URL)
	h, err := c.Health(context.Background())
	if err != nil {
		t.Fatalf("Health: %v", err)
	}
	if !h.Syncing {
		t.Error("expected Syncing=true")
	}
	if h.SyncProgress < 49.9 || h.SyncProgress > 50.1 {
		t.Errorf("SyncProgress = %f, want ~50", h.SyncProgress)
	}
}

func TestXDCHealthUnreachable(t *testing.T) {
	// Nothing is listening on this port.
	c := newXDCClient("http://127.0.0.1:1/")
	_, err := c.Health(context.Background())
	if err == nil {
		t.Fatal("expected error for unreachable RPC")
	}
}

func TestParseHexInt(t *testing.T) {
	cases := []struct {
		in   string
		want int64
	}{
		{"0x10", 16},
		{"10", 16},
		{"0x0", 0},
		{"", 0},
	}
	for _, c := range cases {
		got := parseHexInt(c.in)
		if got != c.want {
			t.Errorf("parseHexInt(%q) = %d, want %d", c.in, got, c.want)
		}
	}
}
