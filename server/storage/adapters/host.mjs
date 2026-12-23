// Folders on this computer: the mount helper binds the chosen host folder.
// Chosen in the drive picker, not typed.
import path from 'node:path';
import { remotePath } from './common.mjs';

const absolute = (v) => {
  if (typeof v !== 'string' || !v.startsWith('/')) throw Error('Select an absolute local folder');
  return '/' + remotePath(v);
};
export default {
  protocol: 'host',
  name: 'This computer',
  fields: [],
  picker: 'drives',
  discovery: { services: [] },
  writable: true,
  // 'host' is also an ordinary word: the test that no code names a protocol skips this one.
  device: true,
  validate(input) {
    const folder = absolute(input.folder),
      mount = absolute(input.mount);
    if (folder === '/' || (mount !== '/' && folder !== mount && !folder.startsWith(mount + '/')))
      throw Error('Select a folder on an available drive');
    return { protocol: 'host', folder, mount };
  },
  missing: () => null,
  open: (remote, name) => ({ ...remote, folder: remote.folder.replace(/\/$/, '') + '/' + name }),
  boundary: (remote) => ({ space: 'host', folder: path.posix.resolve(remote.folder) }),
  // Folders on this computer are never the same storage as another installation's.
  location: () => null,
  label: (remote) => remote.folder,
  mount: (remote) => ({ type: 'bind', source: remote.folder }),
};
