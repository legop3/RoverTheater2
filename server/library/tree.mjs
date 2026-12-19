// The library tree. Each attached library is mounted at a folder path; a file's
// name everywhere (search, folders, peers, public page) is its tree path.
import { proposedPath } from '../submission-manifest.mjs';

// '' is the top of the tree. Anything else is a validated relative folder path.
export function mountPath(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') throw Error('Invalid mount folder');
  return proposedPath(value.replace(/^\/+|\/+$/g, ''));
}

export const treePath = (mount, relative) => mount ? mount + '/' + relative : relative;

// Attach tree names to indexed rows of the given roots.
export function nameRows(rows, roots) {
  const mounts = new Map(roots.map((r) => [r.id, r.mount || '']));
  return rows.map((row) => ({ ...row, name: treePath(mounts.get(row.root_id) || '', row.relative) }));
}
