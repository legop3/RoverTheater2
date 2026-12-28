// What the Files page lists: the libraries covering a folder, its listing
// and search page by page, and the tree's subfolders.

import { api } from '../../ui.jsx';
import { within, fold } from '../../browser/format.js';

const PAGE = 2000;

// Libraries whose mount contains a tree folder, with the folder's path inside each.
export function covering(roots, path) {
  return roots
    .filter((r) => r.enabled && within(r.mount || '', path))
    .map((root) => ({ root, relative: path.slice((root.mount || '').length).replace(/^\//, '') }));
}

// The one writable library new files go into: the deepest mount containing the folder.
export function backing(roots, path) {
  const list = covering(roots, path);
  const depth = Math.max(-1, ...list.map(({ root }) => (root.mount || '').length));
  const writable = list.filter(({ root }) => (root.mount || '').length === depth && root.writable);
  return writable.length === 1 ? writable[0] : null;
}

const directory = (root, relative, extra = {}, options) =>
  api(
    'library/directory?' + new URLSearchParams({ root: root.id, path: relative, ...extra }),
    options,
  );

// Entries and subfolders of a tree folder on other installations or only in the cache.
const elsewhere = (path, options) =>
  api('library/elsewhere?' + new URLSearchParams({ path }), options);

// One step of listing a tree folder: what is elsewhere first, then each
// library's pages in turn. The cursor is [library index, after].
export const folderPages = (here, path) => async (cursor, signal) => {
  if (!cursor) {
    const away = await elsewhere(path, { signal }).catch(() => ({ folders: [], items: [] }));
    return {
      items: [
        ...away.folders.map((name) => ({ away: true, directory: true, name })),
        ...away.items.map((x) => ({ ...x, away: true })),
      ],
      next: here.length ? [0, ''] : null,
    };
  }
  const [i, after] = cursor,
    { root, relative } = here[i];
  const following = (more) => (more ? [i, more] : i + 1 < here.length ? [i + 1, ''] : null);
  try {
    const p = await directory(
      root,
      relative,
      { limit: PAGE, ...(after ? { after } : {}) },
      { signal },
    );
    return { items: p.items.map((item) => ({ ...item, root, relative })), next: following(p.next) };
  } catch (e) {
    if (signal.aborted) throw e;
    return { items: [{ failed: root, error: e.message }], next: following(null) };
  }
};

// Every page of one library folder.
async function allItems(root, relative) {
  let items = [],
    after = '';
  do {
    const p = await directory(root, relative, { limit: PAGE, ...(after ? { after } : {}) });
    items = items.concat(p.items);
    after = p.next;
  } while (after);
  return items;
}

// Subfolder names of a tree folder: every library's folders there, mounts below it and folders elsewhere.
export async function subfolders(roots, path) {
  const names = new Map();
  await elsewhere(path).then(
    (x) => x.folders.forEach((name) => names.set(fold(name), name)),
    () => {},
  );
  await Promise.all(
    covering(roots, path).map(({ root, relative }) =>
      allItems(root, relative).then(
        (items) => items.filter((i) => i.directory).forEach((i) => names.set(fold(i.name), i.name)),
        () => {},
      ),
    ),
  );
  for (const r of roots)
    if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path)) {
      const name = r.mount.slice(path ? path.length + 1 : 0).split('/')[0];
      names.set(fold(name), name);
    }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export const FILTERS = [
  ['all', 'All media'],
  ['duplicates', 'Verified duplicates'],
  ['here', 'On this installation'],
  ['stored', 'Stored network copies'],
  ['network', 'Shared library'],
  ['streams', 'Streams'],
];

// Every page of a catalog search below a folder.
export const searchPages = (path, q, filter) => async (offset, signal) => {
  const p = await api(
    'library?' + new URLSearchParams({ q, filter, path, offset: offset || 0, limit: PAGE }),
    { signal },
  );
  const next = (offset || 0) + PAGE;
  return { items: p.items, checking: p.checking, next: next < p.total ? next : null };
};
