// Keep the existing libp2p discovery/control plane, but store remote media as
// whole verified objects rather than putting a Kubo block database on a NAS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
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
  async import(file,{size,hash,open,signal,progress=()=>{},reservation,beforePin,publish,expectedCid}={}){
    const source=open||(()=>createReadStream(file,{signal}));
    const row=await this.commitObject(expectedCid||randomUUID(),await source(),size,hash,signal,reservation,beforePin,publish,progress,expectedCid);
    return row.key;
  }
  async commitObject(key,source,size,hash,signal,reservation,beforePublish,publish,progress,expectedCid){
    const o=this.storage.remote;
    let row,created=null;
    try{
      row=await o.put(this.config,'replica',key,source,size,hash,signal,reservation?.trackRemote,
        async(readback,digest)=>this.addStream(readback,{size,hash:digest,expectedCid,onlyHash:true,signal}),
        cid=>{publish?.begin?.(cid);created=cid;},progress);
      progress?.(size);
      await beforePublish?.(row.key,row.hash);
      publish?.(row.key,row.hash);
      return row;
    }catch(e){
      if(created){
        try{
          if(row)await o.remove(row);
          publish?.rollback?.(created);
        }catch(rollback){e.release?.();throw Error(e.message+'; object rollback failed: '+rollback.message);}
      }
      throw e;
    }
  }
  async retrieveFrom(item,open,progress,signal,reservation,publish){
    await this.commitObject(item.cid,await open(),item.size,item.hash,signal,reservation,null,publish,progress,item.cid);
    return item.size;
  }
  url(cid){
    const o=this.storage.remote;
    return o.url({id:o.id(this.config,'replica',cid)});
  }
  async unpin(cid){
    const o=this.storage.remote,row=o.row(o.id(this.config,'replica',cid));
    if(!row)throw Error('Replica not found');
    await o.remove(row);
  }
  async discardPending(cid){
    const o=this.storage.remote,row=o.row(o.id(this.config,'replica',cid));
    if(row)await o.remove(row,{missingOk:true});
  }
  async collectGarbage(){await this.capacity();}
  status(){return {...super.status(),path:nativeLabel(this.config),native:true};}
}
