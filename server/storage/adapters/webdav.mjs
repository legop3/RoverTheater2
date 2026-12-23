// WebDAV (Nextcloud, Synology, QNAP), mounted read-only with rclone mount:
// rclone cannot write without replacing.
import path from 'node:path';
import { text, remotePath, intoFolder } from './common.mjs';
import { rcloneList, rcloneMount } from './rclone.mjs';

function validate(input) {
  const u = new URL(text(input.url || '', 2000));
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
    throw Error('Enter an HTTP(S) storage endpoint without embedded credentials');
  return {
    protocol: 'webdav',
    url: u.href,
    folder: remotePath(input.folder || ''),
    user: text(input.user ?? '', 200),
    password: text(input.password ?? ''),
  };
}
const settings = async (s, encode) => {
  const hidden = await encode(s.password);
  return {
    values: { TYPE: 'webdav', URL: s.url, VENDOR: 'other', USER: s.user, PASS: hidden },
    secrets: [s.password, hidden],
  };
};
const label = (remote) =>
  'webdav://' +
  new URL(remote.url).host +
  path.posix
    .resolve('/', decodeURIComponent(new URL(remote.url).pathname), remote.folder)
    .replace(/^\/$/, '');

export default {
  protocol: 'webdav',
  name: 'WebDAV',
  fields: [
    { key: 'url', label: 'Service URL' },
    { key: 'folder', label: 'Folder' },
    { key: 'user', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
  ],
  discovery: { services: ['_webdav._tcp.local.', '_webdavs._tcp.local.'] },
  writable: false,
  validate,
  missing: () => null,
  open: intoFolder,
  draft: ({ host, port, path: at, service = '' }) => ({
    protocol: 'webdav',
    folder: '',
    user: '',
    password: '',
    url: host
      ? (service.startsWith('_webdavs.') ? 'https' : 'http') +
        '://' +
        host +
        (port ? ':' + port : '') +
        '/' +
        (at || '').replace(/^\//, '')
      : '',
  }),
  boundary: (remote) => ({
    space: JSON.stringify(['webdav', new URL(remote.url).origin]),
    folder: path.posix.resolve(
      '/',
      decodeURIComponent(new URL(remote.url).pathname),
      remote.folder,
    ),
  }),
  label,
  location: label,
  list: (remote, options) => rcloneList(remote, settings, options),
  mount: (remote) => rcloneMount(remote, settings),
};
