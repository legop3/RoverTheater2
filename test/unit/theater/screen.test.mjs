// The theater block: the view both the screen and the status pages draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { slateOverlay } from '../../../server/theater/screen/slate.mjs';
import { memberTelemetry, theaterView, viewLine } from '../../../server/theater/view.mjs';

const snapshot = (x) => ({
  name: 'Front',
  title: null,
  state: 'Awaiting requests',
  queue: [],
  seen: new Set(),
  ...x,
});

test('idle says nothing is playing once', () => {
  const v = theaterView(snapshot());
  assert.equal(v.title, null);
  assert.equal(v.line, null);
  assert.equal(v.stages, null);
  const ass = slateOverlay(v)[3];
  assert.equal(ass.match(/Nothing playing/g).length, 1);
  assert.doesNotMatch(ass, /Awaiting|queued|Queue/i);
});

test('preparing shows measured progress, the stage boxes and what is next', () => {
  const v = theaterView(
    snapshot({
      title: 'Big Buck Bunny',
      state: 'Downloading from Corner',
      source: 'entry',
      progress: { bytes: 120e6, total: 400e6 },
      rate: 4.2e6,
      seen: new Set(['resolve', 'connect', 'download']),
      queue: ['Sintel', 'Tears of Steel'],
    }),
  );
  assert.equal(v.line, 'Downloading from Corner · 120.0 MB of 400.0 MB · 4.2 MB/s');
  assert.equal(v.fill, 0.3);
  assert.deepEqual(
    v.stages.map((s) => [s.key, s.state, s.percent]),
    [
      ['resolve', 'done', null],
      ['connect', 'done', null],
      ['download', 'now', 30],
      ['verify', '', null],
      ['open', '', null],
    ],
  );
  assert.deepEqual([v.next, v.more], ['Sintel', 1]);
  const ass = slateOverlay(v)[3];
  assert.match(ass, /Download 30%/);
  assert.match(ass, /Next: Sintel \(\+1\)/);
  // A file with no measured total shows no percentage.
  const searching = theaterView(
    snapshot({ title: 'cats', state: 'Searching YouTube', source: 'youtube' }),
  );
  assert.equal(searching.stages[0].key, 'search');
  assert.ok(searching.stages.every((s) => s.percent === null));
});

test('a ready group member names who it waits for', () => {
  const v = theaterView(
    snapshot({
      title: 'Movie',
      state: 'Waiting for other theaters',
      source: 'entry',
      group: {
        members: [
          { name: 'Front', phase: 'ready' },
          { name: 'Side', phase: 'preparing', telemetry: { stage: 'download', percent: 40 } },
        ],
      },
    }),
  );
  assert.equal(v.line, 'Ready · waiting for Side (40%)');
  assert.equal(v.sync, 'In sync with Side');
  assert.equal(v.stages.at(-1).key, 'sync');
  assert.deepEqual(memberTelemetry('Downloading media', { bytes: 20, total: 100 }, null), {
    stage: 'download',
    percent: 20,
  });
});

test('playing shows the time played and no stages', () => {
  const v = theaterView(
    snapshot({ title: 'Movie', state: 'Playing', playing: true, position: 724, duration: 5650 }),
  );
  assert.equal(v.stages, null);
  assert.equal(viewLine(v), 'Playing · 12:04 of 1:34:10');
});

test('the overlay escapes text from requests', () => {
  const v = theaterView(snapshot({ name: 'A\nB', title: 'movie {\\p1}', state: 'Opening media' }));
  assert.ok(!slateOverlay(v)[3].includes('movie {\\p1}'));
});
