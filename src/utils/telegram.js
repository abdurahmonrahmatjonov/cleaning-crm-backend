import { config } from '../config.js';

export const telegramEnabled = () => !!(config.telegram.token && config.telegram.chatId);

/** Send one plain-text message. Resolves to true when Telegram accepted it; never throws. */
export async function sendTelegram(text) {
  if (!telegramEnabled()) return false;
  const { token, chatId, apiBase } = config.telegram;
  try {
    const res = await fetch(`${apiBase}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000) }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) console.error(`Telegram refused the message: HTTP ${res.status}`);
    return res.ok;
  } catch (e) {
    // only the error's name: its message can contain the URL, and so the bot token
    console.error(`Telegram message not sent: ${e.name}`);
    return false;
  }
}

const money = (n) => `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n)} so'm`;

/**
 * Tell staff about an order. Call it AFTER the transaction has committed; it is fire-and-forget,
 * so a slow or broken Telegram never affects the request. Phone numbers are deliberately left out.
 */
export function notifyOrder(event, { docNum, clientName, docTotal, debt, reason, by }) {
  const head = {
    created: `🆕 Yangi zakaz #${docNum}`,
    delivered: `✅ Yetkazib berildi #${docNum}`,
    cancelled: `❌ Bekor qilindi #${docNum}`,
  }[event];
  const lines = [head, `Mijoz: ${clientName}`];
  if (event === 'delivered') {
    lines.push(`Jami: ${money(docTotal)}`);
    if (debt > 0) lines.push(`Qarz: ${money(debt)}`);
  }
  if (event === 'cancelled') lines.push(`Sabab: ${reason}`);
  lines.push(`Xodim: ${by}`);
  void sendTelegram(lines.join('\n'));
}
