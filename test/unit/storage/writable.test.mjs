import { useMedia } from '../../fixtures/media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test("a library is writable when its storage accepts the scan's test write; otherwise it says why", async (t) => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-writable-'));
  for (const folder of ['Movies', 'Locked']) await fs.mkdir(path.join(mount, folder));
  await fs.writeFile(path.join(mount, 'Movies', 'a.mp4'), 'a');
  // A folder nobody may write into (root ignores permissions, so it is skipped then).
  await fs.chmod(path.join(mount, 'Locked'), 0o555);
  t.after(async () => {
    await fs.chmod(path.join(mount, 'Locked'), 0o755);
    await fs.rm(mount, { recursive: true, force: true });
  });
  useMedia(mount);
  const { Library } = await import('../../../server/library/library.mjs');
  const { Store } = await import('../../../server/app/store.mjs');
  const roots = [
    { id: 'open', enabled: true, mount: '', path: mount + '/Movies' },
    { id: 'locked', enabled: true, mount: 'Locked', path: mount + '/Locked' },
  ];
  const store = new Store(mount);
  t.after(() => store.close());
  store.config = () => ({ roots, storage: [] });
  const library = new Library(store);
  assert.equal(library.writable(roots[0]), false, 'not writable before a scan has checked');
  await library.scan();
  assert.equal(library.writable(roots[0]), true);
  assert.equal(library.health.get('open').readOnly, null);
  assert.deepEqual(
    await fs.readdir(path.join(mount, 'Movies')),
    ['a.mp4'],
    'the test write leaves nothing',
  );
  if (process.getuid() === 0) return;
  assert.equal(library.writable(roots[1]), false);
  assert.match(library.health.get('locked').readOnly, /^The storage refused a test write: /);
  assert.equal(library.health.get('locked').online, true, 'a read-only library still lists');
  assert.equal((await library.filesystem('locked')).writable, false);
  const dav = {
    id: 'dav',
    enabled: true,
    remote: { protocol: 'webdav', url: 'https://nas.example/', folder: 'Movies' },
  };
  assert.deepEqual(await library.checkWrites(dav), {
    writable: false,
    readOnly: 'This kind of storage is read-only',
  });
});
