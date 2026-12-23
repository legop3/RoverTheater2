// The storage adapter registry (PLAN.md 2.4): every adapter declares the same
// interface, and no code outside server/storage/adapters names a protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  adapters,
  adapter,
  adapterList,
  discoveryServices,
  discoveredRemote,
  openRemote,
  canWrite,
  storageBoundary,
  storageLabel,
  selectedRemote,
  validateRemote,
} from '../server/storage/remote.mjs';

const network = adapters.filter((a) => a.picker !== 'container');

test('every adapter declares the interface', () => {
  for (const a of adapters) {
    assert.equal(typeof a.protocol, 'string');
    assert.equal(typeof a.name, 'string');
    assert.ok(Array.isArray(a.fields));
    assert.equal(typeof a.writable, 'boolean', a.protocol);
    for (const key of ['boundary', 'label', 'location'])
      assert.equal(typeof a[key], 'function', a.protocol + ' ' + key);
  }
  for (const a of network) {
    for (const key of ['validate', 'mount'])
      assert.equal(typeof a[key], 'function', a.protocol + ' ' + key);
    if (a.picker) continue;
    for (const key of ['missing', 'open', 'draft', 'list'])
      assert.equal(typeof a[key], 'function', a.protocol + ' ' + key);
  }
  assert.deepEqual(
    adapterList().map((a) => a.protocol),
    adapters.map((a) => a.protocol),
  );
  assert.ok(adapterList().every((a) => !('validate' in a)));
});

test('discovery maps each service to its adapter and drafts a remote', () => {
  const { services } = discoveryServices();
  for (const [service, protocol] of Object.entries(services)) {
    const draft = discoveredRemote({ host: 'nas.local', port: 0, path: '', service, protocol });
    assert.equal(draft.protocol, protocol);
    assert.equal(adapter(protocol).protocol, protocol);
    // A found server needs nothing typed but what only its owner knows.
    if (protocol !== 'sftp') assert.deepEqual(validateRemote(draft), draft, protocol);
  }
  // Every field of an empty form starts filled with the usual setting.
  for (const a of adapterList().filter((x) => x.picker === 'connection'))
    assert.deepEqual(
      Object.keys(a.draft).sort(),
      ['protocol', ...a.fields.map((f) => f.key)].sort(),
      a.protocol,
    );
  assert.equal(discoveredRemote({ host: '192.168.0.5', protocol: 'smb' }).user, 'guest');
  assert.equal(
    discoveredRemote({ host: 'nas', service: '_unknown._tcp.local.', protocol: 'unknown' }),
    null,
  );
  const share = openRemote({ protocol: 'smb', host: 'nas', share: '', folder: '' }, 'Media');
  assert.equal(share.share, 'Media');
  assert.equal(openRemote(share, 'Movies').folder, 'Movies');
  assert.throws(() => selectedRemote({ protocol: 'smb', host: 'nas', share: '' }), /share/);
});

test('write ability and labels come from the adapter', () => {
  assert.equal(canWrite({ path: '/media' }), true);
  assert.equal(canWrite({ remote: { protocol: 'smb', host: 'nas', share: 'M' } }), true);
  assert.equal(canWrite({ remote: { protocol: 'ftp', host: 'nas' } }), false);
  assert.equal(
    storageLabel({ remote: { protocol: 'nfs', host: 'nas', export: '/srv', folder: 'a' } }),
    'nfs://nas/srv/a',
  );
  assert.equal(
    storageBoundary({ remote: { protocol: 'smb', host: 'NAS', share: 'Media', folder: 'A' } })
      .folder,
    '/media/a',
  );
});

// What the mount helper is asked to mount (server/mounts.py checks it again).
test('each adapter says how to mount it', async () => {
  const mount = (remote) => adapter(remote.protocol).mount(validateRemote(remote));
  assert.deepEqual(await mount({ protocol: 'host', folder: '/srv/films', mount: '/' }), {
    type: 'bind',
    source: '/srv/films',
  });
  assert.deepEqual(
    await mount({ protocol: 'nfs', host: 'nas', export: '/srv', folder: 'a', mountPort: 2049 }),
    { type: 'nfs', source: 'nas:/srv/a', options: ['vers=3', 'mountport=2049'] },
  );
  assert.deepEqual(
    await mount({ protocol: 'smb', host: 'nas', share: 'M', folder: 'a', user: 'guest' }),
    { type: 'cifs', source: '//nas/M/a', password: '', options: ['guest'] },
  );
  assert.deepEqual(
    (
      await mount({
        protocol: 'smb',
        host: 'nas',
        share: 'M',
        user: 'bob',
        password: 'pw',
        domain: 'HOME',
      })
    ).options,
    ['username=bob', 'domain=HOME'],
  );
  const dav = await mount({
    protocol: 'webdav',
    url: 'https://nas/dav/',
    folder: 'Movies',
    user: 'u',
  });
  assert.equal(dav.type, 'rclone');
  assert.equal(dav.path, 'Movies');
  assert.equal(dav.env.RCLONE_CONFIG_RT2_TYPE, 'webdav');
  assert.equal(dav.env.RCLONE_CONFIG_RT2_URL, 'https://nas/dav/');
});

test('no protocol name appears outside the adapters', async () => {
  // 'host' is also an ordinary word; the device adapter is checked by its own flag.
  const names = network.filter((a) => !a.device).map((a) => a.protocol);
  const pattern = new RegExp('[\'"](' + names.join('|') + ')[\'"]');
  const offenders = [];
  async function walk(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== path.join('server', 'storage', 'adapters')) await walk(p);
        continue;
      }
      if (!/\.(mjs|jsx|js)$/.test(e.name)) continue;
      if (pattern.test(await fs.readFile(p, 'utf8'))) offenders.push(p);
    }
  }
  // The image has no web sources; the checkout has both.
  for (const dir of ['server', 'web']) if (await fs.stat(dir).catch(() => null)) await walk(dir);
  assert.deepEqual(offenders, []);
});
