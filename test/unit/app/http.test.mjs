// The shared HTTP toolkit used by the operator, public and peer listeners.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { router, failure, serveAsset, mediaRange } from '../../../server/app/http.mjs';

test('routes dispatch by method and path, with JSON bodies and error statuses', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-http-'));
  await fs.writeFile(path.join(dir, 'index.html'), '<p>ok</p>');
  await fs.writeFile(path.join(os.tmpdir(), 'rt2-http-secret.html'), 'secret');
  const server = http.createServer(
    router(
      {
        'GET /value': ({ query }) => ({ q: query.get('q') }),
        'POST /echo': async ({ body }) => body(),
        'GET /gone': () => {
          throw failure(410, 'Gone');
        },
        'GET /broken': () => {
          throw Error('Bad input');
        },
      },
      ({ req, res, url }) => serveAsset(req, res, dir, url.pathname),
    ),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    return fs.rm(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async (p, o) => {
    const r = await fetch(base + p, o);
    return [r.status, await r.text()];
  };
  assert.deepEqual(await get('/value?q=x'), [200, '{"q":"x"}']);
  assert.deepEqual(
    await get('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    }),
    [200, '{"a":1}'],
  );
  assert.equal((await get('/echo', { method: 'POST', body: '{"a":1}' }))[0], 415);
  assert.deepEqual(await get('/gone'), [410, '{"error":"Gone"}']);
  assert.deepEqual(await get('/broken'), [400, '{"error":"Bad input"}']);
  assert.deepEqual(await get('/index.html'), [200, '<p>ok</p>']);
  assert.equal((await get('/../rt2-http-secret.html'))[0], 404);
  assert.equal((await get('/%2e%2e/rt2-http-secret.html'))[0], 404);
  assert.equal((await get('/missing.js'))[0], 404);
});

test('byte ranges are single and bounded', () => {
  assert.equal(mediaRange(undefined, 10).status, 200);
  assert.deepEqual([mediaRange('bytes=2-4', 10).start, mediaRange('bytes=2-4', 10).end], [2, 4]);
  assert.equal(mediaRange('bytes=-3', 10).start, 7);
  assert.equal(mediaRange('bytes=0-1,3-4', 10), null);
  assert.equal(mediaRange('bytes=20-', 10), null);
});
