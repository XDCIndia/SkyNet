package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"time"
)

// preflightConfig is the resolved configuration `validate` / `--check` inspects (#1153).
type preflightConfig struct {
	Endpoint, APIKey, XDCRPCURL, SpoolDir, ConfigBaseline, NodeConfigFile string
	MetricsAddr                                                           string
	Interval                                                              time.Duration
}

// runPreflight returns one line per failure; empty means all checks passed.
// It writes nothing to the dashboard (the endpoint probe is a GET).
func runPreflight(c preflightConfig) []string {
	var f []string
	add := func(format string, a ...any) { f = append(f, fmt.Sprintf(format, a...)) }

	if c.Interval <= 0 {
		add("--interval must be positive")
	}
	u, err := url.Parse(c.Endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		add("--endpoint %q is not a valid http(s) URL", c.Endpoint)
		u = nil
	}
	if c.MetricsAddr != "" {
		if _, _, err := net.SplitHostPort(c.MetricsAddr); err != nil {
			add("--metrics-addr %q invalid: %v", c.MetricsAddr, err)
		}
	}

	if c.SpoolDir != "" && c.SpoolDir != "off" {
		if err := os.MkdirAll(c.SpoolDir, 0o755); err != nil {
			add("spool dir %s not usable: %v", c.SpoolDir, err)
		} else if tmp, err := os.CreateTemp(c.SpoolDir, ".preflight-*"); err != nil {
			add("spool dir %s not writable: %v", c.SpoolDir, err)
		} else {
			tmp.Close()
			os.Remove(tmp.Name())
		}
	}

	if c.ConfigBaseline != "" {
		if _, err := LoadBaseline(c.ConfigBaseline); err != nil {
			add("config baseline %s invalid: %v", c.ConfigBaseline, err)
		}
		if c.NodeConfigFile == "" {
			add("--node-config-file is required with --config-baseline")
		} else if _, err := os.Stat(c.NodeConfigFile); err != nil {
			add("node config file %s: %v", c.NodeConfigFile, err)
		}
	}

	if c.XDCRPCURL != "off" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if _, err := newXDCClient(c.XDCRPCURL).call(ctx, "eth_blockNumber", nil); err != nil {
			add("node RPC %s eth_blockNumber failed: %v", c.XDCRPCURL, err)
		}
		cancel()
	}

	if u != nil {
		req, _ := http.NewRequest(http.MethodGet, c.Endpoint, nil)
		if c.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.APIKey)
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			add("dashboard %s unreachable: %v", c.Endpoint, err)
		} else {
			io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				add("dashboard %s rejected the API key (HTTP %d)", c.Endpoint, resp.StatusCode)
			} else if resp.StatusCode >= 500 {
				add("dashboard %s returned HTTP %d", c.Endpoint, resp.StatusCode)
			}
		}
	}
	return f
}
