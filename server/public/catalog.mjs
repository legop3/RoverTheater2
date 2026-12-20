import { randomBytes, createHmac } from 'node:crypto';
import { assertLibraryItemPath, reservedLibraryPath } from '../storage/paths.mjs';
import { streamOriginal } from '../library/reader.mjs';
import { folderPolicy } from '../library/tree.mjs';

const pageSize = 50;
const fold = (name) => name.normalize('NFKC').toLowerCase();

export class PublicCatalog {
  constructor(owner) {
    this.owner = owner;
    this.key = randomBytes(32);
    this.active = 0;
    this.ids = new WeakMap();
  }

  // IDs expire on restart or source replacement. A valid ID alone never authorizes a read.
  id(row) {
    if (this.ids.has(row)) return this.ids.get(row);
    const id = createHmac('sha256', this.key)
      .update(JSON.stringify([row.root_id, row.relative, row.path, row.size, row.mtime]))
      .digest('hex');
    this.ids.set(row, id);
    return id;
  }

  // Files in folders set to publicList, with downloads where publicDownload is set.
  *visible(config, policy = folderPolicy(config.folders)) {
    const { library, submissions } = this.owner;
    if (!library) return;
    const roots = new Map(config.roots.filter(r => r.enabled &&
      library.health.get(r.id)?.online).map(r => [r.id, new Set(submissions.hidden(r.id))]));
    for (const row of library.rows) {
      const hidden = roots.get(row.root_id);
      if (!hidden || hidden.has(row.relative) || reservedLibraryPath(row.path)) continue;
      if (!policy.file(row.name, 'publicList')) continue;
      try { assertLibraryItemPath(row.relative); } catch { continue; }
      yield row;
    }
  }

  list(query) {
    const config = this.owner.store.config();
    const search = fold((query.get('q') || '').trim().slice(0, 200));
    const offset = Math.max(0, Math.floor(Number(query.get('offset')) || 0));
    const items = [];
    let total = 0;
    const policy = folderPolicy(config.folders);
    for (const row of this.visible(config, policy)) {
      if (!fold(row.name).includes(search)) continue;
      if (total++ < offset || items.length >= pageSize) continue;
      items.push({ name: row.name, size: row.size,
        ...(policy.file(row.name, 'publicDownload') ? { id: this.id(row) } : {}) });
    }
    return { items, total, pageSize };
  }

  async download(id, res) {
    const { library, store, controller } = this.owner;
    const config = store.config();
    if (!/^[a-f0-9]{64}$/.test(id)) return 404;
    if (this.active >= 4 || controller.signal.aborted) return 503;
    const policy = folderPolicy(config.folders);
    let selected;
    for (const row of this.visible(config, policy)) {
      if (this.id(row) === id) { selected = row; break; }
    }
    if (!selected || !policy.file(selected.name, 'publicDownload')) return 404;
    const revision = store.revision;
    const allowed = () => library.network?.shaped && !library.network.closed &&
      store.revision === revision && library.health.get(selected.root_id)?.online;
    if (!allowed()) return 503;
    this.active++;
    try {
      const name = encodeURIComponent(selected.relative.split('/').pop()).replace(/['()*]/g,
        c => '%' + c.charCodeAt(0).toString(16));
      await streamOriginal(library, selected, res, {
        allowed, signal: controller.signal,
        headers: { 'Cache-Control': 'no-store', 'Content-Disposition': "attachment; filename*=UTF-8''" + name },
      });
    } finally {
      this.active--;
    }
  }
}
