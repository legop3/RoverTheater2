// SFTP, mounted read-only with rclone mount: SFTP servers differ in whether a
// rename replaces a file.
import path from 'node:path';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';
import { rcloneList, rcloneMount } from './rclone.mjs';

function validate(input) {
  // No silent downgrade to unverified SSH connections: the operator gives the
  // known_hosts line from the server's administrator.
  const hostKey = String(input.hostKey || '').trim();
  if (
    hostKey.length > 16000 ||
    !/^(?:[^\s]+) (?:ssh-|ecdsa-)[^\s]+ [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(hostKey)
  )
    throw Error('Enter the trusted server SSH known_hosts line');
  return {
    protocol: 'sftp',
    host: hostName(input.host),
    port: integer(input.port || 22, 1, 65535, 'Invalid storage port'),
    folder: remotePath(input.folder || ''),
    user: text(input.user ?? '', 200),
    password: text(input.password ?? ''),
    hostKey,
  };
}
const settings = async (s, encode) => {
  const hidden = await encode(s.password);
  // Ask the server for the kind of key the known_hosts line names.
  return {
    values: {
      TYPE: 'sftp',
      HOST: s.host,
      PORT: s.port,
      USER: s.user,
      PASS: hidden,
      DISABLE_HASHCHECK: 'true',
      HOST_KEY_ALGORITHMS: s.hostKey.split(' ')[1],
    },
    secrets: [s.password, hidden],
    knownHosts: s.hostKey,
  };
};
const label = (remote) =>
  'sftp://' + remote.host + (remote.port === 22 ? '' : ':' + remote.port) + '/' + remote.folder;

export default {
  protocol: 'sftp',
  name: 'SFTP',
  fields: [
    { key: 'host', label: 'Server' },
    { key: 'port', label: 'Port' },
    { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
    { key: 'hostKey', label: 'SSH known_hosts line', wide: true },
  ],
  discovery: { services: ['_sftp-ssh._tcp.local.', '_ssh._tcp.local.'] },
  writable: false,
  validate,
  missing: () => null,
  open: intoFolder,
  draft: ({ host: address = '', port }) => ({
    protocol: 'sftp',
    host: address,
    port: port || 22,
    folder: '',
    user: '',
    password: '',
    hostKey: '',
  }),
  // Relative paths are scoped to the login's home directory.
  boundary: (remote) => ({
    space: JSON.stringify(['sftp', host(remote.host), remote.port, remote.user]),
    folder: path.posix.resolve('/', remote.folder),
  }),
  label,
  location: label,
  list: (remote, options) => rcloneList(remote, settings, options),
  mount: (remote) => rcloneMount(remote, settings),
};
