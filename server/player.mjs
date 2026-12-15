import {spawn} from 'node:child_process';
import {basename} from 'node:path';
import {io} from 'socket.io-client';
import {immutableJSONPatch} from 'immutable-json-patch';
export function mpvArgs(c){
 const a=['--idle=yes','--force-window=yes','--no-terminal','--input-ipc-client=fd://3','--hwdec=auto-safe','--af=loudnorm','--volume='+c.volume];
 if(c.fullscreen)a.push('--fullscreen=yes');
 if(c.screenName)a.push('--screen-name='+c.screenName,'--fs-screen-name='+c.screenName);
 else a.push('--screen='+c.screen,'--fs-screen='+c.screen);
 if(c.audioDevice)a.push('--audio-device='+c.audioDevice);
 return a;
}
export class Theater{
 constructor(config,library,store,{headless=false,spawnProcess=spawn}={}){
  Object.assign(this,{config,library,store,headless,spawnProcess,proc:null,closed:false,ready:false,session:null,revision:null,current:null,next:null,stopping:false,retryAt:0,previous:null,error:null,state:'starting',props:{},buffer:'',stderr:''});
  if(config.enabled&&config.mrrUrl)this.connect();
 }
 allowed(){return !this.config.mrrUrl||(this.ready&&['open','turns'].includes(this.session?.mode));}
 connect(){
  const s=this.socket=io(this.config.mrrUrl,{transports:['websocket','polling'],query:{role:'spectator'},timeout:15000});let gen=0;
  const ack=(event,data)=>new Promise((resolve,reject)=>s.timeout(10000).emit(event,data,(err,res={})=>err||res.error?reject(err||Error(res.error)):resolve(res)));
  s.on('connect',async()=>{const token=++gen;this.ready=false;try{await ack('nickname:set',{nickname:this.config.name});await ack('session:setRole',{role:'spectator'});if(token===gen&&s.connected){this.ready=true;s.emit('session:resync');}}catch(e){if(token===gen)this.error='MRR handshake: '+e.message;}});
  s.on('disconnect',()=>{gen++;this.ready=false;this.session=null;this.revision=null;});
  s.on('connect_error',e=>{this.error='MRR: '+e.message;});
  s.on('session:sync',(session,revision)=>{this.session=session;this.revision=revision;});
  s.on('session:patch',({revision,operations})=>{if(this.session&&revision===this.revision+1){try{this.session=immutableJSONPatch(this.session,operations);this.revision=revision;return;}catch{}}this.session=null;this.revision=null;s.emit('session:resync');});
  s.on('chat:message',async m=>{
   if(!this.ready||m?.bot||m?.hidden||typeof m?.text!=='string')return;
   const [token,...rest]=m.text.trim().split(/\s+/),prefix=this.config.prefix;
   if(!token.startsWith(prefix))return;
   const cmd=token.slice(prefix.length).toLowerCase(),q=rest.join(' ');
   const send=text=>{if(s.connected&&this.ready)s.timeout(10000).emit('chat:send',{text,bot:true},()=>{});};
   if(cmd==='help')return send(prefix+'play <filename>, '+prefix+'q <filename>, '+prefix+'skip, '+prefix+'now, '+prefix+'info');
   if(cmd==='now'||cmd==='info')return send(this.config.name+': '+this.state+' — '+(this.current?.relative||'nothing playing')+(cmd==='info'?' | '+this.library.available().length+' available | '+this.store.queue(this.config.id).length+' queued':''));
   if(!['play','p','q','skip','s','tskip','tsk'].includes(cmd))return;
   if(!this.allowed()||this.headless)return send('Theater unavailable: '+this.state);
   if(['skip','s','tskip','tsk'].includes(cmd)){this.stopCurrent();return send('Skipping.');}
   let item;try{item=await this.library.resolve(q);}catch(e){return send('Media unavailable: '+e.message);}if(!item)return send('No available media matches '+q);
   if(cmd==='q'){this.store.enqueue(this.config.id,item.path);return send('Queued: '+item.relative);}
   this.next=item;this.stopCurrent();send('Preparing: '+item.relative);
  });
 }
 start(){
  if(this.proc||this.closed||this.headless||Date.now()<this.retryAt)return;
  this.state='starting player';this.stderr='';this.buffer='';
  let child;try{child=this.spawnProcess('mpv',mpvArgs(this.config),{stdio:['ignore','ignore','pipe','pipe']});}catch(e){this.error=e.message;this.retryAt=Date.now()+5000;return;}
  this.proc=child;
  child.stderr?.on('data',d=>{this.stderr=(this.stderr+d).slice(-2000);});
  const ipc=child.stdio[3];ipc?.setEncoding('utf8');
  ipc?.on('data',d=>{if(this.proc!==child)return;this.buffer+=d;if(this.buffer.length>1048576){child.kill();return;}let i;while((i=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,i);this.buffer=this.buffer.slice(i+1);try{this.event(JSON.parse(line));}catch{}}});
  ipc?.on('error',e=>{if(this.proc===child){this.error='mpv IPC: '+e.message;child.kill();}});
  child.on('error',e=>{this.error='mpv: '+e.message;});
  child.on('close',(code,signal)=>{if(this.proc!==child)return;this.proc=null;this.current=null;this.stopping=false;this.props={};this.retryAt=Date.now()+5000;if(!this.closed){this.state='player stopped';this.error='mpv exited ('+(code??signal)+') '+this.stderr.trim();}});
  child.once('spawn',()=>{if(this.proc===child)for(const [i,p] of ['duration','time-pos','pause','paused-for-cache','media-title'].entries())this.command(['observe_property',i,p]);});
 }
 command(command){const ipc=this.proc?.stdio[3];if(!ipc?.writable)return false;try{ipc.write(JSON.stringify({command})+'\n');return true;}catch{return false;}}
 event(e){
  if(e.event==='property-change')this.props[e.name]=e.data;
  if(e.event==='playback-restart'&&this.current){this.state='playing';this.error=null;}
  if(e.event==='end-file'){if(this.current)this.previous=this.current.path;if(e.reason==='error'){this.error='Playback failed: '+(e.file_error||e.error||'unknown');this.retryAt=Date.now()+3000;}this.current=null;this.props={};this.stopping=false;this.state='idle';}
 }
 stopCurrent(){if(this.current&&!this.stopping){this.stopping=true;this.stopDeadline=Date.now()+5000;this.command(['stop']);}}
 tick(){
  if(this.closed)return;
  if(!this.config.enabled||this.headless){this.state=this.headless?'headless':'disabled';return;}
  if(!this.allowed()){this.stopCurrent();if(this.stopping&&Date.now()>this.stopDeadline)this.proc?.kill();this.state='waiting for MRR';return;}
  if(this.stopping){if(Date.now()>this.stopDeadline)this.proc?.kill();return;}
  if(!this.proc){this.start();return;}
  if(this.current){if(this.state==='opening'&&Date.now()>this.openDeadline){this.error='Playback open timed out';this.stopCurrent();}return;}
  if(Date.now()<this.retryAt)return;
  const available=this.library.available();let item=this.next;this.next=null;
  if(item&&!available.some(a=>a.path===item.path))item=null;
  if(!item)for(const r of this.store.queue(this.config.id)){this.store.removeRequest(r.id);item=available.find(a=>a.path===r.path);if(item)break;}
  if(!item&&this.config.autoplay&&available.length){const pool=available.filter(r=>r.path!==this.previous);const choices=pool.length?pool:available;item=choices[Math.floor(Math.random()*choices.length)];}
  if(!item){this.state=this.config.autoplay?'waiting for media':'idle';return;}
  this.current=item;this.props={};this.state='opening';this.openDeadline=Date.now()+30000;
  const opts=/\.(mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(item.relative)?{'lavfi-complex':'[aid1]asplit[ao][a];[a]showcqt[vo]'}:{'lavfi-complex':''};
  if(!this.command(['loadfile',item.path,'replace',-1,opts])){this.current=null;this.retryAt=Date.now()+3000;}
 }
 status(){return {id:this.config.id,name:this.config.name,state:this.props['paused-for-cache']?'buffering':this.props.pause?'paused':this.state,current:this.current?.relative||null,duration:this.props.duration??null,position:this.props['time-pos']??null,queue:this.store.queue(this.config.id).map(r=>basename(r.path)),mrr:{url:this.config.mrrUrl,connected:this.ready,mode:this.session?.mode??null},error:this.error};}
 close(){this.closed=true;this.socket?.disconnect();this.proc?.kill('SIGTERM');}
}
export class Players{
 constructor(library,store,options){Object.assign(this,{library,store,options,items:new Map()});}
 apply(config){const ids=new Set(config.theaters.map(t=>t.id));for(const [id,t] of this.items)if(!ids.has(id)){t.close();this.items.delete(id);}for(const c of config.theaters){const old=this.items.get(c.id);if(old&&JSON.stringify(old.config)===JSON.stringify(c))continue;old?.close();this.items.set(c.id,new Theater(c,this.library,this.store,this.options));}}
 tick(){for(const p of this.items.values())try{p.tick();}catch(e){p.error=e.message;}}
 status(){return [...this.items.values()].map(p=>p.status());}
 close(){for(const p of this.items.values())p.close();}
}
