// FTP, mounted read-only with rclone mount: an FTP rename (RNFR/RNTO)
// replaces an existing file on common servers.
import path from 'node:path';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';
import { rcloneList, rcloneMount } from './rclone.mjs';

function validate(input) {
  return {
    protocol: 'ftp',
    host: hostName(input.host),
    port: integer(input.port || 21, 1, 65535, 'Invalid storage port'),
    folder: remotePath(input.folder || ''),
    user: text(input.user ?? '', 200),
    password: text(input.password ?? ''),
  };
}
const settings = async (s, encode) => {
  const hidden = await encode(s.password);
  return {
    values: { TYPE: 'ftp', HOST: s.host, PORT: s.port, USER: s.user || 'anonymous', PASS: hidden },
    secrets: [s.password, hidden],
  };
};
const label = (remote) =>
  'ftp://' + remote.host + (remote.port === 21 ? '' : ':' + remote.port) + '/' + remote.folder;

export default {
  protocol: 'ftp',
  name: 'FTP',
  fields: [
    { key: 'host', label: 'Server' },
    { key: 'port', label: 'Port' },
    { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
  ],
  discovery: { services: ['_ftp._tcp.local.'] },
  writable: false,
  validate,
  missing: () => null,
  open: intoFolder,
  draft: ({ host: address = '', port }) => ({
    protocol: 'ftp',
    host: address,
    port: port || 21,
    folder: '',
    user: 'anonymous',
    password: '',
  }),
  // Relative paths are scoped to the login's home directory.
  boundary: (remote) => ({
    space: JSON.stringify(['ftp', host(remote.host), remote.port, remote.user]),
    folder: path.posix.resolve('/', remote.folder),
  }),
  label,
  location: label,
  list: (remote, options) => rcloneList(remote, settings, options),
  mount: (remote) => rcloneMount(remote, settings),
};
