// Pinned MRR replayDeliveryService emits replay:ready once spectator access is granted.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { safePublicationName } from '../../storage/library.mjs';
import { assertLibraryItemPath } from '../../storage/paths.mjs';
import { backingRoot, treePath } from '../../library/tree.mjs';
import { readBody } from '../../http.mjs';

// room is the URL this installation reaches the server at; known is the URL
// other installations know it by, used for the folder and its own links.
export function replaySource(room, event, known = room) {
  if (event?.status !== 'ready' || typeof event.jobId !== 'string' || !event.jobId ||
      event.jobId.length > 256 || typeof event.url !== 'string' || event.url.length > 4096 ||
      !Number.isSafeInteger(event.ts) || event.ts < 1e12 || event.ts >= 1e13) return null;
  let url = new URL(event.url, room);
  if (url.origin === known && known !== room) url = new URL(url.pathname + url.search, room);
  if (url.username || url.password || url.hash) return null;
  const hosted = url.origin === room && !url.search &&
    /^\/media\/replays\/[^/\\]+ \d{13}\.mp4$/u.test(decodeURIComponent(url.pathname));
  const discord = url.origin === 'https://cdn.discordapp.com' &&
    /^\/attachments\/\d+\/\d+\/[^/\\]+\.mp4$/i.test(decodeURIComponent(url.pathname));
  if (!hosted && !discord) return null;
  const key = createHash('sha256').update(JSON.stringify([room, event.jobId])).digest('hex');
  return { key, folder: replayFolderName(event.sources), name: safePublicationName(replayFileName(event), key), url: url.href };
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
// Saves each replay MRR announces into the replay folder (PLAN.md 1.6): the
// video streams into a hidden .part file there and is renamed when complete.
export class ReplayCapture {
  constructor(store, library, { retryMs = 30000 } = {}) {
    Object.assign(this, { store, library, retryMs, seen: new Set(), pending: 0, saved: 0, failure: null });
  }

  // The library and folder inside it that replays from this room go to.
  destination(room) {
    const { theaters, roots, mrrUrl, replayFolder: folder } = this.store.config();
    if (folder === null || !mrrUrl || new URL(mrrUrl).origin !== room || !theaters.length) return null;
    try {
      const target = backingRoot(roots, folder, (r) => this.library.writable(r));
      return target.root.enabled ? target : null;
    } catch { return null; }
  }

  async receive(room, event, known = room) {
    const target = this.destination(room), replay = target && replaySource(room, event, known);
    if (!replay || this.seen.has(replay.key)) return;
    this.seen.add(replay.key);
    this.pending++;
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.save(target, replay);
          this.saved++;
          this.failure = null;
          return;
        } catch (e) {
          if (attempt === 3) { this.failure = { name: replay.name, error: e.message }; return; }
          await sleep(this.retryMs * attempt);
        }
      }
    } finally { this.pending--; }
  }

  async save({ root, relative }, replay) {
    const folder = path.join(root.path, assertLibraryItemPath(treePath(relative, replay.folder)));
    await fs.mkdir(folder, { recursive: true });
    const part = path.join(folder, '.' + replay.key.slice(0, 16) + '.part');
    try {
      const signal = AbortSignal.timeout(1800000);
      const response = await fetch(replay.url, { signal, redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw Error('MRR answered ' + response.status); }
      const file = await fs.open(part, 'w');
      try { for await (const bytes of readBody(response, signal)) await file.write(bytes); } finally { await file.close(); }
      const ext = path.extname(replay.name), stem = replay.name.slice(0, -ext.length);
      for (let n = 1; ; n++) {
        const name = path.join(folder, n === 1 ? replay.name : stem + ' (' + n + ')' + ext);
        if (await fs.access(name).then(() => true, () => false)) continue;
        await fs.rename(part, name);
        break;
      }
    } finally { await fs.rm(part, { force: true }); }
    await this.library.scan();
  }

  status() { return { saved: this.saved, pending: this.pending, failure: this.failure }; }
}
