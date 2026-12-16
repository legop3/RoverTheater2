// Resolve user-facing names to immutable descriptors without downloading.
// The only trusted paths are indexed local files, configured streams, and CIDs.
const normalize=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function rankName(q,name){
 const a=normalize(q),b=normalize(name);if(!a||!b)return 0;
 if(a===b)return 1000;
 if(b.includes(a))return 500-a.length/100+b.length/-1000;
 const tokens=a.split(' ');if(tokens.every(t=>b.includes(t)))return 250;
 return 0;
}
// One search across all available media sources. Stable source priority is
// only a tiebreaker; an exact title must beat a fuzzy match in another source.
export function searchMedia(q,library,c){
 const candidates=[
  ...library.local().map(x=>({kind:'local',relative:x.relative,path:x.path})),
  ...library.shared().map(x=>({kind:'shared',relative:x.name,cid:x.cid,size:x.size})),
  ...(library.remoteOriginals?.()||[]).map(x=>({kind:'original',relative:x.name,id:x.id,node:x.node,size:x.size})),
  ...(library.streams?.()||c.streams).map(x=>({kind:'stream',relative:x.name,path:x.url,usable:x.usable!==false,...(x.local===false?{peerStream:true}:{})}))
 ];
 const seen=new Set();
 return candidates.map(x=>({item:x,score:rankName(q,x.relative)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).filter(({item})=>{const key=item.relative.toLowerCase();if(seen.has(key))return false;seen.add(key);return true}).map(x=>x.item);
}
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
 const item=searchMedia(q,library,c)[0];
 if(!item)throw Error('No library match for '+q+(c.youtube?'. Use !youtube to search YouTube.':'.'));
 if(item.usable===false)throw Error('Stream needs operator approval');
 return item;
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
export const COMMANDS={
 find:{usage:'find <title>',description:'Search the shared library'},
 play:{usage:'play <title or URL>',description:'Play now',mutates:true},
 q:{usage:'queue [title or URL]',description:'View queue or add media',mutates:true},
 youtube:{usage:'youtube <search>',description:'Search YouTube and play',mutates:true},
 pause:{usage:'pause',description:'Pause current media',mutates:true},
 resume:{usage:'resume',description:'Resume current media',mutates:true},
 skip:{usage:'skip',description:'Skip current media',mutates:true},
 now:{usage:'now',description:'Current playback'},
 info:{usage:'info',description:'Theater status'},
 streams:{usage:'streams',description:'List streams'},
 contribute:{usage:'contribute',description:'Upload media'},
 help:{usage:'help',description:'Show commands'}
};
export const changesPlayback=(cmd,q)=>COMMANDS[cmd]?.mutates===true&&(cmd!=='q'||!!q);
export function commandHelp(prefix='!'){return Object.values(COMMANDS).map(x=>prefix+x.usage+' — '+x.description).join('\n')}
export function parseCommand(text,prefix){
 const [token,...rest]=text.trim().split(/\s+/);if(!token.startsWith(prefix))return null;
 const raw=token.slice(prefix.length).toLowerCase(),cmd=({p:'play',tfind:'play',queue:'q',search:'find',yt:'youtube',ls:'streams',s:'skip',tskip:'skip',tsk:'skip',h:'help'})[raw]||raw;
 return {cmd,q:rest.join(' ')};
}
