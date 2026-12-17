// All displayed totals derive from MediaStorage's measured location state.
// A shared physical volume can satisfy several folder budgets, but its
// free space can only be spent once.
export function summarizeStorage(locations=[]){
  const enabled=(locations||[]).filter(x=>x.enabled);
  const online=enabled.filter(x=>x.online),groups=new Map();
  const result={enabled:enabled.length,online:online.length,unavailable:enabled.length-online.length,
    available:0,used:0,cache:0,replica:0,contributions:0,other:0};
  for(const s of online){
    for(const k of ['used','cache','replica','contributions','other'])result[k]+=s[k]||0;
    const key=s.device??s.id;
    const g=groups.get(key)||{quota:0,physical:Infinity};
    g.quota+=Math.max(0,s.quotaHeadroom??s.available??0);
    if(Number.isFinite(s.physicalHeadroom))g.physical=Math.min(g.physical,Math.max(0,s.physicalHeadroom));
    groups.set(key,g);
  }
  for(const g of groups.values())result.available+=Math.min(g.quota,g.physical);
  return result;
}
