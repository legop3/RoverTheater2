// Remote storage: one validated connection descriptor per library or cache
// location, and one interface over its backend. Secrets never enter URLs or argv.
//
//   list(relative, {recursive, only: 'files'|'dirs'})  entries {Path, Name, Size, ModTime, IsDir}
//   stat(relative)       one entry, plus Device and Inode where the backend has them
//   about()              {total, free}
//   mkdir(relative), remove(relative)
//   read(relative, {offset, count, signal, expected})  a byte stream
//   write(relative, source, size, signal)              creates a new file
//
// Relative paths are below the configured folder. Writes that publish into an
// operator's library use the adapter's publication operations instead.
import { createHash } from 'node:crypto';
import { hostStorage } from './host.mjs';
import { nfsStorage } from './nfs.mjs';
import { rcloneStorage } from './rclone.mjs';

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
  if (protocol === 'smb') {
    const host = String(input.host || '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host)) throw Error('Enter a NAS hostname or IPv4 address');
    const share = remotePath(input.share || '');
    if (share.includes('/')) throw Error('Select one SMB share');
    return { protocol, host, share, folder: remotePath(input.folder || ''), user: text(input.user ?? '', 200),
      domain: text(input.domain ?? '', 200), password: text(input.password ?? '') };
  }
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


export function remoteLabel(s) {
  if(s.protocol==='host')return s.folder;
  return s.protocol + '://' + (s.host || new URL(s.url).host) + '/' +
    [s.bucket || s.share || s.export?.replace(/^\//,''), s.folder].filter(Boolean).join('/');
}


export function remoteStorage(input, options = {}) {
  const s = validateRemote(input);
  return s.protocol === 'host' ? hostStorage(s) : s.protocol === 'nfs' ? nfsStorage(s, options) : rcloneStorage(s, options);
}
