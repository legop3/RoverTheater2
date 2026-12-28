// The file manager's listing: one folder of the tree, searched, filtered and sorted.

import { createHash } from 'node:crypto';
import { isStreamName } from '../../storage/paths.mjs';
import { librarySources, mergeSources } from './entries.mjs';
import { sourceId } from './records.mjs';
import { searchTitles } from './search.mjs';

// The operator browser lists the merged catalog: only what can be reached now.
// Duplicates list physical files unmerged.
// path limits the results to a tree folder and everything below it.
export function browse(
  net,
  q = '',
  offset = 0,
  filter = 'all',
  sort,
  duplicates,
  path = '',
  limit = 100,
) {
  const c = net.store.config(),
    online = net.network.availability(),
    localCopies = new Set(net.network.playable().map((x) => x.cid));
  const cache = net.network
    .availableItems()
    .map((x) => ({ kind: 'shared', relative: x.name, size: x.size, cid: x.cid }));
  const sources = [
    ...cache,
    ...librarySources({ local: () => net.library.local(), remoteOriginals: () => net.originals() }),
  ];
  const matches = filter === 'duplicates' && duplicates ? duplicates.matches() : new Map();
  const entries =
    filter === 'duplicates'
      ? sources
          .filter((x) => x.kind === 'local')
          .map((x) => ({ name: x.relative, size: x.size, cid: x.cid, sources: [x] }))
      : mergeSources(sources);
  const items = entries.map(({ name, size, cid, sources: [first] }) => {
    const stored = localCopies.has(cid),
      onlineCopies = cid ? online.get(cid)?.size || 0 : 0;
    const common = { kind: 'file', cid, stored, name, size, onlineCopies };
    if (first.kind === 'local') {
      const row = first.row,
        shared = c.network.enabled;
      return {
        ...common,
        id: 'local:' + sourceId(net.network.id, row),
        duplicate: matches.get(row.path),
        location: matches.has(row.path) ? row.root_id : 'Here',
        local: true,
        shared,
        state: !shared
          ? 'Local only'
          : net.network.shaped && net.network.ready()
            ? 'Sharing from source'
            : 'Waiting to join',
      };
    }
    if (first.kind === 'original')
      return {
        ...common,
        id: first.node + ':' + first.id,
        location: stored ? 'Here' : first.installation,
        state: stored ? 'Stored here' : 'Available from original',
        local: stored,
        shared: true,
      };
    return {
      ...common,
      id: cid + ':' + createHash('sha256').update(name).digest('hex'),
      replica: true,
      location: stored ? 'Here' : 'Theater network',
      state: stored ? 'Stored here' : 'Available from peers',
      local: stored,
      shared: true,
    };
  });
  const folder = path.normalize('NFKC').toLowerCase();
  const filtered = items.filter(
    (x) =>
      (!folder ||
        x.name
          .normalize('NFKC')
          .toLowerCase()
          .startsWith(folder + '/')) &&
      (filter === 'all' ||
        (filter === 'duplicates' && x.duplicate) ||
        (filter === 'here' && x.local) ||
        (filter === 'stored' && x.stored) ||
        (filter === 'network' && x.shared) ||
        (filter === 'streams' && isStreamName(x.name))),
  );
  const rows = q.trim()
    ? searchTitles(filtered, q)
    : filtered.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === 'size') rows.sort((a, b) => (b.size || 0) - (a.size || 0));
  if (sort === 'name') rows.sort((a, b) => a.name.localeCompare(b.name));
  if (filter === 'duplicates') rows.sort((a, b) => a.duplicate.localeCompare(b.duplicate));
  return {
    checking: filter === 'duplicates' ? (duplicates?.checking ?? 0) : 0,
    total: rows.length,
    items: rows.slice(Math.max(0, offset), Math.max(0, offset) + limit),
  };
}
