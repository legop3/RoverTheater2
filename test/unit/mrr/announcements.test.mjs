import { useMedia } from '../../fixtures/media-fixture.mjs';
import test from 'node:test';
import { put } from '../../fixtures/submit-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { announcementLines, Announcements } from '../../../server/mrr/announcements.mjs';

test('contribution announcements group by contributor and folder', () => {
  assert.deepEqual(
    announcementLines([
      { kind: 'arrived', who: 'Bweeble', folder: 'Clips', name: 'a.mp4' },
      { kind: 'arrived', who: 'Bweeble', folder: 'Clips', name: 'b.mkv' },
      { kind: 'arrived', who: '', folder: 'Music/New', name: 'song.mp3' },
      { kind: 'approved', folder: 'Clips', name: 'a.mp4' },
    ]),
    [
      'Bweeble contributed to Clips: a, b',
      'Someone contributed to Music/New: song',
      'Approved in Clips: a',
    ],
  );
  const many = Array.from({ length: 5 }, (_, i) => ({
    kind: 'approved',
    folder: '',
    name: 't' + i + '.mp4',
  }));
  assert.deepEqual(announcementLines(many), ['Approved in the library: t0, t1, t2 +2 more']);
  const folders = Array.from({ length: 6 }, (_, i) => ({
    kind: 'approved',
    folder: 'F' + i,
    name: 'x.mp4',
  }));
  assert.deepEqual(announcementLines(folders).slice(-1), ['3 more contribution updates']);
});

test('announcements wait for the batch and keep a minute apart', () => {
  let now = 0,
    timers = [];
  const sent = [];
  const a = new Announcements((lines) => sent.push(lines), {
    clock: () => now,
    schedule: (f, ms) => {
      timers.push({ f, at: now + ms });
      return {};
    },
    cancel() {},
  });
  const run = () => {
    const t = timers.shift();
    now = t.at;
    t.f();
  };
  a.arrived('Bo', 'Clips', 'a.mp4');
  a.arrived('Bo', 'Clips', 'b.mp4');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at, 10000);
  run();
  assert.deepEqual(sent, [['Bo contributed to Clips: a, b']]);
  a.approved('Clips', 'a.mp4');
  assert.equal(timers[0].at, 70000, 'the next message waits a minute after the last');
  run();
  assert.deepEqual(sent.at(-1), ['Approved in Clips: a']);
});

test('a public contribution is announced with its contributor, then on approval', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-announce-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  await fs.mkdir(path.join(dir, 'Movies', 'Inbox'), { recursive: true });
  useMedia(dir);
  const http = await import('node:http');
  const { Store } = await import('../../../server/app/store.mjs');
  const { Contributions } = await import('../../../server/public/contributions.mjs');
  const data = path.join(dir, 'app');
  const store = new Store(data);
  const c = store.config();
  c.roots = [{ id: 'movies', enabled: true, mount: 'Films', path: dir + '/Movies' }];
  store.saveConfig(c);
  // The library's last scan found its storage writable.
  const owner = new Contributions(store, data, {
    library: { writable: () => true, scan: async () => {}, waiting: new Map() },
  });
  const events = [];
  owner.announcements = {
    arrived: (...x) => events.push(['arrived', ...x]),
    approved: (...x) => events.push(['approved', ...x]),
  };
  const server = http.createServer((req, res) =>
    owner.upload(req, res, new URL(req.url, 'http://x').searchParams),
  );
  server.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await owner.close();
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/files';
  const wav = Buffer.alloc(44 + 8000, 128);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  await put(url, { folder: 'Films/Inbox', path: 'clip.wav', by: ' Bweeble\n' }, wav);
  assert.deepEqual(events, [['arrived', 'Bweeble', 'Films/Inbox', 'clip.wav']]);
  // It waits in its folder under the marker.
  assert.deepEqual(
    await fs.readFile(path.join(dir, 'Movies', 'Inbox', 'clip.wav.rt2-pending')),
    wav,
  );
  owner.library = {
    writable: () => true,
    directory: async () => ({ version: 'v' }),
    renameBatch: async (root, folder, names) => ({
      results: names.map((x) => ({ ok: true, name: x.name, newName: x.newName })),
    }),
  };
  const results = await owner.review(
    [
      { root: 'movies', path: 'Inbox/clip.wav.rt2-pending' },
      { root: 'movies', path: 'Inbox/clip.wav' },
    ],
    'approve',
  );
  assert.deepEqual(results, [
    { id: 'movies:Inbox/clip.wav', error: 'Not an upload waiting for approval' },
    { id: 'movies:Inbox/clip.wav.rt2-pending', ok: true },
  ]);
  assert.deepEqual(events[1], ['approved', 'Films/Inbox', 'clip.wav']);
});
