// SMB and playback-cache unit tests. The cache pressure tests simulate filesystem free space so they do not actually consume gigabytes on the test host.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Nas, validateShare, relativePath } from '../server/nas.mjs';
import { MediaStorage } from '../server/media-storage.mjs';
import { Readable } from 'node:stream';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { parseAudio, parseWayland, parseX11 } from '../server/setup.mjs';
// Validate connection fields and parsers used by setup.
test('share validation and hardware output parsing', () => {
  assert.throws(() => relativePath('foo/../bar'));
  assert.throws(() => validateShare({ host: 'smb://server' }));
  const c = defaultConfig();
  c.roots.push({
    id: 'nas',
    type: 'smb',
    enabled: true,
    shareOriginals: false,
    smb: { host: '192.168.0.100', share: 'Media', folder: 'Videos' },
  });
  assert.equal(validateConfig(c).roots[1].smb.share, 'Media');
  assert.deepEqual(parseAudio("  'pulse/sink' (Speakers)\n"), [
    { id: 'pulse/sink', name: 'Speakers' },
  ]);
  assert.equal(parseWayland("  name: 'DP-1'\n")[0].id, 'DP-1');
  assert.equal(parseX11('HDMI-1 connected primary 1920x1080\n')[0].id, 'HDMI-1');
});
// Mock rclone responses and inspect arguments without using real credentials or a network share.
test('SMB listing filters files, uses stable source identifiers and never passes credentials as argv', async () => {
  const c = validateConfig({
    ...defaultConfig(),
    roots: [
      {
        id: 'nas',
        enabled: true,
        type: 'smb',
        smb: { host: 'nas.local', share: 'Media', folder: 'Videos' },
      },
    ],
  });
  const n = new Nas({ config: () => c }, '/tmp', {
    runner: async (bin, args, opts) => {
      assert.equal(bin, 'rclone');
      assert.equal(opts.env.RCLONE_CONFIG_RT2_HOST, 'nas.local');
      if (args.includes('about')) return { stdout: '{"total":1000,"free":500}' };
      return {
        stdout: JSON.stringify(
          args.includes('--dirs-only')
            ? [{ IsDir: true, Name: 'Movies' }]
            : [
                { Path: 'clip.mp4', Size: 12, ModTime: '2025-01-01T00:00:00Z' },
                { Path: 'ignore.txt', Size: 5 },
              ],
        ),
      };
    },
  });
  assert.equal((await n.browse(c.roots[0].smb))[0].name, 'Movies');
  const s = await n.scan(c.roots[0]);
  assert.equal(s.rows.length, 1);
  assert.match(s.rows[0].path, /^nas:nas\/[a-f0-9]{16}\/clip.mp4$/);
  assert.equal(s.free, 500);
});

// Create sparse test files and a predictable filesystem-free-space model.
async function cacheFixture(t, { free = 500_000_000, budget = 20 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-cache-pressure-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config=defaultConfig();
  config.storage[0].maxBytes=budget*1e9;
  const store={config:()=>config};
  const n=new Nas(store,dir);
  const storage=new MediaStorage(store,dir,{
    measure:async p=>{
      const names=await fs.readdir(p).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
      let occupied=0;
      for(const name of names)occupied+=(await fs.stat(path.join(p,name))).size;
      return occupied;
    },
    statfs:async()=>{
      let occupied=0;
      for(const name of await fs.readdir(n.dir))occupied+=(await fs.stat(path.join(n.dir,name))).size;
      return {bavail:free+initial-occupied,bsize:1,blocks:100e9};
    }
  });
  await n.init();await storage.init(dir);
  n.storage=storage;storage.reclaimCache=(loc,size)=>n.evict(loc,size);
  let initial=0;
  // Add a cache entry with a controlled size and LRU timestamp.
  async function add(c, size, mtime) {
    const file = path.join(n.dir, c.repeat(64) + '.mp4');
    await fs.writeFile(file, '');
    await fs.truncate(file, size);
    await fs.utimes(file, new Date(mtime), new Date(mtime));
    initial += size;
    return file;
  }
  const item = { path: 'peer:test/new', relative: 'new.mp4', size: 495333, mtime: 1 };
  const dest = path.join(n.dir, n.cacheKey(item));
  const fetcher={open:async()=>Readable.from([Buffer.alloc(item.size)])};
  return {n,storage,add,item,dest,fetcher};
}
// Reproduce low physical free space despite unused configured cache capacity.
test('cache reclaims actual disk space even below configured 20 GB budget', async (t) => {
  const { n, storage, add, item, dest, fetcher } = await cacheFixture(t, { free: 959_000_000 });
  const oldest = await add('a', 50_000_000, 1000);
  const newer = await add('b', 80_000_000, 2000);
  n.protected.add(newer);
  const state=await storage.inspectLocation(storage.locations()[0]);
  assert.equal(state.cache,130_000_000);
  assert.equal(state.free,959_000_000);
  assert.equal(state.diskReserve,1e9);
  assert.equal(state.headroom,-41_000_000);
  assert.equal((await n.cacheFiles(n.dir)).filter(f=>!n.isProtected(f.p)).reduce((sum,f)=>sum+f.size,0),50_000_000);
  n.protected.clear();
  await n.download(null, item, fetcher);
  await assert.rejects(fs.stat(oldest), { code: 'ENOENT' });
  assert.equal((await fs.stat(newer)).size, 80_000_000);
  assert.equal((await fs.stat(dest)).size, item.size);
  assert.equal(n.error, null);
});
// Check that playing and leased media survive eviction and exhaustion is reported.
test('disk pressure skips playing and leased cache files and reports exhaustion precisely', async (t) => {
  const { n, add, item, dest, fetcher } = await cacheFixture(t, { free: 900_000_000 });
  const current = await add('a', 100_000_000, 1000),
    leased = await add('b', 100_000_000, 2000);
  const spare = await add('c', 20_000_000, 3000);
  n.protected.add(current);
  n.leases.add(leased);
  await assert.rejects(n.download(null, item, fetcher), /No writable location/);
  assert.equal((await fs.stat(current)).size, 100_000_000);
  assert.equal((await fs.stat(leased)).size, 100_000_000);
  await assert.rejects(fs.stat(spare), { code: 'ENOENT' });
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
});
// Keep the configured cache ceiling effective even when the filesystem has ample space.
test('cache still enforces configured budget when filesystem has enough free space', async (t) => {
  const { n, add, item, dest, fetcher } = await cacheFixture(t, { free: 10e9, budget: 1 });
  const oldest = await add('a', 100_000_000, 1000);
  const recent = await add('b', 900_000_000, 2000);
  await n.download(null, item, fetcher);
  await assert.rejects(fs.stat(oldest), { code: 'ENOENT' });
  assert.equal((await fs.stat(recent)).size, 900_000_000);
  assert.equal((await fs.stat(dest)).size, item.size);
});


test('native WebDAV source is indexed and browsed through the shared remote adapter', async () => {
  const c = defaultConfig();
  c.roots = [{ id: 'dav', type: 'remote', enabled: true,
    remote: { protocol: 'webdav', url: 'https://nas.example/dav/', folder: 'Movies' } }];
  const saved = validateConfig(c);
  const n = new Nas({config: () => saved}, '/tmp', { runner: async (bin, args, opts) => {
    assert.equal(bin, 'rclone');
    assert.equal(opts.env.RCLONE_CONFIG_RT2_TYPE, 'webdav');
    assert.equal(opts.env.RCLONE_CONFIG_RT2_URL, 'https://nas.example/dav/');
    if (args.includes('about')) return {stdout: '{"total":2000,"free":1000}'};
    assert.equal(args.at(-1), 'rt2:Movies');
    return {stdout: JSON.stringify(args.includes('--dirs-only') ? [{IsDir:true,Name:'A'}] :
      [{Path:'clip.mp4',Size:12,ModTime:'2025-01-01T00:00:00Z'}])};
  }});
  assert.equal((await n.browse(saved.roots[0].remote))[0].name, 'A');
  const result = await n.scan(saved.roots[0]);
  assert.equal(result.rows.length, 1);
  assert.match(result.rows[0].path, /^nas:dav\/[a-f0-9]{16}\/clip.mp4$/);
  assert.equal(result.free, 1000);
});

test('remote protocol descriptors reject unsafe paths and untrusted SSH keys', async () => {
  const {validateRemote,remoteName,remoteEnvironment} = await import('../server/remote-storage.mjs');
  assert.throws(() => validateRemote({protocol:'webdav',url:'https://user:pass@host/'}));
  assert.throws(() => validateRemote({protocol:'ftp',host:'nas',folder:'../outside'}));
  assert.throws(() => validateRemote({protocol:'sftp',host:'nas'}), /known_hosts/);
  const s = validateRemote({protocol:'s3',url:'https://nas:9000/',bucket:'media',folder:'films',user:'key',password:'secret'});
  assert.equal(remoteName(s,'clip.mp4'),'rt2:media/films/clip.mp4');
  const connection = await remoteEnvironment(s);
  assert.equal(connection.env.RCLONE_CONFIG_RT2_SECRET_ACCESS_KEY,'secret');
  await connection.close();
  const ftp = await remoteEnvironment({protocol:'ftps',host:'nas',user:'test',password:'secret'}, {encode: async ()=>'encoded'});
  assert.equal(ftp.env.RCLONE_CONFIG_RT2_TLS,'true');
  assert.equal(ftp.env.RCLONE_CONFIG_RT2_PASS,'encoded');
  await ftp.close();
});

test('cache preparation reopens the source on another location after a failed destination',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-cache-fallback-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig(),store={config:()=>c};
  const local=c.storage[0];
  local.maxBytes=100e6;local.minFreeBytes=0;
  c.storage.push({id:'failing',slot:1,type:'remote',enabled:true,
    remote:{protocol:'host',folder:'/disk',mount:'/'},maxBytes:200e6,minFreeBytes:0});
  const nas=new Nas(store,dir),storage=new MediaStorage(store,dir,{
    measure:async()=>0,statfs:async()=>({bavail:100e6,blocks:100e6,bsize:1})
  });
  await nas.init();
  storage.remote={inspect:async()=>({device:'other',free:500e6,capacity:500e6,used:0}),
    find:async()=>null,put:async(_loc,_role,_key,stream)=>{stream.destroy();throw Error('Destination failed');}};
  nas.storage=storage;
  let opened=0;
  const payload=Buffer.from('reopened source'),item={path:'peer:x/y',relative:'movie.mp4',size:payload.length,mtime:1};
  const dest=await nas.download(null,item,{open:async()=>{opened++;return Readable.from([payload]);}});
  assert.equal(opened,2);
  assert.equal(dest,path.join(nas.dir,nas.cacheKey(item)));
  assert.deepEqual(await fs.readFile(dest),payload);
  assert.equal(storage.reservations.size,0);
});
