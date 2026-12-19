// Index attached network originals and resolve them to the private range reader.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateShare, relativePath, validateRemote, remoteIdentity, remoteName, runRemote } from './remote-storage.mjs';
import { assertLibraryRoot, assertLibraryItemPath, reservedLibraryPath } from './library-paths.mjs';
const exec = promisify(execFile);
const extensions = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
export { validateShare, relativePath } from './remote-storage.mjs';
export class Nas {
  // Source operations never allocate managed storage.
  constructor(
    store,
    dir,
    { storage, runner = exec, discoveryFile = '/run/rt-discovery/servers.json' } = {},
  ) {
    Object.assign(this, {
      store,
      storage, runner,
      discoveryFile,
    });
  }
  // Read the LAN discovery sidecar's recent results rather than scanning the entire subnet.
  async discover() {
    try {
      const d = JSON.parse(await fs.readFile(this.discoveryFile, 'utf8'));
      if (Date.now() - d.updated > 120000)
        throw Error('LAN discovery service has not updated recently');
      return d;
    } catch (e) {
      return { servers: [], error: e.message };
    }
  }
  // Run rclone with an in-memory SMB configuration and bounded execution/output. Redact credentials from errors.
  async smb(input,args,options={}) {
    return runRemote({protocol:'smb',...validateShare(input)},args,this.runner,options);
  }
  // Build rclone's share-relative name from validated components.
  remote(s, rel = '') {
    return 'rt2:' + [s.share, s.folder, relativePath(rel)].filter(Boolean).join('/');
  }
  // Return directories only for the interactive storage picker.
  async browse(input) {
    const native = input.protocol && input.protocol !== 'smb';
    const s = native ? validateRemote(input) : validateShare(input);
    assertLibraryRoot({ remote: s });
    const rows = JSON.parse(native
      ? await runRemote(s, ['lsjson', '--dirs-only', remoteName(s)], this.runner)
      : await this.smb(s, ['lsjson', '--dirs-only', this.remote(s)]));
    if (!Array.isArray(rows)) throw Error('Invalid storage listing');
    return rows
      .filter((x) => x.IsDir && typeof x.Name === 'string' && !reservedLibraryPath(x.Name))
      .map((x) => ({ name: x.Name }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 2000);
  }
  // Index supported nonempty media, recording size, modification time and a versioned source path.
  async scan(root) {
    assertLibraryRoot(root);
    const native = root.type === 'remote';
    const s = native ? validateRemote(root.remote) : validateShare(root.smb);
    const target = native ? remoteName(s) : this.remote(s);
    const run = (args, options) => native ? runRemote(s, args, this.runner, options) : this.smb(s, args, options);
    const files = JSON.parse(await run(['lsjson', '--recursive', '--files-only', target], { timeout: 180000 }));
    if (!Array.isArray(files)) throw Error('Invalid storage listing');
    const rows = [];
    for (const x of files) {
      if (
        x.IsDir ||
        !Number.isSafeInteger(x.Size) ||
        x.Size <= 0 ||
        typeof x.Path !== 'string' ||
        reservedLibraryPath(x.Path) ||
        !extensions.has(path.extname(x.Path).slice(1).toLowerCase())
      )
        continue;
      const rel = assertLibraryItemPath(x.Path),
        source = native ? remoteIdentity(s) : createHash('sha256')
          .update(JSON.stringify([s.host, s.share, s.folder, s.user, s.domain]))
          .digest('hex')
          .slice(0, 16);
      if (rel)
        rows.push({
          relative: rel,
          path: 'nas:' + root.id + '/' + source + '/' + rel,
          size: x.Size,
          mtime: Date.parse(x.ModTime) || 0,
        });
    }
    let capacity = null,
      free = null;
    try {
      const d = JSON.parse(
        await run(['about', '--json', target], { timeout: 10000 }),
      );
      capacity = d.total ?? null;
      free = d.free ?? null;
    } catch {}
    return { rows, capacity, free };
  }
  // Revalidate the indexed source token against current configuration before
  // giving out a private seekable reader. No full-file download is required.
  async ensure(item,signal,progress=()=>{}){
    signal?.throwIfAborted();
    const root=this.store.config().roots.find(r=>r.id===item.root_id&&r.enabled&&['smb','remote'].includes(r.type));
    if(!root)throw Error('Network media source disabled');
    assertLibraryRoot(root);
    assertLibraryItemPath(item.relative);
    const source=root.type==='remote'?remoteIdentity(root.remote):createHash('sha256')
      .update(JSON.stringify([root.smb.host,root.smb.share,root.smb.folder,root.smb.user,root.smb.domain]))
      .digest('hex').slice(0,16);
    if(item.path!=='nas:'+root.id+'/'+source+'/'+item.relative)
      throw Error('Network media source changed; rescan library');
    if(!this.storage?.remote)throw Error('Original reader unavailable');
    progress({stage:'Opening attached media'});
    return this.storage.remote.original(root,item);
  }
}
