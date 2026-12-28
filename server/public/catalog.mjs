// The public page's library (PLAN.md 1.5): the same merged library the
// operator's file manager shows, every file previewable and downloadable,
// and uploads waiting for approval as ghosts where they will land.
import { createHash } from 'node:crypto';
import { catalogEntries, descriptor, entryKey, whereIs } from '../library/catalog/entries.mjs';
import { searchTitles } from '../library/catalog/search.mjs';
import { streamEntry } from '../library/reader.mjs';
import { mediaType } from '../app/http.mjs';

const pageSize = 1000;
const fold = (name) => name.normalize('NFKC').toLowerCase();
// A file's download ID: the same while its name and content stay the same.
const fileId = (entry) =>
  createHash('sha256')
    .update(entryKey(descriptor(entry)))
    .digest('hex');

export class PublicCatalog {
  constructor(owner) {
    this.owner = owner;
    this.active = 0;
  }

  // One folder of the tree: its subfolders and the files directly in it, or
  // with q, matching files anywhere below it. Folders uploads can go into
  // appear even when nothing is in them yet.
  list(query) {
    const search = (query.get('q') || '').trim().slice(0, 200);
    const folder = String(query.get('path') || '')
      .slice(0, 2000)
      .replace(/^\/+|\/+$/g, '');
    const want = folder ? folder.split('/').map(fold) : [];
    const offset = Math.max(0, Math.floor(Number(query.get('offset')) || 0));
    const folders = new Map(),
      found = [];
    // What follows this folder in a path, and its first folder if any.
    const below = (name) => {
      const parts = name.split('/');
      if (parts.length <= want.length || want.some((w, i) => fold(parts[i]) !== w)) return null;
      const rest = parts.slice(want.length);
      return { rest: rest.join('/'), folder: rest.length > 1 ? rest[0] : null };
    };
    const add = (name, value) => {
      const at = below(name);
      if (!at) return;
      if (!search && at.folder) folders.set(fold(at.folder), at.folder);
      else found.push({ ...value, name: at.rest });
    };
    for (const entry of catalogEntries(this.owner.library)) add(entry.name, { entry });
    for (const ghost of this.owner.pending()) add(ghost.name, { ghost });
    if (!search)
      for (const d of this.owner.limits().destinations) {
        const at = below(d.path + '/');
        if (at?.folder) folders.set(fold(at.folder), at.folder);
      }
    const ranked = search ? searchTitles(found, search) : found;
    const here = this.owner.store.config().network.name;
    const items = ranked.slice(offset, offset + pageSize).map(({ entry, ghost, name }) => {
      if (ghost) return { name, size: ghost.size, pending: true };
      const mtime = entry.sources.find((s) => s.row)?.row.mtime;
      return {
        name,
        size: entry.size,
        id: fileId(entry),
        where: whereIs(entry, here),
        ...(Number.isFinite(mtime) ? { modified: new Date(mtime).toISOString() } : {}),
      };
    });
    return {
      folders: [...folders.values()].sort((a, b) => a.localeCompare(b)),
      items,
      total: ranked.length,
      pageSize,
    };
  }

  async download(id, res, header) {
    const { library, controller } = this.owner;
    if (!/^[a-f0-9]{64}$/.test(id)) return 404;
    if (this.active >= 4 || controller.signal.aborted) return 503;
    const entry = catalogEntries(library).find((e) => fileId(e) === id);
    if (!entry) return 404;
    this.active++;
    try {
      const name = encodeURIComponent(entry.name.split('/').pop()).replace(
        /['()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16),
      );
      await streamEntry(library, descriptor(entry), res, {
        range: header,
        signal: controller.signal,
        headers: {
          'Content-Type': mediaType(entry.name),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Disposition': "attachment; filename*=UTF-8''" + name,
        },
      });
    } finally {
      this.active--;
    }
  }
}
