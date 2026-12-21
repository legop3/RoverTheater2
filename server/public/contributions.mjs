// Separate public upload service. Uploads are quarantined until operator approval; the public listener has no operator API or access to arbitrary files.

import http from 'node:http';
import { router, json, serveAsset } from '../http.mjs';
import { PublicCatalog } from './catalog.mjs';
import { Submissions } from './submissions.mjs';
import { contributionFilename } from './manifest.mjs';
import path from 'node:path';
import {ContributionPublications} from './publications.mjs';
import {contributionFolders} from '../library/tree.mjs';
import { Jobs } from '../jobs/runner.mjs';
import { registerReview, runReview, startReview } from '../jobs/kinds/review.mjs';
export function uploadName(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 900) throw Error('Invalid filename');
  return contributionFilename(decodeURIComponent(raw));
}
export class Contributions {
  // Create private staging storage and the contribution inventory.
  constructor(store, dir, { library, storage, jobs = new Jobs(store.db), publicDir = path.resolve('dist-upload') } = {}) {
    this.store = store;
    Object.assign(this,{library,storage,publicDir});
    this.reviewing = new Set();
    this.batched = new Set();
    this.uploadTasks = new Set();
    this.controller = new AbortController();
    this.jobs = jobs;
    registerReview(this);
    this.publications=new ContributionPublications(this);
    this.submissions=new Submissions(this);
    this.catalog = new PublicCatalog(this);
  }
  cfg() {
    return this.store.config().contributions;
  }
  // Uploads are open when at least one folder accepts contributions.
  limits() {
    const c = this.store.config(), destinations = contributionFolders(c.folders);
    return { ...c.contributions, enabled: destinations.length > 0, destinations };
  }
  list() {
    return this.submissions.operatorFiles();
  }
  stats() {
    const counts=this.store.db.prepare(`SELECT count(CASE WHEN state='pending' THEN 1 END) AS pending,
      count(CASE WHEN state='published' THEN 1 END) AS published,
      coalesce(sum(CASE WHEN state='published' THEN size END),0) AS publishedBytes,
      coalesce(sum(CASE WHEN state IN ('uploading','pending','publishing','rejecting') THEN received END),0) AS bytes
      FROM submission_files`).get();
    return {...counts,lastUploadError:this.lastUploadError || null,approved:counts.published,active:this.submissions.writing.size>0,reviewing:this.reviewing.size};
  }
  async refreshLibrary(){
    if(!this.library)return;
    await this.library.pending;
    this.library.lastScan=0;
    await this.library.scan();
    if(this.library.network)this.library.network.lastAnnounce=0;
  }
  async close(){
    this.controller.abort(Error('Contribution service is closing'));
    await Promise.allSettled([...this.uploadTasks]);
  }
  // A review run outside a batch (a resumed one) refreshes the index itself.
  async runReview(job, ctx) {
    const id = job.data.file;
    this.reviewing.add(id);
    try { await runReview(this, job, ctx); }
    finally { this.reviewing.delete(id); }
    if (job.data.action === 'approve' && !this.batched.has(id)) await this.refreshLibrary();
  }
  async review(id, action, relative) {
    const [result] = await this.reviewBatch([{ id, path: relative }], action);
    if (result.error) throw Error(result.error);
  }

  // Each file has its own recovery journal. A collision does not undo siblings.
  // Refresh the index once after the batch, even if some decisions failed.
  async reviewBatch(files, action) {
    if (!['approve','reject','rename'].includes(action) || !Array.isArray(files) ||
        !files.length || files.length > 1000 || files.some(f => typeof f?.id !== 'string') ||
        new Set(files.map(f => f.id)).size !== files.length)
      throw Error('Invalid contribution review batch');
    if (this.controller.signal.aborted) throw Error('Contribution service is closing');
    if (this.library?.mutating) throw Error('Wait for the library operation to finish before reviewing files');
    if (files.some(f => this.batched.has(f.id) || this.reviewing.has(f.id))) throw Error('Contribution is already being reviewed');
    for (const { id } of files) this.batched.add(id);
    try {
      const results = [];
      for (const { id, path } of files) {
        this.controller.signal.throwIfAborted();
        try {
          await startReview(this, id, action, path);
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, error: e.message });
        }
      }
      if (action === 'approve' && results.some(result => result.ok)) await this.refreshLibrary();
      return results;
    } finally {
      for (const { id } of files) this.batched.delete(id);
    }
  }
  // Serve the isolated upload bundle, public limits, the public catalog and raw
  // uploads; never configuration or private operator assets.
  // Long-running transfers are tracked so shutdown can wait for them.
  async track(task) {
    this.uploadTasks.add(task);
    try { return await task; } finally { this.uploadTasks.delete(task); }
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
      if (req.complete || req.destroyed || !(Number(req.headers['content-length']) <= 64e6)) return send();
      req.once('end', send).once('error', send).resume();
    };
    if (req.method !== 'PUT') return refuse(405, 'Upload with PUT');
    if (req.headers['sec-fetch-site'] === 'cross-site') return refuse(403, 'Cross-origin upload denied');
    if (this.controller.signal.aborted) return refuse(503, 'Submission service unavailable');
    const size = Number(req.headers['content-length']);
    if (!/^\d+$/.test(req.headers['content-length'] || '') || !size) return refuse(411, 'Send the file with its length');
    try {
      const id = await this.track(this.submissions.receive(req,
        { folder: query.get('folder') ?? '', path: query.get('path') ?? '', by: query.get('by') ?? '' }, size, operator));
      json(res, 201, { id });
    } catch (e) {
      if (!e.status && !req.destroyed) this.lastUploadError = e.message;
      refuse(e.status || 503, e.status ? e.message : 'Contribution library unavailable');
    }
  }
  listen(port) {
    const download = async ({ req, res, url }) => {
      try {
        const code = await this.track(this.catalog.download(url.pathname.slice(10), res, req.headers.range));
        if (code) json(res, code, { error: code === 404 ? 'Not found' : 'Download temporarily unavailable' });
      } catch {
        if (res.headersSent) res.destroy();
        else json(res, 503, { error: 'Library temporarily unavailable' });
      }
    };
    const routes = router({
      'GET /': ({ req, res }) => serveAsset(req, res, this.publicDir, 'upload.html'),
      'GET /catalog': ({ query }) => this.catalog.list(query),
      'GET /limits': () => {
        const c = this.limits();
        return { enabled: c.enabled, destinations: c.destinations,
          maxFileMB: c.limitFileSize ? c.maxFileMB : null };
      },
    }, (context) => {
      const { req, res, url, query } = context;
      if (url.pathname === '/files') return this.upload(req, res, query);
      if (req.method !== 'GET') return json(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/download/')) return download(context);
      if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
        return serveAsset(req, res, this.publicDir, url.pathname, { immutable: true });
      json(res, 404, { error: 'Not found' });
    });
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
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
