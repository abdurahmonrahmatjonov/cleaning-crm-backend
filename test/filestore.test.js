import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../src/utils/fileStore.js';

test('disk store: round trip, missing file is null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-files-'));
  const s = createFileStore({ bucket: '' }, dir);
  await s.put('k', Buffer.from([0, 255, 1]));
  assert.deepEqual(await s.get('k'), Buffer.from([0, 255, 1]));
  assert.equal(await s.get('nope'), null);
});

test('bucket store: signed path-style requests; refusals become 502', async () => {
  const objects = new Map();
  let deny = false;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (deny || !req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) return res.writeHead(403).end();
      if (req.method === 'PUT') { objects.set(req.url, Buffer.concat(chunks)); return res.end(); }
      return objects.has(req.url) ? res.end(objects.get(req.url)) : res.writeHead(404).end();
    });
  }).listen(0);
  const s = createFileStore({ bucket: 'b', endpoint: `http://localhost:${srv.address().port}/`, region: 'auto', accessKeyId: 'a', secretAccessKey: 's' }, '');
  await s.put('k', Buffer.from([0, 255, 1]));
  assert.deepEqual([...objects.keys()], ['/b/chat/k']);
  assert.deepEqual(await s.get('k'), Buffer.from([0, 255, 1]));
  assert.equal(await s.get('nope'), null);
  deny = true;
  await assert.rejects(s.put('k', Buffer.from('x')), { status: 502 });
  srv.close();
  srv.closeAllConnections();
});
