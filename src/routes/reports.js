import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { requirePerm } from '../middleware/auth.js';
import { ORDER_STATUS } from '../db.js';
import { badRequest } from '../utils/httpError.js';
import { round2 } from '../utils/sizes.js';
import { dateString } from '../utils/schemas.js';

const rangeQuery = z.object({ from: dateString, to: dateString });

export function reportsRouter(db) {
  const router = Router();

  // Money overview for a date range. Admin only.
  router.get('/summary', requirePerm('reports.view'), validate(rangeQuery, 'query'), (req, res) => {
    const { from, to } = req.valid.query;
    if (from > to) throw badRequest('"from" must not be after "to"');
    const r = { from, to };

    const ordersByStatus = db
      .prepare('SELECT status, COUNT(*) count FROM orders WHERE createdAt BETWEEN @from AND @to GROUP BY status')
      .all(r);

    // Sales = orders delivered in the range
    const sales = db
      .prepare(
        `SELECT COUNT(*) ordersCount, COALESCE(SUM(docTotal),0) total, COALESCE(SUM(discount),0) discount
         FROM orders WHERE status = @delivered AND deliveredDate BETWEEN @from AND @to`,
      )
      .get({ ...r, delivered: ORDER_STATUS.DELIVERED });
    const totalSqm = db
      .prepare(
        `SELECT COALESCE(SUM(l.sqm),0) v FROM order_lines l JOIN orders o ON o.docNum = l.docNum
         WHERE o.status = @delivered AND o.deliveredDate BETWEEN @from AND @to AND l.unit = 'kv.m'`,
      )
      .get({ ...r, delivered: ORDER_STATUS.DELIVERED }).v;

    // Money actually received in the range (includes late debt payments)
    const collected = db
      .prepare('SELECT COALESCE(SUM(amount),0) v FROM payments WHERE paidDate BETWEEN @from AND @to')
      .get(r).v;

    const expensesByType = db
      .prepare(
        `SELECT expenseType, SUM(amount) total FROM expenses
         WHERE expenseDate BETWEEN @from AND @to GROUP BY expenseType ORDER BY total DESC`,
      )
      .all(r);
    const expensesTotal = expensesByType.reduce((a, e) => a + e.total, 0);

    const outstandingDebt = db
      .prepare(
        `SELECT COALESCE(SUM(docTotal - discount - paid),0) v FROM orders WHERE status = ? AND docTotal - discount > paid`,
      )
      .get(ORDER_STATUS.DELIVERED).v;

    res.json({
      from,
      to,
      ordersByStatus,
      sales: { ordersCount: sales.ordersCount, total: sales.total, discount: sales.discount, totalSqm },
      collected,
      expenses: { total: expensesTotal, byType: expensesByType },
      netCash: collected - expensesTotal, // money in minus money out
      outstandingDebt, // all-time, not limited to the range
    });
  });

  // Sales / collected / expenses per day, zero-filled. Same definitions as /summary, so the columns add up to its totals.
  router.get('/daily', requirePerm('reports.view'), validate(rangeQuery, 'query'), (req, res) => {
    const { from, to } = req.valid.query;
    if (from > to) throw badRequest('"from" must not be after "to"');
    const DAY = 86_400_000;
    const start = Date.parse(`${from}T00:00:00Z`);
    const days = (Date.parse(`${to}T00:00:00Z`) - start) / DAY + 1;
    if (days > 366) throw badRequest('The range can be at most 366 days');
    const byDay = (sql, args = {}) => new Map(db.prepare(sql).all({ from, to, ...args }).map((r) => [r.d, r]));
    const sales = byDay(
      `SELECT deliveredDate d, COUNT(*) n, SUM(docTotal) v FROM orders
       WHERE status = @delivered AND deliveredDate BETWEEN @from AND @to GROUP BY d`, { delivered: ORDER_STATUS.DELIVERED });
    const collected = byDay('SELECT paidDate d, SUM(amount) v FROM payments WHERE paidDate BETWEEN @from AND @to GROUP BY d');
    const expenses = byDay('SELECT expenseDate d, SUM(amount) v FROM expenses WHERE expenseDate BETWEEN @from AND @to GROUP BY d');
    res.json({
      data: Array.from({ length: days }, (_, i) => {
        const date = new Date(start + i * DAY).toISOString().slice(0, 10);
        return {
          date, orders: sales.get(date)?.n ?? 0, sales: sales.get(date)?.v ?? 0,
          collected: collected.get(date)?.v ?? 0, expenses: expenses.get(date)?.v ?? 0,
        };
      }),
    });
  });

  // What each employee did in the range. Each step counts on the day it was done; work on later-cancelled orders still counts.
  // kv.m = the billed measurement once delivered, otherwise the carpet sizes measured in the workshop.
  router.get('/staff', requirePerm('reports.view'), validate(rangeQuery, 'query'), (req, res) => {
    const { from, to } = req.valid.query;
    if (from > to) throw badRequest('"from" must not be after "to"');
    const SQM = `SELECT l.docNum, SUM(CASE WHEN l.sqm > 0 THEN l.sqm
                   ELSE COALESCE((SELECT SUM(area) FROM order_line_sizes WHERE lineId = l.id), 0) END) v
                 FROM order_lines l WHERE l.unit = 'kv.m' GROUP BY l.docNum`;
    const staff = new Map();
    for (const [key, idCol, dateCol] of [
      ['created', 'createdById', 'createdAt'],
      ['pickedUp', 'pickedUpById', 'pickedUpAt'],
      ['washed', 'washedById', 'washedAt'],
      ['packed', 'packedById', 'packedAt'],
      ['delivered', 'deliveredById', 'deliveredDate'],
    ]) {
      const rows = db.prepare(
        `SELECT u.id, u.fullName, COALESCE(r.name, u.role) roleName, COUNT(*) n, COALESCE(SUM(s.v), 0) sqm
         FROM orders o JOIN users u ON u.id = o.${idCol} LEFT JOIN roles r ON r.key = u.role LEFT JOIN (${SQM}) s ON s.docNum = o.docNum
         WHERE substr(o.${dateCol}, 1, 10) BETWEEN @from AND @to AND u.clientId IS NULL GROUP BY u.id`,
      ).all({ from, to });
      for (const r of rows) {
        if (!staff.has(r.id)) {
          staff.set(r.id, { userId: r.id, fullName: r.fullName, roleName: r.roleName, created: 0, pickedUp: 0, washed: 0, packed: 0, delivered: 0, washedSqm: 0, packedSqm: 0, deliveredSqm: 0 });
        }
        const s = staff.get(r.id);
        s[key] = r.n;
        if (`${key}Sqm` in s) s[`${key}Sqm`] = round2(r.sqm);
      }
    }
    res.json({ data: [...staff.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)) });
  });

  // Clients who still owe money.
  router.get('/debtors', requirePerm('debtors.view'), (_req, res) => {
    const rows = db
      .prepare(
        `SELECT c.id clientId, c.name, c.phone, COUNT(*) ordersCount, MIN(o.deliveredDate) oldestDebtDate, SUM(o.docTotal - o.discount - o.paid) debt
         FROM orders o JOIN clients c ON c.id = o.clientId
         WHERE o.status = ? AND o.docTotal - o.discount > o.paid GROUP BY c.id ORDER BY debt DESC`,
      )
      .all(ORDER_STATUS.DELIVERED);
    res.json({ data: rows, meta: { totalDebt: rows.reduce((a, r) => a + r.debt, 0) } });
  });

  return router;
}
