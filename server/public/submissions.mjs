// Each submission has one client-held bearer capability. Store only its digest.
// Committed offsets advance after the selected library has flushed the bytes.
import { createHash, randomUUID } from 'node:crypto';
import { submissionManifest, proposedPath, contributionFilename } from './manifest.mjs';
import { treePath } from '../library/tree.mjs';
import { assertLibraryItemPath } from '../storage/paths.mjs';
import { stagedFile, appendBlock } from '../jobs/primitives.mjs';

const operatorDestination = (value) => value === '' ? '' : assertLibraryItemPath(value);
const hash = value => createHash('sha256').update(value).digest('hex');
// A contributor's name for announcements: one short line, or none.
const contributorName = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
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
        root_key TEXT NOT NULL, root_identity TEXT NOT NULL, destination TEXT NOT NULL, created INTEGER NOT NULL,
        operator INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS submission_files (
        id TEXT PRIMARY KEY, submission TEXT NOT NULL, relative TEXT NOT NULL, size INTEGER NOT NULL,
        token TEXT NOT NULL, identity TEXT, received INTEGER NOT NULL DEFAULT 0,
        review_path TEXT, review_error TEXT,
        last_offset INTEGER, last_digest TEXT, state TEXT NOT NULL DEFAULT 'uploading',
        UNIQUE(submission, relative)
      );
      CREATE INDEX IF NOT EXISTS submission_file_state ON submission_files(state);
      CREATE TABLE IF NOT EXISTS contributors (submission TEXT PRIMARY KEY, name TEXT NOT NULL);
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
      'SELECT id,relative AS path,size,received,state FROM submission_files WHERE submission=? ORDER BY rowid'
    ).all(id) };
  }

  // An operator submission may go to any writable folder, has no contributor
  // limits, and each file is approved as soon as it has arrived.
  async create(id, input, operator = false) {
    const limits = operator ? { enabled: true, destinations: [{ path: operatorDestination(input?.destination), subfolders: true }] }
      : this.owner.limits();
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
      try { resolved = await this.owner.publications.resolve(manifest.destination, operator); }
      catch (e) { throw failure(503, e.message); }
      const { root, adapter, info, relative } = resolved;
      if (manifest.total > info.free) throw failure(507, 'Insufficient space in the contribution library');
      if (existing()) return this.status(id);
      const active = this.db.prepare("SELECT count(*) AS count FROM submission_files WHERE state IN ('uploading','pending','publishing')").get().count;
      if (active + manifest.files.length > 10000) throw failure(429, 'Submission queue full');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?)')
          .run(id, fingerprint, root.id, adapter.key, info.identity, relative, Date.now(), operator ? 1 : 0);
        const add = this.db.prepare('INSERT INTO submission_files(id,submission,relative,size,token) VALUES(?,?,?,?,?)');
        for (const file of manifest.files) add.run(randomUUID(), id, file.path, file.size, randomUUID());
        const name = contributorName(input?.name);
        if (name && !operator) this.db.prepare('INSERT INTO contributors VALUES(?,?)').run(id, name);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      return this.status(id);
    } finally { this.creating--; }
  }

  async append(id, fileId, req) {
    const file = this.db.prepare(`SELECT f.*,s.root_id,s.root_key,s.root_identity,s.operator
      FROM submission_files f JOIN submissions s ON s.id=f.submission WHERE s.id=? AND f.id=?`).get(id, fileId);
    if (!file) throw failure(404, 'Submission file unavailable');
    const size = Number(req.headers['content-length']);
    const rawOffset = req.headers['upload-offset'];
    const offset = Number(rawOffset);
    if (req.headers['content-type'] !== 'application/octet-stream' ||
        !Number.isSafeInteger(size) || size < 1 || size > chunkLimit ||
        !/^\d+$/.test(rawOffset ?? '') || !Number.isSafeInteger(offset) || offset + size > file.size)
      throw failure(400, 'Invalid chunk headers');
    const parts = [];
    for await (const part of req) parts.push(part);
    const bytes = Buffer.concat(parts);
    if (bytes.length !== size) throw failure(400, 'Incomplete chunk');
    const digest = hash(bytes);
    // A retried chunk that was already written.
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
      const stage = { identity: file.root_identity, token: file.token, fileIdentity: file.identity };
      const call = stagedFile(adapter, stage, signal);
      if (!stage.fileIdentity) {
        stage.fileIdentity = file.identity = (await call('pending-create')).identity;
        this.db.prepare('UPDATE submission_files SET identity=? WHERE id=?').run(file.identity, fileId);
      }
      const written = await appendBlock(call, bytes, offset, file.size, reservation.minimum);
      if (written.identity !== file.identity || written.size !== offset + size) throw Error('Unexpected library acknowledgement');
      const state = written.size === file.size ? 'pending' : 'uploading';
      this.db.prepare('UPDATE submission_files SET received=?,last_offset=?,last_digest=?,state=? WHERE id=?')
        .run(written.size, offset, digest, state, fileId);
      if (state === 'pending' && file.operator) this.approve(fileId);
      else if (state === 'pending') this.announce('arrived', fileId, file.relative);
      return { received: written.size, state };
    } finally {
      reservation?.release();
      this.writing.delete(fileId);
    }
  }

  // A failed approval leaves the file pending for review in place, with the reason.
  // Finished public uploads waiting for review, by their path in the library tree.
  ghosts() {
    const mounts = new Map(this.owner.store.config().roots.filter((r) => r.enabled).map((r) => [r.id, r.mount || '']));
    return this.db.prepare(`SELECT s.root_id,s.destination,coalesce(f.review_path,f.relative) AS relative,f.size,c.name AS who
      FROM submission_files f JOIN submissions s ON s.id=f.submission LEFT JOIN contributors c ON c.submission=s.id
      WHERE s.operator=0 AND f.state IN ('pending','publishing')`).all()
      .filter((r) => mounts.has(r.root_id))
      .map((r) => ({ name: treePath(mounts.get(r.root_id), [r.destination, r.relative].filter(Boolean).join('/')), size: r.size, who: r.who || null }));
  }

  // Tell the rooms about a contribution, by its folder in the library tree.
  announce(kind, fileId, relative) {
    const row = this.db.prepare(`SELECT s.root_id,s.destination,c.name AS who FROM submission_files f JOIN submissions s ON s.id=f.submission
      LEFT JOIN contributors c ON c.submission=s.id WHERE f.id=?`).get(fileId);
    const announcements = this.owner.announcements;
    if (!row || !announcements) return;
    const mount = this.owner.store.config().roots.find((r) => r.id === row.root_id)?.mount || '';
    const parts = relative.split('/'), name = parts.pop();
    const folder = treePath(mount, [row.destination, ...parts].filter(Boolean).join('/'));
    if (kind === 'arrived') announcements.arrived(row.who, folder, name);
    else announcements.approved(folder, name);
  }

  approve(fileId) {
    queueMicrotask(() => this.owner.review(fileId, 'approve').catch((e) =>
      this.db.prepare('UPDATE submission_files SET review_error=? WHERE id=?').run(e.message, fileId)));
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
      const {adapter}=await this.owner.publications.open(file);
      await stagedFile(adapter,{identity:file.root_identity,token:file.token,fileIdentity:file.identity},signal)('pending-read',
        {size:file.size,offset:range?.start ?? 0,count:range?.length ?? file.size},{consume:stream=>consume(stream,file)});
    }finally{this.writing.delete(fileId);}
  }

  // Uploads still arriving, for the Activity view.
  uploading() {
    return this.db.prepare(`SELECT f.id, f.relative, f.size, f.received, s.destination FROM submission_files f
      JOIN submissions s ON s.id=f.submission WHERE f.state='uploading' ORDER BY f.rowid DESC LIMIT 50`).all();
  }

  row(fileId) {
    const row=this.db.prepare(`SELECT f.*,s.destination,s.root_id,s.root_identity,s.root_key,s.operator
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

  async request(req, pathname, operator = false) {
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
      return this.create(id, input, operator);
    }
    const file = /^\/submission\/([a-f0-9-]{36})$/.exec(pathname);
    if (file && req.method === 'PUT') return this.append(id, file[1], req);
    throw failure(404, 'Unknown submission request');
  }
}
