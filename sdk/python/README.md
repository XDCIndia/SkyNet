# skynet-sdk — Official Python SDK (issue #670)

Zero-dependency Python client (stdlib `urllib` only) for the XDC SkyNet
API with opt-in per-key usage self-metering.

```bash
pip install .   # from sdk/python
```

```python
import os
from skynet_sdk import SkyNetClient

with SkyNetClient(
    base_url="https://skynet.example.com",
    api_key=os.environ["SKYNET_API_KEY"],
    key_label="my-service",  # opt-in: meter this client's calls
) as client:
    nodes = client.get_nodes()
    usage = client.get_usage("24h")  # per-key aggregates
# __exit__ flushes buffered usage events
```

- The API key is sent as `Authorization: Bearer <key>`; public read
  endpoints work without a key.
- When `key_label` is set, every call is buffered as a usage event and
  flushed to `POST /api/v1/developer/usage` once the buffer reaches
  `meter_flush_threshold` (default 50), or explicitly via `flush_usage()`
  / `close()`. The raw key is never used as a label.
- Errors raise `SkyNetError` with the HTTP status and API error code.

See `docs/API-USAGE-METERING.md` for the metering model.
