// Folders in the container below /media.
import path from 'node:path';

export default {
  protocol: 'local',
  name: 'Container folder',
  fields: [],
  picker: 'container',
  discovery: { services: [] },
  writable: true,
  boundary: (location) => ({ space: 'container', folder: path.posix.resolve(location.path) }),
  location: () => null,
  label: (location) => location.path,
};
