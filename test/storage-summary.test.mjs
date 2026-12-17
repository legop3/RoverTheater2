import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeStorage} from '../web/storage-summary.mjs';

test('storage overview counts configured volumes once and excludes disabled or offline capacity',()=>{
  const s=summarizeStorage([
    {id:'small',enabled:true,online:true,device:1,used:20,cache:20,quotaHeadroom:80,physicalHeadroom:10},
    {id:'large',enabled:true,online:true,device:2,used:50,replica:50,quotaHeadroom:450,physicalHeadroom:300},
    {id:'same-drive',enabled:true,online:true,device:2,used:10,contributions:10,quotaHeadroom:250,physicalHeadroom:300},
    {id:'off',enabled:true,online:false},
    {id:'disabled',enabled:false,online:true,available:999}
  ]);
  assert.deepEqual(s,{enabled:4,online:3,unavailable:1,available:310,used:80,cache:20,replica:50,contributions:10,other:0});
});
