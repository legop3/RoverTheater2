// Real Kubo + SQLite + filesystem acceptance. Run ONLY in a disposable image
// container (lab/run.py storage-runtime). No production mounts, ports or public peers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Store } from '../../server/app/store.mjs';
import { StorageNetwork } from '../../server/network/index.mjs';
import { Repository } from '../../server/network/repository/index.mjs';
import { LAYOUT } from '../../server/network/repository/content.mjs';
import { SharedLibrary } from '../../server/network/shared-library.mjs';
import { prepareRequest } from '../../server/theater/player/prepare.mjs';
import { Library } from '../../server/library/library.mjs';
import { mediaFingerprint } from '../../server/mrr/groups/shared.mjs';
import { CATALOG_VERSION } from '../../server/library/catalog/records.mjs';
import { cacheLocation } from '../../server/app/config.mjs';

const exec = promisify(execFile);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function until(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(100);
  }
  throw Error('Timed out: ' + label);
}
// Valid PCM media of an exact size, so mpv can decode it.
function wav(size) {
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
async function stop(repo) {
  const child = repo.proc;
  repo.stop();
  if (child && child.exitCode === null) {
    await Promise.race([new Promise((r) => child.once('close', r)), delay(5000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

test(
  'Real Kubo: files by reference, playback from a peer as it is fetched, cache room and pruning',
  { timeout: 300000 },
  async (t) => {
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
    const offline = Object.assign(new Repository(loc), { dir: '/data/offline-ipfs' });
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

    const peer = {
      node: 'fixture-provider',
      peer: provider.info.id,
      name: 'Original owner',
      seen: Date.now(),
    };
    network.peers.set(peer.peer, peer);
    const connected = async () =>
      (await repo.peers()).connections.some((x) => x.Peer === provider.info.id);
    const connect = async () => {
      await repo.dial('/ip4/127.0.0.1/tcp/' + provider.port + '/p2p/' + provider.info.id);
      await until(connected, 'provider connected');
      repo.info = await repo.peers();
    };
    await connect();
    await fs.mkdir('/data/provider/library', { recursive: true });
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

    // A file moved after it was added: adding it again records the new path,
    // or Kubo keeps reading the old one and can no longer send it.
    const moving = await offer('before-move.wav', wav(600_000));
    const moved = path.join('/data/provider/library', 'after-move.wav');
    await fs.rename(moving.file, moved);
    assert.equal(await provider.stale(moving.cid), true);
    assert.equal(await provider.addFile(moved), moving.cid);
    assert.equal(await provider.stale(moving.cid), false);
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
      assert.equal(prepared.path, repo.url(peerFile.cid));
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
    await until(() => repo.has(peerFile.cid), 'cache copy after playback', 60000);
    await until(() => !network.transfers.jobs.size, 'cache copy finished', 60000);
    assert.ok(network.localRows().some((x) => x.cid === peerFile.cid));
    console.log(
      'PASS peer file played as it was fetched, seek ahead in ' +
        seekMs +
        ' ms, decoded by mpv, then copied',
    );
    assert.deepEqual(await fs.readFile(peerFile.file), peerFile.bytes);

    // A catalog of another version revokes what that peer offered; copies
    // held here stay.
    const versionFile = '/data/provider/version.wav',
      versionBytes = wav(320_000);
    await fs.writeFile(versionFile, versionBytes);
    const vcid = (await provider.call(['add', ...LAYOUT, versionFile], { timeout: 60000 })).trim();
    const good = await provider.rpc('cat', { arg: peer.catalog });
    good.files.push({
      id: digest('copy'),
      name: 'version.wav',
      size: versionBytes.length,
      mtime: 0,
      cid: vcid,
      copy: true,
    });
    const publish = async (version) => {
      peer.catalog = await provider.call(['add', '--pin=false', '--cid-version=1', '-Q'], {
        input: JSON.stringify({ ...good, version }),
      });
      await network.pullCatalogs();
    };
    await publish(CATALOG_VERSION);
    assert.ok(network.availability().get(vcid)?.has(peer.node));
    for (const version of [CATALOG_VERSION - 1, CATALOG_VERSION + 1]) {
      await publish(version);
      assert.match(peer.error, /another version/);
      assert.ok(!network.availability().get(vcid)?.has(peer.node));
      assert.equal(library.sharedLibrary.originals().length, 0);
      assert.equal(await repo.has(peerFile.cid), true);
      await publish(CATALOG_VERSION);
      assert.ok(network.availability().get(vcid)?.has(peer.node));
      assert.equal(peer.error, null);
    }
    console.log('PASS other catalog versions revoke availability without touching local pins');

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
    const quota = (bytes) => {
      cfg = store.config();
      cfg.cache.maxBytes = bytes;
      cfg = store.saveConfig(cfg);
      loc = cacheLocation(cfg);
      repo.config = loc;
    };
    await repo.capacity();
    // Free room plus every idle copy but the playing one falls short of the request.
    quota(repo.used + 17_000_000);
    const request = await offer('requested.wav', wav(29_667_700));
    const needed = Math.ceil(request.size * 1.15 + 1048576);
    const copyFromPeer = (item, signal) =>
      network.transfers.submit(
        'ipfs:' + item.cid,
        (ctx) => network.runJob({ kind: 'keep', item }, ctx),
        { signal, media: { name: item.name, size: item.size, kind: 'keep' } },
      );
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
    assert.ok(repo.used <= loc.maxBytes, String(repo.used));
    assert.equal(await repo.has(readded), true, 'a library file is never reclaimed');
    assert.deepEqual(await fs.readFile(localFile), changed);
    console.log(
      'PASS idle copies reclaimed for a peer copy; library files untouched',
      JSON.stringify(network.storageStatus().cache),
    );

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
  },
);
