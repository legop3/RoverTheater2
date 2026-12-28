import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { Store } from '../../../server/app/store.mjs';
import { Library } from '../../../server/library/library.mjs';
import { scanRoot } from '../../../server/library/scan-root.mjs';
import { Contributions } from '../../../server/public/contributions.mjs';
import { once } from 'node:events';

test("the public page lists and downloads the whole library, a peer's files included", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rt2-public-'));
  const store = new Store(dir);
  const root = { id: 'public', enabled: true, path: path.join(dir, 'library') };
  const uploads = {
    id: 'uploads',
    enabled: true,
    path: path.join(dir, 'uploads'),
    mount: 'Uploads',
  };
  const service = new Contributions(store, dir);
  const library = (service.library = new Library(store));
  library.mount = dir;
  // A peer's file plays from Kubo by CID; this stands in for the plugin's /media.
  const kubo = http.createServer((req, res) => res.end('peer bytes'));
  kubo.listen(0, '127.0.0.1');
  await once(kubo, 'listening');
  const cid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
  library.network = {
    availableItems: () => [],
    play: async (c) => ({
      path: 'http://127.0.0.1:' + kubo.address().port + '/media/' + c,
      cid: c,
      release() {},
    }),
  };
  library.sharedLibrary = {
    originals: () => [
      {
        name: 'Peer/Film.mp4',
        id: 'a'.repeat(64),
        node: 'corner',
        size: 10,
        cid,
        installation: 'Corner',
      },
    ],
  };
  const server = service.listen(0);
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => kubo.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const get = (url, options) => fetch('http://127.0.0.1:' + server.address().port + url, options);
  const list = async (q = '') => (await get('/catalog' + q)).json();
  const config = store.config();
  config.roots = [root, uploads];
  config.network.name = 'Shelf';
  store.config = () => config;
  const movies = path.join(root.path, 'Movies');
  await mkdir(movies, { recursive: true });
  await writeFile(path.join(movies, 'Café.mp4'), 'verified bytes');
  const { rows } = await scanRoot(root, dir);
  library.health.set(root.id, { online: true });
  library.health.set(uploads.id, { online: true, writable: true });
  library.rows = rows.map((row) => ({ ...row, root_id: root.id, name: row.relative }));

  // Every file here and the peer's, and the writable library's folder although it is empty.
  assert.deepEqual(await list(), {
    folders: ['Movies', 'Peer', 'Uploads'],
    items: [],
    total: 0,
    pageSize: 1000,
  });
  assert.deepEqual((await (await get('/limits')).json()).destinations, [{ path: 'Uploads' }]);
  // Uploads waiting for approval appear as ghosts where they will land.
  library.waiting.set(
    uploads.id,
    ['Uploads/Ghost.mp4', 'Uploads/Proposed/Inner.mp4'].map((name) => ({
      root_id: uploads.id,
      relative: name + '.rt2-pending',
      name: name + '.rt2-pending',
      size: 5,
    })),
  );
  const ghostly = await list('?path=Uploads');
  assert.deepEqual(
    [ghostly.folders, ghostly.items],
    [['Proposed'], [{ name: 'Ghost.mp4', size: 5, pending: true }]],
  );
  library.waiting.clear();

  const [movie] = (await list('?path=MOVIES')).items;
  assert.deepEqual(
    [movie.name, movie.size, Number.isNaN(Date.parse(movie.modified))],
    ['Café.mp4', 14, false],
  );
  // Search reaches below the open folder. Where names the installation, never the storage path.
  const page = await list('?q=CAF%C3%89');
  assert.deepEqual(
    [page.items.length, page.items[0].name, page.items[0].id, page.items[0].where],
    [1, 'Movies/Café.mp4', movie.id, 'Shelf'],
  );
  assert.ok(!JSON.stringify(page).includes(dir));
  const url = '/download/' + movie.id;
  const response = await get(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment.*Caf%C3%A9.mp4/);
  assert.equal(await response.text(), 'verified bytes');
  const part = await get(url, { headers: { Range: 'bytes=9-' } });
  assert.deepEqual([part.status, await part.text()], [206, 'bytes']);

  // The peer's file streams through Kubo.
  const [film] = (await list('?path=Peer')).items;
  assert.equal(film.where, 'Corner');
  const peer = await get('/download/' + film.id);
  assert.deepEqual([peer.status, await peer.text()], [200, 'peer bytes']);
  assert.equal((await get('/download/' + 'f'.repeat(64))).status, 404);

  library.rows = Array.from({ length: 10001 }, (_, i) => ({
    ...rows[0],
    root_id: root.id,
    relative: 'Videos/' + i + '.mp4',
    name: 'Videos/' + i + '.mp4',
  }));
  assert.equal((await list('?path=Videos')).items.length, 1000);
  assert.equal((await list('?path=Videos&offset=10000')).items.length, 1);
});
