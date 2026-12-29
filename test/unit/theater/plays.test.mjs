// Each play is recorded: preparation, first frame, stalls and how it ended.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Theater } from '../../../server/theater/player/theater.mjs';
import { Players } from '../../../server/theater/player/players.mjs';
import { defaultPlayback, newTheater } from '../../../server/app/config.mjs';

test('each play is recorded: preparation, first frame, stalls with a snapshot, and how it ended', async () => {
  let snapshots = 0;
  const t = new Theater(
    { ...newTheater(0), name: 'Rec' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true, snapshot: async () => ({ n: ++snapshots }) },
  );
  t.command = () => true;
  const item = {
    kind: 'entry',
    relative: 'Shows/A.mkv',
    path: 'http://x',
    cid: 'bafy',
    from: 'Cache copy here',
  };
  t.begin({ result: { item }, row: null, autoplay: true, started: Date.now() - 1500 });
  const play = t.plays[0];
  assert.equal(play.prepareMs >= 1500, true);
  t.event({ event: 'property-change', name: 'paused-for-cache', data: true });
  assert.equal(play.stallCount, 0, 'waiting before the first frame is not a stall');
  t.event({ event: 'playback-restart' });
  assert.equal(Number.isFinite(play.firstFrameMs), true);
  for (const [name, data] of [
    ['file-size', 1e6],
    ['duration', 8],
    ['time-pos', 3],
    ['frame-drop-count', 2],
    ['decoder-frame-drop-count', 1],
    ['paused-for-cache', true],
  ])
    t.event({ event: 'property-change', name, data });
  await new Promise((r) => setImmediate(r));
  t.event({ event: 'property-change', name: 'paused-for-cache', data: false });
  t.event({ event: 'end-file', reason: 'eof' });
  assert.equal(play.stallCount, 1);
  assert.deepEqual(play.stalls[0].snapshot, { n: 1 });
  assert.equal(play.stalls[0].position, 3);
  assert.equal(play.stalls[0].ms, play.stallMs);
  assert.equal(play.bitrate, 1e6);
  assert.equal(play.drops, 3);
  assert.equal(play.from, 'Cache copy here');
  assert.equal(play.ended.reason, 'finished');

  t.begin({ result: { item }, row: null });
  t.stopCurrent('skipped');
  t.event({ event: 'end-file', reason: 'stop' });
  assert.equal(t.plays[1].ended.reason, 'skipped');
  t.begin({
    result: { error: Error('No online copy of this file') },
    item,
    row: null,
    controller: new AbortController(),
  });
  assert.deepEqual(
    [t.plays[2].ended.reason, t.plays[2].ended.error],
    ['not prepared', 'No online copy of this file'],
  );
  const players = Object.assign(Object.create(Players.prototype), { items: new Map([['a', t]]) });
  const listed = players.plays();
  assert.equal(listed.length, 3);
  assert.ok(listed.every((p, i) => !i || listed[i - 1].opened >= p.opened));
  t.close();
});

test("a stream hears mpv's buffer: seconds ahead, a full cache, the end of the file", () => {
  const t = new Theater(
    { ...newTheater(0), name: 'Buf' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }) },
    { headless: true },
  );
  t.command = () => true;
  const heard = [];
  const item = {
    kind: 'entry',
    relative: 'A.mkv',
    path: 'http://x',
    buffered: (b) => heard.push(b),
  };
  t.begin({ result: { item }, row: null, autoplay: true, started: Date.now() });
  for (const data of [
    { 'cache-duration': 42.5, 'fw-bytes': 3e7, eof: false },
    { 'cache-duration': 9, 'fw-bytes': 130e6, eof: false },
    { 'fw-bytes': 1e6, eof: true },
  ])
    t.event({ event: 'property-change', name: 'demuxer-cache-state', data });
  assert.deepEqual(heard, [
    { seconds: 42.5, full: false, eof: false },
    { seconds: 9, full: true, eof: false },
    { seconds: 0, full: false, eof: true },
  ]);
});
