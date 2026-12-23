// The theater screen: status overlay and its measured telemetry.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  newTelemetry,
  sampleTelemetry,
  telemetryView,
  memberTelemetry,
  validateMemberTelemetry,
  slateOverlay,
} from '../server/theater/screen.mjs';
test('rates use measured byte deltas, not cumulative average, and never cross transfer resets', () => {
  const t = newTelemetry();
  const sample = (at, bytes, started = 1) =>
    sampleTelemetry(t, { state: 'Downloading media', progress: { bytes, started } }, at);
  sample(1000, 100);
  sample(2000, 300);
  sample(3000, 300);
  sample(4000, 20, 4);
  sample(5000, 70, 4);
  assert.deepEqual(
    t.samples.map((s) => s.rate),
    [null, 200, 0, null, 50],
  );
  assert.equal(telemetryView(t, 70000).samples.length, 0);
});
test('stream measurements and events remain bounded and unknown values remain absent', () => {
  const t = newTelemetry();
  for (let i = 0; i < 100; i++)
    sampleTelemetry(
      t,
      { state: i % 2 ? 'Opening stream' : 'Buffering stream', cacheSeconds: i / 10, speed: 1000 },
      i * 1000,
    );
  assert.equal(t.samples.length, 61);
  assert.equal(t.events.length, 24);
  assert.equal(t.samples.at(-1).rate, 1000);
  assert.deepEqual(memberTelemetry('Downloading media', { bytes: 20, total: 100 }, null), {
    stage: 'download',
    percent: 20,
  });
  assert.deepEqual(validateMemberTelemetry({ stage: 'buffer', percent: 900, buffer: 2.1 }), {
    stage: 'buffer',
    buffer: 2.1,
  });
  assert.equal(validateMemberTelemetry({ stage: 'fake' }), null);
});
test('operational screen reports measured progress and actual readiness, not fake percentages', () => {
  const cmd = slateOverlay({
    name: 'Front',
    title: 'folder/movie.mp4',
    state: 'Downloading media',
    progress: { bytes: 2000000, total: 4000000 },
    group: { ready: 1, total: 3, pending: ['Side', 'Back'] },
    elapsed: 5,
  });
  assert.ok(cmd[3].length <= 12000);
  assert.match(cmd[3], /movie/);
  assert.match(cmd[3], /50%/);
  assert.match(cmd[3], /1 \/ 3 theaters ready/);
  assert.match(cmd[3], /Side/);
  assert.match(cmd[3], /Back/);
  const unknown = slateOverlay({ name: 'Front', title: 'movie', state: 'Searching YouTube' });
  assert.doesNotMatch(unknown[3], /\d+%/);
  assert.match(unknown[3], /Searching YouTube/);
});
test('status overlay escapes text from requests', () => {
  const cmd = slateOverlay({ name: 'A\nB', title: 'movie {\\p1}', state: 'Opening media' });
  assert.ok(!cmd[3].includes('movie {\\p1}'));
});

test('graph and pipeline show measured data, with bounded overlay size', () => {
  const now = Date.now();
  const samples = Array.from({ length: 61 }, (_, i) => ({
    at: now - 60000 + i * 1000,
    stage: 'download',
    rate: 1000 + i * 1000,
    buffer: null,
  }));
  const cmd = slateOverlay({
    name: 'Front',
    title: 'Movie',
    source: 'shared',
    state: 'Downloading media',
    progress: { bytes: 200, total: 400 },
    samples,
    events: [
      { at: now - 5000, stage: 'resolve', state: 'Resolving media' },
      { at: now, stage: 'download', state: 'Downloading media' },
    ],
    group: {
      ready: 1,
      total: 2,
      members: [
        { name: 'Front', phase: 'preparing', telemetry: { stage: 'download', percent: 50 } },
        { name: 'Side', phase: 'ready' },
      ],
    },
    queue: ['Next movie'],
    next: 'Next movie',
  });
  assert.ok(cmd[3].length <= 12000);
  assert.match(cmd[3], /Download speed/);
  assert.match(cmd[3], /61 kB\/s/);
  assert.match(cmd[3], /50%/);
  assert.match(cmd[3], /Ready/);
  assert.match(cmd[3], /1 queued/);
  const stream = slateOverlay({
    name: 'Front',
    title: 'Video',
    source: 'youtube',
    state: 'Waiting for other theaters',
    cacheSeconds: 8.4,
    speed: 1280000,
    group: {
      ready: 1,
      total: 2,
      members: [
        { name: 'Front', phase: 'ready' },
        { name: 'Side', phase: 'opening', telemetry: { stage: 'buffer', buffer: 2.1 } },
      ],
    },
    samples: samples.map((s) => ({ ...s, stage: 'buffer', buffer: 4 })),
  });
  assert.ok(stream[3].length <= 12000);
  assert.match(stream[3], /8.4 s/);
  assert.match(stream[3], /Input rate/);
  assert.match(stream[3], /Buffer/);
});
