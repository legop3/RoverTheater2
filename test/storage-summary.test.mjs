import test from 'node:test';
import assert from 'node:assert/strict';
import {cacheStatus,retentionEstimate} from '../server/cache/status.mjs';

test('the cache status adds its retention estimate',()=>{
 const s=cacheStatus({id:'cache',online:true,maxBytes:500,used:50,replica:50,free:null},new Map([['cache',{reclaimable:40,protected:10}]]));
 assert.equal(s.protectedBytes,10);assert.equal(s.reclaimableBytes,40);assert.equal(s.free,null);
 assert.deepEqual(cacheStatus({id:'cache',online:false,error:'Drive missing'}),{id:'cache',online:false,error:'Drive missing'});
});
test('shared blocks and uncertain provenance never inflate reclaimable estimates past measurement',()=>{
 const e=retentionEstimate({online:true,used:100,replica:80,other:10},{protected:70,reclaimable:200,conditional:40,readers:2});
 assert.equal(e.protectedBytes,70);assert.equal(e.reclaimableBytes,10);
 assert.equal(e.unclassifiedBytes,20);assert.equal(e.activeReaders,2);
 assert.equal(e.protectedBytes+e.reclaimableBytes+e.unclassifiedBytes,100);
});
