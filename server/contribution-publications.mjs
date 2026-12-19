import {LibraryFilesystem,rootKey,supportedDestination} from './library-filesystem.mjs';
import {contributionFolders,isContributionFolder,backingRoot} from './library/tree.mjs';

// Contributions land in the writable library behind each contribution folder.
// The identity of that library is captured when the operator saves the
// setting, so a removed or swapped drive can never receive later uploads.
export class ContributionPublications {
  constructor(owner){
    this.owner=owner;this.store=owner.store;this.db=this.store.db;
  }
  bindings(){
    const raw=this.db.prepare("SELECT value FROM settings WHERE key='contribution-bindings'").get();
    return raw?JSON.parse(raw.value):[];
  }
  bind(bindings){
    this.db.prepare("INSERT INTO settings VALUES('contribution-bindings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(bindings));
  }
  async validateConfig(next){
    const old=new Map(this.bindings().map(b=>[b.root_id,b]));
    const roots=new Map();
    for(const {path} of contributionFolders(next.folders)){
      const {root}=backingRoot(next.roots,path);
      roots.set(root.id,root);
    }
    for(const b of old.values()){
      if(roots.has(b.root_id)&&rootKey(roots.get(b.root_id))===b.root_key)continue;
      if(this.owner.reviewing.size||this.owner.submissions.pendingIn(b.root_id))
        throw Error('Resolve active and pending contributions before changing their library');
    }
    const bindings=[];
    for(const root of roots.values()){
      const kept=old.get(root.id);
      if(kept&&kept.root_key===rootKey(root)){bindings.push(kept);continue;}
      if(!root.enabled)throw Error('Enable the library mounted at the contribution folder');
      const adapter=new LibraryFilesystem(root),info=await adapter.info();
      bindings.push({root_id:root.id,root_key:adapter.key,identity:info.identity});
    }
    return bindings;
  }
  // The library for a new submission to a contribution folder.
  async resolve(folder){
    const config=this.store.config();
    if(!isContributionFolder(config.folders,folder))throw Error('Select an available contribution destination');
    const {root,relative}=backingRoot(config.roots,folder);
    let binding=this.bindings().find(b=>b.root_id===root.id&&b.root_key===rootKey(root));
    if(!binding){
      if(!root.enabled)throw Error('Restore the contribution library to continue');
      const adapter=new LibraryFilesystem(root);
      binding={root_id:root.id,root_key:adapter.key,identity:(await adapter.info()).identity};
      this.bind([...this.bindings().filter(b=>b.root_id!==root.id),binding]);
    }
    return {...await this.open({root_id:root.id,root_key:binding.root_key,root_identity:binding.identity}),relative};
  }
  // The bound library of an existing submission, unchanged since it was created.
  async open(row){
    const root=this.store.config().roots.find(r=>r.id===row.root_id&&r.enabled);
    if(!root||!supportedDestination(root)||rootKey(root)!==row.root_key)
      throw Error('Restore the contribution library to continue');
    const adapter=new LibraryFilesystem(root),info=await adapter.info(row.root_identity);
    if(info.identity!==row.root_identity)throw Error('Restore the contribution library to continue');
    return {root,adapter,info};
  }
  indexRows(root,rows) {
    const hidden = new Set(this.owner.submissions.hidden(root.id));
    return rows.filter(row=>!hidden.has(row.relative));
  }
}
