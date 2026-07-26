#!/usr/bin/env node
/**
 * Minimal SkyNet public WebSocket subscriber (issue #503).
 * Protocol docs: docs/API_WEBSOCKET.md
 *
 * Usage:
 *   node examples/ws-client.mjs [ws-url] [api-key] [channels]
 *
 *   # anonymous — public stats channels (nodes, blocks)
 *   node examples/ws-client.mjs ws://localhost:3006
 *
 *   # API-key consumer limited to its ws_channels ACL
 *   node examples/ws-client.mjs wss://skynet.example.com/ws xdc_<key> nodes,blocks
 *
 * Requires Node >= 22 (native WebSocket client). No npm dependencies.
 */

const [url = 'ws://localhost:3006', apiKey, channelsArg] = process.argv.slice(2);
const channels = (channelsArg || 'nodes,blocks').split(',').map((c) => c.trim()).filter(Boolean);

if (typeof WebSocket !== 'function') {
  console.error('This example needs the native WebSocket client (Node >= 22).');
  process.exit(1);
}

const target = new URL(url);
if (apiKey) target.searchParams.set('api_key', apiKey);

const ws = new WebSocket(target);

ws.onopen = () => {
  console.error(`[ws-client] connected to ${target.host}${target.pathname}`);
  ws.send(JSON.stringify({ type: 'subscribe', channels }));
};

ws.onmessage = (event) => {
  let frame;
  try {
    frame = JSON.parse(event.data);
  } catch {
    console.error('[ws-client] non-JSON frame, ignored');
    return;
  }
  const { type, data, timestamp } = frame;
  switch (type) {
    case 'nodes':
      console.log(`[nodes]    ${timestamp} chains=${data?.network?.length ?? 0} nodes=${data?.nodes?.length ?? 0}`);
      break;
    case 'blocks': {
      const best = Object.entries(data?.best ?? {})
        .map(([chain, b]) => `${chain}#${b?.number}`)
        .join(' ');
      console.log(`[blocks]   ${timestamp} best: ${best || '(none)'}`);
      break;
    }
    case 'auth_success':
      console.log(`[auth]     ok — channels: ${(data?.channels ?? []).join(', ')}`);
      break;
    case 'auth_required':
      console.log(`[auth]     required — ${data?.message ?? ''}`);
      break;
    case 'ack':
      console.log(`[ack]      subscribed: ${(data?.subscribed ?? []).join(', ')}`);
      break;
    case 'error':
      console.error(`[error]    ${data?.code ? data.code + ': ' : ''}${data?.message ?? 'unknown'}` +
        (data?.denied ? ` (denied: ${data.denied.join(', ')})` : ''));
      break;
    default:
      console.log(`[${type}]`, JSON.stringify(data).slice(0, 200));
  }
};

ws.onclose = (event) => {
  console.error(`[ws-client] closed code=${event.code} reason=${event.reason || '(none)'}`);
  process.exit(event.code === 1000 ? 0 : 1);
};

ws.onerror = () => {
  console.error('[ws-client] socket error');
};
