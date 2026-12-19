import {linkSource} from './media-catalog.mjs';
import {readDigest,transferOriginal} from './library-transfer.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {assertLibraryItemPath} from './library-paths.mjs';
import {storageBoundary} from './storage-boundaries.mjs';
import {treePath} from './library/tree.mjs';

const contains = (base,name) => name === base || name.startsWith(base + '/');
const movable = root => root.path || root.smb || ['host','smb'].includes(root.remote?.protocol);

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

// Persist intent before the first rename. Never apply a journal entry to a
// different library, parent directory or replacement file after a restart.
export class LibraryOperations {
  constructor(library) {
    this.controller = new AbortController();
    this.library = library;
    this.db = library.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS library_operations (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, binding TEXT NOT NULL,
      plan TEXT NOT NULL, state TEXT NOT NULL, error TEXT, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_sources(
        operation TEXT NOT NULL,relative TEXT NOT NULL,cid TEXT NOT NULL,PRIMARY KEY(operation,relative))`);
  }

  record(root,binding,plan,state,error=null) {
    this.db.prepare(`INSERT INTO library_operations VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET plan=excluded.plan,state=excluded.state,
      error=excluded.error,updated=excluded.updated`).run(plan.token,root,binding,
      JSON.stringify(plan),state,error,Date.now());
  }

  list(root,offset=0) {
    const rows = this.db.prepare(`SELECT id,plan,state,error,updated FROM library_operations
      WHERE root=? ORDER BY (state IN ('complete','cancelled')),updated DESC,rowid DESC LIMIT 51 OFFSET ?`).all(root,offset);
    return {more:rows.length>50,items:rows.slice(0,50).map(({plan,...row}) => {
      const {source,destination,action,directory,targetRoot,phase,bytes,size,fileIdentity} = JSON.parse(plan);
      const canDiscard = row.state==='failed' && !!targetRoot && !!fileIdentity && ['copying','publishing'].includes(phase);
      return {...row,source,destination,action,directory,targetRoot,phase,bytes,size,canDiscard};
    })};
  }

  start({root,source,destination,version,action,confirmation,targetRoot}) {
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
    if (targetRoot && !/\.(mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(destination))
      throw Error('Choose a supported media filename');
    const token = randomUUID();
    return this.execute(root,{action,token,source,destination,version,targetRoot});
  }

  discard(id, confirmation) {
    const row = this.db.prepare("SELECT * FROM library_operations WHERE id=? AND state='failed'").get(id);
    if (!row) throw Error('Only a failed transfer can be discarded');
    const plan = JSON.parse(row.plan);
    if (!plan.targetRoot || !['copying','publishing','discarding'].includes(plan.phase) ||
        !plan.fileIdentity || !plan.targetIdentity || !plan.targetKey)
      throw Error('No removable staging file for this operation');
    if (confirmation !== plan.source) throw Error('Confirm the source path before discarding the staged copy');
    return this.discardStage(row,plan);
  }

  discardStage(row,plan) {
    return this.library.mutate(plan.targetRoot,async target=>{
      if (!target.root.writable || target.key!==plan.targetKey)
        throw Error('Restore the original destination library to discard the staged copy');
      const info=await target.info(plan.targetIdentity);
      if (info.identity!==plan.targetIdentity) throw Error('Destination identity changed');
      // Journal before unlink. Recovery must never restart an abandoned copy.
      plan.phase='discarding';
      this.record(row.root,row.binding,plan,'running');
      try {
        await target.call('pending-clean',{identity:plan.targetIdentity,token:plan.token,
          fileIdentity:plan.fileIdentity},{signal:this.controller.signal});
        this.db.prepare('DELETE FROM operation_sources WHERE operation=?').run(plan.token);
        plan.phase='discarded';
        this.record(row.root,row.binding,plan,'cancelled');
        return {id:plan.token,state:'cancelled'};
      } catch(error) {
        if (!this.controller.signal.aborted) this.record(row.root,row.binding,plan,'failed',error.message);
        throw error;
      }
    });
  }

  resume(id,restore=false) {
    const row = this.db.prepare('SELECT * FROM library_operations WHERE id=?').get(id);
    if (!row || (restore ? row.state !== 'trashed' : !['running','failed'].includes(row.state)))
      throw Error('Operation is unavailable. Refresh the folder.');
    const plan = JSON.parse(row.plan);
    if (plan.phase==='discarding') return this.discardStage(row,plan);
    if (restore) Object.assign(plan,{action:'restore',targetRoot:undefined,destination:plan.source,targetParent:plan.sourceParent});
    return this.execute(row.root,plan,row.binding);
  }

  recover() {
    if (this.library.mutating) return;
    const row = this.db.prepare("SELECT id FROM library_operations WHERE state='running' LIMIT 1").get();
    if (!row) return;
    return this.resume(row.id).catch(error => {
      this.db.prepare("UPDATE library_operations SET state='failed',error=? WHERE id=? AND state='running'")
        .run(error.message,row.id);
    });
  }

  async reconcile(root,plan) {
    const candidates = this.db.prepare(`SELECT s.relative,s.cid,c.hash,c.size FROM operation_sources s
      JOIN catalog_content c ON c.cid=s.cid WHERE s.operation=? AND c.verified=1`).all(plan.token);
    if (!candidates.length) return;
    const index = new Map(this.library.rows.filter(row=>row.root_id===root).map(row=>[row.relative,row]));
    for (const previous of candidates) {
      const dest = plan.destination + previous.relative.slice(plan.source.length);
      const row = index.get(dest);
      if (!row || row.size !== previous.size) continue;
      const digest = await readDigest(this.library,row,this.controller.signal);
      if (digest === previous.hash) {
        linkSource(this.db,row,previous.cid);
        row.cid = previous.cid;
      }
    }
    this.db.prepare('DELETE FROM operation_sources WHERE operation=?').run(plan.token);
  }

  execute(root,plan,binding) {
    const changing = plan.targetRoot ? [] : [plan.source,plan.destination].filter(Boolean);
    return this.library.mutate(root,async fs => {
      if (plan.targetRoot) {
        this.library.checkPendingPath(root,plan.source);
        this.library.checkPendingPath(plan.targetRoot,plan.destination);
      }
      if (!movable(fs.root) || !fs.root.writable) throw Error('This library cannot safely move files');
      if (binding && fs.key !== binding) throw Error('Restore the original library to continue');
      if (plan.action !== 'restore') validateScope(this.library.store.config(),fs.root,plan.source);
      const info = await fs.info(plan.identity);
      if (!binding) {
        plan.identity = info.identity;
        Object.assign(plan,await fs.planMove(plan.targetRoot ? {...plan,action:'trash'} : plan));
      }
      if (!binding) this.db.prepare(`INSERT OR IGNORE INTO operation_sources
        SELECT ?,relative,cid FROM catalog_sources WHERE root_id=? AND cid IS NOT NULL
        AND (relative=? OR instr(relative,? || '/')=1)`).run(plan.token,root,plan.source,plan.source);
      this.record(root,fs.key,plan,'running');
      try {
        if (plan.targetRoot) {
          await transferOriginal(this.library,fs,plan,()=>this.record(root,fs.key,plan,'running'),this.controller.signal);
          this.record(root,fs.key,plan,'trashed');
          return {id:plan.token,state:'moved'};
        }
        const result = await fs.call('library-relocate',plan);
        const state = plan.action === 'trash' ? 'trashed' : 'complete';
        if (state === 'trashed') this.record(root,fs.key,{...plan,revision:result.revision},state);
        return {id:plan.token,state};
      } catch (error) {
        if (!this.controller.signal.aborted) this.record(root,fs.key,plan,'failed',error.message);
        throw error;
      }
    },changing,async result => {
      if (result.state !== 'complete') return;
      try {
        await this.reconcile(root,plan);
        this.db.prepare("UPDATE library_operations SET state='complete',error=NULL WHERE id=?").run(plan.token);
      } catch(error) {
        this.db.prepare("UPDATE library_operations SET state='failed',error=? WHERE id=?")
          .run('Check destination: '+error.message,plan.token);
        throw error;
      }
    });
  }
}
