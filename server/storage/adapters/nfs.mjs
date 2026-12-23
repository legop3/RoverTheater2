// NFS, mounted with the kernel client. Files are written as the theater's
// user. nfs-ls (libnfs) lists exports and folders for the picker.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';

function validate(input) {
  const exportPath = text(input.export || '', 2000);
  if (exportPath && (!exportPath.startsWith('/') || /[?#,\s]/.test(exportPath)))
    throw Error('Enter an absolute NFS export path');
  const n = (v, min, max) => integer(v, min, max, 'Invalid NFS connection number');
  return {
    protocol: 'nfs',
    host: hostName(input.host, 'Enter an NFS hostname or IPv4 address'),
    export: exportPath ? '/' + remotePath(exportPath) : '',
    folder: remotePath(input.folder || ''),
    version: n(input.version || 3, 3, 4),
    port: n(input.port || 0, 0, 65535),
    mountPort: n(input.mountPort || 0, 0, 65535),
  };
}
const at = (s, relative = '') =>
  [s.export, s.folder, remotePath(relative)].filter(Boolean).join('/').replace(/^\/*/, '/');
const label = (remote) =>
  'nfs://' + remote.host + remote.export + (remote.folder ? '/' + remote.folder : '');
// nfs-ls prints one entry a line: mode, links, user, group, size, name.
const ENTRY = /^(\S{10})\s+\d+\s+\d+\s+\d+\s+\d+ (.+)$/;

export function nfsList(s, { runner = promisify(execFile) } = {}) {
  return async (relative = '', { timeout = 30000 } = {}) => {
    const options = { timeout, maxBuffer: 32 * 1024 * 1024 };
    // Without an export, list the server's exports.
    if (!s.export) {
      const { stdout } = await runner('nfs-ls', ['-D', 'nfs://' + s.host], options);
      const prefix = 'nfs://' + s.host;
      return stdout
        .split('\n')
        .map((x) => x.trim())
        .filter((x) => x.startsWith(prefix + '/'))
        .map((x) => ({ Name: x.slice(prefix.length), IsDir: true }));
    }
    const q = new URLSearchParams({
      version: s.version,
      ...(s.port ? { nfsport: s.port } : {}),
      ...(s.mountPort ? { mountport: s.mountPort } : {}),
    });
    const { stdout } = await runner(
      'nfs-ls',
      ['nfs://' + s.host + at(s, relative) + '?' + q],
      options,
    );
    return stdout
      .split('\n')
      .map((line) => line.match(ENTRY))
      .filter(Boolean)
      .map(([, mode, name]) => ({ Name: name, IsDir: mode.startsWith('d') }));
  };
}

export default {
  protocol: 'nfs',
  name: 'NFS',
  fields: [
    { key: 'host', label: 'Server' },
    { key: 'export', label: 'Export' },
    { key: 'folder', label: 'Folder' },
    { key: 'version', label: 'NFS version (3 or 4)' },
    { key: 'port', label: 'Port (0: ask the server)' },
    { key: 'mountPort', label: 'Mount port (0: ask the server)' },
  ],
  discovery: { services: ['_nfs._tcp.local.'] },
  writable: true,
  validate,
  missing: (remote) => (remote.export ? null : 'Select an NFS export'),
  open: (remote, name) => (remote.export ? intoFolder(remote, name) : { ...remote, export: name }),
  draft: ({ host: address = '', path: exportPath }) => ({
    protocol: 'nfs',
    host: address,
    export: exportPath || '',
    folder: '',
    version: 3,
    port: 0,
    mountPort: 0,
  }),
  boundary: (remote) => ({
    space: JSON.stringify(['nfs', host(remote.host)]),
    folder: path.posix.resolve('/', remote.export.replace(/^\/+/, ''), remote.folder),
  }),
  label,
  // Shared-storage identity (scheme://host/path): installations that attach
  // the same export compare hashes of it.
  location: label,
  list: (remote, options) => nfsList(remote, options),
  mount: (s) => ({
    type: 'nfs',
    source: s.host + ':' + at(s),
    options: [
      'vers=' + s.version,
      ...(s.port ? ['port=' + s.port] : []),
      ...(s.mountPort && s.version === 3 ? ['mountport=' + s.mountPort] : []),
    ],
  }),
};
