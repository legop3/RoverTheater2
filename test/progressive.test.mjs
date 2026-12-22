import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Partial } from '../server/peer/progressive.mjs';

// A peer that sends a file in 64 KiB chunks from any offset, one chunk per tick
// while open is true; starts lists every offset a transfer began at.
function peer(body) {
  const state = { open: true, starts: [] };
  state.read = async function* (offset, signal) {
    state.starts.push(offset);
    for (let p = offset; p < body.length; p += 65536) {
      while (!state.open) await new Promise((r) => setTimeout(r, 5));
      signal.throwIfAborted();
      await new Promise((r) => setTimeout(r, 1));
      yield body.subarray(p, Math.min(p + 65536, body.length));
    }
  };
  return state;
}

async function served(t, partial) {
  const server = http.createServer((req, res) => partial.serve(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return async (range) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/', { headers: range ? { range } : {} });
    return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
  };
}

test('a partial file serves ranges as they arrive and completes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-partial-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const body = Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, (_, i) => i % 251));
  const source = peer(body), partial = new Partial(path.join(dir, 'f'), body.length, source.read);
  const get = await served(t, partial);
  // The first bytes are served before the whole file has arrived.
  const head = await get('bytes=0-99');
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-range'), 'bytes 0-99/' + body.length);
  assert.ok(head.body.equals(body.subarray(0, 100)));
  assert.ok(partial.available(0) < body.length, 'served before complete');
  // A range just ahead of the transfer waits for it instead of moving it.
  const at = partial.cursor + 1000, near = await get('bytes=' + at + '-' + (at + 1000));
  assert.ok(near.body.equals(body.subarray(at, at + 1001)));
  assert.deepEqual(source.starts, [0]);
  const whole = await get();
  assert.equal(whole.status, 200);
  assert.ok(whole.body.equals(body));
  await partial.done;
  assert.ok((await fs.readFile(path.join(dir, 'f'))).equals(body));
  assert.equal((await get('bytes=' + body.length + '-')).status, 416);
});

test('a read far past the transfer moves it there, then the transfer fills the gap behind', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-partial-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const body = Buffer.from(Array.from({ length: 12 * 1024 * 1024 }, (_, i) => (i * 7) % 253));
  const source = peer(body), partial = new Partial(path.join(dir, 'f'), body.length, source.read);
  const get = await served(t, partial);
  await get('bytes=0-10');
  const far = 10 * 1024 * 1024;
  const tail = await get('bytes=' + far + '-' + (far + 99999));
  assert.ok(tail.body.equals(body.subarray(far, far + 100000)));
  assert.equal(source.starts[1], far, 'moved to the far read');
  assert.ok(partial.available(far) > 0 && partial.available(far / 2) === 0, 'the middle has not arrived');
  await partial.done;
  assert.ok((await fs.readFile(path.join(dir, 'f'))).equals(body), 'the gap was filled after the end');
  assert.ok(source.starts.length <= 3, source.starts);
});

test('a failed transfer ends waiting reads; stop ends the transfer', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-partial-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const body = Buffer.alloc(1024 * 1024, 1);
  const broken = new Partial(path.join(dir, 'a'), body.length, async function* () {
    yield body.subarray(0, 65536);
    throw Error('peer gone');
  });
  const get = await served(t, broken);
  await assert.rejects(get('bytes=500000-500100'));
  await assert.rejects(broken.done, /peer gone/);
  const source = peer(body);
  source.open = false;
  const stopped = new Partial(path.join(dir, 'b'), body.length, source.read);
  stopped.stop.abort();
  source.open = true;
  await assert.rejects(stopped.done);
});

test('players share one transfer; once complete the cache reads the file; the file goes when unused', async (t) => {
  const { Progressive } = await import('../server/peer/progressive.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-progressive-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const body = Buffer.from(Array.from({ length: 300000 }, (_, i) => i % 249));
  const source = peer(body), kept = [];
  let held = 0;
  const network = {
    pressure: { location: () => ({ path: dir }), native: () => false,
      allocate: async (size) => { held += size; return { release: () => { held -= size; } }; } },
    playable: () => [],
    ensureOriginal: async (item, signal, progress, intent, lease, open) => {
      const chunks = [];
      for await (const c of open()) chunks.push(c);
      kept.push([item.id, intent, Buffer.concat(chunks).equals(body)]);
    },
  };
  // Like SharedLibrary.openSource, the stream is promised.
  const progressive = new Progressive(network, { openSource: async (item, { offset, signal }) => source.read(offset, signal) });
  await progressive.listen();
  t.after(() => progressive.close());
  const original = { kind: 'original', node: 'n', id: '1', size: body.length, relative: 'A.mp4' };
  // A read at once, before the partial file exists, waits for it.
  const a = await progressive.open(original), early = fetch(a.path), b = await progressive.open(original);
  assert.equal(a.path, b.path, 'one transfer for both players');
  const got = Buffer.from(await (await early).arrayBuffer());
  assert.ok(got.equals(body));
  const entry = progressive.files.get('n/1');
  await entry.kept;
  assert.deepEqual(kept, [['1', 'background', true]]);
  a.release();
  b.release();
  for (let i = 0; i < 200 && held; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(progressive.files.size, 0);
  assert.equal(held, 0);
  assert.deepEqual(await fs.readdir(path.join(dir, '.rovertheater2-partial')), []);
  // A player that stops before the end stops the transfer; nothing is kept.
  source.open = false;
  const c = await progressive.open({ ...original, id: '2' });
  c.release();
  source.open = true;
  for (let i = 0; i < 200 && held; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(kept.length, 1);
  assert.equal(held, 0);
  // A copy already in the cache plays from there.
  network.playable = () => [{ cid: 'x' }];
  assert.equal(await progressive.open({ ...original, cid: 'x' }), null);
});
