// Each submission has one client-held bearer capability. Store only its digest.
// Committed offsets advance after the selected library has flushed the bytes.
import { createHash, randomUUID } from 'node:crypto';
import { submissionManifest, proposedPath, contributionFilename } from './submission-manifest.mjs';
import { isContributionFolder, treePath } from './library/tree.mjs';

// A review that cannot succeed by retrying waits for the operator.
const final = message => Object.assign(Error(message), { retry: false });
const hash = value => createHash('sha256').update(value).digest('hex');
const chunkLimit = 8 * 1024 * 1024;

function failure(status, message) {
  return Object.assign(Error(message), { status });
}

export class Submissions {
  constructor(owner) {
    this.owner = owner;
    this.db = owner.store.db;
    this.writing = new Set();
    this.creating = 0;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL, root_id TEXT NOT NULL,
        root_key TEXT NOT NULL, root_identity TEXT NOT NULL, destination TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submission_files (
        id TEXT PRIMARY KEY, submission TEXT NOT NULL, relative TEXT NOT NULL, size INTEGER NOT NULL,
        token TEXT NOT NULL, identity TEXT, received INTEGER NOT NULL DEFAULT 0,
        prefix TEXT NOT NULL DEFAULT '', review_path TEXT, review_error TEXT,
        last_offset INTEGER, last_digest TEXT, state TEXT NOT NULL DEFAULT 'uploading',
        UNIQUE(submission, relative)
      );
      CREATE INDEX IF NOT EXISTS submission_file_state ON submission_files(state);
    `);
  }

  protectsPath(root, relative) {
    return !!this.db.prepare(`SELECT 1 FROM (
      SELECT CASE WHEN s.destination='' THEN '' ELSE s.destination || '/' END ||
        coalesce(f.review_path,f.relative) AS target
      FROM submission_files f JOIN submissions s ON s.id=f.submission
      WHERE s.root_id=? AND f.state IN ('uploading','pending','publishing')
    ) WHERE target=? OR instr(target,? || '/')=1 LIMIT 1`).get(root,relative,relative);
  }

  pendingIn(rootId) {
    return this.creating || this.writing.size ||
      !!this.db.prepare(`SELECT 1 FROM submission_files f JOIN submissions s ON s.id=f.submission
        WHERE s.root_id=? AND f.state IN ('uploading','pending','publishing','rejecting') LIMIT 1`).get(rootId) ||
      !!this.db.prepare(`SELECT 1 FROM jobs WHERE kind='review' AND scope=? AND (state IN ('queued','running')
        OR (state='failed' AND retry_at>0)) LIMIT 1`).get(rootId);
  }

  status(id) {
    if (!this.db.prepare('SELECT 1 FROM submissions WHERE id=?').get(id))
      throw failure(404, 'Submission unavailable');
    return { chunkLimit, files: this.db.prepare(
      'SELECT id,relative AS path,size,received,prefix,state FROM submission_files WHERE submission=? ORDER BY rowid'
    ).all(id) };
  }

  async create(id, input) {
    const limits = this.owner.limits();
    if (!limits.enabled) throw failure(403, 'Contributions are disabled');
    let manifest;
    try { manifest = submissionManifest(input, limits); }
    catch (e) { throw failure(400, e.message); }
    const fingerprint = hash(JSON.stringify(manifest));
    const existing = () => {
      const old = this.db.prepare('SELECT manifest_hash FROM submissions WHERE id=?').get(id);
      if (old && old.manifest_hash !== fingerprint) throw failure(409, 'Submission manifest already set');
      return !!old;
    };
    if (existing()) return this.status(id);
    if (this.creating >= 4) throw failure(429, 'Submission service busy');
    this.creating++;
    try {
      let resolved;
      try { resolved = await this.owner.publications.resolve(manifest.destination); }
      catch (e) { throw failure(503, e.message); }
      const { root, adapter, info, relative } = resolved;
      if (manifest.total > info.free) throw failure(507, 'Insufficient space in the contribution library');
      if (existing()) return this.status(id);
      const active = this.db.prepare("SELECT count(*) AS count FROM submission_files WHERE state IN ('uploading','pending','publishing')").get().count;
      if (active + manifest.files.length > 10000) throw failure(429, 'Submission queue full');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO submissions VALUES(?,?,?,?,?,?,?)')
          .run(id, fingerprint, root.id, adapter.key, info.identity, relative, Date.now());
        const add = this.db.prepare('INSERT INTO submission_files(id,submission,relative,size,token) VALUES(?,?,?,?,?)');
        for (const file of manifest.files) add.run(randomUUID(), id, file.path, file.size, randomUUID());
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      return this.status(id);
    } finally { this.creating--; }
  }

  async append(id, fileId, req) {
    const file = this.db.prepare(`SELECT f.*,s.root_id,s.root_key,s.root_identity
      FROM submission_files f JOIN submissions s ON s.id=f.submission WHERE s.id=? AND f.id=?`).get(id, fileId);
    if (!file) throw failure(404, 'Submission file unavailable');
    const size = Number(req.headers['content-length']);
    const rawOffset = req.headers['upload-offset'];
    const offset = Number(rawOffset);
    const digest = req.headers['upload-checksum'];
    if (req.headers['content-type'] !== 'application/octet-stream' ||
        !Number.isSafeInteger(size) || size < 1 || size > chunkLimit ||
        !/^\d+$/.test(rawOffset ?? '') || !Number.isSafeInteger(offset) || offset + size > file.size ||
        typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))
      throw failure(400, 'Invalid chunk headers');
    if (file.last_offset === offset && file.last_digest === digest && offset + size === file.received)
      return { received: file.received, state: file.state };
    if (file.state !== 'uploading' || offset !== file.received) throw failure(409, 'Refresh the committed upload offset');
    if (this.writing.has(fileId) || this.writing.size >= 4) throw failure(429, 'Another upload is in progress');
    this.writing.add(fileId);
    let reservation;
    try {
      let opened;
      try { opened = await this.owner.publications.open(file); }
      catch (e) { throw failure(503, e.message); }
      const { adapter } = opened;
      const signal = this.owner.controller.signal;
      reservation = await this.owner.storage.reservePublication(() => adapter.info(file.root_identity), size, { signal });
      const params = { identity: file.root_identity, token: file.token };
      if (!file.identity) {
        const stage = await adapter.call('pending-create', params, {signal});
        this.db.prepare('UPDATE submission_files SET identity=? WHERE id=?').run(stage.identity, fileId);
        file.identity = stage.identity;
      }
      const written = await adapter.call('pending-append', {...params, fileIdentity:file.identity,
        length:size, total:file.size, offset, digest, minimum:reservation.minimum}, {source:req,size,signal});
      if (written.identity !== file.identity || written.size !== offset + size) throw Error('Unexpected library acknowledgement');
      const state = written.size === file.size ? 'pending' : 'uploading';
      this.db.prepare('UPDATE submission_files SET received=?,prefix=?,last_offset=?,last_digest=?,state=? WHERE id=?')
        .run(written.size, hash(file.prefix + digest), offset, digest, state, fileId);
      return { received: written.size, state };
    } finally {
      reservation?.release();
      this.writing.delete(fileId);
    }
  }

  operatorPage(query) {
    // Uploads waiting in or below one tree folder, for review in place.
    if (query.has('folder')) {
      const folder = query.get('folder');
      const under = (path) => !folder || path === folder || path.startsWith(folder + '/');
      const items = this.operatorFiles().filter((x) => ['uploading', 'pending'].includes(x.state) &&
        under(treePath(x.folder, x.name))).slice(0, 1000);
      return { total: items.length, pageSize: 1000, offset: 0, batch: '', items };
    }
    const batch = query.get('batch') || '';
    if (batch && !/^[0-9a-f]{64}$/.test(batch)) throw Error('Invalid submission batch');
    const offset = Number(query.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid review page');
    const pageSize = batch ? 1000 : 100;
    const total = this.db.prepare("SELECT count(*) AS n FROM submission_files WHERE ?='' OR submission=?")
      .get(batch,batch).n;
    return {total,pageSize,offset,batch,items:this.operatorFiles(batch,pageSize,offset)};
  }

  // Destinations are shown as tree folders.
  operatorFiles(batch='',limit=-1,offset=0) {
    const mounts = new Map(this.owner.store.config().roots.map(r => [r.id, r.mount || '']));
    return this.db.prepare(`SELECT f.id,f.submission AS batch,coalesce(f.review_path,f.relative) AS name,
      f.size,f.received,f.state,f.review_error,s.created,s.destination,s.root_id AS destination_root
      FROM submission_files f JOIN submissions s ON s.id=f.submission
      WHERE ?='' OR f.submission=? ORDER BY s.created DESC,s.rowid DESC,f.rowid
      LIMIT ? OFFSET ?`).all(batch,batch,limit,offset)
      .map(row => ({ ...row, folder: treePath(mounts.get(row.destination_root) ?? '', row.destination) }));
  }

  hidden(rootId) {
    return this.db.prepare(`SELECT s.destination,f.review_path FROM submission_files f JOIN submissions s
      ON s.id=f.submission WHERE s.root_id=? AND f.state='publishing'`).all(rootId)
      .map(row => [row.destination,row.review_path].filter(Boolean).join('/'));
  }

  async preview(fileId, consume, signal, range) {
    const file=this.db.prepare(`SELECT f.*,s.root_id,s.root_key,s.root_identity FROM submission_files f
      JOIN submissions s ON s.id=f.submission WHERE f.id=?`).get(fileId);
    if(!file || file.state!=='pending') throw Error('Pending media unavailable');
    if(this.writing.has(fileId)) throw Error('Submission file is in use');
    this.writing.add(fileId);
    try{
      const {adapter,info}=await this.owner.publications.open(file);
      await adapter.call('pending-read',{identity:info.identity,token:file.token,fileIdentity:file.identity,size:file.size,
        offset:range?.start ?? 0,count:range?.length ?? file.size},
        {signal,consume:stream=>consume(stream,file)});
    }finally{this.writing.delete(fileId);}
  }

  // Uploads still arriving, for the Activity view.
  uploading() {
    return this.db.prepare(`SELECT f.id, f.relative, f.size, f.received, s.destination FROM submission_files f
      JOIN submissions s ON s.id=f.submission WHERE f.state='uploading' ORDER BY f.rowid DESC LIMIT 50`).all();
  }

  row(fileId) {
    const row=this.db.prepare(`SELECT f.*,s.destination,s.root_id,s.root_identity,s.root_key
      FROM submission_files f JOIN submissions s ON s.id=f.submission WHERE f.id=?`).get(fileId);
    if (!row) throw Error('Unknown submission file');
    return row;
  }

  rename(fileId, newPath) {
    const row = this.row(fileId);
    if (row.state !== 'pending' || this.writing.has(fileId)) throw Error('Only pending files can be renamed');
    const relative = proposedPath(newPath);
    contributionFilename(relative.split('/').pop());
    this.db.prepare('UPDATE submission_files SET review_path=?,review_error=NULL WHERE id=?').run(relative,fileId);
  }

  // Approve or reject one file as a durable review job. A decision on a file
  // that is still pending replaces the job's earlier decision; a decision
  // already being carried out resumes where it stopped.
  async review(fileId, action, newPath) {
    if (action === 'rename') return this.rename(fileId, newPath);
    const row = this.row(fileId);
    const id = 'review:' + fileId;
    this.owner.jobs.create('review', { file: fileId }, { id, scope: row.root_id });
    await this.owner.jobs.run(id, job => {
      if (['uploading','pending'].includes(this.row(fileId).state))
        job.data = { file: fileId, action, path: newPath ?? null };
    });
  }

  async runReview(job, ctx) {
    const { file: fileId, action } = job.data;
    const row = this.row(fileId);
    if (this.writing.has(fileId)) throw Error('The submission file is in use');
    this.writing.add(fileId);
    try {
      const {root,adapter}=await this.owner.publications.open(row);
      const params={identity:row.root_identity, token:row.token, fileIdentity:row.identity};
      const call=(op,extra={})=>adapter.call(op,{...params,...extra},{signal:ctx.signal});
      if(row.state==='published'){
        await call('pending-clean');
        return;
      }
      if(action==='reject'){
        if(!['uploading','pending','rejecting'].includes(row.state)) throw final('Cannot reject this submission file');
        this.db.prepare("UPDATE submission_files SET state='rejecting' WHERE id=?").run(fileId);
        if(row.identity) await call('pending-clean');
        this.db.prepare("UPDATE submission_files SET state='rejected',review_error=NULL WHERE id=?").run(fileId);
        return;
      }
      if(action!=='approve'|| !['pending','publishing'].includes(row.state)) throw final('File is unavailable for approval');
      const relative = proposedPath(row.state==='publishing' ? row.review_path : job.data.path ?? row.review_path ?? row.relative);
      const parts=relative.split('/');
      const name=contributionFilename(parts.pop());
      const folder=[row.destination,...parts].filter(Boolean).join('/');
      if(row.state==='pending'){
        if(!isContributionFolder(this.owner.store.config().folders,treePath(root.mount,row.destination)))
          throw Error('Destination is no longer exposed');
        const verified=await call('pending-inspect');
        if(verified.size!==row.size || verified.identity!==row.identity) throw Error('Pending file changed');
        const parent=await call('pending-folder',{folder,createFrom:0});
        Object.assign(job.data,{hash:verified.hash,parent:parent.identity});
        ctx.save();
        this.db.prepare(`UPDATE submission_files SET state='publishing',review_path=?,review_error=NULL WHERE id=?`)
          .run(relative,fileId);
      }
      try{
        await call('pending-publish',{name,folder,parentIdentity:job.data.parent,digest:job.data.hash,size:row.size});
      }catch(e){
        if(e.code==='EEXIST') this.db.prepare("UPDATE submission_files SET state='pending' WHERE id=?").run(fileId);
        throw e;
      }
      this.db.prepare("UPDATE submission_files SET state='published',review_error=NULL WHERE id=?").run(fileId);
      await call('pending-clean');
    }catch(e){
      this.db.prepare('UPDATE submission_files SET review_error=? WHERE id=?').run(e.message,fileId);
      // Nothing was carried out yet: the operator decides again.
      if (['uploading','pending'].includes(this.row(fileId).state)) e.retry = false;
      throw e;
    }finally{this.writing.delete(fileId);}
  }

  async request(req, pathname) {
    const match = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
    if (!match) throw failure(401, 'Submission capability required');
    const id = hash(match[1]);
    if (pathname === '/submission' && req.method === 'GET') return this.status(id);
    if (pathname === '/submission' && req.method === 'POST') {
      if (req.headers['content-type'] !== 'application/json') throw failure(415, 'Expected a submission manifest');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 262144) throw failure(413, 'Submission manifest too large');
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks)); }
      catch { throw failure(400, 'Invalid submission manifest'); }
      return this.create(id, input);
    }
    const file = /^\/submission\/([a-f0-9-]{36})$/.exec(pathname);
    if (file && req.method === 'PUT') return this.append(id, file[1], req);
    throw failure(404, 'Unknown submission request');
  }
}
