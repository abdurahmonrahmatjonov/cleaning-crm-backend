import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { HttpError, conflict } from '../utils/httpError.js';
import { sendTelegram, telegramEnabled } from '../utils/telegram.js';

/** Admin: is the bot configured, and does it work? The token itself is never returned. */
export function telegramRouter() {
  const router = Router();
  router.use(requireRole('admin'));
  router.get('/', (_req, res) => res.json({ enabled: telegramEnabled() }));
  router.post('/test', async (req, res) => {
    if (!telegramEnabled()) throw conflict('Telegram is not configured on the server');
    if (!(await sendTelegram(`🔔 Sinov xabari. Yubordi: ${req.user.fullName}`))) {
      throw new HttpError(502, 'Telegram did not accept the message');
    }
    res.json({ ok: true });
  });
  return router;
}
