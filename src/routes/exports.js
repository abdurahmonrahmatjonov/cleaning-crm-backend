import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { requirePerm } from '../middleware/auth.js';
import { ORDER_STATUS } from '../db.js';
import { HttpError, badRequest } from '../utils/httpError.js';
import { dateString } from '../utils/schemas.js';
import { logActivity } from '../utils/activity.js';
import { csvPhone, toCsv } from '../utils/csv.js';
import { round2 } from '../utils/sizes.js';

const KINDS = {
  orders: {
    perm: 'orders.view',
    header: ['№', 'Sana', 'Status', 'Mijoz', 'Telefon', 'Xizmatlar', 'Yetkazilgan sana', 'Jami', 'Chegirma', "To'langan", 'Qarz'],
    sql: `SELECT o.*, (SELECT GROUP_CONCAT(serviceName, ', ') FROM order_lines WHERE docNum = o.docNum) services
          FROM orders o WHERE o.createdAt BETWEEN @from AND @to ORDER BY o.docNum`,
    row: (o) => [
      o.docNum, o.createdAt, o.status, o.clientName, csvPhone(o.clientPhone), o.services, o.deliveredDate, o.docTotal, o.discount, o.paid,
      o.status === ORDER_STATUS.DELIVERED ? Math.max(round2(o.docTotal - o.discount - o.paid), 0) : 0,
    ],
  },
  expenses: {
    perm: 'expenses.manage',
    header: ['Sana', 'Turi', 'Summa', 'Kiritdi'],
    sql: 'SELECT * FROM expenses WHERE expenseDate BETWEEN @from AND @to ORDER BY expenseDate, id',
    row: (e) => [e.expenseDate, e.expenseType, e.amount, e.creatorName],
  },
  clients: {
    perm: 'clients.view',
    header: ['Ism', 'Telefon', 'Saygak', "Qo'shilgan", 'Zakazlar'],
    sql: `SELECT c.*, COUNT(o.docNum) ordersCount FROM clients c LEFT JOIN orders o ON o.clientId = c.id
          WHERE substr(c.createdAt, 1, 10) BETWEEN @from AND @to GROUP BY c.id ORDER BY c.id`,
    row: (c) => [c.name, csvPhone(c.phone), c.isPartner ? 'ha' : "yo'q", c.createdAt.slice(0, 10), c.ordersCount],
  },
  // debtors are a snapshot of today, as on the debtors page; the dates do not apply
  debtors: {
    perm: 'debtors.view',
    header: ['Mijoz', 'Telefon', 'Zakazlar', 'Eng eski qarz sanasi', 'Qarz'],
    sql: `SELECT c.name, c.phone, COUNT(*) ordersCount, MIN(o.deliveredDate) oldest, SUM(o.docTotal - o.discount - o.paid) debt
          FROM orders o JOIN clients c ON c.id = o.clientId
          WHERE o.status = '${ORDER_STATUS.DELIVERED}' AND o.docTotal - o.discount > o.paid GROUP BY c.id ORDER BY debt DESC`,
    row: (d) => [d.name, csvPhone(d.phone), d.ordersCount, d.oldest, round2(d.debt)],
  },
};

const params = z.object({ kind: z.enum(Object.keys(KINDS)) });
const query = z.object({ from: dateString.default('0000-01-01'), to: dateString.default('9999-12-31') });

/** CSV downloads. Bulk data, so `reports.view` is required on top of the permission to see the records; each one is logged. */
export function exportsRouter(db) {
  const router = Router();
  router.get('/:kind', requirePerm('reports.view'), validate(params, 'params'), validate(query, 'query'), (req, res) => {
    const { kind } = req.valid.params;
    const { from, to } = req.valid.query;
    const k = KINDS[kind];
    if (!req.user.permissions.includes(k.perm)) throw new HttpError(403, 'Forbidden for your role');
    if (from > to) throw badRequest('"from" must not be after "to"');
    const stmt = db.prepare(k.sql);
    const rows = kind === 'debtors' ? stmt.all() : stmt.all({ from, to });
    logActivity(db, req.user, 'export', kind, 'export.downloaded', { kind, rows: rows.length, from: req.query.from || '', to: req.query.to || '' });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${kind}.csv"`);
    res.send(toCsv(k.header, rows.map(k.row)));
  });
  return router;
}
