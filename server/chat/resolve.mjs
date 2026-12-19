// Resolve what a chat message names: titles, streams and links to playable
// descriptors (without downloading anything), and theater names to theaters.
import { createHash } from 'node:crypto';
import Fuse from 'fuse.js';
import { sourceId } from '../media-catalog.mjs';
import { searchCatalog } from '../library/catalog.mjs';

const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'];

// One search across every library source and configured stream. An exact title
// beats a fuzzy match from any source.
export function searchMedia(q, library, c, options) {
  return searchCatalog(library, library.streams?.() || c.streams, q, options);
}
// Resolve explicit YouTube/HTTP requests under current trust settings, or choose the best library result.
export function selectRequest(q, library, c, { youtube = false } = {}) {
  q = q.trim();
  if (!q || q.length > 1500) throw Error('Enter a media name or URL');
  if (youtube) {
    if (!c.youtube) throw Error('YouTube is disabled');
    // Explicit YouTube commands also accept a YouTube link. Do not let
    // this command turn arbitrary URLs into unrestricted viewer sources.
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(q)) {
      const u = new URL(q);
      if (u.username || u.password || !['http:', 'https:'].includes(u.protocol) || !YOUTUBE_HOSTS.includes(u.hostname))
        throw Error('Enter a YouTube video URL or search');
      return { kind: 'youtube', relative: q, path: u.href };
    }
    return { kind: 'youtube', relative: q, path: 'ytdl://ytsearch1:' + q };
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(q)) {
    const u = new URL(q);
    if (u.username || u.password || !['http:', 'https:'].includes(u.protocol))
      throw Error('Only HTTP(S) URLs without credentials are accepted');
    if (c.youtube && YOUTUBE_HOSTS.includes(u.hostname))
      return { kind: 'youtube', relative: q, path: u.href };
    if (!c.directUrls)
      throw Error('Unrestricted viewer URLs are disabled; use a configured stream alias');
    return { kind: 'url', relative: q, path: u.href };
  }
  const selector = /\s+\[([a-f0-9]{12})\]$/i.exec(q);
  const title = selector ? q.slice(0,selector.index) : q;
  let matches = searchMedia(title, library, c, { bestOnly: true });
  // Short choices distinguish two originals with identical public names.
  // Local filesystem paths and private stream URLs never appear in chat.
  const local = new Map();
  function choice(item) {
    let key = item.cid;
    if (!key && item.kind === 'local') {
      if (!local.size) for (const row of library.local()) local.set(row.path,row);
      key = sourceId(library.network?.id,local.get(item.path));
    }
    return createHash('sha256').update(key || item.id || item.path).digest('hex').slice(0,12);
  }
  if (selector) {
    matches = matches.filter(item=>choice(item)===selector[1].toLowerCase());
    if (!matches.length) throw Error('That title selection is no longer available. Search again.');
  }
  const item = matches[0];
  if (matches.some((other) => other !== item && (!item.cid || other.cid !== item.cid))) {
    const names = new Set(matches.map(x=>x.relative));
    const choices = matches.slice(0,5).map(x => names.size === matches.length
      ? x.relative : x.relative + ' [' + choice(x) + ']');
    throw Error('Which title? ' + choices.join(' | '));
  }
  if (!item)
    throw Object.assign(Error('No library match for ' + q + (c.youtube ? '. Try: youtube ' + q : '.')), { code: 'NO_MATCH' });
  if (item.usable === false) throw Error('Stream needs operator approval');
  return item;
}


// Split letter and number runs as well as punctuation. This supports natural
// fragments of any name without generating positional aliases from list order.
const words = (value) => String(value)
  .normalize('NFKD')
  .toLowerCase()
  .replace(/\p{M}/gu, '')
  .match(/\p{L}+|\p{N}+/gu) || [];

const compact = (tokens) => tokens.join('');
const number = (token) => /^\p{N}+$/u.test(token);

// A name may be a unique prefix of a theater's words ("br" for Bravo).
// spelling also allows close misspellings; use it only where a theater name is expected.
export function matchTheaters(value, entries, { spelling = true } = {}) {
  const input = String(value).trim().toLowerCase();
  if (!input) return [];
  const ids = entries.filter((t) => t.address === input || t.handle === input);
  if (ids.length) return ids;

  const query = words(input);
  const key = compact(query);
  if (!key) return [];
  const docs = entries.map((theater) => {
    const tokens = words(theater.name);
    return { theater, tokens, name: compact(tokens) };
  });

  // Full names outrank every partial match, regardless of discovery order.
  const exact = docs.filter((d) => d.name === key);
  if (exact.length) return exact.map((d) => d.theater);

  // Name fragments are meaningful words or prefixes, not arbitrary single
  // characters. Numeric components are identifiers, never spelling mistakes.
  const eligible = docs.filter((d) =>
    query.filter(number).every((token) => d.tokens.includes(token)),
  );
  const fragments = eligible.filter((d) => query.every((token) =>
    d.tokens.some((word) => word === token ||
      (!number(token) && token.length >= 2 && word.startsWith(token))),
  ));
  if (fragments.length) return fragments.map((d) => d.theater);
  if (!spelling || key.length < 3 || query.every(number)) return [];

  // Fuse handles approximate spelling, using a compact normalized name so
  // punctuation, spacing and accents do not affect the score. Short queries
  // need stronger evidence. A close runner-up means the caller must ask.
  const threshold = key.length < 5 ? 0.25 : 0.34;
  const fuse = new Fuse(eligible, {
    keys: ['name'],
    includeScore: true,
    ignoreLocation: true,
    ignoreFieldNorm: true,
    threshold,
  });
  const results = fuse.search(key);
  if (!results.length) return [];
  const best = results[0].score ?? 1;
  return results
    .filter((r) => (r.score ?? 1) <= best + 0.09)
    .map((r) => r.item.theater);
}

const fold = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

// Resolve a theater name said in chat: "all", a list ("bravo and charlie"), a
// name or unique prefix here, or "cinema at host" / "host/cinema" elsewhere.
// Several matches for one name are marked ambiguous.
export function resolveTheaters(name, room, entries, { spelling = false } = {}) {
  const local = entries.filter((t) => t.room === room);
  const value = name.trim().replace(/^"(.*)"$/s, '$1');
  if (/^all( theaters)?$/.test(fold(value))) return local;
  // Handles and addresses are unique everywhere.
  const id = entries.filter((t) => t.address === fold(value) || t.handle === fold(value));
  if (id.length) return id;
  const at = /^(.+?)\s+at\s+([^\s/]+)$/i.exec(value);
  const slash = /^([^\s/]+\.[^\s/]+)\/(.+)$/.exec(value);
  if (at || slash) {
    const host = fold(at ? at[2] : slash[1]);
    const scope = entries.filter((t) => new URL(t.room).host === host);
    if (scope.length) return mark(matchTheaters(at ? at[1] : slash[2], scope, { spelling }));
  }
  const whole = matchTheaters(value, local, { spelling });
  if (whole.length) return mark(whole);
  const parts = value.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
  if (parts.length < 2) return [];
  const each = parts.map((part) => matchTheaters(part, local, { spelling }));
  return each.every((m) => m.length === 1) ? [...new Map(each.flat().map((t) => [t.address, t])).values()] : [];
}
function mark(found) {
  if (found.length > 1) found.ambiguous = true;
  return found;
}

