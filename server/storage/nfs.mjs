// NFS backend: the rt2-nfs client (nfs-client.c) over libnfs, without a
// kernel mount. Paths are below the configured export folder.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateRemote, remotePath } from './remote.mjs';
import { readProcess, writeProcess } from './process.mjs';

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
  if(op==='library-plan'||op==='library-relocate'){
    const item=[...base,p.action,p.token,p.source||'',p.destination||'',p.directory===undefined?'':p.directory?'1':'0'];
    return op==='library-plan'?item:[...item,p.sourceParent||'',p.targetParent||'',p.item,p.revision,p.digest||''];
  }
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
export function nfsStorage(s, { runner = promisify(execFile) } = {}) {
  const target = (relative = '') => [s.folder, remotePath(relative)].filter(Boolean).join('/');
  const run = async (args, timeout = 30000) =>
    (await runner('rt2-nfs', [nfsUrl(s), ...args], { timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  const open = args => ({ bin: 'rt2-nfs', args: [nfsUrl(s), ...args], env: process.env, secrets: [], close: async () => {} });
  return {
    async list(relative, { recursive, only } = {}, { timeout } = {}) {
      // Without an export, list the server's exports for the picker.
      if (!s.export) {
        const { stdout } = await runner('nfs-ls', ['nfs://' + s.host], { timeout, maxBuffer: 32 * 1024 * 1024 });
        const prefix = 'nfs://' + s.host;
        return stdout.split('\n').map(x => x.trim()).filter(x => x.startsWith(prefix + '/'))
          .map(x => ({ Name: x.slice(prefix.length), IsDir: true }));
      }
      return JSON.parse(await run(['list', target(relative), recursive ? '1' : '0',
        only === 'files' ? '1' : only === 'dirs' ? '2' : '0'], timeout));
    },
    stat: async (relative, { timeout } = {}) => JSON.parse(await run(['stat', target(relative)], timeout)),
    about: async ({ timeout } = {}) => JSON.parse(await run(['about', target()], timeout)),
    mkdir: (relative, { timeout } = {}) => run(['mkdir', target(relative)], timeout),
    remove: (relative, { timeout } = {}) => run(['delete', target(relative)], timeout),
    read: (relative, { offset = 0, count = null, signal } = {}) =>
      readProcess(open(['read', target(relative), String(offset), count === null ? 'all' : String(count)]), signal),
    write: (relative, source, size, signal) => writeProcess(open(['write', target(relative), String(size)]), source, signal),
  };
}
