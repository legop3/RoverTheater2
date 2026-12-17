// Durable approval-to-original publication. SQLite records ownership before
// destination writes; the quarantined original is never released on failure.
import {randomUUID,createHash} from 'node:crypto';
import {ContributionDestination,rootKey,supportedDestination,safePublicationName,destinationLabel} from './contribution-destination.mjs';

const same=(file,j,size)=>file&&file.identity===j.stage_identity&&file.size===size&&file.hash===j.hash;
export class ContributionPublications {
  constructor(owner){
    this.owner=owner;this.store=owner.store;this.db=this.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS contribution_publications (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, root_key TEXT NOT NULL,
      identity TEXT NOT NULL, token TEXT NOT NULL, name TEXT NOT NULL,
      hash TEXT NOT NULL, media_info TEXT NOT NULL, stage_identity TEXT,
      phase TEXT NOT NULL, final_mtime INTEGER, cleanup_done INTEGER NOT NULL DEFAULT 0
    ); CREATE INDEX IF NOT EXISTS contribution_publication_root ON contribution_publications(root_id,name);
    CREATE INDEX IF NOT EXISTS contribution_publication_hash ON contribution_publications(hash,phase);`);
  }
  get(id){return this.db.prepare('SELECT * FROM contribution_publications WHERE id=?').get(id);}
  root(id,key){
    const root=this.store.config().roots.find(r=>r.id===id&&r.enabled);
    if(!root||!supportedDestination(root)||key&&rootKey(root)!==key)
      throw Error('Contribution destination was removed, disabled or changed. Restore the selected folder to recover this approval.');
    return root;
  }
  label(id){
    const root=this.store.config().roots.find(r=>r.id===id);
    return root?destinationLabel(root):'Unavailable media folder';
  }
  current(j){
    if(this.owner.cfg().destinationRoot!==j.root_id)
      throw Error('Contribution destination selection changed. Retry approval after recovery.');
    return this.root(j.root_id,j.root_key);
  }
  binding(){
    const raw=this.db.prepare("SELECT value FROM settings WHERE key='contribution-destination-binding'").get();
    return raw?JSON.parse(raw.value):null;
  }
  bind(binding){
    if(binding)this.db.prepare("INSERT INTO settings VALUES('contribution-destination-binding',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(binding));
    else this.db.prepare("DELETE FROM settings WHERE key='contribution-destination-binding'").run();
  }
  // The operator opts into one concrete folder. Capture its identity at
  // selection time so a removed drive cannot redirect later approvals.
  async validateConfig(next,previous){
    const id=next.contributions.destinationRoot,oldId=previous.contributions.destinationRoot;
    const root=next.roots.find(r=>r.id===id),old=previous.roots.find(r=>r.id===oldId);
    const changed=id!==oldId||!!root!==!!old||(root&&old&&(rootKey(root)!==rootKey(old)||root.enabled!==old.enabled));
    if(changed&&this.owner.reviewing.size)throw Error('Cannot change the contribution destination during approval');
    if(!id)return null;
    if(!changed)return this.binding();
    // Allow disabling/removing a selected folder, but never convert that
    // selection to managed-only storage implicitly.
    if(!root?.enabled){
      if(id!==oldId)throw Error('Select an enabled attached media folder');
      return this.binding();
    }
    const adapter=new ContributionDestination(root),info=await adapter.info();
    if(this.owner.reviewing.size)throw Error('Cannot change the contribution destination during approval');
    return {root_id:id,root_key:adapter.key,identity:info.identity};
  }
  async selected(){
    const id=this.owner.cfg().destinationRoot;
    if(!id)throw Error('No contribution destination selected');
    const root=this.root(id),adapter=new ContributionDestination(root),binding=this.binding();
    if(binding&&(binding.root_id!==id||binding.root_key!==adapter.key))
      throw Error('Contribution destination changed. Reselect the folder in Settings.');
    const info=await adapter.info(binding?.identity);
    if(!binding)this.bind({root_id:id,root_key:adapter.key,identity:info.identity});
    return {root,adapter,info};
  }
  async quarantineHash(row,signal){
    const file=this.owner.file(row.id),release=this.owner.storage.acquireLease(file);
    try{
      let n=0;const h=createHash('sha256');
      for await(const chunk of await this.owner.storage.openPrepared(file,{signal})){
        signal?.throwIfAborted();n+=chunk.length;if(n>row.size)throw Error('Quarantined upload size changed');h.update(chunk);
      }
      if(n!==row.size)throw Error('Quarantined upload is incomplete');
      return h.digest('hex');
    }finally{release();}
  }
  async final(j,adapter,size,signal){
    if(!j.stage_identity)return null;
    const stat=await adapter.stat(j,j.name,false,signal);
    if(!stat||stat.identity!==j.stage_identity)return null;
    const verified=await adapter.stat(j,j.name,true,signal);
    if(!same(verified,j,size))throw Error('Published contribution failed checksum verification; quarantine retained');
    return verified;
  }
  commit(row,j,stat){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare("UPDATE contribution_publications SET phase='committed',final_mtime=? WHERE id=?").run(stat.mtime,row.id);
      this.db.prepare("UPDATE contributions SET state='published',media_info=?,review_error=NULL WHERE id=? AND state='pending'").run(j.media_info,row.id);
      this.db.prepare("UPDATE catalog_content SET retention='contribution' WHERE verified=1 AND hash=? AND size=?").run(j.hash,row.size);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  async cleanup(row,j,adapter,signal,verified=null){
    if(j.cleanup_done)return;
    if(!verified)verified=await this.final(j,adapter,row.size,signal);
    if(!verified)throw Error('Permanent contribution file is unavailable; retaining quarantine');
    await adapter.clean(j,signal);
    // This operation only removes the old quarantine, not the attached
    // original. An interrupted cleanup is retried after verification.
    await this.owner.removeQuarantine(row,true,j.hash,signal);
    this.db.prepare('UPDATE contribution_publications SET cleanup_done=1 WHERE id=?').run(row.id);
    this.owner.setReviewError(row.id,null);
  }
  async completed(row,j,adapter,signal){
    const stat=await this.final(j,adapter,row.size,signal);
    if(!stat)return false;
    if(row.state==='pending')this.commit(row,j,stat);
    try{await this.cleanup(row,this.get(row.id),adapter,signal,stat);}
    catch(e){this.owner.setReviewError(row.id,'Published; quarantine cleanup pending: '+e.message);}
    return true;
  }
  async discardUnpublished(j,adapter,signal){
    const stage=await adapter.stat(j,'',false,signal);
    if(j.stage_identity&&!stage)
      throw Error('Publication outcome is uncertain. Restore the original destination and file before retrying; quarantine retained.');
    await adapter.clean(j,signal);
    this.db.prepare('DELETE FROM contribution_publications WHERE id=?').run(j.id);
  }
  async approve(row,media,signal){
    let j=this.get(row.id),adapter,release,sourceRelease;
    try{
      if(j){
        adapter=new ContributionDestination(this.root(j.root_id,j.root_key));
        if(await this.completed(row,j,adapter,signal))return;
        // An uncommitted stage cannot be redirected to a different root.
        // Reconcile and discard only the owned hidden file before retry.
        await this.discardUnpublished(j,adapter,signal);
        j=null;
      }
      if(!this.owner.cfg().destinationRoot){
        this.db.prepare("UPDATE contributions SET state='approved',media_info=? WHERE id=? AND state='pending'").run(JSON.stringify(media),row.id);
        return;
      }
      const selected=await this.selected();
      adapter=selected.adapter;
      const hash=await this.quarantineHash(row,signal);
      j={id:row.id,root_id:selected.root.id,root_key:adapter.key,identity:selected.info.identity,
        token:randomUUID(),name:safePublicationName(row.name,row.id),hash,media_info:JSON.stringify(media),stage_identity:null,phase:'staging'};
      // Never claim a pre-existing hidden staging filename.
      if(await adapter.stat(j,'',false,signal))throw Error('Publication staging name collision; retry approval');
      if(await adapter.stat(j,j.name,false,signal))j.name=safePublicationName(row.name,j.token,true);
      if(await adapter.stat(j,j.name,false,signal))throw Error('Contribution destination filename collision; retry approval');
      this.current(j);
      const reservation=await this.owner.storage.reservePublication(()=>adapter.info(j.identity),row.size,{signal,observe:async()=>{
        const stage=await adapter.stat(j,'',false,signal);
        if(stage)return stage.allocated;
        if(j.stage_identity){
          const final=await adapter.stat(j,j.name,false,signal);
          if(final?.identity===j.stage_identity)return final.allocated;
        }
        return 0;
      }});
      release=reservation.release;
      this.db.prepare('INSERT INTO contribution_publications(id,root_id,root_key,identity,token,name,hash,media_info,stage_identity,phase) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(j.id,j.root_id,j.root_key,j.identity,j.token,j.name,j.hash,j.media_info,null,j.phase);
      const file=this.owner.file(row.id);
      sourceRelease=this.owner.storage.acquireLease(file);
      this.current(j);signal?.throwIfAborted();
      try{
        await adapter.stage(j,await this.owner.storage.openPrepared(file,{signal}),row.size,reservation.minimum,signal);
      }catch(e){
        // Exclusive creation explicitly rejected the token. We do not
        // own that file and recovery must never remove it.
        if(e.code==='EEXIST')this.db.prepare('DELETE FROM contribution_publications WHERE id=?').run(j.id);
        throw e;
      }
      const staged=await adapter.stat(j,'',true,signal);
      if(!staged||staged.size!==row.size||staged.hash!==j.hash)throw Error('Destination staging checksum mismatch');
      j.stage_identity=staged.identity;j.phase='ready';
      this.db.prepare("UPDATE contribution_publications SET stage_identity=?,phase='ready' WHERE id=?").run(j.stage_identity,row.id);
      this.current(j);await adapter.info(j.identity);signal?.throwIfAborted();
      try{await adapter.commit(j,row.size,signal);}
      catch(e){
        // A collision during publication is resolved without replacing
        // anything. First reconcile a possible successful earlier commit.
        if(await this.final(j,adapter,row.size,signal)){}
        else if(e.code==='EEXIST'){
          j.name=safePublicationName(row.name,j.token,true);
          this.db.prepare('UPDATE contribution_publications SET name=? WHERE id=?').run(j.name,row.id);
          this.current(j);await adapter.commit(j,row.size,signal);
        }else throw e;
      }
      const verified=await this.final(j,adapter,row.size,signal);
      if(!verified)throw Error('Contribution publication could not be verified');
      this.commit(row,j,verified);
      sourceRelease();sourceRelease=null;
      release();release=null;
      try{await this.cleanup(row,this.get(row.id),adapter,signal,verified);}
      catch(e){this.owner.setReviewError(row.id,'Published; quarantine cleanup pending: '+e.message);}
    }finally{sourceRelease?.();release?.();}
  }
  async beforeReject(row,signal){
    const j=this.get(row.id);
    if(!j)return;
    const adapter=new ContributionDestination(this.root(j.root_id,j.root_key));
    if(await this.completed(row,j,adapter,signal))throw Error('Contribution was already published and cannot be rejected');
    await this.discardUnpublished(j,adapter,signal);
  }
  // Recovery only commits already-published verified files, never
  // automatically approves an unpublished quarantine.
  async recover(id,signal){
    const row=this.owner.get(id),j=this.get(id);
    if(!row||!j||j.cleanup_done)return;
    const adapter=new ContributionDestination(this.root(j.root_id,j.root_key));
    if(await this.completed(row,j,adapter,signal))return;
    if(row.state==='published')throw Error('Permanent contribution unavailable; quarantine retained');
    await this.discardUnpublished(j,adapter,signal);
  }
  pendingIds(){
    return this.db.prepare('SELECT id FROM contribution_publications WHERE cleanup_done=0').all().map(r=>r.id);
  }
  // The ordinary scanner owns published originals. A completed file is
  // visible only after the approval transaction, and retains provenance.
  indexRows(root,rows){
    const key=rootKey(root);
    const records=new Map(this.db.prepare(`SELECT p.*,c.size,c.state,cc.cid FROM contribution_publications p
      JOIN contributions c ON c.id=p.id LEFT JOIN catalog_content cc ON cc.hash=p.hash AND cc.size=c.size AND cc.verified=1
      WHERE p.root_id=? AND p.root_key=?`).all(root.id,key).map(j=>[j.name,j]));
    return rows.flatMap(row=>{
      const j=records.get(row.relative);
      if(!j)return [row];
      if(j.phase!=='committed')return j.stage_identity?[]:[row];
      if(row.size===j.size&&row.mtime===j.final_mtime)
        return [{...row,kind:'published-contribution',cid:j.cid||null}];
      return [row];
    });
  }
  hasPublication(item){
    return !!this.db.prepare("SELECT 1 FROM contribution_publications p JOIN contributions c ON c.id=p.id WHERE p.phase='committed' AND p.hash=? AND c.size=? LIMIT 1").get(item.hash,item.size);
  }
  // A remote claim is not proof that an irreplaceable contribution is
  // backed up. Only a verified accessible permanent original here permits
  // eviction of a contribution replica; keep the contribution provenance.
  async verifiedPermanent(item){
    const rows=this.db.prepare("SELECT p.* FROM contribution_publications p JOIN contributions c ON c.id=p.id WHERE p.phase='committed' AND p.hash=? AND c.size=?").all(item.hash,item.size);
    for(const j of rows)try{
      const adapter=new ContributionDestination(this.root(j.root_id,j.root_key));
      if(await this.final(j,adapter,item.size))return true;
    }catch{}
    return false;
  }
  async download(row,signal){
    const j=this.get(row.id);
    if(!j||j.phase!=='committed')throw Error('Permanent contribution is unavailable');
    const root=this.root(j.root_id,j.root_key),adapter=new ContributionDestination(root);
    const stat=await adapter.stat(j,j.name,false,signal);
    if(!stat||stat.identity!==j.stage_identity||stat.size!==row.size)throw Error('Permanent contribution changed or is unavailable');
    const file=adapter.pathFor(j);
    if(root.remote)return this.owner.library.nas.ensure({root_id:root.id,relative:j.name,path:file,size:row.size,mtime:stat.mtime},signal);
    return file;
  }
}
