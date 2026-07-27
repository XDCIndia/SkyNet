package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// IdentifyRequest is the body sent to POST /api/v1/nodes/identify.
type IdentifyRequest struct {
	Fingerprint   string `json:"fingerprint"`
	Coinbase      string `json:"coinbase,omitempty"`
	IP            string `json:"ip,omitempty"`
	ClientType    string `json:"clientType,omitempty"`
	ClientVersion string `json:"clientVersion,omitempty"`
	Name          string `json:"name,omitempty"`
	Network       string `json:"network,omitempty"`
	Role          string `json:"role,omitempty"`
}

// IdentifyResponse mirrors the dashboard's identify endpoint shape.
type IdentifyResponse struct {
	Success bool `json:"success"`
	Data    struct {
		NodeID string `json:"nodeId"`
		Name   string `json:"name"`
		APIKey string `json:"apiKey"`
		IsNew  bool   `json:"isNew"`
	} `json:"data"`
	Message string `json:"message"`
}

// publicIPResolver abstracts fetching the host's public IP address so tests
// can inject a scripted value.
type publicIPResolver interface {
	PublicIP() (string, error)
}

// ipifyResolver fetches the public IPv4 address from a well-known service.
type ipifyResolver struct{}

func (ipifyResolver) PublicIP() (string, error) {
	resp, err := httpClient.Get("https://api.ipify.org?format=text")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("public IP service returned %d", resp.StatusCode)
	}
	ip, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(ip)), nil
}

// defaultPublicIPResolver is the production resolver. Tests may replace it.
var defaultPublicIPResolver publicIPResolver = ipifyResolver{}

// machineIDFunc reads a stable machine identifier. Tests may replace it.
var machineIDFunc = defaultMachineID

func defaultMachineID() (string, error) {
	candidates := []string{}
	if runtime.GOOS != "windows" {
		candidates = append(candidates,
			"/etc/machine-id",
			"/var/lib/dbus/machine-id",
		)
	} else {
		candidates = append(candidates,
			filepath.Join(os.Getenv("PROGRAMDATA"), "Microsoft", "Windows", "MachineGuid"),
		)
	}
	for _, p := range candidates {
		if data, err := os.ReadFile(p); err == nil {
			id := strings.TrimSpace(string(data))
			if id != "" {
				return id, nil
			}
		}
	}
	host, err := os.Hostname()
	if err != nil {
		return "", err
	}
	return host, nil
}

// fingerprint builds the dashboard's identify fingerprint. The canonical
// format is coinbase@public_ip:client_type:network. When coinbase is empty,
// the machine ID is used so the fingerprint remains stable across restarts.
func fingerprint(coinbase, publicIP, clientType, network string) string {
	ident := coinbase
	if ident == "" {
		if mid, err := machineIDFunc(); err == nil && mid != "" {
			ident = mid
		} else {
			ident = "unknown"
		}
	}
	if publicIP == "" {
		publicIP = "unknown"
	}
	if clientType == "" {
		clientType = "XDC"
	}
	if network == "" {
		network = "mainnet"
	}
	return fmt.Sprintf("%s@%s:%s:%s", ident, publicIP, clientType, network)
}

// registerNode calls the identify endpoint and returns credentials.
func registerNode(identifyURL string, req IdentifyRequest) (*AgentState, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Post(identifyURL, "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return nil, fmt.Errorf("identify returned HTTP %d", resp.StatusCode)
	}

	var ir IdentifyResponse
	if err := json.NewDecoder(resp.Body).Decode(&ir); err != nil {
		return nil, err
	}
	if !ir.Success {
		return nil, fmt.Errorf("identify failed: %s", ir.Message)
	}
	return &AgentState{
		NodeID:      ir.Data.NodeID,
		APIKey:      ir.Data.APIKey,
		Name:        ir.Data.Name,
		Fingerprint: req.Fingerprint,
	}, nil
}

// deriveIdentifyURL computes the identify endpoint from the heartbeat
// endpoint. If the heartbeat path ends in /nodes/heartbeat, it is replaced
// with /nodes/identify; otherwise a sensible default is returned.
func deriveIdentifyURL(endpoint string) string {
	u, err := url.Parse(endpoint)
	if err != nil {
		return ""
	}
	if strings.HasSuffix(u.Path, "/nodes/heartbeat") {
		u.Path = strings.TrimSuffix(u.Path, "/heartbeat") + "/identify"
		return u.String()
	}
	u.Path = path.Join(u.Path, "..", "nodes", "identify")
	return u.String()
}

// deriveNotificationURL computes the notifications endpoint from the heartbeat
// endpoint. The dashboard exposes it as a sibling of the nodes routes.
func deriveNotificationURL(endpoint string) string {
	u, err := url.Parse(endpoint)
	if err != nil {
		return ""
	}
	if strings.HasSuffix(u.Path, "/nodes/heartbeat") {
		u.Path = strings.TrimSuffix(u.Path, "/nodes/heartbeat") + "/notifications"
		return u.String()
	}
	u.Path = path.Join(u.Path, "..", "..", "notifications")
	return u.String()
}
