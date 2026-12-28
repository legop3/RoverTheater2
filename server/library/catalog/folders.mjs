// A folder named in chat, and the playlist of its files.

import { catalogEntries, descriptor, fold, sourceKey } from './entries.mjs';

// Uniformly random autoplay. The only filter is reachability: a source that
// failed recently is skipped, and an entry with no other source is left out.
// "folder a" or "folders a and b": every playable file at or below each named
// folder, shuffled. "instance/folder" limits a folder to one MRR instance.
export function folderPlaylist(query, library, discovery, random = Math.random) {
  const match = /^folder(s?)\s+(.+)$/i.exec(query.trim());
  if (!match) return null;
  const names = match[1] ? match[2].split(/\s+and\s+/i) : [match[2]];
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
