import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {lookup} from 'node:dns/promises';
import {Discovery,PROTOCOL,validPeer,publicIPv4} from './discovery.mjs';
import {Repository,CID,atomic} from './ipfs.mjs';
const now=()=>Date.now();
const TTL=240000;
const score=(cid,id)=>createHash('sha256').update(cid+':'+id).digest('hex');
const gb=1e9;
function validItem(x){return x&&typeof x.cid==='string'&&CID.test(x.cid)&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=1000&&Number.isSafeInteger(x.size)&&x.size>0&&x.size<=1e13&&typeof x.hash==='string'&&/^[a-f0-9]{64}$/.test(x.hash)}
async function fileHash(p,progress=()=>{}){const h=createHash('sha256');let n=0;for await(const chunk of createReadStream(p)){h.update(chunk);n+=chunk.length;progress(n)}return h.digest('hex')}
function publicAddress(a){
 return typeof a==='string'&&a.startsWith('/ip4/')&&publicIPv4(a.split('/')[2]);
}
export function mappingAddresses(mapping,port,peer,clock=Date.now()){
 if(!mapping||!publicIPv4(mapping.address)||!Number.isFinite(mapping.expires)||!Number.isFinite(mapping.updated)||mapping.expires<=clock||mapping.updated>clock+10000||clock-mapping.updated>120000)return [];
 const a=[],prefix='/ip4/'+mapping.address;
 if((mapping.tcpPorts||mapping.ports||[]).includes(port))a.push(prefix+'/tcp/'+port+'/p2p/'+peer);
 if((mapping.udpPorts||[]).includes(port))a.push(prefix+'/udp/'+port+'/quic-v1/p2p/'+peer);
 return a;
}
export function reachability(repos,addresses,clock=Date.now()){
 const verified=[],active=[];
 for(const r of repos){
  active.push(r.port);
  for(const protocol of ['TCP','UDP']){
   const observation=r.info?.reachability?.[protocol];
   if(observation&&publicIPv4(observation.Source)&&observation.Source!==observation.Target&&addresses.includes(observation.Target)&&Number.isFinite(observation.At)&&observation.At<=clock+10000&&clock-observation.At<300000)verified.push({port:r.port,protocol});
  }
 }
 return {activePorts:active.sort((a,b)=>a-b),verified,reachability:!active.length?'starting':verified.length===active.length*2?'verified':verified.length?'partial':'unverified'};

}

export function rankTargets(item,nodes,desired){
 const present=new Set(nodes.filter(n=>n.has).map(n=>n.id));
 return nodes.filter(n=>!present.has(n.id)&&n.free>=item.size*1.15+1048576)
  .sort((a,b)=>score(item.cid,a.id).localeCompare(score(item.cid,b.id))).slice(0,Math.max(0,desired-present.size)).map(n=>n.id);
}
export class StorageNetwork{
 constructor(store,library,dir,{repository=Repository,discovery=Discovery}={}){
  Object.assign(this,{store,library,dir,repository,peers:new Map(),repos:new Map(),lastTick:0,lastAnnounce:0,lastCatalog:0,lastRefresh:0,lastRepair:0,pending:null,transfer:null,activity:null,error:null,shaped:false,closed:false,dirty:true});
  const db=store.db;
  db.exec('CREATE TABLE IF NOT EXISTS net_items(cid TEXT PRIMARY KEY,name TEXT NOT NULL,size INTEGER NOT NULL,hash TEXT NOT NULL); CREATE TABLE IF NOT EXISTS net_copies(cid TEXT NOT NULL,store_id TEXT NOT NULL,PRIMARY KEY(cid,store_id)); CREATE TABLE IF NOT EXISTS net_sources(path TEXT PRIMARY KEY,size INTEGER,mtime INTEGER,cid TEXT); CREATE TABLE IF NOT EXISTS net_remote(peer TEXT,cid TEXT,seen INTEGER,PRIMARY KEY(peer,cid));');
  let id=db.prepare("SELECT value FROM settings WHERE key='network-id'").get()?.value;
  if(!id){id=randomUUID();db.prepare("INSERT INTO settings VALUES('network-id',?)").run(id)}
  this.id=id;
  this.discovery=new discovery((p,url)=>this.receive(p,url));
 }
 changed(){this.dirty=true;this.lastTick=0}
 receive(p,url){
  if(this.closed||p.node===this.id)return;
  if(this.peers.size>=256&&!this.peers.has(p.peer))return;
  const old=this.peers.get(p.peer);
  this.peers.set(p.peer,{...old,...p,url,seen:now()});
 }
 cfg(){return this.store.config().network}
 onlinePeers(){return [...this.peers.values()].filter(p=>now()-p.seen<TTL)}
 activeRepos(){return [...this.repos.values()].filter(r=>r.info)}
 localRows(){return this.store.db.prepare('SELECT i.*,c.store_id FROM net_items i JOIN net_copies c ON c.cid=i.cid').all().filter(x=>this.repos.get(x.store_id)?.info)}
 remember(x){this.store.db.prepare('INSERT INTO net_items VALUES(?,?,?,?) ON CONFLICT(cid) DO NOTHING').run(x.cid,x.name,x.size,x.hash)}
 copy(x,r){this.remember(x);this.store.db.prepare('INSERT OR IGNORE INTO net_copies VALUES(?,?)').run(x.cid,r.config.id)}
 async bandwidth(c){
  await atomic(path.join(this.dir,'bandwidth-request'),String(c.uploadKbps));
  const raw=await fs.readFile(path.join(this.dir,'bandwidth-applied'),'utf8').catch(()=>'');
  const [rate,stamp]=raw.trim().split(/\s+/).map(Number);
  return rate===c.uploadKbps&&Math.abs(now()/1000-stamp)<10;
 }
 tick(){
  if(this.closed)return;
  if(!this.guardPending){
   this.guardPending=this.guard().catch(e=>{this.shaped=false;this.error=e.message;for(const r of this.repos.values())r.stop()}).finally(()=>{this.guardPending=null});
  }
  if(this.pending||now()-this.lastTick<4000)return;
  this.lastTick=now();this.pending=this.cycle().catch(e=>{this.error=e.message}).finally(()=>{this.pending=null});
 }
 async sampleBandwidth(){
  try{
   const names=(await fs.readdir('/sys/class/net')).filter(x=>x!=='lo');
   if(names.length!==1){this.bandwidthStats=null;return}
   const base='/sys/class/net/'+names[0]+'/statistics/';
   const [tx,rx]=await Promise.all(['tx_bytes','rx_bytes'].map(async n=>Number(await fs.readFile(base+n,'utf8'))));
   const t=now(),old=this.lastSample;
   if(old&&t>old.t&&tx>=old.tx&&rx>=old.rx)this.bandwidthStats={interface:names[0],uploadKbps:Math.round((tx-old.tx)*8/(t-old.t)),downloadKbps:Math.round((rx-old.rx)*8/(t-old.t)),txBytes:tx,rxBytes:rx};
   this.lastSample={t,tx,rx};
  }catch{this.bandwidthStats=null}
 }
 async guard(){
  await this.sampleBandwidth();
  try{this.mapping=JSON.parse(await fs.readFile('/run/rt-discovery/connectivity.json','utf8'))}catch{this.mapping=null}
  const c=this.cfg();this.shaped=await this.bandwidth(c);
  if(!c.enabled||!this.shaped)for(const r of this.repos.values())r.stop();
  if(c.enabled&&(c.publicHost!==this.resolvedHost||now()-(this.resolvedAt||0)>60000)){
   this.resolvedHost=c.publicHost;this.resolvedAt=now();this.manualIPs=[];
   if(c.publicHost){if(publicIPv4(c.publicHost))this.manualIPs=[c.publicHost];else this.manualIPs=(await lookup(c.publicHost,{family:4,all:true}).catch(()=>[])).map(x=>x.address).filter(publicIPv4).slice(0,4)}
  }
 }
 async cycle(){
  const c=this.cfg();
  if(!c.enabled||!this.shaped){
   for(const r of this.repos.values())r.stop();
   this.discovery.close();this.error=c.enabled?'Bandwidth controller not ready; networking paused':null;return;
  }
  const signature=JSON.stringify({stores:c.stores,relay:c.relay});
  if(this.dirty||this.signature!==signature){
   this.dirty=false;this.signature=signature;
   const desired=new Map(c.stores.filter(s=>s.enabled).map(s=>[s.id,s]));
   for(const [id,r] of this.repos)if(!desired.has(id)||JSON.stringify(r.config)!==JSON.stringify(desired.get(id))||r.network.relay!==c.relay){
    r.stop();this.repos.delete(id);
   }
   for(const [id,s] of desired)if(!this.repos.has(id))this.repos.set(id,new this.repository(s,c));
   this.lastRefresh=0;this.lastAnnounce=0;
  }
  if(now()-this.lastRefresh>15000){
   this.lastRefresh=now();
   for(const r of this.repos.values()){if(!this.shaped||!this.cfg().enabled||this.closed)return;await r.refresh();}
   // Never advertise a stale copy from a missing or changed repo.
   for(const x of this.localRows())if(!await this.repos.get(x.store_id).has(x.cid))this.store.db.prepare('DELETE FROM net_copies WHERE cid=? AND store_id=?').run(x.cid,x.store_id);
  }
  if(this.closed||!this.cfg().enabled)return;
  await this.discovery.refresh(this.store.config().theaters.map(t=>t.mrrUrl).filter(Boolean));
  if(now()-this.lastAnnounce>20000){
   this.lastAnnounce=now();await this.snapshot();
   await this.discovery.publish(this.activeRepos().map(r=>this.presence(r,c)));
  }
  // Dialing unreachable peers must not starve outgoing advertisements.
  if(!this.connectPending&&now()-(this.lastConnect||0)>20000){this.lastConnect=now();this.connectPending=this.connectPeers(c).catch(e=>{this.error=e.message}).finally(()=>{this.connectPending=null})}
  if(!this.probePending&&now()-(this.lastProbe||0)>10000){this.lastProbe=now();this.probePending=this.probePeers().catch(()=>{}).finally(()=>{this.probePending=null})}
  if(now()-this.lastCatalog>30000){this.lastCatalog=now();await this.pullCatalogs()}
  if(!this.transfer&&!this.foreground&&now()-this.lastRepair>4000){
   this.lastRepair=now();
   const next=await this.chooseWork(c);
   if(next)this.launch(next);
  }
  if(!this.transfer&&this.activeRepos().length)this.error=null;
 }
 presence(r,c){
  const own=r.info.id;
  const a=[];
  if(c.autoMapping&&!c.publicHost){
   a.push(...mappingAddresses(this.mapping,r.port,own));
   // A known public address is also a candidate for existing manual forwarding.
   if(publicIPv4(this.mapping?.address)&&this.mapping.expires>now()&&this.mapping.updated<=now()+10000&&now()-this.mapping.updated<120000){
    a.push('/ip4/'+this.mapping.address+'/tcp/'+r.port+'/p2p/'+own,'/ip4/'+this.mapping.address+'/udp/'+r.port+'/quic-v1/p2p/'+own);
   }
  }
  if(c.publicHost){
   const ip=this.manualIPs?.[0]||(publicIPv4(c.publicHost)?c.publicHost:null);
   if(ip)a.push('/ip4/'+ip+'/tcp/'+r.port+'/p2p/'+own,'/ip4/'+ip+'/udp/'+r.port+'/quic-v1/p2p/'+own);
   else a.push('/dns4/'+c.publicHost+'/tcp/'+r.port+'/p2p/'+own);
  }
  for(const addr of r.info.addresses||[])if(publicAddress(addr)&&(/\/tcp\/400[1-8]$/.test(addr)||/\/udp\/400[1-8]\/quic-v1$/.test(addr)))a.push(addr+'/p2p/'+own);
  // Reservations are obtained explicitly and shared through MRR; no
  // dependence on Kubo's automatic address advertisement.
  for(const [relay,res] of r.reservations)if(res.expires>now())a.push(res.address+'/p2p-circuit/p2p/'+own);
  return {p:PROTOCOL,node:this.id,peer:own,name:c.name,free:Math.floor(r.free),relay:!!r.info.relay,a:[...new Set(a)].slice(0,4)};
 }
 async probePeers(){
  // Fresh independent libp2p dials, never an existing connection or relay.
  // One bounded attempt per interval, round-robin by oldest attempt.
  const r=this.activeRepos()[0];if(!r||!this.shaped||!this.cfg().enabled||this.closed)return;
  const addresses=[...new Set(this.onlinePeers().flatMap(p=>p.a.filter(a=>publicAddress(a)&&!a.includes('/p2p-circuit/'))))];
  this.probeAttempts??=new Map();
  for(const a of this.probeAttempts.keys())if(!addresses.includes(a))this.probeAttempts.delete(a);
  addresses.sort((a,b)=>(this.probeAttempts.get(a)||0)-(this.probeAttempts.get(b)||0));
  const a=addresses.find(a=>now()-(this.probeAttempts.get(a)||0)>90000);
  if(a){this.probeAttempts.set(a,now());await r.rpc('probe',{address:a}).catch(()=>{})}
 }
 async connectPeers(c){
  const peers=this.onlinePeers().sort((a,b)=>a.peer.localeCompare(b.peer));
  for(const r of this.activeRepos()){
   // Same installation repositories communicate over loopback.
   for(const other of this.activeRepos())if(other!==r&&!r.info.connections.some(x=>x.Peer===other.info.id)){
    await r.rpc('dial',{address:'/ip4/127.0.0.1/tcp/'+other.port+'/p2p/'+other.info.id}).catch(()=>{});
   }
   const candidates=peers.filter(p=>p.relay&&p.a.some(a=>!a.includes('/p2p-circuit/'))).slice(0,3);
   for(const p of candidates){
    if(this.closed||!this.cfg().enabled||!this.shaped||!r.info)return;
    const existing=r.reservations.get(p.peer);
    if(existing?.expires>now()+120000)continue;
    const address=p.a.find(a=>!a.includes('/p2p-circuit/'));
    try{const v=await r.rpc('reserve',{address});r.reservations.set(p.peer,{address,expires:Date.parse(v.expiration)});}
    catch(e){p.error=e.message;r.reservations.delete(p.peer)}
   }
   for(const p of peers.slice(0,64)){
    if(this.closed||!this.cfg().enabled||!this.shaped||!r.info)return;
    if(r.info.connections.some(x=>x.Peer===p.peer)){p.route=r.info.connections.find(x=>x.Peer===p.peer).Remote.includes('/p2p-circuit')?'Relayed':'Direct';continue}
    r.dialAttempts??=new Map();
    if(now()-(r.dialAttempts.get(p.peer)||0)<30000)continue;
    r.dialAttempts.set(p.peer,now());
    for(const address of [...p.a].sort((a,b)=>Number(a.includes('/p2p-circuit/'))-Number(b.includes('/p2p-circuit/')))){
     try{await r.rpc('dial',{address});p.route=address.includes('/p2p-circuit/')?'Relayed':'Direct';p.error=null;break}catch(e){p.error=e.message}
    }
   }
   try{if(r.info&&this.cfg().enabled&&this.shaped&&!this.closed)r.info=await r.rpc('status',{},'GET')}catch{}
  }
 }
 async snapshot(){
  for(const r of this.activeRepos()){
   const rows=this.localRows().filter(x=>x.store_id===r.config.id).map(({cid,name,size,hash})=>({cid,name,size,hash}));
   const data=JSON.stringify(rows);
   if(Buffer.byteLength(data)>16*1024*1024){this.error='Local catalog exceeds 16 MiB snapshot limit';continue}
   await atomic(path.join(r.dir,'rt2-catalog.json'),data);
   try{await this.library.sharedLibrary?.snapshot(r)}catch(e){if(this.library.sharedLibrary)this.library.sharedLibrary.lastError=e.message}
  }
 }
 async pullCatalogs(){
  const repos=this.activeRepos();if(!repos.length)return;
  for(const p of this.onlinePeers().slice(0,64)){
   const r=repos.find(r=>r.info.connections.some(x=>x.Peer===p.peer));if(!r)continue;
   await this.library.sharedLibrary?.pull(r,p);
   try{
    const list=await r.rpc('catalog',{peer:p.peer},'GET');
    if(!Array.isArray(list)||list.length>100000||!list.every(validItem))throw Error('Invalid catalog');
    const db=this.store.db;db.exec('BEGIN IMMEDIATE');
    try{db.prepare('DELETE FROM net_remote WHERE peer=?').run(p.peer);const put=db.prepare('INSERT OR IGNORE INTO net_remote VALUES(?,?,?)');
     for(const x of list){this.remember(x);const existing=db.prepare('SELECT size,hash FROM net_items WHERE cid=?').get(x.cid);if(existing.size===x.size&&existing.hash===x.hash)put.run(p.peer,x.cid,now())}
     db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    p.catalogAt=now();p.error=null;
   }catch(e){p.error=e.message}
  }
 }
 availability(){
  const locals=new Set(this.localRows().map(x=>x.cid)),peers=this.onlinePeers(),byPeer=new Map(peers.map(p=>[p.peer,p]));
  const map=new Map();for(const cid of locals)map.set(cid,new Set([this.id]));
  for(const x of this.store.db.prepare('SELECT * FROM net_remote WHERE seen>?').all(now()-TTL)){
   const p=byPeer.get(x.peer);if(!p)continue;if(!map.has(x.cid))map.set(x.cid,new Set());map.get(x.cid).add(p.node);
  }
  return map;
 }
 pickStore(size){return this.activeRepos().filter(r=>r.free>=size*1.15+1048576).sort((a,b)=>b.free-a.free)[0]}
 async chooseWork(c){
  const db=this.store.db,avail=this.availability(),local=new Set(this.localRows().map(x=>x.cid));
  // First make a remote copy of vulnerable content, before filling local
  // disk with more imports. Deterministic ranking avoids every peer
  // independently downloading the same under-replicated file.
  const items=db.prepare('SELECT * FROM net_items ORDER BY size ASC').all().filter(x=>!local.has(x.cid)&&avail.get(x.cid)?.size);
  items.sort((a,b)=>avail.get(a.cid).size-avail.get(b.cid).size||a.size-b.size);
  for(const x of items){
   const r=this.pickStore(x.size);if(!r)continue;
   const nodes=new Map([[this.id,{id:this.id,free:r.free,has:false}]]);
   for(const p of this.onlinePeers()){const old=nodes.get(p.node);nodes.set(p.node,{id:p.node,free:Math.max(old?.free||0,p.free),has:avail.get(x.cid).has(p.node)})}
   if(rankTargets(x,[...nodes.values()],c.replicas).includes(this.id))return {kind:'replicate',item:x,repo:r};
  }
  for(const x of [...(c.shareOriginals?this.library.rows.filter(x=>this.store.config().roots.find(r=>r.id===x.root_id)?.shareOriginals!==false):[]),...(this.library.contributions?.approvedRows()||[])]){
   const old=db.prepare('SELECT * FROM net_sources WHERE path=?').get(x.path);
   if(old?.size===x.size&&old?.mtime===x.mtime&&local.has(old.cid))continue;
   const r=this.pickStore(x.size);if(r)return {kind:'import',item:x,repo:r};
  }
  return null;
 }
 launch(job){
  if(this.transfer)return this.transfer;
  this.activity=job.kind+': '+(job.item.name||job.item.relative);
  this.progress={kind:job.kind,name:job.item.name||job.item.relative,bytes:0,total:job.item.size,started:now(),stage:job.kind==='import'?'hashing':'downloading'};
  this.transfer=this.perform(job).catch(e=>{this.error=e.message;this.lastRepair=now()+15000;throw e}).finally(()=>{this.transfer=null;this.activity=null;this.progress=null});
  this.transfer.catch(()=>{});return this.transfer;
 }
 async perform({kind,item,repo:r}){
  if(!this.shaped||!this.cfg().enabled||!r.info)throw Error('Storage networking is paused');
  if(kind==='import'){
   const source=item.path;let file=source;
   if(source.startsWith('nas:')){if(this.progress)this.progress.stage='NAS cache';file=await this.library.nas.ensure(item);this.library.nas.leases.add(file)}
   try{
   const before=await fs.stat(file);if(before.size!==item.size)throw Error('Source changed');
   const hash=await fileHash(file,n=>{if(this.progress)this.progress.bytes=n});
   // Deduplicate equal content even when it occurs in different source roots.
   const existing=this.localRows().find(x=>x.hash===hash&&x.size===item.size);
   if(existing){
    this.store.db.prepare('INSERT INTO net_sources VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,cid=excluded.cid').run(item.path,item.size,item.mtime,existing.cid);
    return;
   }
   await r.capacity();if(r.free<item.size*1.15+1048576)throw Error('Insufficient import capacity');
   if(!this.shaped||!this.cfg().enabled||!r.info)throw Error('Storage networking paused during import');
   if(this.progress){this.progress.stage='importing';this.progress.bytes=0}
   const cid=await r.import(file);
   const after=await fs.stat(file);
   if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||!CID.test(cid))throw Error('Source changed during import');
   const row={cid,name:item.relative,size:item.size,hash};
   this.copy(row,r);
   this.store.db.prepare('INSERT INTO net_sources VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,cid=excluded.cid').run(item.path,item.size,item.mtime,cid);
   }finally{if(source.startsWith('nas:'))this.library.nas.leases.delete(file)}
  }else{await r.retrieve(item,n=>{if(this.progress)this.progress.bytes=n});if(this.progress)this.progress.stage='pinning';this.copy(item,r)}
  await r.capacity();await this.snapshot();this.lastAnnounce=0;
 }
 playable(){
  if(this.closed||!this.cfg().enabled||!this.shaped)return [];
  const unique=new Map();for(const x of this.localRows()){const r=this.repos.get(x.store_id);unique.set(x.cid,{relative:x.name,path:r.url(x.cid),size:x.size,root_id:r.config.id,cid:x.cid})}
  return [...unique.values()];
 }
 availableItems(){
  if(this.closed||!this.cfg().enabled||!this.shaped)return [];
  const available=this.availability();
  return this.store.db.prepare('SELECT * FROM net_items').all().filter(x=>available.get(x.cid)?.size);
 }
 async ensure(cid,signal){
  if(!CID.test(cid))throw Error('Invalid media CID');
  this.foreground=(this.foreground||0)+1;
  try{
   while(true){
    signal?.throwIfAborted();
    if(this.closed||!this.cfg().enabled||!this.shaped)throw Error('Shared storage is unavailable');
    const existing=this.playable().find(x=>x.cid===cid);if(existing)return existing;
    const item=this.availableItems().find(x=>x.cid===cid);if(!item)throw Error('No online copy of this file');
    if(this.transfer){
     // Waiting requests do not cancel a shared replication/transfer.
     await new Promise(r=>setTimeout(r,500));continue;
    }
    const repo=this.pickStore(item.size);if(!repo)throw Error('Not enough shared storage capacity');
    const transfer=this.launch({kind:'download',item,repo});
    // Cancellation abandons only this playback request, not another
    // theater's copy of the same download or the verified replica.
    while(this.transfer===transfer){signal?.throwIfAborted();await new Promise(r=>setTimeout(r,500))}
    await transfer;
   }
  }finally{this.foreground--}
 }
 async resolve(q){const item=this.availableItems().find(x=>x.name.toLowerCase().includes(q.toLowerCase()));return item?this.ensure(item.cid):null}
 catalog(q='',offset=0){
  const avail=this.availability(),locals=new Set(this.localRows().map(x=>x.cid)),o=Math.max(0,Math.floor(offset)||0);
  const rows=this.store.db.prepare('SELECT * FROM net_items WHERE lower(name) LIKE ? ORDER BY name COLLATE NOCASE').all('%'+q.toLowerCase()+'%');
  return {total:rows.length,items:rows.slice(o,o+100).map(x=>({...x,onlineCopies:avail.get(x.cid)?.size||0,local:locals.has(x.cid)}))};
 }
 status(){
  const c=this.cfg(),connected=new Map();for(const r of this.activeRepos())for(const x of r.info.connections){const p=this.peers.get(x.Peer);if(!p||now()-p.seen>TTL)continue;const direct=!x.Remote.includes('/p2p-circuit');connected.set(p.node,!!connected.get(p.node)||direct)}
  const mapping=c.autoMapping&&!c.publicHost&&this.mapping?.expires>now()&&Number.isFinite(this.mapping.updated)&&this.mapping.updated<=now()+10000&&now()-this.mapping.updated<120000?this.mapping:null;
  const ownAddresses=c.publicHost?(this.manualIPs||[]):[...(mapping?.address?[mapping.address]:[]),...this.activeRepos().flatMap(r=>(r.info.addresses||[]).filter(publicAddress).map(a=>a.split('/')[2]))];
  const inbound=reachability(c.enabled&&this.shaped?this.activeRepos():[],ownAddresses);
  const connectivity={...inbound,tcpPorts:mapping?.tcpPorts||mapping?.ports||[],udpPorts:mapping?.udpPorts||[],lanAddress:mapping?.lanAddress||null,connected:connected.size,direct:[...connected.values()].filter(Boolean).length,relayed:[...connected.values()].filter(x=>!x).length,discovered:new Set(this.onlinePeers().map(p=>p.node)).size,method:c.publicHost?'Manual address':mapping?.method||null,address:c.publicHost||mapping?.address||null,mappedPorts:mapping?.ports||[],error:mapping?.error||null,privateWAN:!!mapping?.privateWAN,automatic:c.autoMapping,helperSeen:!!mapping};
  return {enabled:c.enabled,shaped:this.shaped,connectivity,uploadKbps:c.uploadKbps,bandwidth:this.bandwidthStats||null,activity:this.activity,progress:this.progress||null,waitingPlayback:this.foreground||0,error:this.error,catalogCount:this.store.db.prepare('SELECT count(*) n FROM net_items').get().n,localCount:new Set(this.localRows().map(x=>x.cid)).size,peerCount:new Set(this.onlinePeers().map(x=>x.node)).size,stores:[...this.repos.values()].map(r=>r.status()),peers:[...this.peers.values()].map(p=>({peer:p.peer,name:p.name,free:p.free,online:now()-p.seen<TTL,route:p.route,error:p.error})),discovery:this.discovery.status()};
 }
 close(){this.closed=true;this.discovery.close();for(const r of this.repos.values())r.stop()}
}
