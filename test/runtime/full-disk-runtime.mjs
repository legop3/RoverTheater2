// Only the acceptance container mounts a fresh, strictly bounded tmpfs here.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { put } from '../fixtures/submit-fixture.mjs';
import { Store } from '../../server/app/store.mjs';
import { Contributions } from '../../server/public/contributions.mjs';

assert.equal(process.env.RT2_DISPOSABLE_FULL_DISK, '1');
const mount = await fs.statfs('/media');
assert.equal(mount.type, 0x01021994, 'requires a tmpfs');
assert.equal(mount.blocks * mount.bsize, 8 * 1024 * 1024);
assert.deepEqual(await fs.readdir('/media'), []);
const root = '/media/Movies';
await fs.mkdir(root);
const original = randomBytes(4096);
await fs.writeFile(root + '/Original.wav', original, { flag: 'wx' });
const data = await fs.mkdtemp('/tmp/rt2-full-');
const store = new Store(data);
const config = store.config();
config.roots = [{ id: 'films', enabled: true, path: root }];
store.saveConfig(config);
// The library's last scan found its storage writable.
const owner = new Contributions(store, data, {
  library: { writable: () => true, scan: async () => {}, waiting: new Map() },
});
const server = owner.listen(0);
await once(server, 'listening');
const endpoint = 'http://127.0.0.1:' + server.address().port + '/files';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const body = randomBytes(4 * 1024 * 1024 + 512 * 1024);
try {
  // Another program has filled the disk: the upload fails with the disk's error and leaves nothing.
  const disk = await fs.statfs(root);
  await fs.writeFile('/media/filler', Buffer.alloc(disk.bavail * disk.bsize - 1024 * 1024), {
    flag: 'wx',
  });
  await assert.rejects(put(endpoint, { path: 'Incoming.wav' }, body), { status: 503 });
  assert.match(owner.lastUploadError, /ENOSPC|No space left/i);
  assert.deepEqual((await fs.readdir(root)).sort(), ['Original.wav']);
  console.log('PASS full disk: the upload is refused with the disk error, nothing left behind');
  await fs.unlink('/media/filler');
  await put(endpoint, { path: 'Incoming.wav' }, body);
  assert.equal(digest(await fs.readFile(root + '/Incoming.wav.rt2-pending')), digest(body));
  assert.deepEqual(await fs.readFile(root + '/Original.wav'), original);
  assert.deepEqual((await fs.readdir(root)).sort(), ['Incoming.wav.rt2-pending', 'Original.wav']);
  console.log(
    'PASS upload sent again after space returned, original unchanged, SHA-256',
    digest(body),
  );
} finally {
  server.close();
  server.closeAllConnections();
  await owner.close();
  store.close();
}
