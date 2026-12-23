// Separate public upload service. A contributor's upload waits in its folder
// under the pending marker until the operator approves it; the public
// listener has no operator API or access to arbitrary files.

import http from 'node:http';
import { router, json, serveAsset } from '../http.mjs';
import { PublicCatalog } from './catalog.mjs';
import { Uploads } from './uploads.mjs';
import { contributionFilename } from './manifest.mjs';
import path from 'node:path';
import { treePath } from '../library/tree.mjs';
import { approvedName, isPendingName } from '../storage/paths.mjs';
export function uploadName(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 900) throw Error('Invalid filename');
  return contributionFilename(decodeURIComponent(raw));
}
export class Contributions {
  constructor(store, dir, { library, operations, publicDir = path.resolve('dist-upload') } = {}) {
    this.store = store;
    Object.assign(this, { library, operations, publicDir });
    this.uploadTasks = new Set();
    this.controller = new AbortController();
    this.uploads = new Uploads(this);
    this.catalog = new PublicCatalog(this);
  }
  cfg() {
    return this.store.config().contributions;
  }
  // Uploads go into every writable library, at its folder in the tree and
  // any folder below it (PLAN.md 1.5 item 3).
  limits() {
    const c = this.store.config(),
      destinations = c.roots
        .filter((r) => r.enabled && this.library.writable(r))
        .map((r) => ({ path: r.mount || '' }));
    return { ...c.contributions, enabled: destinations.length > 0, destinations };
  }
  // Uploads waiting for approval in or below a tree folder, from the last scan.
  // name is the tree path the file will have once approved.
  pending(folder = '') {
    const under = (name) => !folder || name.startsWith(folder + '/');
    return [...(this.library?.waiting.values() || [])]
      .flat()
      .map((row) => ({
        ...row,
        id: row.root_id + ':' + row.relative,
        name: approvedName(row.name),
      }))
      .filter((row) => under(row.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  stats() {
    const pending = this.pending();
    return {
      pending: pending.length,
      bytes: pending.reduce((n, x) => n + x.size, 0),
      uploading: this.uploads.active.size,
      lastUploadError: this.lastUploadError || null,
    };
  }
  async refreshLibrary() {
    if (!this.library) return;
    await this.library.pending;
    this.library.lastScan = 0;
    await this.library.scan();
    if (this.library.network) this.library.network.lastAnnounce = 0;
  }
  async close() {
    this.controller.abort(Error('Contribution service is closing'));
    await Promise.allSettled([...this.uploadTasks]);
  }
  // Approve (remove the marker, in place) or reject (move to the private
  // trash, restorable from Activity) pending files given as {root, path}.
  async review(files, action) {
    if (
      !['approve', 'reject'].includes(action) ||
      !Array.isArray(files) ||
      !files.length ||
      files.length > 1000
    )
      throw Error('Invalid contribution review');
    const results = [];
    const folders = new Map();
    for (const f of files) {
      const id = String(f?.root) + ':' + String(f?.path);
      if (typeof f?.root !== 'string' || typeof f.path !== 'string' || !isPendingName(f.path)) {
        results.push({ id, error: 'Not an upload waiting for approval' });
        continue;
      }
      const parts = f.path.split('/'),
        name = parts.pop(),
        folder = parts.join('/');
      const key = f.root + '\n' + folder;
      if (!folders.has(key)) folders.set(key, { root: f.root, folder, names: [] });
      folders.get(key).names.push(name);
    }
    for (const { root, folder, names } of folders.values()) {
      const id = (name) => root + ':' + (folder ? folder + '/' + name : name);
      try {
        if (action === 'approve') {
          const batch = await this.library.renameBatch(
            root,
            folder,
            names.map((name) => ({ name, newName: approvedName(name) })),
          );
          const mount = this.store.config().roots.find((r) => r.id === root)?.mount || '';
          for (const r of batch.results) {
            results.push(r.ok ? { id: id(r.name), ok: true } : { id: id(r.name), error: r.error });
            if (r.ok) this.announcements?.approved(treePath(mount, folder), r.newName);
          }
        } else
          for (const name of names) {
            const source = folder ? folder + '/' + name : name;
            try {
              await this.operations.start({ root, source, action: 'trash' });
              results.push({ id: id(name), ok: true });
            } catch (e) {
              results.push({ id: id(name), error: e.message });
            }
          }
      } catch (e) {
        for (const name of names) results.push({ id: id(name), error: e.message });
      }
    }
    return results;
  }
  // Serve the isolated upload bundle, public limits, the public catalog and raw
  // uploads; never configuration or private operator assets.
  // Long-running transfers are tracked so shutdown can wait for them.
  async track(task) {
    this.uploadTasks.add(task);
    try {
      return await task;
    } finally {
      this.uploadTasks.delete(task);
    }
  }
  // One file per PUT, its bytes as the body: /files?folder=&path=&by= on the
  // public port, /api/files on the operator port (operator set).
  async upload(req, res, query, operator = false) {
    const refuse = (code, error) => {
      const send = () => {
        res.setHeader('Connection', 'close');
        json(res, code, { error });
        res.once('finish', () => req.destroy());
      };
      // A small unread body is read first so that every browser shows the
      // reason; a large one is not worth receiving.
      if (req.complete || req.destroyed || !(Number(req.headers['content-length']) <= 64e6))
        return send();
      req.once('end', send).once('error', send).resume();
    };
    if (req.method !== 'PUT') return refuse(405, 'Upload with PUT');
    if (req.headers['sec-fetch-site'] === 'cross-site')
      return refuse(403, 'Cross-origin upload denied');
    if (this.controller.signal.aborted) return refuse(503, 'Submission service unavailable');
    const size = Number(req.headers['content-length']);
    if (!/^\d+$/.test(req.headers['content-length'] || '') || !size)
      return refuse(411, 'Send the file with its length');
    try {
      await this.track(
        this.uploads.receive(
          req,
          {
            folder: query.get('folder') ?? '',
            path: query.get('path') ?? '',
            by: query.get('by') ?? '',
          },
          size,
          operator,
        ),
      );
      json(res, 201, { ok: true });
    } catch (e) {
      if (!e.status && !req.destroyed) this.lastUploadError = e.message;
      refuse(e.status || 503, e.status ? e.message : 'Contribution library unavailable');
    }
  }
  listen(port) {
    const download = async ({ req, res, url }) => {
      try {
        const code = await this.track(
          this.catalog.download(url.pathname.slice(10), res, req.headers.range),
        );
        if (code)
          json(res, code, {
            error: code === 404 ? 'Not found' : 'Download temporarily unavailable',
          });
      } catch {
        if (res.headersSent) res.destroy();
        else json(res, 503, { error: 'Library temporarily unavailable' });
      }
    };
    const routes = router(
      {
        'GET /': ({ req, res }) => serveAsset(req, res, this.publicDir, 'upload.html'),
        'GET /catalog': ({ query }) => this.catalog.list(query),
        'GET /limits': () => {
          const c = this.limits();
          return {
            enabled: c.enabled,
            destinations: c.destinations,
            maxFileMB: c.limitFileSize ? c.maxFileMB : null,
          };
        },
      },
      (context) => {
        const { req, res, url, query } = context;
        if (url.pathname === '/files') return this.upload(req, res, query);
        if (req.method !== 'GET') return json(res, 404, { error: 'Not found' });
        if (url.pathname.startsWith('/download/')) return download(context);
        if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
          return serveAsset(req, res, this.publicDir, url.pathname, { immutable: true });
        json(res, 404, { error: 'Not found' });
      },
    );
    const server = http.createServer((req, res) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return routes(req, res);
    });
    // A file is one request, however long it takes; a stalled one is closed.
    server.requestTimeout = 0;
    server.timeout = 120000;
    server.headersTimeout = 15000;
    // Idle keep-alive connections count too; one browser page holds several.
    server.maxConnections = 128;
    server.listen(port, '0.0.0.0');
    return server;
  }
}
