# SkyNet agent image (#1183). Build from the agent/ directory:
#   docker build -f agent/Dockerfile --build-arg VERSION=1.0.0 agent
# Multi-arch: see `make image` in agent/Makefile. Flags mirror `make release`.
FROM golang:1.21-alpine AS build
ARG TARGETOS=linux
ARG TARGETARCH
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w -X main.Version=${VERSION}" -o /skynet-agent . \
 && mkdir /data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /skynet-agent /skynet-agent
# Writable state for credentials and the spool (distroless has no shell).
COPY --from=build --chown=65532:65532 /data /data
ENV XDCNET_STATE_FILE=/data/state.json \
    XDCNET_SPOOL_DIR=/data/spool
VOLUME /data
USER 65532:65532
# Opt-in metrics listener (#1178): set SKYNET_AGENT_METRICS_ADDR=0.0.0.0:9100 to use it.
EXPOSE 9100
ENTRYPOINT ["/skynet-agent"]
