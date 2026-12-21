// Regression tests for chat, source descriptors, queue persistence, audio-autoplay preference and contribution API isolation.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.mjs';
import { Theater, Players, prepareRequest } from '../server/theater/player.mjs';
import { displayTitle, playbackState, queueLines } from '../server/theater/screen.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { defaultPlayback, newTheater, defaultConfig, validateConfig } from '../server/config.mjs';
import { Contributions, uploadName } from '../server/public/contributions.mjs';
import { MediaStorage } from '../server/cache/media-storage.mjs';
const library = {
  local: () => [{ relative: 'Example movie.mp4', path: '/media/Example movie.mp4' }, { relative: 'Kmart channel.m3u', path: '/media/Kmart channel.m3u' }],
  shared: () => [{ name: 'Far away.mkv', cid: 'btest', size: 100 }],
  available: () => [],
  network: { ensure: async (cid) => ({ path: 'http://127.0.0.1:18081/ipfs/' + cid }) },
};
// Explicit source resolution.
test('explicit source resolution', async () => {
  const c = defaultPlayback();
  assert.equal(selectRequest('Example movie', library, c).kind, 'local');
  const remote = selectRequest('far away', library, c);
  assert.equal(remote.kind, 'shared');
  assert.equal((await prepareRequest(remote, library)).path, 'http://127.0.0.1:18081/ipfs/btest');
  assert.equal(selectRequest('kmart channel', library, c).relative, 'Kmart channel.m3u');
  // No library match falls back to the top YouTube result, or stays silent without YouTube.
  assert.deepEqual(selectRequest('missing title', library, c),
    { kind: 'youtube', relative: 'missing title', path: 'ytdl://ytsearch1:missing title', fallback: true });
  assert.throws(() => selectRequest('missing title', library, { ...c, youtube: false }), (e) => e.code === 'NO_MATCH');
  // yt skips the library.
  assert.deepEqual(selectRequest('Example movie', library, c, { youtube: true }),
    { kind: 'youtube', relative: 'Example movie', path: 'ytdl://ytsearch1:Example movie' });
  assert.throws(() => selectRequest('cats', library, { ...c, youtube: false }, { youtube: true }), /disabled/);
  // Any http(s) link plays as given; YouTube links take the YouTube path.
  assert.throws(() => selectRequest('file:///etc/passwd', library, c));
  assert.throws(() => selectRequest('http://u:p@example.com/a.mp4', library, c), /credentials/);
  assert.deepEqual(selectRequest('http://192.168.0.5/live.m3u8', library, c),
    { kind: 'url', relative: 'http://192.168.0.5/live.m3u8', path: 'http://192.168.0.5/live.m3u8' });
  assert.equal(selectRequest('https://www.youtube.com/watch?v=x', library, c).kind, 'youtube');
  assert.equal(selectRequest('https://www.youtube.com/watch?v=x', library, { ...c, youtube: false }).kind, 'url');
});
// Persist queue rows through a database restart and preserve ordinary requests when replacing immediate ones.
test('queue persists descriptors and immediate requests replace only immediate requests', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-queue-'));
  try {
    let s = new Store(dir);
    const id = s.config().theaters[0].id;
    s.enqueueMedia(id, { kind: 'shared', relative: 'Remote', cid: 'btest' });
    s.enqueueMedia(
      id,
      { kind: 'youtube', relative: 'First', path: 'ytdl://ytsearch1:First' },
      true,
    );
    s.enqueueMedia(
      id,
      { kind: 'youtube', relative: 'Second', path: 'ytdl://ytsearch1:Second' },
      true,
    );
    s.close();
    s = new Store(dir);
    assert.deepEqual(
      s.queue(id).map((x) => JSON.parse(x.descriptor).relative),
      ['Second', 'Remote'],
    );
    s.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
    assert.equal(s.queue(c.id).length, 2);
    assert.equal(JSON.parse(s.queue(c.id)[0].descriptor).kind, 'local');
    say('skip');
    assert.equal(s.queue(c.id).length, 1);
    say('youtube', 'music');
    assert.equal(JSON.parse(s.queue(c.id)[0].descriptor).kind, 'youtube');
    say('q', 'nothing like this anywhere');
    assert.ok(out.at(-1).startsWith('Not in the library. Queued from YouTube: '));
    assert.equal(JSON.parse(s.queue(c.id).at(-1).descriptor).path, 'ytdl://ytsearch1:nothing like this anywhere');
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
// Check public API separation and quarantine using an isolated upload directory.
test('public contribution server cannot access operator APIs and stores uploads only pending', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-upload-'));
  const s = new Store(dir);
  const publicDir = path.join(dir, 'public');
  await fs.mkdir(publicDir);
  await fs.writeFile(path.join(publicDir, 'upload.html'), 'upload fixture');
  const u = new Contributions(s, dir, { publicDir });
  u.storage=new MediaStorage(s,dir);await u.storage.init(dir);
  const srv = u.listen(0);
  try {
    await new Promise((r) => srv.once('listening', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    assert.equal((await fetch(base + '/api/config')).status, 404);
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/limits').then((r) => r.json())).maxFileMB, 512);
    const next = s.config();
    next.contributions.limitFileSize = false;
    s.saveConfig(next);
    assert.deepEqual(await fetch(base + '/limits').then((r) => r.json()), {
      enabled: false,
      destinations: [],
      maxBatchMB: 5000,
      maxFileMB: null,
    });
    assert.equal((await fetch(base + '/index.html')).status, 404);
    const r = await fetch(base + '/files', {
      method: 'POST',
      headers: { 'tus-resumable': '1.0.0', 'upload-length': '6', authorization:'Bearer '+'a'.repeat(64),
        'upload-metadata': 'path ' + Buffer.from('test.mp4').toString('base64') },
    });
    assert.equal(r.status, 403, 'no folder accepts contributions');
    assert.equal(u.list().length, 0);
    assert.throws(() => uploadName('../outside.mp4'));
    assert.throws(() => uploadName('index.html'));
  } finally {
    await new Promise((r) => srv.close(r));
    s.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Validate the audio autoplay preference and its default.
test('per-theater audio autoplay preference defaults to disabled and validates', () => {
  const c = defaultConfig();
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
  let queue = [];
  const audio = {
    local: () => [{ relative: 'Music.MP3', path: '/media/Music.MP3' }],
    shared: () => [{ name: 'Remote.flac', cid: 'audio1' }],
    remoteOriginals: () => [{ name: 'NAS.opus', id: 'audio2', node: 'peer' }],
    available: () => [],
  };
  const t = new Theater(
    { ...newTheater(), autoplayAudio: false },
    audio,
    { queue: () => queue },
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
  queue = [{ id: 1, descriptor: JSON.stringify(item) }];
  assert.deepEqual(t.choose().item, item);
  t.config.autoplay = false;
  assert.deepEqual(t.choose().item, item);
  queue = [];
  assert.equal(t.choose(), null);
  t.close();
});

test('presentation shortens release filenames without changing request identity', () => {
  const original = 'random/Steven.Universe.S05.NORDiC.1080p/Steven.Universe.S05E02.NORDiC.1080p.WEB-DL.H.264.mkv';
  assert.equal(displayTitle(original), 'Steven Universe S05E02 NORDiC');
  assert.equal(displayTitle('NO PROBLEM ME BRUDDA.mp4'), 'NO PROBLEM ME BRUDDA');
  assert.equal(displayTitle('AC/DC'), 'AC/DC');
  assert.equal(displayTitle('https://example.test/stream?token=secret'), 'example.test/stream');
  assert.equal(queueLines(['folder/movie.mp4']), '1. movie');
  assert.equal(playbackState({ state: 'opening', sync: { phase: 'ready' }, props: { pause: true }, current: {} }), 'Waiting for other theaters');
  assert.equal(playbackState({ state: 'playing', sync: { phase: 'playing' }, props: { pause: true }, current: {} }), 'paused');
});

test('preparation reports real source stages and the resolved YouTube title', async () => {
  const stages=[];
  const media=await prepareRequest({kind:'youtube',relative:'query',path:'ytdl://ytsearch1:query'},library,undefined,{
    resolveYoutube:async()=>({id:'abcdefghijk',title:'Actual video title'}),progress:x=>stages.push(x.stage)
  });
  assert.equal(media.resolvedTitle,'Actual video title');
  assert.deepEqual(stages,['Searching YouTube']);
});

test('MRR request and autoplay permissions are independent and preserve queued requests', () => {
  const config = defaultConfig();
  const theater = config.theaters[0];
  delete theater.requestModes;
  assert.deepEqual(validateConfig(config).theaters[0].requestModes, ['open', 'turns']);
  theater.requestModes = ['unknown'];
  assert.throws(() => validateConfig(config), /access mode/);
  theater.requestModes = ['restricted'];
  theater.autoplayModes = ['turns'];
  theater.mrrUrl = 'https://example.org';
  const row = { id: 1, descriptor: JSON.stringify({ kind: 'local', relative: 'A.mp4', path: '/A.mp4' }) };
  const room = { ready: true, session: { mode: 'turns' } };
  const t = new Theater(theater, library, { queue: () => [row] }, { headless: true, rooms: { get: () => room } });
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

test('status reports GPU or CPU decoding for current video only', () => {
  const t = new Theater({ ...newTheater(0), name: 'Decode' },
    { local: () => [], shared: () => [] }, { config: () => ({ playback: defaultPlayback() }), queue: () => [] },
    { headless: true });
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
  const youtube = { version: '2026.12.12', recheck: () => { rechecks++; } };
  const t = new Theater({ ...newTheater(0), name: 'Tube' },
    { local: () => [], shared: () => [] }, { config: () => ({ playback: defaultPlayback() }), queue: () => [] },
    { headless: true, youtube });
  t.current = { kind: 'local', opened: 1 };
  t.event({ event: 'end-file', reason: 'error', file_error: 'unrecognized file format' });
  assert.equal(t.error, 'Playback failed: unrecognized file format');
  assert.equal(rechecks, 0);
  t.current = { kind: 'youtube', opened: 1 };
  t.event({ event: 'end-file', reason: 'error', file_error: 'unrecognized file format' });
  assert.match(t.error, /^YouTube playback failed \(unrecognized file format\)\. yt-dlp 2026\.12\.12 may be out of date/);
  assert.equal(rechecks, 1);
  t.close();
});

test('a YouTube stream that fails before loading is opened again, up to five times', () => {
  const youtube = { version: '2026.12.12', recheck: () => {} };
  const t = new Theater({ ...newTheater(0), name: 'Retry' },
    { local: () => [], shared: () => [] }, { config: () => ({ playback: defaultPlayback() }), queue: () => [] },
    { headless: true, youtube });
  const sent = [];
  t.command = (c) => { sent.push(c); return true; };
  const refused = { event: 'end-file', reason: 'error', file_error: 'no audio or video data played' };
  t.current = { kind: 'youtube', path: 'https://www.youtube.com/watch?v=abcdefghijk', opened: 1 };
  for (let i = 0; i < 4; i++) t.event(refused);
  assert.deepEqual(sent.map((c) => c[0] + ' ' + c[1]), Array(4).fill('loadfile https://www.youtube.com/watch?v=abcdefghijk'));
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
  const t = new Theater({ ...newTheater(0), name: 'Quiet' },
    { local: () => [], shared: () => [] },
    { config: () => ({ playback: defaultPlayback() }), queue: () => [], removeRequest: (id) => removed.push(id) },
    { headless: true });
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

test('saving settings keeps the player unless mpv options or enabling change', () => {
  const config = { ...newTheater(), enabled: true, name: 'Keep' };
  const store = { config: () => ({ playback: defaultPlayback() }), queue: () => [] };
  const players = new Players({ local: () => [], shared: () => [] }, store, { headless: true });
  try {
    players.apply({ theaters: [config] });
    const first = players.items.get(config.id);
    players.apply({ theaters: [{ ...config, name: 'Renamed', autoplay: false, mrrUrl: 'http://room.example' }] });
    assert.equal(players.items.get(config.id), first);
    assert.equal(first.config.name, 'Renamed');
    assert.equal(first.config.autoplay, false);
    players.apply({ theaters: [{ ...config, volume: 40 }] });
    assert.notEqual(players.items.get(config.id), first);
    const second = players.items.get(config.id);
    players.apply({ theaters: [{ ...config, volume: 40, enabled: false }] });
    assert.notEqual(players.items.get(config.id), second);
  } finally { players.close(); }
});
