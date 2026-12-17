// Wraps the Kubo executable and our private Go plugin. A Repository is one on-disk IPFS block store, with separate swarm, API, gateway and plugin-control ports.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
export const CID = /^b[a-z2-7]{20,120}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Keep IPFS metadata and blocks in a dedicated hidden subdirectory of each configured store.
export const repoPath = (s) => path.join(s.path, '.rovertheater2-ipfs');
// Publish snapshots via a rename so readers cannot observe a partially written JSON file.
export async function atomic(file, data) {
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}
// Run a bounded Kubo subprocess with a deadline and bounded captured output; never invoke a shell.
export function command(args, env, { timeout = 30000, limit = 4 * 1024 * 1024, input } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('ipfs', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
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
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure || Error(err.trim() || 'IPFS exited ' + code));
      else resolve(Buffer.concat(out).toString().trim());
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
export class Repository {
  // Derive all repository-specific ports from the stable slot number; only the swarm port is public.
  constructor(config, network) {
    this.config = config;
    this.network = network;
    this.dir = repoPath(config);
    this.slot = config.slot;
    this.port = 4001 + this.slot;
    this.api = 15001 + this.slot;
    this.gateway = 18081 + this.slot;
    this.control = 17777 + this.slot;
    this.proc = null;
    this.info = null;
    this.error = null;
    this.free = 0;
    this.used = 0;
    this.reservations = new Map();
    this.mountIdentity = null;
    this.lastStart = 0;
  }
  // Point Kubo at this repository and disable telemetry. Only slot zero may act as an installation relay.
  env() {
    return {
      ...process.env,
      IPFS_PATH: this.dir,
      IPFS_TELEMETRY: 'off',
      RT2_CONTROL_PORT: String(this.control),
      RT2_RELAY: this.network.relay && this.slot === 0 ? '1' : '0',
    };
  }
  // Use Kubo's local HTTP API for commands while the daemon is running.
  call(args, opts) {
    return command(['--api=/ip4/127.0.0.1/tcp/' + this.api, ...args], this.env(), opts);
  }
  // Call our custom plugin over loopback, not an externally reachable management endpoint.
  async rpc(action, params = {}, method = 'POST') {
    const u = 'http://127.0.0.1:' + this.control + '/' + action + '?' + new URLSearchParams(params);
    const r = await fetch(u, { method, signal: AbortSignal.timeout(35000) });
    const d = await r.json();
    if (!r.ok) throw Error(d.error || r.statusText);
    return d;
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
      const env = this.env(),
        offline = (...args) => command(args, env);
      if (!(await fs.stat(path.join(this.dir, 'config')).catch(() => null)))
        await offline('init', '--profile=server');
      const config = async (k, v) => offline('config', '--json', k, JSON.stringify(v));
      for (const [k, v] of Object.entries({
        Bootstrap: [],
        'Discovery.MDNS.Enabled': false,
        'AutoConf.Enabled': false,
        'AutoTLS.Enabled': false,
        'DNS.Resolvers': {},
        'Routing.DelegatedRouters': [],
        'Ipns.DelegatedPublishers': [],
        'Routing.Type': 'none',
        'Swarm.DisableNatPortMap': false,
        'Swarm.RelayService.Enabled': false,
        'Swarm.RelayClient.Enabled': true,
        'Swarm.EnableHolePunching': true,
        'Swarm.RelayClient.StaticRelays': [],
        'Addresses.API': '/ip4/127.0.0.1/tcp/' + this.api,
        'Addresses.Gateway': '/ip4/127.0.0.1/tcp/' + this.gateway,
        'Addresses.Swarm': [
          '/ip4/0.0.0.0/tcp/' + this.port,
          '/ip4/0.0.0.0/udp/' + this.port + '/quic-v1',
        ],
        'Addresses.Announce': [],
        'Datastore.StorageMax': String(this.config.maxBytes) + 'B',
      }))
        await config(k, v);
      if (this.cancelled) throw Error('Repository stopped during startup');
      const child = spawn('ipfs', ['daemon', '--migrate=true'], {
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
      child.on('close', () => {
        if (this.proc === child) {
          this.proc = null;
          this.info = null;
          this.error = this.stderr || 'IPFS stopped';
          this.reservations.clear();
        }
      });
      for (let i = 0; i < 40 && this.proc; i++) {
        try {
          this.info = await this.rpc('status', {}, 'GET');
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
  // Kubo reports its actual repository size; all admission policy is owned
  // by MediaStorage, including cache and contribution usage on this volume.
  async capacity() {
    await this.checkMount();
    if(!this.storage)throw Error('Storage manager unavailable');
    const s=await this.storage.inspectLocation(this.config);
    this.device=s.device;this.physicalFree=s.free;this.used=s.replica;this.free=s.available;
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
      this.info = await this.rpc('status', {}, 'GET');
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
    this.reservations.clear();
    this.proc?.kill('SIGTERM');
  }
  // Verify a recursive pin exists before advertising a durable copy.
  async has(cid) {
    if (!this.info || !CID.test(cid)) return false;
    try {
      await this.call(['pin', 'ls', '--type=recursive', cid]);
      return true;
    } catch {
      return false;
    }
  }
  // Add a local file as a CIDv1 UnixFS DAG and retain its blocks with a pin.
  async import(file,options={}){
    const cid=await this.addStream(options.open?await options.open():createReadStream(file,{signal:options.signal}),options);
    await options.beforePin?.();
    options.signal?.throwIfAborted();
    await this.commitPin(cid,options.publish);
    return cid;
  }
  // Publish within the pin's non-preemptible commit boundary. On failure,
  // undo only a pin created by this operation, never an existing pin.
  async commitPin(cid,publish){
    let existing=false;
    if(publish){
      try{await this.call(['pin','ls','--type=recursive',cid]);existing=true;}
      catch(e){if(!/not pinned/i.test(e.message))throw e;}
    }
    await this.call(['pin','add',cid],{timeout:3600000});
    try{publish?.(cid);}
    catch(e){
      if(!existing){
        try{await this.unpin(cid);}
        catch(rollback){throw Error(e.message+'; pin rollback failed: '+rollback.message);}
      }
      throw e;
    }
  }
  // The file receiver validates both the whole-file SHA-256 and UnixFS CID
  // before advertising/pinning; streamed transfers do not need staging files.
  async addStream(source,{size,hash,onlyHash=false,expectedCid=null,progress=()=>{},signal}={}){
    signal?.throwIfAborted();
    const child=spawn('ipfs',['--api=/ip4/127.0.0.1/tcp/'+this.api,'add','--cid-version=1','--raw-leaves=true','--chunker=size-262144','--hash=sha2-256','--pin=false','-Q',...(onlyHash?['--only-hash']:[]),'-'],{env:this.env(),stdio:['pipe','pipe','pipe']});
    let out='',err='',n=0;const digest=createHash('sha256');
    child.stdout.on('data',d=>{out=(out+d).slice(-1024);});child.stderr.on('data',d=>{err=(err+d).slice(-2000);});
    const timer=setTimeout(()=>child.kill('SIGKILL'),86400000);timer.unref();
    const done=new Promise((ok,no)=>{child.on('error',no);child.on('close',code=>code===0?ok():no(Error(err||'IPFS import failed')));});done.catch(()=>{});
    const abort=()=>child.kill('SIGKILL');
    signal?.addEventListener('abort',abort,{once:true});
    try{
      await pipeline(source,new Transform({transform(chunk,_,cb){n+=chunk.length;if(n>size)return cb(Error('Media exceeds expected size'));digest.update(chunk);progress(n);cb(null,chunk);}}),child.stdin,{signal});
      await done;const cid=out.trim();
      if(n!==size||digest.digest('hex')!==hash||!CID.test(cid)||(expectedCid&&cid!==expectedCid))throw Error('Media size, checksum or CID mismatch');
      return cid;
    }finally{signal?.removeEventListener('abort',abort);clearTimeout(timer);if(child.exitCode===null)child.kill('SIGKILL');await done.catch(()=>{});}
  }
  async retrieveFrom(item,open,progress,signal,reservation,publish){const cid=await this.addStream(await open(),{...item,expectedCid:item.cid,progress,signal});signal?.throwIfAborted();await this.commitPin(cid,publish);return item.size;}
  // Verify bytes before pinning a remote CID. Bounded logical bytes and
  // timeout are admission guards, not an OS-enforced filesystem quota.
  // Read every byte from IPFS and compare the declared size and SHA-256 before pinning. Failed downloads are not recorded as replicas.
  async retrieve(item, progress = () => {}, signal, publish) {
    signal?.throwIfAborted();
    if (!CID.test(item.cid) || !Number.isSafeInteger(item.size) || item.size <= 0)
      throw Error('Invalid media metadata');
    await this.capacity();
    signal?.throwIfAborted();
    // The shared storage manager already holds this transfer's reservation.
    const env = this.env(),
      p = spawn('ipfs', ['--api=/ip4/127.0.0.1/tcp/' + this.api, 'cat', item.cid], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const hash = createHash('sha256');
    let bytes = 0,
      err = '',
      failure = null;
    const timer = setTimeout(() => {
      failure = Error('Download timed out');
      p.kill('SIGKILL');
    }, 86400000);
    timer.unref();
    const done = new Promise((ok, no) => {
      p.on('error', no);
      p.on('close', (c) => (c === 0 ? ok() : no(failure || Error(err || 'IPFS download failed'))));
    });
    // Attach immediately so failures during streaming cannot become unhandled.
    done.catch(() => {});
    p.stderr.on('data', (d) => {
      err = (err + d).slice(-2000);
    });
    const abort=()=>{failure=signal.reason;p.kill('SIGKILL');};
    signal?.addEventListener('abort',abort,{once:true});
    try {
      for await (const chunk of p.stdout) {
        signal?.throwIfAborted();
        bytes += chunk.length;
        if (bytes > item.size) {
          failure = Error('Remote content exceeds advertised size');
          p.kill('SIGKILL');
          break;
        }
        hash.update(chunk);
        progress(bytes);
      }
      await done;
      if (bytes !== item.size || hash.digest('hex') !== item.hash)
        throw Error('Remote content size/hash mismatch');
      signal?.throwIfAborted();
      await this.commitPin(item.cid,publish);
      return bytes;
    } finally {
      signal?.removeEventListener('abort',abort);
      clearTimeout(timer);
      if (p.exitCode === null) p.kill('SIGKILL');
      await done.catch(()=>{});
    }
  }
  // Only the storage coordinator may unpin an idle, verified disposable copy.
  async unpin(cid) {
    if (!this.info || !CID.test(cid)) throw Error('Invalid replica removal');
    await this.call(['pin', 'rm', cid], { timeout: 120000 });
  }
  async cleanupUnpinned(){await this.collectGarbage();}
  async collectGarbage() {
    await this.call(['repo', 'gc', '--quiet'], { timeout: 120000, limit: 16 * 1024 * 1024 });
    await this.capacity();
  }
  // Expose a playback-only loopback gateway URL; never publish the gateway port.
  url(cid) {
    return 'http://127.0.0.1:' + this.gateway + '/ipfs/' + cid;
  }
  // Return observed repository state, not an estimate derived solely from the configuration.
  status() {
    return {
      id: this.config.id,
      path: this.config.path,
      slot: this.slot,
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
