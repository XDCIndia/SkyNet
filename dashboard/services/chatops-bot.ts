/**
 * ChatOps Telegram Bot
 * Issue: https://github.com/XDCIndia/SkyNet/issues/69
 *
 * Commands: /status, /node <name>, /alerts, /score <name>
 * Auto-sends critical alerts to configured TELEGRAM_CHAT_ID
 */
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? '';

import { query } from '@/lib/db';
import { scoreNode } from '@/services/scoring-engine';
import { escapeTelegramHtml as esc } from '@/lib/telegram-html';

async function sendMessage(chatId: string, text: string, parseMode = 'HTML') {
  if (!BOT_TOKEN) return;
  // Build the token-bearing URL locally so the secret never lives in a
  // module-level constant that could surface in logs or stack traces.
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: parseMode })
  });
}

export async function handleUpdate(update: any) {
  const msg = update.message;
  if (!msg?.text) return;

  // SECURITY (#977): fail CLOSED. Without a configured operator chat id there
  // is no identity to check an incoming update against, so refuse to process
  // any command rather than trusting whichever chat happens to reach the
  // webhook.
  if (!CHAT_ID) return;

  const chatId = msg.chat.id.toString();

  // Only the configured operator chat may drive the bot. Drop anything else
  // silently — replying '⛔ Unauthorized' would let an unauthenticated caller
  // use the response as an oracle (confirms the bot exists / probes ids).
  if (chatId !== CHAT_ID) return;

  const [cmd, ...args] = msg.text.split(' ');

  switch (cmd) {
    case '/status': {
      const nodes = await query(
        `SELECT name, client_type, block_height, peer_count, last_seen FROM skynet.nodes WHERE last_seen > NOW() - INTERVAL '10 minutes' ORDER BY block_height DESC`
      );
      const lines = nodes.rows.map(
        (n: any) =>
          `• <b>${esc(n.name)}</b> [${esc(n.client_type)}] — Block ${esc(n.block_height?.toLocaleString())} | ${esc(n.peer_count)} peers`
      );
      await sendMessage(chatId, `🟢 <b>Fleet Status</b>\n${lines.join('\n') || 'No nodes online'}`);
      break;
    }
    case '/node': {
      const name = args.join(' ');
      const node = await query(`SELECT * FROM skynet.nodes WHERE name ILIKE $1 LIMIT 1`, [`%${name}%`]);
      if (!node.rows?.[0]) { await sendMessage(chatId, `❌ Node "${esc(name)}" not found`); break; }
      const n = node.rows[0];
      await sendMessage(
        chatId,
        `📊 <b>${esc(n.name)}</b>\nClient: ${esc(n.client_type)}\nBlock: ${esc(n.block_height?.toLocaleString())}\nPeers: ${esc(n.peer_count)}\nSync: ${esc(n.sync_percent)}%\nLast seen: ${esc(n.last_seen)}`
      );
      break;
    }
    case '/alerts': {
      const alerts = await query(`SELECT * FROM skynet.alerts WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT 10`);
      const lines = alerts.rows.map(
        (a: any) => `🔴 [${esc(a.rule_type)}] ${esc(a.node_name)} — ${esc(a.message)}`
      );
      await sendMessage(chatId, `⚠️ <b>Active Alerts</b>\n${lines.join('\n') || '✅ No active alerts'}`);
      break;
    }
    case '/score': {
      const name = args.join(' ');
      const node = await query(`SELECT id FROM skynet.nodes WHERE name ILIKE $1 LIMIT 1`, [`%${name}%`]);
      if (!node.rows?.[0]) { await sendMessage(chatId, `❌ Node not found`); break; }
      try {
        const score = await scoreNode(node.rows[0].id);
        await sendMessage(
          chatId,
          `🏆 <b>${esc(name)}</b> Score: ${(score.composite * 100).toFixed(0)}% (${esc(score.grade)})\nSync: ${(score.syncScore * 100).toFixed(0)}% | Peers: ${(score.peerScore * 100).toFixed(0)}% | Uptime: ${(score.uptimeScore * 100).toFixed(0)}%`
        );
      } catch { await sendMessage(chatId, `❌ Could not score node`); }
      break;
    }
    default:
      await sendMessage(chatId, '🤖 Commands: /status, /node <name>, /alerts, /score <name>');
  }
}

export async function sendCriticalAlert(alert: { type: string; nodeName: string; message: string }) {
  if (!CHAT_ID) return;
  await sendMessage(
    CHAT_ID,
    `🚨 <b>CRITICAL ALERT</b>\n[${esc(alert.type)}] ${esc(alert.nodeName)}\n${esc(alert.message)}`
  );
}
