// The one merged view of every playable file, wherever its bytes live.
// Search, folder playback, autoplay and the operator browser all read entries
// from here. No other module merges sources.
//
// Source kinds, in playback preference order:
//   local    an indexed file in an attached library on this installation
//   nas      the same, on a network share read through the private reader
//   original a file another installation shares directly
//   shared   a verified copy in the distributed cache
//
// Merge rule: sources with the same name and the same content ID are one entry.
// A peer original also joins a file of this installation with the same name and
// size and no conflicting content ID: both installations read the same share.
// A source without a content ID joins an entry with the same name and size only
// when that entry holds nothing but exactly one cache copy (a household cached the
// file before its owner advertised the ID). Everything else stays separate, so
// two different files with the same name remain an explicit choice.
import { createHash } from 'node:crypto';
import { folderPolicy } from './tree.mjs';
import { mediaStem, isStreamName } from '../storage/paths.mjs';

// The persistent catalog: verified content, its sources and copies.
// Authoritative local media inventory; peer claims are not verified local bytes.
export const CATALOG_VERSION = 6;
export const sourceVersion = row => createHash('sha256').update(JSON.stringify([row.path,row.size,row.mtime])).digest('hex');
export const sourceId = (node,row) => createHash('sha256').update(JSON.stringify([node,sourceVersion(row)])).digest('hex');
export function initializeCatalog(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_content (
      cid TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0),
      hash TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS catalog_verified_bytes ON catalog_content(hash,size) WHERE verified=1;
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
    CREATE TABLE IF NOT EXISTS catalog_providers (
      peer TEXT NOT NULL,cid TEXT NOT NULL,seen INTEGER NOT NULL,
      PRIMARY KEY(peer,cid)
    );
    CREATE TABLE IF NOT EXISTS catalog_acquired_sources (
      node TEXT NOT NULL, source_id TEXT NOT NULL, cid TEXT NOT NULL,
      PRIMARY KEY(node,source_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_pending_pins (
      store_id TEXT NOT NULL, cid TEXT NOT NULL, repository TEXT NOT NULL,
      PRIMARY KEY(store_id,cid,repository)
    );
    CREATE TABLE IF NOT EXISTS catalog_aliases (
      cid TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(cid,name)
    );
  `);
}
export function rememberContent(db,item,{verified=false}={}) {
  const old=db.prepare('SELECT * FROM catalog_content WHERE cid=?').get(item.cid);
  if(old && (old.size!==item.size || old.hash!==item.hash)) {
    if(!verified || old.verified) return false;
    db.prepare('DELETE FROM catalog_providers WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_aliases WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_content WHERE cid=?').run(item.cid);
  }
  db.prepare(`INSERT INTO catalog_content(cid,name,size,hash,verified) VALUES(?,?,?,?,?)
    ON CONFLICT(cid) DO UPDATE SET verified=max(verified,excluded.verified)`)
    .run(item.cid,item.name,item.size,item.hash,Number(verified));
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(item.cid,item.name);
  return true;
}
export function linkSource(db,row,cid) {
  const version=sourceVersion(row);
  db.prepare('UPDATE catalog_sources SET cid=? WHERE path=? AND version=?').run(cid,row.path,version);
  // A local rename can point into a private library. Its new path belongs
  // only to the source index. SharedLibrary publishes eligible rows itself.
}
export function replaceRoot(db,id,rows) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE catalog_sources SET availability='removed' WHERE root_id=?").run(id);
    const put=db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,availability,cid)
      VALUES(?,?,?,?,?,?,'online',NULL) ON CONFLICT(root_id,relative) DO UPDATE SET
      cid=CASE WHEN version=excluded.version THEN cid ELSE NULL END,
      path=excluded.path,size=excluded.size,mtime=excluded.mtime,version=excluded.version,availability='online'`);
    for(const row of rows) put.run(id,row.relative,row.path,row.size,row.mtime,sourceVersion(row));
    db.prepare("DELETE FROM catalog_sources WHERE root_id=? AND availability='removed'").run(id);
    db.exec('COMMIT');
  } catch(e) {db.exec('ROLLBACK');throw e;}
}
export function markRootOffline(db,id) {
  db.prepare("UPDATE catalog_sources SET availability='offline' WHERE root_id=?").run(id);
}
export function catalogItems(db,{cacheOnly=false}={}) {
  const names = cacheOnly ? 'catalog_aliases' : `(SELECT cid,name FROM catalog_aliases
    UNION SELECT cid,relative FROM catalog_sources WHERE availability='online' AND cid IS NOT NULL)`;
  return db.prepare(`SELECT c.cid,c.size,c.hash,c.verified,a.name FROM catalog_content c
    JOIN ${names} a ON a.cid=c.cid ORDER BY a.name COLLATE NOCASE`).all();
}

const rank = { local: 0, nas: 1, original: 2, shared: 3 };
const fold = (value) => String(value).normalize('NFKC').toLowerCase();
const kindOf = (source) => source.kind === 'local' && source.path?.startsWith('nas:') ? 'nas' : source.kind;

export const sourceKey = (source) =>
  source.kind === 'local' ? 'local:' + source.path
    : source.kind === 'original' ? 'peer:' + source.node + '/' + source.id
      : 'cid:' + source.cid;

// Collect playable sources from the library facade. `node` labels local files so
// folder requests qualified by instance can select them.
export function librarySources(library, node) {
  return [
    ...(library.shared?.() || []).map((x) => ({ kind: 'shared', relative: x.name, size: x.size, cid: x.cid })),
    ...library.local().map((x) => ({ kind: 'local', relative: x.name ?? x.relative, path: x.path, size: x.size,
      cid: x.cid || null, node, row: x })),
    ...(library.remoteOriginals?.() || []).map((x) => ({ kind: 'original', relative: x.name, id: x.id,
      node: x.node, size: x.size, cid: x.cid || null, installation: x.installation })),
  ];
}

export function mergeSources(sources) {
  const entries = [], byName = new Map();
  for (const source of sources) {
    if (!source.relative) continue;
    const name = fold(source.relative);
    const sameName = byName.get(name) || [];
    let entry;
    if (source.cid) entry = sameName.find((e) => e.cid === source.cid);
    else {
      const cached = sameName.filter((e) => e.size === source.size && e.sources.every((s) => s.kind === 'shared'));
      if (cached.length === 1 && cached[0].sources.length === 1) entry = cached[0];
    }
    // Two installations attached to the same share advertise the same files.
    // A peer's original with the path and size of a file here is that file.
    if (!entry && source.kind === 'original') {
      entry = sameName.find((e) => e.size === source.size && (!e.cid || !source.cid || e.cid === source.cid) &&
        e.sources.some((s) => s.kind === 'local'));
      if (entry) entry.cid ||= source.cid || null;
    }
    if (!entry) {
      entry = { name: source.relative, size: source.size, cid: source.cid || null, sources: [] };
      entries.push(entry);
      byName.set(name, [...sameName, entry]);
    }
    entry.sources.push(source);
  }
  for (const entry of entries) entry.sources.sort((a, b) => rank[kindOf(a)] - rank[kindOf(b)]);
  // A cache copy kept under an old name (the file was moved or renamed) is not a
  // separate title when the same content is available under a live name.
  const live = new Set(entries.filter((e) => e.cid && e.sources.some((s) => s.kind !== 'shared')).map((e) => e.cid));
  return entries.filter((e) => !(live.has(e.cid) && e.sources.every((s) => s.kind === 'shared')));
}

export const catalogEntries = (library, node) => mergeSources(librarySources(library, node));

// Strip internal fields before a source becomes a persisted request descriptor.
export function descriptor({ row, installation, ...source }) {
  return source;
}

// One title search across the whole library, stream files included.
export function searchCatalog(library, query, options) {
  const items = catalogEntries(library).map((entry) => ({ name: entry.name, item: descriptor(entry.sources[0]) }));
  return searchTitles(items, query, (x) => x.name, options).map((x) => x.item);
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
  const instances = (discovery?.entries() || []).map(({ room, node }) => ({ host: new URL(room).hostname, node }));
  const entries = catalogEntries(library, discovery?.node);
  const selected = new Map();
  for (const name of names)
    for (const [key, source] of resolveFolder(name, entries, instances))
      if (!selected.has(key)) selected.set(key, descriptor(source));
  const items = [...selected.values()];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function resolveFolder(name, entries, instances) {
  const segments = fold(name.trim()).split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) throw Error('Enter a folder name or instance/folder');
  let pick = (entry) => entry.sources[0];
  if (segments.length > 1) {
    const matches = instances.filter(({ host }) => host === segments[0] || host.split('.').includes(segments[0]));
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
    folders.get(folder).push([entry.cid ? 'cid:' + entry.cid + '\n' + entry.name : sourceKey(source), source]);
  }
  if (!folders.size) throw Error('No playable files in ' + name);
  if (folders.size > 1) throw Error('Which folder? ' + [...folders.keys()].slice(0, 5).join(', '));
  return folders.values().next().value;
}

// Title search shared by chat requests, the operator library and theater names.
// Names split into words (letter runs and number runs) with case and accents folded.
// Tiers, first nonempty wins, so a correct spelling never shows typo noise:
//   1. every query word is a word of the title or its folders, or a prefix of one, any order
//   2. the same, allowing a small typo in words of four letters or more
//   3. the query typed without spaces equals or nearly equals the words from one word onward
const words = (s) => String(s).normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').match(/\p{L}+|\p{N}+/gu) || [];
const isNumber = (w) => /^\p{N}/u.test(w);
const allowed = (n) => (n < 4 ? 0 : n < 6 ? 1 : 2);
const slack = (w) => (isNumber(w) ? 0 : allowed(w.length));
// Optimal string alignment distance: insertions, deletions, substitutions, swaps.
function distance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev2 = [], prev = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], prev2[j - 2] + 1);
    }
    [prev2, prev] = [prev, row];
  }
  return prev[b.length];
}
// Cost of one query word against one name word, or Infinity.
function wordCost(q, w, typos) {
  if (isNumber(q)) return q.replace(/^0+(?=.)/, '') === w.replace(/^0+(?=.)/, '') ? 0 : w.startsWith(q) ? 1 : Infinity;
  if (w === q) return 0;
  if (w.startsWith(q)) return 1;
  if (!typos || !slack(q)) return Infinity;
  const d = Math.min(distance(q, w, slack(q)), distance(q, w.slice(0, q.length), slack(q)));
  return d <= slack(q) ? 2 + d : Infinity;
}
const parsed = new Map();
function parse(full) {
  let doc = parsed.get(full);
  if (doc) return doc;
  const parts = full.split(/[\\/]/), title = words(mediaStem(parts.pop()));
  doc = { title, folders: words(parts.join(' ')), joined: title.join('') };
  if (parsed.size > 200000) parsed.clear();
  parsed.set(full, doc);
  return doc;
}
// Lower is better. Title words cost less than folder words.
function score(doc, query, tier) {
  if (tier < 3) {
    // Each query word claims a different word of the name.
    const all = [...doc.title, ...doc.folders], used = new Set();
    let total = 0;
    for (const q of query) {
      let best = Infinity, at = -1;
      all.forEach((w, i) => {
        const cost = used.has(i) ? Infinity : (i < doc.title.length ? 0 : 4) + wordCost(q, w, tier === 2);
        if (cost < best) [best, at] = [cost, i];
      });
      if (best === Infinity) return Infinity;
      used.add(at);
      total += best;
    }
    return doc.joined === query.join('') ? -1 : total;
  }
  const q = query.join(''), limit = allowed(q.length);
  if (q.length < 4) return Infinity;
  let best = Infinity;
  for (const list of [doc.title, doc.folders])
    for (let i = 0; i < list.length; i++) {
      if (list[i][0] !== q[0]) continue;
      const run = list.slice(i).join('');
      const d = run.startsWith(q) ? 0 : distance(q, run.slice(0, q.length), limit);
      if (d <= limit) best = Math.min(best, d + (run.length === q.length ? 0 : 1) + (list === doc.folders ? 4 : 0));
    }
  return best;
}
// bestOnly returns every result tied for the best score, so a caller can ask which (theater names).
export function searchTitles(items, query, name = (x) => x.name, { bestOnly = false } = {}) {
  const q = words(mediaStem(String(query).trim()));
  if (!q.length) return [];
  // A typed file name, path or title wins, exact capitals first.
  const raw = String(query).trim(), lower = raw.toLowerCase();
  const typed = (n) => {
    const forms = [n, n.split(/[\\/]/).pop()];
    forms.push(mediaStem(forms[1]), mediaStem(n));
    return forms.includes(raw) ? 0 : forms.some((f) => f.toLowerCase() === lower) ? 1 : 2;
  };
  const docs = items.map((item) => ({ item, doc: parse(String(name(item))) }));
  for (const tier of [1, 2, 3]) {
    const found = [];
    for (const { item, doc } of docs) {
      const s = score(doc, q, tier);
      if (s !== Infinity) found.push({ item, s, typed: typed(String(name(item))), extra: doc.title.length, n: String(name(item)) });
    }
    if (!found.length) continue;
    found.sort((a, b) => a.typed - b.typed || a.s - b.s || a.extra - b.extra || a.n.length - b.n.length || a.n.localeCompare(b.n));
    return found.filter((r) => !bestOnly || (r.typed === found[0].typed && r.s === found[0].s)).map((r) => r.item);
  }
  return [];
}

// The operator browser lists the merged catalog, including cache copies with no
// online provider. Duplicates list physical files unmerged.
// path limits the results to a tree folder and everything below it.
export function browse(net, q = '', offset = 0, filter = 'all', sort, duplicates, path = '') {
  const c = net.store.config(),
    online = net.network.availability(),
    localCopies = new Set(net.network.playable().map((x) => x.cid)),
    policy = folderPolicy(c.folders);
  const cache = catalogItems(net.store.db, { cacheOnly: true })
    .map((x) => ({ kind: 'shared', relative: x.name, size: x.size, cid: x.cid }));
  const sources = [...cache, ...librarySources({ local: () => net.library.local(), remoteOriginals: () => net.originals() })];
  const matches = filter === 'duplicates' && duplicates ? duplicates.matches(net.library.local()) : new Map();
  const entries = filter === 'duplicates'
    ? sources.filter((x) => x.kind === 'local').map((x) => ({ name: x.relative, size: x.size, cid: x.cid, sources: [x] }))
    : mergeSources(sources);
  const items = entries.map(({ name, size, cid, sources: [first] }) => {
    const stored = localCopies.has(cid), onlineCopies = cid ? online.get(cid)?.size || 0 : 0;
    const common = { kind: 'file', cid, stored, name, size, onlineCopies };
    if (first.kind === 'local') {
      const row = first.row, shared = c.network.enabled && policy.file(row.name, 'shared');
      return { ...common, id: 'local:' + sourceId(net.network.id, row), duplicate: matches.get(row.path),
        location: matches.has(row.path) ? row.root_id : 'Here', local: true, shared, available: true,
        state: !shared ? 'Local only'
          : net.network.shaped && net.network.activeRepos().length ? 'Sharing from source' : 'Waiting to join' };
    }
    if (first.kind === 'original')
      return { ...common, id: first.node + ':' + first.id, location: stored ? 'Here' : first.installation,
        state: stored ? 'Stored here' : 'Available from original', local: stored, shared: true, available: true };
    return { ...common, id: cid + ':' + createHash('sha256').update(name).digest('hex'), replica: true,
      location: stored ? 'Here' : 'Theater network',
      state: stored ? 'Stored here' : onlineCopies ? 'Available from peers' : 'Offline',
      local: stored, shared: true, available: stored || (!!onlineCopies && c.network.enabled && net.network.shaped) };
  });
  const folder = path.normalize('NFKC').toLowerCase();
  const filtered = items.filter(
    (x) => (!folder || x.name.normalize('NFKC').toLowerCase().startsWith(folder + '/')) && (
      filter === 'all' ||
      (filter === 'duplicates' && x.duplicate) ||
      (filter === 'here' && x.local) ||
      (filter === 'stored' && x.stored) ||
      (filter === 'network' && x.shared) ||
      (filter === 'streams' && isStreamName(x.name)) ||
      (filter === 'offline' && !x.available)),
  );
  const rows = q.trim()
    ? searchTitles(filtered, q)
    : filtered.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === 'size') rows.sort((a,b) => (b.size||0)-(a.size||0));
  if (sort === 'name') rows.sort((a,b) => a.name.localeCompare(b.name));
  if (filter === 'duplicates') rows.sort((a,b) => a.duplicate.localeCompare(b.duplicate));
  return {
    scan: duplicates?.status,
    total: rows.length,
    items: rows.slice(Math.max(0, offset), Math.max(0, offset) + 100),
  };
}
// Bind the original-file service to loopback; the Go plugin forwards authenticated peer streams.
