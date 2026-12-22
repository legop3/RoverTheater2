// Index attached network originals and resolve them to the private range reader.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { validateRemote, remoteIdentity, remoteStorage, assertLibraryRoot, discoveredRemote, openRemote, adapter } from './remote.mjs';
import { assertLibraryItemPath, reservedLibraryPath, isMediaName, isPendingName, settingsVersion, SETTINGS_LIMIT } from './paths.mjs';
import { readSettings } from '../library/scan.mjs';
const exec = promisify(execFile);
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
      // Each answer as a draft connection of the adapter that browses for it.
      const servers = d.servers.map((x) => ({ ...x, remote: discoveredRemote(x) })).filter((x) => x.remote);
      return { ...d, servers };
    } catch (e) {
      return { servers: [], error: e.message };
    }
  }
  // Directories for the interactive storage picker, each with the connection
  // that opens it, and what still has to be chosen here.
  async browse(input) {
    let s = validateRemote(input);
    assertLibraryRoot({ remote: s });
    const storage = remoteStorage(s, { runner: this.runner }), a = adapter(s.protocol);
    const rows = await storage.list('', { only: 'dirs' });
    if (a.fill) s = validateRemote(await a.fill(s, storage));
    if (!Array.isArray(rows)) throw Error('Invalid storage listing');
    const items = rows
      .filter((x) => x.IsDir && typeof x.Name === 'string' && !reservedLibraryPath(x.Name))
      .map((x) => ({ name: x.Name, remote: openRemote(s, x.Name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 2000);
    return { remote: s, items, missing: a.missing(s) };
  }
  // Index supported nonempty media, recording size, modification time and a versioned source path.
  async scan(root) {
    assertLibraryRoot(root);
    const s = validateRemote(root.remote);
    const source = remoteIdentity(s), remote = remoteStorage(s, { runner: this.runner });
    const files = await remote.list('', { recursive: true, only: 'files' }, { timeout: 180000 });
    if (!Array.isArray(files)) throw Error('Invalid storage listing');
    const rows = [], pending = [], found = [];
    for (const x of files) {
      // Folder settings sit in the reserved namespace inside their folder.
      const name = typeof x.Path === 'string' && !x.IsDir ? x.Path.split('/').at(-1) : '';
      const folder = name ? x.Path.slice(0, Math.max(0, x.Path.length - name.length - 1)) : '';
      if (settingsVersion(name) && (!folder || !reservedLibraryPath(folder)))
        found.push({ folder: folder && assertLibraryItemPath(folder), version: settingsVersion(name), path: x.Path });
      if (
        x.IsDir ||
        !Number.isSafeInteger(x.Size) ||
        x.Size <= 0 ||
        typeof x.Path !== 'string' ||
        reservedLibraryPath(x.Path) ||
        !(isMediaName(x.Path) || isPendingName(x.Path))
      )
        continue;
      const rel = assertLibraryItemPath(x.Path);
      // Uploads waiting for approval are listed apart.
      if (rel)
        (isPendingName(rel) ? pending : rows).push({
          relative: rel,
          path: 'nas:' + root.id + '/' + source + '/' + rel,
          size: x.Size,
          mtime: Date.parse(x.ModTime) || 0,
        });
    }
    let capacity = null,
      free = null;
    try {
      const d = await remote.about({ timeout: 10000 });
      capacity = d.total ?? null;
      free = d.free ?? null;
    } catch {}
    const settings = await readSettings(found, async (f) =>
      Buffer.concat(await (await remote.read(f.path, { count: SETTINGS_LIMIT + 1 })).toArray()));
    return { rows, pending, settings, capacity, free };
  }
  // Revalidate the indexed source token against current configuration before
  // giving out a private seekable reader. No full-file download is required.
  async ensure(item,signal,progress=()=>{}){
    signal?.throwIfAborted();
    const root=this.store.config().roots.find(r=>r.id===item.root_id&&r.enabled&&r.remote);
    if(!root)throw Error('Network media source disabled');
    assertLibraryRoot(root);
    assertLibraryItemPath(item.relative);
    if(item.path!=='nas:'+root.id+'/'+remoteIdentity(root.remote)+'/'+item.relative)
      throw Error('Network media source changed; rescan library');
    if(!this.storage?.remote)throw Error('Original reader unavailable');
    progress({stage:'Opening attached media'});
    return this.storage.remote.original(root,item);
  }
}
