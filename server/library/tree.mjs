// The library tree. Each attached library is mounted at a folder path; a file's
// name everywhere (search, folders, peers, public page) is its tree path.
// Folder settings apply to tree folders, not to libraries.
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

// One folder's settings, as stored in its settings file.
export function folderSettings(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('Invalid folder settings');
  const folder = {};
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
}

// The settings found by the scans, [{path, ...settings}], as one list. A tree
// folder backed by several libraries has a file in each; the first by path
// wins, and so does the first of several replay folders (PLAN.md 2.2).
export function mergeFolders(found) {
  const sorted = found.slice().sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const seen = new Set(), folders = [], errors = [];
  let replays = null;
  for (const f of sorted) {
    if (seen.has(fold(f.path))) continue;
    seen.add(fold(f.path));
    if (f.replays && replays !== null) {
      errors.push('Replays are set to be saved in ' + replays + ' and in ' + (f.path || 'the top folder') + '. They go to ' + replays + '.');
      const { replays: _, ...rest } = f;
      folders.push(rest);
      continue;
    }
    if (f.replays) replays = f.path || 'the top folder';
    folders.push(f);
  }
  return { folders, errors };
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

// The library that stores new files placed in a tree folder: the deepest
// mount containing the folder, which must be exactly one writable library.
// writable is Library.writable, the state the last scan checked.
export function backingRoot(roots, folder, writable) {
  const f = fold(folder);
  const covering = roots.filter((r) => !r.mount || f === fold(r.mount) || f.startsWith(fold(r.mount) + '/'));
  const depth = Math.max(-1, ...covering.map((r) => (r.mount || '').length));
  const found = covering.filter((r) => (r.mount || '').length === depth && writable(r));
  const label = folder || 'the top folder';
  if (!found.length) throw Error('No writable library is mounted at ' + label);
  if (found.length > 1) throw Error('Several writable libraries are mounted at ' + label + '. Show them at different folders.');
  const root = found[0];
  return { root, relative: folder.slice((root.mount || '').length).replace(/^\//, '') };
}
