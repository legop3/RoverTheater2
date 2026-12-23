// The library tree. Each attached library is mounted at a folder path; a file's
// name everywhere (search, folders, peers, public page) is its tree path.
import { proposedPath } from '../public/manifest.mjs';

// '' is the top of the tree. Anything else is a validated relative folder path.
export function mountPath(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') throw Error('Invalid folder path');
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  return trimmed ? proposedPath(trimmed) : '';
}

export const treePath = (mount, relative) => [mount, relative].filter(Boolean).join('/');
const fold = (value) => value.normalize('NFC').toLowerCase();

// Attach tree names to indexed rows of the given roots.
export function nameRows(rows, roots) {
  const mounts = new Map(roots.map((r) => [r.id, r.mount || '']));
  return rows.map((row) => ({
    ...row,
    name: treePath(mounts.get(row.root_id) || '', row.relative),
  }));
}

// The library that stores new files placed in a tree folder: the deepest
// mount containing the folder, which must be exactly one writable library.
// writable is Library.writable, the state the last scan checked.
export function backingRoot(roots, folder, writable) {
  const f = fold(folder);
  const covering = roots.filter(
    (r) => !r.mount || f === fold(r.mount) || f.startsWith(fold(r.mount) + '/'),
  );
  const depth = Math.max(-1, ...covering.map((r) => (r.mount || '').length));
  const found = covering.filter((r) => (r.mount || '').length === depth && writable(r));
  const label = folder || 'the top folder';
  if (!found.length) throw Error('No writable library is mounted at ' + label);
  if (found.length > 1)
    throw Error(
      'Several writable libraries are mounted at ' + label + '. Show them at different folders.',
    );
  const root = found[0];
  return { root, relative: folder.slice((root.mount || '').length).replace(/^\//, '') };
}
