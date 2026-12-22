// Folders in the container below /media: read straight from the filesystem
// (scan and reader use the path), published through publication_fs.py.
import path from 'node:path';
import { listMountedDirectory, createMountedFolder } from '../local.mjs';
import { processOperation } from '../process.mjs';

export default {
  protocol: 'local',
  name: 'Container folder',
  fields: [],
  picker: 'container',
  discovery: { services: [] },
  abilities: { write: true, rename: true, trash: true },
  // publication_fs.py inspects pending media itself.
  inspects: true,
  boundary: (location) => ({ space: 'container', folder: path.posix.resolve(location.path) }),
  location: () => null,
  label: (location) => location.path,
  publication: (root) => (op, params, options) => processOperation('python3',
    [new URL('../../publication_fs.py', import.meta.url).pathname, op, root.path, JSON.stringify(params)], options),
  directory: (root, relative, page) => listMountedDirectory(root, relative, page),
  createFolder: (root, relative, name, version) => createMountedFolder(root, relative, name, version),
};
