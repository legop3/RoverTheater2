// Resolve what a chat message names: titles and links to playable
// descriptors (without downloading anything), and theater names to theaters.
import { searchCatalog, searchTitles } from '../library/catalog.mjs';
import { displayTitle } from '../theater/screen.mjs';

const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'];

// A link plays as given (YouTube links through the YouTube path). Otherwise
// choose the best library result; with none, fall back to a YouTube search.
// youtube: skip the library.
export function selectRequest(q, library, c, { youtube = false } = {}) {
  q = q.trim();
  if (!q || q.length > 1500) throw Error('Enter a media name or link');
  if (youtube && !c.youtube) throw Error('YouTube is disabled');
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(q)) {
    const u = new URL(q);
    if (u.username || u.password || !['http:', 'https:'].includes(u.protocol))
      throw Error('Only http(s) links without credentials are accepted');
    if (c.youtube && YOUTUBE_HOSTS.includes(u.hostname))
      return { kind: 'youtube', relative: q, path: u.href };
    return { kind: 'url', relative: q, path: u.href };
  }
  const search = { kind: 'youtube', relative: q, path: 'ytdl://ytsearch1:' + q };
  if (youtube) return search;
  // The best match plays; find lists the rest. A title that only resembles the
  // query is suggested, never played (PLAN.md 1.7 rule 6).
  const found = searchCatalog(library, q);
  if (found.close && found.length)
    throw Object.assign(
      Error('Not found: ' + q + '. Closest: ' + displayTitle(found[0].relative) + '.'),
      { code: 'CLOSE', closest: found[0].relative },
    );
  if (found.length) return found[0];
  if (c.youtube) return { ...search, fallback: true };
  throw Object.assign(Error('No library match for ' + q + '.'), { code: 'NO_MATCH' });
}

// Split letter and number runs as well as punctuation. This supports natural
// fragments of any name without generating positional aliases from list order.
const words = (value) =>
  String(value)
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
  const fragments = eligible.filter((d) =>
    query.every((token) =>
      d.tokens.some(
        (word) => word === token || (!number(token) && token.length >= 2 && word.startsWith(token)),
      ),
    ),
  );
  if (fragments.length) return fragments.map((d) => d.theater);
  if (!spelling || key.length < 3 || query.every(number)) return [];

  // Close misspellings, with the library's typo rules. Ties mean the caller must ask.
  return searchTitles(eligible, input, (d) => d.theater.name, { bestOnly: true }).map(
    (d) => d.theater,
  );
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
    const found = scope.length ? matchTheaters(at ? at[1] : slash[2], scope, { spelling }) : [];
    if (found.length) return mark(found);
  }
  const whole = matchTheaters(value, local, { spelling });
  if (whole.length) return mark(whole);
  const parts = value.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
  if (parts.length < 2) return [];
  // Each part may name a theater here, another household's ("Den at host"), or all.
  const each = parts.map((part) => resolveTheaters(part, room, entries, { spelling }));
  return each.every((m) => m.length && !m.ambiguous)
    ? [...new Map(each.flat().map((t) => [t.address, t])).values()]
    : [];
}
function mark(found) {
  if (found.length > 1) found.ambiguous = true;
  return found;
}
