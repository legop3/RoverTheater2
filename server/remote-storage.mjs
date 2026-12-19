// Common native file-service connection descriptor. Secrets are kept in
// environment variables or a private temporary known_hosts file, never in URLs.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { hostRun, hostRead, hostWrite } from './host-storage.mjs';

// Reject traversal and malformed share-relative paths before passing them to rclone.
export function relativePath(s) {
  if (typeof s !== 'string' || s.length > 2000 || /[\\\x00-\x1f\x7f]/.test(s))
    throw Error('Invalid share path');
  const a = s.split('/').filter(Boolean);
  if (a.some((x) => x === '.' || x === '..')) throw Error('Invalid share path');
  return a.join('/');
}
// Normalize and validate the connection parameters; credentials are stored privately and passed separately.
export function validateShare(x) {
  const host = String(x.host || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host))
    throw Error('Enter a NAS hostname or IPv4 address');
  const text = (v, max) => {
    if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
      throw Error('Invalid SMB credential');
    return v;
  };
  const share = relativePath(x.share || '');
  if (share.includes('/')) throw Error('Select one SMB share');
  return {
    host,
    share,
    folder: relativePath(x.folder || ''),
    user: text(x.user ?? '', 200),
    domain: text(x.domain ?? '', 200),
    password: text(x.password ?? '', 1000),
  };
}

export const remoteProtocols = ['smb', 'nfs', 'sftp', 'webdav', 'ftp', 'ftps', 's3'];
const text = (v, max = 1000) => {
  if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
    throw Error('Invalid storage connection field');
  return v;
};
export function remotePath(v = '') {
  const value = text(v, 2000);
  if (value.includes('\\') || value.split('/').some((x) => x === '..' || x === '.'))
    throw Error('Invalid storage folder');
  return value.split('/').filter(Boolean).join('/');
}

export function validateRemote(input) {
  const protocol = input.protocol;
  if (protocol === 'smb') return { protocol, ...validateShare(input) };
  if (protocol === 'host') {
    const absolute = (v) => {if(typeof v!=='string'||!v.startsWith('/'))throw Error('Select an absolute local folder');return '/'+remotePath(v);};
    const folder=absolute(input.folder), mount=absolute(input.mount);
    if(folder==='/'||(mount!=='/'&&folder!==mount&&!folder.startsWith(mount+'/')))throw Error('Select a folder on an available drive');
    return {protocol,folder,mount};
  }
  if (protocol === 'nfs') {
    const host=text(input.host||'',253).trim();
    if(!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host))throw Error('Enter an NFS hostname or IPv4 address');
    const exportPath=text(input.export||'',2000);
    if(exportPath&&(!exportPath.startsWith('/')||/[?#]/.test(exportPath)))throw Error('Enter an absolute NFS export path');
    const integer=(v,min,max)=>{const n=Number(v);if(!Number.isInteger(n)||n<min||n>max)throw Error('Invalid NFS connection number');return n;};
    return {protocol,host,export:exportPath?'/'+remotePath(exportPath):'',folder:remotePath(input.folder||''),
      version:integer(input.version||3,3,4),port:integer(input.port||0,0,65535),mountPort:integer(input.mountPort||0,0,65535),
      uid:integer(input.uid||1000,1,2147483647),gid:integer(input.gid||1000,1,2147483647)};
  }
  if (!remoteProtocols.includes(protocol)) throw Error('Unsupported native storage protocol');
  const remote = { protocol, folder: remotePath(input.folder || ''),
    user: text(input.user ?? '', 200), password: text(input.password ?? '') };
  if (['webdav', 's3'].includes(protocol)) {
    const u = new URL(text(input.url || '', 2000));
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw Error('Enter an HTTP(S) storage endpoint without embedded credentials');
    remote.url = u.href;
    if (protocol === 's3') {
      remote.bucket = remotePath(input.bucket || '');
      if (remote.bucket.includes('/')) throw Error('Choose one S3 bucket');
      remote.region = text(input.region || 'us-east-1', 100);
    }
  } else {
    remote.host = text(input.host || '', 253).trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(remote.host)) throw Error('Enter a hostname or IPv4 address');
    remote.port = Number(input.port || (protocol === 'sftp' ? 22 : protocol === 'ftps' ? 990 : 21));
    if (!Number.isInteger(remote.port) || remote.port < 1 || remote.port > 65535)
      throw Error('Invalid storage port');
    if (protocol === 'sftp') {
      // No silent downgrade to unverified SSH connections. Accept the public
      // known_hosts entry obtained from the server administrator.
      remote.hostKey = String(input.hostKey || '').trim();
      if (remote.hostKey.length > 16000 || !/^(?:[^\s]+) (?:ssh-|ecdsa-)[^\s]+ [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(remote.hostKey))
        throw Error('Enter the trusted server SSH known_hosts line');
    }
  }
  return remote;
}

export function remoteIdentity(s) {
  const { password, ...identity } = validateRemote(s);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
}

export function remoteName(s, relative = '') {
  if(s.protocol==='host')return 'rt2:'+remotePath(relative);
  return 'rt2:' + [s.protocol === 's3' ? s.bucket : s.protocol === 'smb' ? s.share : '', s.folder, remotePath(relative)].filter(Boolean).join('/');
}

async function obscure(secret) {
  if (!secret) return '';
  return new Promise((resolve, reject) => {
    const child = spawn('rclone', ['obscure', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(out.trim()) : reject(Error('Cannot encode storage credential')));
    child.stdin.on('error', () => {});
    child.stdin.end(secret + '\n');
  });
}

// Connection-specific options are allowlisted; never accept raw rclone flags
// or arbitrary configuration from a discovery announcement.
export async function remoteEnvironment(input, { encode = obscure } = {}) {
  const s = validateRemote(input);
  const env = { ...process.env };
  // Remove inherited values for this private remote before constructing it.
  for (const k of Object.keys(env)) if (k.startsWith('RCLONE_CONFIG_RT2_')) delete env[k];
  const put = (key, value) => { env['RCLONE_CONFIG_RT2_' + key] = String(value); };
  let temp = null, hidden = '';
  try {
    put('TYPE', s.protocol === 'ftps' ? 'ftp' : s.protocol);
    if (s.protocol === 's3') {
      put('PROVIDER', 'Other');
      put('ENDPOINT', s.url);
      put('REGION', s.region);
      put('ENV_AUTH', 'false');
      put('ACCESS_KEY_ID', s.user);
      put('SECRET_ACCESS_KEY', s.password);
      put('FORCE_PATH_STYLE', 'true');
    } else {
      hidden = await encode(s.password);
      put('USER', s.user || (['ftp', 'ftps'].includes(s.protocol) ? 'anonymous' : ''));
      put('PASS', hidden);
      if (s.protocol === 'smb') {
        put('HOST',s.host); put('USER',s.user || 'guest'); put('DOMAIN',s.domain || 'WORKGROUP');
      } else if (s.protocol === 'webdav') {
        put('URL', s.url);
        put('VENDOR', 'other');
      } else {
        put('HOST', s.host);
        put('PORT', s.port);
        if (s.protocol === 'ftps') put('TLS', 'true');
        if (s.protocol === 'sftp') {
          temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-ssh-'));
          const known = path.join(temp, 'known_hosts');
          await fs.writeFile(known, s.hostKey + '\n', { mode: 0o600 });
          put('KNOWN_HOSTS_FILE', known);
          put('DISABLE_HASHCHECK', 'true');
        }
      }
    }
    return { env, secrets: [s.password, hidden].filter(Boolean),
      close: async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); } };
  } catch (e) {
    if (temp) await fs.rm(temp, { recursive: true, force: true });
    throw e;
  }
}

function nfsUrl(s) {
  if(!s.export)throw Error('Select an NFS export');
  const q=new URLSearchParams({version:s.version,uid:s.uid,gid:s.gid});
  if(s.port)q.set('nfsport',s.port);
  if(s.mountPort)q.set('mountport',s.mountPort);
  return 'nfs://'+s.host+s.export+'?'+q;
}
// Mount the selected directory itself for publication. NFS operations
// inside this context address only its direct children, using its root
// filehandle rather than traversing the configured path again.
export function nfsPublicationArgs(input,op,p){
  const s=validateRemote(input);
  if(s.protocol!=='nfs')throw Error('NFS publication requires an NFS root');
  const selected={...s,export:(s.export.replace(/\/$/,'')+(s.folder?'/'+s.folder:''))||'/'};
  const base=[nfsUrl(selected),op,'',p.identity];
  if(op==='pub-info')return base;
  if(op==='pub-mkdir')return [...base,p.folder,p.parentIdentity,p.name];
  if(op==='pending-folder')return [...base,p.folder,String(p.createFrom)];
  const stage=[...base,p.token];
  if(op==='pending-create')return stage;
  stage.push(p.fileIdentity);
  if(op==='pending-stat'||op==='pending-clean')return stage;
  if(op==='pending-read')return [...stage,String(p.size),String(p.offset),String(p.count)];
  if(op==='pending-append')return [...stage,String(p.offset),String(p.length),String(p.total),String(p.minimum),p.digest];
  if(op==='pending-publish')return [...stage,p.folder,p.name,p.parentIdentity,String(p.size),p.digest];
  throw Error('Invalid NFS publication operation');
}
function nfsPath(s){if(!s.startsWith('rt2:'))throw Error('Invalid NFS target');return remotePath(s.slice(4));}
function nfsArgs(s,args) {
  const op=args[0],target=['cat','rcat'].includes(op)?'':nfsPath(args.at(-1));
  if(op==='lsjson')return [nfsUrl(s),args.includes('--stat')?'stat':'list',target,
    ...(args.includes('--stat')?[]:[args.includes('--recursive')?'1':'0',args.includes('--files-only')?'1':args.includes('--dirs-only')?'2':'0'])];
  if(op==='about')return [nfsUrl(s),'about',target];
  if(op==='mkdir'||op==='deletefile')return [nfsUrl(s),op==='mkdir'?'mkdir':'delete',target];
  if(op==='moveto')return [nfsUrl(s),'rename',nfsPath(args.at(-2)),target];
  if(op==='cat')return [nfsUrl(s),'read',nfsPath(args[1]),args[args.indexOf('--offset')+1],args.includes('--count')?args[args.indexOf('--count')+1]:'all'];
  if(op==='rcat')return [nfsUrl(s),'write',nfsPath(args[1]),args[args.indexOf('--size')+1]];
  throw Error('Unsupported NFS operation');
}
export async function runRemote(input, args, runner, { timeout = 30000 } = {}) {
  const s=validateRemote(input);
  if(s.protocol==='host')return hostRun(s,args,{timeout});
  if(s.protocol==='nfs'){
    const options={timeout,maxBuffer:32*1024*1024};
    if(!s.export&&args[0]==='lsjson'&&args.includes('--dirs-only')){
      const {stdout}=await runner('nfs-ls',['nfs://'+s.host],options);
      return JSON.stringify(stdout.split('\n').map(x=>x.trim()).filter(x=>x.startsWith('nfs://'+s.host+'/')).map(x=>({Name:x.slice(('nfs://'+s.host).length),IsDir:true})));
    }
    return (await runner('rt2-nfs',nfsArgs(s,args),options)).stdout;
  }
  const connection = await remoteEnvironment(input);
  try {
    return (await runner('rclone', [
      '--config', '/dev/null', '--contimeout', '8s', '--timeout', '30s',
      '--retries', '1', '--low-level-retries', '2', ...args,
    ], { env: connection.env, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  } catch (e) {
    let message = String(e.stderr || e.message).slice(-1500);
    for (const secret of connection.secrets) message = message.replaceAll(secret, '[redacted]');
    throw Error(message);
  } finally {
    await connection.close();
  }
}

export function remoteLabel(s) {
  if(s.protocol==='host')return s.folder;
  return s.protocol + '://' + (s.host || new URL(s.url).host) + '/' +
    [s.bucket || s.share || s.export?.replace(/^\//,''), s.folder].filter(Boolean).join('/');
}


// Stream media through the exact same connection configuration as browse
// and stat operations. No full-file buffers or credentials in child argv.
async function remoteProcess(input,args,signal) {
  signal?.throwIfAborted();
  const native=input.protocol==='nfs';
  const connection=native?{env:process.env,secrets:[],close:async()=>{}}:await remoteEnvironment(input);
  if(signal?.aborted){await connection.close();signal.throwIfAborted();}
  const child=spawn(native?'rt2-nfs':'rclone',native?nfsArgs(input,args):['--config','/dev/null','--contimeout','8s','--timeout','30s',
    '--retries','1','--low-level-retries','2',...args],
    {env:connection.env,stdio:['pipe','pipe','pipe']});
  let err='',failure;
  const abort=()=>{failure=signal.reason;child.kill('SIGKILL');};
  signal?.addEventListener('abort',abort,{once:true});
  child.stderr.on('data',d=>{err=(err+d).slice(-1500);});
  const timer=setTimeout(()=>child.kill('SIGKILL'),86400000);
  timer.unref();
  const done=new Promise((resolve,reject)=>{
    child.on('error',e=>{failure=e;});
    child.on('close',code=>{
      for(const secret of connection.secrets)err=err.replaceAll(secret,'[redacted]');
      code===0&&!failure?resolve():reject(failure||Error(err||'Storage transfer failed'));
    });
  }).finally(async()=>{signal?.removeEventListener('abort',abort);clearTimeout(timer);await connection.close();});
  done.catch(()=>{});
  return {child,done};
}

export async function readRemote(input,relative,{offset=0,count=null,signal,expected}={}) {
  const s=validateRemote(input);
  if(s.protocol==='host')return hostRead(s,relative,{offset,count,signal,expected});
  const {child,done}=await remoteProcess(s,['cat',remoteName(s,relative),
    '--offset',String(offset),...(count===null?[]:['--count',String(count)])],signal);
  child.stdin.end();
  const stream=Readable.from((async function*(){
    try {
      for await(const chunk of child.stdout)yield chunk;
      await done;
    }finally{
      if(child.exitCode===null)child.kill('SIGKILL');
      await done.catch(()=>{});
    }
  })());
  stream.once('close',()=>{if(child.exitCode===null)child.kill('SIGTERM');});
  return stream;
}

export async function writeRemote(input,relative,source,size,signal) {
  const s=validateRemote(input);
  if(s.protocol==='host')return hostWrite(s,relative,source,size,signal);
  const {child,done}=await remoteProcess(s,['rcat',remoteName(s,relative),'--size',String(size)],signal);
  child.stdout.resume();
  try { await pipeline(source,child.stdin,{signal}); await done; }
  finally{if(child.exitCode===null)child.kill('SIGTERM');await done.catch(()=>{});}
}
