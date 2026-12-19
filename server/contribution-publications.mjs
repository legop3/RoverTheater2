import {LibraryFilesystem,rootKey,supportedDestination} from './library-filesystem.mjs';

export class ContributionPublications {
  constructor(owner){
    this.owner=owner;this.store=owner.store;this.db=this.store.db;
  }
  root(id,key){
    const root=this.store.config().roots.find(r=>r.id===id&&r.enabled);
    if(!root||!supportedDestination(root)||key&&rootKey(root)!==key)
      throw Error('Contribution destination was removed, disabled or changed. Restore the selected folder to recover this approval.');
    return root;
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
    const assertIdle = () => {
      if (!changed) return;
      if (this.owner.reviewing.size || this.owner.submissions.pending())
        throw Error('Resolve active and pending contributions before changing their library');
    };
    assertIdle();
    if(!id)return null;
    if(!changed)return this.binding();
    // Allow disabling/removing a selected folder, but never convert that
    // selection to managed-only storage implicitly.
    if(!root?.enabled){
      if(id!==oldId)throw Error('Select an enabled attached media folder');
      return this.binding();
    }
    const adapter=new LibraryFilesystem(root),info=await adapter.info();
    assertIdle();
    return {root_id:id,root_key:adapter.key,identity:info.identity};
  }
  async selected(){
    const id=this.owner.cfg().destinationRoot;
    if(!id)throw Error('No contribution destination selected');
    const root=this.root(id),adapter=new LibraryFilesystem(root),binding=this.binding();
    if(binding&&(binding.root_id!==id||binding.root_key!==adapter.key))
      throw Error('Contribution destination changed. Reselect the folder in Settings.');
    const info=await adapter.info(binding?.identity);
    if(!binding)this.bind({root_id:id,root_key:adapter.key,identity:info.identity});
    return {root,adapter,info};
  }
  indexRows(root,rows) {
    const hidden = new Set(this.owner.submissions.hidden(root.id));
    return rows.filter(row=>!hidden.has(row.relative));
  }
}
