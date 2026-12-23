// Wraps the Kubo executable and our private Go plugin. A Repository is one on-disk IPFS block store, with separate swarm, API and plugin-control ports.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
export const CID = /^b[a-z2-7]{20,120}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Keep IPFS metadata and blocks in a dedicated hidden subdirectory of each configured store.
export const repoPath = (s) => path.join(s.path, '.rovertheater2-ipfs');
// Kubo adds a file by reference (--nocopy) only below the folder that holds
// its repository. The image links /rt2-ipfs to /tmp/rt2-ipfs, which points at
// the repository, so that folder is / and any library path can be added.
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
// Kubo's server profile installs both dial filters and announcement filters.
// Permit the IPv4 ranges supported by our host-local discovery helper, while
// retaining all other dial filters and the separate NoAnnounce policy.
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
// Publish snapshots via a rename so readers cannot observe a partially written JSON file.
// Each write has its own temporary name: two writes of one file at once
// must not rename each other's.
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
// Run a bounded Kubo subprocess with a deadline and bounded captured output; never invoke a shell.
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
  // One repository per installation; only the swarm port is public.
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
    this.mountIdentity = null;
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
  // Kubo's own HTTP API, or with plugin set our plugin's, both on loopback only.
  async rpc(action, params = {}, plugin = false) {
    const u = plugin
      ? 'http://127.0.0.1:' + this.control + '/' + action
      : 'http://127.0.0.1:' + this.api + '/api/v0/' + action;
    const r = await fetch(u + '?' + new URLSearchParams(params), {
      method: plugin ? 'GET' : 'POST',
      signal: AbortSignal.timeout(35000),
    });
    const d = await r.json();
    if (!r.ok) throw Error(d.error || d.Message || r.statusText);
    return d;
  }
  // This node's peer ID and the installations it is connected to.
  async peers() {
    const [{ ID }, { Peers }] = await Promise.all([this.rpc('id'), this.rpc('swarm/peers')]);
    return { id: ID, connections: (Peers || []).map((p) => ({ Peer: p.Peer, Remote: p.Addr })) };
  }
  dial(address) {
    return this.rpc('swarm/connect', { arg: address, timeout: '12s' });
  }
  // Reject missing or replaced custom mounts to avoid accidentally filling the container's root filesystem.
  async checkMount() {
    // Require a real separate mount for custom paths, preventing fallback
    // writes to the container filesystem when a configured share disappears.
    const st = await fs.stat(this.config.path);
    if (!st.isDirectory()) throw Error('Storage path is not a directory');
    if (this.config.path !== '/data/storage') {
      const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
      const mapped = mounts
        .split('\n')
        .some((l) => l.split(' ')[4]?.replace(/\\040/g, ' ') === this.config.path);
      if (!mapped) throw Error('Replica location must be an explicitly mounted directory');
    }
    const identity = st.dev + ':' + st.ino;
    if (this.mountIdentity && this.mountIdentity !== identity)
      throw Error('Storage mount identity changed; re-enable location after checking it');
    this.mountIdentity = identity;
  }
  // Initialize and configure Kubo, explicitly disable public bootstrap/routing, and wait for the custom plugin to become ready.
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
        // Peers fetch blocks over Bitswap, only installations in MRR
        // presence (the plugin drops every other connection).
        'Bitswap.ServerEnabled': true,
        // No NAT traversal (PLAN.md 1.4 Sharing item 4): no UPnP, relay,
        // hole punching or AutoNAT.
        'Swarm.DisableNatPortMap': true,
        'Swarm.RelayService.Enabled': false,
        'Swarm.RelayClient.Enabled': false,
        'Swarm.EnableHolePunching': false,
        'Swarm.Transports.Network.Relay': false,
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
    this.free = Math.max(
      0,
      Math.min(this.config.maxBytes - RepoSize, this.physicalFree - this.config.minFreeBytes),
    );
    return this.free;
  }
  // Keep status/capacity current; restart a failed repository on the next refresh.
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
  // Mark the repository unavailable immediately and request graceful daemon shutdown.
  stop() {
    this.cancelled = true;
    this.info = null;
    this.proc?.kill('SIGTERM');
  }
  // Verify a recursive pin exists before advertising a durable copy.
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
  async addFile(file, signal) {
    const cid = await this.call(['add', '--nocopy', ...LAYOUT, file], {
      timeout: 86400000,
      signal,
    });
    if (!CID.test(cid)) throw Error('IPFS add failed');
    return cid;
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
  // progress(blocks) counts blocks fetched or found.
  async keep(cid, { signal, progress = () => {} } = {}) {
    if (!this.info || !CID.test(cid)) throw Error('Repository unavailable');
    await this.call(['pin', 'add', '--progress', cid], {
      timeout: 86400000,
      signal,
      stderr: (text) => {
        const n = [...text.matchAll(/Fetched\/Processed (\d+) nodes/g)].at(-1);
        if (n) progress(Number(n[1]));
      },
    });
  }
  // Pins held here: library files, cache copies, and any left by an interrupted add.
  async pins() {
    return (await this.call(['pin', 'ls', '--type=recursive', '-q'], { limit: 64 * 1024 * 1024 }))
      .split('\n')
      .filter((x) => CID.test(x));
  }
  // Only the storage coordinator may unpin an idle, verified disposable copy.
  async unpin(cid) {
    if (!this.info || !CID.test(cid)) throw Error('Invalid replica removal');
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
  // Return observed repository state, not an estimate derived solely from the configuration.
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
