import {randomUUID} from 'node:crypto';
import path from 'node:path';
export const within=(base,p)=>p===base||p.startsWith(base+'/');
export const newTheater=()=>({id:randomUUID(),name:'Theater',enabled:false,autoplay:true,mrrUrl:'',prefix:'!',screenName:'',screen:0,fullscreen:true,audioDevice:'',volume:75});
export const defaultConfig=()=>({roots:[{id:randomUUID(),path:'/media',enabled:true}],theaters:[newTheater()],scanSeconds:60});
function str(v,n,max=500){if(typeof v!=='string'||v.length>max)throw Error('Invalid '+n);return v.trim();}
function bool(v){if(typeof v!=='boolean')throw Error('Expected boolean');return v;}
function num(v,min,max){if(!Number.isInteger(v)||v<min||v>max)throw Error('Expected integer '+min+'–'+max);return v;}
function id(v){if(typeof v!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(v))throw Error('Invalid ID');return v;}
export function validateConfig(c){
 if(!c||!Array.isArray(c.roots)||!Array.isArray(c.theaters)||c.roots.length>64||c.theaters.length>32)throw Error('Invalid configuration');
 const roots=c.roots.map(r=>{const p=str(r.path,'storage path',1000);if(!path.isAbsolute(p)||!within('/media',path.resolve(p)))throw Error('Mount storage under /media');return {id:id(r.id),path:path.resolve(p),enabled:bool(r.enabled)};});
 const theaters=c.theaters.map(t=>{
  const mrrUrl=str(t.mrrUrl,'MRR URL',1000);
  if(mrrUrl){const u=new URL(mrrUrl);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('MRR URL must be HTTP(S) without credentials');}
  const name=str(t.name,'name',80),prefix=str(t.prefix,'prefix',40);
  if(!name||!prefix||/\s/.test(prefix))throw Error('Name and whitespace-free command prefix required');
  return {id:id(t.id),name,enabled:bool(t.enabled),autoplay:bool(t.autoplay),mrrUrl,prefix,screenName:str(t.screenName,'output name'),screen:num(t.screen,0,32),fullscreen:bool(t.fullscreen),audioDevice:str(t.audioDevice,'audio device'),volume:num(t.volume,0,100)};
 });
 for(const a of [roots,theaters])if(new Set(a.map(x=>x.id)).size!==a.length)throw Error('Duplicate IDs');
 const active=theaters.filter(t=>t.enabled&&t.mrrUrl);
 if(new Set(active.map(t=>t.mrrUrl.replace(/\/+$/,'')+' '+t.prefix)).size!==active.length)throw Error('Use distinct command prefixes on the same MRR instance for now');
 return {roots,theaters,scanSeconds:num(c.scanSeconds,10,3600)};
}
