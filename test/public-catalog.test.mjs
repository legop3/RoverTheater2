import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.mjs';
import { Library, scanRoot } from '../server/library/scan.mjs';
import { Contributions } from '../server/public/contributions.mjs';
import { once } from 'node:events';

test('public listener lists opt-in originals only and checks every download against live policy', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rt2-public-'));
  const store = new Store(dir);
  const root = { id: 'public', enabled: true, path: path.join(dir, 'library') };
  const service = new Contributions(store, dir);
  const library = service.library = new Library(store);
  library.mount = dir;
  library.network = { shaped: true };
  const server = service.listen(0);
  t.after(async () => {
    await service.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const get = (url, options) => fetch('http://127.0.0.1:' + server.address().port + url, options);
  const list = async (q = '') => (await get('/catalog' + q)).json();
  // Exercise real mounted reads under an isolated temporary boundary.
  const config = store.config();
  config.roots = [root, { id: 'private', enabled: true, path: path.join(dir, 'other'), mount: 'Private' }];
  store.config = () => config;
  const movies = path.join(root.path, 'Movies');
  await mkdir(movies, { recursive: true });
  await writeFile(path.join(movies, 'Café.mp4'), 'verified bytes');
  const { rows } = await scanRoot(root, dir);
  library.health.set(root.id, { online: true });
  library.health.set('private', { online: true });
  library.rows = [
    { ...rows[0], root_id: root.id },
    { ...rows[0], root_id: 'private', relative: 'secret.mp4', name: 'Private/secret.mp4' },
    { ...rows[0], root_id: root.id, relative: '.RoverTheater2-pending/file.mp4' },
    { ...rows[0], root_id: root.id, relative: '../escape.mp4' },
  ].map(row => ({ name: row.relative, ...row }));
  assert.equal((await list()).total, 0);
  const listed = { path: '', publicList: true };
  config.folders = [listed, { path: 'Private', publicList: false }, { path: 'Incoming/New', contributions: 'files' }];
  // One folder at a time: subfolders, including ones that only accept uploads, then files.
  assert.deepEqual(await list(), { folders: ['Incoming', 'Movies'], items: [], total: 0, pageSize: 50 });
  assert.deepEqual((await list('?path=incoming')).folders, ['New']);
  // Finished uploads waiting for review appear as ghosts where they will land; partial ones do not.
  const db = service.submissions.db;
  db.prepare("INSERT INTO submissions VALUES('s1','h','public','k','i','Incoming/New',1,0)").run();
  db.prepare("INSERT INTO contributors VALUES('s1','Bweeble')").run();
  for (const [id, relative, state] of [['f1','Ghost.mp4','pending'],['f2','Proposed/Inner.mp4','pending'],['f3','Partial.mp4','uploading']])
    db.prepare("INSERT INTO submission_files(id,submission,relative,size,token,state) VALUES(?,?,?,?,?,?)").run(id,'s1',relative,5,'t'+id,state);
  const ghostly = await list('?path=Incoming/New');
  assert.deepEqual([ghostly.folders, ghostly.items], [['Proposed'], [{ name: 'Ghost.mp4', size: 5, pending: true, by: 'Bweeble' }]]);
  assert.deepEqual((await list('?q=ghost')).items.map(x => [x.name, x.pending, x.id]), [['Incoming/New/Ghost.mp4', true, undefined]]);
  db.exec("DELETE FROM submission_files; DELETE FROM submissions; DELETE FROM contributors");
  const [movie] = (await list('?path=MOVIES')).items;
  assert.deepEqual([movie.name, movie.size, Number.isNaN(Date.parse(movie.modified))], ['Café.mp4', 14, false]);
  const url = '/download/' + service.catalog.id(library.rows[0]);
  assert.equal((await get(url)).status, 404);
  listed.publicDownload = true;
  // Search reaches below the open folder.
  const page = await list('?q=CAF%C3%89');
  assert.deepEqual([page.items.length, page.items[0].name], [1, 'Movies/Café.mp4']);
  assert.equal('/download/' + page.items[0].id, url);
  assert.ok(!JSON.stringify(page).includes(dir));
  const response = await get(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment.*Caf%C3%A9.mp4/);
  assert.equal(await response.text(), 'verified bytes');
  const part = await get(url, { headers: { Range: 'bytes=9-' } });
  assert.deepEqual([part.status, await part.text()], [206, 'bytes']);
  library.network.shaped = false;
  assert.equal((await get(url)).status, 503);
  library.network.shaped = true;
  listed.publicList = false;
  assert.equal((await get(url)).status, 404);
  listed.publicList = true;
  await rename(movies, path.join(dir, 'elsewhere'));
  await symlink(path.join(dir, 'elsewhere'), movies);
  const changed = await get(url);
  assert.equal(changed.status, 503);
  assert.ok(!(await changed.text()).includes(dir));
  library.rows = Array.from({length: 10001}, (_, i) => ({
    ...rows[0], root_id: root.id, relative: 'Videos/' + i + '.mp4', name: 'Videos/' + i + '.mp4',
  }));
  assert.equal((await list('?path=Videos')).items.length, 50);
  assert.equal((await list('?path=Videos&offset=10000')).items.length, 1);
  assert.equal((await get(url)).status, 404);
});

test('folder sharing and public access settings persist independently', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rt2-public-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, {recursive:true, force:true}); });
  const config = store.config();
  assert.deepEqual(config.folders, []);
  config.folders = [{ path: 'Movies', shared: false, publicList: true, publicDownload: true }, { path: 'Movies/Private', publicList: false }];
  store.saveConfig(config);
  assert.deepEqual(store.config().folders, config.folders);
  config.folders.push({ path: 'movies', shared: true });
  assert.throws(() => store.saveConfig(config), /Duplicate folder/);
});
