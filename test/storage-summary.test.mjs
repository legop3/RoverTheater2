import test from 'node:test';
import assert from 'node:assert/strict';
import {storageOverview,retentionEstimate} from '../server/storage-status.mjs';

test('operator totals count shared physical volumes once and exclude unavailable capacity',()=>{
 const {summary:s,volumes}=storageOverview([
  {id:'a',enabled:true,online:true,device:1,maxBytes:100,used:20,contributions:20,quotaHeadroom:80,physicalHeadroom:10,free:30,capacity:200,diskReserve:20,diskReserved:0},
  {id:'b',enabled:true,online:true,device:2,maxBytes:500,used:50,replica:50,quotaHeadroom:440,physicalHeadroom:300,free:390,capacity:800,diskReserve:80,diskReserved:10,reserved:10},
  {id:'c',enabled:true,online:true,device:2,maxBytes:260,used:10,contributions:10,quotaHeadroom:250,physicalHeadroom:300,free:390,capacity:800,diskReserve:80,diskReserved:10},
  {id:'off',enabled:true,online:false,maxBytes:1000},
  {id:'disabled',enabled:false,online:true,maxBytes:999}
 ],new Map([['b',{reclaimable:40,protected:10}]]));
 assert.equal(s.allocation,1860);assert.equal(s.onlineAllocation,860);
 assert.equal(s.used,80);assert.equal(s.available,310);assert.equal(s.reserved,10);
 assert.equal(s.physicalFree,420);assert.equal(s.physicalCapacity,1000);
 assert.equal(s.physicalReserve,100);assert.equal(s.physicalReserved,10);
 assert.equal(s.protectedBytes,40);assert.equal(s.reclaimableBytes,40);
 assert.equal(s.unavailable,1);assert.equal(volumes.length,2);
});
test('shared blocks and uncertain provenance never inflate reclaimable estimates past measurement',()=>{
 const e=retentionEstimate({online:true,used:100,replica:80,contributions:10},{protected:70,reclaimable:200,conditional:40,readers:2});
 assert.equal(e.protectedBytes,80);assert.equal(e.reclaimableBytes,10);
 assert.equal(e.unclassifiedBytes,10);assert.equal(e.activeReaders,2);
 assert.equal(e.protectedBytes+e.reclaimableBytes+e.unclassifiedBytes,100);
});
test('unknown physical capacity is not shown as measured free space',()=>{
 const {summary,volumes}=storageOverview([{id:'remote',enabled:true,online:true,device:'native',maxBytes:100,used:10,quotaHeadroom:80,reserved:10,free:null,capacity:null,physicalHeadroom:null}]);
 assert.equal(summary.available,80);assert.equal(summary.unknownPhysicalVolumes,1);
 assert.equal(volumes[0].free,null);assert.equal(volumes[0].physicalKnown,false);
});
