import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { streamFile } from '../../../server/library/stream.mjs';

// A stream file that is not in a folder here arrives as a loopback URL: a NAS
// file, a cache copy or a file arriving from another installation.
test('a stream file served over HTTP plays the link it names', async (t) => {
  const bytes = streamFile('Radio', 'https://example.com/live');
  const server = http.createServer((req, res) => res.end(bytes));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  let released = 0;
  const library = {
    open: async () => ({
      url: 'http://127.0.0.1:' + server.address().port + '/x',
      release: () => released++,
    }),
  };
  const item = { kind: 'entry', relative: 'Radio.m3u', size: bytes.length };
  const played = await prepareRequest(item, library);
  assert.deepEqual([played.kind, played.path, released], ['stream', 'https://example.com/live', 1]);
});
