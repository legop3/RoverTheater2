// SMB (Windows, Synology, QNAP, TrueNAS, Unraid), mounted with the kernel
// CIFS client; rclone lists shares and folders for the picker.
import path from 'node:path';
import { text, remotePath, hostName, host, intoFolder } from './common.mjs';
import { rcloneList } from './rclone.mjs';

// What the mount helper accepts in a mount option value.
const token = (v, name) => {
  if (!/^[A-Za-z0-9_.@:+/-]*$/.test(v))
    throw Error('The ' + name + ' cannot contain spaces, commas or symbols');
  return v;
};
function validate(input) {
  const share = remotePath(input.share || '');
  if (share.includes('/')) throw Error('Select one SMB share');
  return {
    protocol: 'smb',
    host: hostName(String(input.host || '').trim(), 'Enter a NAS hostname or IPv4 address'),
    share,
    folder: remotePath(input.folder || ''),
    user: token(text(input.user ?? '', 200), 'username'),
    domain: token(text(input.domain ?? '', 200), 'domain'),
    password: text(input.password ?? ''),
  };
}
const guest = (s) => !s.password && (!s.user || s.user === 'guest');
// rclone sees the share as the first path element; without one, it lists the shares.
const settings = async (s, encode) => {
  const hidden = await encode(s.password);
  return {
    values: {
      TYPE: 'smb',
      HOST: s.host,
      USER: s.user || 'guest',
      PASS: hidden,
      DOMAIN: s.domain || 'WORKGROUP',
    },
    secrets: [s.password, hidden],
  };
};
const label = (remote) =>
  'smb://' + [remote.host, remote.share, remote.folder].filter(Boolean).join('/');

export default {
  protocol: 'smb',
  name: 'SMB',
  fields: [
    { key: 'host', label: 'Server' },
    { key: 'share', label: 'Share' },
    { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
    { key: 'domain', label: 'Domain' },
  ],
  // Windows computers answer WS-Discovery rather than DNS-SD.
  discovery: { services: ['_smb._tcp.local.'], wsDiscovery: true },
  writable: true,
  validate,
  missing: (remote) => (remote.share ? null : 'Select an SMB share'),
  open: (remote, name) => (remote.share ? intoFolder(remote, name) : { ...remote, share: name }),
  draft: ({ host: address = '' }) => ({
    protocol: 'smb',
    host: address,
    share: '',
    folder: '',
    user: 'guest',
    password: '',
    domain: 'WORKGROUP',
  }),
  // Share and folder names are case-insensitive on SMB servers.
  boundary: (remote) => ({
    space: JSON.stringify(['smb', host(remote.host)]),
    folder: path.posix.resolve('/', remote.share, remote.folder).normalize('NFC').toLowerCase(),
  }),
  label,
  location: label,
  list: (remote, options) =>
    rcloneList(
      { ...remote, folder: [remote.share, remote.folder].filter(Boolean).join('/') },
      settings,
      options,
    ),
  mount: (s) => ({
    type: 'cifs',
    source: '//' + [s.host, s.share, s.folder].filter(Boolean).join('/'),
    password: s.password,
    options: guest(s)
      ? ['guest']
      : ['username=' + s.user, ...(s.domain ? ['domain=' + s.domain] : [])],
  }),
};
