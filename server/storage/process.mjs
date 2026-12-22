// Run publication_fs.py for one library operation.
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

// A library publication operation: a helper process that answers JSON, or
// streams to consume(). Wait for the writer process to stop before releasing its physical
// reservation. Input/output are streamed, not full media buffers.
export async function processOperation(bin,args,{source,signal,consume,env}={}){
  signal?.throwIfAborted();
  const child=spawn(bin,args,{env,stdio:['pipe','pipe','pipe']});
  let err='',failure;
  const stop=()=>{failure=signal.reason;child.kill('SIGKILL');};
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>{failure=Error('Library operation timed out');child.kill('SIGKILL');},3600000);
  timer.unref();
  child.stderr.on('data',d=>{err=(err+d).slice(-2000);});
  const done=new Promise((resolve,reject)=>{
    child.once('error',e=>{failure=e;});
    child.once('close',code=>{
      if(code===0&&!failure)resolve();
      else{const e=failure||Error(err.trim()||'Destination operation failed');if(code===17)e.code='EEXIST';reject(e);}
    });
  });
  done.catch(()=>{});
  const writing=source?pipeline(source,child.stdin,{signal}):Promise.resolve(child.stdin.end());
  writing.catch(()=>{});
  let out='';
  try{
    if(consume)await consume(child.stdout);
    else for await(const c of child.stdout){out+=c;if(out.length>65536)throw Error('Invalid destination response');}
    const writeError=await writing.then(()=>null,e=>e);
    try{await done;}catch(e){
      if(!consume)try{const data=JSON.parse(out);if(data.error){e.message=data.error;e.code=data.code;}}catch{}
      throw e;
    }
    if(writeError)throw writeError;
    return consume?undefined:JSON.parse(out);
  }finally{
    if(child.exitCode===null)child.kill('SIGKILL');
    await Promise.allSettled([writing,done]);
    clearTimeout(timer);signal?.removeEventListener('abort',stop);
  }
}
