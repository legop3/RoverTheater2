import { useMedia } from '../../fixtures/media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { put } from '../../fixtures/submit-fixture.mjs';
test('operator uploads go to any writable folder and publish without review', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-operator-upload-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const folder = path.join(dir, 'Movies');
  await fs.mkdir(path.join(folder, 'Shorts: 2026'), { recursive: true });
  useMedia(dir);
  const http = await import('node:http');
  const { Store } = await import('../../../server/app/store.mjs');
  const { Contributions } = await import('../../../server/public/contributions.mjs');
  const data = path.join(dir, 'app');
  const store = new Store(data);
  const c = store.config();
  c.roots = [{ id: 'movies', enabled: true, mount: 'Films', path: dir + '/Movies' }];
  store.saveConfig(c);
  // The library's last scan found its storage writable.
  const owner = new Contributions(store, data, {
    library: { writable: () => true, scan: async () => {}, waiting: new Map() },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    owner.upload(req, res, url.searchParams, url.pathname.startsWith('/api/'));
  });
  server.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await owner.close();
    store.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const create = (path, operator) =>
    put(
      origin + (operator ? '/api/files' : '/files'),
      { folder: 'Films/Shorts: 2026', path },
      Buffer.from('abc'),
    ).then(
      () => 201,
      (e) => e.status,
    );
  // A contributor's upload goes into any writable folder and waits for approval.
  assert.equal(await create('a.mp4', false), 201);
  assert.equal(
    await fs.readFile(path.join(folder, 'Shorts: 2026', 'a.mp4.rt2-pending'), 'utf8'),
    'abc',
  );
  // Any file is accepted (PLAN.md 1.5 item 2).
  assert.equal(await create('notes.txt', true), 201);
  assert.equal(await fs.readFile(path.join(folder, 'Shorts: 2026', 'notes.txt'), 'utf8'), 'abc');
  const wav = Buffer.alloc(44 + 8000, 128);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  await put(origin + '/api/files', { folder: 'Films/Shorts: 2026', path: 'clip.wav' }, wav);
  // Published under its own name before the response.
  assert.deepEqual(await fs.readFile(path.join(folder, 'Shorts: 2026', 'clip.wav')), wav);
  await assert.rejects(
    put(origin + '/api/files', { folder: 'Films/Shorts: 2026', path: 'clip.wav' }, wav),
    { status: 409 },
  );
});
