import WebSocket from 'ws';

const ws = new WebSocket('wss://skynet.xdcindia.com/ws');

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'subscribe', channels: ['nodes'] }));
});

ws.on('message', (d) => {
  try {
    const m = JSON.parse(d.toString());
    if (m.type === 'nodes') {
      const n = m.data.nodes.find((x) => x.gasLimit != null);
      if (n) {
        console.log('node with gasLimit:', n.name, n.gasLimit);
      } else {
        console.log('nodes received but no gasLimit field yet');
      }
      ws.close();
    }
  } catch (e) {
    console.error('parse error', e.message);
  }
});

ws.on('error', (e) => console.error('ws error:', e.message));
