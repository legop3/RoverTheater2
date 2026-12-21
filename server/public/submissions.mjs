// Uploaded files. Each arrives in one plain HTTP PUT and is written as it
// arrives into a staged file in the hidden pending area of the library behind
// its folder (server/jobs/primitives.mjs). Public files wait there for review;
// operator files publish on arrival. A failed upload leaves nothing behind.
import { randomUUID } from 'node:crypto';
import { proposedPath, contributionFilename, checkUpload } from './manifest.mjs';
import { treePath } from '../library/tree.mjs';
import { assertLibraryItemPath } from '../storage/paths.mjs';
import { stagedFile, appendBlock, blocks } from '../jobs/primitives.mjs';
import { createTables } from '../store.mjs';

const operatorDestination = (value) => value === '' ? '' : assertLibraryItemPath(value);
// A contributor's name for announcements: one short line, or none.
const contributorName = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
// Uploads written at once; more wait for the client to try again.
const UPLOADS = 16;

function failure(status, message) {
  return Object.assign(Error(message), { status });
}

export class Submissions {
  constructor(owner) {
    this.owner = owner;
    this.db = owner.store.db;
    // Files being written, reviewed or previewed.
    this.writing = new Set();
    createTables(this.db, `
      CREATE TABLE IF NOT EXISTS submission_files (
        id TEXT PRIMARY KEY, folder TEXT NOT NULL, root_id TEXT NOT NULL, root_key TEXT NOT NULL,
        root_identity TEXT NOT NULL, destination TEXT NOT NULL, relative TEXT NOT NULL, size INTEGER NOT NULL,
        token TEXT NOT NULL, identity TEXT, received INTEGER NOT NULL DEFAULT 0,
        review_path TEXT, review_error TEXT, state TEXT NOT NULL DEFAULT 'uploading',
        contributor TEXT, operator INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS submission_file_state ON submission_files(state);
    `);
  }

  protectsPath(root, relative) {
    return !!this.db.prepare(`SELECT 1 FROM (
      SELECT CASE WHEN destination='' THEN '' ELSE destination || '/' END ||
        coalesce(review_path,relative) AS target
      FROM submission_files WHERE root_id=? AND state IN ('uploading','pending','publishing')
    ) WHERE target=? OR instr(target,? || '/')=1 LIMIT 1`).get(root,relative,relative);
  }

  pendingIn(rootId) {
    return !!this.db.prepare(`SELECT 1 FROM submission_files
        WHERE root_id=? AND state IN ('uploading','pending','publishing','rejecting') LIMIT 1`).get(rootId) ||
      !!this.db.prepare(`SELECT 1 FROM jobs WHERE kind='review' AND scope=? AND (state IN ('queued','running')
        OR (state='failed' AND retry_at>0)) LIMIT 1`).get(rootId);
  }

  // One file from a PUT body of size bytes, into folder at path. An operator
  // file may go to any writable folder, has no contributor limits and is
  // approved on arrival. Returns the file's id once it is in the library.
  async receive(body, { folder = '', path, by }, size, operator = false) {
    const limits = operator ? { enabled: true, destinations: [{ path: operatorDestination(folder), subfolders: true }] }
      : this.owner.limits();
    if (!limits.enabled) throw failure(403, 'Contributions are disabled');
    let relative;
    try { relative = checkUpload({ folder, path, size }, limits); }
    catch (e) { throw failure(400, e.message); }
    if (this.db.prepare("SELECT count(*) AS n FROM submission_files WHERE state IN ('uploading','pending','publishing')").get().n >= 10000)
      throw failure(429, 'Too many uploads waiting for review');
    if (this.writing.size >= UPLOADS) throw failure(503, 'Too many uploads at once. Try again shortly.');
    const id = randomUUID();
    this.writing.add(id);
    let resolved, stage;
    try {
      try { resolved = await this.owner.publications.resolve(folder, operator); }
      catch (e) { throw failure(503, e.message); }
      const { root, adapter, info } = resolved;
      if (size > info.free) throw failure(507, 'Insufficient space in the contribution library');
      stage = { identity: info.identity, token: randomUUID(), fileIdentity: null, adapter };
      this.db.prepare(`INSERT INTO submission_files(id,folder,root_id,root_key,root_identity,destination,relative,size,token,contributor,operator,created)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, folder, root.id, adapter.key, info.identity, resolved.relative, relative, size,
        stage.token, operator ? null : contributorName(by) || null, operator ? 1 : 0, Date.now());
      const signal = this.owner.controller.signal;
      const call = stagedFile(adapter, stage, signal);
      stage.fileIdentity = (await call('pending-create')).identity;
      this.db.prepare('UPDATE submission_files SET identity=? WHERE id=?').run(stage.fileIdentity, id);
      const cut = blocks(size, async (bytes, offset) => {
        const reservation = await this.owner.storage.reservePublication(() => adapter.info(info.identity), bytes.length, { signal });
        try {
          const written = await appendBlock(call, bytes, offset, size, reservation.minimum);
          if (written.size !== offset + bytes.length) throw Error('Unexpected library acknowledgement');
        } finally { reservation.release(); }
        this.db.prepare('UPDATE submission_files SET received=? WHERE id=?').run(offset + bytes.length, id);
      });
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        if (chunk.length > size) throw failure(400, 'More bytes than the file size');
        await cut.push(chunk);
      }
      try { cut.end(); } catch { throw failure(400, 'Upload incomplete'); }
    } catch (e) {
      // Nothing of a failed upload is kept.
      if (stage?.fileIdentity) await stagedFile(stage.adapter, stage)('pending-clean').catch(() => {});
      this.db.prepare('DELETE FROM submission_files WHERE id=?').run(id);
      throw e;
    } finally {
      this.writing.delete(id);
    }
    this.db.prepare("UPDATE submission_files SET state='pending' WHERE id=?").run(id);
    if (operator) this.approve(id);
    else this.announce('arrived', id, relative);
    return id;
  }

  // A failed approval leaves the file pending for review in place, with the reason.
  // Finished public uploads waiting for review, by their path in the library tree.
  ghosts() {
    const mounts = new Map(this.owner.store.config().roots.filter((r) => r.enabled).map((r) => [r.id, r.mount || '']));
    return this.db.prepare(`SELECT root_id,destination,coalesce(review_path,relative) AS relative,size,contributor AS who
      FROM submission_files WHERE operator=0 AND state IN ('pending','publishing')`).all()
      .filter((r) => mounts.has(r.root_id))
      .map((r) => ({ name: treePath(mounts.get(r.root_id), [r.destination, r.relative].filter(Boolean).join('/')), size: r.size, who: r.who || null }));
  }

  // Tell the rooms about a contribution, by its folder in the library tree.
  announce(kind, fileId, relative) {
    const row = this.db.prepare('SELECT root_id,destination,contributor AS who FROM submission_files WHERE id=?').get(fileId);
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

  // Uploads in or below one tree folder (folder given), or all of them by page.
  operatorPage(query) {
    if (query.has('folder')) {
      const folder = query.get('folder');
      const under = (path) => !folder || path === folder || path.startsWith(folder + '/');
      const items = this.operatorFiles().filter((x) => ['uploading', 'pending'].includes(x.state) &&
        under(treePath(x.folder, x.name))).slice(0, 1000);
      return { total: items.length, pageSize: 1000, offset: 0, items };
    }
    const offset = Number(query.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid review page');
    const total = this.db.prepare('SELECT count(*) AS n FROM submission_files').get().n;
    return { total, pageSize: 100, offset, items: this.operatorFiles(100, offset) };
  }

  // Destinations are shown as tree folders.
  operatorFiles(limit = -1, offset = 0) {
    const mounts = new Map(this.owner.store.config().roots.map(r => [r.id, r.mount || '']));
    return this.db.prepare(`SELECT id,coalesce(review_path,relative) AS name,size,received,state,review_error,created,
      destination,root_id AS destination_root FROM submission_files ORDER BY created DESC,rowid LIMIT ? OFFSET ?`).all(limit, offset)
      .map(row => ({ ...row, folder: treePath(mounts.get(row.destination_root) ?? '', row.destination) }));
  }

  hidden(rootId) {
    return this.db.prepare("SELECT destination,review_path FROM submission_files WHERE root_id=? AND state='publishing'").all(rootId)
      .map(row => [row.destination,row.review_path].filter(Boolean).join('/'));
  }

  async preview(fileId, consume, signal, range) {
    const file = this.db.prepare('SELECT * FROM submission_files WHERE id=?').get(fileId);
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
    return this.db.prepare(`SELECT id, relative, size, received, destination FROM submission_files
      WHERE state='uploading' ORDER BY rowid DESC LIMIT 50`).all();
  }

  row(fileId) {
    const row = this.db.prepare('SELECT * FROM submission_files WHERE id=?').get(fileId);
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
