# @skynet/sdk — Official TypeScript SDK (issue #670)

Zero-dependency TypeScript client for the XDC SkyNet API with opt-in
per-key usage self-metering.

```bash
npm install   # dev-only: typescript for the build
npm run build # emits dist/
```

```ts
import { SkyNetClient } from '@skynet/sdk';

const client = new SkyNetClient({
  baseUrl: 'https://skynet.example.com',
  apiKey: process.env.SKYNET_API_KEY,
  keyLabel: 'my-service', // opt-in: meter this client's calls
});

const nodes = await client.getNodes();
const usage = await client.getUsage('24h'); // per-key aggregates
await client.close(); // flush buffered usage events
```

- API key is sent as `Authorization: Bearer <key>`; public read endpoints
  work without a key.
- When `keyLabel` is set, every call is buffered as a usage event and
  flushed to `POST /api/v1/developer/usage` once the buffer reaches
  `meterFlushThreshold` (default 50), or explicitly via `flushUsage()` /
  `close()`. The raw key is never used as a label.
- Errors raise `SkyNetError` with the HTTP status and API error code.

See `docs/API-USAGE-METERING.md` for the metering model.
