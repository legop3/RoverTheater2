import {preferAttachedTitles} from './media-catalog.mjs';
// Resolve only indexed paths. Chat text never becomes a filesystem path.
const fold = (value) => value.normalize('NFKC').toLowerCase();
const parts = (value) => fold(value).split('/');
const sourceKey = (item) => item.cid ? 'cid:' + item.cid :
  item.kind === 'local' ? 'local:' + item.path : JSON.stringify([item.node, item.id]);

function resolveFolder(name, sources, instances) {
  const segments = parts(name.trim());
  if (segments.some((s) => !s || s === '.' || s === '..'))
    throw Error('Enter a folder name or instance/folder');
  if (segments.length > 1) {
    const alias = segments[0];
    const matches = instances.filter(({ host }) => host === alias || host.split('.').includes(alias));
    const hosts = [...new Set(matches.map((x) => x.host))];
    if (hosts.length > 1) throw Error('Which instance? ' + hosts.slice(0, 5).join(', '));
    if (hosts.length) {
      const nodes = new Set(matches.map((x) => x.node));
      sources = sources.filter((item) => nodes.has(item.node));
      segments.shift();
    }
  }
  const folders = new Map();
  for (const item of sources) {
    const components = item.relative.split('/');
    components.pop();
    const path = components.map(fold);
    const start = path.findIndex((_, i) => segments.every((s, j) => path[i + j] === s));
    if (start < 0) continue;
    const folder = components.slice(0, start + segments.length).join('/');
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push(item);
  }
  if (!folders.size) throw Error('No playable files in ' + name);
  if (folders.size > 1) throw Error('Which folder? ' + [...folders.keys()].slice(0, 5).join(', '));
  return folders.values().next().value;
}

export function folderPlaylist(query, library, discovery, random = Math.random) {
  const match = /^folder(s?)\s+(.+)$/i.exec(query.trim());
  if (!match) return null;
  const names = match[1] ? match[2].split(/\s+and\s+/i) : [match[2]];
  if (names.length > 20 || query.length > 1500) throw Error('Too many folder names');
  const instances = (discovery?.entries() || []).map(({ room, node }) =>
    ({ host: new URL(room).hostname, node }));
  const sources = preferAttachedTitles([
    ...library.local().map(({ path, relative, size, cid }) =>
      ({ kind: 'local', node: discovery?.node, path, relative, size, cid })),
    ...(library.remoteOriginals?.() || []).map(({ node, id, name, size, cid }) =>
      ({ kind: 'original', node, id, relative: name, size, cid })),
    ...library.shared().map(({ name, size, cid }) => ({ kind: 'shared', relative: name, size, cid })),
  ]);
  const selected = new Map();
  for (const name of names) {
    for (const item of resolveFolder(name, sources, instances)) {
      const key = sourceKey(item);
      if (!selected.has(key)) selected.set(key, item);
    }
  }
  const items = [...selected.values()];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
