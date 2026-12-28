// Who may add what: the public contribution server, audio autoplay, MRR
// request and autoplay permissions, and Restricted rooms.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../../server/app/store.mjs';
import { Theater } from '../../../server/theater/player/theater.mjs';
import { newTheater, defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { Contributions, uploadName } from '../../../server/public/contributions.mjs';
import { library } from './library-stub.mjs';

// Check public API separation and quarantine using an isolated upload directory.
test('public contribution server cannot access operator APIs and stores uploads only pending', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-upload-'));
  const s = new Store(dir);
  const publicDir = path.join(dir, 'public');
  await fs.mkdir(publicDir);
  await fs.writeFile(path.join(publicDir, 'upload.html'), 'upload fixture');
  const u = new Contributions(s, dir, {
    publicDir,
    library: { folders: () => ({ folders: [], errors: [] }), waiting: new Map() },
  });
  const srv = u.listen(0);
  try {
    await new Promise((r) => srv.once('listening', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    assert.equal((await fetch(base + '/api/config')).status, 404);
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/limits').then((r) => r.json())).maxFileMB, 512);
    const next = s.config();
    next.contributions.maxFileMB = 0;
    s.saveConfig(next);
    assert.deepEqual(await fetch(base + '/limits').then((r) => r.json()), {
      enabled: false,
      destinations: [],
      maxFileMB: null,
    });
    assert.equal((await fetch(base + '/index.html')).status, 404);
    const r = await fetch(base + '/files?path=test.mp4', { method: 'PUT', body: 'abcdef' });
    assert.equal(r.status, 403, 'no folder accepts contributions');
    assert.equal(u.pending().length, 0);
    assert.throws(() => uploadName('../outside.mp4'));
  } finally {
    await new Promise((r) => srv.close(r));
    s.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Validate the audio autoplay preference and its default.
test('per-theater audio autoplay preference defaults to disabled and validates', () => {
  const c = { ...defaultConfig(), theaters: [newTheater()] };
  delete c.theaters[0].autoplayAudio;
  assert.equal(validateConfig(c).theaters[0].autoplayAudio, false);
  c.theaters[0].autoplayAudio = true;
  assert.equal(validateConfig(c).theaters[0].autoplayAudio, true);
  c.theaters[0].autoplayAudio = false;
  assert.equal(validateConfig(c).theaters[0].autoplayAudio, false);
  c.theaters[0].autoplayAudio = 'false';
  assert.throws(() => validateConfig(c));
});
// Exclude automatic audio choices from every source without excluding manually queued audio.
test('audio autoplay filter applies to every library source but not explicit requests', () => {
  const audio = {
    local: () => [{ relative: 'Music.MP3', path: '/media/Music.MP3' }],
    shared: () => [{ name: 'Remote.flac', cid: 'audio1' }],
    remoteOriginals: () => [{ name: 'NAS.opus', id: 'audio2', node: 'peer' }],
    available: () => [],
  };
  const t = new Theater(
    { ...newTheater(), autoplayAudio: false },
    audio,
    { config: () => ({ mrrUrl: '' }) },
    { headless: true },
  );
  assert.equal(t.choose(), null);
  t.config.autoplayAudio = true;
  assert.ok(t.choose());
  t.config.autoplayAudio = false;
  for (const [key, video] of [
    ['local', { relative: 'Film.mp4', path: '/media/Film.mp4' }],
    ['shared', { name: 'Film.mkv', cid: 'video1' }],
    ['remoteOriginals', { name: 'Film.webm', id: 'video2', node: 'peer' }],
  ]) {
    const original = audio[key];
    audio[key] = () => [...original(), video];
    assert.match(t.choose().item.relative, /^Film\./);
    audio[key] = original;
  }
  const item = { kind: 'local', relative: 'Music.MP3', path: '/media/Music.MP3' };
  t.queue = [{ id: 1, item }];
  assert.deepEqual(t.choose().item, item);
  t.config.autoplay = false;
  assert.deepEqual(t.choose().item, item);
  t.queue = [];
  assert.equal(t.choose(), null);
  t.close();
});

test('MRR request and autoplay permissions are independent and preserve queued requests', () => {
  const config = { ...defaultConfig(), theaters: [newTheater()] };
  const theater = config.theaters[0];
  delete theater.requestModes;
  assert.deepEqual(validateConfig(config).theaters[0].requestModes, ['open', 'turns']);
  theater.requestModes = ['unknown'];
  assert.throws(() => validateConfig(config), /access mode/);
  theater.requestModes = ['restricted'];
  theater.autoplayModes = ['turns'];
  const row = { id: 1, item: { kind: 'local', relative: 'A.mp4', path: '/A.mp4' } };
  const room = { ready: true, session: { mode: 'turns' } };
  const t = new Theater(
    theater,
    library,
    { config: () => ({ ...config, mrrUrl: 'https://example.org' }) },
    { headless: true, rooms: { get: () => room } },
  );
  t.queue = [row];
  assert.equal(t.allowed(), false);
  assert.ok(t.choose().autoplay);
  room.session.mode = 'restricted';
  assert.equal(t.canAutoplay(), false);
  assert.equal(t.choose().row, row);
  room.session.mode = 'lockdown';
  t.autoplayOverride = true;
  assert.equal(t.choose(), null);
  room.ready = false;
  room.session.mode = 'restricted';
  assert.equal(t.choose(), null);
  t.close();
});

// MRR reports a Restricted server as session.mode 'admin' with serverMode 'restricted'.
test('a Restricted MRR server counts as Restricted, not Admin', async () => {
  const { permitsMode, roomMode } = await import('../../../server/theater/modes.mjs');
  const session = { mode: 'admin', serverMode: 'restricted' };
  assert.equal(roomMode(session), 'restricted');
  assert.equal(roomMode({ mode: 'open' }), 'open');
  assert.equal(permitsMode(['open', 'turns', 'restricted'], roomMode(session)), true);
  assert.equal(permitsMode(['open', 'turns', 'admin'], roomMode(session)), false);
});
