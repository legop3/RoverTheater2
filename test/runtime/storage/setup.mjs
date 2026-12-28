// Two Kubo daemons in one disposable container: this installation's, with its
// store, library and storage network, and a provider standing in for a peer.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Store } from '../../../server/app/store.mjs';
import { StorageNetwork } from '../../../server/network/index.mjs';
import { Repository } from '../../../server/network/repository/index.mjs';
import { SharedLibrary } from '../../../server/network/shared-library.mjs';
import { Library } from '../../../server/library/library.mjs';
import { cacheLocation } from '../../../server/app/config.mjs';

export const exec = promisify(execFile);
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function until(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(100);
  }
  throw Error('Timed out: ' + label);
}
// Valid PCM media of an exact size, so mpv can decode it.
export function wav(size) {
  const b = randomBytes(size);
  b.write('RIFF', 0);
  b.writeUInt32LE(size - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(size - 44, 40);
  return b;
}
export async function stop(repo) {
  const child = repo.proc;
  repo.stop();
  if (child && child.exitCode === null) {
    await Promise.race([new Promise((r) => child.once('close', r)), delay(5000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

export async function storageSetup(t) {
  // Fail closed if someone tries running this directly on an existing instance.
  assert.equal(process.env.RT2_DISPOSABLE_STORAGE_TEST, '1');
  assert.deepEqual(await fs.readdir('/data'), [], 'Expected empty disposable /data');
  const store = new Store('/data');
  let cfg = store.config();
  cfg.network.enabled = true;
  cfg.cache.maxBytes = 100e6;
  cfg.roots = [{ id: 'media', path: '/media/library', enabled: true }];
  cfg = store.saveConfig(cfg);
  let loc = cacheLocation(cfg);
  const library = Object.assign(Object.create(Library.prototype), {
    rows: [],
    local() {
      return this.rows;
    },
    shared: () => network.availableItems(),
    remoteOriginals: () => library.sharedLibrary.originals(),
  });
  const network = new StorageNetwork(store, library, '/data');
  library.network = network;
  library.sharedLibrary = new SharedLibrary(network, library, store);
  network.shaped = true;
  const repo = new Repository(loc);
  network.repo = repo;
  // A second installation's Kubo in this container: its own ports, and its
  // own folder, below which it adds files by reference.
  const provider = new Repository({ ...loc, id: 'fixture-provider' });
  Object.assign(provider, {
    port: 4002,
    api: 15002,
    control: 17778,
    linked: false,
    dir: '/data/provider/ipfs',
  });
  const providerLibrary = { rows: [] };
  const providerShared = new SharedLibrary(
    {
      id: 'fixture-provider',
      cfg: () => ({ enabled: true }),
      shaped: true,
      copies: () => [],
      ready: () => provider,
    },
    providerLibrary,
    store,
  );
  t.after(async () => {
    await network.close();
    await stop(repo);
    await stop(provider);
    store.close();
  });
  await repo.start();
  assert.ok(repo.info, repo.error || 'Kubo unavailable');
  await provider.start();
  assert.ok(provider.info, provider.error || 'Provider Kubo unavailable');
  // Prune as if each unrecorded pin had stayed so for ten minutes.
  const prune = async () => {
    await network.prune(repo);
    for (const cid of network.unrecorded.keys()) network.unrecorded.set(cid, 0);
    await network.prune(repo);
  };
  const read = async (url) => Buffer.from(await (await fetch(url)).arrayBuffer());
  const scanned = async (file) => {
    const s = await fs.stat(file);
    return {
      root_id: 'media',
      relative: path.basename(file),
      name: path.basename(file),
      path: file,
      size: s.size,
      mtime: Math.trunc(s.mtimeMs),
      cid: null,
    };
  };
  const peer = {
    node: 'fixture-provider',
    peer: provider.info.id,
    name: 'Original owner',
    seen: Date.now(),
  };
  const connected = async () =>
    (await repo.peers()).connections.some((x) => x.Peer === provider.info.id);
  const connect = async () => {
    await repo.dial('/ip4/127.0.0.1/tcp/' + provider.port + '/p2p/' + provider.info.id);
    await until(connected, 'provider connected');
    repo.info = await repo.peers();
  };
  const offer = async (name, bytes) => {
    const file = path.join('/data/provider/library', name);
    await fs.writeFile(file, bytes);
    const s = await fs.stat(file),
      cid = await provider.addFile(file);
    providerLibrary.rows.push({
      root_id: 'media',
      relative: name,
      name,
      path: file,
      size: s.size,
      mtime: Math.trunc(s.mtimeMs),
      cid,
    });
    await providerShared.snapshot(provider);
    peer.catalog = providerShared.catalog;
    return { cid, name, size: s.size, file, bytes };
  };
  const quota = (bytes) => {
    cfg = store.config();
    cfg.cache.maxBytes = bytes;
    cfg = store.saveConfig(cfg);
    loc = cacheLocation(cfg);
    repo.config = loc;
  };
  const copyFromPeer = (item, signal) =>
    network.transfers.submit(
      'ipfs:' + item.cid,
      (ctx) => network.runJob({ kind: 'keep', item }, ctx),
      { signal, media: { name: item.name, size: item.size, kind: 'keep' } },
    );
  return {
    store,
    network,
    library,
    repo,
    provider,
    prune,
    read,
    scanned,
    peer,
    connect,
    offer,
    quota,
    copyFromPeer,
    get loc() {
      return loc;
    },
  };
}
