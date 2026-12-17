// Keep the existing libp2p discovery/control plane, but store remote media as
// whole verified objects rather than putting a Kubo block database on a NAS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { Repository,CID } from './ipfs.mjs';
import { nativeLabel,volumeKey } from './remote-objects.mjs';

export class NativeRepository extends Repository {
  constructor(loc,network,storage){
    super({...loc,path:storage.data},network);
    this.config=loc;this.storage=storage;
    this.dir=path.join(storage.data,'control-repos',loc.id,'ipfs');
    this.native=true;
  }
  async checkMount(){
    await this.storage.inspectLocation(this.config);
    await fs.mkdir(this.dir,{recursive:true,mode:0o700});
  }
  async capacity(){
    const s=await this.storage.inspectLocation(this.config);
    this.device=s.device??volumeKey(this.config);this.physicalFree=s.free;this.free=s.available;this.used=s.replica;
    return this.free;
  }
  async has(cid){
    if(!this.info||!CID.test(cid))return false;
    const o=this.storage.remote,row=o.row(o.id(this.config,'replica',cid));
    if(!row)return false;
    try{return await o.exists(this.config,row);}catch(e){this.error=e.message;this.stop();throw e;}
  }
  async import(file,{size,hash,open,signal,progress,reservation,beforePin,publish}={}){
    const source=open||(()=>createReadStream(file,{signal}));
    const cid=await this.addStream(await source(),{size,hash,onlyHash:true,signal,progress});
    signal?.throwIfAborted();
    await this.commitObject(cid,await source(),size,hash,signal,reservation,beforePin,publish);
    return cid;
  }
  async commitObject(cid,source,size,hash,signal,reservation,beforePublish,publish){
    const o=this.storage.remote;
    const existing=o.row(o.id(this.config,'replica',cid));
    const row=await o.put(this.config,'replica',cid,source,size,hash,signal,reservation?.trackRemote);
    try{await beforePublish?.();publish?.(cid);}
    catch(e){
      if(!existing){
        try{await o.remove(row);}
        catch(rollback){throw Error(e.message+'; object rollback failed: '+rollback.message);}
      }
      throw e;
    }
  }
  async retrieveFrom(item,open,progress,signal,reservation,publish){
    await this.commitObject(item.cid,await open(),item.size,item.hash,signal,reservation,null,publish);
    progress?.(item.size);return item.size;
  }
  async retrieve(){throw Error('No connected whole-file replica provider');}
  url(cid){
    const o=this.storage.remote;
    return o.url({id:o.id(this.config,'replica',cid)});
  }
  async unpin(cid){
    const o=this.storage.remote,row=o.row(o.id(this.config,'replica',cid));
    if(!row)throw Error('Replica not found');
    await o.remove(row);
  }
  async collectGarbage(){await this.capacity();}
  status(){return {...super.status(),path:nativeLabel(this.config),native:true};}
}
