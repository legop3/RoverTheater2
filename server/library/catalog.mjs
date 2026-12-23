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
import { createHash } from 'node:crypto';
import MiniSearch from 'minisearch';
import { mediaStem, isStreamName } from '../storage/paths.mjs';
import { createTables } from '../store.mjs';

// The persistent catalog: verified content, its sources and copies.
// Authoritative local media inventory; peer claims are not verified local bytes.
export const CATALOG_VERSION = 8;
export const sourceVersion = (row) =>
  createHash('sha256')
    .update(JSON.stringify([row.path, row.size, row.mtime]))
    .digest('hex');
export const sourceId = (node, row) =>
  createHash('sha256')
    .update(JSON.stringify([node, sourceVersion(row)]))
    .digest('hex');
export function initializeCatalog(db) {
  createTables(
    db,
    `
    CREATE TABLE IF NOT EXISTS catalog_content (
      cid TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0)
    );
    CREATE TABLE IF NOT EXISTS catalog_sources (
      root_id TEXT NOT NULL, relative TEXT NOT NULL, path TEXT NOT NULL,
      size INTEGER NOT NULL, mtime INTEGER NOT NULL, version TEXT NOT NULL,
      cid TEXT, availability TEXT NOT NULL DEFAULT 'online',
      PRIMARY KEY(root_id,relative)
    );
    CREATE INDEX IF NOT EXISTS catalog_source_path ON catalog_sources(path);
    CREATE INDEX IF NOT EXISTS catalog_source_cid ON catalog_sources(cid);
    CREATE TABLE IF NOT EXISTS catalog_copies (
      cid TEXT NOT NULL, store_id TEXT NOT NULL, repository TEXT NOT NULL, verified_at INTEGER NOT NULL,
      PRIMARY KEY(cid,store_id,repository)
    );
    CREATE TABLE IF NOT EXISTS catalog_aliases (
      cid TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(cid,name)
    );
  `,
  );
}
// A cache copy here: its CID and size. A CID already known with another size is refused.
export function rememberContent(db, item) {
  const old = db.prepare('SELECT * FROM catalog_content WHERE cid=?').get(item.cid);
  if (old && old.size !== item.size) return false;
  db.prepare('INSERT OR IGNORE INTO catalog_content(cid,name,size) VALUES(?,?,?)').run(
    item.cid,
    item.name,
    item.size,
  );
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(item.cid, item.name);
  return true;
}
export function linkSource(db, row, cid) {
  const version = sourceVersion(row);
  db.prepare('UPDATE catalog_sources SET cid=? WHERE path=? AND version=?').run(
    cid,
    row.path,
    version,
  );
  // A local rename can point into a private library. Its new path belongs
  // only to the source index. SharedLibrary publishes eligible rows itself.
}
export function replaceRoot(db, id, rows) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE catalog_sources SET availability='removed' WHERE root_id=?").run(id);
    const put =
      db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,availability,cid)
      VALUES(?,?,?,?,?,?,'online',NULL) ON CONFLICT(root_id,relative) DO UPDATE SET
      cid=CASE WHEN version=excluded.version THEN cid ELSE NULL END,
      path=excluded.path,size=excluded.size,mtime=excluded.mtime,version=excluded.version,availability='online'`);
    for (const row of rows)
      put.run(id, row.relative, row.path, row.size, row.mtime, sourceVersion(row));
    db.prepare("DELETE FROM catalog_sources WHERE root_id=? AND availability='removed'").run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export function markRootOffline(db, id) {
  db.prepare("UPDATE catalog_sources SET availability='offline' WHERE root_id=?").run(id);
}
const rank = { local: 0, original: 1, shared: 2 };
const fold = (value) => String(value).normalize('NFKC').toLowerCase();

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
    ...library
      .local()
      .map((x) => ({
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

// One title search across the whole library, stream files included.
export function searchCatalog(library, query, options) {
  const items = catalogEntries(library).map((entry) => ({
    name: entry.name,
    item: descriptor(entry),
  }));
  const found = searchTitles(items, query, (x) => x.name, options);
  return Object.assign(
    found.map((x) => x.item),
    { close: found.close },
  );
}

// Uniformly random autoplay. The only filter is reachability: a source that
// failed recently is skipped, and an entry with no other source is left out.
// "folder a" or "folders a and b": every playable file at or below each named
// folder, shuffled. "instance/folder" limits a folder to one MRR instance.
export function folderPlaylist(query, library, discovery, random = Math.random) {
  const match = /^folder(s?)\s+(.+)$/i.exec(query.trim());
  if (!match) return null;
  const names = match[1] ? match[2].split(/\s+and\s+/i) : [match[2]];
  if (names.length > 20 || query.length > 1500) throw Error('Too many folder names');
  const instances = (discovery?.entries() || []).map(({ room, node }) => ({
    host: new URL(room).hostname,
    node,
  }));
  const entries = catalogEntries(library, discovery?.node);
  const selected = new Map();
  for (const name of names)
    for (const [key, entry, source] of resolveFolder(name, entries, instances))
      if (!selected.has(key)) selected.set(key, descriptor(entry, source));
  const items = [...selected.values()];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function resolveFolder(name, entries, instances) {
  const segments = fold(name.trim()).split('/');
  if (segments.some((s) => !s || s === '.' || s === '..'))
    throw Error('Enter a folder name or instance/folder');
  let pick = (entry) => entry.sources[0];
  if (segments.length > 1) {
    const matches = instances.filter(
      ({ host }) => host === segments[0] || host.split('.').includes(segments[0]),
    );
    const hosts = [...new Set(matches.map((x) => x.host))];
    if (hosts.length > 1) throw Error('Which instance? ' + hosts.slice(0, 5).join(', '));
    if (hosts.length) {
      const nodes = new Set(matches.map((x) => x.node));
      pick = (entry) => entry.sources.find((s) => nodes.has(s.node));
      segments.shift();
    }
  }
  const folders = new Map();
  for (const entry of entries) {
    const source = pick(entry);
    if (!source) continue;
    const components = entry.name.split('/');
    components.pop();
    const folded = components.map(fold);
    const start = folded.findIndex((_, i) => segments.every((s, j) => folded[i + j] === s));
    if (start < 0) continue;
    const folder = components.slice(0, start + segments.length).join('/');
    if (!folders.has(folder)) folders.set(folder, []);
    folders
      .get(folder)
      .push([
        entry.cid ? 'cid:' + entry.cid + '\n' + entry.name : sourceKey(source),
        entry,
        source,
      ]);
  }
  if (!folders.size) throw Error('No playable files in ' + name);
  if (folders.size > 1)
    throw Object.assign(Error('Which folder? ' + [...folders.keys()].slice(0, 5).join(', ')), {
      code: 'FOLDER',
      folder: name,
      choices: [...folders.keys()],
    });
  return folders.values().next().value;
}

// Title search shared by chat, the operator browser, the public page and theater
// names (PLAN.md 2.2 Search). A name is indexed as its title (file name without
// extension), its folders and the title without spaces from each word onward,
// as letter and number runs with case, accents and leading zeros folded. Every
// query word must match a word, exactly or as its start, in any order; or the
// query without spaces matches the title without spaces. Only when nothing
// matches is the search repeated allowing typos; those results are marked close.
const runs = (s) =>
  (
    String(s)
      .normalize('NFKD')
      .toLowerCase()
      .replace(/\p{M}/gu, '')
      .match(/\p{L}+|\p{N}+/gu) || []
  ).map((w) => (/^\p{N}/u.test(w) ? w.replace(/^0+(?=.)/, '') : w));
function fields(name) {
  const parts = name.split(/[\\/]/),
    title = runs(mediaStem(parts.pop()));
  return {
    title: title.join(' '),
    folders: runs(parts.join(' ')).join(' '),
    joined: title.map((_, i) => title.slice(i).join('')).join(' '),
  };
}
const typos = (term) => (/^\p{N}+$/u.test(term) || term.length < 4 ? 0 : term.length < 6 ? 1 : 2);
const indexOptions = {
  fields: ['title', 'folders', 'joined'],
  extractField: (doc, field) => (field === 'id' ? doc.id : fields(doc.id)[field]),
  tokenize: (text) => text.split(' ').filter(Boolean),
  processTerm: (term) => term,
  searchOptions: { combineWith: 'AND', prefix: true, boost: { title: 3, joined: 2 } },
};
// One index of every name searched recently. Each search filters it to the names
// it was given; names nobody searched for a day are dropped.
const index = new MiniSearch(indexOptions),
  seen = new Map();
let sweep = 0;

// Matching items, best first. The array has close set when only typo matches were found.
// bestOnly keeps only the results tied for the best rank (theater names).
export function searchTitles(items, query, name = (x) => x.name, { bestOnly = false } = {}) {
  const words = runs(mediaStem(String(query).trim()));
  if (!words.length) return [];
  const terms = {
    combineWith: 'OR',
    queries: [
      { combineWith: 'AND', queries: [words.join(' ')] },
      ...(words.length > 1 ? [{ fields: ['joined'], queries: [words.join('')] }] : []),
    ],
  };
  const byName = new Map();
  for (const item of items) {
    const n = String(name(item));
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(item);
  }
  const now = Date.now();
  if (now > sweep) {
    sweep = now + 600000;
    const stale = [...seen].filter(([, at]) => now - at > 86400000).map(([n]) => n);
    index.discardAll(stale);
    for (const n of stale) seen.delete(n);
  }
  for (const n of byName.keys()) {
    if (!seen.has(n)) index.add({ id: n });
    seen.set(n, now);
  }
  const filter = (r) => byName.has(r.id);
  let close = false,
    found = index.search(terms, { filter });
  if (!found.length) {
    close = true;
    found = index.search(terms, { filter, fuzzy: typos });
  }
  // A typed file name, path or title wins, exact capitals first.
  const raw = String(query).trim(),
    lower = raw.toLowerCase();
  const typed = (n) => {
    const forms = [n, n.split(/[\\/]/).pop()];
    forms.push(mediaStem(forms[1]), mediaStem(n));
    return forms.includes(raw) ? 0 : forms.some((f) => f.toLowerCase() === lower) ? 1 : 2;
  };
  const ranked = found
    .map((r) => ({ n: r.id, score: r.score, typed: typed(r.id) }))
    .sort(
      (a, b) =>
        a.typed - b.typed || b.score - a.score || a.n.length - b.n.length || a.n.localeCompare(b.n),
    );
  const best = ranked.filter(
    (r) => !bestOnly || (r.typed === ranked[0].typed && r.score === ranked[0].score),
  );
  return Object.assign(
    best.flatMap((r) => byName.get(r.n)),
    { close },
  );
}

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
          : net.network.shaped && net.network.activeRepos().length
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
// Bind the original-file service to loopback; the Go plugin forwards authenticated peer streams.
