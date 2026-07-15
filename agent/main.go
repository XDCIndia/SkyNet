package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// Version is set at build time via -ldflags.
var Version = "dev"

// Agent configuration.
type Config struct {
	NodeID        string
	APIURL        string
	APIKey        string
	HeartbeatInterval time.Duration
	CommandInterval   time.Duration
	ContainerName string
	ImageRepo       string
}

type OSInfo struct {
	Type string `json:"type,omitempty"`
	Arch string `json:"arch,omitempty"`
}

type SystemInfo struct {
	CPUPercent float64 `json:"cpuPercent,omitempty"`
	MemoryPercent float64 `json:"memoryPercent,omitempty"`
	DiskPercent float64 `json:"diskPercent,omitempty"`
}

// Heartbeat represents the payload sent to the dashboard API.
type Heartbeat struct {
	NodeID      string     `json:"nodeId"`
	Timestamp   string     `json:"timestamp"`
	OS          OSInfo     `json:"os,omitempty"`
	System      SystemInfo `json:"system,omitempty"`
	ClientVersion string   `json:"clientVersion,omitempty"`
	ClientType  string     `json:"clientType,omitempty"`
	BlockHeight int64      `json:"blockHeight,omitempty"`
	PeerCount   int        `json:"peerCount,omitempty"`
	IsSyncing   bool       `json:"isSyncing,omitempty"`
}

// Command represents a pending command from the dashboard.
type Command struct {
	ID      int64                  `json:"id"`
	Command string                 `json:"command"`
	Params  map[string]interface{} `json:"params"`
	Status  string                 `json:"status"`
}

type CommandsResponse struct {
	NodeID       string    `json:"nodeId"`
	PendingCount int       `json:"pendingCount"`
	Commands     []Command `json:"commands"`
}

type CommandUpdate struct {
	CommandID     int64                  `json:"commandId"`
	Status        string                 `json:"status"`
	Result        map[string]interface{} `json:"result,omitempty"`
	ErrorMessage  string                 `json:"errorMessage,omitempty"`
}

func main() {
	cfg := parseConfig()

	log.Printf("XDCNet Agent %s starting (node=%s, api=%s)", Version, cfg.NodeID, cfg.APIURL)

	heartbeatTicker := time.NewTicker(cfg.HeartbeatInterval)
	defer heartbeatTicker.Stop()

	commandTicker := time.NewTicker(cfg.CommandInterval)
	defer commandTicker.Stop()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)

	// Send initial heartbeat and check commands immediately
	go sendHeartbeat(cfg)
	go pollCommands(cfg)

	for {
		select {
		case <-heartbeatTicker.C:
			go sendHeartbeat(cfg)
		case <-commandTicker.C:
			go pollCommands(cfg)
		case sig := <-sigCh:
			log.Printf("Received %s, shutting down", sig)
			return
		}
	}
}

func parseConfig() Config {
	nodeID := flag.String("node-id", "", "Unique node identifier (required)")
	apiURL := flag.String("api-url", "http://localhost:3000", "SkyNet dashboard base URL")
	apiKey := flag.String("api-key", "", "SkyNet API key (or SKYNET_API_KEY env)")
	heartbeatInterval := flag.Duration("heartbeat-interval", 30*time.Second, "Heartbeat interval")
	commandInterval := flag.Duration("command-interval", 5*time.Second, "Command polling interval")
	containerName := flag.String("container-name", "", "Docker container name to manage (required for upgrades)")
	imageRepo := flag.String("image-repo", "xdcnode/xdc", "Docker image repository")
	flag.Parse()

	if *nodeID == "" {
		if v := os.Getenv("XDCNET_NODE_ID"); v != "" {
			*nodeID = v
		} else {
			log.Fatal("--node-id is required (or set XDCNET_NODE_ID)")
		}
	}

	if *apiKey == "" {
		*apiKey = os.Getenv("SKYNET_API_KEY")
	}

	if *containerName == "" {
		*containerName = os.Getenv("XDC_CONTAINER_NAME")
	}

	return Config{
		NodeID:            *nodeID,
		APIURL:            strings.TrimSuffix(*apiURL, "/"),
		APIKey:            *apiKey,
		HeartbeatInterval: *heartbeatInterval,
		CommandInterval:   *commandInterval,
		ContainerName:     *containerName,
		ImageRepo:         *imageRepo,
	}
}

func sendHeartbeat(cfg Config) {
	hb := Heartbeat{
		NodeID:      cfg.NodeID,
		Timestamp:   time.Now().UTC().Format(time.RFC3339),
		OS:          OSInfo{Type: runtime.GOOS, Arch: runtime.GOARCH},
		System:      SystemInfo{CPUPercent: 0, MemoryPercent: 0, DiskPercent: 0},
		ClientVersion: Version,
		ClientType:  "geth",
		BlockHeight: 0,
		PeerCount:   0,
		IsSyncing:   false,
	}

	body, err := json.Marshal(hb)
	if err != nil {
		log.Printf("ERROR marshal heartbeat: %v", err)
		return
	}

	// Use the v1 heartbeat endpoint (body contains nodeId)
	endpoint := fmt.Sprintf("%s/api/v1/nodes/heartbeat", cfg.APIURL)
	req, err := http.NewRequest("POST", endpoint, bytes.NewReader(body))
	if err != nil {
		log.Printf("ERROR creating heartbeat request: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}

	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("ERROR posting heartbeat: %v", err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 {
		log.Printf("WARN heartbeat returned %d", resp.StatusCode)
	} else {
		fmt.Printf("♥ heartbeat sent (%s)\n", hb.Timestamp)
	}
}

func pollCommands(cfg Config) {
	endpoint := fmt.Sprintf("%s/api/v1/nodes/%s/commands", cfg.APIURL, cfg.NodeID)
	req, err := http.NewRequest("GET", endpoint, nil)
	if err != nil {
		log.Printf("ERROR creating command poll request: %v", err)
		return
	}
	if cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}

	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("ERROR polling commands: %v", err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		log.Printf("WARN command poll returned %d", resp.StatusCode)
		return
	}

	var result CommandsResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		log.Printf("ERROR decoding command poll response: %v", err)
		return
	}

	if result.PendingCount == 0 {
		return
	}

	for _, cmd := range result.Commands {
		if cmd.Status != "pending" {
			continue
		}
		go handleCommand(cfg, cmd)
	}
}

func handleCommand(cfg Config, cmd Command) {
	log.Printf("Handling command %d: %s", cmd.ID, cmd.Command)

	// Acknowledge command
	reportCommandStatus(cfg, cmd.ID, "sent", nil, "")

	switch cmd.Command {
	case "upgrade":
		handleUpgrade(cfg, cmd)
	case "restart":
		handleRestart(cfg, cmd)
	default:
		reportCommandStatus(cfg, cmd.ID, "failed", nil, "unknown command: "+cmd.Command)
	}
}

func handleUpgrade(cfg Config, cmd Command) {
	targetVersion, ok := cmd.Params["targetVersion"].(string)
	if !ok || targetVersion == "" {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, "missing targetVersion")
		return
	}

	imageTag := fmt.Sprintf("%s:%s", cfg.ImageRepo, targetVersion)

	previousImage, err := getContainerImage(cfg.ContainerName)
	if err != nil {
		log.Printf("WARN could not detect current container image: %v", err)
	}

	// Pull new image
	log.Printf("Pulling image %s", imageTag)
	if out, err := runDocker("pull", imageTag); err != nil {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, fmt.Sprintf("docker pull failed: %v\n%s", err, out))
		return
	}

	// If no container name configured, we cannot restart — report failure
	if cfg.ContainerName == "" {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, "container-name not configured")
		return
	}

	// Stop old container
	log.Printf("Stopping container %s", cfg.ContainerName)
	if out, err := runDocker("stop", cfg.ContainerName); err != nil {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, fmt.Sprintf("docker stop failed: %v\n%s", err, out))
		return
	}

	// Rename old container as backup (best-effort)
	backupName := cfg.ContainerName + "-preupgrade-" + time.Now().Format("20060102-150405")
	runDocker("rename", cfg.ContainerName, backupName)

	// Start new container with same name
	log.Printf("Starting new container %s from %s", cfg.ContainerName, imageTag)
	if out, err := runDocker("run", "-d", "--name", cfg.ContainerName, imageTag); err != nil {
		// Attempt to rollback by renaming backup back
		runDocker("rename", backupName, cfg.ContainerName)
		reportCommandStatus(cfg, cmd.ID, "failed", nil, fmt.Sprintf("docker run failed: %v\n%s", err, out))
		return
	}

	result := map[string]interface{}{
		"previousImage": previousImage,
		"newImage":      imageTag,
		"containerName": cfg.ContainerName,
		"upgradedAt":    time.Now().UTC().Format(time.RFC3339),
	}

	reportCommandStatus(cfg, cmd.ID, "completed", result, "")
}

func handleRestart(cfg Config, cmd Command) {
	if cfg.ContainerName == "" {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, "container-name not configured")
		return
	}

	if out, err := runDocker("restart", cfg.ContainerName); err != nil {
		reportCommandStatus(cfg, cmd.ID, "failed", nil, fmt.Sprintf("docker restart failed: %v\n%s", err, out))
		return
	}

	reportCommandStatus(cfg, cmd.ID, "completed", map[string]interface{}{
		"containerName": cfg.ContainerName,
		"restartedAt":   time.Now().UTC().Format(time.RFC3339),
	}, "")
}

func reportCommandStatus(cfg Config, commandID int64, status string, result map[string]interface{}, errMsg string) {
	endpoint := fmt.Sprintf("%s/api/v1/nodes/%s/commands", cfg.APIURL, cfg.NodeID)
	update := CommandUpdate{
		CommandID:    commandID,
		Status:       status,
		Result:       result,
		ErrorMessage: errMsg,
	}

	body, err := json.Marshal(update)
	if err != nil {
		log.Printf("ERROR marshaling command update: %v", err)
		return
	}

	req, err := http.NewRequest("PATCH", endpoint, bytes.NewReader(body))
	if err != nil {
		log.Printf("ERROR creating command update request: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}

	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("ERROR reporting command status: %v", err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 {
		log.Printf("WARN command status report returned %d", resp.StatusCode)
	} else {
		log.Printf("Command %d status reported: %s", commandID, status)
	}
}

func runDocker(args ...string) (string, error) {
	cmd := exec.Command("docker", args...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func getContainerImage(containerName string) (string, error) {
	if containerName == "" {
		return "", fmt.Errorf("container name empty")
	}
	out, err := runDocker("inspect", "--format={{.Config.Image}}", containerName)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

func init() {
	// Use the binary directory as working directory if run from explorer/double-click on Windows.
	ex, err := os.Executable()
	if err == nil {
		_ = os.Chdir(filepath.Dir(ex))
	}
}
