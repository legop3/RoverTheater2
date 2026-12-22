// Play while downloading (PLAN.md 1.4 Sharing item 1a). A transfer from a peer
// writes into a partial file in the cache location, admitted like any cache
// write. A loopback URL serves ranges of it as they arrive and waits for a
// range not yet received; a read far from where the transfer is moves the
// transfer there first. Once every byte has arrived the file goes to the cache,
// which checks it and keeps it as a verified copy.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const AHEAD = 4 * 1024 * 1024;   // a read this far past the transfer moves it
const SETTLE = 1024 * 1024;      // bytes a moved transfer delivers before it moves again
const CHUNK = 1024 * 1024;

// One file filled by read(offset, signal), which gives (or promises) an async
// iterable of chunks from that offset.
export class Partial {
  constructor(file, size, read) {
    Object.assign(this, { file, size, read, have: [], cursor: 0, want: null, moved: Infinity, failed: null,
      waiters: new Set(), stop: new AbortController() });
    this.created = fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.open(file, 'w+'));
    this.created.catch(() => {});
    this.done = this.run();
    this.done.catch(() => {});
  }
  // Bytes available from pos, 0 if pos has not arrived.
  available(pos) {
    const r = this.have.find(([a, b]) => a <= pos && pos < b);
    return r ? r[1] - pos : 0;
  }
  // The first byte missing at or after from, then from the start; null when complete.
  gap(from) {
    const after = (p) => { for (const [a, b] of this.have) if (a <= p && p < b) p = b; return p; };
    const p = after(from);
    if (p < this.size) return p;
    const q = after(0);
    return q < this.size ? q : null;
  }
  add(start, end) {
    this.have.push([start, end]);
    this.have.sort((x, y) => x[0] - y[0]);
    this.have = this.have.reduce((out, r) => {
      const last = out.at(-1);
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else out.push([...r]);
      return out;
    }, []);
  }
  wake() {
    for (const w of this.waiters) w();
    this.waiters.clear();
  }
  // Move the transfer to pos, unless it moved moments ago and has not yet
  // delivered enough there: two readers far apart then take turns.
  seek(pos) {
    if (this.moved < SETTLE) return;
    this.want = pos;
    this.jump?.abort();
  }
  async run() {
    const handle = await this.created;
    try {
      for (let start = 0; start !== null; start = this.gap(this.want ?? this.cursor)) {
        this.want = null;
        this.cursor = start;
        this.jump = new AbortController();
        try {
          for await (const chunk of await this.read(start, AbortSignal.any([this.stop.signal, this.jump.signal]))) {
            await handle.write(chunk, 0, chunk.length, this.cursor);
            this.add(this.cursor, this.cursor += chunk.length);
            this.moved += chunk.length;
            this.wake();
            if (this.cursor >= this.size || this.available(this.cursor) || this.want !== null) break;
          }
        } catch (e) {
          if (!this.jump.signal.aborted || this.stop.signal.aborted) throw e;
        }
        if (this.want !== null) this.moved = 0;
      }
    } catch (e) {
      this.failed = e;
      throw e;
    } finally {
      await handle.close();
      this.wake();
    }
  }
  // Wait for more bytes, the end of the transfer, or until closed resolves.
  wait(closed) {
    return Promise.race([new Promise((r) => this.waiters.add(r)), closed]);
  }
  async serve(req, res) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), this.size - 1) : this.size - 1;
    if (start >= this.size || start > end) {
      res.writeHead(416, { 'content-range': 'bytes */' + this.size });
      return res.end();
    }
    res.writeHead(m ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': end - start + 1,
      ...(m ? { 'content-range': `bytes ${start}-${end}/${this.size}` } : {}) });
    const closed = once(res, 'close');
    let handle;
    try {
      await this.created;
      handle = await fs.open(this.file, 'r');
      for (let pos = start; pos <= end && !res.destroyed;) {
        const n = Math.min(this.available(pos), end - pos + 1, CHUNK);
        if (!n) {
          if (this.failed) throw this.failed;
          if (pos < this.cursor || pos >= this.cursor + AHEAD) this.seek(pos);
          await this.wait(closed);
          continue;
        }
        const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(n), 0, n, pos);
        if (!res.write(buffer.subarray(0, bytesRead))) await Promise.race([once(res, 'drain'), closed]);
        pos += bytesRead;
      }
      res.end();
    } catch {
      res.destroy();
    } finally {
      await handle?.close();
    }
  }
}

// Partial files by source, shared by every player reading them, served on one loopback port.
export class Progressive {
  constructor(network, shared) {
    Object.assign(this, { network, shared, files: new Map() });
  }
  async listen() {
    this.server = http.createServer((req, res) => {
      const partial = [...this.files.values()].find((x) => '/' + x.token === req.url);
      if (!partial) { res.writeHead(404); return res.end(); }
      partial.serve(req, res);
    });
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const dir = this.dir();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
  // Where partial files live: the cache location, when it is a local folder.
  dir() {
    const pressure = this.network.pressure, loc = pressure.location();
    return pressure.native(loc) ? null : path.join(loc.path, '.rovertheater2-partial');
  }
  // A URL that plays the source now, or null when it should arrive whole:
  // a verified copy is here already, or the cache is not a local folder.
  async open(source, signal) {
    if (!this.server || !this.dir()) return null;
    const byCid = source.kind === 'shared';
    if (source.cid && this.network.playable().some((x) => x.cid === source.cid)) return null;
    const key = byCid ? 'cid:' + source.cid : source.node + '/' + source.id;
    let entry = this.files.get(key);
    if (!entry || entry.stop.signal.aborted || entry.failed) {
      // The partial file sits beside the repository: it takes room, but the
      // cache stays free to write, including the verified copy of this file.
      const allocation = await this.network.pressure.allocate(source.size, { priority: 'playback', signal, mutation: false });
      const token = randomUUID(), file = path.join(this.dir(), token);
      const item = byCid ? { cid: source.cid, size: source.size } : source;
      const partial = new Partial(file, source.size,
        (offset, s) => this.shared.openSource(item, { byCid, offset, signal: s }));
      entry = Object.assign(partial, { token, readers: 0, allocation });
      this.files.set(key, entry);
      // Complete: the cache checks it and keeps it as a verified copy.
      entry.kept = entry.done.then(() => {
        const open = () => createReadStream(file);
        return byCid ? this.network.ensure(source.cid, null, () => {}, 'background', false, open)
          : this.network.ensureOriginal(source, null, () => {}, 'background', false, open);
      }).catch(() => {});
      entry.kept.then(() => this.drop(key, entry));
    }
    entry.readers++;
    let released = false;
    return { path: 'http://127.0.0.1:' + this.server.address().port + '/' + entry.token, cid: source.cid || null,
      release: () => {
        if (released) return;
        released = true;
        if (--entry.readers === 0) {
          entry.stop.abort();
          entry.idle?.();
        }
      } };
  }
  // Removed once no player reads it and the cache has it or the transfer stopped.
  async drop(key, entry) {
    if (entry.readers) await new Promise((r) => { entry.idle = r; });
    if (this.files.get(key) === entry) this.files.delete(key);
    await fs.rm(entry.file, { force: true });
    entry.allocation.release();
  }
  close() {
    for (const entry of this.files.values()) entry.stop.abort();
    this.server?.close();
  }
}
