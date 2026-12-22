// Attached network media discovery, source validation and direct playback.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Nas } from '../server/storage/nas.mjs';
import { validateRemote, remoteStorage } from '../server/storage/remote.mjs';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { parseAudio, parseWayland, parseX11 } from '../server/desktop/setup.mjs';
// Validate connection fields and parsers used by setup.
test('share validation and hardware output parsing', () => {
  assert.throws(() => validateRemote({ protocol: 'smb', host: 'nas', share: 'Media', folder: 'foo/../bar' }));
  assert.throws(() => validateRemote({ protocol: 'smb', host: 'smb://server' }));
  const c = defaultConfig();
  c.roots.push({
    id: 'nas',
    enabled: true,
    remote: { protocol: 'smb', host: '192.168.0.100', share: 'Media', folder: 'Videos' },
  });
  assert.equal(validateConfig(c).roots[1].remote.share, 'Media');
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
        remote: { protocol: 'smb', host: 'nas.local', share: 'Media', folder: 'Videos' },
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
  assert.equal((await n.browse(c.roots[0].remote)).items[0].name, 'Movies');
  const s = await n.scan(c.roots[0]);
  assert.equal(s.rows.length, 1);
  assert.match(s.rows[0].path, /^nas:nas\/[a-f0-9]{16}\/clip.mp4$/);
  assert.equal(s.free, 500);
});

test('native WebDAV source is indexed and browsed through the shared remote adapter', async () => {
  const c = defaultConfig();
  c.roots = [{ id: 'dav', enabled: true,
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
  assert.equal((await n.browse(saved.roots[0].remote)).items[0].name, 'A');
  const result = await n.scan(saved.roots[0]);
  assert.equal(result.rows.length, 1);
  assert.match(result.rows[0].path, /^nas:dav\/[a-f0-9]{16}\/clip.mp4$/);
  assert.equal(result.free, 1000);
});

test('remote protocol descriptors reject unsafe paths and untrusted SSH keys', async () => {
  assert.throws(() => validateRemote({protocol:'webdav',url:'https://user:pass@host/'}));
  assert.throws(() => validateRemote({protocol:'ftp',host:'nas',folder:'../outside'}));
  assert.throws(() => validateRemote({protocol:'sftp',host:'nas'}), /known_hosts/);
  assert.throws(() => validateRemote({protocol:'s3',url:'https://nas:9000/'}), /Unsupported/);
  let call;
  const runner = async (_bin, args, options) => { call = {args, env: options.env}; return {stdout:'[]'}; };
  await remoteStorage({protocol:'smb',host:'nas',share:'Media',folder:'films'}, {runner}).list('clip.mp4');
  assert.equal(call.args.at(-1),'rt2:Media/films/clip.mp4');
  assert.equal(call.env.RCLONE_CONFIG_RT2_TYPE,'smb');
  assert.equal(call.env.RCLONE_CONFIG_RT2_USER,'guest');
  await remoteStorage({protocol:'ftp',host:'nas',folder:'films'}, {runner}).list('');
  assert.equal(call.args.at(-1),'rt2:films');
  assert.equal(call.env.RCLONE_CONFIG_RT2_PORT,'21');
});

test('attached source resolves directly without allocating managed storage',async()=>{
  const c=validateConfig({...defaultConfig(),roots:[{id:'nas',enabled:true,remote:{protocol:'smb',host:'nas',share:'Media',folder:''}}]});
  const n=new Nas({config:()=>c},'/tmp',{runner:async(_bin,args)=>({stdout:args.includes('about')?'{}':JSON.stringify([{Path:'movie.mp4',Size:4,ModTime:'2025-01-01T00:00:00Z'}])})});
  const row={...(await n.scan(c.roots[0])).rows[0],root_id:'nas'};
  n.storage={remote:{original:async(root,item)=>{assert.equal(root.id,'nas');assert.equal(item.path,row.path);return 'http://127.0.0.1:17882/object/source';}}};
  assert.equal(await n.ensure(row),'http://127.0.0.1:17882/object/source');
  await assert.rejects(n.ensure({...row,path:row.path+'invalid'}),/source changed/);
});

test('opening an NFS folder acts as its owner', async () => {
  const seen = [];
  const n = new Nas({}, '/tmp', { runner: async (bin, args) => {
    seen.push(args[0]);
    if (args[1] === 'list') return { stdout: JSON.stringify([{ IsDir: true, Name: 'Movies' }]) };
    return { stdout: JSON.stringify({ IsDir: true, Uid: 1026, Gid: 100 }) };
  } });
  const d = await n.browse({ protocol: 'nfs', host: 'nas', export: '/volume1/media' });
  assert.equal(d.remote.uid, 1026);
  assert.equal(d.remote.gid, 100);
  assert.equal(d.items[0].remote.uid, 1026);
  assert.match(seen[0], /uid=1000/);
  // Root is never taken: a root-owned folder keeps the user given and takes its group.
  const root = new Nas({}, '/tmp', { runner: async (bin, args) =>
    ({ stdout: JSON.stringify(args[1] === 'list' ? [] : { IsDir: true, Uid: 0, Gid: 1000 }) }) });
  const r = (await root.browse({ protocol: 'nfs', host: 'nas', export: '/srv', uid: 1500, gid: 1500 })).remote;
  assert.deepEqual([r.uid, r.gid], [1500, 1000]);
});
