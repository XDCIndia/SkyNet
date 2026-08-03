package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"time"
)

// XDCHealth carries blockchain health pulled from the local XDC JSON-RPC.
type XDCHealth struct {
	BlockHeight  int64   `json:"block_height"`
	PeerCount    int     `json:"peer_count"`
	Syncing      bool    `json:"is_syncing"`
	SyncProgress float64 `json:"sync_progress,omitempty"`
	RPCLatencyMs int64   `json:"rpc_latency_ms,omitempty"`
	Reachable    bool    `json:"-"`
	// Peers is the parsed admin_peers detail (#837): ip/client/version/caps/
	// direction per connected peer. Always populated when admin_peers
	// succeeds (parsing peers we already fetched is free); sendHeartbeat
	// decides how often to actually attach it to the outgoing payload.
	Peers []PeerDetail `json:"-"`
}

// PeerDetail is one connected peer, as reported by admin_peers. Field names
// are already the camelCase shape skynet's heartbeat writer
// (app/api/v1/nodes/[id]/heartbeat/route.ts) reads directly off
// body.peerDetails.peers[] — see lib/heartbeat-normalize.ts, which only
// renames the top-level peer_details -> peerDetails key.
type PeerDetail struct {
	// Enode is the peer's full enode:// URI (admin_peers' own "enode"
	// field). skynet.peer_snapshots.peer_enode is NOT NULL with no default
	// (#837), so the dashboard writer needs this on every row.
	Enode         string   `json:"enode,omitempty"`
	IP            string   `json:"ip,omitempty"`
	Client        string   `json:"client,omitempty"`
	ClientVersion string   `json:"clientVersion,omitempty"`
	Caps          []string `json:"caps,omitempty"`
	Direction     string   `json:"direction,omitempty"`
}

// PeerDiversity tallies peers by client family, matching the dashboard's
// skynet.nodes peer_geth/peer_erigon/peer_nm/peer_reth/peer_unknown columns.
type PeerDiversity struct {
	Geth       int `json:"geth,omitempty"`
	Erigon     int `json:"erigon,omitempty"`
	Nethermind int `json:"nethermind,omitempty"`
	Reth       int `json:"reth,omitempty"`
	Unknown    int `json:"unknown,omitempty"`
}

// PeerDetails is the peer_details section of the heartbeat payload (#837).
type PeerDetails struct {
	Peers     []PeerDetail  `json:"peers"`
	Diversity PeerDiversity `json:"diversity"`
}

// adminPeerEntry is the subset of geth/XDC's admin_peers response this agent
// reads. Unrecognised/absent fields are left at zero value rather than
// failing the whole peer — a single malformed entry must never drop the rest
// or, worse, the heartbeat itself.
type adminPeerEntry struct {
	Enode   string   `json:"enode"`
	Name    string   `json:"name"`
	Caps    []string `json:"caps"`
	Network struct {
		RemoteAddress string `json:"remoteAddress"`
		Inbound       bool   `json:"inbound"`
	} `json:"network"`
}

// knownPeerClients maps a lowercased admin_peers `name` prefix (everything
// before the first '/', e.g. "geth" from "geth/v1.10.26-.../linux-amd64/go1.19")
// to the diversity bucket the dashboard tracks. Anything else is "unknown".
var knownPeerClients = map[string]string{
	"geth":       "geth",
	"erigon":     "erigon",
	"nethermind": "nethermind",
	"reth":       "reth",
	"xdc":        "geth", // the XDC client itself is a geth fork
}

// peerClientType derives the short client family from admin_peers' `name`
// field (e.g. "geth/v1.10.26-stable-.../linux-amd64/go1.19" -> "geth").
func peerClientType(name string) string {
	head := name
	if i := strings.Index(name, "/"); i >= 0 {
		head = name[:i]
	}
	if ct, ok := knownPeerClients[strings.ToLower(head)]; ok {
		return ct
	}
	return "unknown"
}

// peerIP strips the port from admin_peers' network.remoteAddress
// ("1.2.3.4:30303" -> "1.2.3.4"; "[::1]:30303" -> "::1").
func peerIP(remoteAddress string) string {
	addr := strings.TrimPrefix(remoteAddress, "[")
	if i := strings.LastIndex(addr, "]:"); i >= 0 {
		return addr[:i]
	}
	if i := strings.LastIndex(addr, ":"); i >= 0 && !strings.Contains(addr, "]") {
		return addr[:i]
	}
	return addr
}

// parseAdminPeers converts raw admin_peers entries into the peer_details
// shape the dashboard writer expects. Never returns an error: a peer that
// fails to unmarshal is skipped (best-effort, matching the rest of this
// agent's fail-quiet contract) rather than dropping the whole heartbeat.
func parseAdminPeers(raw []json.RawMessage) []PeerDetail {
	peers := make([]PeerDetail, 0, len(raw))
	for _, r := range raw {
		var p adminPeerEntry
		if err := json.Unmarshal(r, &p); err != nil {
			continue
		}
		direction := "outbound"
		if p.Network.Inbound {
			direction = "inbound"
		}
		peers = append(peers, PeerDetail{
			Enode:         p.Enode,
			IP:            peerIP(p.Network.RemoteAddress),
			Client:        peerClientType(p.Name),
			ClientVersion: p.Name,
			Caps:          p.Caps,
			Direction:     direction,
		})
	}
	return peers
}

// PeerDiversityOf tallies a peer list into the diversity bucket counts.
func PeerDiversityOf(peers []PeerDetail) PeerDiversity {
	var d PeerDiversity
	for _, p := range peers {
		switch p.Client {
		case "geth":
			d.Geth++
		case "erigon":
			d.Erigon++
		case "nethermind":
			d.Nethermind++
		case "reth":
			d.Reth++
		default:
			d.Unknown++
		}
	}
	return d
}

// xdcClient queries the XDC node's JSON-RPC.
type xdcClient struct {
	rpcURL string
	client *http.Client
}

func newXDCClient(rpcURL string) *xdcClient {
	if rpcURL == "" {
		rpcURL = "http://127.0.0.1:38545/"
	}
	return &xdcClient{
		rpcURL: rpcURL,
		client: &http.Client{Timeout: 5 * time.Second},
	}
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  []any  `json:"params"`
	ID      int    `json:"id"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	Result  json.RawMessage `json:"result"`
	Error   *rpcError       `json:"error"`
	ID      int             `json:"id"`
}

func (c *xdcClient) call(ctx context.Context, method string, params []any) (json.RawMessage, error) {
	reqBody, err := json.Marshal(rpcRequest{
		JSONRPC: "2.0",
		Method:  method,
		Params:  params,
		ID:      1,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.rpcURL, bytes.NewReader(reqBody))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s returned HTTP %d", method, resp.StatusCode)
	}

	var rpcResp rpcResponse
	if err := json.NewDecoder(resp.Body).Decode(&rpcResp); err != nil {
		return nil, err
	}
	if rpcResp.Error != nil {
		return nil, fmt.Errorf("%s RPC error %d: %s", method, rpcResp.Error.Code, rpcResp.Error.Message)
	}
	return rpcResp.Result, nil
}

// Health queries eth_blockNumber, eth_syncing and admin_peers.
func (c *xdcClient) Health(ctx context.Context) (XDCHealth, error) {
	start := time.Now()
	var h XDCHealth

	// eth_blockNumber
	raw, err := c.call(ctx, "eth_blockNumber", nil)
	if err != nil {
		return h, err
	}
	var blockHex string
	if err := json.Unmarshal(raw, &blockHex); err != nil {
		return h, err
	}
	h.BlockHeight = parseHexInt(blockHex)

	// eth_syncing
	raw, err = c.call(ctx, "eth_syncing", nil)
	if err != nil {
		return h, err
	}
	switch {
	case bytes.Equal(raw, []byte("false")):
		h.Syncing = false
	case len(raw) > 0 && raw[0] == '{':
		h.Syncing = true
		var sync struct {
			StartingBlock string `json:"startingBlock"`
			CurrentBlock  string `json:"currentBlock"`
			HighestBlock  string `json:"highestBlock"`
		}
		if err := json.Unmarshal(raw, &sync); err == nil {
			start := parseHexInt(sync.StartingBlock)
			current := parseHexInt(sync.CurrentBlock)
			highest := parseHexInt(sync.HighestBlock)
			if highest > start {
				h.SyncProgress = float64(current-start) / float64(highest-start) * 100
			}
		}
	}

	// admin_peers. Many production RPC endpoints intentionally expose only
	// eth/net (not admin) over HTTP, so a failure here (RPC error, "method
	// not found", timeout) must never fail the whole Health() call — that
	// would silently drop the block height/syncing data already collected
	// above, on every heartbeat cycle, for every node with admin disabled.
	// Best-effort only: on failure, Peers stays nil and PeerCount falls back
	// to 0 (same as before admin_peers existed) rather than aborting.
	if raw, err := c.call(ctx, "admin_peers", nil); err == nil {
		var peers []json.RawMessage
		if err := json.Unmarshal(raw, &peers); err == nil {
			h.PeerCount = len(peers)
			// Parsing the peer detail we already fetched costs nothing extra
			// over the wire (#837) — sendHeartbeat decides how often to
			// actually attach it to the outgoing payload.
			h.Peers = parseAdminPeers(peers)
		}
	}

	h.Reachable = true
	h.RPCLatencyMs = time.Since(start).Milliseconds()
	return h, nil
}

func parseHexInt(hex string) int64 {
	hex = strings.TrimSpace(hex)
	if hex == "" || hex == "0x" {
		return 0
	}
	if strings.HasPrefix(hex, "0x") {
		hex = hex[2:]
	}
	bi, ok := new(big.Int).SetString(hex, 16)
	if !ok {
		return 0
	}
	return bi.Int64()
}
