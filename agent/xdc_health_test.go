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

func TestXDCHealthParsesPeerDetail(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0x1"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`false`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`[
				{"enode":"enode://aaaa@1.2.3.4:30303","name":"geth/v1.10.26-stable/linux-amd64/go1.19","caps":["eth/66"],"network":{"remoteAddress":"1.2.3.4:30303","inbound":false}},
				{"enode":"enode://bbbb@5.6.7.8:30303","name":"erigon/2.0.0/linux-amd64","caps":["eth/67"],"network":{"remoteAddress":"5.6.7.8:30303","inbound":true}},
				{"enode":"enode://cccc@9.9.9.9:30303","name":"some-other-client/9.9","network":{"remoteAddress":"9.9.9.9:30303","inbound":false}}
			]`), ID: 1})
		}
	}))
	defer server.Close()

	c := newXDCClient(server.URL)
	h, err := c.Health(context.Background())
	if err != nil {
		t.Fatalf("Health: %v", err)
	}
	if len(h.Peers) != 3 {
		t.Fatalf("len(Peers) = %d, want 3", len(h.Peers))
	}
	if h.Peers[0].IP != "1.2.3.4" || h.Peers[0].Client != "geth" || h.Peers[0].Direction != "outbound" {
		t.Errorf("Peers[0] = %+v, want ip=1.2.3.4 client=geth direction=outbound", h.Peers[0])
	}
	if h.Peers[0].Enode != "enode://aaaa@1.2.3.4:30303" {
		t.Errorf("Peers[0].Enode = %q, want enode://aaaa@1.2.3.4:30303", h.Peers[0].Enode)
	}
	if h.Peers[1].IP != "5.6.7.8" || h.Peers[1].Client != "erigon" || h.Peers[1].Direction != "inbound" {
		t.Errorf("Peers[1] = %+v, want ip=5.6.7.8 client=erigon direction=inbound", h.Peers[1])
	}
	if h.Peers[2].Client != "unknown" {
		t.Errorf("Peers[2].Client = %q, want unknown", h.Peers[2].Client)
	}

	div := PeerDiversityOf(h.Peers)
	if div.Geth != 1 || div.Erigon != 1 || div.Unknown != 1 {
		t.Errorf("PeerDiversityOf = %+v, want geth=1 erigon=1 unknown=1", div)
	}
}

// TestXDCHealthSurvivesAdminPeersDisabled ensures a node with the admin API
// disabled (common on production RPC endpoints, which expose only eth/net
// over HTTP) still reports block height / syncing / peer count — only the
// per-peer detail is skipped. Before this fix, an admin_peers error aborted
// the whole Health() call and every heartbeat cycle silently lost its block
// height too.
func TestXDCHealthSurvivesAdminPeersDisabled(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req rpcRequest
		json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "eth_blockNumber":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`"0x2a"`), ID: 1})
		case "eth_syncing":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Result: json.RawMessage(`false`), ID: 1})
		case "admin_peers":
			json.NewEncoder(w).Encode(rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32601, Message: "the method admin_peers does not exist/is not available"}, ID: 1})
		}
	}))
	defer server.Close()

	c := newXDCClient(server.URL)
	h, err := c.Health(context.Background())
	if err != nil {
		t.Fatalf("Health should not fail when admin_peers is unavailable: %v", err)
	}
	if !h.Reachable {
		t.Error("expected Reachable=true even when admin_peers fails")
	}
	if h.BlockHeight != 0x2a {
		t.Errorf("BlockHeight = %d, want %d", h.BlockHeight, 0x2a)
	}
	if h.PeerCount != 0 {
		t.Errorf("PeerCount = %d, want 0 (admin_peers unavailable)", h.PeerCount)
	}
	if h.Peers != nil {
		t.Errorf("Peers = %+v, want nil", h.Peers)
	}
}

func TestPeerIP(t *testing.T) {
	cases := []struct{ in, want string }{
		{"1.2.3.4:30303", "1.2.3.4"},
		{"[::1]:30303", "::1"},
		{"", ""},
	}
	for _, c := range cases {
		if got := peerIP(c.in); got != c.want {
			t.Errorf("peerIP(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestPeerClientType(t *testing.T) {
	cases := []struct{ name, want string }{
		{"geth/v1.10.26-stable-abc/linux-amd64/go1.19", "geth"},
		{"erigon/2.0.0", "erigon"},
		{"Nethermind/v1.14.0", "nethermind"},
		{"reth/v0.1.0", "reth"},
		{"XDC/v2.1.0", "geth"},
		{"besu/23.10", "unknown"},
		{"", "unknown"},
	}
	for _, c := range cases {
		if got := peerClientType(c.name); got != c.want {
			t.Errorf("peerClientType(%q) = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestParseAdminPeersSkipsMalformedEntries(t *testing.T) {
	raw := []json.RawMessage{
		json.RawMessage(`{"name":"geth/v1.0","network":{"remoteAddress":"1.1.1.1:30303"}}`),
		json.RawMessage(`not-json`),
	}
	peers := parseAdminPeers(raw)
	if len(peers) != 1 {
		t.Fatalf("len(peers) = %d, want 1 (malformed entry skipped)", len(peers))
	}
	if peers[0].IP != "1.1.1.1" {
		t.Errorf("peers[0].IP = %q, want 1.1.1.1", peers[0].IP)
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
