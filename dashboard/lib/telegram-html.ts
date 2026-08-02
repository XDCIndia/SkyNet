/**
 * Telegram HTML parse-mode escaping.
 *
 * Every message this codebase sends to Telegram uses parse_mode: 'HTML' and
 * is built by interpolating dynamic values (node names, alert titles,
 * messages, types, severities) directly next to literal markup like
 * `<b>...</b>`. Per Telegram's HTML style
 * (https://core.telegram.org/bots/api#html-style), only `&`, `<` and `>`
 * need escaping in text nodes — but skipping that lets an unescaped `<` (or
 * a literal `<script>`/`<a href=...>`) either break Telegram's parser and
 * silently drop the whole message, or inject markup into a message rendered
 * in an operator's chat.
 *
 * Route every interpolated dynamic value through escapeTelegramHtml() before
 * embedding it in a message. Leave the literal markup the code intends
 * (e.g. `<b>`) unescaped — only escape the values filling the template.
 *
 * Closes #977
 */
export function escapeTelegramHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
