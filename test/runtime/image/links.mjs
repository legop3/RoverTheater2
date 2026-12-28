// The status screen, links played as given, operator stream files and contributed files.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { submitFixture } from '../../fixtures/submit-fixture.mjs';
import { streamFile } from '../../../server/library/stream.mjs';
import { until } from './setup.mjs';

export async function links(run) {
  const { theater, io, messages, media, library, folder, u, contributions } = run;
  // The status screen is automatic.
  await until('default idle status screen', () => theater.slate?.loaded);
  assert.equal(theater.status().view.title, null);
  assert.equal(theater.status().view.line, null);
  const originalProcess = theater.proc;
  io.emit('chat:message', { text: 'play generated' });
  await until(
    'explicit play leaves status screen',
    () => theater.state === 'playing' && !theater.slate,
  );
  assert.equal(theater.proc, originalProcess);
  io.emit('chat:message', { text: 'q generated' });
  await until('queued for transition', () => theater.queue.length === 1);
  await until(
    'next media starts without artificial delay',
    () => theater.state === 'playing' && theater.queue.length === 0,
    15000,
  );
  assert.equal(theater.proc, originalProcess);
  // Any http(s) link plays as given; with YouTube off, a missing title stays silent.
  const bytes = await fs.readFile(media);
  // mpv seeks with Range requests to reach the MP4 index.
  const linkServer = http
    .createServer((req, res) => {
      const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') || [];
      if (from === undefined)
        return res
          .writeHead(200, {
            'content-type': 'video/mp4',
            'accept-ranges': 'bytes',
            'content-length': bytes.length,
          })
          .end(bytes);
      const end = to ? Math.min(+to, bytes.length - 1) : bytes.length - 1;
      res
        .writeHead(206, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': end - +from + 1,
          'content-range': 'bytes ' + from + '-' + end + '/' + bytes.length,
        })
        .end(bytes.subarray(+from, end + 1));
    })
    .listen(0, '127.0.0.1');
  await new Promise((r) => linkServer.once('listening', r));
  try {
    const link = 'http://127.0.0.1:' + linkServer.address().port + '/clip.mp4';
    const before = messages.length;
    io.emit('chat:message', { text: 'play nothing called this' });
    io.emit('chat:message', { text: 'play ' + link });
    await until(
      'link playback',
      () =>
        theater.state === 'playing' &&
        theater.current?.kind === 'url' &&
        theater.current.path === link,
      30000,
    ).catch((e) => {
      console.log(
        theater.state,
        theater.error,
        JSON.stringify(theater.current),
        messages.slice(before),
      );
      throw e;
    });
    assert.ok(
      !messages.slice(before).some((x) => /No library match/.test(x)),
      messages.slice(before).join('\n'),
    );
    io.emit('chat:message', { text: 'skip' });
    await until('link skipped', () => theater.current?.kind !== 'url');
    // An operator stream: checked once, written as a library file, played by name.
    await library.addStream('mounted', '', 'Clip stream', link);
    assert.equal(
      await fs.readFile(path.join(folder, 'Clip stream.m3u'), 'utf8'),
      '#EXTM3U\n#EXTINF:-1,Clip stream\n' + link + '\n',
    );
    await assert.rejects(
      library.addStream('mounted', '', 'Dead', 'http://127.0.0.1:1/none.mp4'),
      /did not open/,
    );
    io.emit('chat:message', { text: 'play clip stream' });
    await until(
      'stream file playback',
      () =>
        theater.state === 'playing' &&
        theater.current?.kind === 'stream' &&
        theater.current.path === link,
      30000,
    );
    io.emit('chat:message', { text: 'skip' });
    await until('stream skipped', () => theater.current?.kind !== 'stream');
    // Contributions are not inspected: a stream file and any other file wait for review.
    await submitFixture(u, 'Radio.m3u', streamFile('Radio', link));
    await submitFixture(u, 'notes.txt', bytes);
    await contributions.review([{ root: 'mounted', path: 'Radio.m3u.rt2-pending' }], 'approve');
    assert.ok(library.local().some((r) => r.relative === 'Radio.m3u'));
    assert.ok(contributions.pending().some((x) => x.name === 'notes.txt'));
  } finally {
    linkServer.close();
  }
  console.log(
    'PASS: play accepts an http link; an operator stream file plays its link in real mpv; contributed files of any kind wait for review',
  );
}
