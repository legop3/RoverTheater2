// Executed inside the isolated exact Compose stack on CI, never a real
// operator installation. Exercise the public upload and private operator
// APIs, then verify persistent state after all containers are recreated.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Store } from '/app/server/app/store.mjs';
import { submitFixture } from '../fixtures/submit-fixture.mjs';

assert.equal(process.env.RT2_DISPOSABLE_COMPOSE_TEST, '1');
const mode = process.argv[2],
  marker = '/data/phase7-compose-fixture.json';
const api = 'http://127.0.0.1:8080/api/';
async function request(url, options = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000), ...options });
  if (!r.ok) throw Error(r.status + ' ' + url + ': ' + (await r.text()));
  return r;
}
const json = async (name, options) => (await request(api + name, options)).json();
const send = (method, value) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});
function wav(sample) {
  const b = Buffer.alloc(8044, sample);
  b.write('RIFF');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write('data', 36);
  b.writeUInt32LE(b.length - 44, 40);
  return b;
}
const media = [
  { name: 'phase7-approved.wav', bytes: wav(128) },
  { name: 'phase7-pending.wav', bytes: wav(129) },
];
const waiting = (name) => name + '.rt2-pending';
const readFile = async (name) =>
  Buffer.from(
    await (
      await request(api + 'library/preview?root=movies&path=' + encodeURIComponent(waiting(name)))
    ).arrayBuffer(),
  );
const pending = async (count) => {
  for (let i = 0; i < 100; i++) {
    const { items } = await json('contributions');
    if (items.length === count) return items;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('Expected ' + count + ' uploads waiting');
};
// Saved settings: without whether each library is writable now, which a scan decides.
const settings = (c) => ({ ...c, roots: c.roots.map(({ writable, ...r }) => r) });
async function assertReadonly() {
  // /media itself is not writable: libraries are the mounts below it, so
  // nothing written there can fill the container's own disk.
  await assert.rejects(
    fs.writeFile('/media/.rovertheater2-phase7-probe', 'no write', { flag: 'wx' }),
    (e) => ['EROFS', 'EACCES', 'EPERM'].includes(e.code),
  );
}
await assertReadonly();
if (mode === 'seed') {
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  const c = await json('config');
  assert.equal(c.network.enabled, false);
  assert.deepEqual(c.theaters, [], 'a fresh installation is headless');
  c.theaters = [
    {
      id: 'phase7',
      name: 'Theater',
      autoplay: true,
      autoplayAudio: false,
      autoplayModes: ['open', 'turns'],
      requestModes: ['open', 'turns'],
      screenName: '',
      screen: 0,
      fullscreen: true,
      audioDevice: '',
      volume: 100,
    },
  ];
  assert.equal((await json('contributions')).items.length, 0);
  assert.equal((await json('library?filter=stored')).total, 0);
  c.theaters[0].name = 'Phase 7 retained theater';
  c.theaters[0].screenName = 'DP-fixture';
  c.theaters[0].audioDevice = 'pulse/fixture';
  c.theaters[0].volume = 37;
  c.theaters[0].autoplay = false;
  c.roots = [
    { id: 'movies', enabled: true, remote: { protocol: 'host', mount: '/', folder: '/Movies' } },
  ];
  c.theaters[0].requestModes = ['turns'];
  c.theaters[0].autoplayModes = ['open'];
  c.network.name = 'Phase 7 retained installation';
  await json('config', send('PUT', c));
  // The library is writable once its scan has checked that the storage accepts writes.
  for (let i = 0; !(await json('status')).library.roots.every((r) => r.writable); i++) {
    if (i === 120) throw Error('The library never became writable');
    await new Promise((r) => setTimeout(r, 500));
  }
  // The replay folder is one setting of the installation.
  assert.equal(
    (await json('library/replay-folder', send('POST', { path: 'Replays' }))).replayFolder,
    'Replays',
  );
  const saved = settings(await json('config'));
  for (const item of media) await submitFixture('http://127.0.0.1:8081', item.name, item.bytes);
  await pending(2);
  const { results } = await json(
    'contributions/review',
    send('POST', { files: [{ root: 'movies', path: waiting(media[0].name) }], action: 'approve' }),
  );
  assert.ok(results[0].ok, results[0].error);
  assert.deepEqual(await readFile(media[1].name), media[1].bytes);
  const state = new Store('/data');
  try {
    const tables = state.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((x) => x.name);
    for (const name of ['catalog_content', 'catalog_sources', 'catalog_copies'])
      assert.ok(tables.includes(name), 'Missing current schema table ' + name);
  } finally {
    state.close();
  }
  await fs.writeFile(marker, JSON.stringify({ config: saved }), { flag: 'wx' });
  console.log(
    'PASS clean Compose schema, read-only media mount and an upload waiting under its marker and one approved',
  );
} else if (mode === 'verify') {
  const expected = JSON.parse(await fs.readFile(marker, 'utf8'));
  assert.deepEqual(settings(await json('config')), expected.config);
  const rows = await pending(1);
  assert.equal(rows[0].name, media[1].name);
  assert.deepEqual(await readFile(media[1].name), media[1].bytes);
  assert.equal((await json('library?q=' + media[0].name)).total, 1);
  assert.equal((await json('library?filter=stored')).total, 0);
  const status = await json('status');
  assert.equal(expected.config.replayFolder, 'Replays');
  assert.equal(status.headless, true);
  assert.equal(status.network.enabled, false);
  assert.equal(status.contributions.pending, 1);
  console.log('PASS Compose recreation preserves settings, approved and pending bytes');
  // A failing library shows up in diagnostics, without its location or password.
  const c = await json('config');
  c.roots.push({
    id: 'broken-nas',
    enabled: true,
    mount: 'Broken',
    remote: { protocol: 'smb', host: 'nas-missing', share: 'media', password: 'hunter2' },
  });
  await request(api + 'config', send('PUT', c));
  await request(api + 'rescan', send('POST', {}));
  let d;
  for (
    const until = Date.now() + 180000;
    Date.now() < until;
    await new Promise((r) => setTimeout(r, 2000))
  ) {
    d = await json('diagnostics');
    if (d.problems.some((p) => p.area.startsWith('library.roots[broken-nas]'))) break;
  }
  assert.ok(
    d.problems.some((p) => p.area.startsWith('library.roots[broken-nas]')),
    JSON.stringify(d.problems),
  );
  assert.deepEqual(
    d.config.roots.find((r) => r.id === 'broken-nas'),
    { id: 'broken-nas', enabled: true },
  );
  for (const secret of ['hunter2', 'nas-missing'])
    assert.ok(!JSON.stringify(d).includes(secret), secret);
  assert.equal((await json('status')).problems.count > 0, true);
  console.log('PASS diagnostics record a failing library and leave out where it is');
} else throw Error('Expected seed or verify mode');

for (let i = 0; i < 40; i++) {
  const page = await (await request('http://127.0.0.1:8081/catalog')).json();
  if (page.total && (await json('status')).network.shaped) {
    // The pending file shows only as a ghost: listed, with no download.
    assert.deepEqual(
      page.items.map((x) => [x.name, !!x.pending, !!x.id]),
      [
        [media[0].name, false, true],
        [media[1].name, true, false],
      ],
    );
    const bytes = await (
      await request('http://127.0.0.1:8081/download/' + page.items[0].id)
    ).arrayBuffer();
    assert.deepEqual(Buffer.from(bytes), media[0].bytes);
    console.log('PASS published bytes, pending file as a ghost and public catalog after ' + mode);
    process.exitCode = 0;
    break;
  }
  if (i === 39) throw Error('Public catalog or bandwidth helper unavailable');
  await new Promise((resolve) => setTimeout(resolve, 500));
}
