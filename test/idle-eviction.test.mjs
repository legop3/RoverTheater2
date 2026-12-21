import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { StorageNetwork } from '../server/cache/network.mjs';
import { cacheLocation } from '../server/config.mjs';

// Playback admission must preserve attached originals even when the origin goes offline.
test('offline copies are reclaimable once verified and idle', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-eviction-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = { cache: { path: '/data/storage', maxBytes: 45e6, minFreeBytes: 0 }, network: { enabled: true } };
  const loc = cacheLocation(config);
  const original = path.join(dir, 'original.mp4');
  await fs.writeFile(original, Buffer.alloc(19410000, 7));
  const st = await fs.stat(original);
  const row = { path: original, size: st.size, mtime: Math.trunc(st.mtimeMs) };
  const item = { cid: 'b' + 'a'.repeat(24), size: row.size, hash: createHash('sha256').update(await fs.readFile(original)).digest('hex'), store_id: loc.id, verified:1 };
  let replica = item.size;
  const storage = new MediaStorage({ config: () => config }, dir, {
    measure: async (p) => p.endsWith('/storage') ? replica : 0,
    statfs: async () => ({ bavail: 100e6, bsize: 1, blocks: 200e6 }),
  });
  const repo = { config: loc, info: {}, device: st.dev, url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    unpin: async () => {}, collectGarbage: async () => { replica = 0; } };
  const network = Object.create(StorageNetwork.prototype);
  Object.assign(network, {
    store: { config: () => config, db: { prepare: (sql) => sql.startsWith('SELECT')
      ? { all: () => [] } : { run: () => {} } } },
    library: { local: () => [] }, pressure:storage,
    repos: new Map([[loc.id, repo]]), localRows: () => replica ? [item] : [],
    recentlyReclaimed: new Map(), snapshot: async () => {},
  });
  const flags = [];
  storage.reclaimReplicas = (l, bytes, options) => {
    flags.push(options.foreground);
    return network.reclaimPlaybackSpace(dir, bytes, { repo, ...options });
  };
  assert.equal((await storage.inspectLocation(loc)).available, loc.maxBytes-item.size);
  const request = 29667700;
  item.verified=0;
  await assert.rejects(storage.allocate(request), /retained\/protected bytes/);
  item.verified=1;
  const release=storage.acquireLease(repo.url(item.cid));
  try {
    await assert.rejects(storage.allocate(request), /retained\/protected bytes/);
    assert.equal(replica,item.size);
  } finally {release();}
  network.foreground=1;
  const allocation=await storage.allocate(request);
  try {
    assert.equal(replica,0);
    assert.ok(flags.length>=3&&flags.every(Boolean));
  } finally {allocation.release();}
  assert.equal(createHash('sha256').update(await fs.readFile(original)).digest('hex'),item.hash);
});
