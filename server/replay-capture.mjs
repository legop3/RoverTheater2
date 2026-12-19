// Pinned MRR replayDeliveryService emits replay:ready once spectator access is granted.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { LibraryFilesystem, rootKey, safePublicationName } from './storage/library.mjs';
import { replayFolder, backingRoot, treePath } from './library/tree.mjs';
import { Jobs } from './jobs/runner.mjs';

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
  constructor(store, library, storage, jobs = new Jobs(store.db)) {
    Object.assign(this, { store, library, storage, jobs, db: store.db });
    jobs.register('replay', { run: (job, ctx) => this.save(job, ctx), retryMs: 60000,
      ready: () => !library?.mutating,
      describe: ({ state, data }) => ({ title: 'Save replay ' + data.name, detail: data.folder, bytes: null,
        size: data.size ?? null, actions: state === 'failed' ? ['retry', 'discard'] : [] }),
      // Discarding removes the partial download and gives up on this replay.
      act: (job, action) => jobs.run(job.id, action === 'discard' ? (j) => { j.data.phase = 'discarding'; } : undefined),
    });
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

  // A duplicate notification has the same job id and is ignored.
  receive(room, event) {
    const target = this.destination(room);
    if (!target || this.jobs.controller.signal.aborted) return;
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
    this.jobs.create('replay', { room, root: root.id, binding: rootKey(root), url: job.url, size: job.size,
      folder: treePath(target.relative, job.folder), name: job.name, token: randomUUID(),
      identity: binding.identity, phase: 'queued' }, { id: job.key, scope: root.id });
    return this.jobs.recover('replay');
  }

  protectsPath(root,relative) {
    return !!this.db.prepare(`SELECT 1 FROM jobs WHERE kind='replay' AND state NOT IN ('done','cancelled') AND scope=?
      AND instr(json_extract(data,'$.folder') || '/' || json_extract(data,'$.name') || '/',? || '/')=1 LIMIT 1`)
      .get(root,relative);
  }

  status() {
    const counts = this.db.prepare(`SELECT count(CASE WHEN state='done' THEN 1 END) AS saved,
      count(CASE WHEN state NOT IN ('done','cancelled') THEN 1 END) AS pending FROM jobs WHERE kind='replay'`).get();
    const last = this.db.prepare(`SELECT json_extract(data,'$.name') AS name,error FROM jobs
      WHERE kind='replay' AND state='failed' ORDER BY updated DESC LIMIT 1`).get();
    return { saved: counts.saved, pending: counts.pending,
      failure: this.warning ? { name:'Capture', error:this.warning } : last ? { ...last } : null };
  }

  async save(job, ctx) {
    const data = job.data;
    const root = this.destination(data.room)?.root;
    if (!root || rootKey(root) !== data.binding) throw Error('Restore the original replay library and theater to resume');
    const adapter = new LibraryFilesystem(root);
    const info = await adapter.info(data.identity);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(1800000)]);
    const call = (op, params = {}, options = {}) => {
      signal.throwIfAborted();
      const selected = this.destination(data.room)?.root;
      if (!selected || rootKey(selected) !== data.binding)
        throw Error('Replay destination changed');
      return adapter.call(op, { identity: info.identity, token: data.token, fileIdentity: data.file_identity,
        ...params }, { signal, ...options });
    };
    if (data.phase === 'discarding') {
      if (data.file_identity) await call('pending-clean');
      job.state = 'cancelled';
      return;
    }
    if (data.phase === 'queued') {
      if (!data.size) {
        const head = await fetch(data.url, { method: 'HEAD', signal, redirect: 'error' });
        data.size = Number(head.headers.get('content-length'));
        if (!head.ok || !Number.isSafeInteger(data.size) || data.size <= 0)
          throw Error('Replay size unavailable');
        ctx.save();
      }
      if (!data.file_identity) {
        data.file_identity = (await call('pending-create')).identity;
        ctx.save();
      }
      const held = await this.storage.reservePublication(() => adapter.info(info.identity), data.size, { signal });
      try {
        await this.download(data, call, signal, held.minimum);
      } finally { held.release(); }
      Object.assign(data, { phase: 'downloaded', url: null });
      ctx.save();
    }
    if (data.phase === 'downloaded') {
      const verified = await call('pending-inspect');
      if (verified.size !== data.size || !verified.media?.streams?.some(s => s.codec_type === 'video') ||
          !verified.media.format?.format_name?.split(',').includes('mp4')) throw Error('Replay is not an MP4 video');
      data.digest = verified.hash;
      data.parent = (await call('pending-folder', { folder: data.folder, createFrom: 0 })).identity;
      data.phase = 'publishing';
      ctx.save();
    }
    if (data.phase === 'publishing') {
      const publish = () => call('pending-publish', { name: data.name, folder: data.folder,
        parentIdentity: data.parent, digest: data.digest, size: data.size });
      try { await publish(); } catch (e) {
        if (e.code !== 'EEXIST' || data.name.endsWith(' [' + job.id.slice(0,12) + '].mp4')) throw e;
        data.name = safePublicationName(data.name, job.id, true);
        ctx.save();
        await publish();
      }
      data.phase = 'cleanup';
      ctx.save();
    }
    await call('pending-clean');
    data.phase = 'saved';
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

}
