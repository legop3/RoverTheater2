// Library files are added by reference; a changed file is added again.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Repository } from '../../../server/network/repository/index.mjs';
import { LAYOUT } from '../../../server/network/repository/content.mjs';
import { digest, wav } from './setup.mjs';

export async function byReference(s) {
  const { store, network, library, repo, prune, read, scanned } = s;
  // A library file is added by reference: its CID, with the repository
  // growing by an index, not by a copy of the file.
  await fs.mkdir('/media/library', { recursive: true });
  const localFile = '/media/library/local.wav',
    localBytes = wav(8_000_000);
  await fs.writeFile(localFile, localBytes);
  let row = await scanned(localFile);
  store.replaceRoot('media', [row]);
  library.rows = [row];
  await repo.capacity();
  const usedBefore = repo.used;
  assert.equal(network.nextAdd(), row);
  const added = await network.add(row);
  assert.equal(row.cid, added);
  assert.equal(store.files(['media'])[0].cid, added);
  assert.equal(network.nextAdd(), null);
  assert.equal(await network.identify(localFile), added, 'identify with the daemon running');
  const offline = Object.assign(new Repository(s.loc), { dir: '/data/offline-ipfs' });
  assert.equal(await offline.identify(localFile), added, 'identify with no daemon');
  await repo.capacity();
  const growth = repo.used - usedBefore;
  assert.ok(
    growth < localBytes.length / 20,
    'repository grew ' + growth + ' bytes for an ' + localBytes.length + ' byte file',
  );
  assert.equal(digest(await read(repo.url(added))), digest(localBytes));
  const [timed] = (await repo.reads()).filter((x) => x.cid === added);
  assert.equal(timed.served, localBytes.length);
  assert.ok(timed.ended >= timed.started && timed.waitingMs === 0 && !timed.error);
  console.log('PASS the plugin records a media read ' + JSON.stringify(timed));
  const verify = async () =>
    (await repo.call(['filestore', 'verify'], { timeout: 60000 })).split('\n').filter(Boolean);
  assert.ok((await verify()).every((line) => line.startsWith('ok ')));
  console.log(
    'PASS library file added by reference ' +
      JSON.stringify({ cid: added, fileBytes: localBytes.length, repoGrowth: growth }),
  );

  // A changed file no longer serves its old blocks. Its stale row is
  // refused, the rescanned row is added again and the old pin is pruned.
  const changed = Buffer.from(localBytes);
  changed[1_000_000] ^= 1;
  await fs.writeFile(localFile, changed);
  await fs.utimes(localFile, new Date(), new Date(Date.now() + 10000));
  await assert.rejects(network.add({ ...row, cid: null }), /Source changed/);
  assert.ok(
    (await verify()).some((line) => !line.startsWith('ok ')),
    'filestore verify reports the changed file',
  );
  row = await scanned(localFile);
  store.replaceRoot('media', [row]);
  library.rows = [row];
  assert.equal(store.files(['media'])[0].cid, null);
  assert.equal(network.nextAdd(), row);
  const readded = await network.add(row);
  assert.notEqual(readded, added);
  await prune();
  assert.equal(await repo.has(added), false);
  assert.equal(await repo.has(readded), true);
  assert.deepEqual(await fs.readFile(localFile), changed);
  console.log('PASS a changed file is added again and its old pin pruned; the file is untouched');

  // Content held as blocks (played or copied here before), then added as a
  // library file: Kubo skips blocks it has, so the add forgets them and adds
  // the file again by reference, and the blocks' space is freed.
  const heldFile = '/media/library/held.wav',
    heldBytes = wav(4_000_000);
  await fs.writeFile(heldFile, heldBytes);
  const held = (await repo.call(['add', ...LAYOUT, heldFile], { timeout: 60000 })).trim();
  assert.equal(await repo.referenced(held), false);
  await repo.capacity();
  const withBlocks = repo.used;
  assert.equal(await repo.addFile(heldFile), held);
  assert.equal(await repo.referenced(held), true);
  await repo.capacity();
  assert.ok(
    withBlocks - repo.used > heldBytes.length * 0.9,
    'freed ' + (withBlocks - repo.used) + ' of ' + heldBytes.length + ' bytes',
  );
  assert.deepEqual(await fs.readFile(heldFile), heldBytes);
  assert.equal(digest(await read(repo.url(held))), digest(heldBytes));
  await repo.unpin(held);
  await fs.rm(heldFile);
  console.log('PASS content held as blocks is added by reference and its blocks freed');
  Object.assign(s, { localFile, changed, readded, offline });
}
