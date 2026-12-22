// FTP through rclone. Read-only for libraries: rclone cannot write without
// replacing, and an FTP rename (RNFR/RNTO) replaces an existing file on common
// servers. It can hold the cache.
import path from 'node:path';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';
import { rcloneStorage } from './rclone.mjs';

function validate(input) {
  return { protocol: 'ftp', host: hostName(input.host), port: integer(input.port || 21, 1, 65535, 'Invalid storage port'),
    folder: remotePath(input.folder || ''), user: text(input.user ?? '', 200), password: text(input.password ?? '') };
}
const rclone = {
  async settings(s, encode) {
    const hidden = await encode(s.password);
    return { values: { TYPE: 'ftp', HOST: s.host, PORT: s.port, USER: s.user || 'anonymous', PASS: hidden }, secrets: [s.password, hidden] };
  },
};
const label = (remote) => 'ftp://' + remote.host + (remote.port === 21 ? '' : ':' + remote.port) + '/' + remote.folder;

export default {
  protocol: 'ftp',
  name: 'FTP',
  fields: [{ key: 'host', label: 'Server' }, { key: 'port', label: 'Port' }, { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' }, { key: 'password', label: 'Password', secret: true }],
  discovery: { services: ['_ftp._tcp.local.'] },
  abilities: { write: false, rename: false, trash: false },
  validate,
  missing: () => null,
  open: intoFolder,
  draft: ({ host: address = '', port }) => ({ protocol: 'ftp', host: address, port: port || 21, folder: '', user: 'anonymous', password: '' }),
  // Relative paths are scoped to the login's home directory.
  boundary: (remote) => ({ space: JSON.stringify(['ftp', host(remote.host), remote.port, remote.user]),
    folder: path.posix.resolve('/', remote.folder) }),
  label,
  location: label,
  storage: (remote, options) => rcloneStorage(remote, rclone, options),
};
