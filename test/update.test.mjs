import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replacement, order } from '../server/updater.mjs';
import { Updates } from '../server/update.mjs';

const container = (id, name, host = {}, config = {}) => ({
  Id: id.padEnd(64, '0'), Name: '/' + name,
  Config: { Hostname: id.padEnd(64, '0').slice(0, 12), Image: 'repo/app:latest', Env: ['PATH=/bin', 'A=1'], Cmd: ['node', 'server/main.mjs'],
    Entrypoint: null, User: 'node', Labels: { 'image.label': 'x', 'com.docker.compose.service': name }, ...config },
  HostConfig: { NetworkMode: 'default', VolumesFrom: null, ...host },
  NetworkSettings: { Networks: { app_default: { Aliases: [name, id.padEnd(64, '0').slice(0, 12)] } } },
});
const oldImage = { Config: { Env: ['PATH=/bin'], Cmd: ['node', 'server/main.mjs'], User: 'node', Labels: { 'image.label': 'x' } } };

test('a replacement keeps what the container was given and takes the rest from the new image', () => {
  const theater = container('aaa', 'theater', {}, { Cmd: ['node', 'server/main.mjs', '--desktop'] });
  const desktop = container('bbb', 'desktop', { NetworkMode: 'container:' + theater.Id, VolumesFrom: [theater.Id + ':ro'] },
    { Hostname: 'aaa'.padEnd(12, '0'), User: '0:0' });
  const ids = new Map([[theater.Id, 'new-theater']]);
  const t = replacement(theater, oldImage, 'repo/app:latest', ids);
  assert.deepEqual(t.Cmd, ['node', 'server/main.mjs', '--desktop']);
  assert.deepEqual(t.Env, ['A=1']);
  assert.equal(t.User, undefined);
  assert.equal(t.Hostname, undefined);
  assert.deepEqual(t.Labels, { 'com.docker.compose.service': 'theater' });
  assert.deepEqual(t.NetworkingConfig.EndpointsConfig.app_default.Aliases, ['theater']);
  const d = replacement(desktop, oldImage, 'repo/app:latest', ids);
  assert.equal(d.User, '0:0');
  assert.equal(d.Hostname, undefined);
  assert.equal(d.Cmd, undefined);
  assert.equal(d.HostConfig.NetworkMode, 'container:new-theater');
  assert.deepEqual(d.HostConfig.VolumesFrom, ['new-theater:ro']);
  assert.deepEqual(d.NetworkingConfig.EndpointsConfig, {});
});

test('containers sharing another container network or volumes come after it', () => {
  const theater = container('aaa', 'theater');
  const desktop = container('bbb', 'desktop', { NetworkMode: 'container:' + theater.Id });
  const bandwidth = container('ccc', 'bandwidth', { VolumesFrom: ['theater:ro'] });
  assert.deepEqual(order([desktop, bandwidth, theater]).map((c) => c.Name), ['/theater', '/desktop', '/bandwidth']);
});

test('update answers without restarting when current and holds the daily update for viewer requests', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rt2-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = new Date(2026, 11, 20, 3, 59).getTime(), busy = true, answer = 'current';
  const config = { updates: { daily: true, hour: 4 } };
  const status = (s) => writeFile(join(dir, 'status.json'), JSON.stringify({ heartbeat: now, ...s }));
  // A fake updater: answer each request with the next state.
  const requests = [];
  const sleep = async () => {
    const r = await readFile(join(dir, 'request.json'), 'utf8').then(JSON.parse, () => null);
    if (r) { requests.push(r.mode); await rm(join(dir, 'request.json')); await status({ request: r.id, state: answer }); }
  };
  const updates = new Updates({ config: () => config }, { dir, clock: () => now, busy: () => busy, sleep });
  assert.match(await updates.command(), /not set up/);
  await status({ state: 'idle' });
  assert.equal(await updates.command(), 'Already up to date.');
  answer = 'updating';
  assert.match(await updates.command(), /Updating now/);
  answer = 'failed';
  assert.match(await updates.command(), /Update failed/);

  answer = 'available';
  updates.tick();
  assert.equal(requests.length, 3, 'nothing before the hour');
  now += 60000;
  updates.tick();
  await updates.daily;
  assert.equal(requests.at(-1), 'check');
  assert.equal(updates.waiting, true);
  updates.tick();
  assert.equal(requests.length, 4, 'a viewer request is playing');
  busy = false;
  answer = 'updating';
  updates.tick();
  await updates.running;
  assert.equal(requests.at(-1), 'apply');
  updates.tick();
  assert.equal(requests.length, 5, 'once a day');
  // A restart within the hour, such as the one the update caused, does not check again.
  await status({ state: 'updated', checked: now });
  const restarted = new Updates({ config: () => config }, { dir, clock: () => now, busy: () => busy, sleep });
  restarted.tick();
  await restarted.daily;
  assert.equal(requests.length, 5, 'once a day across restarts');
});
