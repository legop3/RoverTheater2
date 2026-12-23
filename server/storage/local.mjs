// Reading library folders. Every library is a folder in the container.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { assertLibraryItemPath, reservedLibraryPath } from './paths.mjs';

// Where libraries are; tests point it at a temporary folder.
export const MEDIA = process.env.RT2_MEDIA || '/media';
const compareNames = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// The absolute path of an item in a library.
export const itemPath = (root, relative = '') =>
  relative ? path.join(root.path, assertLibraryItemPath(relative)) : root.path;

export function openMountedFile(root, row) {
  if (itemPath(root, row.relative) !== row.path) throw Error('Source changed');
  return fs.open(row.path, constants.O_RDONLY | constants.O_NONBLOCK);
}

// One page of a folder, by name: entries after `after`, at most `limit`.
export async function listMountedDirectory(root, relative = '', { after = '', limit = 100 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000)
    throw Error('Invalid directory page size');
  const folder = itemPath(root, relative),
    items = [];
  for await (const entry of await fs.opendir(folder)) {
    if (
      entry.name <= after ||
      reservedLibraryPath(entry.name) ||
      (!entry.isFile() && !entry.isDirectory())
    )
      continue;
    items.push({ name: entry.name, directory: entry.isDirectory() });
    // Bound memory independently of the number of entries on disk.
    if (items.length >= (limit + 1) * 2) {
      items.sort(compareNames);
      items.length = limit + 1;
    }
  }
  items.sort(compareNames);
  const more = items.length > limit;
  if (more) items.length = limit;
  // Size and modification time for the returned page only; an entry removed meanwhile has none.
  await Promise.all(
    items.map(async (item) => {
      const st = await fs.lstat(path.join(folder, item.name)).catch(() => null);
      if (st)
        Object.assign(item, {
          size: item.directory ? null : st.size,
          modified: st.mtime.toISOString(),
        });
    }),
  );
  return { items, next: more ? items.at(-1).name : null };
}
