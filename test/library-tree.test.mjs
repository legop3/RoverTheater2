import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPath, nameRows, folderPolicy, validateFolders } from '../server/library/tree.mjs';
import { folderPlaylist, searchCatalog } from '../server/library/catalog.mjs';
import { defaultConfig, validateConfig } from '../server/config.mjs';

test('mount folders are validated relative tree paths', () => {
  assert.equal(mountPath(undefined), '');
  assert.equal(mountPath('/Movies/Animated/'), 'Movies/Animated');
  for (const bad of ['../x', 'a/../b', 'a//b', '.hidden', 'Movies/.RoverTheater2-pending', 7])
    assert.throws(() => mountPath(bad));
  const config = defaultConfig();
  config.roots[0].mount = 'Movies';
  assert.equal(validateConfig(config).roots[0].mount, 'Movies');
  delete config.roots[0].mount;
  assert.equal(validateConfig(config).roots[0].mount, '');
});

test('files are named by their tree path and libraries mounted together form one folder', () => {
  const roots = [{ id: 'nas', mount: 'Movies' }, { id: 'disk', mount: 'Movies' }, { id: 'top', mount: '' }];
  const rows = nameRows([
    { root_id: 'nas', relative: 'Ocean.mp4', path: '/nas/Ocean.mp4', size: 1 },
    { root_id: 'disk', relative: 'Animated/Wall-E.mp4', path: '/disk/Animated/Wall-E.mp4', size: 2 },
    { root_id: 'top', relative: 'Clips/Cat.mp4', path: '/top/Clips/Cat.mp4', size: 3 },
  ], roots);
  assert.deepEqual(rows.map((r) => r.name), ['Movies/Ocean.mp4', 'Movies/Animated/Wall-E.mp4', 'Clips/Cat.mp4']);
  const library = { local: () => rows, shared: () => [], remoteOriginals: () => [] };
  const folder = folderPlaylist('folder movies', library, null, () => 0.5).map((x) => x.relative).sort();
  assert.deepEqual(folder, ['Movies/Animated/Wall-E.mp4', 'Movies/Ocean.mp4']);
  assert.equal(searchCatalog(library, [], 'movies/ocean')[0].path, '/nas/Ocean.mp4');
});

test('folder settings inherit from the nearest folder that sets them', () => {
  const policy = folderPolicy([
    { path: '', shared: false },
    { path: 'Movies', shared: true, publicList: true },
    { path: 'Movies/Private', publicList: false },
  ]);
  assert.equal(policy.file('Clip.mp4', 'shared'), false);
  assert.equal(policy.file('movies/Ocean.mp4', 'shared'), true);
  assert.equal(policy.file('Movies/Private/Home.mp4', 'shared'), true);
  assert.equal(policy.file('Movies/Private/Deep/Home.mp4', 'publicList'), false);
  assert.equal(policy.file('Movies/Action/Run.mp4', 'publicList'), true);
  assert.equal(policy.file('Movies/Action/Run.mp4', 'publicDownload'), false);
  assert.equal(folderPolicy([]).file('a.mp4', 'shared'), true);
  assert.throws(() => validateFolders([{ path: 'A', replays: true }, { path: 'B', replays: true }]), /one replay folder/);
  assert.throws(() => validateFolders([{ path: 'A', contributions: 'everything' }]), /contribution/);
});
