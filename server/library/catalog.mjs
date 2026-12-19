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
// A source without a content ID joins an entry with the same name and size only
// when that entry holds nothing but exactly one cache copy (a household cached the
// file before its owner advertised the ID). Everything else stays separate, so
// two different files with the same name remain an explicit choice.
import Fuse from 'fuse.js';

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
    if (!entry) {
      entry = { name: source.relative, size: source.size, cid: source.cid || null, sources: [] };
      entries.push(entry);
      byName.set(name, [...sameName, entry]);
    }
    entry.sources.push(source);
  }
  for (const entry of entries) entry.sources.sort((a, b) => rank[kindOf(a)] - rank[kindOf(b)]);
  return entries;
}

export const catalogEntries = (library, node) => mergeSources(librarySources(library, node));

// Strip internal fields before a source becomes a persisted request descriptor.
export function descriptor({ row, installation, ...source }) {
  return source;
}

// Library titles and configured streams share one search.
export function searchCatalog(library, streams, query, options) {
  const items = [
    ...catalogEntries(library).map((entry) => ({ name: entry.name, item: descriptor(entry.sources[0]) })),
    ...streams.map((x) => ({ name: x.name, item: {
      kind: 'stream', relative: x.name, path: x.url, usable: x.usable !== false,
      ...(x.local === false ? { peerStream: true } : {}),
    } })),
  ];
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

// Fuse.js title search shared by playback requests and the operator library.
// Normalization handles filename punctuation and spacing; Fuse does approximate matching.

const mediaExtension =
  /\.(mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/i;
// Normalize punctuation, diacritics and spaces so a filename can be typed
// naturally. Fuse handles approximate matching, not our own edit distance.
const compact = (s) =>
  String(s)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
// Remove recognized media extensions, not arbitrary suffixes in stream or title names.
const stem = (s) => s.replace(mediaExtension, '');
// Search normalized basenames and relative paths with query-length-sensitive tolerance.
export function searchTitles(items, query, name = (x) => x.name, { bestOnly = false } = {}) {
  const q = compact(stem(String(query).trim()));
  if (!q) return [];
  const docs = items.map((item) => {
    const full = String(name(item)),
      base = full.split(/[\\/]/).pop();
    const title = compact(stem(base)),
      folderPath = compact(stem(full));
    return { item, title, full: folderPath === title ? '' : folderPath };
  });
  // Short queries are stricter to avoid matches based on a single coincidental character.
  const threshold = q.length < 3 ? 0 : q.length < 5 ? 0.26 : 0.35;
  const fuse = new Fuse(docs, {
    keys: [
      { name: 'title', weight: 0.85 },
      { name: 'full', weight: 0.15 },
    ],
    includeScore: true,
    ignoreLocation: true,
    ignoreFieldNorm: true,
    threshold,
  });
  const exact = (x) => (x.item.title === q || x.item.full === q ? 0 : 1);
  const compare = (a, b) =>
    exact(a) - exact(b) ||
    (exact(a) && (a.score - b.score ||
      Math.abs(a.item.title.length - q.length) - Math.abs(b.item.title.length - q.length)));
  const results = fuse.search(q).sort((a, b) => compare(a, b) || a.refIndex - b.refIndex);
  return results.filter((r) => !bestOnly || compare(r, results[0]) === 0)
    .map((r) => r.item.item);
}
