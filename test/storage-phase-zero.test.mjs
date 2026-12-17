import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MediaStorage } from '../server/media-storage.mjs';
import { StorageNetwork } from '../server/network.mjs';

// Characterize the pre-overhaul admission failure using scaled bytes.
// Replace the obsolete policy expectations in Phase 2, not the scenario.
test('phase zero: remote replica retention and active transfer block large original admission', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-phase-zero-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const loc = { id: 'repo', path: '/data/storage', enabled: true, maxBytes: 45e6, minFreeBytes: 0 };
  const config = { storage: [loc], network: { enabled: true } };
  const original = path.join(dir, 'original.mp4');
  await fs.writeFile(original, Buffer.alloc(19410000, 7));
  const st = await fs.stat(original);
  const row = { path: original, size: st.size, mtime: Math.trunc(st.mtimeMs) };
  const item = { cid: 'b' + 'a'.repeat(24), size: row.size, hash: createHash('sha256').update(await fs.readFile(original)).digest('hex'), store_id: loc.id };
  let replica = item.size, backed = false;
  const storage = new MediaStorage({ config: () => config }, dir, {
    measure: async (p) => p.endsWith('/storage') ? replica : p.endsWith('/nas-cache') ? 60000 : 0,
    statfs: async () => ({ bavail: 100e6, bsize: 1, blocks: 200e6 }),
  });
  const repo = { config: loc, info: {}, device: st.dev, url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    unpin: async () => {}, collectGarbage: async () => { replica = 0; } };
  const network = Object.create(StorageNetwork.prototype);
  Object.assign(network, {
    store: { config: () => config, db: { prepare: (sql) => sql.startsWith('SELECT')
      ? { all: () => backed ? [row] : [] } : { run: () => {} } } },
    library: { local: () => backed ? [row] : [] },
    repos: new Map([[loc.id, repo]]), localRows: () => replica ? [item] : [],
    recentlyOpened: new Map(), recentlyReclaimed: new Map(), snapshot: async () => {},
  });
  const flags = [];
  storage.reclaimReplicas = (l, bytes, options) => {
    flags.push(options.foreground);
    return network.reclaimPlaybackSpace(dir, bytes, { repo, ...options });
  };
  assert.equal((await storage.inspectLocation(loc)).available, 25530000);
  const request = 29667700;
  await assert.rejects(storage.allocate('cache', request), /No writable location/);
  assert.equal(replica, item.size);
  backed = true;
  assert.equal(await network.backedByOriginal(item), true);
  network.transfer = Promise.resolve();
  await assert.rejects(storage.allocate('cache', request), /No writable location/);
  network.transfer = null;
  network.foreground = 1;
  await assert.rejects(storage.allocate('cache', request), /No writable location/);
  network.foreground = 0;
  const a = await storage.allocate('cache', request);
  try {
    assert.equal(replica, 0);
    assert.ok(flags.length >= 4 && flags.every((f) => f === false));
  } finally { a.release(); }
});
