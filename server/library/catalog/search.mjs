// Searching the catalog by title, forgiving typos.

import MiniSearch from 'minisearch';
import { mediaStem } from '../../storage/paths.mjs';
import { catalogEntries, descriptor } from './entries.mjs';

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
