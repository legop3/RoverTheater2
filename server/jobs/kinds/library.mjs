import {createHash,randomUUID} from 'node:crypto';
import {Writable} from 'node:stream';
import path from 'node:path';
import {linkSource} from '../../library/catalog.mjs';
import {streamOriginal} from '../../library/reader.mjs';
import {assertLibraryItemPath, isMediaName} from '../../storage/paths.mjs';
import {storageBoundary, canWrite} from '../../storage/remote.mjs';
import {treePath} from '../../library/tree.mjs';
import {Jobs} from '../runner.mjs';
import {appendBlock,bindLibrary,blocks,openBound,publishStaged,stagedFile} from '../primitives.mjs';

// Read an original, hashing it; onBlock(bytes, offset) receives it in write blocks.
export async function readDigest(library,row,signal,onBlock) {
  const digest = createHash('sha256');
  const cut = onBlock && blocks(row.size,onBlock);
  const sink = new Writable({write(chunk,encoding,done) {
    digest.update(chunk);
    (cut ? cut.push(chunk) : Promise.resolve()).then(()=>done(),done);
  }});
  await streamOriginal(library,row,sink,{signal,allowed:()=>!signal.aborted});
  return digest.digest('hex');
}

// A copy is never enough to authorize removing an original. Verify bytes
// through the destination's normal reader after committing its catalog row.
async function transferOriginal(library,source,plan,save,signal) {
  const target = await library.filesystem(plan.targetRoot);
  if (!target.root.writable || (plan.targetKey && target.key !== plan.targetKey))
    throw Error('Restore the writable destination library to continue');
  const info = await target.info(plan.stage?.identity);
  plan.stage ??= {identity:info.identity,token:plan.token};
  const call = stagedFile(target,plan.stage,signal);
  const parts = plan.destination.split('/');
  const name = parts.pop(), folder = parts.join('/');
  const indexed = (id,relative) => library.rows.find(row=>row.root_id===id && row.relative===relative);
  if (!plan.phase) {
    if (plan.directory) throw Error('Select a media file for transfer between libraries');
    const parent = await call('pending-folder',{folder,createFrom:parts.length});
    Object.assign(plan,{targetKey:target.key,parent:parent.identity,phase:'copying'});
    save();
  }
  if (plan.phase === 'copying') {
    const row = indexed(source.root.id,plan.source);
    if (!row || row.size !== plan.size || row.mtime !== plan.mtime) throw Error('Source changed or offline. Rescan the library.');
    // Journaled blocks were flushed before the offset advanced. A partial
    // unacknowledged tail is overwritten by the next append. Publication
    // hashes the entire staged object against a fresh read of the original.
    const checkpoint = plan.bytes || 0;
    if (checkpoint) {
      const staged = await call('pending-stat');
      if (staged.size < checkpoint || staged.size > row.size)
        throw Error('Staged transfer changed. Original retained.');
    }
    const remaining = row.size-checkpoint;
    const held = remaining ? await library.storage.reservePublication(
      ()=>target.info(info.identity),remaining,{signal}) : null;
    try {
      if (!plan.stage.fileIdentity) {
        plan.stage.fileIdentity = (await call('pending-create')).identity;
        save();
      }
      plan.digest = await readDigest(library,row,signal,async (bytes,offset) => {
        if (offset+bytes.length <= checkpoint) return;
        if (offset < checkpoint) throw Error('Transfer checkpoint is not on a block boundary');
        await appendBlock(call,bytes,offset,row.size,held.minimum);
        plan.bytes = offset+bytes.length;
        save();
      });
      plan.phase = 'publishing';
      save();
    } finally { held?.release(); }
  }
  if (plan.phase === 'publishing') {
    await publishStaged(call,{name,folder,parent:plan.parent,digest:plan.digest,size:plan.size});
    plan.phase = 'published';
    save();
  }
  if (plan.phase === 'published') {
    await library.pending;
    await library.scan();
    const row = indexed(target.root.id,plan.destination);
    if (!row || row.size !== plan.size || await readDigest(library,row,signal) !== plan.digest)
      throw Error('Destination verification failed. Original retained.');
    const known = library.store.db.prepare('SELECT cid FROM catalog_content WHERE hash=? AND size=?')
      .get(plan.digest,plan.size);
    if (known) {
      linkSource(library.store.db,row,known.cid);
      row.cid = known.cid;
    }
    const release = library.storage.beginLibraryChange(source.root,plan.source);
    try {
      signal.throwIfAborted();
      const moved = await source.call('library-relocate',{...plan,action:'trash'},{signal});
      plan.revision = moved.revision;
      plan.phase = 'cleanup';
      save();
    } finally { release(); }
  }
  await call('pending-clean');
  plan.phase = 'finished';
}

const contains = (base,name) => name === base || name.startsWith(base + '/');

function validateScope(config,root,source) {
  const boundary = storageBoundary(root);
  for (const other of config.roots) {
    if (other.id === root.id) continue;
    const nested = storageBoundary(other);
    if (nested.space !== boundary.space) continue;
    if (contains(path.posix.join(boundary.folder,source),nested.folder))
      throw Error('Detach the nested library before moving this folder');
  }
  // Folders that receive new files keep their place until their setting moves.
  const moving = treePath(root.mount, source).toLowerCase();
  for (const folder of config.folders || []) {
    if (!folder.contributions && !folder.replays) continue;
    if (contains(moving, folder.path.toLowerCase()))
      throw Error('Change the contribution or replay folder setting before moving this folder');
  }
}

// Library file operations run as durable jobs. The plan is persisted before the
// first rename. A job is never applied to a different library, parent
// directory or replacement file after a restart.
//
// Outcome shown to the operator: complete, trashed (restorable), or for a
// transfer between libraries, trashed with the source in private trash.
export class LibraryOperations {
  constructor(library, jobs = new Jobs(library.store.db)) {
    Object.assign(this, { library, jobs, db: library.store.db });
    this.db.exec(`CREATE TABLE IF NOT EXISTS operation_sources(
      operation TEXT NOT NULL,relative TEXT NOT NULL,cid TEXT NOT NULL,PRIMARY KEY(operation,relative))`);
    jobs.register('library', {
      run: (job, ctx) => job.data.action === 'copy' ? this.copy(job, ctx)
        : job.data.phase === 'discarding' ? this.discardStage(job, ctx) : this.execute(job, ctx),
      ready: () => !library.mutating && !library.pending && library.lastScan > 0,
      describe: (job) => this.describe(job),
      act: (job, action, { confirmation }) => action === 'discard' ? this.discard(job.id, confirmation)
        : action === 'cancel' ? this.cancel(job.id) : this.resume(job.id, action === 'restore'),
    });
  }

  // How the Activity view shows a library job and what it may offer.
  describe({ state, data }) {
    const { destination, action, targetRoot, phase, bytes, size, stage, outcome } = data;
    const source = data.source ?? data.entry.relative;
    const verb = { move: targetRoot ? 'Transfer' : 'Move', trash: 'Delete', restore: 'Restore', copy: 'Copy' }[action] || 'Change';
    const actions = state === 'failed' ? ['retry'] : [];
    if (action === 'copy' && ['running', 'failed'].includes(state) && !['cleanup', 'finished'].includes(phase)) actions.push('cancel');
    if (state === 'failed' && targetRoot && stage?.fileIdentity && ['copying', 'publishing', 'discarding'].includes(phase))
      actions.push('discard');
    if (state === 'done' && outcome === 'trashed') actions.push('restore');
    return { title: verb + ' ' + source, detail: destination ? 'to ' + destination : outcome || null,
      bytes: bytes ?? null, size: size ?? null, actions, confirm: actions.includes('discard') ? source : null };
  }

  start({root,source,destination,version,action,confirmation,targetRoot,entry}) {
    if (action === 'copy') return this.startCopy(root,entry,destination);
    assertLibraryItemPath(source);
    if (targetRoot != null && (typeof targetRoot !== 'string' || !targetRoot))
      throw Error('Choose a destination library');
    if (targetRoot === root || action !== 'move') targetRoot = undefined;
    if (action === 'trash') {
      if (confirmation !== source) throw Error('Confirm the exact path to delete');
      destination = undefined;
    } else if (action === 'move') {
      assertLibraryItemPath(destination);
      if (!targetRoot && contains(source,destination)) throw Error('Choose a different destination outside the selected item');
    } else throw Error('Unknown library operation');
    if (targetRoot && !isMediaName(destination))
      throw Error('Choose a supported media filename');
    const token = randomUUID();
    this.jobs.create('library',{action,token,source,destination,version,targetRoot},{id:token,scope:root});
    // A request rejected before anything was planned leaves no history.
    return this.jobs.run(token).catch(error => {
      if (!this.jobs.get(token)?.data.binding) this.jobs.remove(token);
      throw error;
    });
  }

  // Copy a file held elsewhere into a library here (PLAN.md 1.4 Library item 5a).
  // It runs in the background; Activity shows it.
  async startCopy(id,entry,destination) {
    assertLibraryItemPath(destination);
    if (!isMediaName(destination)) throw Error('Choose a supported media filename');
    if (entry?.kind !== 'entry' || typeof entry.relative !== 'string' || !Number.isSafeInteger(entry.size) || entry.size <= 0)
      throw Error('Choose a file to copy');
    const root = this.library.store.config().roots.find(r=>r.id===id);
    if (!root?.enabled || !canWrite(root) || !root.writable) throw Error('Choose a writable library');
    this.library.checkPendingPath(id,destination);
    const binding = await bindLibrary(root), token = randomUUID();
    const {relative,size,cid,prefer} = entry;
    this.jobs.create('library',{action:'copy',token,entry:{kind:'entry',relative,size,cid:cid||null,prefer},
      destination,size,binding,stage:{identity:binding.identity,token}},{id:token,scope:id});
    this.jobs.run(token).catch(()=>{});
    return {id:token,state:'copying'};
  }

  // Like a replay: staged in the bound destination without holding the library
  // lock, read through library.open, checked against the SHA-256 known for its
  // CID, and published without replacing. Cancel removes the staged file.
  async copy(job,{signal,save}) {
    const plan = job.data, library = this.library;
    const root = library.store.config().roots.find(r=>r.id===job.scope);
    const {adapter,info} = await openBound(root,plan.binding,'Restore the destination library to continue');
    const call = stagedFile(adapter,plan.stage,signal);
    const parts = plan.destination.split('/'), name = parts.pop(), folder = parts.join('/');
    if (plan.phase === 'discarding') {
      if (plan.stage.fileIdentity) await call('pending-clean');
      job.state = 'cancelled';
      return;
    }
    if (!plan.phase) {
      plan.parent = (await call('pending-folder',{folder,createFrom:0})).identity;
      plan.stage.fileIdentity = (await call('pending-create')).identity;
      plan.phase = 'copying';
      save();
    }
    if (plan.phase === 'copying') {
      const checkpoint = plan.bytes || 0;
      if (checkpoint && (await call('pending-stat')).size < checkpoint) throw Error('Staged copy changed');
      const opened = await library.open(plan.entry,{signal});
      try {
        if (!opened.url.startsWith('http://127.0.0.1:')) throw Error('This file is already in a library here');
        const held = checkpoint < plan.size
          ? await library.storage.reservePublication(()=>adapter.info(info.identity),plan.size-checkpoint,{signal}) : null;
        try {
          const response = await fetch(opened.url,{signal,redirect:'error'});
          if (response.status !== 200 || Number(response.headers.get('content-length')) !== plan.size) {
            await response.body?.cancel();
            throw Error('Source unavailable or size changed');
          }
          const digest = createHash('sha256');
          const cut = blocks(plan.size,async (bytes,offset) => {
            digest.update(bytes);
            if (offset+bytes.length <= checkpoint) return;
            await appendBlock(call,bytes,offset,plan.size,held.minimum);
            plan.bytes = offset+bytes.length;
            save();
          });
          for await (const bytes of response.body) await cut.push(bytes);
          cut.end();
          plan.digest = digest.digest('hex');
        } finally { held?.release(); }
        plan.cid = opened.cid || plan.entry.cid;
      } finally { opened.release?.(); }
      const known = plan.cid && library.store.db.prepare('SELECT hash FROM catalog_content WHERE cid=?').get(plan.cid);
      if (known && known.hash !== plan.digest) throw Error('The copy does not match its content ID');
      plan.phase = 'publishing';
      save();
    }
    if (plan.phase === 'publishing') {
      await publishStaged(call,{name,folder,parent:plan.parent,digest:plan.digest,size:plan.size});
      plan.phase = 'cleanup';
      save();
    }
    await call('pending-clean');
    Object.assign(plan,{phase:'finished',outcome:'complete'});
    await library.pending;
    await library.scan();
    const row = library.rows.find(r=>r.root_id===job.scope && r.relative===plan.destination);
    const known = plan.cid && library.store.db.prepare('SELECT 1 FROM catalog_content WHERE cid=? AND hash=?').get(plan.cid,plan.digest);
    if (row && known) { linkSource(library.store.db,row,plan.cid); row.cid = plan.cid; }
  }

  async cancel(id) {
    await this.jobs.stop(id);
    return this.jobs.run(id,job=>{ job.data.phase = 'discarding'; });
  }

  // Abandon a failed transfer between libraries: remove only its staged copy.
  discard(id, confirmation) {
    const job = this.jobs.get(id);
    const plan = job?.kind === 'library' && job.state === 'failed' && job.data;
    if (!plan) throw Error('Only a failed transfer can be discarded');
    if (!plan.targetRoot || !['copying','publishing','discarding'].includes(plan.phase) ||
        !plan.stage?.fileIdentity || !plan.targetKey)
      throw Error('No removable staging file for this operation');
    if (confirmation !== plan.source) throw Error('Confirm the source path before discarding the staged copy');
    return this.jobs.run(id, job => { job.data.phase = 'discarding'; });
  }

  discardStage(job, ctx) {
    const plan = job.data;
    return this.library.mutate(plan.targetRoot,async target=>{
      if (!target.root.writable || target.key!==plan.targetKey)
        throw Error('Restore the original destination library to discard the staged copy');
      const info=await target.info(plan.stage.identity);
      if (info.identity!==plan.stage.identity) throw Error('Destination identity changed');
      await stagedFile(target,plan.stage,ctx.signal)('pending-clean');
      this.db.prepare('DELETE FROM operation_sources WHERE operation=?').run(plan.token);
      plan.phase='discarded';
      job.state='cancelled';
      return {id:plan.token,state:'cancelled'};
    });
  }

  resume(id,restore=false) {
    const job = this.jobs.get(id);
    const ok = job?.kind === 'library' && (restore ? job.state === 'done' && job.data.outcome === 'trashed'
      : ['running','failed'].includes(job.state));
    if (!ok) throw Error('Operation is unavailable. Refresh the folder.');
    return this.jobs.run(id, job => {
      if (restore) Object.assign(job.data,{action:'restore',targetRoot:undefined,
        destination:job.data.source,targetParent:job.data.sourceParent});
      delete job.data.outcome;
    });
  }

  async reconcile(root,plan,signal) {
    const candidates = this.db.prepare(`SELECT s.relative,s.cid,c.hash,c.size FROM operation_sources s
      JOIN catalog_content c ON c.cid=s.cid WHERE s.operation=?`).all(plan.token);
    if (!candidates.length) return;
    const index = new Map(this.library.rows.filter(row=>row.root_id===root).map(row=>[row.relative,row]));
    for (const previous of candidates) {
      const dest = plan.destination + previous.relative.slice(plan.source.length);
      const row = index.get(dest);
      if (!row || row.size !== previous.size) continue;
      const digest = await readDigest(this.library,row,signal);
      if (digest === previous.hash) {
        linkSource(this.db,row,previous.cid);
        row.cid = previous.cid;
      }
    }
    this.db.prepare('DELETE FROM operation_sources WHERE operation=?').run(plan.token);
  }

  execute(job, ctx) {
    const root = job.scope, plan = job.data;
    const changing = plan.targetRoot ? [] : [plan.source,plan.destination].filter(Boolean);
    return this.library.mutate(root,async fs => {
      if (plan.targetRoot) {
        this.library.checkPendingPath(root,plan.source);
        this.library.checkPendingPath(plan.targetRoot,plan.destination);
      }
      if (!canWrite(fs.root) || !fs.root.writable) throw Error('This library cannot safely move files');
      if (plan.binding && fs.key !== plan.binding) throw Error('Restore the original library to continue');
      if (plan.action !== 'restore') validateScope(this.library.store.config(),fs.root,plan.source);
      const info = await fs.info(plan.identity);
      if (!plan.binding) {
        plan.identity = info.identity;
        Object.assign(plan,await fs.planMove(plan.targetRoot ? {...plan,action:'trash'} : plan));
        this.db.prepare(`INSERT OR IGNORE INTO operation_sources
          SELECT ?,relative,cid FROM catalog_sources WHERE root_id=? AND cid IS NOT NULL
          AND (relative=? OR instr(relative,? || '/')=1)`).run(plan.token,root,plan.source,plan.source);
        plan.binding = fs.key;
        ctx.save();
      }
      if (plan.targetRoot) {
        await transferOriginal(this.library,fs,plan,ctx.save,ctx.signal);
        plan.outcome = 'trashed';
        return {id:plan.token,state:'moved'};
      }
      const result = await fs.call('library-relocate',plan);
      if (plan.action === 'trash') {
        Object.assign(plan,{revision:result.revision,outcome:'trashed'});
        return {id:plan.token,state:'trashed'};
      }
      plan.outcome = 'complete';
      return {id:plan.token,state:'complete'};
    },changing,async result => {
      if (result.state !== 'complete') return;
      try { await this.reconcile(root,plan,ctx.signal); }
      catch(error) { throw Error('Check destination: '+error.message); }
    });
  }
}
