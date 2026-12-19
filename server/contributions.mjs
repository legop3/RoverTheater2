// Separate public upload service. Uploads are quarantined until operator approval; the public listener has no operator API or access to arbitrary files.

import http from 'node:http';
import { PublicCatalog } from './public-catalog.mjs';
import { Submissions } from './submissions.mjs';
import { contributionFilename } from './submission-manifest.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {ContributionPublications} from './contribution-publications.mjs';
import {contributionFolders} from './library/tree.mjs';
export function uploadName(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 900) throw Error('Invalid filename');
  return contributionFilename(decodeURIComponent(raw));
}
// Return bounded JSON responses without caching or MIME sniffing.
function json(res, code, data) {
  if (res.destroyed) return;
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}
const publicTypes = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
export class Contributions {
  // Create private staging storage and the contribution inventory.
  constructor(store, dir, { library, storage, publicDir = path.resolve('dist-upload') } = {}) {
    this.store = store;
    Object.assign(this,{library,storage,publicDir});
    this.reviewing = new Set();
    this.reviewTasks = new Set();
    this.uploadTasks = new Set();
    this.controller = new AbortController();
    this.lastRecovery=0;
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
  recover(){
    if(this.recovery||this.controller.signal.aborted||Date.now()-this.lastRecovery<60000)return this.recovery;
    this.lastRecovery=Date.now();
    this.recovery=(async()=>{
      const unfinished=this.store.db.prepare("SELECT id,state FROM submission_files WHERE cleanup=1 OR state IN ('publishing','rejecting')").all();
      for(const row of unfinished){
        if(this.controller.signal.aborted)break;
        try { await this.review(row.id,row.state==='rejecting'?'reject':'approve'); }
        catch { /* The persisted per-file error is available for operator recovery. */ }
      }
    })().finally(()=>{this.recovery=null;});
    return this.recovery;
  }
  async close(){
    this.controller.abort(Error('Contribution service is closing'));
    await Promise.allSettled([...this.reviewTasks,...this.uploadTasks,this.recovery]);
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
    if (files.some(f => this.reviewing.has(f.id))) throw Error('Contribution is already being reviewed');
    for (const { id } of files) this.reviewing.add(id);
    const task = (async () => {
      const results = [];
      for (const { id, path } of files) {
        this.controller.signal.throwIfAborted();
        try {
          await this.submissions.review(id, action, path);
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, error: e.message });
        }
      }
      if (action === 'approve' && results.some(result => result.ok)) await this.refreshLibrary();
      return results;
    })();
    this.reviewTasks.add(task);
    try { return await task; }
    finally {
      this.reviewTasks.delete(task);
      for (const { id } of files) this.reviewing.delete(id);
    }
  }
  // Serve the isolated upload bundle, public limits and raw upload route, not configuration or private operator assets.
  listen(port) {
    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); }
      catch { return json(res, 400, { error: 'Invalid request' }); }
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'GET' && (url.pathname === '/catalog' || url.pathname.startsWith('/download/'))) {
        try {
          if (url.pathname === '/catalog') return json(res, 200, this.catalog.list(url.searchParams));
          const task = this.catalog.download(url.pathname.slice(10), res);
          this.uploadTasks.add(task);
          try {
            const code = await task;
            if (code) json(res, code, { error: code === 404 ? 'Not found' : 'Download temporarily unavailable' });
          } finally { this.uploadTasks.delete(task); }
        } catch {
          if (res.headersSent) res.destroy();
          else json(res, 503, { error: 'Library temporarily unavailable' });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/limits') {
        const c = this.limits();
        return json(res, 200, {
          enabled: c.enabled,
          destinations: c.destinations,
          maxBatchMB: c.limitBatchSize ? c.maxBatchMB : null,
          maxFileMB: c.limitFileSize ? c.maxFileMB : null,
        });
      }
      if (url.pathname === '/submission' || url.pathname.startsWith('/submission/')) {
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res,403,{error:'Cross-origin upload denied'});
        if (this.controller.signal.aborted) return json(res,503,{error:'Submission service unavailable'});
        const task = this.submissions.request(req,url.pathname)
          .then(result => json(res,200,result))
          .catch(e => {
            if (!e.status) this.lastUploadError = e.message;
            json(res,e.status || 503,{error:e.status ? e.message : 'Contribution library unavailable'});
          });
        this.uploadTasks.add(task);
        try { await task; } finally { this.uploadTasks.delete(task); }
        return;
      }
      if (
        req.method === 'GET' &&
        (url.pathname === '/' || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
      ) {
        const name = url.pathname === '/' ? 'upload.html' : url.pathname.slice(1);
        const type = url.pathname === '/' ? 'text/html' : publicTypes[path.extname(name)];
        if (!type) return json(res, 404, { error: 'Not found' });
        try {
          const data = await fs.readFile(path.join(this.publicDir, name));
          res.writeHead(200, {
            'Content-Type': type,
            'Cache-Control':
              url.pathname === '/' ? 'no-cache' : 'public, max-age=31536000, immutable',
          });
          return res.end(data);
        } catch {
          return json(res, url.pathname === '/' ? 503 : 404, {
            error: 'Upload page assets unavailable',
          });
        }
      }
      json(res, 404, { error: 'Not found' });
    });
    server.requestTimeout = 3600000;
    server.headersTimeout = 15000;
    server.maxConnections = 16;
    server.listen(port, '0.0.0.0');
    return server;
  }
}
