// Storage ownership boundaries are independent of credentials and storage IDs.
// A connection token identifies access, not the directory that access reaches.
import path from 'node:path';
import fs from 'node:fs/promises';
const contains = (a,b) => a === b || b.startsWith(a === '/' ? '/' : a + '/');
const intersects = (a,b) => contains(a,b) || contains(b,a);
const absolute = (...parts) => path.posix.resolve('/', ...parts.filter(Boolean).map(p=>p.replace(/^\/+/,'')));
const host = value => value.toLowerCase().replace(/\.$/,'');
const folded = value => value.normalize('NFC').toLowerCase();

// Compare paths only in a namespace whose identity can be established from
// the descriptor. DNS aliases and independent servers exporting the same
// backend are not proven equal by descriptor comparison.
export function storageBoundary(location) {
  if (location.path) return {space:'container',folder:path.posix.resolve(location.path)};
  const remote=location.remote || (location.smb && {protocol:'smb',...location.smb});
  if (!remote) throw Error('Missing storage directory');
  const {protocol,folder}=remote;
  const space=(...values)=>JSON.stringify(values);
  if (protocol==='host') return {space:'host',folder:absolute(folder)};
  if (protocol==='smb') return {space:space(protocol,host(remote.host)),
    folder:folded(absolute(remote.share,folder))};
  if (protocol==='nfs') return {space:space(protocol,host(remote.host)),
    folder:absolute(remote.export,folder)};
  if (protocol==='webdav'||protocol==='s3') {
    const url=new URL(remote.url);
    const endpoint=decodeURIComponent(url.pathname);
    if (protocol==='webdav') return {space:space(protocol,url.origin),
      folder:absolute(endpoint,folder)};
    return {space:space(protocol,url.origin,endpoint.replace(/\/+$/,''),remote.bucket),
      folder:absolute(folder)};
  }
  // Relative FTP/SFTP paths are scoped to the login's home directory.
  return {space:space(protocol,host(remote.host),remote.port,remote.user),folder:absolute(folder)};
}

export function assertConfiguredStorageBoundaries(roots,storage) {
  // Each file belongs to exactly one library, so folder settings apply to it once.
  const boundaries = roots.map(storageBoundary);
  for (let i = 0; i < roots.length; i++)
    for (let j = i + 1; j < roots.length; j++) {
      const a = boundaries[i], b = boundaries[j];
      if (a.space === b.space && intersects(a.folder, b.folder))
        throw Error('Attached libraries must not overlap. Mount one folder and organize inside it.');
    }
  const caches=storage.map(storageBoundary);
  for (let i=0;i<caches.length;i++) {
    for (let j=i+1;j<caches.length;j++) {
      if(caches[i].space===caches[j].space&&intersects(caches[i].folder,caches[j].folder))
        throw Error('Distributed cache locations must not overlap');
    }
    for (const root of roots) {
      const library=storageBoundary(root);
      if(library.space===caches[i].space&&intersects(library.folder,caches[i].folder))
        throw Error('Attached libraries and distributed cache locations must not overlap');
    }
  }
}

const unescapeMount=value=>value.replace(/\\(040|011|012|134)/g,(_,code)=>String.fromCharCode(parseInt(code,8)));
export function mountBoundaries(mountinfo) {
  return mountinfo.split('\n').filter(Boolean).map(line=>{
    const [, ,device,root,mount]=line.split(' ');
    if(!device||!root||!mount)throw Error('Invalid mount information');
    return {device,root:unescapeMount(root),mount:unescapeMount(mount)};
  });
}

// A bind mount can expose a different path to the very same filesystem
// subtree. Project each path onto the backing filesystem, also accounting
// for mounts below a directory traversed by the scanner.
function physicalRegions(folder,mounts) {
  const covering=mounts.filter(m=>contains(m.mount,folder))
    .sort((a,b)=>b.mount.length-a.mount.length);
  if(!covering.length)throw Error('Cannot establish mounted storage identity');
  const selected=covering[0];
  return [{device:selected.device,folder:path.posix.join(selected.root,path.posix.relative(selected.mount,folder))},
    ...mounts.filter(m=>m.mount!==folder&&contains(folder,m.mount))
      .map(m=>({device:m.device,folder:m.root}))];
}
export function assertMountedSeparation(library,cache,mounts) {
  if(intersects(library,cache))throw Error('Attached libraries and distributed cache locations must not overlap');
  for(const a of physicalRegions(library,mounts))for(const b of physicalRegions(cache,mounts))
    if(a.device===b.device&&intersects(a.folder,b.folder))
      throw Error('Attached library and distributed cache overlap through a mount alias');
}

async function canonical(folder) {
  try {return await fs.realpath(folder);}
  catch(e) {
    // An offline source cannot be scanned, but it may be configured before
    // the mount becomes available. Check it again whenever it is opened.
    if(['ENOENT','ENOTDIR'].includes(e.code))return path.posix.resolve(folder);
    throw e;
  }
}

export async function assertLocalStorageBoundaries(roots,storage,data,{rootId,locationId}={}) {
  const libraries=roots.filter(r=>r.enabled&&r.path&&(!rootId||r.id===rootId));
  const caches=storage.filter(s=>s.enabled&&s.path&&(!locationId||s.id===locationId));
  if(!libraries.length||!caches.length)return;
  const mounts=mountBoundaries(await fs.readFile('/proc/self/mountinfo','utf8'));
  for(const root of libraries)for(const loc of caches)
    await assertMountedSeparation(await canonical(root.path),
      await canonical(loc.path==='/data/storage'?data:loc.path),mounts);
}

// The same check through mount aliases, which descriptors cannot reveal.
export async function assertRootSeparation(root, roots) {
  if (!root.path) return;
  const others = roots.filter(r => r.path && r.id !== root.id);
  if (!others.length) return;
  const mounts = mountBoundaries(await fs.readFile('/proc/self/mountinfo','utf8'));
  const regions = physicalRegions(await canonical(root.path), mounts);
  for (const other of others) {
    for (const region of physicalRegions(await canonical(other.path), mounts)) {
      if (regions.some(r => r.device === region.device && intersects(r.folder, region.folder)))
        throw Error('Attached libraries overlap through a mount alias');
    }
  }
}
