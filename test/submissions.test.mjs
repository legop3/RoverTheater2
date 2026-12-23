import { useMedia } from './media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import http from 'node:http';
import { put } from './submit-fixture.mjs';

const config = { destinations: [{ path: 'Films' }], limitFileSize: true, maxFileMB: 1 };
test('an upload is checked against its folder, subfolder policy and file size', async () => {
  const { checkUpload } = await import('../server/public/manifest.mjs');
  assert.equal(
    checkUpload({ folder: 'Films', path: 'Family/a.mp4', size: 600000 }, config),
    'Family/a.mp4',
  );
  assert.throws(
    () => checkUpload({ folder: 'Films', path: 'a.mp4', size: 1000001 }, config),
    /exceeds/,
  );
  assert.equal(
    checkUpload(
      { folder: 'Films', path: 'a.mp4', size: 1000001 },
      { ...config, limitFileSize: false },
    ),
    'a.mp4',
  );
  assert.equal(checkUpload({ folder: 'Films', path: 'a.txt', size: 1 }, config), 'a.txt');
  assert.throws(() => checkUpload({ folder: 'Films', path: '.hidden', size: 1 }, config));
  assert.throws(() => checkUpload({ folder: 'Films', path: '../a.mp4', size: 1 }, config));
  assert.equal(
    checkUpload({ folder: 'Films/Old', path: 'Family/a.mp4', size: 1 }, config),
    'Family/a.mp4',
  );
  assert.throws(
    () => checkUpload({ folder: 'Private', path: 'a.mp4', size: 1 }, config),
    /destination/,
  );
});

test('public uploads land in their folder under the marker, accept any file and leave nothing when cut', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-submission-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const folder = path.join(dir, 'Movies');
  await fs.mkdir(folder);
  useMedia(dir);
  const { Store } = await import('../server/store.mjs');
  const { Contributions } = await import('../server/public/contributions.mjs');
  const data = path.join(dir, 'app');
  const store = new Store(data);
  const c = store.config();
  c.roots = [{ id: 'movies', enabled: true, path: dir + '/Movies' }];
  c.contributions = { ...c.contributions, limitFileSize: true, maxFileMB: 1 };
  store.saveConfig(c);
  // The library's last scan found its storage writable.
  const owner = new Contributions(store, data, {
    library: { writable: () => true, scan: async () => {}, waiting: new Map() },
  });
  const server = owner.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await owner.close();
    store.close();
  });
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/files';
  const staged = async () =>
    (await fs.readdir(folder, { recursive: true })).filter((n) => n.endsWith('.part')).length;
  // Any bytes are accepted and wait under the marker; the review is the check.
  await put(endpoint, { path: 'Nested/notes.txt' }, Buffer.from('onetwo'));
  assert.equal(
    await fs.readFile(path.join(folder, 'Nested/notes.txt.rt2-pending'), 'utf8'),
    'onetwo',
  );
  assert.equal(await staged(), 0);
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
  await put(endpoint, { path: 'Albums/song.wav' }, wav);
  assert.deepEqual(await fs.readFile(path.join(folder, 'Albums/song.wav.rt2-pending')), wav);
  assert.equal(await staged(), 0);
  // A second file of the same name does not replace the waiting one.
  await assert.rejects(
    put(endpoint, { path: 'Albums/song.wav' }, Buffer.concat([wav, Buffer.alloc(8)])),
    { status: 409 },
  );
  assert.deepEqual(await fs.readFile(path.join(folder, 'Albums/song.wav.rt2-pending')), wav);
  // A connection that drops part way leaves no file.
  await new Promise((resolve) => {
    const req = http.request(endpoint + '?path=cut.wav', {
      method: 'PUT',
      headers: { 'content-length': String(wav.length) },
    });
    req.on('error', () => {});
    req.on('close', resolve);
    req.write(wav.subarray(0, 100), () => setTimeout(() => req.destroy(), 300));
  });
  for (let i = 0; i < 100 && owner.uploads.active.size; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(owner.uploads.active.size, 0);
  assert.equal(await staged(), 0);
  await assert.rejects(fs.stat(path.join(folder, 'cut.wav.rt2-pending')));
  // Any folder of a writable library takes uploads. Refusals: a file over the limit, another method.
  await fs.mkdir(path.join(folder, 'Other'));
  await put(endpoint, { path: 'b.mp4', folder: 'Other' }, Buffer.from('b'));
  await fs.stat(path.join(folder, 'Other', 'b.mp4.rt2-pending'));
  await assert.rejects(put(endpoint, { path: 'big.mp4' }, Buffer.alloc(1000001)), /exceeds/);
  assert.equal((await fetch(endpoint + '?path=a.mp4', { method: 'POST', body: 'x' })).status, 405);
});
