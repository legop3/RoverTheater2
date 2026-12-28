// The shared title search (PLAN.md 2.2 Search) and how chat acts on it (1.7 rule 6).

import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTitles, searchCatalog } from '../../../server/library/catalog/search.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { defaultPlayback } from '../../../server/app/config.mjs';

const names = [
  '8mb 1.mp4',
  '8mb 20.mp4',
  '8mb 2.mp4',
  'Unrelated movie.mkv',
  'Series/Some Great Movie.mp4',
  'Café Society.mkv',
  'Music/Kavinsky - Nightcall.mp3',
  'Music/Kirby/Night Market.flac',
  'Movies/Hello,Dolly 1969.mkv',
  'Shows/South Park/S02E08 Summer Sucks.mp4',
  'Music/Kirby/Clouds Park.flac',
  'Shows/Regular Show/rs_s02e01.mp4',
  'Clips/Catswing.mp4',
  'Clips/cat fish.mp4',
  'Cars 3.mkv',
  'Cars3.mp4',
  'Ocean/Ocean.mp4',
  'Ocean.mkv',
  'Clips/Lake.mp4',
  'Lake.mkv',
  'Music/dakirbNintendoMusic/Mario Kart 8 Deluxe/Disc 2/2.07 SNES Donut Plains 3.flac',
].map((name) => ({ name }));
const find = (q, o) => searchTitles(names, q, undefined, o);
const list = (q, o) => find(q, o).map((x) => x.name);

test('every word matches a word or its start, in any order, across title and folders', () => {
  assert.deepEqual(list('nightcall kavinsky'), ['Music/Kavinsky - Nightcall.mp3']);
  assert.deepEqual(list('dolly'), ['Movies/Hello,Dolly 1969.mkv']);
  assert.deepEqual(list('south park'), ['Shows/South Park/S02E08 Summer Sucks.mp4']);
  assert.deepEqual(list('cafe society'), ['Café Society.mkv']);
  assert.equal(find('dolly').close, false);
});

test('letter and number runs, leading zeros and the title without spaces', () => {
  assert.deepEqual(list('regular show s2e1'), ['Shows/Regular Show/rs_s02e01.mp4']);
  assert.deepEqual(list('cars 3'), ['Cars 3.mkv', 'Cars3.mp4']);
  assert.deepEqual(list('cars3'), ['Cars3.mp4', 'Cars 3.mkv']);
  assert.deepEqual(list('hellodolly'), ['Movies/Hello,Dolly 1969.mkv']);
  assert.deepEqual(list('donutplains'), [
    'Music/dakirbNintendoMusic/Mario Kart 8 Deluxe/Disc 2/2.07 SNES Donut Plains 3.flac',
  ]);
  assert.equal(list('8mb2')[0], '8mb 2.mp4');
  assert.equal(list('8MB-2')[0], '8mb 2.mp4');
});

test('ranking: typed name first, then title over folder, then the shorter name', () => {
  assert.equal(list('8mb 2.mp4')[0], '8mb 2.mp4');
  assert.deepEqual(list('lake'), ['Lake.mkv', 'Clips/Lake.mp4']);
  assert.deepEqual(list('Clips/Lake'), ['Clips/Lake.mp4']);
  // A word in both the title and a folder outranks the title alone.
  assert.deepEqual(list('ocean'), ['Ocean/Ocean.mp4', 'Ocean.mkv']);
  assert.deepEqual(list('cat'), ['Clips/cat fish.mp4', 'Clips/Catswing.mp4']);
  assert.deepEqual(list('cat', { bestOnly: true }), ['Clips/cat fish.mp4']);
  assert.deepEqual(list('park'), [
    'Music/Kirby/Clouds Park.flac',
    'Shows/South Park/S02E08 Summer Sucks.mp4',
  ]);
});

test('typo matches only when nothing matches exactly, and marked close', () => {
  for (const [q, name] of [
    ['8mp2', '8mb 2.mp4'],
    ['kavinksy', 'Music/Kavinsky - Nightcall.mp3'],
    ['some graet movie', 'Series/Some Great Movie.mp4'],
    ['donut plans', names.at(-1).name],
  ]) {
    const found = find(q);
    assert.equal(found.close, true, q);
    assert.equal(found[0]?.name, name, q);
  }
  // A real word never brings typo noise along.
  assert.deepEqual(list('night'), [
    'Music/Kirby/Night Market.flac',
    'Music/Kavinsky - Nightcall.mp3',
  ]);
  assert.equal(find('zzzzzzzz').length, 0);
  // Reported: this played Donut Plains while the new file was not indexed yet.
  assert.equal(find('DO NOT PLAY').length, 0);
  assert.equal(find('donotplay').length, 0);
});

test('chat plays confident matches, suggests close ones and falls back to YouTube only with nothing close', () => {
  const library = {
    local: () => [
      { relative: '8mb 20.mp4', path: '/media/20.mp4' },
      { relative: 'Classic Arts.m3u', path: '/media/Classic Arts.m3u' },
      { relative: 'Clips/DO NOT PLAY.wav', path: '/media/Clips/DO NOT PLAY.wav' },
    ],
    shared: () => [{ name: '8mb 2.mp4', cid: 'cid2', size: 20 }],
    remoteOriginals: () => [
      { name: 'Some Great Movie.mkv', id: 'original', node: 'peer', size: 20 },
    ],
  };
  const c = defaultPlayback();
  assert.equal(selectRequest('8mb2', library, c).cid, 'cid2');
  assert.equal(selectRequest('great movie', library, c).prefer, 'peer:peer/original');
  assert.equal(selectRequest('jazz', library, { ...c, youtube: true }).fallback, true);
  assert.equal(selectRequest('do not play', library, c).relative, 'Clips/DO NOT PLAY.wav');
  assert.throws(
    () => selectRequest('8mp2', library, { ...c, youtube: true }),
    (e) => e.code === 'CLOSE' && e.message === 'Not found: 8mp2. Closest: 8mb 2.',
  );
  assert.throws(
    () => selectRequest('zzzzzzzz', library, { ...c, youtube: false }),
    /No library match/,
  );
  assert.equal(searchCatalog(library, 'clasik arts').close, true);
  assert.equal(searchCatalog(library, 'clasik arts')[0]?.relative, 'Classic Arts.m3u');
});
