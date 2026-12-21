// Each submission (a batch of files) has one client-held bearer capability;
// only its digest is stored. Files arrive over tus (server/public/tus.mjs).
// Committed offsets advance after the selected library has flushed the bytes.
import { createHash, randomUUID } from 'node:crypto';
import { submissionManifest, proposedPath, contributionFilename } from './manifest.mjs';
import { treePath } from '../library/tree.mjs';
import { assertLibraryItemPath } from '../storage/paths.mjs';
import { stagedFile, appendBlock } from '../jobs/primitives.mjs';
import { createTables } from '../store.mjs';

const operatorDestination = (value) => value === '' ? '' : assertLibraryItemPath(value);
export const hash = value => createHash('sha256').update(value).digest('hex');
// A contributor's name for announcements: one short line, or none.
const contributorName = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
// Bytes are written to the library in blocks of at most this size.
const BLOCK = 8 * 1024 * 1024;
// At most this many blocks are held in memory and written at once.
const WRITERS = 4;

function failure(status, message) {
  return Object.assign(Error(message), { status });
}

export class Submissions {
  constructor(owner) {
    this.owner = owner;
    this.db = owner.store.db;
    this.writing = new Set();
    this.waiting = [];
    this.creating = 0;
    createTables(this.db, `
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY, folder TEXT NOT NULL, root_id TEXT NOT NULL,
        root_key TEXT NOT NULL, root_identity TEXT NOT NULL, destination TEXT NOT NULL, created INTEGER NOT NULL,
        operator INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS submission_files (
        id TEXT PRIMARY KEY, submission TEXT NOT NULL, relative TEXT NOT NULL, size INTEGER NOT NULL,
        token TEXT NOT NULL, identity TEXT, received INTEGER NOT NULL DEFAULT 0,
        review_path TEXT, review_error TEXT, state TEXT NOT NULL DEFAULT 'uploading',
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

  // One file's committed offset, for a tus HEAD or PATCH.
  upload(id) {
    return this.db.prepare('SELECT id,submission,size,received,state FROM submission_files WHERE id=?').get(id);
  }

  // A tus creation: one more file in the batch named by the bearer token. The
  // batch takes the destination of its first file. An operator file may go to
  // any writable folder, has no contributor limits and is approved on arrival.
  async add(batch, id, { destination = '', path, by }, size, operator = false) {
    const limits = operator ? { enabled: true, destinations: [{ path: operatorDestination(destination), subfolders: true }] }
      : this.owner.limits();
    if (!limits.enabled) throw failure(403, 'Contributions are disabled');
    const check = () => {
      const old = this.db.prepare('SELECT folder,operator FROM submissions WHERE id=?').get(batch);
      if (old && (old.folder !== destination || !!old.operator !== operator)) throw failure(409, 'This batch uploads to another folder');
      const files = old ? this.db.prepare('SELECT relative AS path,size FROM submission_files WHERE submission=?').all(batch) : [];
      try { submissionManifest({ destination, files: [...files, { path, size }] }, limits); }
      catch (e) { throw failure(400, e.message); }
      return old;
    };
    let resolved;
    if (!check()) {
      if (this.creating >= 4) throw failure(429, 'Submission service busy');
      this.creating++;
      try { resolved = await this.owner.publications.resolve(destination, operator); }
      catch (e) { throw failure(503, e.message); }
      finally { this.creating--; }
      if (size > resolved.info.free) throw failure(507, 'Insufficient space in the contribution library');
    }
    // No await from here on: the checks and the inserts see the same rows.
    const old = check();
    const active = this.db.prepare("SELECT count(*) AS count FROM submission_files WHERE state IN ('uploading','pending','publishing')").get().count;
    if (active >= 10000) throw failure(429, 'Submission queue full');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!old) {
        const { root, adapter, info, relative } = resolved;
        this.db.prepare('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?)')
          .run(batch, destination, root.id, adapter.key, info.identity, relative, Date.now(), operator ? 1 : 0);
        const name = contributorName(by);
        if (name && !operator) this.db.prepare('INSERT INTO contributors VALUES(?,?)').run(batch, name);
      }
      this.db.prepare('INSERT INTO submission_files(id,submission,relative,size,token) VALUES(?,?,?,?,?)')
        .run(id, batch, proposedPath(path), size, randomUUID());
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // A tus PATCH body: written in blocks as it arrives. Bytes before a dropped
  // connection stay committed; the client resumes from the returned offset.
  async write(id, stream, offset) {
    let parts = [], length = 0, cut = null;
    try {
      for await (const chunk of stream) {
        parts.push(chunk);
        length += chunk.length;
        while (length >= BLOCK) {
          const all = Buffer.concat(parts);
          offset = await this.append(id, all.subarray(0, BLOCK), offset);
          parts = [all.subarray(BLOCK)];
          length = parts[0].length;
        }
      }
    } catch (e) {
      if (e.status) throw e;
      cut = e;
    }
    if (length) offset = await this.append(id, Buffer.concat(parts), offset);
    if (cut) throw cut;
    return offset;
  }

  // Wait for one of the WRITERS slots.
  async slot() {
    while (this.writing.size >= WRITERS) await new Promise((resolve) => this.waiting.push(resolve));
  }

  async append(fileId, bytes, offset) {
    const file = this.db.prepare(`SELECT f.*,s.root_id,s.root_key,s.root_identity,s.operator
      FROM submission_files f JOIN submissions s ON s.id=f.submission WHERE f.id=?`).get(fileId);
    if (!file) throw failure(404, 'Upload not found');
    if (file.state !== 'uploading' || offset !== file.received) throw failure(409, 'Upload offset changed');
    if (offset + bytes.length > file.size) throw failure(400, 'More bytes than the file size');
    if (this.writing.has(fileId)) throw failure(423, 'This file is being written');
    await this.slot();
    this.writing.add(fileId);
    let reservation;
    try {
      let opened;
      try { opened = await this.owner.publications.open(file); }
      catch (e) { throw failure(503, e.message); }
      const { adapter } = opened;
      const signal = this.owner.controller.signal;
      reservation = await this.owner.storage.reservePublication(() => adapter.info(file.root_identity), bytes.length, { signal });
      const stage = { identity: file.root_identity, token: file.token, fileIdentity: file.identity };
      const call = stagedFile(adapter, stage, signal);
      if (!stage.fileIdentity) {
        stage.fileIdentity = file.identity = (await call('pending-create')).identity;
        this.db.prepare('UPDATE submission_files SET identity=? WHERE id=?').run(file.identity, fileId);
      }
      const written = await appendBlock(call, bytes, offset, file.size, reservation.minimum);
      if (written.identity !== file.identity || written.size !== offset + bytes.length) throw Error('Unexpected library acknowledgement');
      const state = written.size === file.size ? 'pending' : 'uploading';
      this.db.prepare('UPDATE submission_files SET received=?,state=? WHERE id=?').run(written.size, state, fileId);
      if (state === 'pending' && file.operator) this.approve(fileId);
      else if (state === 'pending') this.announce('arrived', fileId, file.relative);
      return written.size;
    } finally {
      reservation?.release();
      this.writing.delete(fileId);
      this.waiting.shift()?.();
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
}
