import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPath, nameRows, backingRoot } from '../../../server/library/tree.mjs';
import { folderPlaylist } from '../../../server/library/catalog/folders.mjs';
import { searchCatalog } from '../../../server/library/catalog/search.mjs';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';

test('mount folders are validated relative tree paths', () => {
  assert.equal(mountPath(undefined), '');
  assert.equal(mountPath('/Movies/Animated/'), 'Movies/Animated');
  for (const bad of ['../x', 'a/../b', 'a//b', '.hidden', 'Movies/.RoverTheater2-pending', 7])
    assert.throws(() => mountPath(bad));
  const config = defaultConfig();
  config.roots = [{ id: 'films', path: '/media/films', mount: '', enabled: true }];
  config.roots[0].mount = 'Movies';
  assert.equal(validateConfig(config).roots[0].mount, 'Movies');
  delete config.roots[0].mount;
  assert.equal(validateConfig(config).roots[0].mount, '');
});

test('files are named by their tree path and libraries mounted together form one folder', () => {
  const roots = [
    { id: 'nas', mount: 'Movies' },
    { id: 'disk', mount: 'Movies' },
    { id: 'top', mount: '' },
  ];
  const rows = nameRows(
    [
      { root_id: 'nas', relative: 'Ocean.mp4', path: '/nas/Ocean.mp4', size: 1 },
      {
        root_id: 'disk',
        relative: 'Animated/Wall-E.mp4',
        path: '/disk/Animated/Wall-E.mp4',
        size: 2,
      },
      { root_id: 'top', relative: 'Clips/Cat.mp4', path: '/top/Clips/Cat.mp4', size: 3 },
    ],
    roots,
  );
  assert.deepEqual(
    rows.map((r) => r.name),
    ['Movies/Ocean.mp4', 'Movies/Animated/Wall-E.mp4', 'Clips/Cat.mp4'],
  );
  const library = { local: () => rows, shared: () => [], remoteOriginals: () => [] };
  const folder = folderPlaylist('folder movies', library, null, () => 0.5)
    .map((x) => x.relative)
    .sort();
  assert.deepEqual(folder, ['Movies/Animated/Wall-E.mp4', 'Movies/Ocean.mp4']);
  assert.equal(searchCatalog(library, 'movies/ocean')[0].prefer, 'local:/nas/Ocean.mp4');
});

test('new files land in the one writable library mounted deepest above the folder', () => {
  const roots = [
    { id: 'top', mount: '', path: '/media' },
    { id: 'nas', mount: 'Movies', path: '/nas' },
    { id: 'ro', mount: 'Movies', remote: { protocol: 'smb' } },
    { id: 'web', mount: 'Clips', remote: { protocol: 'webdav' } },
  ];
  // Writable as the last scan found it: the SMB share refused the test write.
  const writable = (r) => ['top', 'nas', 'two'].includes(r.id);
  const at = (folder, list = roots) => backingRoot(list, folder, writable);
  assert.deepEqual(
    [at('Movies/Animated').root.id, at('Movies/Animated').relative],
    ['nas', 'Animated'],
  );
  assert.deepEqual([at('movies').root.id, at('movies').relative], ['nas', '']);
  assert.deepEqual([at('Shows/New').root.id, at('Shows/New').relative], ['top', 'Shows/New']);
  assert.throws(() => at('Clips'), /No writable library/);
  assert.throws(
    () => at('Movies', [...roots, { id: 'two', mount: 'Movies', path: '/two' }]),
    /Several writable/,
  );
});

test('the replay folder is one tree path in the configuration, or none', () => {
  const c = defaultConfig();
  assert.equal(validateConfig(c).replayFolder, null);
  assert.equal(
    validateConfig({ ...c, replayFolder: '/Replays/Rovers/' }).replayFolder,
    'Replays/Rovers',
  );
  assert.equal(validateConfig({ ...c, replayFolder: '' }).replayFolder, '');
  assert.throws(() => validateConfig({ ...c, replayFolder: '../x' }));
});
