// Regression cases for shared Fuse.js search, including spacing, punctuation, accents and the reported 8mp2 typo.

import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTitles } from '../server/library/catalog.mjs';
import { searchMedia, selectRequest } from '../server/chat/resolve.mjs';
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
test('Fuse matches missing spaces, punctuation, minor typos and accents', () => {
  for (const q of ['8mp2', '8mb2', '8mb 2', '8MB-2', '8mb 2.mp4'])
    assert.equal(searchTitles(titles, q)[0]?.name, '8mb 2.mp4', q);
  assert.equal(searchTitles(titles, 'some graet movie')[0]?.name, 'Series/Some Great Movie.mp4');
  assert.equal(searchTitles(titles, 'cafe society')[0]?.name, 'Café Society.mkv');
  assert.equal(searchTitles(titles, 'zzzzzzzz').length, 0);
});
// Verify that every playable source uses the same search behavior.
test('chat uses the same search across local, remote, replicas and streams', () => {
  const library = {
    local: () => [{ relative: '8mb 20.mp4', path: '/media/20.mp4' }],
    shared: () => [{ name: '8mb 2.mp4', cid: 'cid2', size: 20 }],
    remoteOriginals: () => [
      { name: 'Some Great Movie.mkv', id: 'original', node: 'peer', size: 20 },
    ],
    streams: () => [{ name: 'Classic Arts', url: 'https://example.org/live', local: true }],
  };
  const c = defaultPlayback();
  assert.equal(selectRequest('8mb2', library, c).cid, 'cid2');
  assert.equal(selectRequest('8mp2', library, c).cid, 'cid2');
  assert.equal(selectRequest('some graet movie', library, c).id, 'original');
  assert.equal(searchMedia('clasik arts', library, c)[0]?.kind, 'stream');
  assert.throws(() => selectRequest('zzzzzzzz', library, { ...c, youtube: false }), /No library match/);
});
