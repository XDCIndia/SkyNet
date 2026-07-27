"""Zero-dependency Python client for the XDC SkyNet API (issue #670).

    from skynet_sdk import SkyNetClient

    client = SkyNetClient(
        base_url="https://skynet.example.com",
        api_key=os.environ["SKYNET_API_KEY"],
        key_label="my-service",  # opt-in usage self-metering
    )
    nodes = client.get_nodes()
    client.close()  # flush buffered usage events

Usage self-metering: when ``key_label`` is set, every API call is buffered
as a usage event and periodically flushed to
``POST /api/v1/developer/usage`` (see docs/API-USAGE-METERING.md). The
label is an attribution identifier — the raw API key is never sent as a
label.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from typing import Any, Optional

_METERING_ENDPOINT = "/api/v1/developer/usage"


class SkyNetError(Exception):
    """Raised for non-2xx responses or API error envelopes."""

    def __init__(self, message: str, status: int = 0, code: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.code = code


@dataclass
class UsageEvent:
    endpoint: str
    method: str
    status_code: int
    ok: bool
    latency_ms: int
    ts: str


@dataclass
class UsageIngestResult:
    accepted: int
    rejected: int
    storage_ready: bool


class SkyNetClient:
    """SkyNet API client.

    :param base_url: Base URL of the SkyNet deployment.
    :param api_key: Bearer API key. Optional for public read endpoints.
    :param timeout: Per-request timeout in seconds (default 10).
    :param key_label: Opt-in usage self-metering label (API-key id /
        developer slug, ``^[a-zA-Z0-9_.:@-]{1,128}$``).
    :param meter_flush_threshold: Auto-flush the usage buffer after this
        many events (default 50).
    """

    def __init__(
        self,
        base_url: str,
        api_key: Optional[str] = None,
        timeout: float = 10.0,
        key_label: Optional[str] = None,
        meter_flush_threshold: int = 50,
    ):
        if not base_url:
            raise ValueError("SkyNetClient: base_url is required")
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._timeout = timeout
        self._key_label = key_label
        self._meter_flush_threshold = meter_flush_threshold
        self._usage_buffer: list[UsageEvent] = []

    # ── Core request helper ────────────────────────────────────────────

    def get(self, path: str) -> Any:
        """GET an API path and unwrap the ``{success, data}`` envelope."""
        return self._request("GET", path)

    def _request(self, method: str, path: str, body: Optional[dict] = None) -> Any:
        url = f"{self._base_url}{path if path.startswith('/') else '/' + path}"
        headers = {"Accept": "application/json"}
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode("utf-8")

        started = time.monotonic()
        status = 0
        try:
            req = urllib.request.Request(url, data=payload, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self._timeout) as res:
                    status = res.status
                    envelope = json.loads(res.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                status = exc.code
                try:
                    envelope = json.loads(exc.read().decode("utf-8"))
                except Exception:
                    envelope = None
                message = (
                    envelope.get("error")
                    if isinstance(envelope, dict)
                    else None
                ) or f"SkyNet request failed ({exc.code})"
                code = envelope.get("code") if isinstance(envelope, dict) else None
                raise SkyNetError(message, exc.code, code) from exc

            if isinstance(envelope, dict) and envelope.get("success") is False:
                raise SkyNetError(
                    envelope.get("error", "SkyNet request failed"),
                    status,
                    envelope.get("code"),
                )
            if isinstance(envelope, dict) and "data" in envelope:
                return envelope["data"]
            return envelope
        finally:
            self._record_usage(
                UsageEvent(
                    endpoint=urllib.parse.urlparse(url).path,
                    method=method,
                    status_code=status,
                    ok=0 < status < 400,
                    latency_ms=int((time.monotonic() - started) * 1000),
                    ts=datetime.now(timezone.utc).isoformat(),
                )
            )

    # ── Usage self-metering (POST /api/v1/developer/usage) ─────────────

    def _record_usage(self, event: UsageEvent) -> None:
        if not self._key_label:
            return
        # Never meter calls to the metering endpoint itself.
        if event.endpoint == _METERING_ENDPOINT:
            return
        self._usage_buffer.append(event)
        if len(self._usage_buffer) >= self._meter_flush_threshold:
            # Best effort: metering must never break the caller's request.
            try:
                self.flush_usage()
            except Exception:
                pass

    @property
    def pending_usage_events(self) -> int:
        """Number of usage events currently buffered."""
        return len(self._usage_buffer)

    def flush_usage(self) -> Optional[UsageIngestResult]:
        """Flush buffered usage events to POST /api/v1/developer/usage.

        Events are re-buffered when the flush fails. Requires an API key.
        """
        if not self._key_label or not self._usage_buffer:
            return None
        events, self._usage_buffer = self._usage_buffer, []
        try:
            data = self._request(
                "POST",
                _METERING_ENDPOINT,
                {
                    "events": [
                        {"keyLabel": self._key_label, **self._event_payload(e)} for e in events
                    ]
                },
            )
        except Exception:
            self._usage_buffer = events + self._usage_buffer
            raise
        return UsageIngestResult(
            accepted=int(data.get("accepted", 0)),
            rejected=int(data.get("rejected", 0)),
            storage_ready=bool(data.get("storageReady", False)),
        )

    @staticmethod
    def _event_payload(event: UsageEvent) -> dict:
        raw = asdict(event)
        return {
            "endpoint": raw["endpoint"],
            "method": raw["method"],
            "statusCode": raw["status_code"],
            "ok": raw["ok"],
            "latencyMs": raw["latency_ms"],
            "ts": raw["ts"],
        }

    def close(self) -> None:
        """Flush any buffered usage events (best effort)."""
        try:
            self.flush_usage()
        except Exception:
            pass

    def __enter__(self) -> "SkyNetClient":
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    # ── Convenience endpoints ──────────────────────────────────────────

    def get_status(self) -> Any:
        """GET /api/v1/status"""
        return self.get("/api/v1/status")

    def get_nodes(self) -> Any:
        """GET /api/v1/nodes"""
        return self.get("/api/v1/nodes")

    def get_network_health(self) -> Any:
        """GET /api/v1/network/health"""
        return self.get("/api/v1/network/health")

    def get_usage(self, window: str = "24h", key: Optional[str] = None) -> Any:
        """GET /api/v1/developer/usage — per-key usage aggregates.

        ``window``: 1h | 24h | 7d | 30d; ``key``: optional key-label filter.
        """
        path = f"{_METERING_ENDPOINT}?window={window}"
        if key:
            path += f"&key={key}"
        return self.get(path)
