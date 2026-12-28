// Shared transfers, a removed library file, and unrecorded pins.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { LAYOUT } from '../../../server/network/repository/content.mjs';
import { wav } from './setup.mjs';
export async function transfers(s) {
  const { network, repo, prune, read, offer, quota, copyFromPeer, offline, readded, request } = s;
  // One transfer per CID: a consumer that leaves does not stop it; one
  // waiting for blocks no peer has yet completes when a peer adds them.
  quota(repo.used + 60_000_000);
  const lateBytes = wav(3_000_000),
    lateFile = '/data/late.wav';
  await fs.writeFile(lateFile, lateBytes);
  const late = {
    cid: await offline.identify(lateFile),
    name: 'late.wav',
    size: lateBytes.length,
  };
  const leaving = new AbortController();
  const first = copyFromPeer(late, leaving.signal),
    second = copyFromPeer(late);
  assert.equal(network.transfers.jobs.size, 1);
  await delay(1000);
  leaving.abort(Error('first consumer left'));
  await assert.rejects(first, /first consumer left/);
  assert.equal(network.transfers.jobs.size, 1);
  await offer('late.wav', lateBytes);
  await second;
  assert.equal(await repo.has(late.cid), true);
  console.log(
    'PASS a shared transfer outlives one consumer and completes when a peer has the blocks',
  );
  // The last consumer leaving stops Kubo's fetch and leaves no pin.
  const missingFile = '/data/missing.wav';
  await fs.writeFile(missingFile, wav(2_000_000));
  const missing = {
    cid: await offline.identify(missingFile),
    name: 'missing.wav',
    size: 2_000_000,
  };
  const last = new AbortController();
  const pending = copyFromPeer(missing, last.signal);
  await delay(1000);
  const done = [...network.transfers.jobs.values()][0].done;
  last.abort(Error('last consumer left'));
  await assert.rejects(pending, /last consumer left/);
  await done;
  assert.equal(network.transfers.jobs.size, 0);
  assert.equal(await repo.has(missing.cid), false);
  assert.equal(network.storageStatus().recentTransfers[0].outcome, 'cancelled');
  console.log('PASS the last consumer leaving cancels the fetch and leaves no pin');

  // A library file that is gone but still recorded by Kubo: a copy
  // forgets the record and fetches the content from a peer.
  const goneBytes = wav(1_500_000),
    goneFile = '/data/gone.wav';
  await fs.writeFile(goneFile, goneBytes);
  const gone = { cid: await repo.addFile(goneFile), name: 'gone.wav', size: goneBytes.length };
  await repo.unpin(gone.cid);
  await fs.rm(goneFile);
  await offer('gone.wav', goneBytes);
  await copyFromPeer(gone);
  assert.deepEqual(await read(repo.url(gone.cid)), goneBytes);
  console.log('PASS a removed library file still recorded by Kubo is copied from a peer');

  // A pin nothing records goes, and only it.
  const orphanFile = '/data/orphan.wav';
  await fs.writeFile(orphanFile, wav(500_000));
  const orphan = (await repo.call(['add', ...LAYOUT, orphanFile], { timeout: 60000 })).trim();
  await prune();
  assert.equal(await repo.has(orphan), false);
  for (const kept of [readded, request.cid, late.cid]) assert.equal(await repo.has(kept), true);
  console.log('PASS an unrecorded pin is pruned; library files and copies stay');
}
