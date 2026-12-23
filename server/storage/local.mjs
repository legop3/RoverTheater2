// Keep each directory anchored while walking a mounted Linux library. Opening
// a child relative to the parent descriptor avoids following a replaced path.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { assertLibraryItemPath, reservedLibraryPath } from './paths.mjs';

// Where libraries are; tests point it at a temporary folder.
export const MEDIA = process.env.RT2_MEDIA || '/media';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = handle => '/proc/self/fd/' + handle.fd;
const revision = stat => [stat.dev, stat.ino, stat.ctimeNs].join(':');
const compareNames = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

async function withDirectory(root, relative, mount, operation) {
  const rootPath = path.relative(mount, root.path);
  const parts = [];
  for (const part of [rootPath, relative]) {
    if (part) parts.push(...assertLibraryItemPath(part).split('/'));
  }
  let handle = await fs.open(mount, directoryFlags);
  try {
    for (const component of parts) {
      const next = await fs.open(path.join(fdPath(handle), component), directoryFlags);
      await handle.close();
      handle = next;
    }
    return await operation(handle);
  } finally {
    await handle.close();
  }
}

export async function openMountedFile(root, row, mount = MEDIA) {
  const relative = assertLibraryItemPath(row.relative);
  if (path.join(root.path, relative) !== row.path) throw Error('Source changed');
  const parts = relative.split('/');
  const name = parts.pop();
  return withDirectory(root, parts.join('/'), mount, parent =>
    fs.open(path.join(fdPath(parent), name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
}

export async function listMountedDirectory(root, relative = '', options = {}, mount = MEDIA) {
  const { after = '', version = '', limit = 100 } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw Error('Invalid directory page size');
  if (after && (!version || after.includes('/'))) throw Error('Invalid directory cursor');
  return withDirectory(root, relative, mount, async handle => {
    const current = revision(await handle.stat({ bigint: true }));
    if (version && version !== current) throw Error('Folder changed. Refresh to continue.');
    const entries = await fs.opendir(fdPath(handle));
    const items = [];
    for await (const entry of entries) {
      if (entry.name <= after || reservedLibraryPath(entry.name) ||
          (!entry.isFile() && !entry.isDirectory())) continue;
      items.push({ name: entry.name, directory: entry.isDirectory() });
      // Bound memory independently of the number of entries on disk.
      if (items.length >= (limit + 1) * 2) {
        items.sort(compareNames);
        items.length = limit + 1;
      }
    }
    if (revision(await handle.stat({ bigint: true })) !== current) throw Error('Folder changed. Refresh to continue.');
    items.sort(compareNames);
    const more = items.length > limit;
    if (more) items.length = limit;
    // Size and modification time for the returned page only; an entry removed meanwhile has none.
    await Promise.all(items.map(async (item) => {
      const st = await fs.lstat(path.join(fdPath(handle), item.name)).catch(() => null);
      if (st) Object.assign(item, { size: item.directory ? null : st.size, modified: st.mtime.toISOString() });
    }));
    return { items, version: current, next: more ? items.at(-1).name : null };
  });
}

export async function createMountedFolder(root, relative, name, version, mount = MEDIA) {
  assertLibraryItemPath(name);
  if (name.includes('/') || name.startsWith('.') || name.trim() !== name ||
      name.endsWith('.') || Buffer.byteLength(name) > 255) throw Error('Invalid folder name');
  return withDirectory(root, relative, mount, async handle => {
    if (revision(await handle.stat({ bigint: true })) !== version)
      throw Error('Folder changed. Refresh to continue.');
    const folded = name.normalize('NFC').toLowerCase();
    for await (const entry of await fs.opendir(fdPath(handle))) {
      if (entry.name.normalize('NFC').toLowerCase() === folded)
        throw Error('A file or folder already has that name');
    }
    await fs.mkdir(path.join(fdPath(handle), name), { mode: 0o755 });
    await handle.sync();
  });
}
