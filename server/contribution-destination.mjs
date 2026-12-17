// Contribution publication adapters. All mutations are confined to one
// selected attached root and an operation-owned hidden staging filename.
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {hostPublication} from './host-storage.mjs';
import {nfsPublicationArgs,remoteName,runRemote,remoteIdentity,remoteLabel} from './remote-storage.mjs';
import {volumeKey} from './remote-objects.mjs';
const exec=promisify(execFile);
export const supportedDestination=root=>!!root&&(!root.type||root.type==='local'||(root.type==='remote'&&['host','nfs'].includes(root.remote.protocol)));
export function rootKey(root){
  return createHash('sha256').update(JSON.stringify([root.id,root.path||null,root.remote?remoteIdentity(root.remote):null])).digest('hex');
}
export const destinationLabel=root=>root?.remote?remoteLabel(root.remote):root?.path;
export function safePublicationName(name,id,alternate=false){
  const ext=path.extname(name), suffix=alternate?' ['+id.slice(0,12)+']':'';
  let stem=path.basename(name,ext).replace(/[<>:"|?*]/g,'_').replace(/^[. ]+|[. ]+$/g,'')||'Contribution';
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem))stem='_'+stem;
  const chars=[...stem];
  while(Buffer.byteLength(chars.join('')+suffix+ext)>240)chars.pop();
  return chars.join('')+suffix+ext;
}
// Wait for the writer process to stop before releasing its physical
// reservation. Input/output are streamed, not full media buffers.
async function processOperation(bin,args,{source,signal,consume}={}){
  signal?.throwIfAborted();
  const child=spawn(bin,args,{stdio:['pipe','pipe','pipe']});
  let err='',failure;
  const stop=()=>{failure=signal.reason;child.kill('SIGKILL');};
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>{failure=Error('Contribution destination operation timed out');child.kill('SIGKILL');},3600000);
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
export class ContributionDestination{
  constructor(root){
    if(!supportedDestination(root))throw Error('This media folder does not support safe contribution publication. Select a host folder or native NFS export.');
    this.root=root;this.key=rootKey(root);
  }
  async call(op,params={},options={}){
    const r=this.root;
    if(r.remote?.protocol==='host')return hostPublication(r.remote,op,params,options);
    if(r.remote?.protocol==='nfs')
      return processOperation('rt2-nfs',nfsPublicationArgs(r.remote,op,params),options);
    return processOperation('python3',[new URL('./publication_fs.py',import.meta.url).pathname,op,r.path,JSON.stringify(params)],options);
  }
  async info(expected){
    let identity=expected;
    if(this.root.remote?.protocol==='nfs'){
      // Validate the configured export-relative directory with lstat before
      // mounting it. The anchored helper independently compares identity.
      const remote=this.root.remote;
      const st=JSON.parse(await runRemote(remote,['lsjson','--stat',remoteName(remote)],exec));
      if(!st.IsDir||st.Device===undefined||st.Inode===undefined)throw Error('NFS destination is not an available real folder');
      const current=st.Device+':'+st.Inode;
      if(expected&&current!==expected)throw Error('Contribution destination folder or export changed');
      identity=current;
    }
    const info=await this.call('pub-info',identity?{identity}:{});
    if(!info.writable)throw Error('Contribution destination is read-only');
    if(!Number.isSafeInteger(info.free)||info.free<0||!info.identity)throw Error('Destination free space is unavailable');
    return {...info,device:this.root.remote?.protocol==='nfs'?volumeKey(this.root):info.device};
  }
  async stat(j,name='',hash=false,signal){
    const p={identity:j.identity,token:j.token,name,hash:hash?'1':'0'};
    const row=await this.call('pub-stat',p,{signal});
    if(row&&hash&&this.root.remote?.protocol==='nfs'){
      const h=createHash('sha256');let n=0;
      await this.call('pub-read',p,{signal,consume:async stream=>{
        for await(const chunk of stream){n+=chunk.length;if(n>row.size)throw Error('Publication file changed');h.update(chunk);}
      }});
      const after=await this.call('pub-stat',p,{signal});
      if(!after||after.identity!==row.identity||after.size!==row.size||after.mtime!==row.mtime||n!==row.size)
        throw Error('Publication file changed while verifying');
      row.hash=h.digest('hex');
    }
    return row;
  }
  async stage(j,source,size,minimum,signal){
    const p={identity:j.identity,token:j.token,length:size,digest:j.hash,minimum};
    return this.call('pub-stage',p,{source,size,signal});
  }
  async commit(j,size,signal){
    return this.call('pub-commit',{identity:j.identity,token:j.token,name:j.name,stageIdentity:j.stage_identity,digest:j.hash,size},{signal});
  }
  async clean(j,signal){
    return this.call('pub-clean',{identity:j.identity,token:j.token,stageIdentity:j.stage_identity||''},{signal});
  }
  pathFor(j){
    if(this.root.remote)return 'nas:'+this.root.id+'/'+remoteIdentity(this.root.remote)+'/'+j.name;
    return path.join(this.root.path,j.name);
  }
}
