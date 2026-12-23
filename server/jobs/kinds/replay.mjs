// Pinned MRR replayDeliveryService emits replay:ready once spectator access is granted.
import { randomUUID } from 'node:crypto';
import { rootKey, safePublicationName } from '../../storage/library.mjs';
import { backingRoot, treePath } from '../../library/tree.mjs';
import { Jobs } from '../runner.mjs';
import { appendBlock, bindLibrary, blocks, openBound, publishStaged, savedBinding, saveBinding, sha256, stagedFile } from '../primitives.mjs';
import { readBody } from '../../http.mjs';

// room is the URL this installation reaches the server at; known is the URL
// other installations know it by, used for the folder and its own links.
export function replaySource(room, event, known = room) {
  if (event?.status !== 'ready' || typeof event.jobId !== 'string' || !event.jobId ||
      event.jobId.length > 256 || typeof event.url !== 'string' || event.url.length > 4096 ||
      (event.size != null && (!Number.isSafeInteger(event.size) || event.size <= 0)) ||
      !Number.isSafeInteger(event.ts) || event.ts < 1e12 || event.ts >= 1e13) return null;
  let url = new URL(event.url, room);
  if (url.origin === known && known !== room) url = new URL(url.pathname + url.search, room);
  if (url.username || url.password || url.hash) return null;
  const hosted = url.origin === room && !url.search &&
    /^\/media\/replays\/[^/\\]+ \d{13}\.mp4$/u.test(decodeURIComponent(url.pathname));
  const discord = url.origin === 'https://cdn.discordapp.com' &&
    /^\/attachments\/\d+\/\d+\/[^/\\]+\.mp4$/i.test(decodeURIComponent(url.pathname));
  if ((!hosted && !discord) || (hosted && !event.size)) return null;
  const key = sha256(JSON.stringify([room, event.jobId]));
  return { key, room, folder: replayFolderName(event.sources), name: safePublicationName(replayFileName(event), key),
    url: url.href, size: event.size ?? null };
}

const clean = (s, max) => String(s ?? '').slice(0, max).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
// One folder per rover or camera; several sources share one folder named after all of them.
export function replayFolderName(sources) {
  const names = [...new Set((Array.isArray(sources) ? sources : []).map((s) => clean(s?.label ?? s?.id, 60)).filter(Boolean))];
  if (!names.length) return 'Other';
  return names.slice(0, 3).join(' + ') + (names.length > 3 ? ' + ' + (names.length - 3) + ' more' : '');
}
// Local date and time first, so names sort in order; then the requester's own
// title. MRR's default title ("Replay: Cozmo") repeats the folder and is left out.
export function replayFileName(event) {
  const d = new Date(event.ts), two = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' +
    two(d.getHours()) + '-' + two(d.getMinutes()) + '-' + two(d.getSeconds());
  const title = clean(event.title, 128);
  return stamp + (title && title !== 'Replay' && !/^Replay /.test(title) ? ' ' + title : '') + '.mp4';
}
export class ReplayCapture {
  constructor(store, library, storage, jobs = new Jobs(store.db)) {
    Object.assign(this, { store, library, storage, jobs, db: store.db });
    jobs.register('replay', { run: (job, ctx) => this.save(job, ctx), retryMs: 60000,
      ready: () => !library?.mutating,
      describe: ({ state, data }) => ({ title: 'Save replay ' + data.name, detail: data.folder, bytes: null,
        size: data.size ?? null, actions: state === 'failed' ? ['retry', 'discard'] : [] }),
      // Discarding removes the partial download and gives up on this replay. Retrying a replay
      // not yet downloaded binds it again: the operator confirms the library is the right one.
      act: (job, action) => jobs.run(job.id, (j) => { if (action === 'discard') j.data.phase = 'discarding'; else j.data.rebind = true; }),
    });
  }

  binding() { return savedBinding(this.db, 'replay-binding'); }
  bind(binding) { saveBinding(this.db, 'replay-binding', binding); }

  // The library and root-relative folder replays from this room are saved in.
  destination(room) {
    const { theaters, roots, mrrUrl, replayFolder: folder } = this.store.config();
    if (folder === null || !mrrUrl || new URL(mrrUrl).origin !== room || !theaters.length)
      return null;
    try {
      const target = backingRoot(roots, folder, (r) => this.library.writable(r));
      return target.root.enabled ? target : null;
    } catch { return null; }
  }

  // A duplicate notification has the same job id and is ignored. Capture is
  // bound to the library behind the replay folder on the first replay, so a
  // missing mount never redirects a queued job to an empty replacement directory.
  async receive(room, event, known = room) {
    const target = this.destination(room);
    if (!target || this.jobs.controller.signal.aborted) return;
    const { root } = target;
    let job;
    try { job = replaySource(room, event, known); } catch { return; }
    if (!job) return;
    let binding = this.binding();
    if (binding?.key !== rootKey(root)) {
      try { binding = await bindLibrary(root); } catch { return; }
      this.bind(binding);
    }
    if (this.jobs.controller.signal.aborted) return;
    if (this.status().pending >= 100) {
      this.warning = 'Replay queue full. Restore the library to resume capture.';
      return;
    }
    this.warning = null;
    this.jobs.create('replay', { room, root: root.id, binding, url: job.url, size: job.size,
      folder: treePath(target.relative, job.folder), name: job.name,
      stage: { identity: binding.identity, token: randomUUID() }, phase: 'queued' }, { id: job.key, scope: root.id });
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
    if (data.rebind && data.phase === 'queued') {
      const root = this.destination(data.room)?.root;
      if (root && rootKey(root) === data.binding.key) {
        data.binding = await bindLibrary(root);
        data.stage = { identity: data.binding.identity, token: randomUUID() };
        this.bind(data.binding);
      }
    }
    delete data.rebind;
    const bound = () => openBound(this.destination(data.room)?.root, data.binding,
      'Restore the original replay library and theater to resume');
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(1800000)]);
    const staged = (adapter) => stagedFile(adapter, data.stage, signal, () => {
      if (rootKey(this.destination(data.room)?.root ?? {}) !== data.binding.key) throw Error('Replay destination changed');
    });
    // A partial download in a library that cannot be confirmed stays in its hidden pending folder.
    if (data.phase === 'discarding') {
      if (data.stage.fileIdentity) await bound().then(({ adapter }) => staged(adapter)('pending-clean'), () => {});
      job.state = 'cancelled';
      return;
    }
    const { adapter, info } = await bound(), call = staged(adapter);
    if (data.phase === 'queued') {
      if (!data.size) {
        const head = await fetch(data.url, { method: 'HEAD', signal, redirect: 'error' });
        data.size = Number(head.headers.get('content-length'));
        if (!head.ok || !Number.isSafeInteger(data.size) || data.size <= 0)
          throw Error('Replay size unavailable');
        ctx.save();
      }
      if (!data.stage.fileIdentity) {
        data.stage.fileIdentity = (await call('pending-create')).identity;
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
      const publish = () => publishStaged(call, data);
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
    const cut = blocks(job.size, (bytes, offset) => appendBlock(call, bytes, offset, job.size, minimum));
    for await (const bytes of readBody(response, signal)) await cut.push(bytes);
    cut.end();
  }
}
