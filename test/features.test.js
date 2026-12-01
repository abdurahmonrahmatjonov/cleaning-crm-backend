import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.JWT_SECRET = 'test-secret';
process.env.LITESTREAM_BUCKET = ''; // tests never touch a real bucket
// a developer's real bot must never be messaged by the tests
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_CHAT_ID = '';
const { openDb, seed } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { hoursAgo, today } = await import('../src/utils/time.js');
const { toCsv, csvPhone } = await import('../src/utils/csv.js');

let server, base, db, admin, operator, driver, packer, saygak;
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, text, headers: res.headers };
};
const login = async (username, password) => (await call('POST', '/api/auth/login', { body: { username, password } })).body?.token;
let phone = 100;
const newOrder = async (over = {}) => (await call('POST', '/api/orders', {
  token: operator,
  body: {
    clientName: 'Ali Valiyev', clientPhone: `+998901110${phone++}`, location: { latitude: 41.3, longitude: 69.2 },
    pickupTime: '2099-01-01 10:00', lines: [{ serviceId: 1, price: 10000 }], ...over,
  },
})).body;
const toPacked = async (o) => {
  const lines = [{ id: o.lines[0].id, quantity: 1 }];
  assert.equal((await call('PATCH', `/api/orders/${o.docNum}/pickup`, { token: driver, body: { waybillNumber: 'N', deliveryTime: '2099-01-02 10:00', lines } })).status, 200);
  assert.equal((await call('PATCH', `/api/orders/${o.docNum}/wash`, { token: packer, body: { lines: [{ ...lines[0], sizes: [{ width: 2, length: 3 }] }] } })).status, 200);
  assert.equal((await call('PATCH', `/api/orders/${o.docNum}/pack`, { token: packer, body: { lines } })).status, 200);
};
const deliver = (o, sqm, paid) => call('PATCH', `/api/orders/${o.docNum}/deliver`, { token: driver, body: { paid, lines: [{ id: o.lines[0].id, sqm }] } });

before(async () => {
  db = openDb(':memory:');
  seed(db, { adminPassword: 'admin12345', now: '2026-10-29 10:00:00' });
  server = createApp(db, { loginLimit: 1000 }).listen(0);
  base = `http://localhost:${server.address().port}`;
  admin = await login('admin', 'admin12345');
  for (const [username, role] of [['oper', 'operator'], ['driv', 'driver'], ['pack', 'packer']]) {
    await call('POST', '/api/users', { token: admin, body: { username, fullName: `${role} user`, password: 'password123', role } });
  }
  [operator, driver, packer] = await Promise.all(['oper', 'driv', 'pack'].map((u) => login(u, 'password123')));
  const c = (await call('POST', '/api/clients', { token: admin, body: { name: 'Saygak', phone: '+998907770001' } })).body;
  await call('PATCH', `/api/clients/${c.id}`, { token: admin, body: { isPartner: true } });
  await call('PUT', `/api/clients/${c.id}/prices`, { token: admin, body: { prices: [{ serviceId: 1, price: 5000 }] } });
  await call('PUT', `/api/clients/${c.id}/login`, { token: admin, body: { username: 'saygak1', password: 'password123' } });
  saygak = await login('saygak1', 'password123');
  assert.ok(saygak);
});
after(() => server.close());

test('password: needs the current one, staff only, and the log never holds it', async () => {
  const change = (token, currentPassword, newPassword) => call('POST', '/api/auth/password', { token, body: { currentPassword, newPassword } });
  assert.equal((await change(undefined, 'password123', 'newpass123')).status, 401);
  assert.equal((await change(saygak, 'password123', 'newpass123')).status, 403);
  assert.equal((await change(driver, 'wrong-one', 'newpass123')).status, 400);
  assert.equal((await change(driver, 'password123', 'short')).status, 400);
  assert.equal((await change(driver, 'password123', 'password123')).status, 400);
  assert.equal((await change(driver, 'password123', 'newpass123')).status, 200);
  assert.equal(await login('driv', 'password123'), undefined);
  assert.ok(await login('driv', 'newpass123'));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM activity_log').all()).includes('newpass123'));
});

test('password attempts are rate limited per user', async () => {
  const s = createApp(db, { loginLimit: 2 }).listen(0);
  const url = `http://localhost:${s.address().port}/api/auth/password`;
  const attempt = async (token) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ currentPassword: 'x', newPassword: 'whatever123' }) })).status;
  assert.deepEqual([await attempt(packer), await attempt(packer), await attempt(packer)], [400, 400, 429]);
  assert.equal(await attempt(operator), 400); // someone else is not blocked
  s.close();
});

test('expenses: edit and delete', async () => {
  const e = (await call('POST', '/api/expenses', { token: operator, body: { expenseTypeId: 1, amount: 1000, expenseDate: '2026-01-05' } })).body;
  const url = `/api/expenses/${e.id}`;
  assert.equal((await call('PATCH', url, { token: driver, body: { amount: 5 } })).status, 403);
  assert.equal((await call('PATCH', url, { token: operator, body: {} })).status, 400);
  assert.equal((await call('PATCH', url, { token: operator, body: { expenseTypeId: 999 } })).status, 400);
  assert.equal((await call('PATCH', '/api/expenses/99999', { token: operator, body: { amount: 5 } })).status, 404);
  db.prepare('UPDATE expense_types SET isActive = 0 WHERE id = 1').run();
  const ok = await call('PATCH', url, { token: operator, body: { expenseTypeId: 1, amount: 2500 } });
  assert.deepEqual([ok.status, ok.body.amount, ok.body.expenseDate], [200, 2500, '2026-01-05']);
  db.prepare('UPDATE expense_types SET isActive = 1 WHERE id = 1').run();
  await call('POST', '/api/comments', { token: operator, body: { entity: 'expense', entityId: e.id, body: 'note' } });
  assert.equal((await call('DELETE', url, { token: operator })).status, 204);
  assert.equal((await call('DELETE', url, { token: operator })).status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM comments WHERE entity = 'expense' AND entityId = ?").get(String(e.id)).c, 0);
  const log = db.prepare("SELECT details FROM activity_log WHERE action = 'expense.deleted'").get();
  assert.equal(JSON.parse(log.details).amount, 2500);
});

test('overdue: pickup, delivery, stuck; fresh and saygak-received orders are not', async () => {
  const fresh = await newOrder();
  const late = await newOrder({ pickupTime: '2020-01-01 10:00' });
  const promised = await newOrder(); await toPacked(promised);
  db.prepare("UPDATE orders SET deliveryTime = '2020-01-01 10:00:00' WHERE docNum = ?").run(promised.docNum);
  const stuck = await newOrder(); await toPacked(stuck);
  db.prepare('UPDATE orders SET packedAt = ? WHERE docNum = ?').run(hoursAgo(49), stuck.docNum);
  const recent = await newOrder(); await toPacked(recent);
  db.prepare('UPDATE orders SET packedAt = ? WHERE docNum = ?').run(hoursAgo(47), recent.docNum);
  const partner = (await call('POST', '/api/partner/orders', { token: saygak, body: { lines: [{ serviceId: 1 }] } })).body;
  db.prepare("UPDATE orders SET pickupPlannedAt = '2020-01-01 10:00:00' WHERE docNum = ?").run(partner.docNum);

  const r = await call('GET', '/api/orders/overdue?limit=200', { token: operator });
  assert.deepEqual(Object.fromEntries(r.body.data.map((o) => [o.docNum, o.overdue.reason])),
    { [late.docNum]: 'pickup', [promised.docNum]: 'delivery', [stuck.docNum]: 'stuck' });
  assert.ok(!r.body.data.some((o) => [fresh, recent, partner].some((x) => x.docNum === o.docNum)));
  assert.equal((await call('GET', '/api/orders/overdue/count', { token: operator })).body.count, 3);
  // search stays inside the filter: by full phone, a late order is found and a fresh one is not
  const find = async (o) => (await call('GET', `/api/orders/overdue?search=${o.clientPhone.slice(1)}`, { token: operator })).body.data.map((x) => x.docNum);
  assert.deepEqual(await find(late), [late.docNum]);
  assert.deepEqual(await find(fresh), []);
});

test('all: search spans every status', async () => {
  const a = await newOrder({ clientName: 'Qidiruv Bir' });
  const b = await newOrder({ clientName: 'Qidiruv Ikki' });
  await call('POST', `/api/orders/${b.docNum}/cancel`, { token: operator, body: { reason: 'x' } });
  const r = await call('GET', '/api/orders/all?search=Qidiruv', { token: operator });
  assert.deepEqual(r.body.data.map((o) => o.docNum), [b.docNum, a.docNum]);
});

test('daily adds up to summary; staff counts each step; debtors carry the oldest date', async () => {
  const o = await newOrder(); await toPacked(o);
  assert.equal((await deliver(o, 6.5, 20000)).status, 200);
  await call('POST', '/api/expenses', { token: operator, body: { expenseTypeId: 1, amount: 700, expenseDate: today() } });
  const from = hoursAgo(48).slice(0, 10), q = `from=${from}&to=${today()}`;
  const daily = (await call('GET', `/api/reports/daily?${q}`, { token: admin })).body.data;
  const sum = (await call('GET', `/api/reports/summary?${q}`, { token: admin })).body;
  assert.equal(daily.length, 3);
  const total = (k) => daily.reduce((s, d) => s + d[k], 0);
  assert.deepEqual([total('sales'), total('collected'), total('expenses'), total('orders')], [sum.sales.total, sum.collected, sum.expenses.total, sum.sales.ordersCount]);
  assert.equal((await call('GET', '/api/reports/daily?from=2024-01-01&to=2025-06-01', { token: admin })).status, 400);
  for (const p of ['daily', 'staff']) assert.equal((await call('GET', `/api/reports/${p}?${q}`, { token: operator })).status, 403);

  const staff = (await call('GET', `/api/reports/staff?${q}`, { token: admin })).body.data;
  const drv = staff.find((s) => s.fullName === 'driver user');
  assert.deepEqual([drv.delivered, drv.deliveredSqm, drv.washed], [1, 6.5, 0]);
  const pk = staff.find((s) => s.fullName === 'packer user');
  const own = db.prepare('SELECT COUNT(*) c FROM orders WHERE washedById = ?').get(pk.userId).c;
  assert.equal(pk.washed, own);
  assert.equal(pk.washedSqm, (own - 1) * 6 + 6.5); // undelivered: 2x3 sizes; delivered: billed 6.5
  assert.ok(!staff.some((s) => s.fullName === 'Saygak'));
  const deb = (await call('GET', '/api/reports/debtors', { token: operator })).body.data;
  assert.equal(deb[0].oldestDebtDate, today());
});

test('exports: permissions, contents, audit; formulas are neutralised', async () => {
  await newOrder({ clientName: '=HYPERLINK("http://x")' });
  for (const t of [operator, driver]) assert.equal((await call('GET', '/api/exports/orders', { token: t })).status, 403);
  assert.equal((await call('GET', '/api/exports/users', { token: admin })).status, 400);
  assert.equal((await call('GET', '/api/exports/orders?from=2026-02-01&to=2026-01-01', { token: admin })).status, 400);
  for (const k of ['orders', 'expenses', 'clients', 'debtors']) {
    const r = await call('GET', `/api/exports/${k}?from=2020-01-01&to=${today()}`, { token: admin });
    assert.equal(r.status, 200, k);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.ok(r.text.trim().split('\r\n').length > 1, k);
    if (k === 'orders') assert.ok(r.text.includes(`"'=HYPERLINK(""http://x"")"`));
  }
  assert.equal(db.prepare("SELECT COUNT(*) c FROM activity_log WHERE action = 'export.downloaded'").get().c, 4);
  // reports.view alone is not enough: the records' own permission is needed too
  await call('POST', '/api/roles', { token: admin, body: { name: 'Hisobchi', permissions: ['reports.view'] } });
  const key = db.prepare("SELECT key FROM roles WHERE name = 'Hisobchi'").get().key;
  await call('POST', '/api/users', { token: admin, body: { username: 'hisob', fullName: 'H', password: 'password123', role: key } });
  assert.equal((await call('GET', '/api/exports/clients', { token: await login('hisob', 'password123') })).status, 403);
  assert.equal(toCsv(['a'], [['x;y'], [1.5], ['  +1']]), '﻿a\r\n"x;y"\r\n1,5\r\n\'  +1\r\n');
  assert.equal(csvPhone('+998901234567'), '998 90 123 45 67');
});

test('telegram: off by default, messages without phones, failures never break requests', async () => {
  assert.equal((await call('GET', '/api/telegram', { token: operator })).status, 403);
  assert.deepEqual((await call('GET', '/api/telegram', { token: admin })).body, { enabled: false });
  assert.equal((await call('POST', '/api/telegram/test', { token: admin })).status, 409);

  const got = [];
  let status = 200;
  const fake = http.createServer((req, res) => {
    let s = '';
    req.on('data', (c) => { s += c; });
    req.on('end', () => { got.push(JSON.parse(s)); res.writeHead(status); res.end('{}'); });
  }).listen(0);
  Object.assign(config.telegram, { token: 'SECRET', chatId: '42', apiBase: `http://localhost:${fake.address().port}` });
  const waitFor = async (n) => { for (let i = 0; i < 100 && got.length < n; i++) await new Promise((r) => setTimeout(r, 10)); assert.equal(got.length, n); };
  try {
    const test1 = await call('POST', '/api/telegram/test', { token: admin });
    assert.equal(test1.status, 200);
    assert.ok(!test1.text.includes('SECRET'));
    const o = await newOrder(); await waitFor(2);
    assert.ok(got[1].text.includes(`#${o.docNum}`) && got[1].chat_id === '42');
    assert.ok(!got[1].text.includes(o.clientPhone.slice(-9)));
    await call('POST', `/api/orders/${o.docNum}/cancel`, { token: operator, body: { reason: 'sabab' } }); await waitFor(3);
    const d = await newOrder(); await waitFor(4);
    await toPacked(d); await deliver(d, 2, 0); await waitFor(5);
    assert.match(got[4].text, /Qarz/);
    const p = (await call('POST', '/api/partner/orders', { token: saygak, body: { lines: [{ serviceId: 1 }] } })).body; await waitFor(6);
    await call('POST', `/api/partner/orders/${p.docNum}/cancel`, { token: saygak, body: { reason: 'r' } }); await waitFor(7);
    // a rejected request sends nothing
    assert.equal((await call('POST', `/api/orders/${o.docNum}/cancel`, { token: operator, body: { reason: 'again' } })).status, 409);
    status = 500;
    assert.equal((await call('POST', '/api/telegram/test', { token: admin })).status, 502);
    assert.ok((await newOrder()).docNum);
    await waitFor(9);
    config.telegram.apiBase = 'http://localhost:1';
    assert.ok((await newOrder()).docNum);
  } finally {
    Object.assign(config.telegram, { token: '', chatId: '' });
    fake.close();
    fake.closeAllConnections();
  }
});
