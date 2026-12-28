// Self-update through Watchtower's API (PLAN 1.4 Setup item 3, 2.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updates } from '../../../server/app/update.mjs';

// A fake Watchtower: records each call and answers from `state`.
function watchtower() {
  const w = { calls: [], available: false, reachable: true, tokens: [] };
  w.request = async (url, { headers }) => {
    if (!w.reachable) throw TypeError('fetch failed');
    const path = new URL(url).pathname;
    w.calls.push(path);
    w.tokens.push(headers.authorization);
    const body =
      path === '/v1/check'
        ? {
            containers: [
              {
                name: 'updater',
                image: 'nickfedor/watchtower:latest',
                digest: 'sha256:tower',
                update_available: true,
              },
              {
                name: 'theater',
                image: 'ghcr.io/legop3/rovertheater2:latest',
                digest: 'sha256:app',
                update_available: w.available,
              },
            ],
          }
        : { summary: { scanned: 6, updated: w.available ? 5 : 0, failed: 0 } };
    return { ok: true, status: 200, json: async () => body };
  };
  return w;
}

test('the update command checks, then updates only when this stack has a new image', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rt2-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const w = watchtower(),
    config = { updates: { daily: false, hour: 4 } };
  const updates = new Updates(
    { config: () => config },
    { dir, request: w.request, sleep: async () => {} },
  );
  w.reachable = false;
  assert.match(await updates.command(), /not set up/);
  assert.equal(updates.status().present, false);
  w.reachable = true;
  // Watchtower's own new version is not this theater's.
  assert.equal(await updates.command(), 'Already up to date.');
  assert.deepEqual(w.calls, ['/v1/check']);
  assert.deepEqual(updates.status().running, { digest: 'sha256:app' });
  w.available = true;
  assert.match(await updates.command(), /Updating now/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.calls, ['/v1/check', '/v1/check', '/v1/update']);
  // The token is written once for Watchtower and sent with every call.
  const token = (await readFile(join(dir, 'token'), 'utf8')).trim();
  assert.ok(w.tokens.every((x) => x === 'Bearer ' + token));
  assert.equal(new Updates({ config: () => config }, { dir }).token, token);
});

test('a check after each start, then once a day, waiting for viewer requests to finish', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rt2-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = new Date(2026, 11, 20, 3, 58).getTime(),
    busy = true;
  const w = watchtower(),
    config = { updates: { daily: true, hour: 4 } };
  const updates = new Updates(
    { config: () => config },
    { dir, clock: () => now, busy: () => busy, request: w.request, sleep: async () => {} },
  );
  // The updater starts after the theater: the first check finds none.
  w.reachable = false;
  updates.tick();
  await updates.running.catch(() => {});
  assert.equal(updates.status().present, false);
  w.reachable = true;
  now += 5000;
  updates.tick();
  assert.equal(updates.running, null, 'asks again only after 10 s');
  now += 6000;
  updates.tick();
  await updates.running;
  assert.deepEqual(w.calls, ['/v1/check'], 'checked once the updater answers');
  assert.equal(updates.status().state, 'current');
  updates.tick();
  assert.equal(w.calls.length, 1, 'nothing more before the hour');
  w.available = true;
  now += 110000;
  updates.tick();
  await updates.daily;
  assert.equal(updates.waiting, true);
  updates.tick();
  assert.equal(w.calls.length, 2, 'a viewer request is playing');
  busy = false;
  updates.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.calls.slice(-1), ['/v1/update']);
  updates.tick();
  assert.equal(w.calls.length, 3, 'once a day');
});
