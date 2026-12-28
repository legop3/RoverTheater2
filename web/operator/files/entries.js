// The entries of the open folder: folders from every library here, mount
// points below it and folders elsewhere, then files here and elsewhere; or
// the search's results.
import { isPendingName } from '../../../server/storage/paths.mjs';
import { libraryLabel } from '../../ui.jsx';
import { fold, within, join } from '../../browser/format.js';

export function folderEntries({ listing, found, roots, path, replays, searching }) {
  // Folders from every library here, mounts below and folders elsewhere; then files.
  const folders = new Map();
  const addFolder = (name, extra = {}) => {
    const k = 'd:' + fold(name);
    const entry = folders.get(k) || {
      key: k,
      name,
      at: path,
      directory: true,
      holders: [],
      notes: [],
      modified: null,
    };
    if (extra.holder) entry.holders.push(extra.holder);
    if (extra.note && !entry.notes.includes(extra.note)) entry.notes.push(extra.note);
    if (extra.modified && (!entry.modified || extra.modified > entry.modified))
      entry.modified = extra.modified;
    folders.set(k, entry);
  };
  const failures = listing.items.filter((x) => x.failed);
  const local = listing.items.filter((x) => x.root);
  for (const item of local)
    if (item.directory)
      addFolder(item.name, {
        holder: { root: item.root, relative: item.relative },
        modified: item.modified,
      });
  for (const r of roots)
    if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path))
      addFolder(r.mount.slice(path ? path.length + 1 : 0).split('/')[0], {
        note: 'library ' + libraryLabel(r),
      });
  for (const x of listing.items) if (x.away && x.directory) addFolder(x.name);
  if (replays !== null)
    for (const f of folders.values())
      if (fold(join(path, f.name)) === fold(replays)) f.notes.push('replays');
  const several = new Set(local.map((x) => x.root.id)).size > 1;
  for (const f of folders.values())
    f.where = several ? f.holders.map((h) => libraryLabel(h.root)).join(', ') : '';
  // Uploads waiting for approval are listed above the files, not among them.
  const files = local
    .filter((i) => !i.directory && !isPendingName(i.name))
    .map((item) => ({
      key: 'f:' + item.root.id + ':' + item.name,
      name: item.name,
      at: path,
      size: item.size,
      modified: item.modified,
      root: item.root,
      relative: item.relative,
      where: libraryLabel(item.root),
    }))
    // Files on other installations or only in the cache: read-only.
    .concat(
      listing.items
        .filter((x) => x.away && !x.directory)
        .map((x) => ({
          key: 'x:' + x.name + ':' + (x.cid || x.size) + ':' + x.where,
          name: x.name,
          size: x.size,
          where: x.where,
          item: x.item,
          elsewhere: true,
        })),
    );
  const strip = (name) => (path ? name.slice(path.length + 1) : name);
  const entries = searching
    ? found.items.map((x) => ({
        key: 's:' + x.id,
        id: x.id,
        name: strip(x.name),
        path: x.name,
        size: x.size,
        found: true,
        state: x.state,
        where: x.location + (x.onlineCopies > 0 ? ' · ' + x.onlineCopies + ' copies' : ''),
        notes: x.duplicate ? ['CID ' + x.duplicate.slice(-12)] : [],
      }))
    : [...folders.values(), ...files];
  return { entries, failures };
}
