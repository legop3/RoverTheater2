import {spawn} from 'node:child_process';
import {basename} from 'node:path';
import {io} from 'socket.io-client';
import {immutableJSONPatch} from 'immutable-json-patch';
import {selectRequest,legacyRequest,prepareRequest,parseCommand,searchMedia,commandHelp,changesPlayback} from './requests.mjs';
export function mpvArgs(c){
 const a=['--idle=yes','--force-window=yes','--no-terminal','--input-ipc-client=fd://3','--hwdec=auto-safe','--af=loudnorm','--alang=eng,en,english','--volume='+c.volume];
 if(c.fullscreen)a.push('--fullscreen=yes');
 if(c.screenName)a.push('--screen-name='+c.screenName,'--fs-screen-name='+c.screenName);
 else a.push('--screen='+c.screen,'--fs-screen='+c.screen);
 if(c.audioDevice)a.push('--audio-device='+c.audioDevice);
 return a;
}
export class Theater{
 constructor(config,library,store,{headless=false,spawnProcess=spawn,connect=io,managedChat=false}={}){
  Object.assign(this,{config,library,store,headless,spawnProcess,connectSocket:connect,managedChat,proc:null,closed:false,ready:false,session:null,revision:null,current:null,preparing:null,prefetch:null,stopping:false,retryAt:0,previous:null,error:null,state:'starting',props:{},buffer:'',stderr:''});
  if(config.enabled&&config.mrrUrl)this.connect();
 }
 allowed(){return !this.config.mrrUrl||(this.ready&&['open','turns'].includes(this.session?.mode))}
 send(text){if(this.socket?.connected&&this.ready)this.socket.timeout(10000).emit('chat:send',{text:String(text).slice(0,2000),bot:true},()=>{})}
 connect(){
  const s=this.socket=this.connectSocket(this.config.mrrUrl,{transports:['websocket','polling'],query:{role:'spectator'},timeout:15000});let gen=0;
  const ack=(event,data)=>new Promise((resolve,reject)=>s.timeout(10000).emit(event,data,(err,res={})=>err||res.error?reject(err||Error(res.error)):resolve(res)));
  s.on('connect',async()=>{const token=++gen;this.ready=false;try{await ack('nickname:set',{nickname:this.config.name});await ack('session:setRole',{role:'spectator'});if(token===gen&&s.connected){this.ready=true;s.emit('session:resync')}}catch(e){if(token===gen)this.error='MRR handshake: '+e.message}});
  s.on('disconnect',()=>{gen++;this.ready=false;this.session=null;this.revision=null});
  s.on('connect_error',e=>{this.error='MRR: '+e.message});
  s.on('session:sync',(session,revision)=>{this.session=session;this.revision=revision});
  s.on('session:patch',({revision,operations})=>{if(this.session&&revision===this.revision+1){try{this.session=immutableJSONPatch(this.session,operations);this.revision=revision;return}catch{}}this.session=null;this.revision=null;s.emit('session:resync')});
  s.on('chat:message',m=>{if(this.managedChat||!this.ready||m?.bot||m?.hidden||typeof m?.text!=='string')return;try{this.handleChat(m.text)}catch(e){this.send('Could not process command: '+e.message)}});
 }
 handleChat(text,reply=msg=>this.send(msg)){
  const p=this.config.prefix,parsed=parseCommand(text,p);if(!parsed)return;
  const {cmd,q}=parsed,c=this.store.config();
  if(cmd==='help')return reply(commandHelp(p)+(this.managedChat?'\n!theaters · !theaters all · !play @ADDRESS <title>':''));
  if(cmd==='find'){
   if(!q)return reply('Usage: '+p+'find <title>');
   const matches=searchMedia(q,this.library,c.playback);
   return reply(matches.length?matches.slice(0,8).map(x=>x.relative+' ['+(x.kind==='local'?'here':x.kind==='stream'?'stream':'shared')+(x.usable===false?', approval needed':'')+']').join('\n')+(matches.length>8?'\n'+matches.length+' matches; narrow your search.':''):'No matching media.');
  }
  if(cmd==='q'&&!q){
   const rows=this.store.queue(this.config.id),lines=rows.slice(0,10).map((row,i)=>(i+1)+'. '+(legacyRequest(row,this.library)?.relative||basename(row.path)));
   return reply(rows.length?lines.join('\n')+(rows.length>10?'\n'+rows.length+' queued in total.':''):'Queue is empty.');
  }
  if(cmd==='contribute'){const u=c.contributions;return reply(u.enabled&&u.publicUrl?'Contribute media: '+u.publicUrl:'Public contributions are not available here.')}
  if(cmd==='streams')return reply((this.library.streams?.()||c.playback.streams).map(x=>x.name+(x.usable===false?' (approval needed)':'')).join(' · ')||'No stream aliases configured');
  if(cmd==='now'||cmd==='info'){
   const fmt=n=>Number.isFinite(n)?Math.floor(n/60)+':'+String(Math.floor(n%60)).padStart(2,'0'):'—';
   return reply(this.config.name+': '+this.state+' — '+(this.title()||'nothing playing')+' ('+fmt(this.props['time-pos'])+' / '+fmt(this.props.duration)+')'+(cmd==='info'?' | '+this.library.available().length+' local/playable | '+this.library.shared().length+' shared | '+this.store.queue(this.config.id).length+' queued | '+c.playback.streams.length+' streams':''));
  }
  if(!changesPlayback(cmd,q))return;
  if(!this.allowed()||this.headless)return reply('Theater unavailable: '+this.state);
  if(cmd==='pause'||cmd==='resume'){
   if(!this.current||this.stopping||this.state!=='playing')return reply('Nothing is playing.');
   if(!this.command(['set_property','pause',cmd==='pause']))return reply('Player unavailable.');
   return reply(cmd==='pause'?'Paused.':'Resumed.');
  }
  if(cmd==='skip'){
   const had=this.current||this.preparing||this.store.queue(this.config.id).some(x=>x.immediate);
   if(this.preparing?.row)this.store.removeRequest(this.preparing.row.id);
   this.store.removeImmediate(this.config.id);this.cancelPrepare();this.stopCurrent();return reply(had?'Skipping.':'Nothing to skip.');
  }
  const item=selectRequest(q,this.library,c.playback,{youtube:cmd==='youtube'});
  if(this.store.queue(this.config.id).length>=200)throw Error('Queue is full');
  const immediate=cmd!=='q';this.store.enqueueMedia(this.config.id,item,immediate);
  if(immediate){this.cancelPrepare();this.stopCurrent()}
  reply((immediate?'Preparing: ':'Queued: ')+item.relative);
 }
 title(){return this.props['media-title']&&['youtube','stream','url'].includes(this.current?.kind)?this.props['media-title']:this.current?.relative||this.preparing?.item.relative||null}
 start(){
  if(this.proc||this.closed||this.headless||Date.now()<this.retryAt)return;
  this.state='starting player';this.stderr='';this.buffer='';
  let child;try{child=this.spawnProcess('mpv',mpvArgs(this.config),{stdio:['ignore','ignore','pipe','pipe']})}catch(e){this.error=e.message;this.retryAt=Date.now()+5000;return}
  this.proc=child;child.stderr?.on('data',d=>{this.stderr=(this.stderr+d).slice(-2000)});
  const ipc=child.stdio[3];ipc?.setEncoding('utf8');
  ipc?.on('data',d=>{if(this.proc!==child)return;this.buffer+=d;if(this.buffer.length>1048576){child.kill();return}let i;while((i=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,i);this.buffer=this.buffer.slice(i+1);try{this.event(JSON.parse(line))}catch{}}});
  ipc?.on('error',e=>{if(this.proc===child){this.error='mpv IPC: '+e.message;child.kill()}});
  child.on('error',e=>{this.error='mpv: '+e.message});
  child.on('close',(code,signal)=>{if(this.proc!==child)return;this.proc=null;this.cancelPrepare();this.current=null;this.stopping=false;this.props={};this.retryAt=Date.now()+5000;if(!this.closed){this.state='player stopped';this.error='mpv exited ('+(code??signal)+') '+this.stderr.trim()}});
  child.once('spawn',()=>{if(this.proc===child)for(const [i,p] of ['duration','time-pos','pause','paused-for-cache','media-title'].entries())this.command(['observe_property',i,p])});
 }
 command(command){const ipc=this.proc?.stdio[3];if(!ipc?.writable)return false;try{ipc.write(JSON.stringify({command})+'\n');return true}catch{return false}}
 event(e){
  if(e.event==='rt2-diagnostic'){this.stderr=(this.stderr+' '+e.message).slice(-2000);return}
  if(e.event==='rt2-error'){this.error=e.message;this.stderr=(this.stderr+' '+e.message).slice(-2000);return}
  if(e.event==='property-change')this.props[e.name]=e.data;
  if(e.event==='playback-restart'&&this.current&&!this.stopping){
   this.state='playing';this.error=null;
   if(this.current.row){this.store.removeRequest(this.current.row.id);this.current.row=null;this.send('Now playing: '+this.title())}
  }
  if(e.event==='end-file'){
   if(this.current){
    this.previous=this.current.cid||this.current.sourcePath||this.current.path;
    if(e.reason==='error'){this.error='Playback failed: '+(e.file_error||e.error||'unknown');this.retryAt=Date.now()+3000;if(this.current.row){this.store.removeRequest(this.current.row.id);this.send(this.error)}}
   }
   this.current=null;this.props={};this.stopping=false;this.state='idle';
  }
 }
 stopCurrent(){if(this.current&&!this.stopping){if(this.current.row&&this.allowed()){this.store.removeRequest(this.current.row.id);this.current.row=null}this.stopping=true;this.stopDeadline=Date.now()+5000;this.command(['stop'])}}
 cancelPrepare(){this.preparing?.controller.abort();this.preparing=null;this.prefetch?.controller.abort();this.prefetch=null}
 choose(){
  const row=this.store.queue(this.config.id)[0];
  if(row){const item=legacyRequest(row,this.library);if(!item){this.store.removeRequest(row.id);this.send('Queued source unavailable');return null}return {item,row}}
  if(!this.config.autoplay)return null;
  const local=this.library.local().map(x=>({kind:'local',relative:x.relative,path:x.path}));
  const shared=this.library.shared().map(x=>({kind:'shared',relative:x.name,cid:x.cid,size:x.size}));
  const originals=(this.library.remoteOriginals?.()||[]).filter(x=>!x.cid||!shared.some(s=>s.cid===x.cid)).map(x=>({kind:'original',relative:x.name,id:x.id,node:x.node,size:x.size}));
  const all=[...local,...shared,...originals],pool=all.filter(x=>(x.cid||x.path||(x.id?'peer:'+x.node+'/'+x.id:null))!==(this.current?.cid||this.current?.sourcePath||this.current?.path||this.previous)),choices=pool.length?pool:all;
  return choices.length?{item:choices[Math.floor(Math.random()*choices.length)],row:null}:null;
 }
 prepare(candidate){
  const controller=new AbortController(),job={...candidate,controller,done:false};
  job.promise=prepareRequest(job.item,this.library,controller.signal).then(item=>({item}),error=>({error})).then(result=>{job.done=true;job.result=result;return result});
  return job;
 }
 updatePrefetch(){
  if(!this.store.config().playback.prefetch||!this.current||this.state!=='playing')return;
  const row=this.store.queue(this.config.id)[0];
  if(this.prefetch&&((row?.id||null)===(this.prefetch.row?.id||null))&&!this.prefetch.result?.error)return;
  this.prefetch?.controller.abort();this.prefetch=null;
  const next=this.choose();if(next&&(['shared','original'].includes(next.item.kind)||next.item.path?.startsWith('nas:')))this.prefetch=this.prepare(next);
 }
 begin(job){
  const {item,error}=job.result;this.preparing=null;
  if(error){
   if(job.controller.signal.aborted)return;
   this.error=error.message;this.retryAt=Date.now()+5000;this.state='media unavailable';
   if(job.row){this.store.removeRequest(job.row.id);this.send('Could not prepare '+job.item.relative+': '+error.message)}
   return;
  }
  this.current={...item,row:job.row};this.props={};this.state='opening';this.openDeadline=Date.now()+60000;
  const opts=/\.(mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(item.relative)&&['local','shared','original'].includes(item.kind)?{'lavfi-complex':'[aid1]asplit[ao][a];[a]showcqt[vo]'}:{'lavfi-complex':''};
  if(!this.command(['loadfile',item.path,'replace',-1,opts])){this.current=null;this.retryAt=Date.now()+3000;this.proc?.kill()}
 }
 tick(){
  if(this.closed)return;
  if(!this.config.enabled||this.headless){this.state=this.headless?'headless':'disabled';return}
  if(!this.allowed()){this.cancelPrepare();this.stopCurrent();if(this.stopping&&Date.now()>this.stopDeadline)this.proc?.kill();this.state='waiting for MRR';return}
  if(this.stopping){if(Date.now()>this.stopDeadline)this.proc?.kill();return}
  if(!this.proc){this.start();return}
  if(this.current){
   if(this.state==='opening'&&Date.now()>this.openDeadline){this.error='Playback open timed out';if(this.current.row)this.send(this.error);this.stopCurrent()}
   else this.updatePrefetch();return;
  }
  if(Date.now()<this.retryAt)return;
  if(this.preparing){if(this.preparing.done)this.begin(this.preparing);return}
  const row=this.store.queue(this.config.id)[0];
  if(this.prefetch&&!this.prefetch.result?.error&&(this.prefetch.row?.id||null)===(row?.id||null)){this.preparing=this.prefetch;this.prefetch=null}
  else{this.prefetch?.controller.abort();this.prefetch=null;const next=this.choose();if(next)this.preparing=this.prepare(next)}
  if(!this.preparing){this.state=this.config.autoplay?'waiting for media':'idle';return}
  this.state='preparing '+this.preparing.item.kind;
 }
 status(){return {id:this.config.id,name:this.config.name,state:this.props['paused-for-cache']?'buffering':this.props.pause?'paused':this.state,current:this.title(),duration:this.props.duration??null,position:this.props['time-pos']??null,prefetch:this.prefetch?.item.relative||null,queue:this.store.queue(this.config.id).map(r=>{try{return JSON.parse(r.descriptor)?.relative||basename(r.path)}catch{return basename(r.path)}}),mrr:{url:this.config.mrrUrl,connected:this.ready,mode:this.session?.mode??null},error:this.error}}
 close(){this.closed=true;this.cancelPrepare();this.socket?.disconnect();this.proc?.kill('SIGTERM')}
}
export class Players{
 constructor(library,store,options){Object.assign(this,{library,store,options,items:new Map()})}
 apply(config){const ids=new Set(config.theaters.map(t=>t.id));for(const [id,t] of this.items)if(!ids.has(id)){t.close();this.items.delete(id)}for(const c of config.theaters){const old=this.items.get(c.id);if(old&&JSON.stringify(old.config)===JSON.stringify(c))continue;old?.close();this.items.set(c.id,new Theater(c,this.library,this.store,this.options))}}
 tick(){for(const p of this.items.values())try{p.tick()}catch(e){p.error=e.message}}
 status(){return [...this.items.values()].map(p=>p.status())}
 close(){for(const p of this.items.values())p.close()}
}
