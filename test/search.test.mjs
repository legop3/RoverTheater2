// Regression cases for the shared title search: spacing, punctuation, accents, word order, typos and the reported 8mp2 typo.

import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTitles, searchCatalog } from '../server/library/catalog.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { defaultPlayback } from '../server/config.mjs';
const titles = [
  '8mb 1.mp4',
  '8mb 20.mp4',
  '8mb 2.mp4',
  '8mb 3.mp4',
  'Unrelated movie.mkv',
  'Series/Some Great Movie.mp4',
  'Café Society.mkv',
].map((name) => ({ name }));
// Check the common title normalization and fuzzy matcher with similar competing filenames.
test('search matches missing spaces, punctuation, minor typos and accents', () => {
  for (const q of ['8mp2', '8mb2', '8mb 2', '8MB-2', '8mb 2.mp4'])
    assert.equal(searchTitles(titles, q)[0]?.name, '8mb 2.mp4', q);
  assert.equal(searchTitles(titles, 'some graet movie')[0]?.name, 'Series/Some Great Movie.mp4');
  assert.equal(searchTitles(titles, 'cafe society')[0]?.name, 'Café Society.mkv');
  assert.equal(searchTitles(titles, 'zzzzzzzz').length, 0);
});
// Verify that every playable source uses the same search behavior.
test('chat uses the same search across local, remote, replicas and streams', () => {
  const library = {
    local: () => [{ relative: '8mb 20.mp4', path: '/media/20.mp4' }, { relative: 'Classic Arts.m3u', path: '/media/Classic Arts.m3u' }],
    shared: () => [{ name: '8mb 2.mp4', cid: 'cid2', size: 20 }],
    remoteOriginals: () => [
      { name: 'Some Great Movie.mkv', id: 'original', node: 'peer', size: 20 },
    ],
  };
  const c = defaultPlayback();
  assert.equal(selectRequest('8mb2', library, c).cid, 'cid2');
  assert.equal(selectRequest('8mp2', library, c).cid, 'cid2');
  assert.equal(selectRequest('some graet movie', library, c).id, 'original');
  assert.equal(searchCatalog(library, 'clasik arts')[0]?.relative, 'Classic Arts.m3u');
  assert.throws(() => selectRequest('zzzzzzzz', library, { ...c, youtube: false }), /No library match/);
});

test('words match in any order, and typo matches never crowd out correct spellings', () => {
  const names = ['Music/Kavinsky - Nightcall.mp3', 'Music/Kirby/Night Market.flac', 'Movies/Hello,Dolly 1969.mkv',
    'Music/King Olly.flac', 'Shows/South Park/S02E08 Summer Sucks.mp4', 'Music/Kirby/Clouds Park.flac',
    'Shows/Regular Show/rs_s02e01.mp4', 'Clips/Catswing.mp4', 'Clips/cat fish.mp4'].map((name) => ({ name }));
  const find = (q, o) => searchTitles(names, q, undefined, o).map((x) => x.name);
  assert.deepEqual(find('nightcall kavinsky'), ['Music/Kavinsky - Nightcall.mp3']);
  assert.deepEqual(find('nightcall'), ['Music/Kavinsky - Nightcall.mp3']);
  assert.deepEqual(find('dolly'), ['Movies/Hello,Dolly 1969.mkv']);
  assert.deepEqual(find('hellodolly'), ['Movies/Hello,Dolly 1969.mkv']);
  assert.deepEqual(find('south park'), ['Shows/South Park/S02E08 Summer Sucks.mp4']);
  assert.deepEqual(find('regular show s2e1'), ['Shows/Regular Show/rs_s02e01.mp4']);
  assert.deepEqual(find('cat'), ['Clips/cat fish.mp4', 'Clips/Catswing.mp4']);
  assert.deepEqual(find('cat', { bestOnly: true }), ['Clips/cat fish.mp4']);
  assert.deepEqual(find('kavinksy'), ['Music/Kavinsky - Nightcall.mp3']);
});
