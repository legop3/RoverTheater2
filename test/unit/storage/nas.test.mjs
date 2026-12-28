// The network storage picker: connection checks and folder listings.

import test from 'node:test';
import assert from 'node:assert/strict';
import { browse, validateRemote, remoteList } from '../../../server/storage/remote.mjs';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { parseAudio, parseWayland, parseX11 } from '../../../server/desktop/setup.mjs';
// Validate connection fields and parsers used by setup.
test('share validation and hardware output parsing', () => {
  assert.throws(() =>
    validateRemote({ protocol: 'smb', host: 'nas', share: 'Media', folder: 'foo/../bar' }),
  );
  assert.throws(() => validateRemote({ protocol: 'smb', host: 'smb://server' }));
  const c = defaultConfig();
  c.roots.push({
    id: 'nas',
    enabled: true,
    remote: { protocol: 'smb', host: '192.168.0.100', share: 'Media', folder: 'Videos' },
  });
  assert.equal(validateConfig(c).roots[0].remote.share, 'Media');
  assert.deepEqual(parseAudio("  'pulse/sink' (Speakers)\n"), [
    { id: 'pulse/sink', name: 'Speakers' },
  ]);
  assert.equal(parseWayland("  name: 'DP-1'\n")[0].id, 'DP-1');
  assert.equal(parseX11('HDMI-1 connected primary 1920x1080\n')[0].id, 'HDMI-1');
});
// Listings run rclone or nfs-ls with the connection in the environment, never in argv.
test('the picker lists shares, exports and folders', async () => {
  let call;
  const rclone = {
    runner: async (bin, args, options) => {
      call = { bin, args, env: options.env };
      return {
        stdout: JSON.stringify([
          { IsDir: true, Name: 'Movies' },
          { IsDir: true, Name: '.rovertheater2-pending' },
        ]),
      };
    },
  };
  const d = await browse(
    { protocol: 'smb', host: 'nas.local', share: 'Media', folder: 'Videos' },
    rclone,
  );
  assert.deepEqual(
    d.items.map((x) => x.name),
    ['Movies'],
  );
  assert.equal(d.items[0].remote.folder, 'Videos/Movies');
  assert.equal(d.missing, null);
  assert.equal(call.args.at(-1), 'rt2:Media/Videos');
  assert.ok(call.args.includes('--dirs-only'));
  assert.equal(call.env.RCLONE_CONFIG_RT2_HOST, 'nas.local');
  assert.equal(
    (await browse({ protocol: 'smb', host: 'nas' }, rclone)).missing,
    'Select an SMB share',
  );
  await remoteList({ protocol: 'ftp', host: 'nas', folder: 'films' }, '', rclone);
  assert.equal(call.args.at(-1), 'rt2:films');
  assert.equal(call.env.RCLONE_CONFIG_RT2_PORT, '21');
  const nfs = {
    runner: async (bin, args) => {
      call = { bin, args };
      return {
        stdout:
          args[0] === '-D'
            ? 'nfs://nas/srv/media\nnfs://nas/export/b\n'
            : 'drwxr-xr-x  2  0  1000  4096 Movies\n-rw-r--r--  1  0  1000  12 clip.mp4\n',
      };
    },
  };
  const exports = await browse({ protocol: 'nfs', host: 'nas' }, nfs);
  assert.deepEqual(
    exports.items.map((x) => x.remote.export),
    ['/export/b', '/srv/media'],
  );
  const folders = await browse(exports.items[1].remote, nfs);
  assert.equal(call.bin, 'nfs-ls');
  assert.equal(call.args[0], 'nfs://nas/srv/media?version=3');
  assert.deepEqual(
    folders.items.map((x) => x.name),
    ['Movies'],
  );
});

test('remote protocol descriptors reject unsafe paths and untrusted SSH keys', () => {
  assert.throws(() => validateRemote({ protocol: 'webdav', url: 'https://user:pass@host/' }));
  assert.throws(() => validateRemote({ protocol: 'ftp', host: 'nas', folder: '../outside' }));
  assert.throws(() => validateRemote({ protocol: 'sftp', host: 'nas' }), /known_hosts/);
  assert.throws(() => validateRemote({ protocol: 's3', url: 'https://nas:9000/' }), /Unsupported/);
  assert.throws(
    () => validateRemote({ protocol: 'smb', host: 'nas', share: 'M', user: 'a,uid=0' }),
    /username/,
  );
});
