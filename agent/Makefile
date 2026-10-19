# Release build (#1100). Publish both outputs as a GitHub release; installers
# must verify agent-linux-amd64.sha256 before chmod +x (see #974).
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)

.PHONY: release
release:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w -X main.Version=$(VERSION)' -o agent-linux-amd64 .
	sha256sum agent-linux-amd64 > agent-linux-amd64.sha256
	sha256sum -c agent-linux-amd64.sha256
