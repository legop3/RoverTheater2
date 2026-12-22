// SMB (Windows, Synology, QNAP, TrueNAS, Unraid): rclone for access,
// smb-library.py for publication. rclone replaces existing files and has no
// file identity to anchor a folder, so it never writes into a library.
import path from 'node:path';
import { text, remotePath, hostName, host, intoFolder } from './common.mjs';
import { rcloneStorage } from './rclone.mjs';
import { processOperation } from '../process.mjs';

function validate(input) {
  const share = remotePath(input.share || '');
  if (share.includes('/')) throw Error('Select one SMB share');
  return { protocol: 'smb', host: hostName(String(input.host || '').trim(), 'Enter a NAS hostname or IPv4 address'), share,
    folder: remotePath(input.folder || ''), user: text(input.user ?? '', 200),
    domain: text(input.domain ?? '', 200), password: text(input.password ?? '') };
}
const rclone = {
  async settings(s, encode) {
    const hidden = await encode(s.password);
    return { values: { TYPE: 'smb', HOST: s.host, USER: s.user || 'guest', PASS: hidden, DOMAIN: s.domain || 'WORKGROUP' },
      secrets: [s.password, hidden] };
  },
  // The share is the first path element; without one, rclone lists the shares.
  root: (s) => s.share,
};
const label = (remote) => 'smb://' + [remote.host, remote.share, remote.folder].filter(Boolean).join('/');
const storage = (remote, options) => rcloneStorage(remote, rclone, options);

export default {
  protocol: 'smb',
  name: 'SMB',
  fields: [{ key: 'host', label: 'Server' }, { key: 'share', label: 'Share' }, { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' }, { key: 'password', label: 'Password', secret: true }, { key: 'domain', label: 'Domain' }],
  // Windows computers answer WS-Discovery rather than DNS-SD.
  discovery: { services: ['_smb._tcp.local.'], wsDiscovery: true },
  abilities: { write: true, rename: true, trash: true },
  // A file is renamed as a move within its folder, with the no-replace checks.
  renameByMove: true,
  validate,
  missing: (remote) => remote.share ? null : 'Select an SMB share',
  open: (remote, name) => remote.share ? intoFolder(remote, name) : { ...remote, share: name },
  draft: ({ host: address = '' }) => ({ protocol: 'smb', host: address, share: '', folder: '', user: 'guest', password: '', domain: 'WORKGROUP' }),
  // Share and folder names are case-insensitive on SMB servers.
  boundary: (remote) => ({ space: JSON.stringify(['smb', host(remote.host)]),
    folder: path.posix.resolve('/', remote.share, remote.folder).normalize('NFC').toLowerCase() }),
  label,
  location: label,
  storage,
  publication: (root) => (op, params, options) => processOperation('python3',
    [new URL('../../smb-library.py', import.meta.url).pathname, op, JSON.stringify(params)],
    { ...options, env: { ...process.env, RT2_SMB: JSON.stringify(root.remote) } }),
  async info(root, { call, expected }) {
    const info = await call('pub-info', expected ? { identity: expected } : {});
    const { free } = await storage(root.remote).about();
    if (!Number.isSafeInteger(free) || free < 0) throw Error('SMB capacity unavailable');
    return { ...info, free };
  },
};
