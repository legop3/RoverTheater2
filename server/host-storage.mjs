// Private Unix-socket transport. No host paths are passed to the player or
// shell commands. The worker independently validates each operation.
import http from 'node:http';
import { pipeline } from 'node:stream/promises';

const socketPath = process.env.RT2_HOST_SOCKET || '/run/rt-storage/storage.sock';
const writes = new Set(['library-relocate','rename-library-file','pending-folder','pending-publish','pending-clean','pending-create','pending-append','create-folder','mkdir','write','delete']);
async function request(op, base, params={}, {signal,source,size,timeout=60000}={}) {
  signal?.throwIfAborted();
  const query=new URLSearchParams({op,base,...Object.fromEntries(Object.entries(params).filter(([,v])=>v!==null&&v!==undefined))});
  const response=await new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:'/storage?'+query,method:writes.has(op)?'POST':'GET',
      signal,headers:size===undefined?{}:{'Content-Length':size}},resolve);
    req.once('error',reject);
    req.setTimeout(timeout,()=>req.destroy(Error('Local storage service timed out')));
    if(source) void pipeline(source,req).catch(reject);
    else req.end();
  });
  if(response.statusCode!==200){
    let out='';
    for await(const chunk of response){out+=chunk;if(out.length>65536)break;}
    let error='Local storage service rejected the operation';
    try{error=JSON.parse(out).error||error;}catch{}
    const failure=Error(error);
    if(response.statusCode===409)failure.code='EEXIST';
    throw failure;
  }
  return response;
}
async function json(op,base,params,options){
  const res=await request(op,base,params,options);
  let out='',n=0;
  for await(const chunk of res){n+=chunk.length;if(n>32*1024*1024)throw Error('Local storage listing is too large');out+=chunk;}
  return JSON.parse(out);
}
export function hostBrowse(base='/'){return json('browse',base);}
export function hostDirectory(remote, relative, { limit, after, version }) {
  return json('directory', remote.folder, { mount: remote.mount, relative, limit, after, version });
}
export function createHostFolder(remote, relative, name, version) {
  return json('create-folder', remote.folder, { mount: remote.mount, relative, name, version });
}
function relative(target){
  if(typeof target!=='string'||!target.startsWith('rt2:'))throw Error('Invalid storage path');
  return target.slice(4);
}
export async function hostRun(s,args,options={}){
  const command=args[0],params={mount:s.mount,relative:relative(args.at(-1))};
  if(command==='lsjson')return JSON.stringify(await json(args.includes('--stat')?'stat':'list',s.folder,{
    ...params,recursive:args.includes('--recursive')?'1':'0',dirs:args.includes('--dirs-only')?'1':'0',files:args.includes('--files-only')?'1':'0'
  },options));
  if(command==='about')return JSON.stringify(await json('about',s.folder,params,options));
  if(command==='mkdir'||command==='deletefile')return JSON.stringify(await json(command==='mkdir'?'mkdir':'delete',s.folder,params,options));
  throw Error('Unsupported local storage operation');
}
export function hostRead(s,relative,{offset=0,count=null,signal,expected}={}){
  return request('read',s.folder,{mount:s.mount,relative,offset,count,size:expected?.size,mtime:expected?.mtime},{signal});
}
export async function hostWrite(s,relative,source,size,signal){
  await json('write',s.folder,{mount:s.mount,relative},{source,size,signal});
}

// Private, explicitly scoped contribution publication. Generic hostWrite
// and hostRun remain incapable of modifying ordinary media files.
export function hostPublication(s,op,params={},options={}){
  if(op==='pending-read')return request(op,s.folder,{...params,mount:s.mount},options)
    .then(async stream=>{try{return await options.consume(stream);}finally{stream.destroy();}});
  if(!['library-plan','library-relocate','rename-library-file','pending-folder','pending-publish','pending-clean','pending-create','pending-stat','pending-inspect','pending-append','pub-info'].includes(op))
    throw Error('Invalid publication operation');
  return json(op,s.folder,{...params,mount:s.mount},{...options,timeout:60000});
}
