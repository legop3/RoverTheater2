// Kubo with our Go plugin: one repository in the cache location.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
export const CID = /^b[a-z2-7]{20,120}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const repoPath = (s) => path.join(s.path, '.rovertheater2-ipfs');
// Kubo adds a file by reference (--nocopy) only below the folder that holds
// its repository. The image links /rt2-ipfs to /tmp/rt2-ipfs, which points at
// the repository, so that folder is / and any library path can be added.
// The cache leaves this much of its drive free for everything else.
const RESERVE = 1e9;
const HOME = '/rt2-ipfs',
  LINK = '/tmp/rt2-ipfs';
// How every installation cuts a file into blocks: the same bytes give the same CID.
export const LAYOUT = [
  '--cid-version=1',
  '--raw-leaves',
  '--chunker=size-262144',
  '--hash=sha2-256',
  '-Q',
];
// Kubo's server profile filters dials to private addresses; installations on
// a LAN dial each other at theirs, so those ranges are allowed again.
const lanDialFilters = new Set([
  '/ip4/10.0.0.0/ipcidr/8',
  '/ip4/100.64.0.0/ipcidr/10',
  '/ip4/169.254.0.0/ipcidr/16',
  '/ip4/172.16.0.0/ipcidr/12',
  '/ip4/192.168.0.0/ipcidr/16',
]);
export function storageDialFilters(filters) {
  return (filters || []).filter((filter) => !lanDialFilters.has(filter));
}
// Write a file whole: a temporary file of its own, renamed into place.
let writes = 0;
export async function atomic(file, data) {
  const tmp = file + '.' + process.pid + '-' + ++writes + '.tmp';
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}
// Run a Kubo command with a deadline.
export function command(
  args,
  env,
  { timeout = 30000, limit = 4 * 1024 * 1024, input, signal, stderr = () => {} } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const p = spawn('ipfs', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const abort = () => {
      failure = signal.reason;
      p.kill('SIGKILL');
    };
    signal?.addEventListener('abort', abort, { once: true });
    let size = 0,
      err = '',
      out = [],
      failure = null;
    const timer = setTimeout(() => {
      failure = Error('IPFS command timed out');
      p.kill('SIGKILL');
    }, timeout);
    timer.unref();
    p.stdout.on('data', (v) => {
      size += v.length;
      if (size > limit) {
        failure = Error('IPFS response too large');
        p.kill('SIGKILL');
      } else out.push(v);
    });
    p.stderr.on('data', (v) => {
      err = (err + v).slice(-4000);
      stderr(String(v));
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure || code !== 0) reject(failure || Error(err.trim() || 'IPFS exited ' + code));
      else resolve(Buffer.concat(out).toString().trim());
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
export class Repository {
  constructor(config) {
    this.config = config;
    this.dir = repoPath(config);
    this.port = 4001;
    this.api = 15001;
    this.control = 17777;
    this.proc = null;
    this.info = null;
    this.error = null;
    this.free = 0;
    this.used = 0;
    this.lastStart = 0;
    this.home = this.dir;
    this.linked = true;
  }
  // Point Kubo at this repository and disable telemetry.
  env() {
    return {
      ...process.env,
      IPFS_PATH: this.home,
      IPFS_TELEMETRY: 'off',
      RT2_CONTROL_PORT: String(this.control),
    };
  }
  // Use Kubo's local HTTP API for commands while the daemon is running.
  call(args, opts) {
    return command(['--api=/ip4/127.0.0.1/tcp/' + this.api, ...args], this.env(), opts);
  }
  // Kubo's own HTTP API, on loopback only.
  async rpc(action, params = {}) {
    const r = await fetch(
      'http://127.0.0.1:' + this.api + '/api/v0/' + action + '?' + new URLSearchParams(params),
      { method: 'POST', signal: AbortSignal.timeout(35000) },
    );
    const d = await r.json();
    if (!r.ok) throw Error(d.error || d.Message || r.statusText);
    return d;
  }
  // This node's peer ID, the installations it is connected to,
  // and the installations that hold a relay slot for it.
  async peers() {
    const [{ ID }, { Peers }, relays] = await Promise.all([
      this.rpc('id'),
      this.rpc('swarm/peers'),
      fetch('http://127.0.0.1:' + this.control + '/relays', { signal: AbortSignal.timeout(5000) })
        .then((r) => r.json())
        .catch(() => []),
    ]);
    return {
      id: ID,
      connections: (Peers || []).map((p) => ({ Peer: p.Peer, Remote: p.Addr })),
      relays,
    };
  }
  // The plugin's recent reads of media by mpv (native/kubo-plugin.go).
  async reads() {
    const r = await fetch('http://127.0.0.1:' + this.control + '/reads', {
      signal: AbortSignal.timeout(5000),
    });
    return r.json();
  }
  dial(address) {
    return this.rpc('swarm/connect', { arg: address, timeout: '12s' });
  }
  // A cache location other than the default must be mounted, or Kubo would
  // fill the container's own disk when the share is gone.
  async checkMount() {
    const st = await fs.stat(this.config.path);
    if (!st.isDirectory()) throw Error('Storage path is not a directory');
    if (this.config.path !== '/data/storage') {
      const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
      const mapped = mounts
        .split('\n')
        .some((l) => l.split(' ')[4]?.replace(/\\040/g, ' ') === this.config.path);
      if (!mapped) throw Error('The cache location is not mounted');
    }
  }
  // Configure Kubo without public bootstrap or routing, start it and wait for the plugin.
  async start() {
    if (this.proc) return;
    if (Date.now() - this.lastStart < 10000) return;
    this.lastStart = Date.now();
    this.cancelled = false;
    try {
      if (this.config.path === '/data/storage')
        await fs.mkdir(this.config.path, { recursive: true });
      await this.checkMount();
      await fs.mkdir(this.dir, { recursive: true });
      // Outside the image, or for a second repository in a test, Kubo runs
      // from the repository itself and adds files only below its folder.
      this.home = this.dir;
      if (this.linked && (await fs.lstat(HOME).catch(() => null))?.isSymbolicLink()) {
        await fs.rm(LINK + '.new', { force: true });
        await fs.symlink(this.dir, LINK + '.new');
        await fs.rename(LINK + '.new', LINK);
        this.home = HOME;
      }
      const env = this.env(),
        offline = (...args) => command(args, env);
      if (!(await fs.stat(path.join(this.dir, 'config')).catch(() => null)))
        await offline('init', '--profile=server');
      const config = async (k, v) => offline('config', '--json', k, JSON.stringify(v));
      // Reconcile the persisted server-profile filters on every start, not
      // only on init. Upgrades must preserve repo identity, pins and data.
      const saved = JSON.parse(await fs.readFile(path.join(this.dir, 'config'), 'utf8'));
      for (const [k, v] of Object.entries({
        'Swarm.AddrFilters': storageDialFilters(saved.Swarm?.AddrFilters),
        Bootstrap: [],
        'Discovery.MDNS.Enabled': false,
        'AutoConf.Enabled': false,
        'AutoTLS.Enabled': false,
        'DNS.Resolvers': {},
        'Routing.DelegatedRouters': [],
        'Ipns.DelegatedPublishers': [],
        'Routing.Type': 'none',
        // Library files are added by reference, never copied into the cache.
        'Experimental.FilestoreEnabled': true,
        // Peers fetch blocks over Bitswap.
        'Bitswap.ServerEnabled': true,
        // One block in flight to each peer: on a slow uplink a peer's next
        // request is then sent after one block, not after a megabyte.
        'Internal.Bitswap.MaxOutstandingBytesPerPeer': 262144,
        // An installation that cannot be reached is reached through one it
        // is connected to (the plugin relays without Kubo's limits), and hole
        // punching then tries a direct connection. No UPnP or AutoNAT.
        'Swarm.DisableNatPortMap': true,
        'Swarm.RelayService.Enabled': false,
        'Swarm.RelayClient.Enabled': true,
        'Swarm.EnableHolePunching': true,
        'Swarm.Transports.Network.Relay': true,
        'AutoNAT.ServiceMode': 'disabled',
        'Addresses.API': '/ip4/127.0.0.1/tcp/' + this.api,
        // Playback reads through the plugin (url below), not Kubo's gateway.
        'Addresses.Gateway': [],
        'Addresses.Swarm': [
          '/ip4/0.0.0.0/tcp/' + this.port,
          '/ip4/0.0.0.0/udp/' + this.port + '/quic-v1',
        ],
        'Addresses.Announce': [],
        'Datastore.StorageMax': String(this.config.maxBytes) + 'B',
      }))
        await config(k, v);
      if (this.cancelled) throw Error('Repository stopped during startup');
      // Kubo collects blocks no pin holds once the repository nears StorageMax.
      const child = spawn('ipfs', ['daemon', '--migrate=true', '--enable-gc'], {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      this.proc = child;
      child.stderr.on('data', (d) => {
        this.stderr = ((this.stderr || '') + d).slice(-2000);
      });
      child.on('error', (e) => {
        this.error = e.message;
      });
      child.on('close', (code, signal) => {
        if (this.proc === child) {
          this.proc = null;
          this.info = null;
          this.error =
            'IPFS stopped (' +
            (signal || 'exit code ' + code) +
            ')' +
            (this.stderr ? ': ' + this.stderr.trim().slice(-500) : '');
        }
      });
      for (let i = 0; i < 40 && this.proc; i++) {
        try {
          this.info = await this.peers();
          this.error = null;
          await this.capacity();
          return;
        } catch {
          await sleep(500);
        }
      }
      throw Error('Kubo did not become ready');
    } catch (e) {
      this.error = e.message;
      this.stop();
    }
  }
  // The cache as Kubo counts it: the repository's size against the
  // allocation (StorageMax), and the drive's free space less its reserve.
  async capacity() {
    await this.checkMount();
    const [{ RepoSize }, d, st] = await Promise.all([
      this.call(['repo', 'stat', '--size-only', '--enc=json']).then(JSON.parse),
      fs.statfs(this.dir),
      fs.stat(this.dir),
    ]);
    this.used = RepoSize;
    this.device = st.dev;
    this.physicalFree = d.bavail * d.bsize;
    this.free = Math.max(0, Math.min(this.config.maxBytes - RepoSize, this.physicalFree - RESERVE));
    return this.free;
  }
  // Refresh status and size; a stopped repository starts again.
  async refresh() {
    if (!this.proc) {
      await this.start();
      return;
    }
    try {
      await this.capacity();
      this.info = await this.peers();
      this.error = null;
    } catch (e) {
      this.error = e.message;
      this.stop();
    }
  }
  stop() {
    this.cancelled = true;
    this.info = null;
    this.proc?.kill('SIGTERM');
  }
  // Whether a CID is pinned here.
  async has(cid, strict = false) {
    if (!this.info || !CID.test(cid)) {
      if (strict) throw Error('Repository unavailable');
      return false;
    }
    try {
      await this.call(['pin', 'ls', '--type=recursive', cid]);
      return true;
    } catch (e) {
      if (strict && !/not pinned/i.test(e.message)) throw e;
      return false;
    }
  }
  // Add a library file by reference and pin it: Kubo reads it once and keeps
  // where each block is, never a copy. Its CID is the file's identity.
  // Kubo records a block once: adding the same bytes again (a file that moved,
  // or a library attached again under a new mount) keeps the old path, and the
  // file can no longer be sent. Such a file is forgotten and added again.
  async addFile(file, signal) {
    const add = async () => {
      const cid = await this.call(['add', '--nocopy', ...LAYOUT, file], {
        timeout: 86400000,
        signal,
      });
      if (!CID.test(cid)) throw Error('IPFS add failed');
      return cid;
    };
    const cid = await add();
    if (!(await this.stale(cid))) return cid;
    await this.forget(cid);
    await add();
    if (await this.stale(cid)) throw Error('Kubo still reads this file from another path');
    return cid;
  }
  // Whether Kubo reads a library file's first block from a file that is gone.
  async stale(cid) {
    let c = cid;
    while (!c.startsWith('bafkrei')) {
      const links = (await this.rpc('dag/get', { arg: c })).Links;
      if (!links?.length) return false;
      c = links[0].Hash['/'];
    }
    const { FilePath } = await this.rpc('filestore/ls', { arg: c });
    return (
      !!FilePath &&
      !(await fs.stat(path.resolve(path.dirname(this.home), FilePath)).catch(() => null))
    );
  }
  // Unpin a file and drop its recorded blocks.
  async forget(cid) {
    const leaves = [];
    for (const todo = [cid]; todo.length;) {
      const c = todo.pop();
      if (c.startsWith('bafkrei')) leaves.push(c);
      else
        todo.push(...((await this.rpc('dag/get', { arg: c })).Links || []).map((l) => l.Hash['/']));
    }
    await this.call(['pin', 'rm', cid]).catch(() => {});
    for (let i = 0; i < leaves.length; i += 200)
      await this.call(['block', 'rm', '--force', ...leaves.slice(i, i + 200)]);
  }
  // The CID a file would have, without adding it; works with the daemon
  // stopped too.
  identify(file, signal) {
    // Without the daemon each command takes the repository's lock, so
    // callers take turns.
    const run = async () => {
      signal?.throwIfAborted();
      const env = { ...process.env, IPFS_PATH: this.dir, IPFS_TELEMETRY: 'off' };
      await fs.mkdir(this.dir, { recursive: true });
      if (!(await fs.stat(path.join(this.dir, 'config')).catch(() => null)))
        await command(['init', '--profile=server'], env);
      const cid = await command(['add', '--only-hash', ...LAYOUT, file], env, {
        timeout: 86400000,
        signal,
      });
      if (!CID.test(cid)) throw Error('IPFS hashing failed');
      return cid;
    };
    const turn = (this.hashing ?? Promise.resolve()).then(run, run);
    this.hashing = turn.catch(() => {});
    return turn;
  }
  // Fetch every block of a CID from connected peers and pin it: a cache copy.
  // progress(blocks) counts blocks fetched or found. Content of a library
  // file that is gone is still recorded at its old path: it is forgotten
  // and fetched from peers.
  async keep(cid, { signal, progress = () => {} } = {}) {
    if (!this.info || !CID.test(cid)) throw Error('Repository unavailable');
    const pin = () =>
      this.call(['pin', 'add', '--progress', cid], {
        timeout: 86400000,
        signal,
        stderr: (text) => {
          const n = [...text.matchAll(/Fetched\/Processed (\d+) nodes/g)].at(-1);
          if (n) progress(Number(n[1]));
        },
      });
    try {
      await pin();
    } catch (e) {
      if (!/open .*no such file or directory/.test(e.message)) throw e;
      await this.forget(cid);
      await pin();
    }
  }
  // Pins held here: library files, cache copies, and any left by an interrupted add.
  async pins() {
    return (await this.call(['pin', 'ls', '--type=recursive', '-q'], { limit: 64 * 1024 * 1024 }))
      .split('\n')
      .filter((x) => CID.test(x));
  }
  async unpin(cid) {
    if (!this.info) throw Error('Repository unavailable');
    await this.call(['pin', 'rm', cid], { timeout: 120000 });
  }
  async collectGarbage() {
    // Deleting tens of gigabytes of blocks can take minutes.
    await this.call(['repo', 'gc', '--quiet'], { timeout: 1800000, limit: 16 * 1024 * 1024 });
    await this.capacity();
  }
  // A file by CID for mpv, from the plugin on loopback: blocks here, or
  // fetched from connected installations in order as it is read.
  url(cid) {
    return 'http://127.0.0.1:' + this.control + '/media/' + cid;
  }
  status() {
    return {
      id: this.config.id,
      path: this.config.path,
      peer: this.info?.id || null,
      online: !!this.info,
      free: this.free,
      used: this.used,
      maxBytes: this.config.maxBytes,
      connections: this.info?.connections || [],
      error: this.error,
    };
  }
}
