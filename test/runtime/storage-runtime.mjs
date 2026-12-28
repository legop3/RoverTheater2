// Real Kubo + SQLite + filesystem acceptance. Run ONLY in a disposable image
// container (lab/run.py storage-runtime). No production mounts, ports or public peers.
import test from 'node:test';
import { storageSetup } from './storage/setup.mjs';
import { byReference } from './storage/by-reference.mjs';
import { peerPlay } from './storage/peer-play.mjs';
import { versions } from './storage/versions.mjs';
import { cacheRoom } from './storage/cache-room.mjs';
import { transfers } from './storage/transfers.mjs';

test(
  'Real Kubo: files by reference, playback from a peer as it is fetched, cache room and pruning',
  { timeout: 300000 },
  async (t) => {
    const s = await storageSetup(t);
    await byReference(s);
    await peerPlay(s);
    await versions(s);
    await cacheRoom(s);
    await transfers(s);
  },
);
