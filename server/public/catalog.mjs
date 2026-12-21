import { randomBytes, createHmac } from 'node:crypto';
import { assertLibraryItemPath, reservedLibraryPath } from '../storage/paths.mjs';
import { streamOriginal } from '../library/reader.mjs';
import { folderPolicy, contributionFolders } from '../library/tree.mjs';
import { searchTitles } from '../library/catalog.mjs';
import { mediaRange, mediaType } from '../http.mjs';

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

  // One folder of the public tree: its subfolders and the files directly in it,
  // or with q, matching files anywhere below it. Folders that accept
  // contributions appear even when nothing in them is listed publicly.
  list(query) {
    const config = this.owner.store.config();
    const search = (query.get('q') || '').trim().slice(0, 200);
    const folder = String(query.get('path') || '').slice(0, 2000).replace(/^\/+|\/+$/g, '');
    const want = folder ? folder.split('/').map(fold) : [];
    const offset = Math.max(0, Math.floor(Number(query.get('offset')) || 0));
    const folders = new Map(), found = [];
    // What follows this folder in a path, and its first folder if any.
    const below = (name) => {
      const parts = name.split('/');
      if (parts.length <= want.length || want.some((w, i) => fold(parts[i]) !== w)) return null;
      const rest = parts.slice(want.length);
      return { rest: rest.join('/'), folder: rest.length > 1 ? rest[0] : null };
    };
    const policy = folderPolicy(config.folders);
    for (const row of this.visible(config, policy)) {
      const at = below(row.name);
      if (!at) continue;
      if (!search && at.folder) { folders.set(fold(at.folder), at.folder); continue; }
      found.push({ row, name: at.rest });
    }
    // Uploads waiting for review show where they will land, without a download.
    for (const ghost of this.owner.submissions?.ghosts() || []) {
      const at = below(ghost.name);
      if (!at) continue;
      if (!search && at.folder) { folders.set(fold(at.folder), at.folder); continue; }
      found.push({ ghost, name: at.rest });
    }
    const ranked = search ? searchTitles(found, search) : found;
    const items = ranked.slice(offset, offset + pageSize).map(({ row, ghost, name }) => ghost
      ? { name, size: ghost.size, pending: true, ...(ghost.who ? { by: ghost.who } : {}) } : { name, size: row.size,
      ...(Number.isFinite(row.mtime) ? { modified: new Date(row.mtime).toISOString() } : {}),
      ...(policy.file(row.name, 'publicDownload') ? { id: this.id(row) } : {}) });
    if (!search) for (const d of contributionFolders(config.folders)) {
      const at = below(d.path + '/');
      if (at?.folder) folders.set(fold(at.folder), at.folder);
    }
    return { folders: [...folders.values()].sort((a, b) => a.localeCompare(b)), items, total: ranked.length, pageSize };
  }

  async download(id, res, header) {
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
    const range = mediaRange(header, selected.size);
    if (!range) return void res.writeHead(416, { 'Content-Range': 'bytes */' + selected.size }).end();
    const revision = store.revision;
    const allowed = () => library.network?.shaped && !library.network.closed &&
      store.revision === revision && library.health.get(selected.root_id)?.online;
    if (!allowed()) return 503;
    this.active++;
    try {
      const name = encodeURIComponent(selected.relative.split('/').pop()).replace(/['()*]/g,
        c => '%' + c.charCodeAt(0).toString(16));
      await streamOriginal(library, selected, res, {
        allowed, signal: controller.signal, range,
        headers: { 'Content-Type': mediaType(selected.relative), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Disposition': "attachment; filename*=UTF-8''" + name },
      });
    } finally {
      this.active--;
    }
  }
}
