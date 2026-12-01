import { Router } from 'express';
import { diff, logActivity } from '../utils/activity.js';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { badRequest, notFound } from '../utils/httpError.js';
import { dateString, id as idSchema, pagination } from '../utils/schemas.js';
import { nowDateTime, today } from '../utils/time.js';

const createSchema = z.object({
  expenseTypeId: idSchema,
  amount: z.number().positive().max(1e12),
  expenseDate: dateString,
});

const patchSchema = createSchema.partial().refine((o) => Object.keys(o).length > 0, 'Nothing to update');
const params = z.object({ id: idSchema });

const listQuery = pagination.extend({
  expenseTypeId: idSchema.optional(),
  from: dateString.optional(),
  to: dateString.optional(),
});

export function expensesRouter(db) {
  const router = Router();
  const getType = db.prepare('SELECT id, name FROM expense_types WHERE id = ? AND isActive = 1');
  const getExpense = db.prepare('SELECT * FROM expenses WHERE id = ?');

  const present = (e) => ({
    id: e.id,
    expenseTypeId: e.expenseTypeId,
    expenseType: e.expenseType,
    amount: e.amount,
    expenseDate: e.expenseDate,
    createdAt: e.createdAt,
    creator: { id: e.creatorId, name: e.creatorName },
  });

  router.post('/', validate(createSchema), (req, res) => {
    const b = req.valid.body;
    const type = getType.get(b.expenseTypeId);
    if (!type) throw badRequest('Unknown or inactive expense type', { path: 'expenseTypeId' });
    const info = db
      .prepare(
        `INSERT INTO expenses (expenseTypeId, expenseType, amount, expenseDate, createdAt, creatorId, creatorName)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(type.id, type.name, b.amount, b.expenseDate, today(), req.user.id, req.user.fullName);
    logActivity(db, req.user, 'expense', info.lastInsertRowid, 'expense.created', { type: type.name, amount: b.amount, date: b.expenseDate });
    res.status(201).json(present(getExpense.get(info.lastInsertRowid)));
  });

  router.get('/', validate(listQuery, 'query'), (req, res) => {
    const { page, limit, expenseTypeId, from, to } = req.valid.query;
    const where = [];
    const args = { limit, offset: (page - 1) * limit };
    if (expenseTypeId) (where.push('expenseTypeId = @expenseTypeId'), (args.expenseTypeId = expenseTypeId));
    if (from) (where.push('expenseDate >= @from'), (args.from = from));
    if (to) (where.push('expenseDate <= @to'), (args.to = to));
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { count, totalAmount } = db
      .prepare(`SELECT COUNT(*) count, COALESCE(SUM(amount),0) totalAmount FROM expenses ${w}`)
      .get(args);
    const rows = db
      .prepare(`SELECT * FROM expenses ${w} ORDER BY expenseDate DESC, id DESC LIMIT @limit OFFSET @offset`)
      .all(args);
    res.json({ data: rows.map(present), meta: { page, limit, total: count, totalAmount } });
  });

  const mustGet = (id) => {
    const e = getExpense.get(id);
    if (!e) throw notFound('Expense not found');
    return e;
  };

  router.patch('/:id', validate(params, 'params'), validate(patchSchema), (req, res) => {
    const { id } = req.valid.params;
    const b = req.valid.body;
    db.transaction(() => {
      const old = mustGet(id);
      let { expenseTypeId, expenseType } = old;
      // keeping a type that has since been switched off is fine; moving to one is not
      if (b.expenseTypeId !== undefined && b.expenseTypeId !== old.expenseTypeId) {
        const type = getType.get(b.expenseTypeId);
        if (!type) throw badRequest('Unknown or inactive expense type', { path: 'expenseTypeId' });
        ({ id: expenseTypeId, name: expenseType } = type);
      }
      const next = { expenseTypeId, expenseType, amount: b.amount ?? old.amount, expenseDate: b.expenseDate ?? old.expenseDate };
      const changes = diff(old, next, ['expenseType', 'amount', 'expenseDate']);
      if (!Object.keys(changes).length) return;
      db.prepare('UPDATE expenses SET expenseTypeId = @expenseTypeId, expenseType = @expenseType, amount = @amount, expenseDate = @expenseDate WHERE id = @id')
        .run({ ...next, id });
      logActivity(db, req.user, 'expense', id, 'expense.updated', { changes });
    })();
    res.json(present(getExpense.get(id)));
  });

  // The full record stays in the activity log, so a deletion can always be traced.
  router.delete('/:id', validate(params, 'params'), (req, res) => {
    const { id } = req.valid.params;
    db.transaction(() => {
      const e = mustGet(id);
      db.prepare("DELETE FROM comments WHERE entity = 'expense' AND entityId = ?").run(String(id));
      db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
      logActivity(db, req.user, 'expense', id, 'expense.deleted', { type: e.expenseType, amount: e.amount, date: e.expenseDate, creator: e.creatorName });
    })();
    res.status(204).end();
  });

  return router;
}
