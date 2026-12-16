import http from 'node:http';
import fs from 'node:fs/promises';
import {createWriteStream,mkdirSync} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const extensions=new Set('mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '));
export function uploadName(raw){
 if(typeof raw!=='string'||!raw||raw.length>900)throw Error('Invalid filename');
 const name=decodeURIComponent(raw).normalize('NFC');
 if(name.length>200||name!==path.basename(name)||/[\\/\x00-\x1f\x7f]/.test(name)||name.startsWith('.')||!extensions.has(path.extname(name).slice(1).toLowerCase()))throw Error('Select a supported audio or video file');
 return name;
}
function json(res,code,data){if(res.destroyed)return;res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data))}
const page='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Contribute media</title><link rel="stylesheet" href="/style.css"><main><h1>Contribute media</h1><p>Send an audio or video file to the theater. An operator must approve it before it is shared. Only upload media you have permission to distribute.</p><p id="limits"></p><form id="form"><input id="file" type="file" accept="audio/*,video/*,.mkv,.avi,.ts,.flac" required><button id="send">Submit file</button></form><progress id="progress" value="0" max="100"></progress><p id="status" role="status"></p></main><script src="/upload.js"></script></html>';
const js="const form=document.getElementById('form'),status=document.getElementById('status'),button=document.getElementById('send'),file=document.getElementById('file'),progress=document.getElementById('progress');let max=0;fetch('/limits').then(r=>r.json()).then(x=>{max=x.maxFileMB*1000000;document.getElementById('limits').textContent='Maximum file size: '+x.maxFileMB+' MB';button.disabled=!x.enabled;if(!x.enabled)status.textContent='Uploads are disabled.'}).catch(()=>{button.disabled=true;status.textContent='Theater unavailable.'});form.addEventListener('submit',e=>{e.preventDefault();const f=file.files[0];if(!f||f.size>max){status.textContent='Choose a file within the size limit.';return}button.disabled=true;status.textContent='Uploading…';const x=new XMLHttpRequest();x.open('POST','/upload');x.setRequestHeader('Content-Type','application/octet-stream');x.setRequestHeader('X-Filename',encodeURIComponent(f.name));x.upload.onprogress=e=>{if(e.lengthComputable)progress.value=100*e.loaded/e.total};x.onload=()=>{button.disabled=false;let d;try{d=JSON.parse(x.responseText)}catch{}status.textContent=x.status===201?'Submitted for review.':d?.error||'Upload failed.'};x.onerror=()=>{button.disabled=false;status.textContent='Connection lost.'};x.send(f)});";

const css='body{background:#16191e;color:#e9edf1;font:16px system-ui;margin:0}main{max-width:640px;margin:8vh auto;padding:24px}form{display:flex;flex-wrap:wrap;gap:16px;margin:24px 0}button{background:#394b5c;color:white;border:1px solid #667686;border-radius:6px;padding:10px 16px}progress{width:100%}p{line-height:1.6}';
export class Contributions{
 constructor(store,dir){
  this.store=store;this.dir=path.resolve(dir,'contributions');this.active=false;this.reviewing=new Set();
  mkdirSync(this.dir,{recursive:true,mode:0o700});
  store.db.exec('CREATE TABLE IF NOT EXISTS contributions(id TEXT PRIMARY KEY,name TEXT NOT NULL,size INTEGER NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,media_info TEXT)');
 }
 cfg(){return this.store.config().contributions}
 get(id){return this.store.db.prepare('SELECT * FROM contributions WHERE id=?').get(id)}
 list(){return this.store.db.prepare('SELECT * FROM contributions ORDER BY created DESC').all()}
 file(id){if(!/^[0-9a-f-]{36}$/.test(id))throw Error('Invalid contribution ID');return path.join(this.dir,id+'.media')}
 approvedRows(){return this.store.db.prepare("SELECT * FROM contributions WHERE state='approved'").all().map(x=>({root_id:'contributions',relative:x.name,path:this.file(x.id),size:x.size,mtime:x.created}))}
 stats(){const rows=this.list();return {pending:rows.filter(x=>x.state==='pending').length,approved:rows.filter(x=>x.state==='approved').length,bytes:rows.reduce((n,x)=>n+x.size,0),active:this.active}}
 async cleanup(){
  const rows=new Set(this.list().map(x=>x.id+'.media'));
  for(const name of await fs.readdir(this.dir))if(/^[0-9a-f-]{36}\.(part|media)$/.test(name)&&!rows.has(name))await fs.unlink(path.join(this.dir,name)).catch(()=>{});
 }
 async upload(req,res){
  const c=this.cfg();
  if(!c.enabled)return json(res,403,{error:'Contributions are disabled'});
  if(req.headers['sec-fetch-site']==='cross-site')return json(res,403,{error:'Cross-origin upload denied'});
  if(req.headers['content-type']!=='application/octet-stream')return json(res,415,{error:'Expected a raw media file'});
  if(this.active)return json(res,429,{error:'Another contribution is being uploaded; try again later'});
  let name;try{name=uploadName(req.headers['x-filename'])}catch(e){return json(res,400,{error:e.message})}
  const size=Number(req.headers['content-length']);
  if(!Number.isSafeInteger(size)||size<=0||size>c.maxFileMB*1e6)return json(res,413,{error:'Missing or invalid file size'});
  this.active=true;const id=randomUUID(),tmp=path.join(this.dir,id+'.part'),dest=this.file(id);let n=0;
  try{
   const stat=await fs.statfs(this.dir);
   if(this.stats().bytes+size>c.capacityGB*1e9||stat.bavail*stat.bsize-size<1e9)return json(res,507,{error:'Contribution storage is full'});
   const bound=new Transform({transform(chunk,_,cb){n+=chunk.length;if(n>size)cb(Error('Upload exceeded declared size'));else cb(null,chunk)}});
   const timer=setTimeout(()=>req.destroy(Error('Upload deadline exceeded')),3600000);timer.unref();
   try{await pipeline(req,bound,createWriteStream(tmp,{flags:'wx',mode:0o600}))}finally{clearTimeout(timer)}
   if(n!==size)throw Error('Incomplete upload');
   await fs.rename(tmp,dest);
   try{this.store.db.prepare("INSERT INTO contributions VALUES(?,?,?,?,'pending',NULL)").run(id,name,size,Date.now())}
   catch(e){await fs.unlink(dest).catch(()=>{});throw e}
   json(res,201,{id,state:'pending'});
  }catch(e){await fs.unlink(tmp).catch(()=>{});json(res,400,{error:'Upload incomplete or rejected'})}
  finally{this.active=false}
 }
 async review(id,action){
  if(this.reviewing.has(id))throw Error('Contribution is already being reviewed');
  this.reviewing.add(id);
  try{return await this.reviewOne(id,action)}finally{this.reviewing.delete(id)}
 }
 async reviewOne(id,action){
  const row=this.store.db.prepare('SELECT * FROM contributions WHERE id=?').get(id);
  if(!row||row.state!=='pending')throw Error('Contribution is not pending');
  if(action==='reject'){
   await fs.unlink(this.file(id));this.store.db.prepare('DELETE FROM contributions WHERE id=?').run(id);return;
  }
  if(action!=='approve')throw Error('Unknown review action');
  // Untrusted uploads remain unpublished until a human approves them.
  // Probe using an explicit demuxer allowlist, not arbitrary playlist formats.
  const {stdout}=await exec('ffprobe',['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,flac,wav,aac,mp4,m4a,3gp,3g2,mj2','-show_entries','format=format_name,duration:stream=codec_type,codec_name','-of','json',this.file(id)],{timeout:20000,maxBuffer:65536});
  const media=JSON.parse(stdout);
  if(!media.streams?.some(s=>['video','audio'].includes(s.codec_type)))throw Error('File does not contain supported media');
  this.store.db.prepare("UPDATE contributions SET state='approved',media_info=? WHERE id=? AND state='pending'").run(JSON.stringify(media),id);
 }
 listen(port){
  const server=http.createServer((req,res)=>{
   const url=new URL(req.url,'http://localhost');
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
   res.setHeader('X-Content-Type-Options','nosniff');
   if(req.method==='GET'&&url.pathname==='/limits'){const c=this.cfg();return json(res,200,{enabled:c.enabled,maxFileMB:c.maxFileMB})}
   if(req.method==='POST'&&url.pathname==='/upload')return void this.upload(req,res).catch(()=>json(res,500,{error:'Upload failed'}));
   if(req.method==='GET'&&['/','/style.css','/upload.js'].includes(url.pathname)){
    const [type,data]=url.pathname==='/'?['text/html',page]:url.pathname==='/style.css'?['text/css',css]:['text/javascript',js];
    res.writeHead(200,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store'});return res.end(data);
   }
   json(res,404,{error:'Not found'});
  });
  server.requestTimeout=3600000;server.headersTimeout=15000;server.maxConnections=16;
  server.listen(port,'0.0.0.0');return server;
 }
}
