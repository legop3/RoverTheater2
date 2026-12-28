import { useMedia } from '../../fixtures/media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Library changes are plain file calls (PLAN.md step 61). One media folder for
// the file: where libraries may be is fixed when the server modules load.
const media = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-changes-'));
useMedia(media);
test.after(() => fs.rm(media, { recursive: true, force: true }));
test('folders list by page, and moves, renames, deletes and restores never replace a file', async (t) => {
  const mount = path.join(media, 'changes');
  for (const folder of ['Movies/Family', 'Other'])
    await fs.mkdir(path.join(mount, folder), { recursive: true });
  for (const name of ['a.mp4', 'b.mp4', 'c.mp4'])
    await fs.writeFile(path.join(mount, 'Movies', name), name);
  await fs.mkdir(path.join(mount, 'Movies', '.rovertheater2-trash'));
  const { Library } = await import('../../../server/library/library.mjs');
  const { Store } = await import('../../../server/app/store.mjs');
  const { LibraryChanges } = await import('../../../server/library/changes.mjs');
  const roots = [
    { id: 'here', enabled: true, mount: '', path: mount + '/Movies' },
    { id: 'other', enabled: true, mount: 'Other', path: mount + '/Other' },
  ];
  const store = new Store(mount);
  t.after(() => store.close());
  store.config = () => ({ roots, storage: [] });
  const library = new Library(store);
  await library.scan();
  const read = (name) => fs.readFile(path.join(mount, name), 'utf8');
  const exists = (name) =>
    fs.stat(path.join(mount, name)).then(
      () => true,
      () => false,
    );

  // Pages by name; hidden folders are not listed.
  const first = await library.directory('here', '', { limit: 2 });
  assert.deepEqual(
    first.items.map((x) => x.name),
    ['Family', 'a.mp4'],
  );
  assert.equal(first.next, 'a.mp4');
  assert.deepEqual(
    (await library.directory('here', '', { after: first.next, limit: 2 })).items.map((x) => x.name),
    ['b.mp4', 'c.mp4'],
  );
  assert.deepEqual(await library.directory('here', 'Missing'), { items: [], next: null });

  await library.createFolder('here', '', 'New');
  await assert.rejects(library.createFolder('here', '', 'New'), /already/);
  await assert.rejects(library.createFolder('here', '', '.hidden'));

  await library.renameFile('here', '', 'a.mp4', 'A.mp4');
  assert.equal(await read('Movies/A.mp4'), 'a.mp4');
  await assert.rejects(library.renameFile('here', '', 'b.mp4', 'c.mp4'), /already/);
  assert.equal(await read('Movies/c.mp4'), 'c.mp4');
  const batch = await library.renameBatch('here', '', [
    { name: 'b.mp4', newName: 'B.mp4' },
    { name: 'c.mp4', newName: 'B.mp4' },
  ]);
  assert.deepEqual(
    batch.results.map((r) => r.ok),
    [true, false],
  );

  const ops = new LibraryChanges(library);
  await ops.start({ root: 'here', action: 'move', source: 'B.mp4', destination: 'Family/B.mp4' });
  assert.equal(await read('Movies/Family/B.mp4'), 'b.mp4');
  await assert.rejects(
    ops.start({ root: 'here', action: 'move', source: 'Family', destination: 'Family/Inner' }),
    /outside/,
  );
  // Between libraries: the file arrives in the other one and leaves this one.
  await ops.start({
    root: 'here',
    action: 'move',
    source: 'c.mp4',
    destination: 'c.mp4',
    targetRoot: 'other',
  });
  assert.equal(await read('Other/c.mp4'), 'c.mp4');
  assert.equal(await exists('Movies/c.mp4'), false);
  await assert.rejects(
    ops.start({ root: 'here', action: 'move', source: 'A.mp4', destination: 'Family/B.mp4' }),
    /already/,
  );

  // Delete goes to the hidden trash; Activity lists it and restores it, parent folder too.
  await ops.start({ root: 'here', action: 'trash', source: 'Family/B.mp4' });
  await ops.start({ root: 'here', action: 'trash', source: 'Family' });
  assert.equal(await exists('Movies/Family'), false);
  const deleted = await ops.activity();
  assert.deepEqual(
    deleted.map((x) => [x.title, x.actions]),
    [
      ['Delete Family', ['restore']],
      ['Delete Family/B.mp4', ['restore']],
    ],
  );
  await ops.act(deleted[1].id, 'restore');
  assert.equal(await read('Movies/Family/B.mp4'), 'b.mp4');
  await assert.rejects(ops.act(deleted[0].id, 'restore'), /already/);
  assert.deepEqual(
    (await ops.activity()).map((x) => x.title),
    ['Delete Family'],
  );

  // A read-only library refuses changes.
  library.health.set('here', { ...library.health.get('here'), writable: false });
  await assert.rejects(ops.start({ root: 'here', action: 'trash', source: 'A.mp4' }), /read-only/);
  await assert.rejects(library.createFolder('here', '', 'Again'), /read-only/);
});

test('copying a file from elsewhere writes it beside a hidden part file and cancels', async (t) => {
  const mount = path.join(media, 'copy');
  await fs.mkdir(path.join(mount, 'Movies'), { recursive: true });
  const { Library } = await import('../../../server/library/library.mjs');
  const { Store } = await import('../../../server/app/store.mjs');
  const { LibraryChanges } = await import('../../../server/library/changes.mjs');
  const root = { id: 'here', enabled: true, path: mount + '/Movies' };
  const store = new Store(mount);
  t.after(() => store.close());
  store.config = () => ({ roots: [root], storage: [] });
  const library = new Library(store);
  await library.scan();

  // Kubo's media URL on loopback, as library.open returns it. "stall" sends part and waits.
  const good = Buffer.alloc(300000, 0x41);
  let release, stalled;
  const server = http.createServer(async (req, res) => {
    res.writeHead(200, { 'content-length': good.length });
    if (req.url !== '/stall') return res.end(good);
    res.write(good.subarray(0, 1000));
    stalled();
    await new Promise((r) => {
      release = r;
    });
    res.end(good.subarray(1000));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  library.network = {
    play: async (cid) => ({
      path: 'http://127.0.0.1:' + server.address().port + '/' + cid,
      cid,
      release() {},
    }),
  };
  library.shared = () => [
    { name: 'Away/Good.mp4', size: good.length, cid: 'good' },
    { name: 'Stall.mp4', size: good.length, cid: 'stall' },
  ];
  const entry = (relative, cid) => ({
    kind: 'entry',
    relative,
    size: good.length,
    cid,
    prefer: 'cid:' + cid,
  });
  const ops = new LibraryChanges(library);
  const copy = (id) => ops.copies.get(id);
  const done = async (id) => {
    while (copy(id).state === 'running') await new Promise((r) => setTimeout(r, 10));
  };

  const copied = await ops.start({
    action: 'copy',
    root: 'here',
    entry: entry('Away/Good.mp4', 'good'),
    destination: 'Away/Good.mp4',
  });
  await done(copied.id);
  assert.equal(copy(copied.id).state, 'done', copy(copied.id).error);
  assert.ok((await fs.readFile(path.join(mount, 'Movies', 'Away', 'Good.mp4'))).equals(good));
  // Copying again never replaces the file now here.
  const again = await ops.start({
    action: 'copy',
    root: 'here',
    entry: entry('Away/Good.mp4', 'good'),
    destination: 'Away/Good.mp4',
  });
  await done(again.id);
  assert.match(copy(again.id).error, /already/);

  const blocked = new Promise((r) => {
    stalled = r;
  });
  const slow = await ops.start({
    action: 'copy',
    root: 'here',
    entry: entry('Stall.mp4', 'stall'),
    destination: 'Stall.mp4',
  });
  await blocked;
  assert.deepEqual((await ops.activity()).find((x) => x.id === slow.id).actions, ['cancel']);
  await ops.act(slow.id, 'cancel');
  release();
  await done(slow.id);
  assert.equal(copy(slow.id).state, 'cancelled');
  assert.deepEqual((await fs.readdir(path.join(mount, 'Movies'))).sort(), ['Away']);
});
