// Cache room: idle copies go least recently played first, copies in use stay.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { LAYOUT } from '../../../server/network/repository/content.mjs';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { digest, wav } from './setup.mjs';
export async function cacheRoom(s) {
  const {
    store,
    network,
    library,
    repo,
    read,
    offer,
    quota,
    copyFromPeer,
    readded,
    localFile,
    changed,
  } = s;
  // Cache room: idle copies go least recently played first; copies in use
  // stay; a copy is refused when nothing more can go.
  async function seed(name, size) {
    await fs.mkdir('/data/seed', { recursive: true });
    const file = path.join('/data/seed', name);
    await fs.writeFile(file, randomBytes(size));
    const cid = (await repo.call(['add', ...LAYOUT, file], { timeout: 60000 })).trim();
    await fs.rm(file);
    const media = { cid, name, size };
    network.copy(media, repo);
    assert.equal(await repo.has(cid), true);
    return media;
  }
  const ordinary = await seed('offline.wav', 19_410_000);
  await seed('unknown.wav', 2_000_000);
  await seed('contribution.wav', 2_000_000);
  await repo.capacity();
  // Free room plus every idle copy but the playing one falls short of the request.
  quota(repo.used + 17_000_000);
  const request = await offer('requested.wav', wav(29_667_700));
  const needed = Math.ceil(request.size * 1.15 + 1048576);
  await repo.capacity();
  const reclaimable = network.localRows().reduce((n, x) => n + x.size, 0);
  const before = { used: repo.used, available: repo.free, reclaimable };
  assert.ok(before.available < needed, JSON.stringify(before));
  assert.ok(before.available + reclaimable > needed, JSON.stringify(before));
  const initial = network.storageStatus();
  assert.equal(initial.cache.reclaimableBytes, reclaimable);
  assert.equal(initial.cache.protectedBytes, 0);
  const descriptor = {
    kind: 'entry',
    cid: ordinary.cid,
    relative: ordinary.name,
    size: ordinary.size,
  };
  const [a, b] = await Promise.all([
    prepareRequest(descriptor, library),
    prepareRequest(descriptor, library),
  ]);
  try {
    const playing = network.storageStatus();
    assert.equal(playing.cache.protectedBytes, ordinary.size);
    await assert.rejects(copyFromPeer(request), /The cache has no room/);
    a.release();
    await assert.rejects(copyFromPeer(request), /The cache has no room/);
    assert.equal(await repo.has(ordinary.cid), true);
  } finally {
    a.release();
    b.release();
  }
  console.log('PASS two players protect a real pin; the copy is refused with the reason');
  const collect = repo.collectGarbage;
  repo.collectGarbage = async () => {
    throw Error('injected GC failure');
  };
  try {
    await assert.rejects(copyFromPeer(request), /injected GC failure/);
    assert.equal(network.transfers.jobs.size, 0);
  } finally {
    repo.collectGarbage = collect;
  }
  await copyFromPeer(request);
  assert.equal(await repo.has(request.cid), true);
  assert.equal(await repo.has(ordinary.cid), false);
  assert.equal(digest(await read(repo.url(request.cid))), digest(request.bytes));
  await repo.capacity();
  assert.ok(repo.used <= s.loc.maxBytes, String(repo.used));
  assert.equal(await repo.has(readded), true, 'a library file is never reclaimed');
  assert.deepEqual(await fs.readFile(localFile), changed);
  console.log(
    'PASS idle copies reclaimed for a peer copy; library files untouched',
    JSON.stringify(network.storageStatus().cache),
  );
  s.request = request;
}
