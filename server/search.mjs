// Common Fuse.js search used by playback requests and the operator library. Normalization handles filename punctuation and spacing; approximate matching is delegated to Fuse.

import Fuse from 'fuse.js';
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
export function searchTitles(items, query, name = (x) => x.name) {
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
  return fuse
    .search(q)
    .sort((a, b) => {
      // Full-title equality always wins over substring/fuzzy hits. For tied
      // approximate hits prefer the shorter title rather than a long sequel.
      const exact = (x) => (x.item.title === q || x.item.full === q ? 0 : 1);
      return (
        exact(a) - exact(b) ||
        a.score - b.score ||
        Math.abs(a.item.title.length - q.length) - Math.abs(b.item.title.length - q.length) ||
        a.refIndex - b.refIndex
      );
    })
    .map((r) => r.item.item);
}
// Kept for callers that only need to test a single name.
export function rankName(q, name) {
  return searchTitles([{ name }], q).length ? 1 : 0;
}
