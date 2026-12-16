// Native SMB support and the temporary playback cache shared by NAS originals and remote originals. Source files are never modified; rclone reads them into a local cache before playback.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateRemote, remoteIdentity, remoteName, runRemote } from './remote-storage.mjs';
const exec = promisify(execFile),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN_FREE_BYTES = 1e9;
const formatBytes = (n) => (n / 1e9).toFixed(2) + ' GB';
const extensions = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
// Reject traversal and malformed share-relative paths before passing them to rclone.
export function relativePath(s) {
  if (typeof s !== 'string' || s.length > 2000 || /[\\\x00-\x1f\x7f]/.test(s))
    throw Error('Invalid share path');
  const a = s.split('/').filter(Boolean);
  if (a.some((x) => x === '.' || x === '..')) throw Error('Invalid share path');
  return a.join('/');
}
// Normalize and validate the connection parameters; credentials are stored privately and passed separately.
export function validateShare(x) {
  const host = String(x.host || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host))
    throw Error('Enter a NAS hostname or IPv4 address');
  const text = (v, max) => {
    if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
      throw Error('Invalid SMB credential');
    return v;
  };
  const share = relativePath(x.share || '');
  if (share.includes('/')) throw Error('Select one SMB share');
  return {
    host,
    share,
    folder: relativePath(x.folder || ''),
    user: text(x.user ?? '', 200),
    domain: text(x.domain ?? '', 200),
    password: text(x.password ?? '', 1000),
  };
}
export class Nas {
  // Maintain one download queue and track in-use paths that must not be evicted.
  constructor(
    store,
    dir,
    { runner = exec, discoveryFile = '/run/rt-discovery/servers.json', statfs = fs.statfs } = {},
  ) {
    Object.assign(this, {
      store,
      dir: path.join(dir, 'nas-cache'),
      runner,
      discoveryFile,
      statfs,
      jobs: new Map(),
      active: null,
      protected: new Set(),
      leases: new Set(),
      recent: new Map(),
      error: null,
      usage: null,
      measuring: false,
    });
  }
  // Read the LAN discovery sidecar's recent results rather than scanning the entire subnet.
  async discover() {
    try {
      const d = JSON.parse(await fs.readFile(this.discoveryFile, 'utf8'));
      if (Date.now() - d.updated > 120000)
        throw Error('LAN discovery service has not updated recently');
      return d;
    } catch (e) {
      return { servers: [], error: e.message };
    }
  }
  // Run rclone with an in-memory SMB configuration and bounded execution/output. Redact credentials from errors.
  async smb(input, args, { timeout = 30000 } = {}) {
    const s = validateShare(input);
    // rclone obscure uses stdin, not argv. Credentials are never in media URLs.
    let pass = '';
    if (s.password) {
      const { spawn } = await import('node:child_process');
      pass = await new Promise((ok, no) => {
        const p = spawn('rclone', ['obscure', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('error', no);
        p.on('close', (c) =>
          c === 0 ? ok(out.trim()) : no(Error('Unable to encode SMB credential')),
        );
        p.stdin.on('error', () => {});
        p.stdin.end(s.password + '\n');
      });
    }
    const env = {
      ...process.env,
      RCLONE_CONFIG_RT2_TYPE: 'smb',
      RCLONE_CONFIG_RT2_HOST: s.host,
      RCLONE_CONFIG_RT2_USER: s.user || 'guest',
      RCLONE_CONFIG_RT2_DOMAIN: s.domain || 'WORKGROUP',
      RCLONE_CONFIG_RT2_PASS: pass,
    };
    try {
      return (
        await this.runner(
          'rclone',
          [
            '--config',
            '/dev/null',
            '--contimeout',
            '8s',
            '--timeout',
            '30s',
            '--retries',
            '1',
            '--low-level-retries',
            '2',
            ...args,
          ],
          { env, timeout, maxBuffer: 32 * 1024 * 1024 },
        )
      ).stdout;
    } catch (e) {
      throw Error(
        String(e.stderr || e.message)
          .slice(-1500)
          .replaceAll(s.password || '\x00', '[redacted]')
          .replaceAll(pass || '\x00', '[redacted]'),
      );
    }
  }
  // Build rclone's share-relative name from validated components.
  remote(s, rel = '') {
    return 'rt2:' + [s.share, s.folder, relativePath(rel)].filter(Boolean).join('/');
  }
  // Return directories only for the interactive storage picker.
  async browse(input) {
    const native = input.protocol && input.protocol !== 'smb';
    const s = native ? validateRemote(input) : validateShare(input);
    const rows = JSON.parse(native
      ? await runRemote(s, ['lsjson', '--dirs-only', remoteName(s)], this.runner)
      : await this.smb(s, ['lsjson', '--dirs-only', this.remote(s)]));
    if (!Array.isArray(rows)) throw Error('Invalid storage listing');
    return rows
      .filter((x) => x.IsDir && typeof x.Name === 'string')
      .map((x) => ({ name: x.Name }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 2000);
  }
  // Index supported nonempty media, recording size, modification time and a versioned source path.
  async scan(root) {
    const native = root.type === 'remote';
    const s = native ? validateRemote(root.remote) : validateShare(root.smb);
    const target = native ? remoteName(s) : this.remote(s);
    const run = (args, options) => native ? runRemote(s, args, this.runner, options) : this.smb(s, args, options);
    const files = JSON.parse(await run(['lsjson', '--recursive', '--files-only', target], { timeout: 180000 }));
    if (!Array.isArray(files)) throw Error('Invalid storage listing');
    const rows = [];
    for (const x of files) {
      if (
        x.IsDir ||
        !Number.isSafeInteger(x.Size) ||
        x.Size <= 0 ||
        typeof x.Path !== 'string' ||
        !extensions.has(path.extname(x.Path).slice(1).toLowerCase())
      )
        continue;
      const rel = relativePath(x.Path),
        source = native ? remoteIdentity(s) : createHash('sha256')
          .update(JSON.stringify([s.host, s.share, s.folder, s.user, s.domain]))
          .digest('hex')
          .slice(0, 16);
      if (rel)
        rows.push({
          relative: rel,
          path: 'nas:' + root.id + '/' + source + '/' + rel,
          size: x.Size,
          mtime: Date.parse(x.ModTime) || 0,
        });
    }
    let capacity = null,
      free = null;
    try {
      const d = JSON.parse(
        await run(['about', '--json', target], { timeout: 10000 }),
      );
      capacity = d.total ?? null;
      free = d.free ?? null;
    } catch {}
    return { rows, capacity, free };
  }
  // Use source identity, size and modification time so changed originals cannot reuse stale cache entries.
  cacheKey(item) {
    return (
      createHash('sha256')
        .update(item.path + '\0' + item.size + '\0' + item.mtime)
        .digest('hex') + path.extname(item.relative).toLowerCase()
    );
  }
  // Remove interrupted partial downloads at startup; completed cached files remain reusable.
  async init() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const x of await fs.readdir(this.dir))
      if (x.endsWith('.part')) await fs.unlink(path.join(this.dir, x)).catch(() => {});
  }
  // Verify the configured SMB source still matches the indexed row and deduplicate concurrent requests.
  async ensure(item, signal) {
    signal?.throwIfAborted();
    const root = this.store
      .config()
      .roots.find((r) => r.id === item.root_id && r.enabled && ['smb', 'remote'].includes(r.type));
    if (!root) throw Error('Network media source disabled');
    const key = this.cacheKey(item),
      dest = path.join(this.dir, key);
    const source = root.type === 'remote' ? remoteIdentity(root.remote) : createHash('sha256')
      .update(
        JSON.stringify([
          root.smb.host,
          root.smb.share,
          root.smb.folder,
          root.smb.user,
          root.smb.domain,
        ]),
      )
      .digest('hex')
      .slice(0, 16);
    if (!item.path.startsWith('nas:' + root.id + '/' + source + '/'))
      throw Error('Network media source changed; rescan library');
    if (!this.jobs.has(key)) {
      const job = this.download(root, item, this.storage ? null : dest).finally(() => this.jobs.delete(key));
      job.catch(() => {});
      this.jobs.set(key, job);
    }
    const job = this.jobs.get(key);
    while (this.jobs.get(key) === job) {
      signal?.throwIfAborted();
      await sleep(250);
    }
    const result = await job;
    signal?.throwIfAborted();
    return result;
  }
  // Use the same cache admission and download machinery for a remote original supplied by the peer transport.
  async ensureRemote(item, fetcher, signal) {
    signal?.throwIfAborted();
    const key = this.cacheKey(item),
      dest = path.join(this.dir, key);
    if (!this.jobs.has(key)) {
      const job = this.download(null, item, this.storage ? null : dest, fetcher).finally(() => this.jobs.delete(key));
      job.catch(() => {});
      this.jobs.set(key, job);
    }
    const job = this.jobs.get(key);
    while (this.jobs.get(key) === job) {
      signal?.throwIfAborted();
      await sleep(250);
    }
    const result = await job;
    signal?.throwIfAborted();
    return result;
  }
  // Serialize writes, check both cache budget and real free space, evict unused LRU entries, and atomically publish a complete file.
  async download(root, item, dest, fetcher) {
    while (this.active) await sleep(250);
    this.active = { path: dest, name: item.relative, size: item.size, started: Date.now() };
    let tmp, release;
    try {
      if (this.storage && !dest) {
        const key = this.cacheKey(item);
        for (const loc of this.storage.locations().filter((l) => l.enabled)) {
          try {
            const p = await this.storage.check(loc);
            const hit = path.join(p.cache, key);
            if ((await fs.stat(hit)).size === item.size) {
              await fs.utimes(hit, new Date(), new Date());
              this.recent.set(hit, Date.now() + 5000);
              this.error = null;
              return hit;
            }
          } catch {}
        }
        const allocation = await this.storage.allocate('cache', item.size);
        release = allocation.release;
        dest = path.join(allocation.dir, key);
        this.active.path = dest;
      }
      tmp = dest + '.part';
      // A completed file with the expected size is a cache hit; touch it to update LRU ordering.
      const existing = await fs.stat(dest).catch(() => null);
      if (existing?.size === item.size) {
        await fs.utimes(dest, new Date(), new Date()).catch(() => {});
        this.recent.set(dest, Date.now() + 5000);
        this.error = null;
        return dest;
      }
      if (!this.storage) {
      const limit = this.store.config().storage?.[0]?.maxBytes ?? 45e9;
      if (item.size > limit)
        throw Error(
          'File exceeds playback cache budget: ' +
            formatBytes(item.size) +
            ' requested, ' +
            formatBytes(limit) +
            ' configured',
        );
      const files = await this.cacheFiles();
      let used = files.reduce((n, x) => n + x.size, 0);
      const diskFree = async () => {
        if (this.pressure) return this.pressure.free(this.dir);
        const d = await this.statfs(this.dir);
        return d.bavail * d.bsize;
      };
      let free = await diskFree();
      // A cache budget is a ceiling, not reserved disk space. Other applications
      // and the replica repository may occupy the same filesystem. Reclaim LRU
      // files until BOTH the configured budget and real free-space reserve fit.
      for (const f of files.sort((a, b) => a.mtime - b.mtime)) {
        if (used + item.size <= limit && free >= item.size + MIN_FREE_BYTES) break;
        if (this.isProtected(f.p)) continue;
        await fs.unlink(f.p);
        used -= f.size;
        // Re-read filesystem availability rather than assuming unlink reclaimed
        // logical file bytes (open files, sparse files and copy-on-write differ).
        free = await diskFree();
      }
      free = await diskFree();
      if (used + item.size > limit)
        throw Error(
          'Playback cache budget exhausted: ' +
            formatBytes(used) +
            ' retained, ' +
            formatBytes(item.size) +
            ' needed, ' +
            formatBytes(limit) +
            ' configured; active or leased media cannot be removed',
        );
      if (free < item.size + MIN_FREE_BYTES && this.reclaim) {
        await this.reclaim(this.dir, item.size + MIN_FREE_BYTES);
        free = await diskFree();
      }
      if (free < item.size + MIN_FREE_BYTES)
        throw Error(
          'Playback cache disk space insufficient: ' +
            formatBytes(free) +
            ' free, ' +
            formatBytes(item.size + MIN_FREE_BYTES) +
            ' needed including 1 GB reserve; unused cache exhausted. Free disk space or move storage.',
        );
      }
      // Either the original-peer transport or rclone writes the temporary file; neither writes directly to the final name.
      if (fetcher) await fetcher(tmp);
      else {
        const native = root.type === 'remote';
        const s = native ? validateRemote(root.remote) : validateShare(root.smb);
        const run = (args, options) => native ? runRemote(s, args, this.runner, options) : this.smb(s, args, options);
        await run(
          [
            'copyto',
            native ? remoteName(s, item.relative) : this.remote(s, item.relative),
            tmp,
            '--max-transfer',
            String(item.size + 1),
            '--cutoff-mode',
            'hard',
          ],
          { timeout: 86400000 },
        );
      }
      if ((await fs.stat(tmp)).size !== item.size)
        throw Error('Network media file changed during download; rescan library');
      await fs.rename(tmp, dest);
      this.recent.set(dest, Date.now() + 5000);
      this.error = null;
      return dest;
    } catch (e) {
      this.error = e.message;
      throw e;
    } finally {
      if (tmp) await fs.unlink(tmp).catch(() => {});
      release?.();
      this.active = null;
    }
  }
  isProtected(file) {
    const now = Date.now();
    for (const [p, until] of this.recent) if (until <= now) this.recent.delete(p);
    return this.protected.has(file) || this.leases.has(file) || this.recent.has(file) ||
      this.jobs.has(path.basename(file)) || this.liveProtection?.().has(file);
  }
  // Enumerate only cache entries owned by this subsystem. Never remove originals.
  async evict(loc, required) {
    if (!this.storage) return;
    const p = await this.storage.check(loc);
    const files = await this.cacheFiles(p.cache);
    for (const f of files.sort((a,b) => a.mtime - b.mtime)) {
      if ((await this.storage.inspectLocation(loc)).headroom >= required) break;
      if (this.isProtected(f.p)) continue;
      await fs.unlink(f.p).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
  }
  async cacheFiles(dir = this.dir) {
    const files = [];
    const names = await fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.[a-z0-9]+$/.test(name)) continue;
      const p = path.join(dir, name);
      const s = await fs.stat(p).catch(() => null);
      if (s?.isFile()) files.push({ p, size: s.size, mtime: s.mtimeMs });
    }
    return files;
  }
  // Periodically sample physical space and logical cache usage without making
  // every operator status poll walk the cache. Do not overlap samples.
  async refreshUsage() {
    if (this.measuring) return;
    this.measuring = true;
    try {
      const [d, files] = await Promise.all([this.statfs(this.dir), this.cacheFiles()]);
      this.usage = {
        path: this.dir,
        capacity: Number.isFinite(d.blocks) ? d.blocks * d.bsize : null,
        free: d.bavail * d.bsize,
        used: files.reduce((n, f) => n + f.size, 0),
        reclaimable: files.filter((f) => !this.isProtected(f.p))
          .reduce((n, f) => n + f.size, 0),
        reserve: MIN_FREE_BYTES,
        measuredAt: Date.now(),
      };
    } catch (e) {
      this.usage = { path: this.dir, error: e.message, reserve: MIN_FREE_BYTES };
    } finally {
      this.measuring = false;
    }
  }
  // Report active transfer, number of shared download jobs and the last cache error.
  status() {
    return {
      active: this.active
        ? { name: this.active.name, size: this.active.size, started: this.active.started }
        : null,
      pending: this.jobs.size,
      budget: null,
      usage: this.usage,
      error: this.error,
    };
  }
}
