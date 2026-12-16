import test from 'node:test';
import assert from 'node:assert/strict';
import { StoragePressure } from '../server/storage-pressure.mjs';

test('admission accounts for simultaneous reservations across folders on the same disk', async () => {
  const p = new StoragePressure({
    stat: async (dir) => ({ dev: dir === '/other' ? 2 : 1 }),
    statfs: async () => ({ bavail: 2e9, bsize: 1 }),
  });
  await p.init('/data');
  const release = await p.reserve('/data/cache', 700e6);
  assert.equal(await p.free('/data/replicas'), 1.3e9);
  await assert.rejects(p.reserve('/data/replicas', 400e6), /reservations/);
  const other = await p.reserve('/other', 900e6);
  assert.equal(await p.free('/other'), 1.1e9);
  release();
  const next = await p.reserve('/data/replicas', 400e6);
  next(); other();
  assert.equal(await p.free('/data'), 2e9);
});

test('concurrent admission cannot oversubscribe one filesystem', async () => {
  const p = new StoragePressure({
    stat: async () => ({ dev: 1 }), statfs: async () => ({ bavail: 2e9, bsize: 1 }),
  });
  const results = await Promise.allSettled([p.reserve('/a', 600e6), p.reserve('/b', 600e6)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  results.find((r) => r.status === 'fulfilled').value();
});
