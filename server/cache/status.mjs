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
  const protectedBytes=Math.min(amount(s.used),protectedReplica);
  return {protectedBytes,reclaimableBytes:Math.min(reclaimable,Math.max(0,amount(s.used)-protectedBytes)),
    unclassifiedBytes:Math.max(0,amount(s.used)-protectedBytes-reclaimable),
    activeReaders:amount(payload.readers)};
}
// The cache location's state with its retention estimate.
export function cacheStatus(s,estimates=new Map()){
  return {...s,...retentionEstimate(s,estimates.get(s.id))};
}
