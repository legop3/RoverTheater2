import test from 'node:test';
import assert from 'node:assert/strict';
import {StorageScheduler,TransferIntent} from '../server/storage-scheduler.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('playback joins and promotes an existing speculative transfer',async()=>{
 const scheduler=new StorageScheduler(),intent=new TransferIntent('prefetch'),started=deferred(),finish=deferred();
 let calls=0,context;
 const work=async ctx=>{calls++;context=ctx;started.resolve();await finish.promise;return 'copy';};
 const prefetch=scheduler.submit('same',intent,work);
 await started.promise;
 const playback=scheduler.submit('same','playback',()=>{throw Error('duplicate job');});
 assert.equal(context.priority,'playback');
 const queued=scheduler.submit('other','queued',async()=>42);
 assert.equal(context.signal.aborted,false);
 finish.resolve();
 assert.deepEqual(await Promise.all([prefetch,playback,queued]),['copy','copy',42]);
 assert.equal(calls,1);
});
test('preemption waits for writer cleanup before admitting foreground work',async()=>{
 const scheduler=new StorageScheduler(),started=deferred(),cancelled=deferred(),cleanup=deferred();
 let foregroundStarted=false;
 const background=scheduler.submit('background','background',async ctx=>{
   started.resolve();
   await new Promise(r=>ctx.signal.addEventListener('abort',r,{once:true}));
   cancelled.resolve();
   await cleanup.promise;
   ctx.signal.throwIfAborted();
 });
 const failed=assert.rejects(background,/preempted/);
 await started.promise;
 const foreground=scheduler.submit('foreground','playback',async()=>{foregroundStarted=true;return 'done';});
 await cancelled.promise;
 assert.equal(foregroundStarted,false);
 cleanup.resolve();
 await failed;
 assert.equal(await foreground,'done');
 assert.equal(scheduler.active,null);
});
test('cancelling one consumer does not cancel another; last waiter cancels the writer',async()=>{
 const scheduler=new StorageScheduler(),started=deferred(),cancelled=deferred(),cleanup=deferred();
 const a=new AbortController(),b=new AbortController();
 let context;
 const work=async ctx=>{
   context=ctx;started.resolve();
   await new Promise(r=>ctx.signal.addEventListener('abort',r,{once:true}));
   cancelled.resolve();
   await cleanup.promise;
   ctx.signal.throwIfAborted();
 };
 const first=scheduler.submit('same','queued',work,{signal:a.signal});
 const second=scheduler.submit('same','playback',work,{signal:b.signal});
 await started.promise;
 const one=assert.rejects(first,/first/),two=assert.rejects(second,/second/);
 a.abort(Error('first'));await one;
 assert.equal(context.signal.aborted,false);
 b.abort(Error('second'));await two;await cancelled.promise;
 assert.notEqual(scheduler.active,null);
 const replacement=scheduler.submit('same','playback',async()=>7);
 cleanup.resolve();
 assert.equal(await replacement,7);
 assert.equal(scheduler.jobs.size,0);
});
test('a queued prefetch is promoted when it becomes the actual request',async()=>{
 const scheduler=new StorageScheduler(),gate=deferred(),started=deferred(),order=[];
 const first=scheduler.submit('current','playback',async()=>{started.resolve();await gate.promise;});
 await started.promise;
 const intent=new TransferIntent('prefetch');
 const prefetch=scheduler.submit('next',intent,async()=>order.push('next'));
 const autoplay=scheduler.submit('auto','autoplay',async()=>order.push('auto'));
 intent.promote('queued');gate.resolve();
 await Promise.all([first,prefetch,autoplay]);
 assert.deepEqual(order,['next','auto']);
});
