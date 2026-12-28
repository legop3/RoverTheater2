// The one merged view of every playable file, wherever its bytes live.
// Search, folder playback, autoplay and the operator browser all read entries
// from here. No other module merges sources.
//
// Source kinds, in playback preference order:
//   local    an indexed file in an attached library on this installation
//   original a file another installation shares, played by its CID
//   shared   a copy in the distributed cache, here or on a peer
//
// Merge rule: sources with the same name and the same content ID are one entry.
// A peer original also joins a file of this installation with the same name and
// size and no conflicting content ID: both installations read the same share.
// A local file not yet added to Kubo has no content ID; it joins an entry with
// the same name and size only when that entry holds nothing but exactly one
// cache copy. Everything else stays separate, so two different files with the
// same name remain an explicit choice.

const rank = { local: 0, original: 1, shared: 2 };

export const fold = (value) => String(value).normalize('NFKC').toLowerCase();

export const sourceKey = (source) =>
  source.kind === 'local'
    ? 'local:' + source.path
    : source.kind === 'original'
      ? 'peer:' + source.node + '/' + source.id
      : 'cid:' + source.cid;

// Collect playable sources from the library facade. `node` labels local files so
// folder requests qualified by instance can select them.
export function librarySources(library, node) {
  return [
    ...(library.shared?.() || []).map((x) => ({
      kind: 'shared',
      relative: x.name,
      size: x.size,
      cid: x.cid,
    })),
    ...library.local().map((x) => ({
      kind: 'local',
      relative: x.name ?? x.relative,
      path: x.path,
      size: x.size,
      cid: x.cid || null,
      node,
      row: x,
    })),
    ...(library.remoteOriginals?.() || []).map((x) => ({
      kind: 'original',
      relative: x.name,
      id: x.id,
      node: x.node,
      size: x.size,
      cid: x.cid || null,
      installation: x.installation,
    })),
  ];
}

export function mergeSources(sources) {
  const entries = [],
    byName = new Map();
  for (const source of sources) {
    if (!source.relative) continue;
    const name = fold(source.relative);
    const sameName = byName.get(name) || [];
    let entry;
    if (source.cid) entry = sameName.find((e) => e.cid === source.cid);
    else {
      const cached = sameName.filter(
        (e) => e.size === source.size && e.sources.every((s) => s.kind === 'shared'),
      );
      if (cached.length === 1 && cached[0].sources.length === 1) entry = cached[0];
    }
    // Two installations attached to the same share advertise the same files.
    // A peer's original with the path and size of a file here is that file.
    if (!entry && source.kind === 'original') {
      entry = sameName.find(
        (e) =>
          e.size === source.size &&
          (!e.cid || !source.cid || e.cid === source.cid) &&
          e.sources.some((s) => s.kind === 'local'),
      );
      if (entry) entry.cid ||= source.cid || null;
    }
    if (!entry) {
      entry = { name: source.relative, size: source.size, cid: source.cid || null, sources: [] };
      entries.push(entry);
      byName.set(name, [...sameName, entry]);
    }
    entry.sources.push(source);
  }
  for (const entry of entries) entry.sources.sort((a, b) => rank[a.kind] - rank[b.kind]);
  // A cache copy kept under an old name (the file was moved or renamed) is not a
  // separate title when the same content is available under a live name.
  const live = new Set(
    entries.filter((e) => e.cid && e.sources.some((s) => s.kind !== 'shared')).map((e) => e.cid),
  );
  return entries.filter((e) => !(live.has(e.cid) && e.sources.every((s) => s.kind === 'shared')));
}

export const catalogEntries = (library, node) => mergeSources(librarySources(library, node));

// A request for a library title names the entry, not a source: sources are
// chosen when it plays (library.open). prefer puts one source first, such as
// the instance a folder request named.
export const descriptor = (entry, source = entry.sources[0]) => ({
  kind: 'entry',
  relative: entry.name,
  size: entry.size,
  cid: entry.cid || null,
  prefer: sourceKey(source),
});

export const entryKey = (item) =>
  'entry:' + fold(item.relative ?? item.name) + '\n' + (item.cid || item.size);

// The entry a request names in the current catalog: the same name, and the
// same content ID, or the same size where either has no ID yet.
export function findEntry(entries, item) {
  const name = fold(item.relative),
    same = entries.filter((e) => fold(e.name) === name);
  const matches =
    item.cid && same.some((e) => e.cid === item.cid)
      ? same.filter((e) => e.cid === item.cid)
      : same.filter((e) => e.size === item.size && (!item.cid || !e.cid));
  return (
    matches.find((e) => e.sources.some((s) => sourceKey(s) === item.prefer)) || matches[0] || null
  );
}

// Where an entry's bytes are: here, on another installation, or only in the cache.
export const whereIs = (entry, here) =>
  entry.sources.some((s) => s.kind === 'local')
    ? here
    : (entry.sources.find((s) => s.kind === 'original')?.installation ?? 'Network cache');

// A tree folder's entries and subfolders that live elsewhere: on another
// installation or only in the cache. The file manager lists them, read-only,
// beside the libraries attached here.
export function elsewhere(library, path = '') {
  const at = path ? path.split('/').map(fold) : [],
    folders = new Map(),
    items = [];
  for (const entry of catalogEntries(library)) {
    if (entry.sources.some((s) => s.kind === 'local')) continue;
    const parts = entry.name.split('/');
    if (parts.length <= at.length || !at.every((p, i) => fold(parts[i]) === p)) continue;
    if (parts.length > at.length + 1) {
      folders.set(fold(parts[at.length]), parts[at.length]);
      continue;
    }
    items.push({
      name: parts.at(-1),
      size: entry.size,
      cid: entry.cid,
      item: descriptor(entry),
      where: whereIs(entry),
    });
  }
  return { folders: [...folders.values()].sort((a, b) => a.localeCompare(b)), items };
}
