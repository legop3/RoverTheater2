// Separate public upload service. Uploads are quarantined until operator approval; the public listener has no operator API or access to arbitrary files.

import http from 'node:http';
import fs from 'node:fs/promises';
import { createWriteStream, mkdirSync, statSync } from 'node:fs';
import { pipeline, finished } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID,createHash } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {ContributionPublications} from './contribution-publications.mjs';
const exec = promisify(execFile);
const extensions = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
// Decode the browser filename and reject path traversal, control characters and unsupported file types.
export function uploadName(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 900) throw Error('Invalid filename');
  const name = decodeURIComponent(raw).normalize('NFC');
  if (
    name.length > 200 ||
    name !== path.basename(name) ||
    /[\\/\x00-\x1f\x7f]/.test(name) ||
    name.startsWith('.') ||
    !extensions.has(path.extname(name).slice(1).toLowerCase())
  )
    throw Error('Select a supported audio or video file');
  return name;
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
  constructor(store, dir, { publicDir = path.resolve('dist-upload') } = {}) {
    this.store = store;
    this.publicDir = publicDir;
    this.dir = path.resolve(dir, 'contributions');
    this.active = false;
    this.reviewing = new Set();
    this.reviewTasks = new Set();
    this.uploadTasks = new Set();
    this.controller = new AbortController();
    this.lastRecovery=0;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS contributions(id TEXT PRIMARY KEY,name TEXT NOT NULL,size INTEGER NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,media_info TEXT,location TEXT)',
    );
    if (!store.db.prepare('PRAGMA table_info(contributions)').all().some((c) => c.name === 'location'))
      store.db.exec('ALTER TABLE contributions ADD COLUMN location TEXT');
    if(!store.db.prepare('PRAGMA table_info(contributions)').all().some(c=>c.name==='review_error'))
      store.db.exec('ALTER TABLE contributions ADD COLUMN review_error TEXT');
    this.publications=new ContributionPublications(this);
  }
  cfg() {
    return this.store.config().contributions;
  }
  get(id) {
    return this.store.db.prepare('SELECT * FROM contributions WHERE id=?').get(id);
  }
  list() {
    return this.store.db.prepare(`SELECT c.*,p.name AS published_name,p.root_id AS destination_root,p.phase AS publication_phase,p.cleanup_done
      FROM contributions c LEFT JOIN contribution_publications p ON p.id=c.id ORDER BY c.created DESC`).all()
      .map(x=>({...x,destination:x.destination_root?this.publications.label(x.destination_root):null}));
  }
  // Derive the disk filename from an internal ID, never from the uploader's filename.
  file(id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid contribution ID');
    const row = this.get(id);
    return row?.location?.startsWith('http://127.0.0.1:')?row.location:path.join(row?.location || this.dir, id + '.media');
  }
  // Expose only approved submissions to the original media index.
  approvedRows() {
    return this.store.db
      .prepare("SELECT * FROM contributions WHERE state='approved'")
      .all()
      .map((x) => ({
        root_id: 'contributions',
        relative: x.name,
        path: this.file(x.id),
        size: x.size,
        mtime: (()=>{try{return Math.trunc(statSync(this.file(x.id)).mtimeMs);}catch{return x.created;}})(),
      }));
  }
  // Count all retained bytes, including approved files that remain original sources.
  stats() {
    const rows = this.list();
    return {
      pending: rows.filter((x) => x.state === 'pending').length,
      approved: rows.filter(x=>x.state==='approved'||x.state==='published').length,
      published: rows.filter(x=>x.state==='published').length,
      publishedBytes: rows.filter(x=>x.state==='published').reduce((n,x)=>n+x.size,0),
      bytes: rows.filter(x=>x.state!=='published'||!x.cleanup_done).reduce((n,x)=>n+x.size,0),
      active: this.active,
      reviewing:this.reviewing.size,
    };
  }
  // Stream a single upload into a temporary file. Enforce request size, storage policy, physical space and deadline before making it pending.
  async upload(req, res) {
    const c = this.cfg();
    if (!c.enabled||this.controller.signal.aborted) return json(res, 403, { error: 'Contributions are disabled' });
    if (req.headers['sec-fetch-site'] === 'cross-site')
      return json(res, 403, { error: 'Cross-origin upload denied' });
    if (req.headers['content-type'] !== 'application/octet-stream')
      return json(res, 415, { error: 'Expected a raw media file' });
    if (this.active)
      return json(res, 429, { error: 'Another contribution is being uploaded; try again later' });
    let name;
    try {
      name = uploadName(req.headers['x-filename']);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    const size = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(size) || size <= 0 || (c.limitFileSize && size > c.maxFileMB * 1e6))
      return json(res, 413, { error: 'Missing or invalid file size' });
    this.active = true;
    this.uploadRequest=req;
    const id = randomUUID();
    let n = 0, release, tmp, dest, directory = this.dir;
    try {
      if (!this.storage)throw Error('Storage manager unavailable');
      {
        try {
          const allocation = await this.storage.allocate('contributions', size);
          directory = allocation.dir;
          release = allocation.release;
          if(this.storage.native(allocation.loc)){
            const remote=this.storage.remote, row=await remote.put(allocation.loc,'contributions',id,req,size,null,AbortSignal.timeout(3600000),release.trackRemote);
            try{this.store.db.prepare("INSERT INTO contributions(id,name,size,created,state,media_info,location) VALUES(?,?,?,?,'pending',NULL,?)").run(id,name,size,Date.now(),remote.url(row));}
            catch(e){await remote.remove(row).catch(()=>{});throw e;}
            return json(res,201,{id,state:'pending'});
          }
        } catch (e) { return json(res, 507, { error: e.message }); }
      }
      tmp = path.join(directory, id + '.part');
      release.trackFile?.(tmp);
      dest = path.join(directory, id + '.media');
      const dir = directory;
      const minimum = this.storage.state(this.storage.locationFor(dir)).diskReserve;
      let checked = 0;
      const bound = new Transform({
        transform(chunk, _, cb) {
          n += chunk.length;
          if (n > size) return cb(Error('Upload exceeded declared size'));
          if (n - checked < 64 * 1024 * 1024) return cb(null, chunk);
          checked = n;
          fs.statfs(dir).then(
            (d) =>
              d.bavail * d.bsize - chunk.length < minimum
                ? cb(Error('Insufficient free space'))
                : cb(null, chunk),
            cb,
          );
        },
      });
      // Prevent a stalled upload from reserving the only upload slot indefinitely.
      const timer = setTimeout(() => req.destroy(Error('Upload deadline exceeded')), 3600000);
      timer.unref();
      try {
        await pipeline(req, bound, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
      } finally {
        clearTimeout(timer);
      }
      if (n !== size) throw Error('Incomplete upload');
      await fs.rename(tmp, dest);
      release.trackFile?.(dest);
      try {
        this.store.db
          .prepare("INSERT INTO contributions(id,name,size,created,state,media_info,location) VALUES(?,?,?,?,'pending',NULL,?)")
          .run(id, name, size, Date.now(), directory);
      } catch (e) {
        await fs.unlink(dest).catch(() => {});
        throw e;
      }
      json(res, 201, { id, state: 'pending' });
    } catch (e) {
      if (tmp) await fs.unlink(tmp).catch(() => {});
      json(res, 400, { error: 'Upload incomplete or rejected' });
    } finally {
      release?.();
      this.active = false;
      this.uploadRequest=null;
    }
  }
  setReviewError(id,error){this.store.db.prepare('UPDATE contributions SET review_error=? WHERE id=?').run(error,id);}
  async removeQuarantine(row,missingOk=false,expectedHash=null,signal){
    const file=this.file(row.id),object=this.storage?.remote?.fromUrl(file);
    const release=this.storage?.beginRemoval(file);
    if(this.storage&&!release)throw Error('Quarantine is in use');
    try{
      if(!object&&file.startsWith('http://127.0.0.1:')){
        if(!missingOk)throw Error('Quarantine object unavailable');
        return;
      }
      if(!object){
        // A detached mount must not be mistaken for an already-removed
        // quarantine. Verify the configured storage boundary first.
        const loc=this.storage.locations().find(l=>l.enabled&&!this.storage.native(l)&&this.storage.paths(l).contributions===path.dirname(file));
        if(!loc)throw Error('Restore the quarantine storage location before cleanup');
        await this.storage.check(loc);
        const st=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT'&&missingOk)return null;throw e;});
        if(!st)return;
        if(!st.isFile()||st.isSymbolicLink()||await fs.realpath(file)!==file)
          throw Error('Quarantine location changed');
      }
      if(expectedHash){
        const h=createHash('sha256');let n=0;
        const stream=await this.storage.openPrepared(file,{signal});
        for await(const chunk of stream){n+=chunk.length;h.update(chunk);}
        await finished(stream);
        if(n!==row.size||h.digest('hex')!==expectedHash)throw Error('Quarantine bytes changed; refusing to remove');
      }
      if(object)await this.storage.remote.remove(object,{missingOk});
      else await fs.unlink(file);
    }finally{release?.();}
  }
  async downloadPath(row,signal){
    return row.state==='published'?this.publications.download(row,signal):this.file(row.id);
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
      for(const id of this.publications.pendingIds()){
        if(this.reviewing.has(id)||this.controller.signal.aborted)continue;
        this.reviewing.add(id);
        try{
          const before=this.get(id)?.state;
          await this.publications.recover(id,this.controller.signal);
          if(this.get(id)?.state!==before)await this.refreshLibrary();
        }catch(e){this.setReviewError(id,e.message);}
        finally{this.reviewing.delete(id);}
      }
    })().finally(()=>{this.recovery=null;});
    return this.recovery;
  }
  async close(){
    this.controller.abort(Error('Contribution service is closing'));
    this.uploadRequest?.destroy();
    await Promise.allSettled([...this.reviewTasks,...this.uploadTasks,this.recovery]);
  }
  // Serialize operator decisions for a given submission.
  async review(id, action) {
    if (this.reviewing.has(id)) throw Error('Contribution is already being reviewed');
    if(this.controller.signal.aborted)throw Error('Contribution service is closing');
    this.reviewing.add(id);
    const task=(async()=>{
      try{
        this.setReviewError(id,null);
        await this.reviewOne(id,action);
        if(action==='approve')await this.refreshLibrary();
      }catch(e){this.setReviewError(id,e.message);throw e;}
      finally{this.reviewing.delete(id);}
    })();
    this.reviewTasks.add(task);
    try{return await task;}finally{this.reviewTasks.delete(task);}
  }
  // Reject by deleting bytes or approve only after ffprobe confirms playable media.
  async reviewOne(id, action) {
    const row = this.store.db.prepare('SELECT * FROM contributions WHERE id=?').get(id);
    if (!row || row.state !== 'pending') throw Error('Contribution is not pending');
    if (action === 'reject') {
      await this.publications.beforeReject(row,this.controller.signal);
      await this.removeQuarantine(row);
      this.store.db.prepare('DELETE FROM contributions WHERE id=?').run(id);
      return;
    }
    if (action !== 'approve') throw Error('Unknown review action');
    // Untrusted uploads remain unpublished until a human approves them.
    // Probe using an explicit demuxer allowlist, not arbitrary playlist formats.
    const { stdout } = await exec(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        this.storage?.remote?.fromUrl(this.file(id))?'http,tcp':'file,pipe',
        '-format_whitelist',
        'mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,flac,wav,aac,mp4,m4a,3gp,3g2,mj2',
        '-show_entries',
        'format=format_name,duration:stream=codec_type,codec_name',
        '-of',
        'json',
        this.file(id),
      ],
      { timeout: 20000, maxBuffer: 65536 },
    );
    const media = JSON.parse(stdout);
    if (!media.streams?.some((s) => ['video', 'audio'].includes(s.codec_type)))
      throw Error('File does not contain supported media');
    if(this.cfg().destinationRoot||this.publications.get(id)){
      await this.publications.approve(row,media,this.controller.signal);
    }else{
      this.store.db.prepare("UPDATE contributions SET state='approved',media_info=? WHERE id=? AND state='pending'").run(JSON.stringify(media),id);
    }
  }
  // Serve the isolated upload bundle, public limits and raw upload route, not configuration or private operator assets.
  listen(port) {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'GET' && url.pathname === '/limits') {
        const c = this.cfg();
        return json(res, 200, {
          enabled: c.enabled,
          maxFileMB: c.limitFileSize ? c.maxFileMB : null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/upload'){
        const task=this.upload(req,res).catch(()=>json(res,500,{error:'Upload failed'}));
        this.uploadTasks.add(task);
        void task.finally(()=>this.uploadTasks.delete(task));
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
