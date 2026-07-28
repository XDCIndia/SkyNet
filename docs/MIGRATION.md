# XDC SkyNet Migration Guide

This document describes how to migrate between versions of XDC SkyNet, with a focus on environment-variable renames and breaking configuration changes.

## v0.2.0 → v0.3.0

### Environment variable rename: `XDC_RPC_URL` → `RPC_URL`

The canonical environment variable for the primary XDC RPC endpoint is now `RPC_URL`.
`XDC_RPC_URL` continues to work for backward compatibility but is deprecated and will be removed after v0.4.0.

#### Before

```bash
XDC_RPC_URL=https://rpc.xdc.network
```

#### After

```bash
RPC_URL=https://rpc.xdc.network
```

#### What SkyNet does

- If `RPC_URL` is set, it is used as the primary RPC endpoint.
- If only `XDC_RPC_URL` is set, SkyNet logs a one-time startup warning:

  ```text
  XDC_RPC_URL is deprecated; rename to RPC_URL
  ```

  and continues to use `XDC_RPC_URL` as the fallback.
- `XDC_APOTHEM_RPC_URL` is unchanged and remains the variable for the Apothem testnet endpoint.

#### Migration steps

1. Search your `.env`, `.env.local`, and deployment configs for `XDC_RPC_URL`.
2. Rename the variable to `RPC_URL`.
3. Restart the dashboard, WebSocket server, and any background workers.
4. Verify the deprecation warning no longer appears in the startup logs.

## Future deprecations

When new environment-variable renames are introduced they will be documented here with:

- The old and new variable names.
- The deprecation timeline.
- The exact startup warning or error message.
- Steps to update local and deployed configurations.
