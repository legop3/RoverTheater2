// The chat language from PLAN.md 1.7: natural phrases, shortcuts, theater names and help.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HELP_SCREENS, COMMANDS, parse, help } from '../server/chat/grammar.mjs';

const theaters = { bravo: ['b'], 'blue lounge': ['l'], charlie: ['c'] };
// Stands in for resolveTheaters: exact names, prefixes of two letters or more, and "all".
function resolve(name, { spelling }) {
  const n = name.toLowerCase();
  if (n === 'all') return ['b', 'l', 'c'];
  if (theaters[n]) return theaters[n];
  if (spelling && n === 'bravvo') return ['b'];
  const found = Object.entries(theaters).filter(([k]) => n.length >= 2 && k.startsWith(n)).flatMap(([, v]) => v);
  return found.length === 1 ? found : [];
}
const p = (text) => parse(text, resolve);
const brief = (text) => { const r = p(text); return r && [r.id, r.q, r.targets]; };

test('commands act and conversation is ignored', () => {
  for (const text of ['skip', 'skip this', 'Skip it!', 's', 'SKIP.'])
    assert.deepEqual(brief(text), ['skip', '', null], text);
  for (const text of ['should we skip this?', 'skip lol this is boring', 'bravo is cool', 'pause for a minute',
    'please play ocean', 'i want to play', 'play', 'queue folder', 'seek later', 'help me', 'theaters near me',
    'ocean', '', 'p', 'yes 12345678'])
    assert.equal(p(text), null, text);
});

test('one theater, named before or after, natural or short', () => {
  for (const text of ['play ocean on bravo', 'bravo play ocean', 'br p ocean', 'play ocean on bravvo', 'Bravo P ocean'])
    assert.deepEqual(brief(text), ['play', 'ocean', ['b']], text);
  assert.equal(p('bravvo play ocean'), null, 'no spelling correction before the command');
  assert.deepEqual(brief('play life on mars'), ['play', 'life on mars', null]);
  assert.deepEqual(brief('play life on mars on charlie'), ['play', 'life on mars', ['c']]);
  assert.deepEqual(brief('play "ocean on bravo"'), ['play', 'ocean on bravo', null]);
  assert.deepEqual(brief('skip on blue lounge'), ['skip', '', ['l']]);
  assert.deepEqual(brief('blue lounge pause'), ['pause', '', ['l']]);
  assert.deepEqual(brief('seek 1:30 on bravo'), ['seek', '1:30', ['b']]);
  assert.equal(p('seek 1:99'), null);
  assert.deepEqual(brief('yt cats on bravo'), ['youtube', 'cats', ['b']]);
  // YouTube is a fallback of play, not a natural command of its own.
  assert.equal(brief('youtube cats'), null);
  assert.deepEqual(brief('play https://example.com/a.mp4'), ['play', 'https://example.com/a.mp4', null]);
  assert.equal(p('play ocean on bravo').named, true);
  assert.equal(p('play ocean on bravo').destination, 'bravo');
  assert.equal(p('play ocean').named, false);
});

test('every theater, groups and lists', () => {
  assert.deepEqual(brief('all skip'), ['skip', '', ['b', 'l', 'c']]);
  assert.deepEqual(brief('play ocean on all'), ['play', 'ocean', ['b', 'l', 'c']]);
  assert.deepEqual(brief('all sh'), ['shuffle', '', ['b', 'l', 'c']]);
});

test('queue, folders, questions and help topics', () => {
  assert.deepEqual(brief('queue'), ['list', '', null]);
  assert.deepEqual(brief("what's next?"), ['list', '', null]);
  assert.deepEqual(brief('q'), ['list', '', null]);
  assert.equal(p('q').mutates, false);
  assert.deepEqual(brief('q ocean'), ['queue', 'ocean', null]);
  assert.deepEqual(brief('queue on bravo'), ['list', '', ['b']]);
  assert.deepEqual(brief('bravo q'), ['list', '', ['b']]);
  assert.deepEqual(brief('queue ocean on bravo'), ['queue', 'ocean', ['b']]);
  assert.equal(p('q ocean').mutates, true);
  assert.deepEqual(brief('qf movies, shows'), ['queue-folder', 'folders movies and shows', null]);
  assert.deepEqual(brief('play folders movies and shows on bravo'), ['play-folder', 'folders movies and shows', ['b']]);
  assert.deepEqual(brief('now playing'), ['now', '', null]);
  assert.deepEqual(brief("What's playing on bravo?"), ['now', '', ['b']]);
  assert.deepEqual(brief('n'), ['now', '', null]);
  assert.deepEqual(brief('theaters all'), ['theaters', 'all', null]);
  assert.deepEqual(brief('th'), ['theaters', '', null]);
  assert.deepEqual(brief('help'), ['help', '', null]);
  assert.deepEqual(brief('h qf'), ['help', 'qf', null]);
  assert.deepEqual(brief('find ocean'), ['find', 'ocean', null]);
  assert.deepEqual(brief('contribute'), ['contribute', '', null]);
});

test('help is short, lists every command once and its examples parse', () => {
  const main = help('', { theater: 'Bravo' }), more = help('more', { theater: 'Bravo' });
  const listed = HELP_SCREENS.flat(2);
  for (const c of COMMANDS) if (!['list', 'help'].includes(c.id)) assert.ok(listed.includes(c.id), c.id);
  assert.equal(new Set(listed).size, listed.length);
  for (const text of [main, more]) {
    assert.ok(text.split('\n').length <= 7);
    assert.ok(text.split('\n').every((l) => l.length <= 40), text);
  }
  // Concrete examples after the blank line must themselves be commands.
  const examples = (text) => text.split('\n\n')[1]?.split('\n').flatMap((l) => l.replace(/^[^:]+: /, '').split(' · '))
    .filter((e) => e && !e.includes('<')) ?? [];
  for (const e of examples(main)) if (!e.startsWith('help')) assert.ok(p(e), e);
  for (const c of COMMANDS) {
    const topic = help(c.short || c.natural[0], { theater: 'Bravo', title: 'ocean' });
    assert.ok(topic, c.id);
    for (const e of examples(topic)) assert.ok(p(e), c.id + ': ' + e);
  }
  assert.equal(help('nonsense'), null);
});
