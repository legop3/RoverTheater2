// SFTP through rclone. Read-only for libraries: rclone cannot write without
// replacing, and SFTP servers differ in whether a rename replaces a file. It
// can hold the cache.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';
import { rcloneStorage } from './rclone.mjs';

function validate(input) {
  // No silent downgrade to unverified SSH connections: the operator gives the
  // known_hosts line from the server's administrator.
  const hostKey = String(input.hostKey || '').trim();
  if (hostKey.length > 16000 || !/^(?:[^\s]+) (?:ssh-|ecdsa-)[^\s]+ [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(hostKey))
    throw Error('Enter the trusted server SSH known_hosts line');
  return { protocol: 'sftp', host: hostName(input.host), port: integer(input.port || 22, 1, 65535, 'Invalid storage port'),
    folder: remotePath(input.folder || ''), user: text(input.user ?? '', 200), password: text(input.password ?? ''), hostKey };
}
const rclone = {
  async settings(s, encode) {
    const hidden = await encode(s.password);
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-ssh-'));
    const close = () => fs.rm(temp, { recursive: true, force: true });
    try {
      const known = path.join(temp, 'known_hosts');
      await fs.writeFile(known, s.hostKey + '\n', { mode: 0o600 });
      return { values: { TYPE: 'sftp', HOST: s.host, PORT: s.port, USER: s.user, PASS: hidden,
        KNOWN_HOSTS_FILE: known, DISABLE_HASHCHECK: 'true' }, secrets: [s.password, hidden], close };
    } catch (e) { await close(); throw e; }
  },
};
const label = (remote) => 'sftp://' + remote.host + (remote.port === 22 ? '' : ':' + remote.port) + '/' + remote.folder;

export default {
  protocol: 'sftp',
  name: 'SFTP',
  fields: [{ key: 'host', label: 'Server' }, { key: 'port', label: 'Port' }, { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' }, { key: 'password', label: 'Password', secret: true },
    { key: 'hostKey', label: 'SSH known_hosts line', wide: true }],
  discovery: { services: ['_sftp-ssh._tcp.local.', '_ssh._tcp.local.'] },
  abilities: { write: false, rename: false, trash: false },
  validate,
  missing: () => null,
  open: intoFolder,
  fromDiscovery: ({ host: address, port }) => ({ protocol: 'sftp', host: address, port: port || 22, folder: '', user: '', password: '', hostKey: '' }),
  // Relative paths are scoped to the login's home directory.
  boundary: (remote) => ({ space: JSON.stringify(['sftp', host(remote.host), remote.port, remote.user]),
    folder: path.posix.resolve('/', remote.folder) }),
  label,
  location: label,
  storage: (remote, options) => rcloneStorage(remote, rclone, options),
};
