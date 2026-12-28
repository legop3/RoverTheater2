// Kubo with our Go plugin: one repository in the cache location.

import fs from 'node:fs/promises';
import { repoPath, command, RESERVE } from './shared.mjs';
import { mix } from '../../app/mix.mjs';
import { RepositoryStart } from './start.mjs';
import { RepositoryContent } from './content.mjs';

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
  // The plugin's recent reads of media by mpv (native/kubo-plugin/rt2_reads.go).
  async reads() {
    const r = await fetch('http://127.0.0.1:' + this.control + '/reads', {
      signal: AbortSignal.timeout(5000),
    });
    return r.json();
  }
  dial(address) {
    return this.rpc('swarm/connect', { arg: address, timeout: '12s' });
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
mix(Repository, RepositoryStart, RepositoryContent);
