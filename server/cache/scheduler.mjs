// One prioritized writer scheduler per installation. Cancellation is a
// request to stop, not proof that the writer stopped: the active slot is
// released only after the operation's cleanup has completed.
export const priorityRank=Object.freeze({background:0,prefetch:1,autoplay:2,queued:3,playback:4});
export class TransferIntent {
  constructor(priority='playback'){
    if(!(priority in priorityRank))throw Error('Unknown transfer priority');
    this.priority=priority;this.listeners=new Set();
  }
  promote(priority='playback'){
    if(!(priority in priorityRank))throw Error('Unknown transfer priority');
    if(priorityRank[priority]<=priorityRank[this.priority])return;
    this.priority=priority;
    for(const listener of this.listeners)listener();
  }
  subscribe(listener){this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
}
export class StorageScheduler {
  constructor(){this.history=[];this.jobs=new Map();this.active=null;this.sequence=0;this.closed=false;this.holds=0;}
  priority(job){
    return Math.max(-1,...[...job.consumers].map(c=>priorityRank[c.intent.priority]));
  }
  submit(key,intent,work,{signal,progress=()=>{},media=null}={}){
    if(this.closed)return Promise.reject(Error('Storage scheduler is closed'));
    if(signal?.aborted)return Promise.reject(signal.reason);
    if(!(intent instanceof TransferIntent))intent=new TransferIntent(intent);
    let job=this.jobs.get(key);
    if(!job||job.controller.signal.aborted){
      let finished;
      const completion=new Promise(resolve=>{finished=resolve;});
      job={key,work,sequence:this.sequence++,controller:new AbortController(),consumers:new Set(),
        completion,finished,progress:null,started:false,media,queuedAt:Date.now(),startedAt:null};
      this.jobs.set(key,job);
    }
    const promise=new Promise((resolve,reject)=>{
      const consumer={intent,resolve,reject,progress,cleanup:null};
      const abort=()=>{
        if(!job.consumers.delete(consumer))return;
        consumer.cleanup();
        reject(signal.reason);
        if(!job.consumers.size)this.cancel(job,Error('No remaining media consumers'));
        this.schedule();
      };
      const unsubscribe=intent.subscribe(()=>this.schedule());
      consumer.cleanup=()=>{unsubscribe();signal?.removeEventListener('abort',abort);};
      job.consumers.add(consumer);
      signal?.addEventListener('abort',abort,{once:true});
      if(job.progress)try{progress(job.progress);}catch{}
    });
    this.schedule();
    return promise;
  }
  cancel(job,reason){
    if(!job.controller.signal.aborted)job.controller.abort(reason);
    if(!job.started)this.finish(job,reason);
  }
  // Only speculative/background jobs may be preempted by other work.
  // Explicit demand and admitted contributions are never sacrificed.
  schedule(){
    if(this.closed||this.holds)return;
    const queued=[...this.jobs.values()].filter(j=>!j.started&&!j.controller.signal.aborted&&j.consumers.size)
      .sort((a,b)=>this.priority(b)-this.priority(a)||a.sequence-b.sequence);
    if(this.active){
      if(queued.length&&this.priority(this.active)<=priorityRank.prefetch&&
        this.priority(queued[0])>this.priority(this.active))
        this.cancel(this.active,Error('Speculative storage transfer preempted by higher priority media'));
      return;
    }
    const job=queued[0];
    if(!job)return;
    job.started=true;job.startedAt=Date.now();this.active=job;
    const scheduler=this;
    const context={
      signal:job.controller.signal,
      get priority(){return Object.keys(priorityRank).find(p=>priorityRank[p]===scheduler.priority(job))||'background';},
      report(value){
        if (Number.isFinite(value.bytes) && value.bytes>(job.highWater||0)) {
          const now=Date.now();
          job.longestGap=Math.max(job.longestGap||0,now-(job.advancedAt||job.startedAt));
          job.highWater=value.bytes;
          job.advancedAt=now;
        }
        job.progress=value;
        for(const c of job.consumers)try{c.progress(value);}catch{}
      }
    };
    Promise.resolve().then(()=>{
      context.signal.throwIfAborted();
      return job.work(context);
    }).then(result=>{
      if(context.signal.aborted)this.finish(job,context.signal.reason);
      else this.finish(job,null,result);
    },error=>this.finish(job,error));
  }
  finish(job,error,result){
    // Keep a bounded record of logical data progress. Protocol overhead and
    // retransmissions are measured independently at the network interface.
    const end=Date.now(), elapsed=job.startedAt===null?0:end-job.startedAt;
    const bytes=job.highWater||0;
    this.history.unshift({id:job.sequence,name:job.media?.name,kind:job.media?.kind,
      queuedAt:job.queuedAt,startedAt:job.startedAt,endedAt:end,bytes,total:job.media?.size,
      waitMs:(job.startedAt??end)-job.queuedAt,elapsedMs:elapsed,
      longestGapMs:Math.max(job.longestGap||0,end-(job.advancedAt??job.startedAt??end)),
      kbps:elapsed>0?Math.round(bytes*8/elapsed):null,consumers:job.consumers.size,
      outcome:job.controller.signal.aborted?'cancelled':error?'failed':'complete',
      error:error?.message?.slice(0,256)});
    if(this.history.length>32)this.history.pop();
    if(this.jobs.get(job.key)===job)this.jobs.delete(job.key);
    if(this.active===job)this.active=null;
    for(const c of job.consumers){
      c.cleanup();if(error)c.reject(error);else c.resolve(result);
    }
    job.consumers.clear();
    job.finished();
    this.schedule();
  }
  // Non-scheduled protected writers (contribution quarantine) may request
  // speculative yield before attempting admission, without holding its lock.
  async yieldSpeculative(){
    this.holds++;
    const job=this.active;
    if(job&&this.priority(job)<=priorityRank.prefetch){
      this.cancel(job,Error('Speculative storage transfer yielded to a protected write'));
      await job.completion;
    }
    let released=false;
    return ()=>{if(!released){released=true;this.holds--;this.schedule();}};
  }
  async cancelMatching(predicate,reason){
    this.holds++;
    try {
      const jobs=new Set([...this.jobs.values(),this.active].filter(j=>j&&predicate(j.key)));
      for(const job of jobs)this.cancel(job,reason);
      await Promise.all([...jobs].map(job=>job.completion));
    } finally {this.holds--;this.schedule();}
  }
  // Consumer promotion/cancellation is reflected immediately, including
  // a draining writer that has lost its last consumer but still owns disk.
  status(){
    const jobs=new Set([...this.jobs.values(),this.active].filter(Boolean));
    return [...jobs].sort((a,b)=>Number(b===this.active)-Number(a===this.active)||this.priority(b)-this.priority(a)||a.sequence-b.sequence)
      .map(j=>({id:j.sequence,name:j.media?.name||'Media transfer',kind:j.media?.kind||null,
        priority:Object.keys(priorityRank).find(p=>priorityRank[p]===this.priority(j))||null,
        state:j.controller.signal.aborted?'Stopping':j.started?'Transferring':'Waiting',
        consumers:j.consumers.size,queuedAt:j.queuedAt,startedAt:j.startedAt,
        total:j.progress?.total??j.media?.size??null,bytes:j.progress?.bytes??0,
        stage:j.progress?.stage||(j.started?'Checking storage capacity':'Waiting for storage transfer'),
        location:j.progress?.location||null}));
  }
  close(){
    this.closed=true;
    return this.cancelMatching(()=>true,Error('Storage scheduler closed'));
  }
}
