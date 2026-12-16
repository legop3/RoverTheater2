// Resolve user-facing names to immutable descriptors without downloading.
// The only trusted paths are indexed local files, configured streams, and CIDs.
const normalize=s=>s.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
export function rankName(q,name){
 const a=normalize(q),b=normalize(name);if(!a||!b)return 0;
 if(a===b)return 1000;
 if(b.includes(a))return 500-a.length/100+b.length/-1000;
 const tokens=a.split(' ');if(tokens.every(t=>b.includes(t)))return 250;
 return 0;
}
function best(q,rows,name){return rows.map(x=>[rankName(q,name(x)),x]).filter(x=>x[0]>0).sort((a,b)=>b[0]-a[0])[0]?.[1]}
export function selectRequest(q,library,c,{youtube=false}={}){
 q=q.trim();if(!q||q.length>1500)throw Error('Enter a media name or URL');
 if(youtube){if(!c.youtube)throw Error('YouTube is disabled');return {kind:'youtube',relative:q,path:'ytdl://ytsearch1:'+q}}
 if(/^[a-z][a-z\d+.-]*:\/\//i.test(q)){
  const u=new URL(q);
  if(u.username||u.password||!['http:','https:'].includes(u.protocol))throw Error('Only HTTP(S) URLs without credentials are accepted');
  if(c.youtube&&['youtube.com','www.youtube.com','m.youtube.com','youtu.be'].includes(u.hostname))return {kind:'youtube',relative:q,path:u.href};
  if(!c.directUrls)throw Error('Unrestricted viewer URLs are disabled; use a configured stream alias');
  return {kind:'url',relative:q,path:u.href};
 }
 const stream=best(q,library.streams?.()||c.streams,x=>x.name);
 if(stream){if(stream.usable===false)throw Error('Stream is listed in the shared library; its URL needs operator approval');return {kind:'stream',relative:stream.name,path:stream.url,...(stream.local===false?{peerStream:true}:{})}}
 const local=best(q,library.local(),x=>x.relative);
 if(local)return {kind:'local',relative:local.relative,path:local.path};
 const remote=best(q,library.shared(),x=>x.name);
 if(remote)return {kind:'shared',relative:remote.name,cid:remote.cid,size:remote.size};
 const original=best(q,library.remoteOriginals?.()||[],x=>x.name);
 if(original)return {kind:'original',relative:original.name,id:original.id,node:original.node,size:original.size};
 if(c.youtube)return {kind:'youtube',relative:q,path:'ytdl://ytsearch1:'+q};
 throw Error('No available media matches '+q);
}
export function legacyRequest(row,library){
 if(row.descriptor){try{return JSON.parse(row.descriptor)}catch{return null}}
 const item=library.available().find(x=>x.path===row.path);
 return item?{kind:item.cid?'shared':'local',relative:item.relative,path:item.path,cid:item.cid}:null;
}
export async function prepareRequest(item,library,signal){
 signal?.throwIfAborted();
 if(item.kind==='local'){
  const row=library.local().find(x=>x.path===item.path);if(!row)throw Error('Local source is offline');
  if(row.path.startsWith('nas:'))return {...item,path:await library.nas.ensure(row,signal),sourcePath:item.path};
  return item;
 }
 if(item.kind==='shared'){
  try{const local=await library.network.ensure(item.cid,signal);signal?.throwIfAborted();return {...item,path:local.path}}
  catch(e){signal?.throwIfAborted();const original=library.remoteOriginals?.().find(x=>x.cid===item.cid);if(!original)throw e;return {...item,path:await library.sharedLibrary.ensure({...original,relative:original.name},signal),sourcePath:'peer:'+original.node+'/'+original.id}}
 }
 if(item.kind==='original')return {...item,path:await library.sharedLibrary.ensure(item,signal),sourcePath:'peer:'+item.node+'/'+item.id};
 if(item.kind==='stream'&&item.peerStream&&!library.streams?.().some(s=>s.url===item.path&&s.usable))throw Error('Shared stream is no longer approved or available');
 if(['youtube','url','stream'].includes(item.kind))return item;
 throw Error('Unknown playback source');
}
export function parseCommand(text,prefix){
 const [token,...rest]=text.trim().split(/\s+/);if(!token.startsWith(prefix))return null;
 const raw=token.slice(prefix.length).toLowerCase(),cmd=({p:'play',tfind:'play',yt:'youtube',ls:'streams',s:'skip',tskip:'skip',tsk:'skip',h:'help'})[raw]||raw;
 return {cmd,q:rest.join(' ')};
}
