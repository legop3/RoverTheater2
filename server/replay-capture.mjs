// Pinned MRR replayDeliveryService emits replay:ready once spectator access is granted.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { LibraryFilesystem, rootKey, safePublicationName } from './library-filesystem.mjs';
import { replayFolder, backingRoot, treePath } from './library/tree.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const chunkSize = 4 * 1024 * 1024;

export function replaySource(room, event) {
  if (event?.status !== 'ready' || typeof event.jobId !== 'string' || !event.jobId ||
      event.jobId.length > 256 || typeof event.url !== 'string' || event.url.length > 4096 ||
      (event.size != null && (!Number.isSafeInteger(event.size) || event.size <= 0)) ||
      !Number.isSafeInteger(event.ts) || event.ts < 1e12 || event.ts >= 1e13) return null;
  const url = new URL(event.url, room);
  if (url.username || url.password || url.hash) return null;
  const hosted = url.origin === room && !url.search &&
    /^\/media\/replays\/[^/\\]+ \d{13}\.mp4$/u.test(decodeURIComponent(url.pathname));
  const discord = url.origin === 'https://cdn.discordapp.com' &&
    /^\/attachments\/\d+\/\d+\/[^/\\]+\.mp4$/i.test(decodeURIComponent(url.pathname));
  if ((!hosted && !discord) || (hosted && !event.size)) return null;
  const key = sha(JSON.stringify([room, event.jobId]));
  const day = new Date(event.ts).toISOString().slice(0, 10);
  const folder = new URL(room).host.replace(/[^a-z0-9.-]/gi, '_') + '/' + day;
  const title = String(event.title || 'Replay').slice(0, 128).replace(/[\x00-\x1f\x7f/\\]/g,' ').trim() || 'Replay';
  const name = safePublicationName(title + ' ' + event.ts + '.mp4', key);
  return { key, room, folder, name, url: url.href, size: event.size ?? null };
}

export class ReplayCapture {
  constructor(store, library, storage) {
    Object.assign(this, { store, library, storage, db: store.db });
    this.db.exec(`CREATE TABLE IF NOT EXISTS replay_jobs (
      id TEXT PRIMARY KEY, room TEXT, root TEXT, binding TEXT, url TEXT, size INTEGER,
      folder TEXT, name TEXT, token TEXT, identity TEXT, file_identity TEXT, parent TEXT,
      digest TEXT, phase TEXT DEFAULT 'queued', error TEXT, retry INTEGER DEFAULT 0)`);
    this.controller = new AbortController();
  }

  // Bind capture to the library behind the replay folder when the operator
  // chooses it. A missing mount must never redirect a queued job to an empty
  // replacement directory.
  async validateConfig(next) {
    const folder = replayFolder(next.folders);
    if (folder === null) return null;
    const { root } = backingRoot(next.roots, folder);
    const key = rootKey(root);
    const current = this.binding();
    if (current?.key === key) return current;
    const info = await new LibraryFilesystem(root).info();
    return { key, identity: info.identity };
  }

  binding() {
    const row = this.db.prepare("SELECT value FROM settings WHERE key='replay-binding'").get();
    return row ? JSON.parse(row.value) : null;
  }

  bind(binding) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES('replay-binding',?)").run(JSON.stringify(binding));
  }

  // The library and root-relative folder replays from this room are saved in.
  destination(room) {
    const { folders, theaters, roots } = this.store.config();
    const folder = replayFolder(folders);
    if (folder === null || !theaters.some(t => t.enabled && t.mrrUrl && new URL(t.mrrUrl).origin === room))
      return null;
    try {
      const target = backingRoot(roots, folder);
      return target.root.enabled ? target : null;
    } catch { return null; }
  }

  receive(room, event) {
    const target = this.destination(room);
    if (!target || this.controller.signal.aborted) return;
    const { root } = target;
    let job;
    try { job = replaySource(room, event); } catch { return; }
    if (!job) return;
    const binding = this.binding();
    if (binding?.key !== rootKey(root)) return;
    if (this.status().pending >= 100) {
      this.warning = 'Replay queue full. Restore the library to resume capture.';
      return;
    }
    this.warning = null;
    this.db.prepare(`INSERT OR IGNORE INTO replay_jobs(id,room,root,binding,url,size,folder,name,token,identity)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(job.key,room,root.id,rootKey(root),job.url,job.size,
        treePath(target.relative,job.folder),job.name,randomUUID(),binding.identity);
    return this.tick();
  }

  protectsPath(root,relative) {
    return !!this.db.prepare(`SELECT 1 FROM replay_jobs WHERE phase!='saved' AND root=?
      AND instr(folder || '/' || name || '/',? || '/')=1 LIMIT 1`).get(root,relative);
  }

  status() {
    const counts = this.db.prepare(`SELECT count(*) AS total,
      count(CASE WHEN phase!='saved' THEN 1 END) AS pending FROM replay_jobs`).get();
    const last = this.db.prepare("SELECT name,error FROM replay_jobs WHERE error IS NOT NULL ORDER BY retry DESC LIMIT 1").get();
    return { saved: counts.total - counts.pending, pending: counts.pending, failure: this.warning ? { name:'Capture', error:this.warning } : last || null };
  }

  tick() {
    if (this.active || this.library?.mutating || this.controller.signal.aborted) return this.active;
    const job = this.db.prepare("SELECT * FROM replay_jobs WHERE phase!='saved' AND retry<=? ORDER BY retry,rowid LIMIT 1").get(Date.now());
    if (!job) return;
    this.active = this.save(job).catch(e => {
      if (!this.controller.signal.aborted)
        this.db.prepare('UPDATE replay_jobs SET error=?,retry=? WHERE id=?')
          .run(e.message.slice(0,250), Date.now()+60000, job.id);
    }).finally(() => { this.active = null; });
    return this.active;
  }

  async save(job) {
    const root = this.destination(job.room)?.root;
    if (!root || rootKey(root) !== job.binding) throw Error('Restore the original replay library and theater to resume');
    const adapter = new LibraryFilesystem(root);
    const info = await adapter.info(job.identity);
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(1800000)]);
    const call = (op, params = {}, options = {}) => {
      signal.throwIfAborted();
      const selected = this.destination(job.room)?.root;
      if (!selected || rootKey(selected) !== job.binding)
        throw Error('Replay destination changed');
      return adapter.call(op, { identity: info.identity, token: job.token, fileIdentity: job.file_identity,
        ...params }, { signal, ...options });
    };
    if (job.phase === 'queued') {
      if (!job.size) {
        const head = await fetch(job.url, { method: 'HEAD', signal, redirect: 'error' });
        job.size = Number(head.headers.get('content-length'));
        if (!head.ok || !Number.isSafeInteger(job.size) || job.size <= 0)
          throw Error('Replay size unavailable');
        this.db.prepare('UPDATE replay_jobs SET size=? WHERE id=?').run(job.size,job.id);
      }
      if (!job.file_identity) {
        job.file_identity = (await call('pending-create')).identity;
        this.db.prepare('UPDATE replay_jobs SET file_identity=? WHERE id=?').run(job.file_identity,job.id);
      }
      const held = await this.storage.reservePublication(() => adapter.info(info.identity), job.size, { signal });
      try {
        await this.download(job, call, signal, held.minimum);
      } finally { held.release(); }
      this.db.prepare("UPDATE replay_jobs SET phase='downloaded',url=NULL WHERE id=?").run(job.id);
      job.phase = 'downloaded';
    }
    if (job.phase === 'downloaded') {
      const verified = await call('pending-inspect');
      if (verified.size !== job.size || !verified.media?.streams?.some(s => s.codec_type === 'video') ||
          !verified.media.format?.format_name?.split(',').includes('mp4')) throw Error('Replay is not an MP4 video');
      job.digest = verified.hash;
      job.parent = (await call('pending-folder', { folder: job.folder, createFrom: 0 })).identity;
      this.db.prepare("UPDATE replay_jobs SET digest=?,parent=?,phase='publishing',url=NULL WHERE id=?")
        .run(job.digest,job.parent,job.id);
    }
    if (job.phase !== 'cleanup') {
      const publish = () => call('pending-publish', { name: job.name, folder: job.folder,
        parentIdentity: job.parent, digest: job.digest, size: job.size });
      try { await publish(); } catch (e) {
        if (e.code !== 'EEXIST' || job.name.endsWith(' [' + job.id.slice(0,12) + '].mp4')) throw e;
        job.name = safePublicationName(job.name, job.id, true);
        this.db.prepare('UPDATE replay_jobs SET name=? WHERE id=?').run(job.name,job.id);
        await publish();
      }
      this.db.prepare("UPDATE replay_jobs SET phase='cleanup' WHERE id=?").run(job.id);
    }
    await call('pending-clean');
    this.db.prepare("UPDATE replay_jobs SET phase='saved',error=NULL WHERE id=?").run(job.id);
    await this.library.pending;
    await this.library.scan();
  }

  async download(job, call, signal, minimum) {
    const response = await fetch(job.url, { signal, redirect: 'error' });
    if (response.status !== 200 || Number(response.headers.get('content-length')) !== job.size) {
      await response.body?.cancel();
      throw Error('Replay unavailable or size changed');
    }
    let offset = 0, buffered = 0;
    const block = Buffer.allocUnsafe(Math.min(chunkSize, job.size));
    for await (const bytes of response.body) {
      for (let i = 0; i < bytes.length;) {
        const n = Math.min(bytes.length - i, block.length - buffered);
        block.set(bytes.subarray(i,i+n),buffered);
        i += n;
        buffered += n;
        if (buffered === block.length || offset + buffered === job.size) {
          const part = block.subarray(0,buffered);
          await call('pending-append', { length:buffered, total:job.size, offset, digest:sha(part), minimum },
            { source: Readable.from([part]), size:buffered });
          offset += buffered;
          buffered = 0;
        }
      }
    }
    if (offset !== job.size || buffered) throw Error('Incomplete replay');
  }

  async close() {
    this.controller.abort();
    await this.active;
  }
}
