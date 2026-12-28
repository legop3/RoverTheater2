// Unit coverage for the storage control plane: configuration defaults, peer-message validation, deterministic replica placement and independent transport reachability.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { rankTargets } from '../../../server/network/copies.mjs';
import { StorageNetwork } from '../../../server/network/index.mjs';
import { Transfers } from '../../../server/network/transfers.mjs';
// Verify safe network defaults.
test('network defaults are safe', () => {
  const c = defaultConfig();
  assert.equal(c.network.enabled, false);
  const { network, ...old } = c;
  const filled = validateConfig(old).network;
  assert.match(filled.name, /^Installation [0-9A-F]{4}$/);
  assert.deepEqual({ ...filled, name: network.name }, network);
});
// Count distinct installations rather than individual repositories.
test('replication ranks distinct installations and respects available capacity', () => {
  const item = { cid: 'test', size: 1000 },
    nodes = [
      { id: 'owner', free: 0, has: true },
      { id: 'a', free: 1e9, has: false },
      { id: 'b', free: 1e9, has: false },
      { id: 'full', free: 0, has: false },
    ];
  const ranked = rankTargets(item, nodes, 2);
  assert.equal(ranked.length, 1);
  assert.ok(['a', 'b'].includes(ranked[0]));
  assert.deepEqual(rankTargets(item, [...nodes].reverse(), 2), ranked);
  assert.equal(rankTargets(item, nodes, 1).length, 0);
});

test('presence lists LAN addresses, then the home MRR host, then the address the operator gave', () => {
  const r = { info: { id: 'me', relays: ['relay'] }, free: 5 };
  const network = (lanAddresses, mrrUrl) =>
    Object.assign(Object.create(StorageNetwork.prototype), {
      lanAddresses,
      store: { config: () => ({ mrrUrl }) },
      library: { sharedLibrary: { catalog: 'bcatalog' } },
    });
  assert.deepEqual(network([], '').presence(r, { publicAddress: '' }), {
    peer: 'me',
    free: 5,
    a: [],
    r: ['relay'],
    catalog: 'bcatalog',
    d: null,
  });
  assert.deepEqual(
    network(['192.168.0.39', '10.0.0.5'], 'https://rover.example/room').presence(r, {
      publicAddress: 'home.example:4100',
    }).a,
    [
      '/ip4/192.168.0.39/udp/4001/quic-v1/p2p/me',
      '/ip4/192.168.0.39/tcp/4001/p2p/me',
      '/ip4/10.0.0.5/udp/4001/quic-v1/p2p/me',
      '/ip4/10.0.0.5/tcp/4001/p2p/me',
      '/dns4/rover.example/udp/4001/quic-v1/p2p/me',
      '/dns4/rover.example/tcp/4001/p2p/me',
      '/dns4/home.example/udp/4100/quic-v1/p2p/me',
      '/dns4/home.example/tcp/4100/p2p/me',
    ],
  );
  // The same host once; a bad MRR address is left out.
  assert.deepEqual(network([], 'not a url').presence(r, { publicAddress: '8.8.4.4' }).a, [
    '/ip4/8.8.4.4/udp/4001/quic-v1/p2p/me',
    '/ip4/8.8.4.4/tcp/4001/p2p/me',
  ]);
  assert.deepEqual(
    network([], 'http://8.8.4.4:8080/').presence(r, { publicAddress: '8.8.4.4' }).a,
    ['/ip4/8.8.4.4/udp/4001/quic-v1/p2p/me', '/ip4/8.8.4.4/tcp/4001/p2p/me'],
  );
});
test('an installation that cannot be dialed is dialed through one that relays for it', async () => {
  const dialed = [];
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    ready: () => repo,
    onlinePeers: () => [
      { peer: 'far', a: ['/ip4/203.0.113.9/tcp/4001/p2p/far'], r: ['near', 'stranger'] },
    ],
  });
  const repo = {
    info: { connections: [{ Peer: 'near' }] },
    dial: async (address) => {
      dialed.push(address);
      if (!address.includes('p2p-circuit')) throw Error('unreachable');
    },
    peers: async () => repo.info,
  };
  await network.connectPeers();
  // Only through a relay this installation is connected to.
  assert.deepEqual(dialed, ['/ip4/203.0.113.9/tcp/4001/p2p/far', '/p2p/near/p2p-circuit/p2p/far']);
});
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

test('reclamation unpins idle copies least recently played first and preserves active readers', async () => {
  const removed = [];
  const item = (letter) => ({
    cid: 'b' + letter.repeat(24),
    size: 100,
    verified: 1,
  });
  const third = item('a'),
    first = item('b'),
    second = item('c'),
    active = item('d');
  let free = 0;
  const repo = {
    config: { id: 'repo' },
    info: {},
    url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    unpin: async (cid) => removed.push(cid),
    collectGarbage: async () => {
      free += 100;
    },
  };
  const network = Object.create(StorageNetwork.prototype);
  Object.assign(network, {
    store: {
      db: { prepare: () => ({ run: () => {} }) },
      config: () => ({ network: { enabled: true } }),
    },
    repo,
    localRows: () => [first, second, active, third],
    played: new Map([
      [repo.url(first.cid), 1],
      [repo.url(second.cid), 2],
      [repo.url(third.cid), 3],
    ]),
    playing: new Map([[repo.url(active.cid), 1]]),
    removing: new Set(),
    recentlyReclaimed: new Map(),
    snapshot: async () => {},
  });
  await network.reclaim(repo, async () => free >= 300);
  assert.deepEqual(removed, [first.cid, second.cid, third.cid]);
  assert.ok(network.recentlyReclaimed.has(third.cid));
});

test('a copy needs room in the cache: idle copies go first, then it is refused with the reason', async () => {
  const copy = { cid: 'b' + 'a'.repeat(24), size: 40e6 };
  let rows = [copy];
  const repo = {
    config: { id: 'cache', maxBytes: 100e6 },
    info: {},
    free: 0,
    url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    capacity: async function () {
      return (this.free = 100e6 - rows.reduce((n, x) => n + x.size, 0) - 50e6);
    },
    unpin: async () => {
      rows = [];
    },
    collectGarbage: async () => {},
  };
  const leases = new Map();
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: {
      db: { prepare: () => ({ run: () => {} }) },
      config: () => ({ network: { enabled: true } }),
    },
    ready: () => repo,
    localRows: () => rows,
    recentlyReclaimed: new Map(),
    snapshot: async () => {},
    playing: leases,
    played: new Map(),
    removing: new Set(),
  });
  leases.set(repo.url(copy.cid), 1);
  await assert.rejects(network.room(20e6), /The cache has no room for 20.0 MB/);
  assert.equal(rows.length, 1);
  leases.clear();
  assert.equal(await network.room(20e6), repo);
  assert.equal(rows.length, 0);
});

test('a library file is added by reference once, refused when it changes, and a failed version retried after an hour', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog, replaceRoot } = await import('../../../server/library/catalog/records.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-add-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'A.mp4');
  await fs.writeFile(file, 'abcd');
  const s = await fs.stat(file);
  const row = {
    root_id: 'r',
    relative: 'A.mp4',
    path: file,
    size: 4,
    mtime: Math.trunc(s.mtimeMs),
    cid: null,
  };
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  replaceRoot(db, 'r', [row]);
  const cid = 'b' + 'a'.repeat(24);
  let added = [],
    fail = null;
  const repo = {
    addFile: async (f) => {
      if (fail) throw Error(fail);
      added.push(f);
      return cid;
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: { db },
    ready: () => repo,
    failedAdds: new Map(),
    transfers: new Transfers(),
    library: { sharedLibrary: { eligible: () => [row] } },
  });
  assert.equal(network.nextAdd(), row);
  assert.equal(await network.add(row), cid);
  assert.deepEqual(added, [file]);
  assert.equal(row.cid, cid);
  assert.equal(db.prepare('SELECT cid FROM catalog_sources').get().cid, cid);
  assert.equal(network.nextAdd(), null, 'an added file is not added again');
  row.cid = null;
  row.mtime -= 1000;
  await assert.rejects(network.add(row), /Source changed/);
  row.mtime += 1000;
  fail = 'Drive offline';
  await assert.rejects(
    network.launch('adding', { kind: 'add', item: row }).then(() => {
      if (network.error) throw Error(network.error);
    }),
    /Drive offline/,
  );
  assert.equal(network.nextAdd(), null, 'a failed add waits an hour');
  const rescanned = { ...row, mtime: row.mtime + 1 };
  network.library.sharedLibrary.eligible = () => [rescanned];
  assert.equal(network.nextAdd(), rescanned, 'a changed version is tried at once');
  network.library.sharedLibrary.eligible = () => [row];
  network.failedAdds.set([...network.failedAdds.keys()][0], Date.now() - 3600001);
  assert.equal(network.nextAdd(), row);
});

test('a playing CID is marked as playing until released; a CID nobody online has is refused', async () => {
  const held = 'b' + 'a'.repeat(24),
    gone = 'b' + 'c'.repeat(24);
  const url = (cid) => 'http://127.0.0.1:17777/media/' + cid;
  const repo = { url, config: { id: 'cache' } };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    playing: new Map(),
    played: new Map(),
    removing: new Set(),
    shaped: true,
    cfg: () => ({ enabled: true }),
    ready: () => repo,
    repo,
    localRows: () => [{ cid: held, name: 'A.mp4', size: 4 }],
    copies: () => [],
    library: { sharedLibrary: { files: () => [], copies: () => [] } },
  });
  const played = await network.play(held);
  assert.equal(played.path, url(held));
  assert.equal(played.from, 'Cache copy here');
  assert.equal(network.playing.get(url(held)), 1);
  played.release();
  assert.equal(network.playing.has(url(held)), false);
  await assert.rejects(network.play(gone), /No online copy/);
  await assert.rejects(network.play('not-a-cid'), /Invalid media CID/);
  network.shaped = false;
  await assert.rejects(network.play(held), /unavailable/);
});

test('an online installation that stays unconnected is a problem', () => {
  const network = Object.create(StorageNetwork.prototype),
    t = Date.now();
  const repo = { info: { connections: [{ Peer: 'a' }] } };
  Object.assign(network, {
    cfg: () => ({ enabled: true }),
    shaped: true,
    ready: () => repo,
    peers: new Map(),
  });
  network.receive({ node: 'A', peer: 'a', name: 'A1', a: [] }, 'room');
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  const connected = network.connectedPeers();
  assert.equal(
    network.unreachable(network.peers.get('b'), connected),
    false,
    'not before it had time to connect',
  );
  for (const p of network.peers.values()) p.since = t - 91000;
  assert.equal(network.unreachable(network.peers.get('a'), connected), false);
  assert.equal(network.unreachable(network.peers.get('b'), connected), true);
  network.peers.get('b').seen = t - 91000;
  assert.equal(
    network.unreachable(network.peers.get('b'), connected),
    false,
    'offline is not unreachable',
  );
  // A peer that comes back online gets the time to connect again.
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  assert.equal(network.unreachable(network.peers.get('b'), connected), false);
});

test('peers are dialed at their addresses in order until one connects', async () => {
  const peer = '12D3KooW' + 'a'.repeat(44),
    local = '/ip4/10.0.0.2/tcp/4001/p2p/' + peer;
  const mrr = '/dns4/rover.example/tcp/4001/p2p/' + peer,
    external = '/ip4/8.8.8.8/tcp/4100/p2p/' + peer;
  const calls = [];
  const r = {
    info: { connections: [] },
    peers: async () => ({ connections: [] }),
    dial: async (address) => {
      calls.push(address);
      if (address !== mrr) throw Error('refused');
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    cfg: () => ({ enabled: true }),
    shaped: true,
    onlinePeers: () => [{ peer, a: [local, mrr, external] }],
    ready: () => r,
  });
  await network.connectPeers();
  assert.deepEqual(calls, [local, mrr]);
});

import { storageDialFilters } from '../../../server/network/repository/start.mjs';

test('Kubo server-profile filters permit LAN IPv4 without clearing unrelated filters', () => {
  const lan = [
    '/ip4/10.0.0.0/ipcidr/8',
    '/ip4/100.64.0.0/ipcidr/10',
    '/ip4/169.254.0.0/ipcidr/16',
    '/ip4/172.16.0.0/ipcidr/12',
    '/ip4/192.168.0.0/ipcidr/16',
  ];
  const retained = [
    '/ip4/192.0.0.0/ipcidr/24',
    '/ip4/192.0.2.0/ipcidr/24',
    '/ip4/198.18.0.0/ipcidr/15',
    '/ip4/198.51.100.0/ipcidr/24',
    '/ip4/203.0.113.0/ipcidr/24',
    '/ip4/240.0.0.0/ipcidr/4',
    '/ip6/100::/ipcidr/64',
    '/ip6/2001:2::/ipcidr/48',
    '/ip6/2001:db8::/ipcidr/32',
    '/ip6/fc00::/ipcidr/7',
    '/ip6/fe80::/ipcidr/10',
    '/ip4/10.1.2.0/ipcidr/24',
  ];
  const existing = [...lan, ...retained];
  assert.deepEqual(storageDialFilters(existing), retained);
  assert.deepEqual(existing, [...lan, ...retained]);
  assert.deepEqual(storageDialFilters(retained), retained);
  assert.deepEqual(storageDialFilters(null), []);
});

test('writes of one file at once each land whole and leave no temporary file', async (t) => {
  const { atomic } = await import('../../../server/network/repository/shared.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-atomic-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rt2-catalog.json');
  const bodies = Array.from({ length: 20 }, (_, n) =>
    JSON.stringify({ n, pad: 'x'.repeat(50000) }),
  );
  await Promise.all(bodies.map((body) => atomic(file, body)));
  assert.ok(bodies.includes(await fs.readFile(file, 'utf8')));
  assert.deepEqual(await fs.readdir(dir), ['rt2-catalog.json']);
});

test('a pin nothing records for ten minutes is unpinned, also while transfers run', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog } = await import('../../../server/library/catalog/records.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const copy = 'b' + 'a'.repeat(24),
    old = 'b' + 'c'.repeat(24);
  db.prepare('INSERT INTO catalog_copies VALUES(?,?)').run(copy, 1);
  let pins = [copy, old];
  const removed = [];
  let collected = 0;
  const repo = {
    info: {},
    config: { id: 'cache' },
    pins: async () => pins,
    unpin: async (cid) => {
      removed.push(cid);
      pins = pins.filter((x) => x !== cid);
    },
    collectGarbage: async () => {
      collected++;
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: { db },
    library: { rows: [] },
    transfers: { jobs: new Map([['add:x', {}]]) },
  });
  await network.prune(repo);
  assert.deepEqual(removed, [], 'not at first sight');
  network.unrecorded.set(old, Date.now() - 599000);
  await network.prune(repo);
  assert.deepEqual(removed, []);
  network.unrecorded.set(old, Date.now() - 600001);
  await network.prune(repo);
  assert.deepEqual(removed, [old]);
  assert.equal(collected, 1);
  assert.equal(network.unrecorded.size, 0);
});
test('a peer file playing stops background copies; they start again when it ends', async (t) => {
  const http = await import('node:http');
  const server = http.createServer((q, s) => s.writeHead(206).end('x'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close() && server.closeAllConnections());
  const cid = 'b' + 'a'.repeat(24),
    copying = 'b' + 'c'.repeat(24);
  const repo = { url: (c) => 'http://127.0.0.1:' + server.address().port + '/media/' + c };
  const original = { cid, name: 'Far.mp4', size: 4, node: 'far', installation: 'Far' };
  const launched = [];
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    playing: new Map(),
    played: new Map(),
    removing: new Set(),
    streaming: 0,
    shaped: true,
    transfers: new Transfers(),
    cfg: () => ({ enabled: true }),
    ready: () => repo,
    playable: () => [],
    availableItems: () => [],
    library: {
      sharedLibrary: {
        files: () => [original, { ...original, installation: 'Near', copy: true }, original],
      },
    },
    launch: (lane, job) => launched.push(job),
  });
  let stopped = null;
  const copy = network.transfers
    .submit(
      'ipfs:' + copying,
      ({ signal }) =>
        new Promise((_, no) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => no(Error('killed')));
        }),
    )
    .catch((e) => (stopped = e));
  const played = await network.play(cid);
  await copy;
  assert.match(stopped.message, /Paused while a shared file plays/);
  // A pause is a cancellation, recorded as why it stopped, not as a problem.
  const [paused] = network.transfers.history;
  assert.deepEqual(
    [paused.outcome, paused.stopped, paused.error],
    ['cancelled', 'Paused while a shared file plays', undefined],
  );
  assert.equal(played.from, 'Streaming from Far, Near');
  assert.equal(network.streaming, 1);
  played.release();
  assert.equal(network.streaming, 0);
  assert.deepEqual(launched, [{ kind: 'keep', item: original }]);
});
test("background copies seed peers' original files too, never this installation's own", () => {
  const theirs = { cid: 'bt', name: 'Theirs.mp4', size: 10, node: 'far' },
    mine = { cid: 'bm', name: 'Mine.mp4', size: 10, node: 'far' };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    id: 'here',
    recentlyReclaimed: new Map(),
    availability: () => new Map(),
    localRows: () => [],
    roomFor: () => ({ free: 1e9 }),
    onlinePeers: () => [{ node: 'far', free: 0 }],
    library: {
      sharedLibrary: {
        eligible: () => [{ cid: 'bm' }],
        originals: () => [mine, theirs],
        copies: () => [],
      },
    },
  });
  assert.deepEqual(network.chooseCopy(), { kind: 'keep', item: theirs });
});

test("every online installation's diagnostics are read by the CID in its presence", async () => {
  const doc = 'b' + 'd'.repeat(24);
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    ready: () => ({
      rpc: async (action, { arg }) => {
        assert.equal(action, 'cat');
        if (arg !== doc) throw Error('not found');
        return { name: 'Far', at: 1 };
      },
    }),
    onlinePeers: () => [
      { node: 'far', name: 'Far', d: doc },
      { node: 'gone', name: 'Gone', d: 'b' + 'e'.repeat(24) },
      { node: 'old', name: 'Old' },
    ],
  });
  assert.deepEqual(await network.peerDiagnostics(), [
    { name: 'Far', at: 1 },
    { name: 'Gone', error: 'not found' },
  ]);
});
