// Resolve human-entered theater names against the actual configured names.
// Unlike media search, a close second match is significant: it must not be
// silently discarded when the result determines which screen to control.
import Fuse from 'fuse.js';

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
