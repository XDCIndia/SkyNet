# Add a chain (devnet, subnet, private XDC network)

SkyNet loads extra chains from a JSON file at server start. No code change or rebuild is needed.

1. Create the file and point the dashboard at it:

   ```bash
   CUSTOM_CHAINS_FILE=/etc/skynet/chains.json   # default: config/chains.json if it exists
   ```

2. File format:

   ```json
   {
     "chains": [
       {
         "chainId": 5151,
         "network": "mydevnet",
         "name": "My Devnet",
         "symbol": "XDC",
         "epochLength": 900,
         "quorum": 3,
         "masternodeCount": 4,
         "rpcEnvKey": "MYDEVNET_RPC_URL",
         "explorerBaseUrl": "https://explorer.example.com"
       }
     ]
   }
   ```

3. Set the env var named in `rpcEnvKey` to the chain RPC URL, then restart the dashboard.

## Fields

| Field | Required | Rule |
|---|---|---|
| `chainId` | yes | Positive integer. Unique. Not a built-in chain id. |
| `network` | yes | Lowercase letters, digits, dashes. Unique. Used in `?network=`. |
| `name` | yes | Display label, 1 to 64 characters. |
| `epochLength` | yes | Blocks per XDPoS epoch, positive integer. |
| `quorum` | yes | Positive integer, at most `masternodeCount`. |
| `masternodeCount` | yes | Positive integer. |
| `symbol` | no | Default `XDC`. |
| `rpcEnvKey` | no | Name of the env var holding the RPC URL (`UPPER_SNAKE`). Default empty. |
| `explorerBaseUrl` | no | `http(s)` URL, or `null`. |

Unknown fields are rejected.

## Verified-constants rule

Custom chains are always `constantsVerified: false`, so the XDPoS panel shows them as "registry, unverified". Only a person who has checked the constants against the live chain (for example with `XDPoS_getMasternodesByNumber`) may set `constantsVerified: true`, and only in `dashboard/lib/chains.ts`. The file cannot set it.

## Errors

If the file is unreadable or invalid (bad JSON, duplicate id, built-in id, `quorum` above `masternodeCount`), the server logs `CUSTOM_CHAINS_FILE invalid, no custom chains loaded: <reason>` and starts with built-in chains only. Built-in chains are never overridden.
