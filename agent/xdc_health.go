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

	// admin_peers
	raw, err = c.call(ctx, "admin_peers", nil)
	if err != nil {
		return h, err
	}
	var peers []json.RawMessage
	if err := json.Unmarshal(raw, &peers); err != nil {
		return h, err
	}
	h.PeerCount = len(peers)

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
