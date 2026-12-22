// Runs in the theater image beside the mount helper and real SMB, NFS, WebDAV,
// SFTP and FTP servers and a host folder (lab/run.py, mounts stage). The
// helper mounts every library; the theater uses each as an ordinary folder:
// browse, scan, read, publish without replacing, move, rename, trash, restore.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from '../server/store.mjs';
import { cacheLocation } from '../server/config.mjs';
import { Library } from '../server/library/scan.mjs';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { Contributions } from '../server/public/contributions.mjs';
import { LibraryOperations } from '../server/jobs/kinds/library.mjs';
import { Mounts, isMounted, hostBrowse } from '../server/storage/mounts.mjs';
import { browse } from '../server/storage/remote.mjs';
import { submitFixture, checkFolders, checkTransfer } from './submit-fixture.mjs';

const dir = '/tmp/rt2-mounts-runtime';
const store = new Store(dir);
const smb = { protocol: 'smb', host: 'smb-fixture', share: '', folder: '', user: 'guest', domain: '', password: '' };
const nfs = { protocol: 'nfs', host: 'nfs-fixture', export: '', folder: '', version: 3, port: 0, mountPort: 0 };
const remotes = {
  'smb-ro': { ...smb, share: 'Media', folder: 'Movies' },
  smb: { ...smb, share: 'Writable' },
  nfs: { ...nfs, export: '/tmp/fixture' },
  host: { protocol: 'host', folder: '/Movies', mount: '/' },
  dav: { protocol: 'webdav', url: 'http://dav-fixture:8080/', folder: 'Movies', user: '', password: '' },
  ftp: { protocol: 'ftp', host: 'nfs-fixture', port: 18884, folder: 'Movies', user: 'test', password: 'secret' },
  sftp: { protocol: 'sftp', host: 'nfs-fixture', port: 2222, folder: 'Movies', user: 'test', password: 'secret',
    hostKey: process.env.RT2_SFTP_HOST_KEY },
};
const writable = ['smb', 'nfs', 'host'];
const retry = async (work, seconds = 30) => {
  for (let i = 0; ; i++) {
    try { return await work(); } catch (e) { if (i >= seconds) throw e; await sleep(1000); }
  }
};
let storage, upload, contributions;
try {
  // The picker lists shares, exports and folders before anything is mounted.
  assert.ok((await retry(() => browse(smb))).items.some((x) => x.name === 'Media'));
  const exports = await retry(() => browse(nfs));
  assert.deepEqual(exports.items.map((x) => x.remote.export), ['/tmp/fixture']);
  assert.ok((await browse(exports.items[0].remote)).items.some((x) => x.name === 'Movies'));
  assert.ok((await retry(() => browse({ ...remotes.dav, folder: '' }))).items.some((x) => x.name === 'Movies'));
  const host = await retry(() => hostBrowse('/'));
  assert.ok(host.entries.some((x) => x.name === 'Movies'), JSON.stringify(host));
  assert.equal((await hostBrowse('/Movies')).writable, true);
  console.log('PASS picker: SMB shares, NFS exports, WebDAV folders and host folders');

  const c = store.config();
  c.roots = Object.entries(remotes).map(([id, remote]) => ({ id, remote, mount: id, enabled: true }));
  c.roots.push({ id: 'missing', remote: { ...smb, host: 'missing-fixture', share: 'Media' }, mount: 'missing', enabled: true });
  store.saveConfig(c);
  const roots = store.config().roots;
  const mounts = new Mounts(store);
  // Every library is mounted within two minutes, or the test says which is not and why.
  const settle = async (wanted, seconds = 120) => {
    for (let i = 0; ; i++) {
      await mounts.tick();
      const waiting = [];
      for (const r of wanted) await mounts.ready(r).catch((e) => waiting.push(r.id + ': ' + e.message));
      if (!waiting.length) return;
      if (i >= seconds) throw Error('Not mounted: ' + waiting.join('; '));
      await sleep(1000);
    }
  };
  await settle(roots.filter((r) => r.id !== 'missing'));
  await assert.rejects(mounts.ready(roots.find((r) => r.id === 'missing')), /Cannot mount|Mounting/);
  console.log('PASS mounted: ' + Object.keys(remotes).join(', '));

  storage = new MediaStorage(store, dir);
  await storage.init(dir);
  const library = new Library(store, { storage, mounts });
  await library.scan();
  for (const r of roots.filter((x) => x.id !== 'missing')) {
    const health = library.health.get(r.id);
    assert.equal(health.online, true, r.id + ' ' + JSON.stringify(health));
    assert.equal(library.writable(r), writable.includes(r.id), r.id + ' ' + health.readOnly);
    const row = library.rows.find((x) => x.root_id === r.id && x.relative.endsWith('test.mp4'));
    if (r.id === 'smb') continue;
    assert.ok(row, r.id + ' has its test file');
    assert.equal(await fs.readFile(row.path, 'utf8'), 'test-media-bytes', r.id);
  }
  assert.match(library.health.get('smb-ro').readOnly, /refused a test write/);
  assert.equal(library.health.get('dav').readOnly, 'This kind of storage is read-only');
  assert.equal(library.health.get('missing').online, false);
  console.log('PASS scanned and read every library; SMB, NFS and host folders are writable');

  const media = dir + '/clip.mp4';
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p', '-y', media]);
  const payload = await fs.readFile(media);
  const ops = new LibraryOperations(library);
  contributions = new Contributions(store, dir, { storage, library, operations: ops });
  library.contributions = contributions;
  upload = contributions.listen(0);
  await new Promise((resolve) => upload.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + upload.address().port;
  for (const id of writable) {
    const at = (relative) => library.rows.find((x) => x.root_id === id && x.relative === relative);
    await checkFolders(library, id);
    // A public upload waits in its folder, publishes on approval and never replaces a file.
    await library.setFolder(id, { contributions: 'folders' });
    const send = () => submitFixture(origin, 'Incoming/clip.mp4', payload, id)
      .catch((error) => { throw Error(contributions.lastUploadError || error.message); });
    const review = (action) => contributions.review([{ root: id, path: 'Incoming/clip.mp4.rt2-pending' }], action).then(([r]) => r);
    await send();
    await library.scan();
    assert.ok((await review('approve')).ok);
    assert.deepEqual(await fs.readFile(at('Incoming/clip.mp4').path), payload);
    await send();
    await library.scan();
    assert.match((await review('approve')).error, /already/);
    assert.ok((await review('reject')).ok);
    assert.deepEqual(await fs.readFile(at('Incoming/clip.mp4').path), payload);
    // Move, rename and trash through the operations journal.
    const act = async (source, destination) => ops.start({ root: id, source, destination,
      action: destination ? 'move' : 'trash', confirmation: source,
      version: (await library.directory(id, source.split('/').slice(0, -1).join('/'), {})).version });
    await act('Incoming/clip.mp4', 'Café/clip.mp4');
    await library.setFolder(id + '/Café', { publicList: true });
    await act('Café', 'Renamed');
    assert.deepEqual(library.folders().folders.find((f) => f.path === id + '/Renamed'), { path: id + '/Renamed', publicList: true });
    const renamed = async (name, newName) => library.renameFile(id, 'Renamed', name, newName,
      (await library.directory(id, 'Renamed', {})).version);
    await renamed('clip.mp4', 'Clip.mp4');
    assert.ok((await fs.readdir(store.config().roots.find((r) => r.id === id).path + '/Renamed')).includes('Clip.mp4'));
    await renamed('Clip.mp4', 'clip.mp4');
    await send();
    await library.scan();
    assert.ok((await review('approve')).ok);
    await assert.rejects(act('Renamed/clip.mp4', 'Incoming/clip.mp4'), /exists|already/);
    const removed = await act('Renamed/clip.mp4');
    assert.ok(!at('Renamed/clip.mp4'));
    await ops.resume(removed.id, true);
    assert.deepEqual(await fs.readFile(at('Renamed/clip.mp4').path), payload);
    await checkTransfer(library, id, 'transfer.mp4', payload, true);
    console.log('PASS ' + id + ': folders, publish without replacing, move, rename, trash and restore');
  }

  // The cache on an SMB share: mounted at its own folder and measured there.
  const k = store.config();
  k.cache = { remote: { ...smb, share: 'Submissions' }, maxBytes: 100e6, minFreeBytes: 0 };
  store.saveConfig(k);
  await settle([cacheLocation(store.config())]);
  const where = cacheLocation(store.config()).path;
  assert.equal(await isMounted(where), true, where);
  assert.ok(await storage.cacheDisk(), 'cache drive unreadable');
  const d0 = await fs.statfs(where);
  assert.ok(d0.bavail * d0.bsize > 0);
  await fs.writeFile(path.join(where, 'probe'), 'x');
  await fs.rm(path.join(where, 'probe'));
  console.log('PASS cache location on an SMB share');

  // A library taken away is unmounted.
  const d = store.config();
  d.roots = d.roots.filter((r) => r.id !== 'nfs');
  store.saveConfig(d);
  for (let i = 0; await isMounted('/media/mounts/nfs').catch(() => false); i++) {
    if (i > 30) throw Error('The removed library stayed mounted');
    await mounts.tick();
    await sleep(1000);
  }
  console.log('PASS a removed library is unmounted');
} finally {
  await contributions?.close();
  upload?.closeAllConnections();
  upload?.close();
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
