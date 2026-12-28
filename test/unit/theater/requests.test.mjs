// Requests: explicit sources, immediate requests and the queue limit, and chat
// ordering with preparation cancelled by skip.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../../server/app/store.mjs';
import { Theater } from '../../../server/theater/player/theater.mjs';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { defaultPlayback, newTheater } from '../../../server/app/config.mjs';
import { library } from './library-stub.mjs';

// Explicit source resolution.
test('explicit source resolution', async () => {
  const c = defaultPlayback();
  assert.equal(selectRequest('Example movie', library, c).prefer, 'local:/media/Example movie.mp4');
  const remote = selectRequest('far away', library, c);
  assert.equal(remote.prefer, 'cid:btest');
  assert.equal((await prepareRequest(remote, library)).path, 'http://127.0.0.1:17777/media/btest');
  assert.equal(selectRequest('kmart channel', library, c).relative, 'Kmart channel.m3u');
  // No library match falls back to the top YouTube result, or stays silent without YouTube.
  assert.deepEqual(selectRequest('missing title', library, c), {
    kind: 'youtube',
    relative: 'missing title',
    path: 'ytdl://ytsearch1:missing title',
    fallback: true,
  });
  assert.throws(
    () => selectRequest('missing title', library, { ...c, youtube: false }),
    (e) => e.code === 'NO_MATCH',
  );
  // yt skips the library.
  assert.deepEqual(selectRequest('Example movie', library, c, { youtube: true }), {
    kind: 'youtube',
    relative: 'Example movie',
    path: 'ytdl://ytsearch1:Example movie',
  });
  assert.throws(
    () => selectRequest('cats', library, { ...c, youtube: false }, { youtube: true }),
    /disabled/,
  );
  // Any http(s) link plays as given; YouTube links take the YouTube path.
  assert.throws(() => selectRequest('file:///etc/passwd', library, c));
  assert.throws(() => selectRequest('http://u:p@example.com/a.mp4', library, c), /credentials/);
  assert.deepEqual(selectRequest('http://192.168.0.5/live.m3u8', library, c), {
    kind: 'url',
    relative: 'http://192.168.0.5/live.m3u8',
    path: 'http://192.168.0.5/live.m3u8',
  });
  assert.equal(selectRequest('https://www.youtube.com/watch?v=x', library, c).kind, 'youtube');
  assert.equal(
    selectRequest('https://www.youtube.com/watch?v=x', library, { ...c, youtube: false }).kind,
    'url',
  );
});
// Immediate requests go first and replace only earlier immediate ones; the queue holds 200.
test('immediate requests replace only immediate requests; the queue is limited', () => {
  const t = new Theater({ ...newTheater(), enabled: true }, library, {
    config: () => ({ playback: defaultPlayback() }),
  });
  t.enqueue([{ relative: 'Remote' }], false);
  t.enqueue([{ relative: 'First' }], true);
  t.enqueue([{ relative: 'Second' }, { relative: 'Third' }], true);
  t.enqueue([{ relative: 'Last' }], false);
  assert.deepEqual(
    t.queue.map((x) => x.item.relative),
    ['Second', 'Third', 'Remote', 'Last'],
  );
  t.dequeue(t.queue[1]);
  assert.deepEqual(t.queueTitles(), ['Second', 'Remote', 'Last']);
  const before = t.queue;
  assert.throws(() => t.enqueue(Array(198).fill({ relative: 'x' }), false), /Up to 197 items fit/);
  assert.equal(t.queue, before);
  t.enqueue(Array(198).fill({ relative: 'x' }), true);
  assert.equal(t.queue.length, 200);
  assert.throws(() => t.enqueue([], false), /Empty/);
});
// Exercise command dispatch and IPC pause/resume without starting physical playback.
test('chat requests are ordered and skip cancels pending preparation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-chat-'));
  try {
    const s = new Store(dir),
      c = { ...newTheater(), enabled: true },
      t = new Theater(c, library, s, { headless: false });
    const out = [];
    const say = (cmd, q = '') => t.run(cmd, q, (x) => out.push(x));
    say('q', 'far away');
    say('play', 'Example movie');
    assert.equal(t.queue.length, 2);
    assert.equal(t.queue[0].item.relative, 'Example movie.mp4');
    say('skip');
    assert.equal(t.queue.length, 1);
    say('youtube', 'music');
    assert.equal(t.queue[0].item.kind, 'youtube');
    say('q', 'nothing like this anywhere');
    assert.ok(out.at(-1).startsWith('Not in the library. Queued from YouTube: '));
    assert.equal(t.queue.at(-1).item.path, 'ytdl://ytsearch1:nothing like this anywhere');
    say('q');
    assert.ok(out.some((x) => x.includes('1. music')));
    t.current = { relative: 'Example movie' };
    t.state = 'playing';
    const commands = [];
    t.command = (x) => {
      commands.push(x);
      return true;
    };
    say('pause');
    say('resume');
    assert.deepEqual(commands, [
      ['set_property', 'pause', true],
      ['set_property', 'pause', false],
    ]);
    t.close();
    s.close();
    assert.ok(out.some((x) => x.startsWith('Queued:')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
