// Stream file bytes through a storage client process. No full-file buffers,
// and credentials stay in the environment, redacted from errors.
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

function start({ bin, args, env, secrets, close }, signal) {
  if (signal?.aborted) { void close(); signal.throwIfAborted(); }
  const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', failure;
  const abort = () => { failure = signal.reason; child.kill('SIGKILL'); };
  signal?.addEventListener('abort', abort, { once: true });
  child.stderr.on('data', d => { err = (err + d).slice(-1500); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 86400000);
  timer.unref();
  const done = new Promise((resolve, reject) => {
    child.on('error', e => { failure = e; });
    child.on('close', code => {
      for (const secret of secrets) err = err.replaceAll(secret, '[redacted]');
      code === 0 && !failure ? resolve() : reject(failure || Error(err || 'Storage transfer failed'));
    });
  }).finally(async () => { signal?.removeEventListener('abort', abort); clearTimeout(timer); await close(); });
  done.catch(() => {});
  return { child, done };
}

export function readProcess(command, signal) {
  const { child, done } = start(command, signal);
  child.stdin.end();
  const stream = Readable.from((async function* () {
    try {
      for await (const chunk of child.stdout) yield chunk;
      await done;
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await done.catch(() => {});
    }
  })());
  stream.once('close', () => { if (child.exitCode === null) child.kill('SIGTERM'); });
  return stream;
}

export async function writeProcess(command, source, signal) {
  const { child, done } = start(command, signal);
  child.stdout.resume();
  try { await pipeline(source, child.stdin, { signal }); await done; }
  finally { if (child.exitCode === null) child.kill('SIGTERM'); await done.catch(() => {}); }
}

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
