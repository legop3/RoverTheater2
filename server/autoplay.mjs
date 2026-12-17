// A cycle is a set of titles actually started, not a precomputed playlist.
// Reconcile against the live catalog on each choice, so new sources join
// immediately and offline sources cannot block playback.
import { createHash } from 'node:crypto';
import { displayTitle } from './playback-display.mjs';

const normalize = s => String(s || '').normalize('NFKC').trim().toLowerCase();
const filename = s => normalize(String(s || '').split(/[\\/]/).pop());
const digest = s => createHash('sha256').update(s).digest('hex');
// Do not use shortened UI titles as identity. Name + byte size is a fallback
// for copies that have no content ID, not proof of byte-identical content.
export const titleKey = item => digest(filename(item.relative)+'\n'+(Number.isFinite(item.size)?item.size:'unknown'));
export const sourceKey = item => item.sourcePath || item.path || (item.id ? 'peer:'+item.node+'/'+item.id : item.cid || '');
export function catalog(library, includeAudio, isAudioFile) {
  const local=library.local().map(x=>({...x,kind:'local'}));
  const shared=library.shared().map(x=>({...x,kind:'shared',relative:x.name}));
  const originals=(library.remoteOriginals?.()||[]).map(x=>({...x,kind:'original',relative:x.name}));
  const groups=[], byName=new Map(), byCid=new Map();
  // Union aliases by known CID or matching filename and byte size. Keep all
  // source alternatives so a failed preferred copy can fall back to another.
  for(const item of [...local,...shared,...originals]){
    if(!item.relative||(!includeAudio&&isAudioFile(item.relative)))continue;
    const name=titleKey(item), cid=item.cid;
    const match=byName.get(name), b=cid&&byCid.get(cid);
    const a=match&&(!cid||!match.cids.size||match.cids.has(cid))?match:null;
    let g=a||b;
    if(!g){g={keys:new Set(),items:[],cids:new Set()};groups.push(g);}
    if(a&&b&&a!==b){
      for(const k of b.keys){g.keys.add(k);byName.set(k,g);}
      for(const k of b.cids){g.cids.add(k);byCid.set(k,g);}
      g.items.push(...b.items);b.merged=true;
    }
    g.keys.add(name);byName.set(name,g);
    if(cid){g.cids.add(cid);byCid.set(cid,g);}
    g.items.push(item);
  }
  return groups.filter(g=>!g.merged).map(g=>{
    const keys=[...g.keys,...[...g.cids].map(cid=>digest('cid:'+cid))].sort();
    return {keys,items:g.items.sort((a,b)=>priority(a,library)-priority(b,library))};
  });
}
function priority(item,library){
  if(item.kind==='local')return (library.isDirectLocal?.(item)??!item.path?.startsWith('nas:'))?0:2;
  return item.kind==='shared'?1:3;
}
const reservedTitle = item => normalize(displayTitle(item.relative,1000));
export function chooseAutoplay(groups, history, failed, reserved, random=Math.random) {
  const blocked=new Set([...reserved].map(s=>normalize(displayTitle(s,1000))));
  const played=new Set(history.played), last=new Set(history.last);
  const available=groups.map(g=>({...g,item:g.items.find(i=>!failed.has(sourceKey(i)))})).filter(g=>g.item);
  if(!available.length)return null;
  const unplayed=available.filter(g=>!g.keys.some(k=>played.has(k)));
  // A temporarily failed unseen title must not stall the theater or reset
  // its cycle. Repeat an available title only until an unseen source recovers.
  const remaining=groups.some(g=>!g.keys.some(k=>played.has(k)));
  const reset=!unplayed.length&&!remaining;
  let pool=unplayed.length?unplayed:available;
  const distinct=pool.filter(g=>!g.items.some(i=>blocked.has(reservedTitle(i))));
  if(distinct.length)pool=distinct;
  const notLast=pool.filter(g=>!g.keys.some(k=>last.has(k)));
  if(notLast.length)pool=notLast;
  const selected=pool[Math.floor(random()*pool.length)];
  return {item:selected.item,row:null,autoplay:{keys:selected.keys,reset,cycle:history.cycle}};
}
export function emptyHistory(){return {cycle:0,played:[],last:[]};}
export function recordAutoplay(history, choice){
  // A speculative prefetch must not reset a newer cycle.
  if(choice.cycle!==history.cycle)return history;
  return {cycle:history.cycle+Number(choice.reset),played:[...new Set([...(choice.reset?[]:history.played),...choice.keys])],last:choice.keys};
}
