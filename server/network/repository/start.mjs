// Starting Kubo on the repository, configured for installations, and stopping it.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HOME, LINK, command, sleep } from './shared.mjs';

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

export class RepositoryStart {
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
  stop() {
    this.cancelled = true;
    this.info = null;
    this.proc?.kill('SIGTERM');
  }
}
