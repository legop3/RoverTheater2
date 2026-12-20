import {rootKey,supportedDestination} from '../storage/library.mjs';
import {contributionFolders,isContributionFolder,backingRoot} from '../library/tree.mjs';
import {bindLibrary,openBound,savedBinding,saveBinding} from '../jobs/primitives.mjs';

// Contributions land in the writable library behind each contribution folder.
// The identity of that library is captured when the operator saves the
// setting, so a removed or swapped drive can never receive later uploads.
export class ContributionPublications {
  constructor(owner){
    this.owner=owner;this.store=owner.store;this.db=this.store.db;
  }
  // [{root_id, key, identity}] for each library behind a contribution folder.
  bindings(){ return savedBinding(this.db,'contribution-bindings') ?? []; }
  bind(bindings){ saveBinding(this.db,'contribution-bindings',bindings); }
  async validateConfig(next){
    const old=new Map(this.bindings().map(b=>[b.root_id,b]));
    const roots=new Map();
    for(const {path} of contributionFolders(next.folders)){
      const {root}=backingRoot(next.roots,path);
      roots.set(root.id,root);
    }
    // A library still receiving operator uploads keeps its binding while unchanged.
    for(const b of old.values()){
      const root=next.roots.find(r=>r.id===b.root_id);
      if(root&&!roots.has(root.id)&&rootKey(root)===b.key&&this.owner.submissions.pendingIn(b.root_id))roots.set(root.id,root);
    }
    for(const b of old.values()){
      if(roots.has(b.root_id)&&rootKey(roots.get(b.root_id))===b.key)continue;
      if(this.owner.reviewing.size||this.owner.submissions.pendingIn(b.root_id))
        throw Error('Resolve active and pending contributions before changing their library');
    }
    const bindings=[];
    for(const root of roots.values()){
      const kept=old.get(root.id);
      if(kept&&kept.key===rootKey(root)){bindings.push(kept);continue;}
      if(!root.enabled)throw Error('Enable the library mounted at the contribution folder');
      bindings.push({root_id:root.id,...await bindLibrary(root)});
    }
    return bindings;
  }
  // The library for a new submission to a contribution folder.
  // The library for a new submission: a contribution folder, or any writable folder for the operator.
  async resolve(folder,operator=false){
    const config=this.store.config();
    if(!operator&&!isContributionFolder(config.folders,folder))throw Error('Select an available contribution destination');
    const {root,relative}=backingRoot(config.roots,folder);
    let binding=this.bindings().find(b=>b.root_id===root.id&&b.key===rootKey(root));
    if(!binding){
      if(!root.enabled)throw Error('Restore the contribution library to continue');
      binding={root_id:root.id,...await bindLibrary(root)};
      this.bind([...this.bindings().filter(b=>b.root_id!==root.id),binding]);
    }
    return {...await this.open({root_id:root.id,root_key:binding.key,root_identity:binding.identity}),relative};
  }
  // The bound library of an existing submission, unchanged since it was created.
  open(row){
    const root=this.store.config().roots.find(r=>r.id===row.root_id);
    if(!supportedDestination(root))throw Error('Restore the contribution library to continue');
    return openBound(root,{key:row.root_key,identity:row.root_identity},'Restore the contribution library to continue');
  }
  indexRows(root,rows) {
    const hidden = new Set(this.owner.submissions.hidden(root.id));
    return rows.filter(row=>!hidden.has(row.relative));
  }
}
