import fs from 'node:fs/promises';
import path from 'node:path';
import {within} from './config.mjs';
const ext=new Set('mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '));
export async function scanRoot(root,base='/media'){
 const actual=await fs.realpath(root.path),boundary=await fs.realpath(base);
 if(!within(boundary,actual))throw Error('Root escapes media mount');
 const rows=[];
 async function visit(dir){
  for(const e of await fs.readdir(dir,{withFileTypes:true})){
   if(e.isSymbolicLink()||e.name==='.rovertheater2-ipfs')continue;
   const full=path.join(dir,e.name);
   if(e.isDirectory())await visit(full);
   else if(e.isFile()&&ext.has(path.extname(e.name).slice(1).toLowerCase())){
    const s=await fs.stat(full);if(s.size>0)rows.push({relative:path.relative(actual,full),path:full,size:s.size,mtime:Math.trunc(s.mtimeMs)});
   }
  }
 }
 await visit(actual);
 const d=await fs.statfs(actual).catch(()=>null);
 return {rows,capacity:d?d.blocks*d.bsize:null,free:d?d.bavail*d.bsize:null};
}
export class Library{
 constructor(store){this.store=store;this.health=new Map();this.pending=null;this.lastScan=0;this.rows=[];this.generation=0;}
 invalidate(){this.generation++;this.lastScan=0;this.rows=[];this.health.clear();}
 scan(){
  if(this.pending)return this.pending;
  const g=this.generation,roots=this.store.config().roots.filter(r=>r.enabled);
  this.pending=(async()=>{
   for(const r of roots){
    if(g!==this.generation)return;
    try{
     this.health.set(r.id,{...this.health.get(r.id),scanning:true});
     const s=r.type==='smb'?await this.nas.scan(r):await scanRoot(r);if(g!==this.generation)return;
     this.store.replaceRoot(r.id,s.rows);
     this.health.set(r.id,{online:true,scanning:false,count:s.rows.length,bytes:s.rows.reduce((n,x)=>n+x.size,0),capacity:s.capacity,free:s.free});
    }catch(e){if(g!==this.generation)return;this.health.set(r.id,{...this.health.get(r.id),online:false,scanning:false,error:e.message});}
   }
   if(g===this.generation){this.rows=this.store.files(roots.filter(r=>this.health.get(r.id)?.online).map(r=>r.id));this.lastScan=Date.now();}
  })().finally(()=>{this.pending=null;});
  return this.pending;
 }
 local(){return [...this.rows,...(this.contributions?.approvedRows()||[])];}
 shared(){return this.network?.availableItems()||[];}
 remoteOriginals(){return this.sharedLibrary?.originals()||[]}
 streams(){return this.sharedLibrary?.streams()||this.store.config().playback.streams.map(s=>({...s,usable:true,local:true}))}
 available(){return [...this.local(),...(this.network?.playable()||[])];}
 find(q){q=q.trim().toLowerCase();return q?this.rows.filter(r=>r.relative.toLowerCase().includes(q)).sort((a,b)=>Number(b.relative.toLowerCase()===q)-Number(a.relative.toLowerCase()===q)):[];}
 async resolve(q){const local=this.find(q)[0];return local||await this.network?.resolve(q);}
 status(){return {scanning:!!this.pending,lastScan:this.lastScan,available:this.rows.length,roots:this.store.config().roots.map(r=>({id:r.id,enabled:r.enabled,path:r.type==='smb'?'smb://'+r.smb.host+'/'+r.smb.share+'/'+r.smb.folder:r.path,type:r.type||'local',...this.health.get(r.id)}))};}
}
