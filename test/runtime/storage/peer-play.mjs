// A moved file is added again; a peer file plays as it is fetched, then is copied.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { mediaFingerprint } from '../../../server/mrr/groups/shared.mjs';
import { exec, digest, until, wav } from './setup.mjs';
export async function peerPlay(s) {
  const { network, library, repo, provider, read, peer, connect, offer } = s;
  network.peers.set(peer.peer, peer);
  await connect();
  await fs.mkdir('/data/provider/library', { recursive: true });
  // A file moved after it was added: adding it again records the new path,
  // or Kubo keeps reading the old one and can no longer send it.
  const moving = await offer('before-move.wav', wav(600_000));
  const moved = path.join('/data/provider/library', 'after-move.wav');
  await fs.rename(moving.file, moved);
  assert.equal(await provider.referenced(moving.cid), false);
  assert.equal(await provider.addFile(moved), moving.cid);
  assert.equal(await provider.referenced(moving.cid), true);
  assert.deepEqual(
    Buffer.from(await (await fetch(provider.url(moving.cid))).arrayBuffer()),
    moving.bytes,
  );

  // A peer's file plays through the plugin: ranges arrive over
  // Bitswap as they are read, and a cache copy follows in the background.
  const peerFile = await offer('peer.wav', wav(12_000_000));
  await network.pullCatalogs();
  const original = library.sharedLibrary.originals().find((x) => x.name === 'peer.wav');
  assert.ok(original, peer.error || 'peer catalog missing');
  assert.equal(original.cid, peerFile.cid);
  let started, seekMs;
  await network.measureLinks();
  const prepared = await prepareRequest(
    {
      kind: 'entry',
      relative: original.name,
      size: original.size,
      cid: original.cid,
      prefer: 'peer:' + original.node + '/' + original.id,
    },
    library,
  );
  try {
    assert.ok(prepared.path.startsWith(repo.url(peerFile.cid) + '?play='));
    started = Date.now();
    const at = 10_000_000;
    const range = await fetch(prepared.path, {
      headers: { Range: 'bytes=' + at + '-' + (at + 65535) },
    });
    assert.equal(range.status, 206);
    assert.deepEqual(
      Buffer.from(await range.arrayBuffer()),
      peerFile.bytes.subarray(at, at + 65536),
    );
    seekMs = Date.now() - started;
    assert.equal(digest(await read(prepared.path)), digest(peerFile.bytes));
    // Kubo's per-peer rate shows where the file came from, for the status page.
    // The bytes came from the provider: the status page draws that line.
    await network.measureLinks();
    assert.ok(
      network.links.some((l) => l.in > 0),
      'per-peer rate: ' + JSON.stringify(network.links),
    );
    assert.equal(
      await mediaFingerprint({ kind: 'original' }, prepared, library),
      digest('cid:' + peerFile.cid),
    );
    await exec(
      'mpv',
      ['--no-config', '--vo=null', '--ao=null', '--length=1', '--really-quiet', prepared.path],
      { timeout: 30000 },
    );
    assert.equal(network.transfers.jobs.size, 0, 'no cache copy while it plays');
  } finally {
    prepared.release();
  }
  // Played to the end: every block is here, so it is kept without a download.
  await until(
    () => network.localRows().some((x) => x.cid === peerFile.cid),
    'kept after playback',
    60000,
  );
  assert.ok(await repo.has(peerFile.cid));
  assert.equal(network.transfers.jobs.size, 0, 'kept without a copy job');
  console.log(
    'PASS peer file played as it was fetched, seek ahead in ' +
      seekMs +
      ' ms, decoded by mpv, then kept',
  );
  // Played in part: a missing block is not fetched, and nothing is kept.
  const partFile = await offer('part.wav', wav(16_000_000));
  await network.pullCatalogs();
  const part = await network.play(partFile.cid);
  const head = await fetch(part.path, { headers: { Range: 'bytes=0-65535' } });
  assert.equal(head.status, 206);
  await head.arrayBuffer();
  assert.equal(await repo.pinHeld(partFile.cid), false);
  assert.equal(await repo.has(partFile.cid), false);
  part.release();
  console.log('PASS a file played in part is not kept and its rest is not fetched');
  assert.deepEqual(await fs.readFile(peerFile.file), peerFile.bytes);
  s.peerFile = peerFile;
}
