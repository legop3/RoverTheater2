// The library tree. Each attached library is mounted at a folder path; a file's
// name everywhere (search, folders, peers, public page) is its tree path.
// Folder settings apply to tree folders, not to libraries.
import { proposedPath } from '../public/manifest.mjs';
import { supportsLibraryWrites } from '../storage/paths.mjs';

// '' is the top of the tree. Anything else is a validated relative folder path.
export function mountPath(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') throw Error('Invalid folder path');
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  return trimmed ? proposedPath(trimmed) : '';
}

export const treePath = (mount, relative) => [mount, relative].filter(Boolean).join('/');
const fold = (value) => value.normalize('NFC').toLowerCase();
const parentOf = (name) => name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';

// Attach tree names to indexed rows of the given roots.
export function nameRows(rows, roots) {
  const mounts = new Map(roots.map((r) => [r.id, r.mount || '']));
  return rows.map((row) => ({ ...row, name: treePath(mounts.get(row.root_id) || '', row.relative) }));
}

// Inherited settings: the nearest folder (itself, then each parent) that sets
// the key wins. Contributions and replays are not inherited.
// With the storage network on everything is shared (PLAN.md 1.4 Sharing item 1),
// so sharing is not a folder setting.
const DEFAULTS = { publicList: false, publicDownload: false };
const BOOLEAN = ['publicList', 'publicDownload'];

export function validateFolders(list = []) {
  if (!Array.isArray(list) || list.length > 1000) throw Error('Invalid folder settings');
  const folders = list.map((x) => {
    const folder = { path: mountPath(x?.path ?? '') };
    for (const key of BOOLEAN) {
      if (x[key] === undefined) continue;
      if (typeof x[key] !== 'boolean') throw Error('Invalid folder setting ' + key);
      folder[key] = x[key];
    }
    if (x.contributions !== undefined && x.contributions !== 'off') {
      if (!['files', 'folders'].includes(x.contributions)) throw Error('Invalid contribution setting');
      folder.contributions = x.contributions;
    }
    if (x.replays !== undefined && x.replays !== false) {
      if (x.replays !== true) throw Error('Invalid replay setting');
      folder.replays = true;
    }
    return folder;
  });
  if (new Set(folders.map((f) => fold(f.path))).size !== folders.length) throw Error('Duplicate folder settings');
  if (folders.filter((f) => f.replays).length > 1) throw Error('Choose one replay folder');
  return folders;
}

// Resolve settings for many folders at once (scans touch every file).
export function folderPolicy(folders) {
  const byPath = new Map(folders.map((f) => [fold(f.path), f]));
  const cache = new Map();
  const at = (folder, key) => {
    const id = key + '\n' + fold(folder);
    if (cache.has(id)) return cache.get(id);
    let path = folder, value;
    for (;;) {
      const set = byPath.get(fold(path))?.[key];
      if (set !== undefined) { value = set; break; }
      if (!path) { value = DEFAULTS[key]; break; }
      path = parentOf(path);
    }
    cache.set(id, value);
    return value;
  };
  return { at, file: (name, key) => at(parentOf(name), key) };
}

export const contributionFolders = (folders) =>
  folders.filter((f) => f.contributions).map((f) => ({ path: f.path, subfolders: f.contributions === 'folders' }));
export const replayFolder = (folders) => folders.find((f) => f.replays)?.path ?? null;
export const isContributionFolder = (folders, folder) =>
  folders.some((f) => f.contributions && fold(f.path) === fold(folder));

// The writable library that stores new files placed in a tree folder: the
// deepest mount containing the folder, which must be exactly one writable root.
export function backingRoot(roots, folder) {
  const f = fold(folder);
  const covering = roots.filter((r) => !r.mount || f === fold(r.mount) || f.startsWith(fold(r.mount) + '/'));
  const depth = Math.max(-1, ...covering.map((r) => (r.mount || '').length));
  const writable = covering.filter((r) => (r.mount || '').length === depth && r.writable && supportsLibraryWrites(r));
  const label = folder || 'the top folder';
  if (!writable.length) throw Error('No writable library is mounted at ' + label);
  if (writable.length > 1) throw Error('Several writable libraries are mounted at ' + label + '. Make only one writable.');
  const root = writable[0];
  return { root, relative: folder.slice((root.mount || '').length).replace(/^\//, '') };
}
