// Core regression tests for configuration validation, safe local indexing, database persistence and desktop detection. Temporary directories and simulated socket listings avoid requiring a real display or NAS.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, validateConfig, newTheater } from '../server/config.mjs';
import { scanRoot } from '../server/library.mjs';
import { Store } from '../server/store.mjs';
import { Theater, mpvArgs } from '../server/theater/player.mjs';
// Verify default and migrated settings, path containment and duplicate theater prefixes.
test('configuration validates paths and permits shared theater prefixes', () => {
  const c = defaultConfig();
  assert.deepEqual(validateConfig(c), c);
  c.roots[0].path = '/media/../../etc';
  assert.throws(() => validateConfig(c));
  const d = defaultConfig();
  d.theaters[0].enabled = true;
  d.theaters[0].mrrUrl = 'https://example.com';
  d.theaters.push({ ...d.theaters[0], id: 'other' });
  assert.equal(validateConfig(d).theaters.length, 2);
});
// Check recursive indexing, extension filtering, folder preservation and the symlink boundary.
test('recursive indexing preserves folders and skips symlinks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-'));
  try {
    await fs.mkdir(path.join(dir, 'sub folder'));
    await fs.writeFile(path.join(dir, 'Random.mp4'), 'x');
    await fs.writeFile(path.join(dir, 'sub folder', 'a.mkv'), 'x');
    await fs.writeFile(path.join(dir, 'ignore.txt'), 'x');
    await fs.symlink('/etc/passwd', path.join(dir, 'outside.mp4'));
    const s = await scanRoot({ path: dir }, dir);
    assert.deepEqual(s.rows.map((x) => x.relative).sort(), ['Random.mp4', 'sub folder/a.mkv']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
// Reopen the database to prove configuration, index and queue are durable.
test('SQLite configuration, media index and queue persist', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-db-'));
  try {
    let s = new Store(dir);
    const c = s.config();
    c.theaters[0].name = 'Test';
    s.saveConfig(c);
    s.replaceRoot(c.roots[0].id, [{ relative: 'a.mp4', path: '/media/a.mp4', size: 1, mtime: 1 }]);
    const queued = {kind:'local', relative:'a.mp4', path:'/media/a.mp4'};
    s.enqueueMedia(c.theaters[0].id, queued);
    s.close();
    s = new Store(dir);
    assert.equal(s.config().theaters[0].name, 'Test');
    assert.equal(s.files([c.roots[0].id]).length, 1);
    assert.deepEqual(JSON.parse(s.queue(c.theaters[0].id)[0].descriptor), queued);
    s.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
// Check native output arguments without launching a real player.
test('mpv output arguments and headless behavior', () => {
  const c = { ...newTheater(), screenName: 'DP-1', audioDevice: 'pulse/default', enabled: true };
  assert.ok(mpvArgs(c).includes('--fs-screen-name=DP-1'));
  assert.ok(mpvArgs(c).includes('--audio-device=pulse/default'));
  const t = new Theater(
    c,
    { available: () => [] },
    { queue: () => [] },
    {
      headless: true,
      spawnProcess: () => {
        throw Error('must not spawn');
      },
    },
  );
  t.tick();
  assert.equal(t.state, 'headless');
  t.close();
});

import { detectDisplay } from '../server/display.mjs';
// Exercise the headless fallback when no host session is mapped.
test('no mapped sockets means headless mode without configuration', () => {
  const d = detectDisplay({ socket: () => false, file: () => false, list: () => [] });
  assert.equal(d.headless, true);
  assert.equal(d.audio, false);
});
// Exercise the normal explicit Wayland/PulseAudio mapping.
test('mapped Wayland and audio sockets enable physical playback automatically', () => {
  const d = detectDisplay({
    socket: (p) => p.endsWith('/wayland') || p.endsWith('/pulse'),
    file: () => false,
    list: () => [],
  });
  assert.equal(d.headless, false);
  assert.equal(d.wayland, true);
  assert.equal(d.audio, true);
});
// Require both an X socket and its authorization file.
test('X11 requires both a mapped socket and authority', () => {
  const d = detectDisplay({
    socket: (p) => p.endsWith('/X1'),
    file: () => true,
    list: () => ['X1'],
  });
  assert.equal(d.xDisplay, ':1');
  assert.equal(d.headless, false);
  const noAuth = detectDisplay({
    socket: (p) => p.endsWith('/X1'),
    file: () => false,
    list: () => ['X1'],
  });
  assert.equal(noAuth.headless, true);
});

// Simulate changing host session sockets while excluding another UID's desktop.
test('default desktop worker discovers changing Wayland socket and PulseAudio by UID', () => {
  const paths = new Set([
    '/run/rt-host-users/1000/wayland-1',
    '/run/rt-host-users/1000/pulse/native',
    '/run/rt-host-users/1001/wayland-0',
  ]);
  const opts = {
    uid: 1000,
    socket: (p) => paths.has(p),
    file: () => false,
    list: (p) => (p === '/run/rt-host-users/1000' ? ['wayland-1', 'wayland-0.lock', 'pulse'] : []),
  };
  const d = detectDisplay(opts);
  assert.equal(d.waylandPath, '/run/rt-host-users/1000/wayland-1');
  assert.equal(d.audio, true);
  paths.delete('/run/rt-host-users/1000/wayland-1');
  assert.equal(detectDisplay(opts).headless, true);
});
