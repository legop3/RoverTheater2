// Operator presentation of the coordinator's observations. These are not
// additional admission rules. Logical file sizes are estimates, not promises
// of freed IPFS blocks: DAGs may share blocks and datastore overhead varies.
const amount=n=>Number.isFinite(n)?Math.max(0,n):0;
export function retentionEstimate(s,payload={}){
  if(!s.online)return {};
  const replica=amount(s.replica);
  // Prioritize protected payload when there is block sharing or incomplete
  // measurement. Never label more bytes reclaimable than actually measured.
  const protectedReplica=Math.min(replica,amount(payload.protected));
  const reclaimable=Math.min(replica-protectedReplica,amount(payload.reclaimable));
  const protectedBytes=Math.min(amount(s.used),amount(s.contributions)+protectedReplica);
  return {protectedBytes,reclaimableBytes:Math.min(reclaimable,Math.max(0,amount(s.used)-protectedBytes)),
    unclassifiedBytes:Math.max(0,amount(s.used)-protectedBytes-reclaimable),
    conditionalContributionBytes:amount(payload.conditional),
    activeReaders:amount(payload.readers)};
}
export function storageOverview(states,estimates=new Map()){
  const locations=states.map(s=>({...s,...retentionEstimate(s,estimates.get(s.id))}));
  const enabled=locations.filter(s=>s.enabled),online=enabled.filter(s=>s.online);
  const summary={enabled:enabled.length,online:online.length,unavailable:enabled.length-online.length,
    allocation:0,onlineAllocation:0,used:0,reserved:0,available:0,protectedBytes:0,reclaimableBytes:0,
    unclassifiedBytes:0,physicalFree:0,physicalCapacity:0,physicalReserve:0,physicalReserved:0,
    unknownPhysicalVolumes:0};
  const volumes=new Map();
  for(const s of enabled)summary.allocation+=amount(s.maxBytes);
  for(const s of online){
    summary.onlineAllocation+=amount(s.maxBytes);
    for(const k of ['used','reserved','protectedBytes','reclaimableBytes','unclassifiedBytes'])summary[k]+=amount(s[k]);
    const key=s.device??s.id;
    let v=volumes.get(key);
    if(!v){v={id:String(key),locations:[],quota:0,free:null,capacity:null,physicalHeadroom:null,reserve:0,reserved:0};volumes.set(key,v);}
    v.locations.push(s.id);v.quota+=amount(s.quotaHeadroom);
    for(const [target,source] of [['free','free'],['capacity','capacity'],['physicalHeadroom','physicalHeadroom']]){
      if(Number.isFinite(s[source]))v[target]=v[target]===null?s[source]:Math.min(v[target],s[source]);
    }
    v.reserve=Math.max(v.reserve,amount(s.diskReserve));v.reserved=Math.max(v.reserved,amount(s.diskReserved));
  }
  for(const v of volumes.values()){
    // A zero-reserve backend with unreported physical capacity can enforce
    // only its configured logical allocation. Clearly label that limitation.
    v.available=Math.min(v.quota,v.physicalHeadroom===null?v.quota:amount(v.physicalHeadroom));
    v.physicalKnown=v.free!==null&&v.capacity!==null;
    summary.available+=v.available;
    summary.physicalFree+=amount(v.free);summary.physicalCapacity+=amount(v.capacity);
    summary.physicalReserve+=v.reserve;summary.physicalReserved+=v.reserved;
    if(!v.physicalKnown)summary.unknownPhysicalVolumes++;
  }
  return {locations,summary,volumes:[...volumes.values()]};
}
