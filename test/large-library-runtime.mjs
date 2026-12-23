// Run inside the disposable production container. A sparse PCM track makes
// offsets above 2 GiB reproducible without allocating gigabytes of host disk.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';

const dir = await fs.mkdtemp('/media/scale-');
const data = await fs.mkdtemp('/tmp/scale-');
const base = 'http://127.0.0.1:8080/api/';
const app = spawn('node', ['server/main.mjs', '--data', data], { stdio: 'inherit' });
const closed = once(app, 'exit');
async function api(route, body) {
  const response = await fetch(base + route, {
    method: body ? (route === 'config' ? 'PUT' : 'POST') : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
async function wait(fn) {
  for (let i = 0; i < 120; i++) {
    const result = await fn();
    if (result) return result;
    await sleep(250);
  }
  throw Error('Timed out waiting for production library');
}
try {
  const size = 3 * 1024 ** 3;
  const wav = Buffer.alloc(44);
  wav.write('RIFF');
  wav.writeUInt32LE(size + 36, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(size, 40);
  const fd = await fs.open(dir + '/Large.wav', 'wx');
  const tail = Buffer.alloc(192000, 0x37);
  try {
    await fd.write(wav);
    await fd.write(tail, 0, tail.length, size + 44 - tail.length);
  } finally {
    await fd.close();
  }
  const entries = Array.from({ length: 100 }, (_, i) => ({
    name: i + '.wav',
    newName: 'Moved-' + i + '.wav',
  }));
  for (const entry of entries) await fs.writeFile(dir + '/' + entry.name, entry.name);
  await wait(() => api('health').catch(() => null));
  const config = await api('config');
  config.roots = [{ id: 'scale', path: dir, enabled: true }];
  await api('config', config);
  const row = await wait(async () => (await api('library?q=Large.wav')).items[0]);
  const url = base + 'library/preview?id=' + encodeURIComponent(row.id);
  const response = await fetch(url, { headers: { Range: 'bytes=-' + tail.length } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), tail);
  const active = await fetch(url, { signal: AbortSignal.timeout(120000) });
  assert.equal(active.status, 200);
  const version = async () => (await api('library/directory?root=scale')).version;
  await assert.rejects(
    api('library/rename', {
      root: 'scale',
      path: '',
      name: 'Large.wav',
      newName: 'Busy.wav',
      version: await version(),
    }),
    /in use|active|playing/i,
  );
  const playback = promisify(execFile)(
    'mpv',
    ['--no-config', '--ao=null', '--vo=null', '--start=33553', '--length=1', '--really-quiet', url],
    { timeout: 30000 },
  );
  const [batch] = await Promise.all([
    api('library/rename-batch', { root: 'scale', path: '', entries, version: await version() }),
    playback,
  ]);
  assert.equal(batch.results.filter((x) => x.ok).length, 100);
  for (const entry of entries)
    assert.equal(await fs.readFile(dir + '/' + entry.newName, 'utf8'), entry.name);
  let bytes = 0;
  for await (const chunk of active.body) bytes += chunk.length;
  assert.equal(bytes, size + 44);
  assert.equal((await fs.stat(dir + '/Large.wav')).size, bytes);
  console.log(
    'PASS 3 GiB preview, tail range, mpv seek, a playing copy, concurrent batch rename',
    bytes,
  );
} finally {
  if (app.exitCode === null) app.kill('SIGTERM');
  const timer = setTimeout(() => app.kill('SIGKILL'), 15000);
  await closed;
  clearTimeout(timer);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(data, { recursive: true, force: true });
}
