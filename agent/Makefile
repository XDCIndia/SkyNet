# Release build (#1100). Publish both outputs as a GitHub release; installers
# must verify agent-linux-amd64.sha256 before chmod +x (see #974).
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)

.PHONY: release
release:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w -X main.Version=$(VERSION)' -o agent-linux-amd64 .
	sha256sum agent-linux-amd64 > agent-linux-amd64.sha256
	sha256sum -c agent-linux-amd64.sha256

# Linux arm64 release binary + checksum (#1183).
.PHONY: release-arm64
release-arm64:
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags='-s -w -X main.Version=$(VERSION)' -o agent-linux-arm64 .
	sha256sum agent-linux-arm64 > agent-linux-arm64.sha256
	sha256sum -c agent-linux-arm64.sha256

# Multi-arch image (#1183). Does NOT push; set PUSH=--push to publish.
# Helm values.yaml agent.image.repository must match IMAGE.
IMAGE ?= ghcr.io/xdcindia/skynet-agent
.PHONY: image
image:
	docker buildx build --platform linux/amd64,linux/arm64 --build-arg VERSION=$(VERSION) -t $(IMAGE):$(VERSION) $(PUSH) .
