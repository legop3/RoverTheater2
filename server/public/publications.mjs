import {rootKey} from '../storage/library.mjs';
import {isContributionFolder,backingRoot} from '../library/tree.mjs';
import {bindLibrary,openBound,savedBinding,saveBinding} from '../jobs/primitives.mjs';

// Contributions land in the writable library behind each contribution folder.
// The identity of that library is captured on the first upload to it, so a
// removed or swapped drive can never receive later uploads.
export class ContributionPublications {
  constructor(owner){
    this.owner=owner;this.store=owner.store;this.db=this.store.db;
  }
  // [{root_id, key, identity}] for each library behind a contribution folder.
  bindings(){ return savedBinding(this.db,'contribution-bindings') ?? []; }
  bind(bindings){ saveBinding(this.db,'contribution-bindings',bindings); }
  // The library for a new submission: a contribution folder, or any writable folder for the operator.
  async resolve(folder,operator=false){
    const config=this.store.config();
    if(!operator&&!isContributionFolder(this.owner.library.folders().folders,folder))throw Error('Select an available contribution destination');
    const {root,relative}=backingRoot(config.roots,folder,r=>this.owner.library.writable(r));
    let binding=this.bindings().find(b=>b.root_id===root.id&&b.key===rootKey(root));
    if(!binding){
      if(!root.enabled)throw Error('Restore the contribution library to continue');
      binding={root_id:root.id,...await bindLibrary(root)};
      this.bind([...this.bindings().filter(b=>b.root_id!==root.id),binding]);
    }
    return {...await this.open({root_id:root.id,root_key:binding.key,root_identity:binding.identity}),relative};
  }
  // The bound library, unchanged since it was bound.
  open(row){
    const root=this.store.config().roots.find(r=>r.id===row.root_id);
    return openBound(root,{key:row.root_key,identity:row.root_identity},'Restore the contribution library to continue');
  }
}
