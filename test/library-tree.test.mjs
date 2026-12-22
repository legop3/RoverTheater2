import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPath, nameRows, folderPolicy, folderSettings, mergeFolders, backingRoot, contributionFolders, replayFolder, isContributionFolder } from '../server/library/tree.mjs';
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
  assert.equal(searchCatalog(library, 'movies/ocean')[0].prefer, 'local:/nas/Ocean.mp4');
});

test('folder settings inherit from the nearest folder that sets them', () => {
  const policy = folderPolicy([
    { path: 'Movies', publicList: true },
    { path: 'Movies/Private', publicList: false },
  ]);
  assert.equal(policy.file('Clip.mp4', 'publicList'), false);
  assert.equal(policy.file('movies/Ocean.mp4', 'publicList'), true);
  assert.equal(policy.file('Movies/Private/Deep/Home.mp4', 'publicList'), false);
  assert.equal(policy.file('Movies/Action/Run.mp4', 'publicList'), true);
  assert.equal(policy.file('Movies/Action/Run.mp4', 'publicDownload'), false);
  assert.equal(folderPolicy([]).file('a.mp4', 'publicList'), false);
  // A settings file holds only the known settings.
  assert.deepEqual(folderSettings({ shared: false, publicList: true }), { publicList: true });
  assert.throws(() => folderSettings({ contributions: 'everything' }), /contribution/);
  assert.throws(() => folderSettings({ publicList: 'yes' }), /publicList/);
  assert.throws(() => folderSettings([]), /Invalid folder settings/);
});

test('the first folder by path wins, and so does the first replay folder', () => {
  const { folders, errors } = mergeFolders([
    { path: 'Replays/Old', replays: true, publicList: true },
    { path: 'Movies', publicList: true },
    { path: 'movies', publicList: false },
    { path: 'Replays', replays: true },
  ]);
  assert.deepEqual(folders, [{ path: 'Movies', publicList: true }, { path: 'Replays', replays: true },
    { path: 'Replays/Old', publicList: true }]);
  assert.match(errors[0], /Replays are set to be saved in Replays and in Replays\/Old\. They go to Replays\./);
  assert.deepEqual(mergeFolders([]), { folders: [], errors: [] });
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
  assert.deepEqual([at('Movies/Animated').root.id, at('Movies/Animated').relative], ['nas', 'Animated']);
  assert.deepEqual([at('movies').root.id, at('movies').relative], ['nas', '']);
  assert.deepEqual([at('Shows/New').root.id, at('Shows/New').relative], ['top', 'Shows/New']);
  assert.throws(() => at('Clips'), /No writable library/);
  assert.throws(() => at('Movies', [...roots, { id: 'two', mount: 'Movies', path: '/two' }]), /Several writable/);
});

test('contribution and replay destinations come from folder settings', () => {
  const folders = [
    { path: 'Uploads', contributions: 'folders' },
    { path: 'Movies/Requests', contributions: 'files' },
    { path: 'Replays', replays: true },
  ];
  assert.deepEqual(contributionFolders(folders), [
    { path: 'Uploads', subfolders: true }, { path: 'Movies/Requests', subfolders: false }]);
  assert.equal(replayFolder(folders), 'Replays');
  assert.equal(replayFolder([]), null);
  assert.equal(isContributionFolder(folders, 'movies/requests'), true);
  assert.equal(isContributionFolder(folders, 'Movies'), false);
});
