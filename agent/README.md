# XDCNet Node Agent v2

Cross-platform heartbeat and command executor agent written in Go. Collects system metrics, reports heartbeats to SkyNet, and executes commands such as upgrades and restarts.

## Prerequisites

- Go 1.21+
- Docker (for upgrade/restart commands)
- SkyNet dashboard running and reachable

## Build

```bash
# Native build
cd agent
go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent .

# Cross-compile examples
GOOS=linux   GOARCH=amd64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-linux-amd64 .
GOOS=darwin  GOARCH=arm64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-darwin-arm64 .
GOOS=windows GOARCH=amd64 go build -ldflags "-X main.Version=1.0.0" -o xdcnet-agent-windows-amd64.exe .
```

## Usage

```bash
# Required: specify node ID (must match the UUID in SkyNet)
./xdcnet-agent --node-id a6e3590e-cda1-433d-a4ad-153ef93e660e \
  --api-url http://localhost:3000 \
  --api-key dev-local-key-1 \
  --container-name xdc-node

# Or use environment variables
export XDCNET_NODE_ID=a6e3590e-cda1-433d-a4ad-153ef93e660e
export SKYNET_API_KEY=dev-local-key-1
export XDC_CONTAINER_NAME=xdc-node
./xdcnet-agent
```

## Configuration

| Flag | Env Var | Default | Description |
|------|---------|---------|-------------|
| `--node-id` | `XDCNET_NODE_ID` | (required) | Unique node identifier (UUID from SkyNet) |
| `--api-url` | — | `http://localhost:3000` | SkyNet dashboard base URL |
| `--api-key` | `SKYNET_API_KEY` | — | API key for authentication |
| `--heartbeat-interval` | — | `30s` | Heartbeat interval |
| `--command-interval` | — | `5s` | How often to poll for commands |
| `--container-name` | `XDC_CONTAINER_NAME` | — | Docker container name to manage |
| `--image-repo` | — | `xdcnode/xdc` | Docker image repository |

## Supported commands

The agent polls `GET /api/v1/nodes/<node-id>/commands` every `command-interval`.

### `upgrade`

Payload:
```json
{
  "targetVersion": "1.13.16",
  "strategy": "rolling",
  "planId": 3
}
```

Agent actions:
1. Acknowledge with `status: "sent"`.
2. Pull `xdcnode/xdc:1.13.16`.
3. Stop the current container.
4. Rename it to `<name>-preupgrade-<timestamp>` as backup.
5. Start a new container with the same name from the new image.
6. Report `status: "completed"` with previous/new image info.

### `restart`

Restarts the configured container and reports completion.

## Testing locally

A quick Windows/Docker Desktop test:

```powershell
cd agent
go build -ldflags "-X main.Version=1.0.0-upgrade" -o xdcnet-agent.exe .

# Start the agent for a sandbox node
.\xdcnet-agent.exe `
  --node-id 153163f2-8e75-4f1f-98e0-a6d52b8739f3 `
  --api-url http://localhost:3005 `
  --api-key dev-local-key-1 `
  --container-name test-node-153 `
  --image-repo nginx
```

Then create an upgrade plan in the dashboard targeting that node. The agent will pull the image, stop/rename/start the container, and report completion back to SkyNet.

## Security notes

- The agent must have access to the Docker socket/engine.
- Use a node-specific API key when possible.
- For production, run the agent with a non-root user that is in the `docker` group.

## Roadmap

- [x] Command polling and execution
- [x] Docker-based upgrade and restart
- [ ] Real CPU/memory/disk metrics via gopsutil
- [ ] XDC blockchain node health checks (block height, peer count)
- [ ] Prometheus `/metrics` endpoint
- [ ] Systemd service file
- [ ] Docker image for the agent itself
