// A recording of every installation's diagnostics, for finding what to
// improve over weeks (Settings: record every installation's diagnostics).
// Once a minute each installation's document becomes one line: the fields
// that changed since its last line that day, and its plays and reads that
// are new or changed. An installation that goes offline gets a line saying
// so. A day is one file, compressed once the day is over; 30 days are kept.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export const KEEP_DAYS = 30;
const LISTS = { plays: (x) => x.id, reads: (x) => x.started + ' ' + x.id };
export const RECORDING = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

export class Recorder {
  // documents(seen): this installation's document and each online peer's;
  // seen maps an installation to the document it last gave, which a peer
  // whose document is unchanged returns as { name, unchanged: true }.
  constructor(dir, { enabled, documents, clock = Date.now }) {
    Object.assign(this, { dir, enabled, documents, clock });
    Object.assign(this, { last: new Map(), seen: new Map(), day: null, lastRun: 0, error: null });
  }
  tick() {
    if (this.pending || !this.enabled() || this.clock() - this.lastRun < 60000) return;
    this.lastRun = this.clock();
    this.pending = this.record()
      .then(
        () => (this.error = null),
        (e) => (this.error = 'Recording diagnostics: ' + e.message),
      )
      .finally(() => (this.pending = null));
  }
  async record() {
    const t = this.clock(),
      today = dayOf(t);
    await fs.mkdir(this.dir, { recursive: true });
    if (this.day !== today) {
      this.day = today;
      this.last.clear();
      this.seen.clear();
      await this.tidy(t);
    }
    const lines = [],
      present = new Set();
    for (const doc of await this.documents(this.seen)) {
      if (!doc?.name) continue;
      present.add(doc.name);
      const line = this.change(doc);
      if (line) lines.push({ t, ...line });
    }
    for (const [name, last] of this.last)
      if (!present.has(name) && !last.offline) {
        last.offline = true;
        lines.push({ t, name, offline: true });
      }
    if (lines.length)
      await fs.appendFile(
        path.join(this.dir, today + '.jsonl'),
        lines.map((l) => JSON.stringify(l) + '\n').join(''),
      );
  }
  // The fields of a document that changed since its installation's last line.
  change(doc) {
    let last = this.last.get(doc.name);
    if (!last) this.last.set(doc.name, (last = { fields: {}, items: {}, offline: false }));
    const line = { name: doc.name };
    if (last.offline) line.online = true;
    last.offline = false;
    if (doc.unchanged) return line.online ? line : null;
    for (const [k, v] of Object.entries(doc)) {
      if (k === 'name') continue;
      if (LISTS[k] && Array.isArray(v)) {
        const items = (last.items[k] ??= new Map());
        const fresh = v.filter((x) => {
          const key = LISTS[k](x),
            json = JSON.stringify(x);
          if (items.get(key) === json) return false;
          items.set(key, json);
          return true;
        });
        if (fresh.length) line[k] = fresh;
        continue;
      }
      const json = JSON.stringify(v);
      if (last.fields[k] === json) continue;
      last.fields[k] = json;
      line[k] = v;
    }
    return Object.keys(line).length > 1 ? line : null;
  }
  // Compress the days that are over and delete those past the last 30.
  async tidy(t) {
    const oldest = dayOf(t - (KEEP_DAYS - 1) * 86400e3);
    for (const name of await fs.readdir(this.dir)) {
      const m = name.match(RECORDING),
        file = path.join(this.dir, name);
      if (!m) continue;
      if (m[1] < oldest) await fs.rm(file, { force: true });
      else if (!m[2] && m[1] !== dayOf(t)) {
        await pipeline(createReadStream(file), createGzip(), createWriteStream(file + '.gz'));
        await fs.rm(file);
      }
    }
  }
  // The recorded days, oldest first.
  async list() {
    const names = await fs.readdir(this.dir).catch(() => []);
    const files = [];
    for (const name of names.filter((n) => RECORDING.test(n)).sort())
      files.push({ name, bytes: (await fs.stat(path.join(this.dir, name))).size });
    return files;
  }
  async status() {
    const files = this.enabled() || this.error ? await this.list() : [];
    return {
      enabled: this.enabled(),
      days: files.length,
      bytes: files.reduce((n, f) => n + f.bytes, 0),
      error: this.error,
    };
  }
}
