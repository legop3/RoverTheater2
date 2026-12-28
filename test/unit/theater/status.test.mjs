// What a theater shows and reports: titles, preparation stages, decoding,
// YouTube failures and reopening, folder announcements and settings changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Theater } from '../../../server/theater/player/theater.mjs';
import { Players } from '../../../server/theater/player/players.mjs';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { displayTitle, playbackState, queueLines } from '../../../server/theater/screen/text.mjs';
import { defaultPlayback, newTheater } from '../../../server/app/config.mjs';
import { library } from './library-stub.mjs';

test('presentation shortens release filenames without changing request identity', () => {
  const original =
    'random/Steven.Universe.S05.NORDiC.1080p/Steven.Universe.S05E02.NORDiC.1080p.WEB-DL.H.264.mkv';
  assert.equal(displayTitle(original), 'Steven Universe S05E02 NORDiC');
  assert.equal(displayTitle('NO PROBLEM ME BRUDDA.mp4'), 'NO PROBLEM ME BRUDDA');
  assert.equal(displayTitle('AC/DC'), 'AC/DC');
  assert.equal(displayTitle('https://example.test/stream?token=secret'), 'example.test/stream');
  assert.equal(queueLines(['folder/movie.mp4']), '1. movie');
  assert.equal(
    playbackState({
      state: 'opening',
      sync: { phase: 'ready' },
      props: { pause: true },
      current: {},
    }),
    'Waiting for other theaters',
  );
  assert.equal(
    playbackState({
      state: 'playing',
      sync: { phase: 'playing' },
      props: { pause: true },
      current: {},
    }),
    'paused',
  );
});

test('preparation reports real source stages and the resolved YouTube title', async () => {
  const stages = [];
  const media = await prepareRequest(
    { kind: 'youtube', relative: 'query', path: 'ytdl://ytsearch1:query' },
    library,
    undefined,
    {
      resolveYoutube: async () => ({ id: 'abcdefghijk', title: 'Actual video title' }),
      progress: (x) => stages.push(x.stage),
    },
  );
  assert.equal(media.resolvedTitle, 'Actual video title');
  assert.deepEqual(stages, ['Searching YouTube']);
});

test('status reports GPU or CPU decoding for current video only', () => {
  const t = new Theater(
    { ...newTheater(0), name: 'Decode' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true },
  );
  assert.equal(t.status().decoding, null);
  t.current = { opened: 1 };
  t.event({ event: 'property-change', name: 'vid', data: 1 });
  t.event({ event: 'property-change', name: 'hwdec-current', data: 'no' });
  assert.equal(t.status().decoding, 'CPU');
  t.event({ event: 'property-change', name: 'hwdec-current', data: 'vaapi' });
  assert.equal(t.status().decoding, 'GPU (vaapi)');
  t.event({ event: 'property-change', name: 'vid', data: false });
  assert.equal(t.status().decoding, null);
  t.close();
});

test('a failed YouTube item blames yt-dlp and asks for an update check', () => {
  let rechecks = 0;
  const youtube = {
    version: '2026.12.12',
    recheck: () => {
      rechecks++;
    },
  };
  const t = new Theater(
    { ...newTheater(0), name: 'Tube' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true, youtube },
  );
  t.current = { kind: 'local', opened: 1 };
  t.event({ event: 'end-file', reason: 'error', file_error: 'unrecognized file format' });
  assert.equal(t.error, 'Playback failed: unrecognized file format');
  assert.equal(rechecks, 0);
  t.current = { kind: 'youtube', opened: 1 };
  t.event({ event: 'end-file', reason: 'error', file_error: 'unrecognized file format' });
  assert.match(
    t.error,
    /^YouTube playback failed \(unrecognized file format\)\. yt-dlp 2026\.12\.12 may be out of date/,
  );
  assert.equal(rechecks, 1);
  t.close();
});

test('a YouTube stream that fails before loading is opened again, up to five times', () => {
  const youtube = { version: '2026.12.12', recheck: () => {} };
  const t = new Theater(
    { ...newTheater(0), name: 'Retry' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true, youtube },
  );
  const sent = [];
  t.command = (c) => {
    sent.push(c);
    return true;
  };
  const refused = {
    event: 'end-file',
    reason: 'error',
    file_error: 'no audio or video data played',
  };
  t.current = { kind: 'youtube', path: 'https://www.youtube.com/watch?v=abcdefghijk', opened: 1 };
  for (let i = 0; i < 4; i++) t.event(refused);
  assert.deepEqual(
    sent.map((c) => c[0] + ' ' + c[1]),
    Array(4).fill('loadfile https://www.youtube.com/watch?v=abcdefghijk'),
  );
  assert.equal(t.error, null);
  t.event(refused);
  assert.equal(sent.length, 4);
  assert.match(t.error, /^YouTube playback failed/);
  t.current = { kind: 'youtube', path: 'https://www.youtube.com/watch?v=abcdefghijk', opened: 1 };
  t.event({ event: 'file-loaded' });
  t.event(refused);
  assert.equal(sent.length, 4, 'a stream that loaded and then failed is not reopened');
  t.close();
});

test('files of a folder start without a message each; a single request is announced', () => {
  const removed = [];
  const t = new Theater(
    { ...newTheater(0), name: 'Quiet' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true },
  );
  t.dequeue = (row) => removed.push(row.id);
  const said = [];
  t.send = (text) => said.push(text);
  t.current = { kind: 'local', relative: 'Clips/one.mp4', folder: true, row: { id: 1 }, opened: 1 };
  t.event({ event: 'playback-restart' });
  t.current = { kind: 'local', relative: 'Clips/two.mp4', row: { id: 2 }, opened: 1 };
  t.event({ event: 'playback-restart' });
  assert.deepEqual(removed, [1, 2]);
  assert.deepEqual(said, ['Now playing: two']);
  t.close();
});

test('saving settings keeps the player unless mpv options change', () => {
  const config = { ...newTheater(), name: 'Keep' };
  const store = { config: () => ({ playback: defaultPlayback() }) };
  const players = new Players({ local: () => [], shared: () => [] }, store, { headless: true });
  try {
    players.apply({ theaters: [config] });
    const first = players.items.get(config.id);
    players.apply({ theaters: [{ ...config, name: 'Renamed', autoplay: false }] });
    assert.equal(players.items.get(config.id), first);
    assert.equal(first.config.name, 'Renamed');
    assert.equal(first.config.autoplay, false);
    players.apply({ theaters: [{ ...config, volume: 40 }] });
    assert.notEqual(players.items.get(config.id), first);
  } finally {
    players.close();
  }
});
