// Separate public upload service. Uploads are quarantined until operator approval; the public listener has no operator API or access to arbitrary files.

import http from 'node:http';
import { router, json, serveAsset } from '../http.mjs';
import { PublicCatalog } from './catalog.mjs';
import { Submissions } from './submissions.mjs';
import { tusServer } from './tus.mjs';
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
    const failed = (message) => { this.lastUploadError = message; };
    this.tus = { public: tusServer(this.submissions, { path: '/files', failed }),
      operator: tusServer(this.submissions, { path: '/api/files', operator: true, failed }) };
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
  // One tus request from the public page or, with operator set, the operator UI.
  async upload(req, res, operator = false) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Cross-origin upload denied' });
    if (this.controller.signal.aborted) return json(res, 503, { error: 'Submission service unavailable' });
    // @tus/server notices a disconnect only through a request error; then it
    // ends the body gracefully and the bytes that arrived are committed. Its
    // handler may not settle afterwards, so the response closing ends the task.
    const closed = new Promise((resolve) => res.once('close', () => {
      if (!res.writableFinished) req.destroy(Error('Client disconnected'));
      resolve();
    }));
    await this.track(Promise.race([this.tus[operator ? 'operator' : 'public'].handle(req, res), closed]));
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
          maxBatchMB: c.limitBatchSize ? c.maxBatchMB : null, maxFileMB: c.limitFileSize ? c.maxFileMB : null };
      },
    }, (context) => {
      const { req, res, url } = context;
      if (url.pathname === '/files' || url.pathname.startsWith('/files/')) return this.upload(req, res);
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
    server.requestTimeout = 3600000;
    server.headersTimeout = 15000;
    // Idle keep-alive connections count too; one browser page holds several.
    server.maxConnections = 128;
    server.listen(port, '0.0.0.0');
    return server;
  }
}
